/**
 * The repair stage on the target tables (TS-11; spec §1.4, §4).
 *
 * Old model → target ("old gate": a key of the old StageProgress.gatesSatisfied
 * JSON column, which the target does not have):
 *
 *   StrategyProposal (+ needsAddressed[])   → proposal + proposal_need (need_share ids only;
 *                                            labels nothing matches → unresolved_need_labels)
 *   Stage4ProposalRevision                  → proposal_revision (append-only, no message id)
 *   Stage4ProposalSelection                 → proposal_choice (append-only, work-k5fk.39: a revision or an
 *                                            edit of the proposal's substance stamps the current row replaced;
 *                                            sharing stamps each row's shared_at)
 *   old gate stage4Walkthrough,
 *   Stage4NeedDeclination                   → need_disposition (over need_share ids; one is_current)
 *   old gate selectionSubmitted             → participant_milestone choices_shared (the first share; never
 *                                            un-reached) and each row's shared_at
 *   walkthrough started                     → participant_milestone repair_walkthrough_started (job)
 *   Stage4NeedCoverage                      → v_need_coverage (computed; no table, no note)
 *   Agreement (agreedByA/B)                 → agreement + agreement_party, JOB path only
 *   Stage4Closure (+ three id arrays)       → session_closure (JOB) + v_session_closure_items
 *   StrategyRanking, CommonGround           → nothing (ranking is not in the product)
 *
 * Visibility (the RLS arms, applied here in the query too): a proposal of
 * either kind is its creator's private draft until they share it (shared_at;
 * H3, work-3q76); a co-participant's `proposal_choice` row is read only once
 * that participant shared it (shared_at, per row — a replaced shared row stays
 * readable as an earlier stance; work-k5fk.39), and only by a viewer who has
 * shared a stance of their own (APIB-3, in the policy); partner needs are
 * `need_share` rows only.
 */

import type { NeedCategory } from '@meet-without-fear/shared';
import type { Prisma, PrismaClient } from '../generated/prisma/client';

/** A transaction on the JOB connection. */
export type JobTx = Prisma.TransactionClient;
import { prisma, type AppPrismaClient } from '../lib/prisma';
import { getPgSqlState } from '../middleware/errors';
import { decryptRawRows, encryptColumnValue } from '../lib/prisma-encryption-middleware';
import { reencryptForSession } from '../lib/share-moments';
import {
  PROPOSAL_REVISION_REASONS,
  proposalRevisionReason,
  type ProposalRevisionReason,
} from './proposal-revision-reasons';
import { reachMilestone } from './milestone-writer';
import type { Seat } from './participant-resolver';

// ============================================================================
// Rows
// ============================================================================

export type ProposalKind = 'SHARED_PROPOSAL' | 'INDIVIDUAL_COMMITMENT';
export type ProposalStatus = 'ACTIVE' | 'REVISED' | 'REMOVED' | 'CONVERTED_TO_AGREEMENT';
export type ChoiceDecision = 'WILLING' | 'NOT_WILLING';
export type DispositionStatus = 'OPEN' | 'COVERED' | 'PARTIAL' | 'SKIPPED';

export interface ProposalRow {
  id: string;
  sessionId: string;
  createdByUserId: string | null;
  source: 'USER_SUBMITTED' | 'AI_SUGGESTED' | 'CURATED' | 'AI_CAPTURED' | 'AI_SUBCHAT';
  kind: ProposalKind;
  status: ProposalStatus;
  description: string;
  duration: string | null;
  measureOfSuccess: string | null;
  unresolvedNeedLabels: string[];
  removedAt: Date | null;
  removedByUserId: string | null;
  /** When its creator shared it (app.proposal_share); null: their private draft (H3). Never cleared. */
  sharedAt: Date | null;
  /** What a choice on it agrees to, by version (+1 per edit of its substance; T-proposal-substance-version, F4). */
  substanceVersion: number;
  createdAt: Date;
  updatedAt: Date;
  /** `proposal_need`: the need_share ids the proposal addresses. */
  needIds: string[];
}

export type ChoiceReplacedReason = 'REVISED' | 'PROPOSAL_EDITED';

/** One row of a participant's stance history on a proposal (append-only, work-k5fk.39). */
export interface ChoiceRow {
  id: string;
  proposalId: string;
  userId: string;
  decision: ChoiceDecision;
  note: string | null;
  /** When its participant shared it; null: theirs alone. Never cleared. */
  sharedAt: Date | null;
  /** When it stopped being the current stance; null: current. */
  replacedAt: Date | null;
  replacedReason: ChoiceReplacedReason | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One shared need's coverage, as two separate facts (PARD-1): whether it has a covering proposal, and who is WILLING
 * on one. Per viewer: the proposals and stances they may see.
 */
export interface CoverageRow {
  needId: string;
  needOwnerUserId: string;
  coveringProposalIds: string[];
  willingUserIds: string[];
  hasCoveringProposal: boolean;
}

export interface DispositionRow {
  userId: string;
  needId: string;
  status: DispositionStatus;
  isCurrent: boolean;
  /** "Leave for now": a fact apart from the walkthrough's status (review services#5). */
  declinedAt: Date | null;
  updatedAt: Date;
}

/** A shared need as one participant may name it: their own label for their own need, else the shared text. */
export interface Stage4Need {
  id: string;
  ownerUserId: string;
  category: NeedCategory;
  sharedText: string;
  /** What THIS viewer sees: own label (owner may read need.label) or the partner's shared text. */
  label: string;
  sharedAt: Date;
}

export interface ClosureRow {
  sessionId: string;
  kind: 'SHARED_AGREEMENT' | 'NO_SHARED_AGREEMENT';
  reason: 'MUTUAL_SELECTION' | 'NO_OVERLAP' | 'BOUNDARY_HONORED' | 'USER_STOPPED';
  summary: string;
  closedByUserId: string | null;
  checkInAt: Date | null;
  closedAt: Date;
}

export interface ClosureItems {
  agreementIds: string[];
  individualCommitmentIds: string[];
  openNeedIds: string[];
}

export interface AgreementRow {
  id: string;
  sessionId: string;
  proposalId: string;
  type: 'MICRO_EXPERIMENT' | 'COMMITMENT' | 'CHECK_IN' | 'HYBRID';
  status: 'AGREED' | 'IN_PROGRESS' | 'COMPLETED' | 'ABANDONED';
  description: string;
  duration: string | null;
  measureOfSuccess: string | null;
  followUpAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  parties: Array<{ userId: string; agreedAt: Date }>;
}

// ============================================================================
// Reads
// ============================================================================

const PROPOSAL_SELECT = {
  id: true,
  sessionId: true,
  createdByUserId: true,
  source: true,
  kind: true,
  status: true,
  description: true,
  duration: true,
  measureOfSuccess: true,
  unresolvedNeedLabels: true,
  removedAt: true,
  removedByUserId: true,
  sharedAt: true,
  substanceVersion: true,
  createdAt: true,
  updatedAt: true,
  needs: { select: { needId: true }, orderBy: { createdAt: 'asc' as const } },
} as const;

type RawProposal = Omit<ProposalRow, 'needIds'> & { needs: Array<{ needId: string }> };

const toProposal = ({ needs, ...p }: RawProposal): ProposalRow => ({ ...p, needIds: needs.map(n => n.needId) });

type ProposalAccessFacts = Pick<ProposalRow, 'kind' | 'createdByUserId' | 'sharedAt'>;

/**
 * May `viewer` see the proposal (loadProposals' rule, spec §1.4): their own, of either kind, and a co-participant's
 * only once its creator shared it (shared_at, which shareProposal stamps through app.proposal_share). Private until
 * shared for both kinds (H3, work-3q76: was every SHARED_PROPOSAL from birth). The proposal app_select policy is the
 * same rule in the database, and the one that holds.
 */
export function proposalVisibleTo(p: ProposalAccessFacts, viewer: Seat): boolean {
  return p.createdByUserId === viewer.userId || p.sharedAt !== null;
}

/**
 * May `editor` edit or revise the proposal: their own, or a SHARED_PROPOSAL its creator shared (owner decision Q2,
 * 2026-12-10: either participant refines a shared proposal, through the sub-chat) — never one still private to its
 * creator, never the partner's INDIVIDUAL_COMMITMENT, even once shared. The app's side of the proposal app_update /
 * proposal_revision app_insert policies, checked first so a request is refused cleanly instead of by the database.
 * Removing and restoring are the creator's alone (proposalRemovableBy). (A converted proposal is refused by the
 * policy as well; callers that may meet one check status themselves.)
 */
export function proposalEditableBy(p: ProposalAccessFacts, editor: Seat): boolean {
  return p.createdByUserId === editor.userId || (p.kind === 'SHARED_PROPOSAL' && p.sharedAt !== null);
}

/** May `actor` remove or restore the proposal: its creator alone (owner decision Q2; t_proposal_app_moves). */
export function proposalRemovableBy(p: Pick<ProposalRow, 'createdByUserId'>, actor: Seat): boolean {
  return p.createdByUserId === actor.userId;
}

/**
 * The session's proposals a viewer may see, newest update first: their own, and a co-participant's once its
 * creator shared it (spec §1.4 proposal RLS; proposalVisibleTo). The policy decides; the filter repeats it so a
 * read never depends on the connection's role alone.
 */
export async function loadProposals(sessionId: string, viewer?: Seat): Promise<ProposalRow[]> {
  const rows = (await prisma.proposal.findMany({
    where: {
      sessionId,
      ...(viewer ? { OR: [{ createdByUserId: viewer.userId }, { sharedAt: { not: null } }] } : {}),
    },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
    select: PROPOSAL_SELECT,
  })) as unknown as RawProposal[];
  return rows.map(toProposal);
}

export async function loadProposal(proposalId: string): Promise<ProposalRow | null> {
  const row = (await prisma.proposal.findUnique({
    where: { id: proposalId },
    select: PROPOSAL_SELECT,
  })) as unknown as RawProposal | null;
  return row ? toProposal(row) : null;
}

/**
 * Every choice row `viewer` may read, current and replaced, oldest first: their own, and a co-participant's only the
 * rows that participant shared (shared_at; the proposal_choice RLS arm, applied here too). A co-participant's replaced
 * shared row is their earlier stance; a row they never shared — a private revision among them — is never read.
 */
export async function loadVisibleChoiceHistory(sessionId: string, viewer: Seat): Promise<ChoiceRow[]> {
  return decryptRawRows(
    await prisma.$queryRaw<ChoiceRow[]>`
    SELECT c.id, c.proposal_id AS "proposalId", c.user_id AS "userId", c.decision::text AS decision,
           c.note, c.shared_at AS "sharedAt", c.replaced_at AS "replacedAt",
           c.replaced_reason::text AS "replacedReason", c.created_at AS "createdAt", c.updated_at AS "updatedAt"
    FROM proposal_choice c
    JOIN proposal pr ON pr.id = c.proposal_id AND pr.session_id = ${sessionId}::uuid
    WHERE c.session_id = ${sessionId}::uuid
      AND (c.user_id = ${viewer.userId}::uuid OR c.shared_at IS NOT NULL)
    ORDER BY c.created_at, c.id`,
    { note: 'proposal_choice.note' },
  );
}

/** What the stance rules read of a choice row. */
export type ChoiceFacts = Pick<ChoiceRow, 'proposalId' | 'userId' | 'sharedAt' | 'replacedAt'>;

/** The current rows of a choice history (one per proposal and participant at most). */
export function currentChoices<T extends ChoiceFacts>(rows: T[]): T[] {
  return rows.filter(c => c.replacedAt === null);
}

/**
 * The current stances `viewer` may read, newest chosen first: their own current choice on each proposal (shared or not),
 * and a co-participant's current choice only once shared. What coverage, prompts and the share gate count — never a
 * replaced stance.
 */
export async function loadVisibleChoices(sessionId: string, viewer: Seat): Promise<ChoiceRow[]> {
  // Newest stance first: by when it was chosen (created_at). Not updated_at — sharing stamps shared_at, which moves
  // updated_at on every row shared at once and would order them by id.
  return currentChoices(await loadVisibleChoiceHistory(sessionId, viewer)).sort(
    (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.proposalId < b.proposalId ? -1 : 1),
  );
}

/** Proposals among `liveProposalIds` with no current choice of the participant's, though they chose on it before. */
function clearedProposalIds(rows: ChoiceFacts[], liveProposalIds: Set<string>): Set<string> {
  const current = new Set(currentChoices(rows).map(c => c.proposalId));
  return new Set(
    rows.filter(c => liveProposalIds.has(c.proposalId) && !current.has(c.proposalId)).map(c => c.proposalId),
  );
}

/**
 * Where a participant's shared stance stands, from their SHARED rows alone — what a co-participant can know, and all
 * the closure may decide on (no oracle on a private choice): the proposals on which their last shared choice was
 * replaced (a revision not shared yet, or an edit of the proposal's substance) and that hold no current shared choice.
 */
export function revisingProposalIds(rows: ChoiceFacts[], userId: string, liveProposalIds: Set<string>): Set<string> {
  const shared = rows.filter(c => c.userId === userId && c.sharedAt !== null);
  return clearedProposalIds(shared, liveProposalIds);
}

export type StanceStatus = 'NOT_STARTED' | 'SUBMITTED' | 'REVISING';

/** The proposals a choice can still stand on: not removed, not converted (choice_set's rule). */
export function liveProposalIdsOf(proposals: Array<Pick<ProposalRow, 'id' | 'status'>>): Set<string> {
  return new Set(proposals.filter(p => p.status === 'ACTIVE' || p.status === 'REVISED').map(p => p.id));
}

/**
 * What a stance status is decided over (work-k5fk.39 F3, F5): the live proposals every member sees — one its
 * creator shared (H3, work-3q76: of either kind); never one still private to its creator, whose stances are not the
 * partner's to know of — and, of those, the proposals the share gate asks a stance on (`sharedProposals`: ACTIVE
 * SHARED_PROPOSALs, the gate's own terms; review R2-3). The gate (POST /stage4/share-selections) reads the same list.
 */
export interface StanceScope {
  liveIds: Set<string>;
  sharedProposals: Array<{ id: string; sharedAt: Date }>;
}

export function stanceScopeOf(proposals: Array<Pick<ProposalRow, 'id' | 'kind' | 'status' | 'sharedAt'>>): StanceScope {
  const seen = proposals.filter(p => p.sharedAt !== null);
  return {
    liveIds: liveProposalIdsOf(seen),
    sharedProposals: seen
      .filter(p => p.kind === 'SHARED_PROPOSAL' && p.status === 'ACTIVE')
      .map(p => ({ id: p.id, sharedAt: p.sharedAt as Date })),
  };
}

/**
 * The proposals the share gate asks a stance on (`scope.sharedProposals`) that hold no current SHARED stance of the
 * participant's — "submitted" in the gate's own terms (review R2-3): whenever a proposal was shared, a participant is
 * submitted only with a shared stance on each one the gate asks about now. It subsumes F3 (a proposal shared after
 * their last share holds none), and it also covers one shared before it that was removed at the time, so the gate did
 * not ask, and then restored. From shared facts alone, so the partner and the closure read it the same way. Empty when
 * none of the participant's shared rows are readable: a viewer who has not shared a stance of their own reads none of
 * the partner's (proposal_choice app_select), and the partner reads as they did before (NOT_STARTED or SUBMITTED).
 */
export function unstancedSharedProposalIds(rows: ChoiceFacts[], userId: string, scope: StanceScope): Set<string> {
  const shared = rows.filter(c => c.userId === userId && c.sharedAt !== null);
  if (shared.length === 0) return new Set();
  const standing = new Set(currentChoices(shared).map(c => c.proposalId));
  return new Set(scope.sharedProposals.filter(p => !standing.has(p.id)).map(p => p.id));
}

/**
 * A co-participant's stance status, from what the viewer may read (their shared rows) over what both see: NOT_STARTED
 * until they first shared (choices_shared, never un-reached); REVISING while a stance they shared no longer stands
 * with nothing shared in its place, or a proposal the share gate asks about holds no current shared stance of theirs
 * (R2-3, subsuming F3); SUBMITTED otherwise. The closure decides "every participant submitted" by the same rule.
 */
export function sharedStanceStatus(
  hasShared: boolean,
  rows: ChoiceFacts[],
  userId: string,
  scope: StanceScope,
): StanceStatus {
  if (!hasShared) return 'NOT_STARTED';
  return revisingProposalIds(rows, userId, scope.liveIds).size > 0 ||
    unstancedSharedProposalIds(rows, userId, scope).size > 0
    ? 'REVISING'
    : 'SUBMITTED';
}

/**
 * The viewer's own stance status, from all their rows, over the live proposals every member sees (`scope.liveIds`:
 * shared ones only): REVISING once they shared and then hold a choice not shared yet, or a live proposal they chose on
 * before has no current choice of theirs (an edit sent it back to "needs agreement"), or — as the partner sees it — a
 * proposal the share gate asks about holds no current shared stance of theirs (R2-3): they share again. A stance on
 * their own unshared draft never counts (review R1-9b): app.choices_share can never stamp it, so it would hold them at
 * REVISING while the partner reads them SUBMITTED. It is theirs alone until they share the draft; then it counts.
 */
export function ownStanceStatus(
  hasShared: boolean,
  rows: ChoiceFacts[],
  userId: string,
  scope: StanceScope,
): StanceStatus {
  if (!hasShared) return 'NOT_STARTED';
  const mine = rows.filter(c => c.userId === userId);
  const unshared = currentChoices(mine).some(c => c.sharedAt === null && scope.liveIds.has(c.proposalId));
  return unshared ||
    clearedProposalIds(mine, scope.liveIds).size > 0 ||
    unstancedSharedProposalIds(mine, userId, scope).size > 0
    ? 'REVISING'
    : 'SUBMITTED';
}

/**
 * The proposals on which the participant's choice was cleared — by an edit of the proposal's substance — and they
 * have not chosen again: "needs choosing again".
 */
export function needsChoosingAgainIds(rows: ChoiceFacts[], userId: string, liveProposalIds: Set<string>): Set<string> {
  return clearedProposalIds(
    rows.filter(c => c.userId === userId),
    liveProposalIds,
  );
}

/** `v_need_coverage` for the session (shared needs only), under the caller's RLS. */
export async function loadCoverage(sessionId: string): Promise<CoverageRow[]> {
  return prisma.$queryRaw<CoverageRow[]>`
    SELECT need_id AS "needId", need_owner_user_id AS "needOwnerUserId",
           covering_proposal_ids AS "coveringProposalIds", willing_user_ids AS "willingUserIds",
           has_covering_proposal AS "hasCoveringProposal"
    FROM v_need_coverage WHERE session_id = ${sessionId}::uuid`;
}

/**
 * Coverage of one need from the proposals and choices a viewer may see — the ONE implementation of R20 the app uses
 * (the view's rule under the viewer's RLS), as two separate facts (PARD-1): the covering proposals the viewer may see
 * (`hasCoveringProposal` when there is one) and the present humans WILLING on one of them (from the viewer's visible
 * choices). No single status: "has a proposal" and "who is willing" answer different questions. Pure.
 */
export function visibleCoverageOf(
  coveringProposalIds: string[],
  visibleProposalIds: Set<string>,
  visibleChoices: Array<{ proposalId: string; userId: string; decision: string }>,
  humanUserIds: string[],
): { coveringProposalIds: string[]; willingUserIds: string[]; hasCoveringProposal: boolean } {
  const covering = coveringProposalIds.filter(id => visibleProposalIds.has(id));
  const willing = [
    ...new Set(
      visibleChoices
        .filter(ch => ch.decision === 'WILLING' && covering.includes(ch.proposalId) && humanUserIds.includes(ch.userId))
        .map(ch => ch.userId),
    ),
  ];
  return { coveringProposalIds: covering, willingUserIds: willing, hasCoveringProposal: covering.length > 0 };
}

/**
 * `v_need_coverage` as `viewer` may see it (TS-11 fix round 2): covering proposals limited to the proposals the
 * viewer may see, and the willing side recomputed from the choices the viewer may see — the rule the view applies
 * under the viewer's RLS, repeated here so a read never depends on the connection's role alone.
 */
export async function loadVisibleCoverage(sessionId: string, viewer: Seat): Promise<CoverageRow[]> {
  const [coverage, proposals, choices, humans] = await Promise.all([
    loadCoverage(sessionId),
    loadProposals(sessionId, viewer),
    loadVisibleChoices(sessionId, viewer),
    presentHumans(sessionId),
  ]);
  const visible = new Set(proposals.map(p => p.id));
  const humanUserIds = humans.map(h => h.userId);
  return coverage.map(c => ({ ...c, ...visibleCoverageOf(c.coveringProposalIds, visible, choices, humanUserIds) }));
}

/**
 * The session's live shared needs as `viewer` names them (v_need_shared; the
 * viewer's own need labels from their own `need` rows — need_share.need_id is
 * the need's id).
 */
export async function loadStage4Needs(sessionId: string, viewer: Seat): Promise<Stage4Need[]> {
  const shared = decryptRawRows(
    await prisma.$queryRaw<
      Array<{ needId: string; userId: string; category: NeedCategory; sharedText: string; sharedAt: Date }>
    >`
    SELECT need_id AS "needId", user_id AS "userId", category::text AS category,
           shared_text AS "sharedText", shared_at AS "sharedAt"
    FROM v_need_shared WHERE session_id = ${sessionId}::uuid`,
    { sharedText: 'need_share.shared_text' },
  );
  const ownIds = shared.filter(n => n.userId === viewer.userId).map(n => n.needId);
  const own = ownIds.length
    ? await prisma.need.findMany({
        where: { id: { in: ownIds }, sessionId: viewer.sessionId, userId: viewer.userId },
        select: { id: true, label: true, createdAt: true },
      })
    : [];
  const ownById = new Map(own.map(n => [n.id, n]));
  return shared
    .map(n => ({
      id: n.needId,
      ownerUserId: n.userId,
      category: n.category,
      sharedText: n.sharedText,
      label: ownById.get(n.needId)?.label ?? n.sharedText,
      sharedAt: n.sharedAt,
      order: ownById.get(n.needId)?.createdAt ?? n.sharedAt,
    }))
    .sort((a, b) => a.order.getTime() - b.order.getTime() || (a.id < b.id ? -1 : 1))
    .map(({ order: _order, ...n }) => n);
}

export async function loadDispositions(seat: Seat): Promise<DispositionRow[]> {
  return (await prisma.needDisposition.findMany({
    where: { sessionId: seat.sessionId, userId: seat.userId },
    select: { userId: true, needId: true, status: true, isCurrent: true, declinedAt: true, updatedAt: true },
  })) as DispositionRow[];
}

export async function loadClosure(sessionId: string): Promise<ClosureRow | null> {
  return (await prisma.sessionClosure.findUnique({
    where: { sessionId },
    select: {
      sessionId: true,
      kind: true,
      reason: true,
      summary: true,
      closedByUserId: true,
      checkInAt: true,
      closedAt: true,
    },
  })) as ClosureRow | null;
}

/** `v_session_closure_items`: agreements, individual commitments, open (shared) needs. */
export async function loadClosureItems(sessionId: string): Promise<ClosureItems> {
  const [row] = await prisma.$queryRaw<ClosureItems[]>`
    SELECT agreement_ids AS "agreementIds", individual_commitment_ids AS "individualCommitmentIds",
           open_need_ids AS "openNeedIds"
    FROM v_session_closure_items WHERE session_id = ${sessionId}::uuid`;
  return row ?? { agreementIds: [], individualCommitmentIds: [], openNeedIds: [] };
}

export async function loadAgreements(sessionId: string): Promise<AgreementRow[]> {
  return (await prisma.agreement.findMany({
    where: { sessionId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      sessionId: true,
      proposalId: true,
      type: true,
      status: true,
      description: true,
      duration: true,
      measureOfSuccess: true,
      followUpAt: true,
      completedAt: true,
      createdAt: true,
      parties: { select: { userId: true, agreedAt: true } },
    },
  })) as AgreementRow[];
}

export async function hasMilestone(seat: Seat, key: string): Promise<boolean> {
  return (
    (await prisma.participantMilestone.count({
      where: { sessionId: seat.sessionId, userId: seat.userId, milestoneKey: key },
    })) > 0
  );
}

/** Present human participants of the session, in join order. */
export async function presentHumans(sessionId: string): Promise<Seat[]> {
  return prisma.participant.findMany({
    where: { sessionId, kind: 'human', leftAt: null },
    orderBy: [{ joinedAt: 'asc' }, { userId: 'asc' }],
    select: { sessionId: true, userId: true },
  });
}

// ============================================================================
// Writes (app connection: the participant's own rows)
// ============================================================================

/** app.choice_set's refusal when the proposal's substance changed since the chooser read it (F4). */
export const CHOICE_STALE_SQLSTATE = 'MWC01';

/** The chooser named a version of the proposal that is no longer its text: they review it and choose again. */
export class ChoiceStaleError extends Error {
  constructor() {
    super('This proposal changed; review it and choose again');
    this.name = 'ChoiceStaleError';
  }
}

type ChoiceDb =
  | Pick<PrismaClient, 'proposalChoice' | '$queryRaw'>
  | Pick<AppPrismaClient, 'proposalChoice' | '$queryRaw'>;

/**
 * Record the participant's choice on a proposal (work-k5fk.39): app.choice_set, identity-bound (the request's user,
 * present, on a live proposal they may see) — append-only: their current row is stamped replaced (REVISED) and a new,
 * unshared one holds the choice. `expectedVersion` is the proposal's substance_version the chooser read: if its text
 * changed since, nothing is written and ChoiceStaleError is thrown (F4). A choice equal to the current one (decision
 * and note) writes nothing, so re-sending one's stances does not read as a revision. `replacedShared`: the replaced
 * row was shared — the partner now sees that stance as an earlier one, and that the participant is revising.
 */
export async function recordChoice(
  args: {
    proposalId: string;
    seat: Seat;
    decision: ChoiceDecision;
    note?: string | null;
    expectedVersion: number;
  },
  db: ChoiceDb = prisma,
): Promise<{ changed: boolean; replacedShared: boolean }> {
  const note = args.note ?? null;
  const current = await db.proposalChoice.findFirst({
    where: { proposalId: args.proposalId, sessionId: args.seat.sessionId, userId: args.seat.userId, replacedAt: null },
    select: { decision: true, note: true, sharedAt: true },
  });
  if (current && current.decision === args.decision && (current.note ?? null) === note) {
    return { changed: false, replacedShared: false };
  }
  try {
    await db.$queryRaw`
      SELECT app.choice_set(${args.proposalId}::uuid, ${args.decision}::choice_decision,
                            ${encryptColumnValue('proposal_choice', 'note', note)}::ciphertext,
                            ${args.expectedVersion}::integer) AS id`;
  } catch (error) {
    if (getPgSqlState(error) === CHOICE_STALE_SQLSTATE) throw new ChoiceStaleError();
    throw error;
  }
  return { changed: true, replacedShared: Boolean(current?.sharedAt) };
}

/**
 * The participant shares their choices: `choices_shared` (the first share; self-assertable, never un-reached) and
 * app.choices_share, which stamps shared_at once on each current row not yet shared (identity-bound). A replaced row
 * is never shared, so a revision made before sharing stays private. Returns whether the milestone was reached now and
 * how many rows were stamped now: a share that did neither changed nothing the partner can read (review R1-9a).
 */
export async function shareChoices(seat: Seat): Promise<{ reached: boolean; stamped: number }> {
  // Share moment (writer-principal rule): the stamped choices — their notes — become the co-participant's to read,
  // so the hook runs in the share's transaction. W13 re-encrypts here.
  // Shares no individual commitment: each is shared by its own action (shareCommitment; owner decision 2026-11-25,
  // work-k5fk.37 — was: every one of the participant's commitments, with their stances).
  return prisma.$transaction(async tx => {
    const reached = await reachMilestone(seat, 'choices_shared', new Date(), tx);
    const stamped = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM app.choices_share(${seat.sessionId}::uuid) AS id`;
    await reencryptForSession(
      {
        moment: 'choices-shared',
        sessionId: seat.sessionId,
        rows: stamped.map(r => ({ table: 'proposal_choice', id: r.id })),
      },
      tx,
    );
    return { reached, stamped: stamped.length };
  });
}

/**
 * Share one of the participant's own proposals, of either kind, with the co-participants (H3, work-3q76; owner
 * decision 2026-11-25, work-k5fk.37): app.proposal_share, identity-bound (the request's user; it must be the creator,
 * present) — stamps its shared_at once; never cleared. It releases only the current text: the revisions made before
 * it (earlier wordings, the captured quote) stay the creator's (proposal_revision app_select), and so do the
 * creator's stances on it until they share them again. The description is session-encrypted, so nothing
 * re-encrypts. True when stamped now, false when it was already shared.
 */
export async function shareProposal(proposalId: string): Promise<boolean> {
  const [row] = await prisma.$queryRaw<Array<{ stamped: boolean }>>`
    SELECT app.proposal_share(${proposalId}::uuid) AS stamped`;
  return row.stamped;
}

export type ProposalSubstance = Pick<ProposalRow, 'description' | 'duration' | 'measureOfSuccess'>;

/**
 * The substance columns an edit writes: only those whose text changes (work-k5fk.39). An edit of a proposal's
 * substance sends it back to "needs agreement" — T-proposal-substance-edit stamps every participant's current choice
 * replaced — and the trigger compares the stored ciphertext, which is sealed under a random IV: re-sealing unchanged
 * text would read as an edit. A key left undefined in `next` is not written.
 */
export function substanceEdit(
  current: ProposalSubstance,
  next: Partial<ProposalSubstance>,
): Partial<ProposalSubstance> {
  const out: Partial<ProposalSubstance> = {};
  if (next.description !== undefined && next.description !== current.description) out.description = next.description;
  if (next.duration !== undefined && next.duration !== current.duration) out.duration = next.duration;
  if (next.measureOfSuccess !== undefined && next.measureOfSuccess !== current.measureOfSuccess) {
    out.measureOfSuccess = next.measureOfSuccess;
  }
  return out;
}

/**
 * Link a proposal to shared needs. Only `need_share` ids can be named (FK). `unresolvedLabels`, when given, replaces
 * `unresolved_need_labels` (labels that resolve to no shared need of the session, kept as text); when left out, the
 * column is not written — capture stores only resolved ids and never a model's free label (review R1-7).
 */
export async function setProposalNeeds(
  db: Pick<PrismaClient, 'proposalNeed' | 'proposal'> | Pick<AppPrismaClient, 'proposalNeed' | 'proposal'>,
  proposalId: string,
  needIds: string[],
  unresolvedLabels?: string[],
): Promise<void> {
  const unique = [...new Set(needIds)];
  const { sessionId } = await db.proposal.findUniqueOrThrow({ where: { id: proposalId }, select: { sessionId: true } });
  await db.proposalNeed.deleteMany({ where: { proposalId, needId: { notIn: unique } } });
  for (const needId of unique) {
    await db.proposalNeed.upsert({
      where: { proposalId_needId: { proposalId, needId } },
      create: { proposalId, needId, sessionId },
      update: {},
    });
  }
  if (unresolvedLabels === undefined) return;
  await db.proposal.update({
    where: { id: proposalId },
    data: { unresolvedNeedLabels: [...new Set(unresolvedLabels)] },
  });
}

function normalizeNeedToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function needLabelMatches(label: string, need: string): boolean {
  const a = normalizeNeedToken(label);
  const b = normalizeNeedToken(need);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return true;
  const tokensA = new Set(a.split(' ').filter(token => token.length > 2));
  const tokensB = new Set(b.split(' ').filter(token => token.length > 2));
  if (tokensA.size === 0 || tokensB.size === 0) return false;
  let shared = 0;
  for (const token of tokensA) if (tokensB.has(token)) shared += 1;
  const denom = Math.min(tokensA.size, tokensB.size);
  return denom > 0 && shared / denom >= 0.5;
}

/**
 * Resolve the labels a proposal claims to address against the session's
 * shared needs as `actor` names them (their own labels, the partner's shared
 * text); a label may also be a need_share id.
 */
export async function resolveNeedLabels(
  sessionId: string,
  actor: Seat,
  labels: string[] | null | undefined,
): Promise<{ needIds: string[]; unresolved: string[] }> {
  if (!labels || labels.length === 0) return { needIds: [], unresolved: [] };
  const needs = await loadStage4Needs(sessionId, actor);
  const needIds = new Set<string>();
  const unresolved: string[] = [];
  for (const label of labels) {
    const hits = needs.filter(
      n => label === n.id || needLabelMatches(label, n.label) || needLabelMatches(label, n.sharedText),
    );
    if (hits.length === 0) unresolved.push(label);
    for (const h of hits) needIds.add(h.id);
  }
  return { needIds: [...needIds], unresolved };
}

// ============================================================================
// Job writers (spec: agreement / agreement_party / session_closure are "I job")
// ============================================================================

export interface AgreementToCreate {
  proposalId: string;
  type: AgreementRow['type'];
  followUpAt: Date | null;
}

/** The agreement as written: its id and the text copied from the proposal locked in the same transaction (F11). */
export interface InsertedAgreement {
  id: string;
  proposalId: string;
  description: string;
}

/**
 * A proposal the closure meant to convert is not convertible when it is locked (work-k5fk.39 F11): it is no longer
 * ACTIVE / REVISED, it is not shared, or a party no longer holds a current, shared WILLING on it — it changed since
 * the closure read it.
 */
export class ProposalNotConvertibleError extends Error {
  constructor(readonly proposalId: string) {
    super('A proposal or a stance on it changed while closing; review it and close again');
    this.name = 'ProposalNotConvertibleError';
  }
}

/**
 * Agreements on the JOB connection, in the closure's transaction (work-k5fk.39 F11). Each proposal is locked FOR
 * UPDATE first — no choice (app.choice_set's FOR SHARE) and no edit of its substance can land until the transaction
 * ends — and must then be ACTIVE or REVISED with every party currently and visibly WILLING on it (current, shared
 * rows), else ProposalNotConvertibleError and nothing is written. The agreement copies the text of that locked row,
 * never text read before the transaction. Then one `agreement_party` per present human (the deferred
 * T-agreement-parties re-checks at COMMIT that the party set is every present human, each WILLING), the proposal
 * converted (only from ACTIVE / REVISED), and its revision row.
 */
export interface CreateAgreementsArgs {
  sessionId: string;
  actorUserId: string | null;
  partyUserIds: string[];
  agreements: AgreementToCreate[];
  at?: Date;
  /** A proposal_revision.reason marker (R47); never free text. */
  reason?: ProposalRevisionReason;
}

/** The agreement writes of a closure, inside the closure's worker transaction scoped to the session (stage4-closure.ts). */
export async function insertAgreementsTx(tx: JobTx, args: CreateAgreementsArgs): Promise<InsertedAgreement[]> {
  const at = args.at ?? new Date();
  const out: InsertedAgreement[] = [];
  // In id order, so two closures lock in one order.
  for (const a of [...args.agreements].sort((x, y) => (x.proposalId < y.proposalId ? -1 : 1))) {
    const [locked] = decryptRawRows(
      await tx.$queryRaw<
        Array<{
          status: string;
          shared: boolean;
          description: string;
          duration: string | null;
          measureOfSuccess: string | null;
        }>
      >`
        SELECT status::text AS status, shared_at IS NOT NULL AS shared, description, duration,
               measure_of_success AS "measureOfSuccess"
        FROM proposal WHERE id = ${a.proposalId}::uuid AND session_id = ${args.sessionId}::uuid FOR UPDATE`,
      {
        description: 'proposal.description',
        duration: 'proposal.duration',
        measureOfSuccess: 'proposal.measure_of_success',
      },
    );
    // H3 (work-3q76): only a proposal its creator shared becomes an agreement (T-agreement-parties holds it too).
    if (!locked || !locked.shared || (locked.status !== 'ACTIVE' && locked.status !== 'REVISED')) {
      throw new ProposalNotConvertibleError(a.proposalId);
    }
    const willing = await tx.$queryRaw<Array<{ user_id: string }>>`
      SELECT user_id FROM proposal_choice
      WHERE proposal_id = ${a.proposalId}::uuid AND session_id = ${args.sessionId}::uuid
        AND decision = 'WILLING' AND replaced_at IS NULL AND shared_at IS NOT NULL`;
    const willingIds = new Set(willing.map(w => w.user_id));
    if (!args.partyUserIds.every(uid => willingIds.has(uid))) throw new ProposalNotConvertibleError(a.proposalId);

    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      INSERT INTO agreement (session_id, proposal_id, type, status, description, duration, measure_of_success, follow_up_at)
      VALUES (${args.sessionId}::uuid, ${a.proposalId}::uuid, ${a.type}::agreement_type, 'AGREED',
              ${encryptColumnValue('agreement', 'description', locked.description)},
              ${encryptColumnValue('agreement', 'duration', locked.duration)},
              ${encryptColumnValue('agreement', 'measure_of_success', locked.measureOfSuccess)}, ${a.followUpAt})
      RETURNING id`;
    for (const uid of args.partyUserIds) {
      await tx.$executeRaw`
        INSERT INTO agreement_party (agreement_id, session_id, user_id, agreed_at)
        VALUES (${row.id}::uuid, ${args.sessionId}::uuid, ${uid}::uuid, ${at})`;
    }
    await tx.$executeRaw`
      UPDATE proposal SET status = 'CONVERTED_TO_AGREEMENT'
      WHERE id = ${a.proposalId}::uuid AND status IN ('ACTIVE', 'REVISED')`;
    await tx.$executeRaw`
      INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, before, after, reason)
      VALUES (${a.proposalId}::uuid, ${args.sessionId}::uuid, ${args.actorUserId}::uuid, 'CONVERTED',
              ${JSON.stringify(encryptColumnValue('proposal_revision', 'before', { status: locked.status }))}::jsonb,
              ${JSON.stringify(encryptColumnValue('proposal_revision', 'after', { agreementId: row.id, status: 'CONVERTED_TO_AGREEMENT' }))}::jsonb,
              ${proposalRevisionReason(args.reason ?? PROPOSAL_REVISION_REASONS.MUTUAL_CLOSURE)}::proposal_revision_reason)`;
    out.push({ id: row.id, proposalId: a.proposalId, description: locked.description });
  }
  // In the order asked (the closure pairs them with its proposals).
  return args.agreements.map(a => out.find(o => o.proposalId === a.proposalId)!);
}

/**
 * Close the repair stage on the JOB connection: the `session_closure` row and
 * the session RESOLVED (app.session_set_status), in the closure's transaction; its
 * t_session_closure_closed trigger reaches `closed` for every present human in
 * the same transaction (review services#4).
 */
export interface CloseSessionArgs {
  sessionId: string;
  kind: ClosureRow['kind'];
  reason: ClosureRow['reason'];
  summary: string;
  closedByUserId: string | null;
  checkInAt: Date | null;
  at?: Date;
}

/** The closure row and the session RESOLVED, inside a caller's worker transaction scoped to the session. */
export async function insertClosureTx(tx: JobTx, args: CloseSessionArgs): Promise<void> {
  const at = args.at ?? new Date();
  await tx.$executeRaw`
    INSERT INTO session_closure (session_id, kind, reason, summary, closed_by_user_id, check_in_at, closed_at)
    VALUES (${args.sessionId}::uuid, ${args.kind}::closure_kind, ${args.reason}::closure_reason, ${encryptColumnValue('session_closure', 'summary', args.summary)},
            ${args.closedByUserId}::uuid, ${args.checkInAt}, ${at})`;
  await tx.$executeRaw`SELECT app.session_set_status(${args.sessionId}::uuid, 'RESOLVED'::session_status)`;
}
