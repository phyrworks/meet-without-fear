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
import { decryptRawRows, encryptColumnValue } from '../lib/prisma-encryption-middleware';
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
      return 'The response window closed before every participant had checked in, so the shared choices were not combined. Whoever checked in continues on their own; nothing new is shared.';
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

  // spec §1.5 follow_up: U owner — the owner's opt-in is the owner's write. A compare-and-set: `changed` only when this
  // call moved it (J4).
  const changed =
    (
      await prisma.followUp.updateMany({
        where: { id: entry.id, optedInShared: !args.optedInShared },
        data: { optedInShared: args.optedInShared },
      })
    ).count === 1;

  // J4: the partner hears of an individual entry only when its share state actually changed — shared now, or no
  // longer. An entry never shared (an unshare of a private one, a repeat) is the owner's alone: nothing goes out.
  if (changed) {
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
    /** The coordination facts written with it (work-k5fk.38): what decides a shared cycle. */
    facts?: Omit<CoordinationFacts, 'continueChoice'>;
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
      reportsOpenNeed: args.facts?.reportsOpenNeed ?? false,
      reportsFailedFollowThrough: args.facts?.reportsFailedFollowThrough ?? false,
      closesFollowUp: args.facts?.closesFollowUp ?? false,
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
 * cycle: decided by the check-in that completes it (decideCompletedCyclesTx), applied by settleSharedCyclesAfterCommit.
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
 * One check-in's coordination facts (work-k5fk.38): its continue_choice and the three follow_up_checkin columns
 * derived from its answers when it is written. They — never the answers — decide a shared cycle, so the worker's job
 * can decide one too (its grant on follow_up_checkin is these columns).
 */
export interface CoordinationFacts {
  continueChoice: ContinueChoice | null;
  /** Session-wide: the submission reported a need still open, changed or not sure (G6: the same on every entry). */
  reportsOpenNeed: boolean;
  /** On this follow-up: a follow-through that did not happen, did not help, or is not worth trying again. */
  reportsFailedFollowThrough: boolean;
  /** On this follow-up: a partial closure marking it RESOLVED. */
  closesFollowUp: boolean;
}

const OPEN_NEED_STATUSES: readonly TendingNeedResolutionStatus[] = [
  TendingNeedResolutionStatus.STILL_OPEN,
  TendingNeedResolutionStatus.CHANGED,
  TendingNeedResolutionStatus.NOT_SURE,
];

/** Whether a submission's (session-wide) need outcomes report a need still open. */
function reportsOpenNeed(needOutcomes: Array<{ resolutionStatus: TendingNeedResolutionStatus }> = []): boolean {
  return needOutcomes.some(o => OPEN_NEED_STATUSES.includes(o.resolutionStatus));
}

/** The coordination facts of one check-in on `followUpId`, from its validated payload and the session-wide flag. */
function coordinationFactsOf(
  followUpId: string,
  continueChoice: ContinueChoice | null,
  payload: FollowUpCheckinPayload,
  openNeed: boolean,
): CoordinationFacts {
  return {
    continueChoice,
    reportsOpenNeed: openNeed,
    reportsFailedFollowThrough: payload.entryOutcomes.some(
      o =>
        o.followUpId === followUpId &&
        (o.followThroughStatus === TendingFollowThroughStatus.DID_NOT_HAPPEN ||
          o.helpfulnessStatus === TendingHelpfulnessStatus.DID_NOT_HELP ||
          o.stillWorthTrying === false),
    ),
    closesFollowUp: payload.partialClosures.some(
      p => p.followUpId === followUpId && p.resolution === PartialClosureResolution.RESOLVED,
    ),
  };
}

/**
 * The coordinated result of a shared follow-up's check-ins (work-k5fk.38; product rules: Tending "finish" goal,
 * chunk 2 — conservative overlap; owner decisions 2026-11-30). A shared outcome needs everyone's choice:
 *
 *   - everyone EXTEND, and not (a failed follow-through AND a still-open need)  → NEXT_ROUND;
 *   - everyone FULL_CLOSURE, and no submitted need still open                    → FULL_CLOSURE;
 *   - everyone EXTEND or PARTIAL_CLOSURE (at least one partial): everyone marked this entry RESOLVED → COMPLETED,
 *     else → NEXT_ROUND (unresolved shared entries continue unless both close them);
 *   - everyone NEW_PROCESS                                                       → NEW_PROCESS (both chose it);
 *   - anything else (mixed choices, ANOTHER_ROUND, a failed extension)          → COMPLETED: no new shared
 *     obligation without agreement, full closure honoured; either partner can start a re-entry.
 *
 * Pure, over the check-ins' coordination facts: the request path and the worker's job decide alike.
 */
export function coordinateSharedCheckins(checkins: CoordinationFacts[]): SharedCycleOutcome {
  const choices = checkins.map(c => c.continueChoice);
  const every = (...allowed: ContinueChoice[]) =>
    choices.length > 0 && choices.every(c => c !== null && allowed.includes(c));
  const failed = checkins.some(c => c.reportsFailedFollowThrough);
  const stillOpen = checkins.some(c => c.reportsOpenNeed);
  if (every(ContinueChoice.EXTEND)) return failed && stillOpen ? 'COMPLETED' : 'NEXT_ROUND';
  if (every(ContinueChoice.FULL_CLOSURE)) return stillOpen ? 'COMPLETED' : 'FULL_CLOSURE';
  if (every(ContinueChoice.EXTEND, ContinueChoice.PARTIAL_CLOSURE)) {
    return checkins.every(c => c.closesFollowUp) ? 'COMPLETED' : 'NEXT_ROUND';
  }
  if (every(ContinueChoice.NEW_PROCESS)) return 'NEW_PROCESS';
  return 'COMPLETED';
}

/** H4 / J3: a NEW_PROCESS the job decided with no live follow-up of the session: said so, truthfully. */
const NEW_PROCESS_NOT_STARTED_SUMMARY =
  'Everyone who checked in chose a new process, but none was started. You can start a new session together.';

const SHARED_OUTCOME_SUMMARY: Record<SharedCycleOutcome, string> = {
  // "Everyone who checked in": the set can be complete because a partner left (J3), not only because both answered.
  NEXT_ROUND: 'Everyone who checked in chose to continue. The shared agreement has another check-in.',
  COMPLETED: 'Everyone has checked in. This shared check-in is complete, with no further round scheduled.',
  FULL_CLOSURE: 'Everyone who checked in chose full closure. The shared agreement is complete.',
  NEW_PROCESS: 'Everyone who checked in chose a new process. A linked session has been started.',
};

const COORDINATION_FACTS_SELECT = {
  userId: true,
  continueChoice: true,
  reportsOpenNeed: true,
  reportsFailedFollowThrough: true,
  closesFollowUp: true,
} as const;

/**
 * Serialize the check-ins on these shared follow-ups (work-k5fk.38): a transaction-scoped advisory lock per
 * follow-up, taken in id order before the check-in is written. Of two partners checking in at once, the second
 * waits for the first to commit and then sees its check-in — so exactly one request finds the set complete and
 * decides the cycle (and starts a linked process) inside its own transaction.
 */
async function lockSharedFollowUps(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, ids: string[]): Promise<void> {
  for (const id of [...ids].sort()) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${id}, 38))`;
  }
}

/**
 * Inside the check-in's transaction, after its rows (and under lockSharedFollowUps): each shared follow-up this
 * submission completes — every present human has checked in — with its outcome. The caller reads its
 * co-participant's check-in now that it has written its own (follow_up_checkin app_select).
 */
async function decideCompletedCyclesTx(
  tx: Pick<Prisma.TransactionClient, 'followUpCheckin'>,
  viewer: Viewer,
  entries: FollowUpRow[],
): Promise<Array<{ entry: FollowUpRow; outcome: SharedCycleOutcome }>> {
  const out: Array<{ entry: FollowUpRow; outcome: SharedCycleOutcome }> = [];
  for (const entry of entries) {
    const rows = await tx.followUpCheckin.findMany({
      where: { followUpId: entry.id },
      select: COORDINATION_FACTS_SELECT,
    });
    const submitted = new Set(rows.map(r => r.userId));
    if (viewer.humans.length === 0 || !viewer.humans.every(u => submitted.has(u))) continue;
    out.push({
      entry,
      outcome: coordinateSharedCheckins(
        rows.map(r => ({ ...r, continueChoice: r.continueChoice as ContinueChoice | null })),
      ),
    });
  }
  return out;
}

/**
 * A new follow-up copying an existing one's subject (session, agreement or commitment, type, summary), SCHEDULED for
 * `scheduledFor`: the next round of a resolved cycle (scope and owner as the source), or a timed-out cycle's
 * continuation for one partner (INDIVIDUAL, theirs, not shared). The summary is read and decrypted, then written
 * through encryptColumnValue (insertFollowUpAsJob) — never copied as raw ciphertext. The worker, scoped to the
 * follow-up's session (t_session_scope_worker).
 */
async function insertFollowUpCopyAsJob(
  db: JobDb,
  sourceId: string,
  scheduledFor: Date,
  individualOwner: string | null = null,
): Promise<string> {
  const [src] = decryptRawRows(
    await db.$queryRaw<
      Array<{
        session_id: string;
        agreement_id: string | null;
        proposal_id: string | null;
        type: FollowUpType;
        scope: 'SHARED' | 'INDIVIDUAL';
        owner_user_id: string | null;
        opted_in_shared: boolean;
        summary: string | null;
      }>
    >`SELECT session_id::text AS session_id, agreement_id::text AS agreement_id, proposal_id::text AS proposal_id,
             type::text AS type, scope::text AS scope, owner_user_id::text AS owner_user_id, opted_in_shared, summary
      FROM follow_up WHERE id = ${sourceId}::uuid`,
    { summary: 'follow_up.summary' },
  );
  return insertFollowUpAsJob(
    {
      sessionId: src.session_id,
      agreementId: src.agreement_id,
      proposalId: src.proposal_id,
      type: src.type,
      scope: individualOwner ? 'INDIVIDUAL' : src.scope,
      ownerUserId: individualOwner ?? src.owner_user_id,
      optedInShared: individualOwner ? false : src.opted_in_shared,
      status: 'SCHEDULED',
      scheduledFor,
      summary: src.summary,
    },
    db,
  );
}

/**
 * Apply a decided outcome to its follow-up, once (work-k5fk.38): the worker's compare-and-set (OPEN | PARTIAL →
 * COMPLETED) with the next round in the same transaction. False: someone else (the job, a retry) applied it first.
 * The outcome's other effects — the session RESOLVED, a linked process — were written with the deciding check-in.
 */
async function applySharedOutcomeAsJob(
  entry: { id: string; sessionId: string },
  outcome: SharedCycleOutcome,
  now: Date,
): Promise<{ applied: boolean; nextScheduledFor: Date | null }> {
  const nextScheduledFor = outcome === 'NEXT_ROUND' ? addDays(now, DEFAULT_EXTENSION_DAYS) : null;
  const applied = await withSessionScope(entry.sessionId, () =>
    getWorkerPrisma().$transaction(async tx => {
      const moved = await setFollowUpStatusAsJob(
        entry.id,
        'COMPLETED',
        { completedAt: now, from: ['OPEN', 'PARTIAL'] },
        tx,
      );
      if (moved === 0) return false;
      if (nextScheduledFor) await insertFollowUpCopyAsJob(tx, entry.id, nextScheduledFor);
      return true;
    }),
  );
  return { applied, nextScheduledFor: applied ? nextScheduledFor : null };
}

/** The one content-free event of a resolved cycle. */
async function announceResolved(
  entry: { id: string; sessionId: string },
  outcome: SharedCycleOutcome,
  nextScheduledFor: Date | null,
  resultSummary: string = SHARED_OUTCOME_SUMMARY[outcome],
): Promise<void> {
  try {
    await publishSessionEvent(entry.sessionId, 'notification.pending_action', {
      kind: 'tending_coordination_resolved',
      coordinationCycleId: entry.id,
      resultSummary,
      nextScheduledFor: nextScheduledFor?.toISOString() ?? null,
    });
  } catch (error) {
    logger.warn('[tending] Failed to publish coordination resolved event', { followUpId: entry.id, error });
  }
}

/**
 * After the check-in's commit, for each shared follow-up it wrote on (work-k5fk.38): the ones it completed get their
 * decided outcome applied (applySharedOutcomeAsJob) and announced; the others are held PARTIAL (from OPEN only, so a
 * slow first check-in never reopens a resolved cycle). A crash between the commit and this leaves the cycle for the
 * job (resolveReadyTendingCycles), which decides it from the same facts.
 */
async function settleSharedCyclesAfterCommit(
  sharedEntries: FollowUpRow[],
  decided: Array<{ entry: FollowUpRow; outcome: SharedCycleOutcome }>,
  now: Date,
): Promise<Date | null> {
  let nextScheduledFor: Date | null = null;
  for (const e of sharedEntries) {
    const d = decided.find(x => x.entry.id === e.id);
    if (!d) {
      await setFollowUpStatusAsJob(e.id, 'PARTIAL', { from: ['OPEN'] });
      continue;
    }
    const r = await applySharedOutcomeAsJob(e, d.outcome, now);
    if (r.applied) await announceResolved(e, d.outcome, r.nextScheduledFor);
    nextScheduledFor ??= r.nextScheduledFor;
  }
  return nextScheduledFor;
}

/**
 * The date of the next round a resolved shared cycle scheduled (G12.3: for a caller who did not apply it — the job or
 * another request did): the latest SCHEDULED shared follow-up of the same subject created since.
 */
async function nextRoundDateOf(entry: FollowUpRow): Promise<Date | null> {
  const next = await prisma.followUp.findFirst({
    where: {
      sessionId: entry.sessionId,
      scope: 'SHARED',
      status: 'SCHEDULED',
      agreementId: entry.agreementId,
      proposalId: entry.proposalId,
      createdAt: { gte: entry.createdAt },
      id: { not: entry.id },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { scheduledFor: true },
  });
  return next?.scheduledFor ?? null;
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
  // AR1-3: a SHARED follow-up's check-in is read by the partner; the typed reflection is the writer's own note there.
  const keptReflection = entry.scope === 'SHARED' ? null : (args.reflection ?? null);
  const payload = validateCheckinPayload({
    ...emptyFollowUpCheckinPayload(),
    responses: [
      {
        followUpId: entry.id,
        status: args.status,
        reflection: keptReflection,
        continueChoice: args.continueChoice ?? null,
      },
    ],
  });
  // As the structured check-in: a shared follow-up's check-ins are serialized, and the one that completes the set
  // decides the cycle in its own transaction, with its effects (work-k5fk.38).
  const { decided, linked } = await prisma.$transaction(async tx => {
    if (entry.scope === 'SHARED') await lockSharedFollowUps(tx, [entry.id]);
    await insertCheckin(tx, {
      followUpId: entry.id,
      sessionId: viewer.sessionId,
      userId: viewer.userId,
      nextAction: null,
      continueChoice: args.continueChoice ?? null,
      reflectionSummary: keptReflection,
      sharedInSession: entry.scope === 'SHARED' ? entry.sessionId : null,
      payload,
      facts: coordinationFactsOf(entry.id, args.continueChoice ?? null, payload, false),
      submittedAt: now,
    });
    if (entry.scope === 'SHARED' && args.reflection?.trim()) {
      await tx.followUpNote.create({
        data: {
          sessionId: viewer.sessionId,
          userId: viewer.userId,
          content: `Check-in reflection:\n${args.reflection}`,
        },
      });
    }
    const decided = entry.scope === 'SHARED' ? await decideCompletedCyclesTx(tx, viewer, [entry]) : [];
    return { decided, linked: await applyDecidedSessionEffectsTx(tx, viewer, decided, false, now) };
  });
  if (entry.scope === 'INDIVIDUAL') await completeIndividualEntryAsJob(entry, now);
  else await settleSharedCyclesAfterCommit([entry], decided, now);
  if (linked?.created)
    await writeHandoff(linked, buildNewProcessHandoffSummary({ reflection: args.reflection ?? '' }), now);

  // H3: a SHARED entry's partner hears that a response was submitted, and on which entry — never what; an INDIVIDUAL
  // entry is its owner's alone (an unshared one, or a timed-out cycle's continuation, must not surface to the partner):
  // only the owner's own user channel hears of it.
  try {
    if (entry.scope === 'SHARED') {
      await publishSessionEvent(
        entry.sessionId,
        'notification.pending_action',
        { kind: 'tending_response_submitted', tendingEntryId: args.entryId },
        args.userId,
      );
    } else {
      await publishUserEvent(args.userId, 'session.updated', {
        sessionId: entry.sessionId,
        kind: 'tending_response_submitted',
        tendingEntryId: args.entryId,
      });
    }
  } catch (error) {
    logger.warn('[tending] Failed to publish response event', { entryId: args.entryId, error });
  }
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

export type NewProcessStatus = 'started' | 'waiting_for_partner' | 'not_chosen_by_both';

export type SubmitTendingCheckinResult = {
  entries: TendingEntryDTO[];
  checkin?: TendingCheckinDTO;
  coordinationCycle?: TendingCoordinationCycleDTO;
  newSessionId?: string;
  newSessionInvitationId?: string;
  /**
   * H7: what became of a NEW_PROCESS choice — started (or reused); waiting for the partner to check in; or not chosen
   * by both (both have checked in, so saying so reveals nothing held).
   */
  newProcess?: NewProcessStatus;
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
  // whose privacyScope is PRIVATE (the default), the per-entry notes, (M6)
  // the free text of each entry outcome and (AR1-3) the reflections, the
  // override note and the need outcomes' notes — never go into its row; they
  // become the participant's own
  // follow_up_note rows (P-class) instead. An INDIVIDUAL follow-up's check-in
  // is the owner's alone and keeps them.
  const isPrivateAdjustment = (a: TendingAdjustmentInput) =>
    (a.privacyScope ?? TendingReminderScope.PRIVATE) === TendingReminderScope.PRIVATE;
  // AR1-3: the session-wide free text (the reflections, the resolved-enough override note, each need outcome's note
  // and changed label) is the writer's alone too. The reflection rides on every check-in of the submission and the
  // need outcomes on the first: on a SHARED one each becomes a private note once, on the first SHARED check-in.
  const firstShared = openEntries.find(e => e.scope === 'SHARED');
  const privateNotesFor = (entry: FollowUpRow): string[] => {
    if (entry.scope !== 'SHARED') return [];
    const out: string[] = [];
    if (entry === firstShared && reflection) out.push(`Check-in reflection:\n${reflection}`);
    if (entry === openEntries[0]) {
      for (const o of needOutcomes) {
        if (o.note?.trim()) out.push(`Need note (${o.needLabel}) - what changed or remains open: ${o.note}`);
        if (o.changedNeedLabel?.trim()) out.push(`Need note (${o.needLabel}) - changed to: ${o.changedNeedLabel}`);
      }
    }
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
    // M6 (PARC-2, APIB-7): the entry's free text (what happened, whether it helped the need, the blocker note) is a
    // private note too — the mobile app sends the first two as the per-entry notes above as well, so a text already
    // kept there is not kept twice.
    const kept = new Set([worked, support].filter((t): t is string => Boolean(t)).map(t => t.trim()));
    for (const o of (args.entryOutcomes ?? []).filter(x => x.tendingEntryId === entry.id)) {
      for (const [label, text] of [
        ['what happened', o.whatHappened],
        ['need impact', o.helpedNeed],
        ['blocker', o.blockerNote ?? o.note],
      ] as const) {
        if (!text?.trim() || kept.has(text.trim())) continue;
        kept.add(text.trim());
        out.push(`Entry note (Tending entry ${entry.id}) - ${label}: ${text}`);
      }
    }
    return out;
  };
  /** M6: a SHARED follow-up's check-in is read by the partner, so it carries no free text of an entry outcome. */
  const privateText = (entry: FollowUpRow, text: string | null | undefined): string | null =>
    entry.scope === 'SHARED' ? null : (text ?? null);
  const payloadFor = (entry: FollowUpRow, primary: boolean): FollowUpCheckinPayload => ({
    entryOutcomes: (args.entryOutcomes ?? [])
      .filter(o => o.tendingEntryId === entry.id)
      .map(o => ({
        followUpId: o.tendingEntryId,
        followThroughStatus: o.followThroughStatus,
        helpfulnessStatus: o.helpfulnessStatus ?? null,
        blockerCategories: o.blockerCategories ?? [],
        whatHappened: privateText(entry, o.whatHappened),
        helpedNeed: privateText(entry, o.helpedNeed),
        blockerNote: privateText(entry, o.blockerNote ?? o.note),
        stillWorthTrying: o.stillWorthTrying ?? null,
      })),
    // Session-wide answers ride on the first follow-up's check-in only; on a SHARED one without their free text
    // (AR1-3: kept as private notes, privateNotesFor).
    needOutcomes: !primary
      ? []
      : entry.scope === 'SHARED'
        ? needOutcomes.map(o => ({ ...o, note: null, changedNeedLabel: null }))
        : needOutcomes,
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
            // AR1-3: not on a SHARED check-in (a private note instead).
            entry.scope !== 'SHARED' ? reflection || null : null,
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
  const sharedEntries = openEntries.filter(e => e.scope === 'SHARED');
  const individualEntries = openEntries.filter(e => e.scope === 'INDIVIDUAL');
  // G6: a still-open need is a fact of the whole submission, not of the entry its outcomes ride on.
  const openNeed = reportsOpenNeed(args.needOutcomes);
  // A NEW_PROCESS on individual entries alone starts the linked process now; with shared entries it waits for every
  // partner to choose it (the cycle's outcome).
  const individualNewProcess = choice === ContinueChoice.NEW_PROCESS && sharedEntries.length === 0;
  const { checkinIds, createdReminders, decided, linked } = await prisma.$transaction(async tx => {
    // Check-ins on a shared follow-up are serialized (work-k5fk.38): the one that completes the set decides it here.
    await lockSharedFollowUps(
      tx,
      sharedEntries.map(e => e.id),
    );
    const ids: string[] = [];
    for (const { entry, payload } of payloads) {
      ids.push(
        await insertCheckin(tx, {
          followUpId: entry.id,
          sessionId: viewer.sessionId,
          userId: viewer.userId,
          nextAction,
          continueChoice: choice,
          // AR1-3: a SHARED check-in is read by the partner; the reflection is a private note there.
          reflectionSummary: entry.scope === 'SHARED' ? null : reflection || null,
          payload,
          facts: coordinationFactsOf(entry.id, choice, payload, openNeed),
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
    // The shared cycles this submission completes, decided here; their session-level effects (the session RESOLVED,
    // a linked process) commit with the check-in (work-k5fk.38 G5).
    const decided = await decideCompletedCyclesTx(tx, viewer, sharedEntries);
    const linked = await applyDecidedSessionEffectsTx(tx, viewer, decided, individualNewProcess, now);
    return { checkinIds: ids, createdReminders: reminders, decided, linked };
  });
  const primaryCheckinId = checkinIds[0];

  // --- State transitions -------------------------------------------------------
  // A shared follow-up is held PARTIAL until every present human has checked in; a decided one is moved once by the
  // worker (the job repeats it if this never runs).
  let nextScheduledFor: Date | null = await settleSharedCyclesAfterCommit(sharedEntries, decided, now);
  const newSessionId: string | undefined = linked?.sessionId;
  if (linked) {
    await writeHandoff(
      linked,
      buildNewProcessHandoffSummary({ reflection, entryOutcomes: args.entryOutcomes, needOutcomes }),
      now,
    );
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
        // The linked process (individual entries alone) was started with the check-in; with shared entries it waits
        // for every partner to choose it.
        for (const e of toTransition) await setFollowUpStatusAsJob(e.id, 'COMPLETED', { completedAt: now });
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

  // G9: the partner hears that a check-in was submitted on a shared follow-up, and which — never what was chosen
  // (choices are held until both have checked in; clients refetch what RLS lets them read).
  for (const e of sharedEntries) {
    try {
      await publishSessionEvent(
        args.sessionId,
        'notification.pending_action',
        { kind: 'tending_checkin_submitted', tendingEntryId: e.id },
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
  // G12.3: a shared cycle resolved by someone else (the partner's request, the job) still answers with its next date.
  if (!nextScheduledFor) {
    const resolvedIds = new Set([
      ...refreshed.filter(r => r.scope === 'SHARED' && r.status === 'COMPLETED').map(r => r.id),
      ...cycles.filter(c => c.status === TendingCoordinationStatus.RESOLVED).map(c => c.id),
    ]);
    for (const e of sharedEntries.filter(x => resolvedIds.has(x.id))) {
      nextScheduledFor = await nextRoundDateOf(e);
      if (nextScheduledFor) break;
    }
  }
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
    // Reused a live follow-up the partner started, addressed to the caller: open the invitation, not the session.
    newSessionInvitationId: linked?.invitationId,
    newProcess:
      choice !== ContinueChoice.NEW_PROCESS
        ? undefined
        : linked
          ? 'started'
          : sharedEntries.some(e => !decided.some(d => d.entry.id === e.id))
            ? 'waiting_for_partner'
            : 'not_chosen_by_both',
    continueChoice: choice,
    nextScheduledFor,
  };
}

/*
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
/** A linked follow-up session: the one this request created, or the live one it found (and reused). */
interface LinkedProcess {
  sessionId: string;
  /** Set when this request created it: the caller's MAIN conversation there, for the hand-off line. */
  conversationId?: string;
  /** Reused, and the caller is its addressee: the invitation in it waiting for them. */
  invitationId?: string;
  created: boolean;
}

/**
 * Start the linked process inside the deciding check-in's transaction (work-k5fk.38 G3/G5), so it commits with the
 * check-in or not at all. At most one live follow-up continues a session (sql_session_one_live_follow_up): a
 * transaction-scoped advisory lock on the source session serializes two starts, and the second finds the first's
 * (app.live_follow_up_of — the caller may not be a participant of it) and reuses it: as its addressee, with the
 * invitation waiting for them.
 */
/**
 * The source session's advisory lock: it serializes linked-process starts on the session, and comes before any lock on
 * the session's row (K3). Transaction-scoped and re-entrant: taking it twice in one transaction is harmless.
 */
async function lockSourceSession(tx: Pick<Prisma.TransactionClient, '$executeRaw'>, sessionId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${sessionId}, 3838))`;
}

async function startLinkedProcessTx(tx: Prisma.TransactionClient, viewer: Viewer, now: Date): Promise<LinkedProcess> {
  await lockSourceSession(tx, viewer.sessionId);
  const followUps = await tx.$queryRaw<Array<{ session_id: string; invitation_id: string | null; live: boolean }>>`
    SELECT session_id::text AS session_id, invitation_id::text AS invitation_id, live
    FROM app.live_follow_up_of(${viewer.sessionId}::uuid)`;
  const existing = followUps.find(f => f.live);
  if (existing) {
    return { sessionId: existing.session_id, invitationId: existing.invitation_id ?? undefined, created: false };
  }
  // J2: a dead follow-up (its invitations all expired or answered, still CREATED / INVITED) would hold the one live
  // slot (sql_session_one_live_follow_up): it is closed here, in this transaction and under its locks, and a fresh
  // one started — never its dead invitation handed out. K1: the definer answers false both when it came alive
  // meanwhile (an accept won) and when it is already gone (the worker closed it first): read it again — its locks are
  // ours now, so this sees the committed outcome — and reuse it only if it is live; gone, a fresh one starts (the
  // unique index no longer counts it).
  for (const dead of followUps.filter(f => !f.live)) {
    const [r] = await tx.$queryRaw<Array<{ moved: boolean }>>`
      SELECT app.follow_up_abandon_if_dead(${dead.session_id}::uuid) AS moved`;
    if (r?.moved === true) continue;
    const now_ = await tx.$queryRaw<Array<{ session_id: string; invitation_id: string | null; live: boolean }>>`
      SELECT session_id::text AS session_id, invitation_id::text AS invitation_id, live
      FROM app.live_follow_up_of(${viewer.sessionId}::uuid) WHERE session_id = ${dead.session_id}::uuid`;
    const alive = now_.find(f => f.live);
    if (alive) return { sessionId: alive.session_id, invitationId: alive.invitation_id ?? undefined, created: false };
  }
  // As the caller, a current participant of the session it resolves (work-k5fk.10.5: was the job's).
  await tx.$executeRaw`SELECT app.session_set_status(${viewer.sessionId}::uuid, 'RESOLVED'::session_status)`;
  // What the caller calls the partner (their own nickname, else the name the partner went by): the invite name. The
  // inviter's alone: app.invitation_peek never shows it to the invitee (G11).
  const [me, partner] = await Promise.all([
    prisma.user.findUnique({ where: { id: viewer.userId }, select: { name: true, firstName: true } }),
    loadSessionPartner(viewer.sessionId, viewer.userId),
  ]);
  const inviteeName = partner ? partner.nickname || partner.firstName || partner.name || null : null;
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
  return { sessionId: session.id, conversationId: conversation.id, created: true };
}

/**
 * After the commit: the hand-off summary as a SYSTEM line in the starter's MAIN conversation of the new session (the
 * AI's row, on the AI connection, scoped to that session — it cannot join the transaction that created it). Losing
 * it to a crash loses the summary line only, never the process.
 */
async function writeHandoff(linked: LinkedProcess, handoff: string, now: Date): Promise<void> {
  if (!linked.created || !linked.conversationId) return;
  const conversationId = linked.conversationId;
  try {
    await withSessionScope(linked.sessionId, async () => {
      await createFacilitatorMessage({ conversationId, role: 'SYSTEM', content: handoff, createdAt: now });
    });
  } catch (error) {
    logger.warn('[tending] Failed to write the new process hand-off', { sessionId: linked.sessionId, error });
  }
}

/**
 * Inside the deciding check-in's transaction (work-k5fk.38 G5): what an outcome changes beyond its follow-up, atomic
 * with the check-in that decided it — FULL_CLOSURE resolves the session (as the caller), NEW_PROCESS (or a NEW_PROCESS
 * on individual entries alone) starts the linked process. The follow-up's own move is the worker's, after the commit,
 * and the job repeats it if it never ran.
 */
export async function applyDecidedSessionEffectsTx(
  tx: Prisma.TransactionClient,
  viewer: Viewer,
  decided: Array<{ outcome: SharedCycleOutcome }>,
  individualNewProcess: boolean,
  now: Date,
): Promise<LinkedProcess | null> {
  const fullClosure = decided.some(d => d.outcome === 'FULL_CLOSURE');
  const newProcess = individualNewProcess || decided.some(d => d.outcome === 'NEW_PROCESS');
  if (!fullClosure && !newProcess) return null;
  // Lock order (work-k5fk.41, K3): the source session's advisory lock (startLinkedProcessTx's) before any lock on its
  // session row (app.session_set_status locks it FOR NO KEY UPDATE). Every path takes them in this order, so a
  // FULL_CLOSURE + NEW_PROCESS request and a NEW_PROCESS-only one cannot each hold one and wait for the other.
  await lockSourceSession(tx, viewer.sessionId);
  if (fullClosure) {
    await tx.$executeRaw`SELECT app.session_set_status(${viewer.sessionId}::uuid, 'RESOLVED'::session_status)`;
  }
  if (newProcess) return startLinkedProcessTx(tx, viewer, now);
  return null;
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
 * Resolve the shared cycles every present human has checked in on but that are still OPEN or PARTIAL (work-k5fk.38
 * G5) — the worker, from the open-due job, before it expires anything. The request that completed the set decides
 * and applies the cycle itself; this recovers one whose application never ran (a crash between the check-in's commit
 * and the worker's move), and a set completed with no new check-in (a partner who left). Same decision
 * (coordinateSharedCheckins over the check-ins' coordination facts — the worker reads those columns, never the
 * answers), same compare-and-set, so each cycle is resolved once. The session-level effects were written with the
 * deciding check-in; a FULL_CLOSURE decided here (no such check-in) resolves the session as the worker, scoped to it,
 * and a NEW_PROCESS decided here starts nothing (both chose it, but nobody is acting: it is logged).
 */
export async function resolveReadyTendingCycles(now = new Date()): Promise<string[]> {
  const job = getWorkerPrisma();
  const ready = await job.$queryRaw<Array<{ id: string; session_id: string }>>`
    SELECT f.id, f.session_id FROM follow_up f
    WHERE f.scope = 'SHARED' AND f.status IN ('OPEN', 'PARTIAL')
      AND EXISTS (SELECT 1 FROM follow_up_checkin c WHERE c.follow_up_id = f.id)
      AND NOT EXISTS (SELECT 1 FROM participant p
                      WHERE p.session_id = f.session_id AND p.kind = 'human' AND p.left_at IS NULL
                        AND NOT EXISTS (SELECT 1 FROM follow_up_checkin c
                                        WHERE c.follow_up_id = f.id AND c.user_id = p.user_id))
    ORDER BY f.id`;
  const resolved: string[] = [];
  for (const r of ready) {
    const facts = await job.$queryRaw<Array<CoordinationFacts>>`
      SELECT continue_choice::text AS "continueChoice", reports_open_need AS "reportsOpenNeed",
             reports_failed_follow_through AS "reportsFailedFollowThrough", closes_follow_up AS "closesFollowUp"
      FROM follow_up_checkin WHERE follow_up_id = ${r.id}::uuid`;
    const outcome = coordinateSharedCheckins(facts);
    const entry = { id: r.id, sessionId: r.session_id };
    const { applied, nextScheduledFor } = await applySharedOutcomeAsJob(entry, outcome, now);
    if (!applied) continue;
    resolved.push(r.id);
    if (outcome === 'FULL_CLOSURE') {
      try {
        // Awaited inside the scope (a transaction's callback is): a PrismaPromise returned un-awaited from the
        // withSessionScope callback runs lazily after it returns, outside the scope, and was refused (P0002).
        await withSessionScope(r.session_id, () =>
          job.$transaction(
            tx => tx.$executeRaw`SELECT app.session_set_status(${r.session_id}::uuid, 'RESOLVED'::session_status)`,
          ),
        );
      } catch (error) {
        logger.warn('[tending] Job could not resolve the session of a fully closed cycle', { followUpId: r.id, error });
      }
    }
    // J3: whether a linked session exists decides the copy — the deciding check-in may have started it (the job only
    // recovered the follow-up's own move, or won its compare-and-set against the request's), or nobody did.
    let started = true;
    if (outcome === 'NEW_PROCESS') {
      // K2: live by J2's rule (app.live_follow_up_of's): ACTIVE, or an ACCEPTED invitation, or a PENDING one unexpired —
      // a dead follow-up still CREATED does not count as started.
      const [live] = await job.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM session s
        WHERE s.previous_session_id = ${r.session_id}::uuid AND s.status IN ('CREATED', 'INVITED', 'ACTIVE')
          AND (s.status = 'ACTIVE'
               OR EXISTS (SELECT 1 FROM invitation i WHERE i.session_id = s.id
                            AND (i.status = 'ACCEPTED'
                                 OR (i.status = 'PENDING' AND i.expires_at > CURRENT_TIMESTAMP))))`;
      started = (live?.n ?? 0) > 0;
      if (!started) {
        logger.warn('[tending] A cycle the job resolved chose a new process; none is started without a request', {
          followUpId: r.id,
        });
      }
    }
    await announceResolved(entry, outcome, nextScheduledFor, started ? undefined : NEW_PROCESS_NOT_STARTED_SUMMARY);
  }
  return resolved;
}

/**
 * Close the shared cycles whose response window has passed (work-k5fk.38) — the worker, from the open-due job, after
 * resolveReadyTendingCycles. A SHARED follow-up still OPEN or PARTIAL past its response_deadline_at, with a present
 * human who never checked in, moves to EXPIRED (v_follow_up_cycle: TIMED_OUT — the gap on record, waiting_on naming
 * who did not respond), each in its own compare-and-set, so once. A cycle everyone checked in on is never expired.
 *
 * The present partner's side continues (G4; spec: "proceed with the present user's side and record the gap",
 * "present-user continuation without inventing partner feedback"; owner decision 2026-11-30, H9): each who checked in
 * choosing EXTEND gets their own next check-in on the agreement — an INDIVIDUAL follow-up, theirs, not shared — in the
 * same transaction. A lone ANOTHER_ROUND or NEW_PROCESS starts nothing: both need the partner. Nothing becomes a shared obligation for the absent partner, and nothing they submitted is
 * revealed: the check-in stays its author's (app_insert takes no late check-in, so app_select never shows it), and
 * the continuation is visible to its owner only. One
 * content-free event per expired cycle.
 */
export async function expireTimedOutTendingCycles(
  now = new Date(),
): Promise<{ expired: number; cycleIds: string[]; resolved: string[] }> {
  const resolved = await resolveReadyTendingCycles(now);
  const job = getWorkerPrisma();
  const candidates = await job.$queryRaw<Array<{ id: string; session_id: string }>>`
    SELECT id, session_id FROM follow_up
    WHERE scope = 'SHARED' AND status IN ('OPEN', 'PARTIAL')
      AND response_deadline_at IS NOT NULL AND response_deadline_at <= ${now}
    ORDER BY id`;
  const cycleIds: string[] = [];
  for (const c of candidates) {
    const expired = await withSessionScope(c.session_id, () =>
      job.$transaction(async tx => {
        // H2: the follow-up's check-in lock (lockSharedFollowUps), taken before the compare-and-set: a check-in in flight
        // at the deadline either commits first (and this sees it, so the cycle is not expired) or waits and then is
        // refused by app_insert (EXPIRED).
        await lockSharedFollowUps(tx, [c.id]);
        const moved = await tx.$queryRaw<Array<{ id: string }>>`
          UPDATE follow_up f SET status = 'EXPIRED'
          WHERE f.id = ${c.id}::uuid AND f.status IN ('OPEN', 'PARTIAL')
            AND EXISTS (SELECT 1 FROM participant p
                        WHERE p.session_id = f.session_id AND p.kind = 'human' AND p.left_at IS NULL
                          AND NOT EXISTS (SELECT 1 FROM follow_up_checkin ck
                                          WHERE ck.follow_up_id = f.id AND ck.user_id = p.user_id))
          RETURNING f.id`;
        if (moved.length === 0) return false;
        const continuing = await tx.$queryRaw<Array<{ user_id: string }>>`
          SELECT ck.user_id::text AS user_id FROM follow_up_checkin ck
          JOIN participant p ON p.session_id = ck.session_id AND p.user_id = ck.user_id
                            AND p.kind = 'human' AND p.left_at IS NULL
          WHERE ck.follow_up_id = ${c.id}::uuid AND ck.continue_choice = 'EXTEND'
          ORDER BY ck.user_id`;
        for (const u of continuing) {
          await insertFollowUpCopyAsJob(tx, c.id, addDays(now, DEFAULT_EXTENSION_DAYS), u.user_id);
        }
        return true;
      }),
    );
    if (!expired) continue;
    cycleIds.push(c.id);
    try {
      await publishSessionEvent(c.session_id, 'notification.pending_action', {
        kind: 'tending_coordination_timed_out',
        coordinationCycleId: c.id,
      });
    } catch (error) {
      logger.warn('[tending] Failed to publish coordination timeout event', { followUpId: c.id, error });
    }
  }
  return { expired: cycleIds.length, cycleIds, resolved };
}

/**
 * Close the follow-up sessions whose invitation is dead (work-k5fk.38 H8, J1, J2) — the worker, from the open-due job.
 * A NEW_PROCESS follow-up (previous_session_id) still CREATED or INVITED with no ACCEPTED invitation and no PENDING one
 * unexpired — expired unanswered, or already marked EXPIRED by an accept that came too late (410) — is a candidate,
 * judged by the database's clock. Each is decided again and moved by app.follow_up_abandon_if_dead, under its
 * invitations' and its own locks, so an accept committed in between leaves it ACTIVE (the definer re-checks and moves
 * nothing). ABANDONED withdraws its PENDING invitations (EXPIRED): the starter sees it ended and the one-live-follow-up
 * slot frees. The worker reads only invitation session_id, status and expires_at, of follow-up sessions.
 */
export async function abandonExpiredFollowUps(): Promise<string[]> {
  const job = getWorkerPrisma();
  const candidates = await job.$queryRaw<Array<{ id: string }>>`
    SELECT s.id FROM session s
    WHERE s.previous_session_id IS NOT NULL AND s.status IN ('CREATED', 'INVITED')
      AND NOT EXISTS (SELECT 1 FROM invitation i WHERE i.session_id = s.id
                        AND (i.status = 'ACCEPTED' OR (i.status = 'PENDING' AND i.expires_at > CURRENT_TIMESTAMP)))
    ORDER BY s.id`;
  const abandoned: string[] = [];
  for (const { id } of candidates) {
    let moved = false;
    try {
      // The callback awaits its statement inside the scope: a PrismaPromise returned un-awaited would run (lazily)
      // after withSessionScope returned, outside the scope, and the definer would refuse it (P0002).
      moved = await withSessionScope(id, async () => {
        const [r] = await job.$queryRaw<Array<{ moved: boolean }>>`
          SELECT app.follow_up_abandon_if_dead(${id}::uuid) AS moved`;
        return r?.moved === true;
      });
    } catch (error) {
      logger.warn('[tending] Could not close an expired follow-up session', { sessionId: id, error });
      continue;
    }
    if (!moved) continue;
    abandoned.push(id);
    try {
      await publishSessionEvent(id, 'session.abandoned', { reason: 'invitation_expired' });
    } catch (error) {
      logger.warn('[tending] Failed to publish an expired follow-up', { sessionId: id, error });
    }
  }
  return abandoned;
}

// Re-exported for prompt context (stream-turn-context's Tending helper).
export { TendingBlockerCategory };
