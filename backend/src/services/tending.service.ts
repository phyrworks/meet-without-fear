/**
 * Follow-up (was Tending) on the target tables (TS-11; spec §1.5).
 *
 * Old model → target:
 *
 *   TendingEntry                        → follow_up (type, scope, owner_user_id,
 *                                         response_deadline_at); ONE follow-up is ONE cycle:
 *                                         a further round (EXTEND, PARTIAL_CLOSURE continuing) is a
 *                                         new follow_up row and the old one COMPLETED
 *   TendingCoordinationCycle            → v_follow_up_cycle (computed: waiting_on, status by deadline)
 *   TendingCheckin + TendingResponse +
 *   TendingEntryOutcome + TendingNeedOutcome +
 *   TendingAdjustment + TendingResponsePartialClosure
 *                                       → ONE follow_up_checkin per (follow_up, participant) with a
 *                                         `payload` validated by the shared zod contract
 *                                         `followUpCheckinPayloadSchema` (the five tables are its arrays)
 *   TendingBetweenPeriodNote            → follow_up_note (private); sharing = copying the note into
 *                                         the check-in's payload.carriedNotes[] and setting
 *                                         carried_into_checkin_id
 *   TendingReminder                     → reminder (user-scoped)
 *
 * Writers: the participant's own rows (check-ins, notes, reminders, the
 * owner's opt-in) on the APP connection; the scheduler, the open-due job,
 * status moves of a follow-up and reminder delivery on the JOB connection
 * (spec: follow_up "I member / job (scheduler) · U owner or job (status)",
 * reminder "status → DELIVERED by mwf_job" — mwf_worker since work-k5fk.10.5).
 *
 * The DTOs (`shared/src/dto/strategy.ts` Tending*) keep their shape: ids are
 * the follow-up / check-in ids, user ids are the participants' user ids.
 * Within a session a participant IS its user id (the key is (session_id,
 * user_id) since work-k5fk.3), so rows here name participants by user id.
 */

import {
  ContinueChoice,
  PartialClosureResolution,
  TendingCheckinDTO,
  TendingAdjustmentDTO,
  TendingAdjustmentInput,
  TendingBlockerCategory,
  TendingCheckinEntryOutcomeInput,
  TendingCheckinNeedOutcomeInput,
  TendingCheckinOrientations,
  TendingBetweenPeriodNoteDTO,
  TendingCoordinationCycleDTO,
  TendingCoordinationStatus,
  TendingEntryDTO,
  TendingEntryOutcomeDTO,
  TendingEntryScope,
  TendingEntryStatus,
  TendingEntryType,
  TendingFollowThroughStatus,
  TendingHistoryCycleDTO,
  TendingHelpfulnessStatus,
  TendingNeedOutcomeDTO,
  TendingNeedResolutionStatus,
  TendingNextAction,
  TendingReminderDTO,
  TendingReminderInput,
  TendingReminderScope,
  TendingReminderStatus,
  TendingResponseDTO,
  TendingResponseStatus,
  emptyFollowUpCheckinPayload,
  followUpCheckinPayloadSchema,
  type FollowUpCheckinPayload,
} from '@meet-without-fear/shared';
import type { Prisma } from '../generated/prisma/client';
import { getWorkerPrisma, prisma } from '../lib/prisma';
import { withSessionScope } from '../lib/request-context';
import { encryptColumnValue } from '../lib/prisma-encryption-middleware';
import { reencryptForSession } from '../lib/share-moments';
import { logger } from '../lib/logger';
import { publishSessionEvent, publishUserEvent } from './realtime';
import { createFacilitatorMessage } from './message-store';
import { resolveParticipant, type Seat } from './participant-resolver';
import { loadSessionPartner } from './contacts';
import { loadAgreements, loadClosure, loadClosureItems, loadProposals, loadStage4Needs } from './stage4-store';

// ============================================================================
// Rows and errors
// ============================================================================

export type FollowUpType = 'SCHEDULED_SHARED_AGREEMENT' | 'SCHEDULED_INDIVIDUAL_COMMITMENT' | 'USER_INITIATED_REENTRY';

export interface FollowUpRow {
  id: string;
  sessionId: string;
  agreementId: string | null;
  proposalId: string | null;
  type: FollowUpType;
  scope: 'SHARED' | 'INDIVIDUAL';
  ownerUserId: string | null;
  optedInShared: boolean;
  status: 'SCHEDULED' | 'OPEN' | 'PARTIAL' | 'COMPLETED' | 'EXPIRED' | 'CANCELLED';
  scheduledFor: Date | null;
  responseDeadlineAt: Date | null;
  openedAt: Date | null;
  completedAt: Date | null;
  summary: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CheckinRow {
  id: string;
  followUpId: string;
  userId: string;
  nextAction: TendingNextAction | null;
  continueChoice: ContinueChoice | null;
  reflectionSummary: string | null;
  payload: FollowUpCheckinPayload;
  submittedAt: Date;
  createdAt: Date;
}

export class TendingNotFoundError extends Error {
  constructor() {
    super('Tending entry not found');
    this.name = 'TendingNotFoundError';
  }
}

export class TendingForbiddenError extends Error {
  constructor() {
    super('User is not a member of this session');
    this.name = 'TendingForbiddenError';
  }
}

export class TendingInvalidStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TendingInvalidStateError';
  }
}

const FOLLOW_UP_SELECT = {
  id: true,
  sessionId: true,
  agreementId: true,
  proposalId: true,
  type: true,
  scope: true,
  ownerUserId: true,
  optedInShared: true,
  status: true,
  scheduledFor: true,
  responseDeadlineAt: true,
  openedAt: true,
  completedAt: true,
  summary: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** The JOB connection or a transaction on it. */
type JobDb = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw' | '$executeRawUnsafe'>;

const DEFAULT_EXTENSION_DAYS = 28;
const DEFAULT_SHARED_RESPONSE_DEADLINE_DAYS = 14;

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

/** follow_up.type → the DTO's TendingEntryType (names only). */
export function toTendingEntryType(type: FollowUpType): TendingEntryType {
  switch (type) {
    case 'SCHEDULED_SHARED_AGREEMENT':
      return TendingEntryType.SCHEDULED_SHARED_AGREEMENT_CHECKIN;
    case 'SCHEDULED_INDIVIDUAL_COMMITMENT':
      return TendingEntryType.SCHEDULED_INDIVIDUAL_COMMITMENT_CHECKIN;
    default:
      return TendingEntryType.USER_INITIATED_REENTRY;
  }
}

/**
 * Validate a check-in payload against the shared contract. Every write goes
 * through here: an invalid payload is never stored.
 */
export function validateCheckinPayload(payload: unknown): FollowUpCheckinPayload {
  const parsed = followUpCheckinPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw new TendingInvalidStateError(
      `Invalid check-in payload: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  return parsed.data;
}

/** A stored payload, read back (a row written before validation existed reads as empty). */
function readPayload(raw: unknown): FollowUpCheckinPayload {
  const parsed = followUpCheckinPayloadSchema.safeParse(raw);
  return parsed.success ? parsed.data : emptyFollowUpCheckinPayload();
}

// ============================================================================
// Context
// ============================================================================

/** The caller's participant (a Seat), with what the follow-up paths need of the session. */
interface Viewer extends Seat {
  sessionStatus: string;
  /** Every participant's user id (present or not). */
  members: string[];
  /** Present human participants' user ids. */
  humans: string[];
}

async function viewerFor(sessionId: string, userId: string): Promise<Viewer> {
  const me = await resolveParticipant(sessionId, userId);
  if (!me) throw new TendingNotFoundError();
  const [session, participants] = await Promise.all([
    prisma.session.findUnique({ where: { id: sessionId }, select: { status: true } }),
    prisma.participant.findMany({
      where: { sessionId },
      select: { userId: true, kind: true, leftAt: true },
      orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
    }),
  ]);
  if (!session) throw new TendingNotFoundError();
  return {
    sessionId,
    userId: me.userId,
    sessionStatus: session.status,
    members: participants.map(p => p.userId),
    humans: participants.filter(p => p.kind === 'human' && !p.leftAt).map(p => p.userId),
  };
}

/**
 * The follow-ups a participant may see (spec RLS: SHARED, their own
 * INDIVIDUAL ones, or an INDIVIDUAL one its owner opted in to share).
 */
export async function loadFollowUpsForParticipant(sessionId: string, seat: Seat): Promise<FollowUpRow[]> {
  return (await prisma.followUp.findMany({
    where: {
      sessionId,
      OR: [{ scope: 'SHARED' }, { ownerUserId: seat.userId }, { optedInShared: true }],
    },
    orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: FOLLOW_UP_SELECT,
  })) as FollowUpRow[];
}

/** Check-ins the viewer may read: their own, and every check-in on a SHARED follow-up. */
async function loadCheckins(followUpIds: string[], viewer: Seat): Promise<CheckinRow[]> {
  if (followUpIds.length === 0) return [];
  const rows = await prisma.followUpCheckin.findMany({
    where: {
      followUpId: { in: followUpIds },
      OR: [{ sessionId: viewer.sessionId, userId: viewer.userId }, { followUp: { scope: 'SHARED' } }],
    },
    orderBy: [{ submittedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      followUpId: true,
      userId: true,
      nextAction: true,
      continueChoice: true,
      reflectionSummary: true,
      payload: true,
      submittedAt: true,
      createdAt: true,
    },
  });
  return rows.map(r => ({
    ...r,
    nextAction: r.nextAction as TendingNextAction | null,
    continueChoice: r.continueChoice as ContinueChoice | null,
    payload: readPayload(r.payload),
  }));
}

async function loadReminders(viewer: Viewer, followUpIds: string[]) {
  if (followUpIds.length === 0) return [];
  return prisma.reminder.findMany({
    where: { followUpId: { in: followUpIds }, userId: viewer.userId },
    orderBy: [{ remindAt: 'asc' }, { id: 'asc' }],
  });
}

type ReminderRow = Awaited<ReturnType<typeof loadReminders>>[number];

// ============================================================================
// DTOs
// ============================================================================

function toReminderDTO(viewer: Viewer, reminder: ReminderRow): TendingReminderDTO {
  return {
    id: reminder.id,
    sessionId: viewer.sessionId,
    checkinId: null,
    tendingEntryId: reminder.followUpId,
    userId: reminder.userId,
    scope: reminder.scope as TendingReminderScope,
    remindAt: reminder.remindAt.toISOString(),
    cadence: reminder.cadence,
    note: reminder.note,
    status: reminder.status as TendingReminderStatus,
    createdAt: reminder.createdAt.toISOString(),
    updatedAt: reminder.updatedAt.toISOString(),
  };
}

function toResponseDTO(viewer: Viewer, checkin: CheckinRow): TendingResponseDTO {
  const response = checkin.payload.responses.find(r => r.followUpId === checkin.followUpId);
  return {
    id: checkin.id,
    tendingEntryId: checkin.followUpId,
    userId: checkin.userId,
    checkinId: checkin.id,
    status: (response?.status ?? 'CHECKIN') as TendingResponseStatus,
    reflection: response?.reflection ?? checkin.reflectionSummary,
    continueChoice: response?.continueChoice ?? checkin.continueChoice,
    submittedAt: checkin.submittedAt.toISOString(),
  };
}

function entryOutcomeDTOs(viewer: Viewer, checkin: CheckinRow): TendingEntryOutcomeDTO[] {
  return checkin.payload.entryOutcomes.map((o, i) => ({
    id: `${checkin.id}:entry:${i}`,
    checkinId: checkin.id,
    tendingEntryId: o.followUpId,
    responseId: checkin.id,
    userId: checkin.userId,
    followThroughStatus: o.followThroughStatus,
    helpfulnessStatus: o.helpfulnessStatus,
    blockerCategories: o.blockerCategories,
    whatHappened: o.whatHappened,
    helpedNeed: o.helpedNeed,
    blockerNote: o.blockerNote,
    stillWorthTrying: o.stillWorthTrying,
    createdAt: checkin.submittedAt.toISOString(),
  }));
}

function needOutcomeDTOs(viewer: Viewer, checkin: CheckinRow): TendingNeedOutcomeDTO[] {
  return checkin.payload.needOutcomes.map((o, i) => ({
    id: `${checkin.id}:need:${i}`,
    checkinId: checkin.id,
    sessionId: viewer.sessionId,
    needId: o.needId,
    needLabel: o.needLabel,
    sourceUserId: o.sourceUserId,
    resolutionStatus: o.resolutionStatus,
    note: o.note,
    changedNeedLabel: o.changedNeedLabel,
    nextAction: o.nextAction,
    createdAt: checkin.submittedAt.toISOString(),
  }));
}

function adjustmentDTOs(viewer: Viewer, checkin: CheckinRow): TendingAdjustmentDTO[] {
  return checkin.payload.adjustments.map((a, i) => ({
    id: `${checkin.id}:adjustment:${i}`,
    sessionId: viewer.sessionId,
    checkinId: checkin.id,
    tendingEntryId: a.followUpId,
    userId: checkin.userId,
    privacyScope: a.privacyScope,
    revisedCommitmentText: a.revisedCommitmentText,
    revisedCadence: a.revisedCadence,
    revisedScope: a.revisedScope,
    revisedSuccessCriteria: a.revisedSuccessCriteria,
    reason: a.reason,
    blockerAddressed: a.blockerAddressed,
    createdAt: checkin.submittedAt.toISOString(),
  }));
}

function toEntryDTO(
  viewer: Viewer,
  entry: FollowUpRow,
  checkins: CheckinRow[],
  reminders: ReminderRow[],
): TendingEntryDTO {
  const onEntry = checkins.filter(c => c.followUpId === entry.id);
  const mine = onEntry.find(c => c.userId === viewer.userId) ?? null;
  const latestOutcome = mine ? (entryOutcomeDTOs(viewer, mine).find(o => o.tendingEntryId === entry.id) ?? null) : null;
  return {
    id: entry.id,
    sessionId: entry.sessionId,
    agreementId: entry.agreementId,
    type: toTendingEntryType(entry.type),
    scope: entry.scope as TendingEntryScope,
    ownerUserId: entry.ownerUserId,
    optedInShared: entry.optedInShared,
    status: entry.status as TendingEntryStatus,
    scheduledFor: iso(entry.scheduledFor),
    openedAt: iso(entry.openedAt),
    completedAt: iso(entry.completedAt),
    summary: entry.summary,
    createdAt: entry.createdAt.toISOString(),
    updatedAt: entry.updatedAt.toISOString(),
    myResponse: mine ? toResponseDTO(viewer, mine) : null,
    responseCount: onEntry.length,
    latestOutcome,
    reminders: reminders.filter(r => r.followUpId === entry.id).map(r => toReminderDTO(viewer, r)),
  };
}

async function entryDTOs(viewer: Viewer, entries: FollowUpRow[]): Promise<TendingEntryDTO[]> {
  const ids = entries.map(e => e.id);
  const [checkins, reminders] = await Promise.all([loadCheckins(ids, viewer), loadReminders(viewer, ids)]);
  return entries.map(e => toEntryDTO(viewer, e, checkins, reminders));
}

// ============================================================================
// Scheduling (the WORKER connection; work-k5fk.10.5)
// ============================================================================

async function insertFollowUpAsJob(
  row: {
    sessionId: string;
    agreementId?: string | null;
    proposalId?: string | null;
    type: FollowUpType;
    scope: 'SHARED' | 'INDIVIDUAL';
    ownerUserId?: string | null;
    optedInShared?: boolean;
    status: 'SCHEDULED' | 'OPEN';
    scheduledFor: Date | null;
    responseDeadlineAt?: Date | null;
    summary: string | null;
  },
  db: JobDb = getWorkerPrisma(),
): Promise<string> {
  const [r] = await db.$queryRaw<Array<{ id: string }>>`
    INSERT INTO follow_up (session_id, agreement_id, proposal_id, type, scope, owner_user_id,
                           opted_in_shared, status, scheduled_for, response_deadline_at, summary)
    VALUES (${row.sessionId}::uuid, ${row.agreementId ?? null}::uuid, ${row.proposalId ?? null}::uuid,
            ${row.type}::follow_up_type, ${row.scope}::follow_up_scope, ${row.ownerUserId ?? null}::uuid,

            ${row.optedInShared ?? false}, ${row.status}::follow_up_status, ${row.scheduledFor},
            ${row.responseDeadlineAt ?? null}, ${encryptColumnValue('follow_up', 'summary', row.summary)})
    RETURNING id`;
  return r.id;
}

/**
 * A follow-up's status move (the worker writes follow-up status). The SET names
 * only the columns it assigns: the job's grant on follow_up is UPDATE on
 * (status, opened_at, completed_at, response_deadline_at) and a SET that read
 * an unassigned column would need SELECT on it.
 */
async function setFollowUpStatusAsJob(
  id: string,
  status: FollowUpRow['status'],
  extra: {
    openedAt?: Date | null;
    completedAt?: Date | null;
    responseDeadlineAt?: Date | null;
    /** Move only from one of these statuses (a compare-and-set: 0 rows when another writer moved it first). */
    from?: Array<FollowUpRow['status']>;
  } = {},
  db: JobDb = getWorkerPrisma(),
): Promise<number> {
  const params: unknown[] = [id, status];
  const sets = ['status = $2::follow_up_status'];
  const put = (column: string, value: Date | null | undefined) => {
    if (value === undefined) return;
    params.push(value);
    sets.push(`${column} = $${params.length}::timestamptz`);
  };
  put('opened_at', extra.openedAt);
  put('completed_at', extra.completedAt);
  put('response_deadline_at', extra.responseDeadlineAt);
  let where = 'id = $1::uuid';
  if (extra.from) {
    params.push(extra.from);
    where += ` AND status = ANY($${params.length}::follow_up_status[])`;
  }
  return db.$executeRawUnsafe(`UPDATE follow_up SET ${sets.join(', ')} WHERE ${where}`, ...params);
}

/** The next round of a follow-up: the current one COMPLETED, a new SCHEDULED row for the same subject. */
async function scheduleNextRoundAsJob(entry: FollowUpRow, scheduledFor: Date, now: Date): Promise<string> {
  await setFollowUpStatusAsJob(entry.id, 'COMPLETED', { completedAt: now });
  // The next round is of the entry's session: the worker's follow_up INSERT is scoped (review F6, t_session_scope).
  return withSessionScope(entry.sessionId, () => insertNextRoundAsJob(entry, scheduledFor));
}

/** The SCHEDULED row of a follow-up's next round (same subject); the caller scopes the worker to its session. */
function insertNextRoundAsJob(entry: FollowUpRow, scheduledFor: Date, db?: JobDb): Promise<string> {
  return insertFollowUpAsJob(
    {
      sessionId: entry.sessionId,
      agreementId: entry.agreementId,
      proposalId: entry.proposalId,
      type: entry.type,
      scope: entry.scope,
      ownerUserId: entry.ownerUserId,
      optedInShared: entry.optedInShared,
      status: 'SCHEDULED',
      scheduledFor,
      summary: entry.summary,
    },
    db,
  );
}

type AgreementForScheduling = { id: string; description: string; followUpDate: Date | null };

export async function scheduleSharedAgreementTendingEntries(
  sessionId: string,
  agreements: AgreementForScheduling[],
  now = new Date(),
  db: JobDb = getWorkerPrisma(),
): Promise<string[]> {
  const ids: string[] = [];
  for (const agreement of agreements) {
    if (!agreement.followUpDate) continue;
    const due = agreement.followUpDate <= now;
    ids.push(
      await insertFollowUpAsJob(
        {
          sessionId,
          agreementId: agreement.id,
          type: 'SCHEDULED_SHARED_AGREEMENT',
          scope: 'SHARED',
          status: due ? 'OPEN' : 'SCHEDULED',
          scheduledFor: agreement.followUpDate,
          responseDeadlineAt: due ? addDays(now, DEFAULT_SHARED_RESPONSE_DEADLINE_DAYS) : null,
          summary: `Check in on the shared agreement: ${agreement.description}`,
        },
        db,
      ),
    );
    if (due) await setFollowUpStatusAsJob(ids[ids.length - 1], 'OPEN', { openedAt: now }, db);
  }
  return ids;
}

type IndividualCommitmentForScheduling = { proposalId: string; ownerUserId: string; description: string };

export async function scheduleIndividualCommitmentTendingEntries(
  sessionId: string,
  commitments: IndividualCommitmentForScheduling[],
  scheduledFor: Date,
  now = new Date(),
  db: JobDb = getWorkerPrisma(),
): Promise<string[]> {
  const ids: string[] = [];
  const due = scheduledFor <= now;
  for (const c of commitments) {
    const id = await insertFollowUpAsJob(
      {
        sessionId,
        proposalId: c.proposalId,
        type: 'SCHEDULED_INDIVIDUAL_COMMITMENT',
        scope: 'INDIVIDUAL',
        ownerUserId: c.ownerUserId,
        status: due ? 'OPEN' : 'SCHEDULED',
        scheduledFor,
        summary: `Check in on your individual commitment: ${c.description}`,
      },
      db,
    );
    if (due) await setFollowUpStatusAsJob(id, 'OPEN', { openedAt: now }, db);
    ids.push(id);
  }
  return ids;
}

// ============================================================================
// Reads
// ============================================================================

export async function listTendingEntries(sessionId: string, userId: string): Promise<TendingEntryDTO[]> {
  const viewer = await viewerFor(sessionId, userId);
  return entryDTOs(viewer, await loadFollowUpsForParticipant(sessionId, viewer));
}

interface CycleRow {
  followUpId: string;
  userIds: string[];
  submittedUserIds: string[];
  waitingOn: string[];
  responseDeadlineAt: Date | null;
  status: TendingCoordinationStatus;
}

/** `v_follow_up_cycle` for the session's follow-ups. */
async function loadCycles(sessionId: string): Promise<CycleRow[]> {
  return prisma.$queryRaw<CycleRow[]>`
    SELECT follow_up_id AS "followUpId", user_ids AS "userIds",
           submitted_user_ids AS "submittedUserIds", waiting_on AS "waitingOn",
           response_deadline_at AS "responseDeadlineAt", status
    FROM v_follow_up_cycle WHERE session_id = ${sessionId}::uuid`;
}

function cycleSummary(status: TendingCoordinationStatus): string {
  switch (status) {
    case TendingCoordinationStatus.WAITING_FOR_PARTNER:
      return 'Shared Tending choices are being held privately until the partner submits or the response window expires.';
    case TendingCoordinationStatus.READY_TO_RESOLVE:
      return 'All participants have submitted; shared Tending choices are ready for coordinated resolution.';
    case TendingCoordinationStatus.TIMED_OUT:
      return 'The response window closed before every participant checked in. Nothing was shared or decided for the shared agreement; each participant continues on their own.';
    default:
      return 'Shared Tending check-in resolved.';
  }
}

export async function listTendingCoordinationCycles(
  sessionId: string,
  userId: string,
): Promise<TendingCoordinationCycleDTO[]> {
  const viewer = await viewerFor(sessionId, userId);
  const entries = (await loadFollowUpsForParticipant(sessionId, viewer)).filter(e => e.scope === 'SHARED');
  const byId = new Map(entries.map(e => [e.id, e]));
  const cycles = (await loadCycles(sessionId))
    .filter(c => byId.has(c.followUpId) && c.userIds.includes(viewer.userId))
    // A cycle exists once someone has checked in on an opened follow-up.
    .filter(c => c.submittedUserIds.length > 0);
  return cycles
    .map(c => {
      const e = byId.get(c.followUpId)!;
      return {
        id: e.id,
        sessionId,
        status: c.status,
        entryIds: [e.id],
        participantUserIds: [...c.userIds].sort(),
        submittedUserIds: [...c.submittedUserIds].sort(),

        responseDeadlineAt: (
          c.responseDeadlineAt ?? addDays(e.openedAt ?? e.createdAt, DEFAULT_SHARED_RESPONSE_DEADLINE_DAYS)
        ).toISOString(),
        resolvedAt: iso(e.completedAt),
        resultSummary: cycleSummary(c.status),
        createdAt: (e.openedAt ?? e.createdAt).toISOString(),
        updatedAt: e.updatedAt.toISOString(),
      };
    })
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, 10);
}

function toNoteDTO(
  viewer: Viewer,
  note: {
    id: string;
    content: string;
    carryForward: boolean;
    carriedIntoCheckinId: string | null;
    createdAt: Date;
    updatedAt: Date;
  },
  sharedAt: Date | null,
): TendingBetweenPeriodNoteDTO {
  return {
    id: note.id,
    sessionId: viewer.sessionId,
    userId: viewer.userId,
    content: note.content,
    carryForwardSelected: note.carryForward,
    consentToShareWithPartner: note.carriedIntoCheckinId !== null,
    shareConsentAt: iso(sharedAt),
    selectedForCheckinId: note.carriedIntoCheckinId,
    createdAt: note.createdAt.toISOString(),
    updatedAt: note.updatedAt.toISOString(),
  };
}

export async function listTendingBetweenPeriodNotes(
  sessionId: string,
  userId: string,
): Promise<TendingBetweenPeriodNoteDTO[]> {
  const viewer = await viewerFor(sessionId, userId);
  const notes = await prisma.followUpNote.findMany({
    where: { sessionId: viewer.sessionId, userId: viewer.userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { carriedIntoCheckin: { select: { submittedAt: true } } },
  });
  return notes.map(n => toNoteDTO(viewer, n, n.carriedIntoCheckin?.submittedAt ?? null));
}

export async function createTendingBetweenPeriodNote(args: {
  sessionId: string;
  userId: string;
  content: string;
}): Promise<TendingBetweenPeriodNoteDTO> {
  const viewer = await viewerFor(args.sessionId, args.userId);
  if (viewer.sessionStatus !== 'RESOLVED') {
    throw new TendingInvalidStateError('Between-period Tending notes require a resolved session');
  }
  const note = await prisma.followUpNote.create({
    data: {
      sessionId: viewer.sessionId,
      userId: viewer.userId,
      content: args.content,
    },
  });
  return toNoteDTO(viewer, note, null);
}

export async function listTendingHistory(sessionId: string, userId: string): Promise<TendingHistoryCycleDTO[]> {
  const viewer = await viewerFor(sessionId, userId);
  const entries = await loadFollowUpsForParticipant(sessionId, viewer);
  const byId = new Map(entries.map(e => [e.id, e]));
  const [checkins, cycles, reminders] = await Promise.all([
    loadCheckins(
      entries.map(e => e.id),
      viewer,
    ),
    loadCycles(sessionId),
    loadReminders(
      viewer,
      entries.map(e => e.id),
    ),
  ]);
  const cycleOf = new Map(cycles.map(c => [c.followUpId, c]));
  return checkins
    .filter(c => c.userId === viewer.userId)
    .sort((a, b) => b.submittedAt.getTime() - a.submittedAt.getTime())
    .slice(0, 20)
    .map(c => {
      const entry = byId.get(c.followUpId);
      const cycle = entry?.scope === 'SHARED' ? cycleOf.get(c.followUpId) : undefined;
      return {
        checkinId: c.id,
        sessionId,
        userId: viewer.userId,
        submittedAt: c.submittedAt.toISOString(),
        continueChoice: c.continueChoice,
        nextAction: c.nextAction,
        reflectionSummary: c.reflectionSummary,
        entryReviews: c.payload.entryOutcomes.map(o => ({
          tendingEntryId: o.followUpId,
          summary: byId.get(o.followUpId)?.summary ?? null,
          scope: (byId.get(o.followUpId)?.scope ?? 'SHARED') as TendingEntryScope,
          followThroughStatus: o.followThroughStatus,
          helpfulnessStatus: o.helpfulnessStatus,
          blockerCategories: o.blockerCategories,
          whatHappened: o.whatHappened,
          helpedNeed: o.helpedNeed,
          stillWorthTrying: o.stillWorthTrying,
        })),
        needOutcomes: needOutcomeDTOs(viewer, c),
        adjustments: adjustmentDTOs(viewer, c),
        reminders: reminders.filter(r => r.followUpId === c.followUpId).map(r => toReminderDTO(viewer, r)),
        coordinationStatus: cycle?.status ?? null,
        coordinationSummary: cycle ? cycleSummary(cycle.status) : null,
      };
    });
}

async function getEntryForViewer(entryId: string, userId: string): Promise<{ viewer: Viewer; entry: FollowUpRow }> {
  const row = (await prisma.followUp.findUnique({
    where: { id: entryId },
    select: FOLLOW_UP_SELECT,
  })) as FollowUpRow | null;
  if (!row) throw new TendingNotFoundError();
  const viewer = await viewerFor(row.sessionId, userId).catch(() => {
    throw new TendingNotFoundError();
  });
  const visible = row.scope === 'SHARED' || row.ownerUserId === viewer.userId || row.optedInShared;
  if (!visible) throw new TendingNotFoundError();
  return { viewer, entry: row };
}

async function entryDTO(entryId: string, viewer: Viewer): Promise<TendingEntryDTO> {
  const row = (await prisma.followUp.findUnique({ where: { id: entryId }, select: FOLLOW_UP_SELECT })) as FollowUpRow;
  return (await entryDTOs(viewer, [row]))[0];
}

// ============================================================================
// Participant writes (APP connection)
// ============================================================================

export async function setIndividualEntryShare(args: {
  entryId: string;
  userId: string;
  optedInShared: boolean;
}): Promise<TendingEntryDTO> {
  const { viewer, entry } = await getEntryForViewer(args.entryId, args.userId);
  if (entry.scope !== 'INDIVIDUAL') throw new TendingInvalidStateError('Only INDIVIDUAL entries can be shared');
  if (entry.ownerUserId !== viewer.userId) throw new TendingForbiddenError();

  // spec §1.5 follow_up: U owner — the owner's opt-in is the owner's write.
  await prisma.followUp.update({ where: { id: entry.id }, data: { optedInShared: args.optedInShared } });

  try {
    await publishSessionEvent(
      entry.sessionId,
      'notification.pending_action',
      {
        kind: args.optedInShared ? 'tending_entry_shared' : 'tending_entry_unshared',
        tendingEntryId: args.entryId,
        ownerUserId: args.userId,
      },
      args.userId,
    );
  } catch (error) {
    logger.warn('[tending] Failed to publish share-toggle event', { entryId: args.entryId, error });
  }
  return entryDTO(entry.id, viewer);
}

/** Write one check-in row (the participant's, app connection), its payload validated first. */
async function insertCheckin(
  db: Pick<Prisma.TransactionClient, 'followUpCheckin'>,
  args: {
    followUpId: string;
    /** The participant's seat (the follow-up's session). */
    sessionId: string;
    userId: string;
    nextAction: TendingNextAction | null;
    continueChoice: ContinueChoice | null;
    reflectionSummary: string | null;
    payload: unknown;
    submittedAt: Date;
    /** Set for a SHARED follow-up: the check-in is the co-participant's to read (a share moment). */
    sharedInSession?: string | null;
  },
): Promise<string> {
  const payload = validateCheckinPayload(args.payload);
  const existing = await db.followUpCheckin.findUnique({
    where: {
      followUpId_sessionId_userId: { followUpId: args.followUpId, sessionId: args.sessionId, userId: args.userId },
    },
    select: { id: true },
  });
  if (existing) throw new TendingInvalidStateError('You have already checked in on this Tending entry');
  const row = await db.followUpCheckin.create({
    data: {
      followUpId: args.followUpId,
      sessionId: args.sessionId,
      userId: args.userId,
      nextAction: args.nextAction,
      continueChoice: args.continueChoice,
      reflectionSummary: args.reflectionSummary,
      payload,
      submittedAt: args.submittedAt,
    },
    select: { id: true },
  });
  if (args.sharedInSession) {
    // Share moment (writer-principal rule): a SHARED check-in, with the notes
    // copied into its payload, is read by the co-participant. W13 re-encrypts here.
    await reencryptForSession(
      {
        moment: 'checkin-shared-submit',
        sessionId: args.sharedInSession,
        rows: [{ table: 'follow_up_checkin', id: row.id }],
      },
      db,
    );
  }
  return row.id;
}

/**
 * After a check-in on an INDIVIDUAL follow-up: its owner's check-in completes it. A SHARED one is a coordination
 * cycle: `holdOrResolveSharedCycle`.
 */
async function completeIndividualEntryAsJob(entry: FollowUpRow, now: Date): Promise<void> {
  await setFollowUpStatusAsJob(entry.id, 'COMPLETED', { completedAt: now, from: ['OPEN', 'PARTIAL'] });
}

/** The follow-up's response window has closed (response_deadline_at; NULL = no window): it takes no check-in. */
function pastResponseDeadline(entry: Pick<FollowUpRow, 'responseDeadlineAt'>, now: Date): boolean {
  return entry.responseDeadlineAt !== null && entry.responseDeadlineAt <= now;
}

/** What a shared follow-up's coordination cycle comes to, once every present human has checked in. */
export type SharedCycleOutcome =
  /** The agreement continues: this follow-up COMPLETED and its next round SCHEDULED. */
  | 'NEXT_ROUND'
  /** This follow-up COMPLETED, with no further round. */
  | 'COMPLETED'
  /** COMPLETED, and the session RESOLVED (everyone chose full closure and no need is still open). */
  | 'FULL_CLOSURE'
  /** COMPLETED, and a linked new process started (everyone chose it). */
  | 'NEW_PROCESS';

/**
 * The coordinated result of a shared follow-up's check-ins (work-k5fk.38; product rules: Tending "finish" goal,
 * chunk 2 — conservative overlap). A shared outcome needs everyone's choice:
 *
 *   - everyone EXTEND, and not (a failed follow-through AND a still-open need)  → NEXT_ROUND;
 *   - everyone FULL_CLOSURE, and no submitted need still open                    → FULL_CLOSURE;
 *   - everyone EXTEND or PARTIAL_CLOSURE (at least one partial): everyone marked this entry RESOLVED → COMPLETED,
 *     else → NEXT_ROUND (unresolved shared entries continue unless both close them);
 *   - everyone NEW_PROCESS                                                       → NEW_PROCESS (partner consent:
 *     both chose it);
 *   - anything else (mixed choices, ANOTHER_ROUND, a failed extension)          → COMPLETED: no new shared
 *     obligation without agreement, full closure honoured; either partner can start a re-entry.
 *
 * Pure: the caller has read every check-in (each participant may, once they have checked in themselves).
 */
export function coordinateSharedCheckins(
  followUpId: string,
  checkins: Array<Pick<CheckinRow, 'continueChoice' | 'payload'>>,
): SharedCycleOutcome {
  const choices = checkins.map(c => c.continueChoice);
  const every = (...allowed: ContinueChoice[]) =>
    choices.length > 0 && choices.every(c => c !== null && allowed.includes(c));
  const failed = checkins.some(c =>
    c.payload.entryOutcomes.some(
      o =>
        o.followThroughStatus === TendingFollowThroughStatus.DID_NOT_HAPPEN ||
        o.helpfulnessStatus === TendingHelpfulnessStatus.DID_NOT_HELP ||
        o.stillWorthTrying === false,
    ),
  );
  const stillOpen = checkins.some(c =>
    c.payload.needOutcomes.some(o =>
      [
        TendingNeedResolutionStatus.STILL_OPEN,
        TendingNeedResolutionStatus.CHANGED,
        TendingNeedResolutionStatus.NOT_SURE,
      ].includes(o.resolutionStatus),
    ),
  );
  if (every(ContinueChoice.EXTEND)) return failed && stillOpen ? 'COMPLETED' : 'NEXT_ROUND';
  if (every(ContinueChoice.FULL_CLOSURE)) return stillOpen ? 'COMPLETED' : 'FULL_CLOSURE';
  if (every(ContinueChoice.EXTEND, ContinueChoice.PARTIAL_CLOSURE)) {
    const everyoneClosed = checkins.every(c =>
      c.payload.partialClosures.some(
        p => p.followUpId === followUpId && p.resolution === PartialClosureResolution.RESOLVED,
      ),
    );
    return everyoneClosed ? 'COMPLETED' : 'NEXT_ROUND';
  }
  if (every(ContinueChoice.NEW_PROCESS)) return 'NEW_PROCESS';
  return 'COMPLETED';
}

const SHARED_OUTCOME_SUMMARY: Record<SharedCycleOutcome, string> = {
  NEXT_ROUND: 'Everyone chose to continue. The shared agreement has another check-in.',
  COMPLETED: 'Everyone has checked in. This shared check-in is complete, with no further round scheduled.',
  FULL_CLOSURE: 'Everyone chose full closure. The shared agreement is complete.',
  NEW_PROCESS: 'Everyone chose a new process. A linked session has been started.',
};

/**
 * After the caller's check-in on a SHARED follow-up (its coordination cycle; work-k5fk.38). While someone present
 * has not checked in it is held PARTIAL. The check-in that completes the set resolves it, in the same request — no
 * job: the outcome (`coordinateSharedCheckins`) is applied exactly once. The worker's compare-and-set
 * (OPEN | PARTIAL → COMPLETED, with the next round in the same transaction) decides who applies it; a concurrent
 * request, a retry or the timeout job finds the cycle no longer open and does nothing. Of two concurrent last
 * check-ins at least one sees both (each counts after its own commit), and only one wins. The PARTIAL move is a
 * compare-and-set too (from OPEN only), so a slow first check-in never reopens a resolved cycle.
 *
 * The resolution reads the check-ins as the caller, who may read their co-participant's now that they have
 * checked in themselves (follow_up_checkin app_select). It publishes one content-free event, after the commit.
 */
async function holdOrResolveSharedCycle(
  viewer: Viewer,
  entry: FollowUpRow,
  now: Date,
  handoff: () => string,
  alreadyStartedSessionId?: string,
): Promise<{ outcome: SharedCycleOutcome; nextScheduledFor: Date | null; newSessionId?: string } | null> {
  const checkins = await loadCheckins([entry.id], viewer);
  const submitted = new Set(checkins.map(c => c.userId));
  if (!viewer.humans.every(u => submitted.has(u))) {
    await setFollowUpStatusAsJob(entry.id, 'PARTIAL', { from: ['OPEN'] });
    return null;
  }
  const outcome = coordinateSharedCheckins(entry.id, checkins);
  const nextScheduledFor = outcome === 'NEXT_ROUND' ? addDays(now, DEFAULT_EXTENSION_DAYS) : null;
  // The worker is scoped to the follow-up's session: the next round's INSERT requires it (t_session_scope_worker).
  const won = await withSessionScope(entry.sessionId, () =>
    getWorkerPrisma().$transaction(async tx => {
      const moved = await setFollowUpStatusAsJob(
        entry.id,
        'COMPLETED',
        { completedAt: now, from: ['OPEN', 'PARTIAL'] },
        tx,
      );
      if (moved === 0) return false;
      if (nextScheduledFor) await insertNextRoundAsJob(entry, nextScheduledFor, tx);
      return true;
    }),
  );
  if (!won) return null;

  let newSessionId: string | undefined;
  if (outcome === 'FULL_CLOSURE') {
    // As the caller, a current participant (as the one-sided FULL_CLOSURE path).
    await prisma.$executeRaw`SELECT app.session_set_status(${viewer.sessionId}::uuid, 'RESOLVED'::session_status)`;
  } else if (outcome === 'NEW_PROCESS' && !alreadyStartedSessionId) {
    newSessionId = await startLinkedProcess(viewer, handoff(), now);
  }
  try {
    await publishSessionEvent(entry.sessionId, 'notification.pending_action', {
      kind: 'tending_coordination_resolved',
      coordinationCycleId: entry.id,
      resultSummary: SHARED_OUTCOME_SUMMARY[outcome],
      nextScheduledFor: nextScheduledFor?.toISOString() ?? null,
      ...(newSessionId ? { newSessionId } : {}),
    });
  } catch (error) {
    logger.warn('[tending] Failed to publish coordination resolved event', { followUpId: entry.id, error });
  }
  return { outcome, nextScheduledFor, newSessionId };
}

export async function submitTendingResponse(args: {
  entryId: string;
  userId: string;
  status: string;
  reflection?: string;
  continueChoice?: ContinueChoice;
}): Promise<TendingEntryDTO> {
  const { viewer, entry } = await getEntryForViewer(args.entryId, args.userId);
  if (entry.scope === 'INDIVIDUAL' && entry.ownerUserId !== viewer.userId) throw new TendingForbiddenError();
  if (entry.status === 'SCHEDULED') throw new TendingInvalidStateError('Tending entry is not open yet');
  const now = new Date();
  if (
    entry.status === 'CANCELLED' ||
    entry.status === 'EXPIRED' ||
    entry.status === 'COMPLETED' ||
    pastResponseDeadline(entry, now)
  ) {
    throw new TendingInvalidStateError('Tending entry is no longer accepting responses');
  }
  await prisma.$transaction(tx =>
    insertCheckin(tx, {
      followUpId: entry.id,
      sessionId: viewer.sessionId,
      userId: viewer.userId,
      nextAction: null,
      continueChoice: args.continueChoice ?? null,
      reflectionSummary: args.reflection ?? null,
      sharedInSession: entry.scope === 'SHARED' ? entry.sessionId : null,
      payload: {
        ...emptyFollowUpCheckinPayload(),
        responses: [
          {
            followUpId: entry.id,
            status: args.status,
            reflection: args.reflection ?? null,
            continueChoice: args.continueChoice ?? null,
          },
        ],
      },
      submittedAt: now,
    }),
  );
  if (entry.scope === 'INDIVIDUAL') await completeIndividualEntryAsJob(entry, now);
  else
    await holdOrResolveSharedCycle(viewer, entry, now, () =>
      buildNewProcessHandoffSummary({ reflection: args.reflection ?? '' }),
    );

  await publishSessionEvent(
    entry.sessionId,
    'notification.pending_action',
    { kind: 'tending_response_submitted', tendingEntryId: args.entryId, submittedBy: args.userId },
    args.userId,
  );
  return entryDTO(entry.id, viewer);
}

/**
 * The re-entry context. Defense in depth (fix round 1, Critical 1): the
 * re-entry is the participant's own INDIVIDUAL follow-up (below), AND its
 * summary carries only shared material — every need by its need_share
 * text (never the owner's label, even their own), shared proposals and the
 * agreements; individual commitments only once shared (`shared_at`).
 */
async function buildReentrySummary(viewer: Viewer, intent?: string): Promise<string> {
  const [closure, items, agreements, proposals, needs] = await Promise.all([
    loadClosure(viewer.sessionId),
    loadClosureItems(viewer.sessionId),
    loadAgreements(viewer.sessionId),
    loadProposals(viewer.sessionId, viewer),
    loadStage4Needs(viewer.sessionId, viewer),
  ]);
  const commitments = proposals.filter(p => items.individualCommitmentIds.includes(p.id) && p.sharedAt !== null);
  const open = needs.filter(n => items.openNeedIds.includes(n.id));
  const agreed = agreements.filter(a => a.status === 'AGREED');
  return [
    'Passive Tending re-entry context.',
    closure ? `Stage 4 closed as ${closure.kind}: ${closure.summary}` : null,
    intent ? `User intent: ${intent}` : null,
    agreed.length ? `Shared agreements: ${agreed.map(a => a.description).join('; ')}` : null,
    commitments.length ? `Individual commitments: ${commitments.map(p => p.description).join('; ')}` : null,
    open.length ? `Still-open needs: ${open.map(n => n.sharedText).join('; ')}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * A user-initiated re-entry is the participant's OWN follow-up: scope
 * INDIVIDUAL with them as owner (spec §1.5 RLS: an INDIVIDUAL follow-up is
 * read only by its owner unless they opt in), so its summary never reaches
 * the co-participant's Tending list, Stage 4 preview or prompt.
 */
export async function createPassiveReentry(args: {
  sessionId: string;
  userId: string;
  intent?: string;
}): Promise<TendingEntryDTO> {
  const viewer = await viewerFor(args.sessionId, args.userId);
  if (viewer.sessionStatus !== 'RESOLVED') {
    throw new TendingInvalidStateError('Passive Tending re-entry requires a resolved session');
  }
  const now = new Date();
  const summary = await buildReentrySummary(viewer, args.intent);
  // spec §1.5 follow_up: I member — a re-entry is the member's own write.
  const row = await prisma.followUp.create({
    data: {
      sessionId: args.sessionId,
      type: 'USER_INITIATED_REENTRY',
      scope: 'INDIVIDUAL',
      ownerUserId: viewer.userId,

      status: 'OPEN',
      openedAt: now,
      summary,
    },
    select: { id: true },
  });
  return entryDTO(row.id, viewer);
}

export async function publishPartnerInvolvingReentryChoice(args: {
  sessionId: string;
  userId: string;
  tendingEntryId: string;
}): Promise<void> {
  await publishSessionEvent(
    args.sessionId,
    'notification.pending_action',
    { kind: 'tending_reentry_partner_action_requested', tendingEntryId: args.tendingEntryId, createdBy: args.userId },
    args.userId,
  );
}

// ============================================================================
// The structured check-in
// ============================================================================

export type SubmitTendingCheckinResult = {
  entries: TendingEntryDTO[];
  checkin?: TendingCheckinDTO;
  coordinationCycle?: TendingCoordinationCycleDTO;
  newSessionId?: string;
  continueChoice: ContinueChoice;
  nextScheduledFor?: Date | null;
};

function nextActionFromChoice(choice: ContinueChoice): TendingNextAction {
  switch (choice) {
    case ContinueChoice.FULL_CLOSURE:
      return TendingNextAction.FULL_CLOSURE;
    case ContinueChoice.EXTEND:
      return TendingNextAction.EXTEND;
    case ContinueChoice.NEW_PROCESS:
      return TendingNextAction.NEW_PROCESS;
    case ContinueChoice.PARTIAL_CLOSURE:
      return TendingNextAction.PARTIAL_CLOSURE;
    case ContinueChoice.ANOTHER_ROUND:
      return TendingNextAction.REOPEN_STRATEGY_WORK;
  }
}

export function recommendTendingNextAction(args: {
  continueChoice: ContinueChoice;
  entryOutcomes?: TendingCheckinEntryOutcomeInput[];
  needOutcomes?: TendingCheckinNeedOutcomeInput[];
}): TendingNextAction {
  const hasStillOpenNeed = (args.needOutcomes ?? []).some(
    o =>
      o.resolutionStatus === TendingNeedResolutionStatus.STILL_OPEN ||
      o.resolutionStatus === TendingNeedResolutionStatus.CHANGED,
  );
  const hasWeakFollowThrough = (args.entryOutcomes ?? []).some(
    o =>
      o.followThroughStatus === TendingFollowThroughStatus.DID_NOT_HAPPEN ||
      o.helpfulnessStatus === TendingHelpfulnessStatus.DID_NOT_HELP ||
      o.stillWorthTrying === false,
  );
  const hasPartialFollowThrough = (args.entryOutcomes ?? []).some(
    o =>
      o.followThroughStatus === TendingFollowThroughStatus.PARTLY_HAPPENED ||
      o.helpfulnessStatus === TendingHelpfulnessStatus.PARTLY_HELPED ||
      (o.blockerCategories?.length ?? 0) > 0,
  );
  const hasOnlyResolvedNeeds =
    (args.needOutcomes?.length ?? 0) > 0 &&
    args.needOutcomes!.every(o => o.resolutionStatus === TendingNeedResolutionStatus.RESOLVED);
  if (hasStillOpenNeed && hasWeakFollowThrough) return TendingNextAction.REOPEN_STRATEGY_WORK;
  if (hasStillOpenNeed || hasPartialFollowThrough) return TendingNextAction.ADJUST_COMMITMENT;
  if (hasOnlyResolvedNeeds && args.continueChoice === ContinueChoice.FULL_CLOSURE)
    return TendingNextAction.FULL_CLOSURE;
  return nextActionFromChoice(args.continueChoice);
}

function buildNewProcessHandoffSummary(args: {
  reflection: string;
  entryOutcomes?: TendingCheckinEntryOutcomeInput[];
  needOutcomes?: Array<{
    needLabel: string;
    resolutionStatus: string;
    changedNeedLabel?: string | null;
    note?: string | null;
  }>;
}): string {
  const lines: Array<string | null> = ['Prior Tending handoff for linked new process.', args.reflection || null];
  for (const o of args.entryOutcomes ?? []) {
    lines.push(
      [
        `Entry ${o.tendingEntryId}: ${o.followThroughStatus}`,
        o.helpfulnessStatus ? `helpfulness=${o.helpfulnessStatus}` : null,
        o.blockerCategories?.length ? `blockers=${o.blockerCategories.join(', ')}` : null,
        o.whatHappened ? `what happened=${o.whatHappened}` : null,
        o.helpedNeed ? `need impact=${o.helpedNeed}` : null,
      ]
        .filter(Boolean)
        .join('; '),
    );
  }
  for (const o of args.needOutcomes ?? []) {
    lines.push(
      [
        `Need "${o.needLabel}": ${o.resolutionStatus}`,
        o.changedNeedLabel ? `changed to "${o.changedNeedLabel}"` : null,
        o.note ? `note=${o.note}` : null,
      ]
        .filter(Boolean)
        .join('; '),
    );
  }
  return lines.filter(Boolean).join('\n');
}

/**
 * A need outcome names a shared need by its `need_share` id; its label is the
 * SHARED text (a SHARED-scope check-in is read by the co-participant — the
 * owner's private label must not ride into it).
 */
async function normalizeNeedOutcomes(
  viewer: Viewer,
  outcomes: TendingCheckinNeedOutcomeInput[] = [],
): Promise<FollowUpCheckinPayload['needOutcomes']> {
  const ids = outcomes.map(o => o.needId).filter((id): id is string => Boolean(id));
  const shared = ids.length
    ? await prisma.needShare.findMany({
        where: { needId: { in: ids }, sessionId: viewer.sessionId },
        select: { needId: true, sharedText: true, userId: true },
      })
    : [];
  const byId = new Map(shared.map(s => [s.needId, s]));
  // A needId names one of this session's shared needs (the coverage rows the
  // client got from GET /stage4). Anything else — no such need, a need of
  // another session, an unshared need — is refused alike, so the answer never
  // says whether the id exists elsewhere (work-yvt0). It used to be dropped
  // silently and the outcome stored as an unlinked label.
  if (ids.some(id => !byId.has(id))) {
    throw new TendingInvalidStateError('Need outcome references a need not shared in this session');
  }
  return outcomes.map(o => {
    const s = o.needId ? byId.get(o.needId) : undefined;
    return {
      needId: s ? s.needId : null,
      needLabel: s ? s.sharedText : o.needLabel,
      // The need's owner; for an unlinked outcome, the named user only if they are of this session.
      sourceUserId: s ? s.userId : o.sourceUserId && viewer.members.includes(o.sourceUserId) ? o.sourceUserId : null,

      resolutionStatus: o.resolutionStatus,
      note: o.note ?? null,
      changedNeedLabel: o.changedNeedLabel ?? null,
      nextAction: o.nextAction ?? null,
    };
  });
}

export async function submitTendingCheckin(args: {
  sessionId: string;
  userId: string;
  orientations: TendingCheckinOrientations;
  entryOutcomes?: TendingCheckinEntryOutcomeInput[];
  needOutcomes?: TendingCheckinNeedOutcomeInput[];
  reminders?: TendingReminderInput[];
  adjustments?: TendingAdjustmentInput[];
  includedBetweenPeriodNoteIds?: string[];
  shareBetweenPeriodNoteIds?: string[];
  nextAction?: TendingNextAction;
  resolvedEnoughOverride?: boolean;
  resolvedEnoughOverrideNote?: string;
  now?: Date;
}): Promise<SubmitTendingCheckinResult> {
  const now = args.now ?? new Date();
  const viewer = await viewerFor(args.sessionId, args.userId);

  const open = (await loadFollowUpsForParticipant(args.sessionId, viewer)).filter(
    e =>
      (e.status === 'OPEN' || e.status === 'PARTIAL') &&
      !pastResponseDeadline(e, now) &&
      (e.scope === 'SHARED' || e.ownerUserId === viewer.userId),
  );
  if (open.length === 0) throw new TendingInvalidStateError('No open Tending entries to check in on');
  const already = new Set(
    (
      await prisma.followUpCheckin.findMany({
        where: { followUpId: { in: open.map(e => e.id) }, sessionId: viewer.sessionId, userId: viewer.userId },
        select: { followUpId: true },
      })
    ).map(c => c.followUpId),
  );
  const openEntries = open.filter(e => !already.has(e.id));
  if (openEntries.length === 0)
    throw new TendingInvalidStateError('You have already checked in on every open Tending entry');

  const choice = args.orientations.whatComesNext.continueChoice;
  const nextAction =
    args.nextAction ??
    args.orientations.whatComesNext.nextAction ??
    recommendTendingNextAction({
      continueChoice: choice,
      entryOutcomes: args.entryOutcomes,
      needOutcomes: args.needOutcomes,
    });
  const openIds = new Set(openEntries.map(e => e.id));

  // --- Validation (as before) -----------------------------------------------
  const included = Array.from(new Set(args.includedBetweenPeriodNoteIds ?? []));
  const shareIds = Array.from(new Set(args.shareBetweenPeriodNoteIds ?? []));
  if (shareIds.some(id => !included.includes(id))) {
    throw new TendingInvalidStateError('Shared between-period notes must also be selected for carry-forward');
  }
  const referenced = Array.from(new Set([...included, ...shareIds]));
  const notes = referenced.length
    ? await prisma.followUpNote.findMany({
        where: { id: { in: referenced }, sessionId: viewer.sessionId, userId: viewer.userId },
        select: { id: true, content: true, createdAt: true },
      })
    : [];
  if (notes.length !== referenced.length) {
    throw new TendingInvalidStateError('Between-period note references a non-private or non-session note');
  }
  for (const o of args.entryOutcomes ?? []) {
    if (!openIds.has(o.tendingEntryId))
      throw new TendingInvalidStateError('Entry outcome references a non-open Tending entry');
  }
  const reminderInputs = [...(args.reminders ?? []), ...(args.orientations.whatComesNext.reminders ?? [])];
  for (const r of reminderInputs) {
    if (Number.isNaN(new Date(r.remindAt).getTime())) {
      throw new TendingInvalidStateError('Reminder remindAt must be a valid instant');
    }
    if (r.tendingEntryId && !openIds.has(r.tendingEntryId)) {
      throw new TendingInvalidStateError('Reminder references a non-open Tending entry');
    }
    if (r.scope === TendingReminderScope.SHARED) {
      const linked = r.tendingEntryId ? openEntries.find(e => e.id === r.tendingEntryId) : null;
      if (!linked || linked.scope !== 'SHARED')
        throw new TendingInvalidStateError('Shared reminders require a shared Tending entry');
    }
  }
  for (const a of args.adjustments ?? []) {
    if (!openIds.has(a.tendingEntryId))
      throw new TendingInvalidStateError('Adjustment references a non-open Tending entry');
    const linked = openEntries.find(e => e.id === a.tendingEntryId);
    if (linked?.scope === 'INDIVIDUAL' && linked.ownerUserId !== viewer.userId) throw new TendingForbiddenError();
  }
  if (choice === ContinueChoice.FULL_CLOSURE && !args.resolvedEnoughOverride) {
    if ((args.needOutcomes ?? []).some(o => o.resolutionStatus !== TendingNeedResolutionStatus.RESOLVED)) {
      throw new TendingInvalidStateError(
        'Full closure requires submitted needs to be resolved or an explicit resolved-enough override',
      );
    }
  }
  const reflection = [
    args.orientations.whatWorked.reflection ? `What worked: ${args.orientations.whatWorked.reflection}` : null,
    args.orientations.whereMoreSupport.reflection
      ? `Where more support: ${args.orientations.whereMoreSupport.reflection}`
      : null,
    args.resolvedEnoughOverride
      ? `Resolved-enough override: ${args.resolvedEnoughOverrideNote ?? 'User explicitly chose to proceed.'}`
      : null,
  ]
    .filter(Boolean)
    .join('\n');

  // --- The payload of each follow-up's check-in ------------------------------
  const needOutcomes = await normalizeNeedOutcomes(viewer, args.needOutcomes);
  const resolutions = args.orientations.whatComesNext.partialClosure ?? {};
  const sharedNotes = notes.filter(n => shareIds.includes(n.id));
  // Ruling R34 (fix round 1): a SHARED follow-up's check-in is read by the
  // co-participant (spec §1.5 RLS), so PRIVATE-scope items — adjustments
  // whose privacyScope is PRIVATE (the default) and the per-entry notes —
  // never go into its payload; they become the participant's own
  // follow_up_note rows (P-class) instead. An INDIVIDUAL follow-up's check-in
  // is the owner's alone and keeps them.
  const isPrivateAdjustment = (a: TendingAdjustmentInput) =>
    (a.privacyScope ?? TendingReminderScope.PRIVATE) === TendingReminderScope.PRIVATE;
  const privateNotesFor = (entry: FollowUpRow): string[] => {
    if (entry.scope !== 'SHARED') return [];
    const out: string[] = [];
    for (const a of (args.adjustments ?? []).filter(x => x.tendingEntryId === entry.id && isPrivateAdjustment(x))) {
      out.push(
        [
          `Private adjustment (Tending entry ${entry.id})`,
          a.revisedCommitmentText ? `revised commitment: ${a.revisedCommitmentText}` : null,
          a.revisedCadence ? `cadence: ${a.revisedCadence}` : null,
          a.revisedScope ? `scope: ${a.revisedScope}` : null,
          a.revisedSuccessCriteria ? `success: ${a.revisedSuccessCriteria}` : null,
          a.reason ? `reason: ${a.reason}` : null,
          a.blockerAddressed?.length ? `blockers addressed: ${a.blockerAddressed.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join('; '),
      );
    }
    const worked = args.orientations.whatWorked.perEntryNotes?.[entry.id];
    const support = args.orientations.whereMoreSupport.perEntryNotes?.[entry.id];
    if (worked) out.push(`Entry note (Tending entry ${entry.id}) - what worked: ${worked}`);
    if (support) out.push(`Entry note (Tending entry ${entry.id}) - more support: ${support}`);
    return out;
  };
  const payloadFor = (entry: FollowUpRow, primary: boolean): FollowUpCheckinPayload => ({
    entryOutcomes: (args.entryOutcomes ?? [])
      .filter(o => o.tendingEntryId === entry.id)
      .map(o => ({
        followUpId: o.tendingEntryId,
        followThroughStatus: o.followThroughStatus,
        helpfulnessStatus: o.helpfulnessStatus ?? null,
        blockerCategories: o.blockerCategories ?? [],
        whatHappened: o.whatHappened ?? null,
        helpedNeed: o.helpedNeed ?? null,
        blockerNote: o.blockerNote ?? o.note ?? null,
        stillWorthTrying: o.stillWorthTrying ?? null,
      })),
    // Session-wide answers ride on the first follow-up's check-in only.
    needOutcomes: primary ? needOutcomes : [],
    adjustments: (args.adjustments ?? [])
      .filter(a => a.tendingEntryId === entry.id && !(entry.scope === 'SHARED' && isPrivateAdjustment(a)))
      .map(a => ({
        followUpId: a.tendingEntryId,
        privacyScope: a.privacyScope ?? TendingReminderScope.PRIVATE,
        revisedCommitmentText: a.revisedCommitmentText ?? null,
        revisedCadence: a.revisedCadence ?? null,
        revisedScope: a.revisedScope ?? null,
        revisedSuccessCriteria: a.revisedSuccessCriteria ?? null,
        reason: a.reason ?? null,
        blockerAddressed: a.blockerAddressed ?? [],
      })),
    partialClosures:
      choice === ContinueChoice.PARTIAL_CLOSURE
        ? [{ followUpId: entry.id, resolution: resolutions[entry.id] ?? PartialClosureResolution.CONTINUING }]
        : [],
    responses: [
      {
        followUpId: entry.id,
        status: 'CHECKIN',
        reflection:
          [
            reflection || null,
            entry.scope !== 'SHARED' && args.orientations.whatWorked.perEntryNotes?.[entry.id]
              ? `Entry note - what worked: ${args.orientations.whatWorked.perEntryNotes[entry.id]}`
              : null,
            entry.scope !== 'SHARED' && args.orientations.whereMoreSupport.perEntryNotes?.[entry.id]
              ? `Entry note - more support: ${args.orientations.whereMoreSupport.perEntryNotes[entry.id]}`
              : null,
          ]
            .filter(Boolean)
            .join('\n') || null,
        continueChoice: choice,
      },
    ],
    carriedNotes: primary
      ? sharedNotes.map(n => ({ noteId: n.id, content: n.content, createdAt: n.createdAt.toISOString() }))
      : [],
  });

  // Validate every payload before anything is written.
  const payloads = openEntries.map((e, i) => ({ entry: e, payload: validateCheckinPayload(payloadFor(e, i === 0)) }));

  // One transaction for every app-side write (check-ins, notes, private
  // notes, reminders): a failure leaves nothing behind, so a retry is never
  // refused as "already checked in". The job's status moves follow the commit.
  const { checkinIds, createdReminders } = await prisma.$transaction(async tx => {
    const ids: string[] = [];
    for (const { entry, payload } of payloads) {
      ids.push(
        await insertCheckin(tx, {
          followUpId: entry.id,
          sessionId: viewer.sessionId,
          userId: viewer.userId,
          nextAction,
          continueChoice: choice,
          reflectionSummary: reflection || null,
          payload,
          submittedAt: now,
          sharedInSession: entry.scope === 'SHARED' ? entry.sessionId : null,
        }),
      );
    }
    // Notes: included → carry_forward; shared → copied into the check-in, carried_into_checkin_id set.
    if (included.length) {
      await tx.followUpNote.updateMany({
        where: { id: { in: included }, sessionId: viewer.sessionId, userId: viewer.userId },
        data: { carryForward: true },
      });
    }
    if (shareIds.length) {
      await tx.followUpNote.updateMany({
        where: { id: { in: shareIds }, sessionId: viewer.sessionId, userId: viewer.userId },
        data: { carriedIntoCheckinId: ids[0] },
      });
    }
    // R34: the PRIVATE-scope items of SHARED follow-ups, as the participant's own notes.
    for (const { entry } of payloads) {
      for (const content of privateNotesFor(entry)) {
        await tx.followUpNote.create({
          data: { sessionId: viewer.sessionId, userId: viewer.userId, content },
        });
      }
    }
    const reminders: ReminderRow[] = [];
    for (const r of reminderInputs) {
      reminders.push(
        await tx.reminder.create({
          data: {
            userId: viewer.userId,
            followUpId: r.tendingEntryId ?? openEntries[0].id,
            // (follow_up_id, session_id) and (session_id, user_id) are keys (work-k5fk.9, C8): a follow-up of the
            // viewer's own session only
            sessionId: viewer.sessionId,
            scope: r.scope,
            remindAt: new Date(r.remindAt),
            cadence: r.cadence == null ? null : reminderCadenceOrThrow(r.cadence),
            note: r.note,
          },
        }),
      );
    }
    return { checkinIds: ids, createdReminders: reminders };
  });
  const primaryCheckinId = checkinIds[0];

  // --- State transitions -------------------------------------------------------
  let nextScheduledFor: Date | null = null;
  let newSessionId: string | undefined;
  const sharedEntries = openEntries.filter(e => e.scope === 'SHARED');
  const individualEntries = openEntries.filter(e => e.scope === 'INDIVIDUAL');

  // A shared follow-up is held for coordination: PARTIAL until every present human has checked in; the check-in
  // that completes the set resolves it, here, once (holdOrResolveSharedCycle).
  const handoff = () => buildNewProcessHandoffSummary({ reflection, entryOutcomes: args.entryOutcomes, needOutcomes });
  for (const e of sharedEntries) {
    const resolved = await holdOrResolveSharedCycle(viewer, e, now, handoff, newSessionId);
    if (resolved?.nextScheduledFor && !nextScheduledFor) nextScheduledFor = resolved.nextScheduledFor;
    if (resolved?.newSessionId) newSessionId = resolved.newSessionId;
  }

  const toTransition = sharedEntries.length ? individualEntries : openEntries;
  if (toTransition.length) {
    switch (choice) {
      case ContinueChoice.ANOTHER_ROUND:
      case ContinueChoice.FULL_CLOSURE:
        for (const e of toTransition) await setFollowUpStatusAsJob(e.id, 'COMPLETED', { completedAt: now });
        break;
      case ContinueChoice.EXTEND: {
        nextScheduledFor = addDays(now, DEFAULT_EXTENSION_DAYS);
        const allResolved =
          (args.needOutcomes?.length ?? 0) > 0 &&
          args.needOutcomes!.every(o => o.resolutionStatus === TendingNeedResolutionStatus.RESOLVED);
        for (const e of toTransition) {
          const outcome = (args.entryOutcomes ?? []).find(o => o.tendingEntryId === e.id);
          if (outcome?.stillWorthTrying === false || allResolved) {
            await setFollowUpStatusAsJob(e.id, 'COMPLETED', { completedAt: now });
          } else {
            await scheduleNextRoundAsJob(e, nextScheduledFor, now);
          }
        }
        break;
      }
      case ContinueChoice.PARTIAL_CLOSURE: {
        nextScheduledFor = addDays(now, DEFAULT_EXTENSION_DAYS);
        for (const e of toTransition) {
          if ((resolutions[e.id] ?? PartialClosureResolution.CONTINUING) === PartialClosureResolution.RESOLVED) {
            await setFollowUpStatusAsJob(e.id, 'COMPLETED', { completedAt: now });
          } else {
            await scheduleNextRoundAsJob(e, nextScheduledFor, now);
          }
        }
        break;
      }
      case ContinueChoice.NEW_PROCESS: {
        for (const e of toTransition) await setFollowUpStatusAsJob(e.id, 'COMPLETED', { completedAt: now });
        // With shared follow-ups in the check-in, a linked process involves the partner: it starts only when the
        // cycle resolves with every participant choosing it (holdOrResolveSharedCycle), never on one side's choice.
        if (sharedEntries.length === 0 && !newSessionId)
          newSessionId = await startLinkedProcess(viewer, handoff(), now);
        break;
      }
      default:
        throw new TendingInvalidStateError(`Unsupported continueChoice: ${choice as string}`);
    }
    if (choice === ContinueChoice.FULL_CLOSURE) {
      // As the caller, a current participant (work-k5fk.10.5: was the job's).
      await prisma.$executeRaw`SELECT app.session_set_status(${args.sessionId}::uuid, 'RESOLVED'::session_status)`;
    }
  }

  if (sharedEntries.length) {
    try {
      await publishSessionEvent(
        args.sessionId,
        'notification.pending_action',
        {
          kind: 'tending_checkin_submitted',
          continueChoice: choice,
          nextAction,
          submittedBy: args.userId,
          newSessionId,
        },
        args.userId,
      );
    } catch (error) {
      logger.warn('[tending] Failed to publish check-in event', { sessionId: args.sessionId, error });
    }
  }

  const refreshed = (await prisma.followUp.findMany({
    where: { id: { in: openEntries.map(e => e.id) } },
    orderBy: [{ scheduledFor: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    select: FOLLOW_UP_SELECT,
  })) as FollowUpRow[];
  const entries = await entryDTOs(viewer, refreshed);
  const [primaryCheckin] = await loadCheckins([openEntries[0].id], viewer).then(rows =>
    rows.filter(c => c.id === primaryCheckinId),
  );
  const cycles = sharedEntries.length ? await listTendingCoordinationCycles(args.sessionId, args.userId) : [];
  return {
    entries,
    checkin: primaryCheckin
      ? {
          id: primaryCheckin.id,
          sessionId: args.sessionId,
          userId: viewer.userId,
          coordinationCycleId: sharedEntries[0]?.id ?? null,
          nextAction: primaryCheckin.nextAction,
          continueChoice: primaryCheckin.continueChoice,
          reflectionSummary: primaryCheckin.reflectionSummary,
          submittedAt: primaryCheckin.submittedAt.toISOString(),
          createdAt: primaryCheckin.createdAt.toISOString(),
          entryOutcomes: entryOutcomeDTOs(viewer, primaryCheckin),
          needOutcomes: needOutcomeDTOs(viewer, primaryCheckin),
          reminders: createdReminders.map(r => toReminderDTO(viewer, r)),
          adjustments: adjustmentDTOs(viewer, primaryCheckin),
        }
      : undefined,
    coordinationCycle: cycles.find(c => sharedEntries.some(e => e.id === c.id)),
    newSessionId,
    continueChoice: choice,
    nextScheduledFor,
  };
}

/**
 * NEW_PROCESS: the current session RESOLVED, a new CREATED session linked
 * back to it (previous_session_id) with the caller as its first participant,
 * and the hand-off summary as a SYSTEM message in their MAIN conversation (the AI's, scoped to the new session).
 *
 * The partner joins it the one way a human is seated on the target — by accepting an invitation (participant
 * app_insert: nobody seats another human) — so the new session is created as createSession creates one: the
 * caller's seat with its display name, MAIN conversation and read state, and a PENDING invitation named for the
 * partner (review services F5, work-k5fk.34). Base put both members in the new session at once through their
 * shared relationship; the target has none. The invitation is addressed to the partner (app.invitation_address_partner:
 * claimed for them, nobody else can take it) and delivered to them — a push and an event on their user channel —
 * once the caller confirms the new session's topic, which is when it can be accepted (work-k5fk.38). The caller can
 * still share the link by hand; it works for the partner alone.
 */
async function startLinkedProcess(viewer: Viewer, handoff: string, now: Date): Promise<string> {
  // As the caller, a current participant of the session it resolves (work-k5fk.10.5: was the job's).
  await prisma.$executeRaw`SELECT app.session_set_status(${viewer.sessionId}::uuid, 'RESOLVED'::session_status)`;
  // What the caller calls the partner (their own nickname, else the name the partner went by): the invite name.
  const [me, partner] = await Promise.all([
    prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true, firstName: true } }),
    loadSessionPartner(viewer.sessionId, viewer.userId),
  ]);
  const inviteeName = partner ? partner.nickname || partner.firstName || partner.name || null : null;
  const { sessionId, conversationId } = await prisma.$transaction(async tx => {
    const session = await tx.session.create({
      data: {
        status: 'CREATED',
        previousSessionId: viewer.sessionId,
        topicFrame: 'Tending follow-up',
      },
      select: { id: true },
    });
    await tx.participant.create({
      // The caller starts the follow-up: its initiator (work-k5fk.2: no adder). The partner
      // is linked by previous_session_id, not by a relationship row, and joins by the invitation below.
      data: {
        sessionId: session.id,
        userId: viewer.userId,
        kind: 'human',
        addedByUserId: null,
        displayName: me?.name || me?.firstName || null,
      },
      select: { userId: true },
    });
    const conversation = await tx.conversation.create({
      data: { sessionId: session.id, userId: viewer.userId, kind: 'MAIN' },
      select: { id: true },
    });
    await tx.conversationReadState.create({ data: { sessionId: session.id, userId: viewer.userId } });
    const invitation = await tx.invitation.create({
      data: {
        sessionId: session.id,
        invitedByUserId: viewer.userId,
        inviteeName,
        expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
      },
      select: { id: true },
    });
    // Addressed to the partner (work-k5fk.38): claimed for them at once, so only they can open, accept or decline
    // it; they are notified when it becomes acceptable (invitation-delivery.ts, at the topic's confirmation).
    await tx.$queryRaw`SELECT app.invitation_address_partner(${invitation.id}::uuid)::text AS partner`;
    return { sessionId: session.id, conversationId: conversation.id };
  });
  // The new session is not the one the request is seated in: the AI's line names its scope (work-k5fk.10.5).
  await withSessionScope(sessionId, async () => {
    await createFacilitatorMessage({ conversationId, role: 'SYSTEM', content: handoff, createdAt: now });
  });
  return sessionId;
}

// ============================================================================
// Jobs (the WORKER connection, mwf_worker; work-k5fk.10.5)
// ============================================================================

/**
 * Open every due scheduled follow-up (sql_follow_up_due: status SCHEDULED by
 * scheduled_for) — runs as the worker. A SHARED follow-up gets its response
 * deadline (the coordination window) when it opens.
 */
export async function openDueTendingEntries(now = new Date()): Promise<{ opened: number; entryIds: string[] }> {
  const job = getWorkerPrisma();
  const due = await job.$queryRaw<
    Array<{ id: string; session_id: string; scope: 'SHARED' | 'INDIVIDUAL'; owner_user_id: string | null }>
  >`
    SELECT id, session_id, scope::text AS scope, owner_user_id FROM follow_up
    WHERE status = 'SCHEDULED' AND scheduled_for <= ${now}
      AND type IN ('SCHEDULED_SHARED_AGREEMENT', 'SCHEDULED_INDIVIDUAL_COMMITMENT')
    ORDER BY scheduled_for, id`;
  const entryIds: string[] = [];
  for (const entry of due) {
    const n = await job.$executeRaw`
      UPDATE follow_up SET status = 'OPEN', opened_at = ${now},
        response_deadline_at = CASE WHEN scope = 'SHARED' THEN ${addDays(now, DEFAULT_SHARED_RESPONSE_DEADLINE_DAYS)}::timestamptz
                                    ELSE response_deadline_at END
      WHERE id = ${entry.id}::uuid AND status = 'SCHEDULED'`;
    if (n === 0) continue;
    entryIds.push(entry.id);
    try {
      if (entry.scope === 'INDIVIDUAL' && entry.owner_user_id) {
        await publishUserEvent(entry.owner_user_id, 'session.updated', {
          sessionId: entry.session_id,
          kind: 'tending_checkin_opened',
          tendingEntryId: entry.id,
          scope: entry.scope,
        });
      } else {
        await publishSessionEvent(entry.session_id, 'notification.pending_action', {
          kind: 'tending_checkin_opened',
          tendingEntryId: entry.id,
          scope: entry.scope,
        });
      }
    } catch (error) {
      logger.warn('[tending] Failed to publish opened check-in event', { entryId: entry.id, error });
    }
  }
  return { opened: entryIds.length, entryIds };
}

/** The reminder_cadence enum (reminder.cadence): a recurrence choice. NULL and ONCE are one-shot. */
export const REMINDER_CADENCES = ['ONCE', 'WEEKLY', 'MONTHLY', 'EVERY_COUPLE_MONTHS'] as const;
export type ReminderCadenceValue = (typeof REMINDER_CADENCES)[number];

const REMINDER_CADENCE_ALIASES: Record<string, ReminderCadenceValue> = {
  EVERY_TWO_MONTHS: 'EVERY_COUPLE_MONTHS',
  BIMONTHLY: 'EVERY_COUPLE_MONTHS',
};

/**
 * The reminder_cadence member a client's cadence text names (case, spaces and
 * hyphens ignored; EVERY_TWO_MONTHS and BIMONTHLY mean EVERY_COUPLE_MONTHS),
 * or null when it names none.
 */
export function parseReminderCadence(input: string): ReminderCadenceValue | null {
  const n = input
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if ((REMINDER_CADENCES as readonly string[]).includes(n)) return n as ReminderCadenceValue;
  return REMINDER_CADENCE_ALIASES[n] ?? null;
}

/** parseReminderCadence for a value the route already validated; throws on anything else. */
function reminderCadenceOrThrow(input: string): ReminderCadenceValue {
  const cadence = parseReminderCadence(input);
  if (!cadence) throw new Error(`[reminder.cadence] not a reminder_cadence: ${input}`);
  return cadence;
}

function nextReminderDate(remindAt: Date, cadence: string | null): Date | null {
  const next = new Date(remindAt.getTime());
  switch (cadence ?? 'ONCE') {
    case 'WEEKLY':
      next.setUTCDate(next.getUTCDate() + 7);
      return next;
    case 'MONTHLY':
      next.setUTCMonth(next.getUTCMonth() + 1);
      return next;
    case 'EVERY_COUPLE_MONTHS':
      next.setUTCMonth(next.getUTCMonth() + 2);
      return next;
    default:
      return null;
  }
}

/** Deliver due reminders (sql_reminder_due) — the worker moves status / the next instant. */
export async function processDueTendingReminders(
  now = new Date(),
): Promise<{ delivered: number; reminderIds: string[] }> {
  const job = getWorkerPrisma();
  const due = await job.$queryRaw<
    Array<{
      id: string;
      follow_up_id: string | null;
      remind_at: Date;
      cadence: string | null;
      user_id: string;
      scope: string;
      note: string | null;
    }>
  >`
    SELECT r.id, r.follow_up_id, r.remind_at, r.cadence::text AS cadence, r.user_id, r.scope::text AS scope, NULL::text AS note
    FROM reminder r WHERE r.status = 'SCHEDULED' AND r.remind_at <= ${now} ORDER BY r.remind_at, r.id`;
  const reminderIds: string[] = [];
  for (const r of due) {
    const next = nextReminderDate(r.remind_at, r.cadence);
    if (next)
      await job.$executeRaw`UPDATE reminder SET remind_at = ${next}, status = 'SCHEDULED' WHERE id = ${r.id}::uuid`;
    else await job.$executeRaw`UPDATE reminder SET status = 'DELIVERED' WHERE id = ${r.id}::uuid`;
    reminderIds.push(r.id);
    try {
      const [fu] = r.follow_up_id
        ? await job.$queryRaw<
            Array<{ session_id: string }>
          >`SELECT session_id FROM follow_up WHERE id = ${r.follow_up_id}::uuid`
        : [];
      const payload = {
        kind: 'tending_reminder_due',
        reminderId: r.id,
        tendingEntryId: r.follow_up_id,
        scope: r.scope,
        userId: r.user_id,
      };
      if (r.scope === 'PRIVATE' || !fu) {
        await publishUserEvent(r.user_id, 'session.updated', { sessionId: fu?.session_id, ...payload });
      } else {
        await publishSessionEvent(fu.session_id, 'notification.pending_action', payload);
      }
    } catch (error) {
      logger.warn('[tending] Failed to publish reminder due event', { reminderId: r.id, error });
    }
  }
  return { delivered: reminderIds.length, reminderIds };
}

/**
 * Close the shared follow-ups whose response window has passed (work-k5fk.38) — runs as the worker, from the
 * open-due job. A SHARED follow-up still OPEN or PARTIAL at its response_deadline_at moves to EXPIRED
 * (v_follow_up_cycle: TIMED_OUT), in one statement: each row is moved by exactly one run, and a cycle the last
 * check-in resolved first (COMPLETED) is not touched. Nothing else happens to the shared agreement — no next round,
 * no new obligation for the absent partner — and nothing is revealed: the one check-in that was made stays its
 * author's (follow_up_checkin app_select shows a co-participant's only to someone who checked in too, and app_insert
 * takes no check-in once the window has closed). The worker reads no check-in: it needs none (no grant on
 * follow_up_checkin). One content-free event per follow-up tells both clients to refetch.
 */
export async function expireTimedOutTendingCycles(now = new Date()): Promise<{ expired: number; cycleIds: string[] }> {
  const rows = await getWorkerPrisma().$queryRaw<Array<{ id: string; session_id: string }>>`
    UPDATE follow_up SET status = 'EXPIRED'
    WHERE scope = 'SHARED' AND status IN ('OPEN', 'PARTIAL')
      AND response_deadline_at IS NOT NULL AND response_deadline_at <= ${now}
    RETURNING id, session_id`;
  for (const r of rows) {
    try {
      await publishSessionEvent(r.session_id, 'notification.pending_action', {
        kind: 'tending_coordination_timed_out',
        coordinationCycleId: r.id,
      });
    } catch (error) {
      logger.warn('[tending] Failed to publish coordination timeout event', { followUpId: r.id, error });
    }
  }
  return { expired: rows.length, cycleIds: rows.map(r => r.id) };
}

// Re-exported for prompt context (stream-turn-context's Tending helper).
export { TendingBlockerCategory };
