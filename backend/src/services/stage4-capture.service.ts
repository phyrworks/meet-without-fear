/**
 * Stage 4 capture (TS-11): proposals captured from the conversation, on the target tables.
 *
 * Private until shared (H3, work-3q76; owner decisions Q4 2026-12-10): a chat turn writes only private drafts of its
 * own speaker. Only the model's typed `<stage4_proposals>` block writes; no regex reads the user's message for a
 * proposal, a removal, a restore, a revision, a kind change or a stance.
 *
 *   ADD                         → a private draft of the speaker (shared_at NULL, source AI_CAPTURED), with the
 *                                 block's text as the CREATED revision's capturedQuote: a revision made before the
 *                                 share is its creator's alone (proposal_revision app_select). A near-copy of one of
 *                                 the speaker's own drafts revises that draft instead.
 *   REVISE / REMOVE             → only the speaker's own unshared draft; anything else is skipped. A shared proposal
 *                                 changes only through an explicit action (the sub-chat, Remove, Restore).
 *   needsAddressed[] labels     → proposal_need over need_share ids; an unmatched label is dropped (review R1-7)
 *   revision reason             → a fixed marker, never model text
 *
 * The turn publishes nothing on the session channel: nothing it writes is the partner's to see. The closure signal is a
 * content-free suggestion the participant confirms through POST /stage4/close (AI-12).
 */

import { Stage4ProposalKind, Stage4ProposalStatus } from '@meet-without-fear/shared';
import type { Prisma } from '../generated/prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { isSupersededStrategy } from '../utils/strategy-dedupe';
import { resolveParticipant, type Seat } from './participant-resolver';
import {
  loadProposals,
  resolveNeedLabels,
  setProposalNeeds,
  substanceEdit,
  type ProposalRow as StoreProposalRow,
} from './stage4-store';

export type Stage4CaptureInput = {
  sessionId: string;
  userId: string;
  messageId: string;
  userMessage: string;
  aiResponse: string;
  structuredProposals?: Stage4StructuredProposalInput[];
  topicFrame?: string;
};

export type Stage4StructuredProposalInput = {
  action?: 'ADD' | 'REVISE' | 'REMOVE' | 'IGNORE';
  targetProposalId?: string;
  classification: 'PROPOSAL' | 'REFLECTION' | 'SUCCESS_MARKER' | 'PROCESS';
  description: string;
  kind?: Stage4ProposalKind;
  ownerUserId?: string;
  needsAddressed?: string[];
  duration?: string;
  measureOfSuccess?: string;
};

export type Stage4InventoryOperation =
  | {
      type: 'ADD_PROPOSAL';
      tempKey: string;
      kind: Stage4ProposalKind;
      ownerUserId?: string;
      description: string;
      needsAddressed: string[];
      duration?: string;
      measureOfSuccess?: string;
      capturedQuote?: string;
    }
  | {
      type: 'REVISE_PROPOSAL';
      proposalId: string;
      description?: string;
      needsAddressed?: string[];
      duration?: string;
      measureOfSuccess?: string;
      kind?: Stage4ProposalKind;
    }
  | {
      type: 'REMOVE_PROPOSAL';
      proposalId: string;
    };

/** A closure suggestion: content-free (AI-12). The participant confirms it through POST /stage4/close. */
export type Stage4ClosureSignalDTO = {
  readyToClose: true;
};

export type Stage4CaptureResult = {
  operations: Stage4InventoryOperation[];
  closureSignal?: Stage4ClosureSignalDTO;
  confidence: number;
  rationale: string;
  appliedOperationCount: number;
  skippedOperationCount: number;
  /** The speaker's own drafts this turn sent back to "needs agreement" by rewriting their substance (work-k5fk.39). */
  substanceEditedProposalIds?: string[];
};

/** A proposal as the extraction reads it (the DTO enums for status and kind). */
type ProposalRow = Omit<StoreProposalRow, 'status' | 'kind'> & {
  status: Stage4ProposalStatus;
  kind: Stage4ProposalKind;
};

/** The confidence a typed block carries: the model emitted it as a tool call, not as prose read by a pattern. */
const TYPED_BLOCK_CONFIDENCE = 0.92;

/**
 * The reason a capture revision records: a fixed marker, never the model's or the user's text (a revision made after
 * the share is read by both members).
 */
const REVISION_REASON = {
  CREATED: 'Captured from the Stage 4 conversation as a private draft.',
  REFINED: 'A refined version captured from the Stage 4 conversation.',
  REVISED: 'Revised from the Stage 4 conversation.',
  REMOVED: 'Removed from the Stage 4 conversation.',
} as const;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tidy the typed block's description (a leading "to", a kind label the model appended, end punctuation). */
function cleanProposalDescription(value: string): string {
  return value
    .replace(/^to\s+/i, '')
    .replace(/^(?:what\s+i\s+can\s+)?commit\s+to\s+is\s+/i, '')
    .replace(/^private\s+weekly\s+check[-\s]*in:\s*/i, '')
    .replace(/\s*\((?:shared proposal|(?:private\s+)?individual commitment|private commitment)\)\s*$/i, '')
    .replace(/\s+(?:please|maybe|i think|if that works)$/i, '')
    .replace(/[.!?]+$/g, '')
    .trim();
}

const TOPIC_OVERLAP_THRESHOLD = 0.6;
const MIN_STEM_LENGTH = 4;

function normalizeWord(word: string): string {
  return word.replace(/[''’]s$/i, '').replace(/(?:ing|tion|ment|ness|ates|ated|ting|ted|ies|es|ed|ly|s)$/i, '');
}

function fuzzyWordMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const stemA = normalizeWord(a);
  const stemB = normalizeWord(b);
  return stemA.length >= MIN_STEM_LENGTH && stemB.length >= MIN_STEM_LENGTH && stemA === stemB;
}

function getTopicOverlapScore(haystack: string, needle: string): number {
  const haystackWords = normalizeText(haystack).split(' ').filter(Boolean);
  const needleWords = normalizeText(needle)
    .split(' ')
    .filter(word => word.length > 2);
  if (needleWords.length === 0) return 0;
  const overlap = needleWords.filter(nw => haystackWords.some(hw => fuzzyWordMatch(hw, nw))).length;
  return overlap / needleWords.length;
}

/** A typed ADD that only restates the session's topic is not a proposal (a filter: it never writes). */
function isTopicRestatement(description: string, topicFrame: string | undefined): boolean {
  if (!topicFrame) return false;
  return getTopicOverlapScore(description, topicFrame) >= TOPIC_OVERLAP_THRESHOLD;
}

/** The operations the model's typed block asks for. Nothing else in the turn becomes an operation (Q4). */
function extractOperations(input: Stage4CaptureInput): Stage4InventoryOperation[] {
  const operations: Stage4InventoryOperation[] = [];
  for (const proposal of input.structuredProposals ?? []) {
    const action = proposal.action ?? 'ADD';
    if (action === 'IGNORE') continue;
    if (action === 'REMOVE' && proposal.targetProposalId) {
      operations.push({ type: 'REMOVE_PROPOSAL', proposalId: proposal.targetProposalId });
      continue;
    }
    if (proposal.classification !== 'PROPOSAL' || !proposal.kind) continue;
    const description = cleanProposalDescription(proposal.description);
    if (!description) continue;
    if (isTopicRestatement(description, input.topicFrame)) continue;
    if (action === 'REVISE' && proposal.targetProposalId) {
      operations.push({
        type: 'REVISE_PROPOSAL',
        proposalId: proposal.targetProposalId,
        description,
        kind: proposal.kind,
        needsAddressed: proposal.needsAddressed ?? [],
        duration: proposal.duration,
        measureOfSuccess: proposal.measureOfSuccess,
      });
      continue;
    }
    operations.push({
      type: 'ADD_PROPOSAL',
      tempKey: `structured-${operations.length}`,
      kind: proposal.kind,
      ownerUserId:
        proposal.kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT
          ? (proposal.ownerUserId ?? input.userId)
          : proposal.ownerUserId,
      description,
      needsAddressed: proposal.needsAddressed ?? [],
      duration: proposal.duration,
      measureOfSuccess: proposal.measureOfSuccess,
      capturedQuote: proposal.description,
    });
  }
  return operations;
}

/**
 * Explicit stop language in the participant's own message, as a suggestion only (AI-12, Q4): the turn never closes the
 * session, and nothing of the message is kept. The participant confirms through POST /stage4/close.
 */
function inferClosureSuggestion(message: string): Stage4ClosureSignalDTO | undefined {
  const explicitStop =
    /\b(?:stop here|stop this|close here|close this|right place to close|ready to close|no agreement|no shared agreement|without a shared agreement)\b/i.test(
      message,
    ) ||
    /\b(?:feels|feel|is)\s+complete\s+(?:for now|enough to close|as a stopping point|to stop here)\b/i.test(message);
  const declinesSharedRepair =
    /\b(?:not|don't|do not|can't|cannot)\s+(?:want|need|looking for|make|making|seeking)\s+(?:a\s+|another\s+)?(?:shared|couple|joint)\s+(?:strategy|agreement|plan|repair)\b/i.test(
      message,
    ) ||
    /\b(?:not|don't|do not|can't|cannot)\s+(?:ready\s+to\s+)?(?:turn|make)\s+this\s+into\s+(?:a\s+|another\s+)?(?:shared|couple|joint)\s+(?:strategy|agreement|plan|repair)\b/i.test(
      message,
    ) ||
    /\b(?:no|not another)\s+(?:shared|couple|joint)\s+(?:strategy|agreement|plan|repair)\b/i.test(message);
  return explicitStop || declinesSharedRepair ? { readyToClose: true } : undefined;
}

// ============================================================================
// Writes (target tables)
// ============================================================================

/** The client an operation writes through: its own transaction (one operation is all-or-nothing). */
type CaptureDb = Prisma.TransactionClient;

interface CaptureContext {
  sessionId: string;
  /** The actor's participant. */
  actor: Seat;
  /**
   * Drafts whose substance this turn rewrote (description, duration, measure of success or kind): the database sent
   * each back to "needs agreement" (T-proposal-substance-edit, work-k5fk.39).
   */
  substanceEdited: Set<string>;
}

/** The snapshot a revision records: content and the shared need ids, never a private label. */
function proposalSnapshot(proposal: ProposalRow): Record<string, unknown> {
  return {
    description: proposal.description,
    needIds: proposal.needIds,
    unresolvedNeedLabels: proposal.unresolvedNeedLabels,
    duration: proposal.duration,
    measureOfSuccess: proposal.measureOfSuccess,
    kind: proposal.kind,
    status: proposal.status,
    removedAt: proposal.removedAt?.toISOString() ?? null,
    removedByUserId: proposal.removedByUserId,
  };
}

async function writeRevision(
  db: CaptureDb,
  ctx: CaptureContext,
  proposalId: string,
  action: 'CREATED' | 'REVISED' | 'REMOVED',
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  reasonText: (typeof REVISION_REASON)[keyof typeof REVISION_REASON],
): Promise<void> {
  // R47: `reason` is a plaintext marker column filtered by value and stays null; the marker goes into the encrypted
  // `after` envelope (proposal_revision.after, R46). It is fixed text: never the model's or the participant's words.
  await db.proposalRevision.create({
    data: {
      proposalId,
      sessionId: ctx.sessionId,
      actorUserId: ctx.actor.userId,
      action,
      ...(before ? { before: before as object } : {}),
      after: { ...after, reasonText } as object,
      reason: null,
    },
  });
}

/**
 * Link the proposal to the shared needs its labels name. Only resolved need ids are stored (review R1-7): a label
 * the model wrote that names no shared need is dropped, never kept on the row — the model knows the speaker's private
 * labels, and a share would release them unseen. No labels (missing or empty: the model often omits them on a
 * wording-only revise) leaves the links as they are (PARD-2): relinking to nothing would delete every link.
 */
async function linkNeeds(
  db: CaptureDb,
  ctx: CaptureContext,
  proposalId: string,
  labels: string[] | undefined,
): Promise<void> {
  if (!labels?.length) return;
  const { needIds } = await resolveNeedLabels(ctx.sessionId, ctx.actor, labels);
  await setProposalNeeds(db, proposalId, needIds);
}

/**
 * Write to one of the caller's own drafts only while it is still unshared, in the same statement (review R1-3): the
 * rows were read at the start of the turn, and the participant may share a draft (from its card, or another device)
 * while the turn's capture runs. Zero rows means it was shared (or is not theirs) meanwhile: the operation is skipped
 * and nothing else of it is written. The update locks the row for the rest of the operation's transaction, and
 * app.proposal_share locks it too (FOR NO KEY UPDATE), so a share waits for the operation or the operation sees it.
 */
async function updateOwnDraft(
  db: CaptureDb,
  ctx: CaptureContext,
  proposalId: string,
  data: Prisma.ProposalUncheckedUpdateManyInput,
): Promise<boolean> {
  const { count } = await db.proposal.updateMany({
    where: { id: proposalId, createdByUserId: ctx.actor.userId, sharedAt: null },
    data,
  });
  return count === 1;
}

/** A capture write the database's state no longer allows (the draft was shared meanwhile): skip the operation. */
class DraftNoLongerEditable extends Error {
  constructor() {
    super('the draft was shared, or is no longer the caller’s, since the turn read it');
    this.name = 'DraftNoLongerEditable';
  }
}

/**
 * May capture, acting for the caller, write to this proposal: only the caller's own draft that is not shared yet, and
 * never one converted to an agreement (H3, work-3q76). A shared proposal — the caller's or the partner's — changes only
 * through an explicit action the participant takes (the sub-chat, Remove, Restore). The database's own bound is wider
 * (proposal app_update lets either member edit a shared SHARED_PROPOSAL, for the sub-chat; Q2): chat capture and the
 * sub-chat write as the same identity, so this narrower rule is the application's.
 */
function captureMayEdit(ctx: CaptureContext, proposal: ProposalRow): boolean {
  return (
    proposal.status !== Stage4ProposalStatus.CONVERTED_TO_AGREEMENT &&
    proposal.createdByUserId === ctx.actor.userId &&
    proposal.sharedAt === null
  );
}

/** An operation capture refuses: never sent to the database (it would refuse it after the reply streamed). */
function skipRefused(ctx: CaptureContext, operation: Stage4InventoryOperation, why: string): false {
  logger.info('[stage4-capture] Skipped an operation the caller may not apply', {
    sessionId: ctx.sessionId,
    userId: ctx.actor.userId,
    type: operation.type,
    proposalId: 'proposalId' in operation ? operation.proposalId : undefined,
    why,
  });
  return false;
}

/**
 * The kind an edit leaves a proposal with: the operation's, except that an individual commitment stays one (owner
 * decision 2026-11-25, work-k5fk.37; the database refuses the move, t_proposal_app_moves).
 */
function keptKind(current: Stage4ProposalKind, requested?: Stage4ProposalKind): Stage4ProposalKind {
  return current === Stage4ProposalKind.INDIVIDUAL_COMMITMENT ? current : (requested ?? current);
}

/**
 * Apply one operation, or skip it. The refusals are checked first on the rows the turn read (captureMayEdit; a row is
 * created only for the caller), and each applied operation is its own transaction. Those rows may be stale: every
 * write to an existing draft is conditional on its still being the caller's and unshared (updateOwnDraft, review
 * R1-3) — the database would not refuse it, since the creator may update their own shared proposal. A draft shared
 * meanwhile, or any write the database refuses, rolls the operation back and is skipped with a log, never thrown into
 * the streamed turn (review services#3, work-k5fk.34).
 */
async function applyOperation(
  ctx: CaptureContext,
  operation: Stage4InventoryOperation,
  proposals: ProposalRow[],
): Promise<boolean> {
  if (operation.type === 'ADD_PROPOSAL') {
    if (
      operation.kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT &&
      operation.ownerUserId &&
      operation.ownerUserId !== ctx.actor.userId
    ) {
      // Someone else's commitment: only they make it (the database refuses a row created for anyone but the caller).
      return skipRefused(ctx, operation, 'a commitment owned by another participant');
    }
  } else {
    const target = proposals.find(p => p.id === operation.proposalId);
    if (!target) return skipRefused(ctx, operation, 'target not visible to the caller');
    if (!captureMayEdit(ctx, target)) return skipRefused(ctx, operation, 'target is not the caller’s unshared draft');
  }
  const snapshot = proposals.map(p => ({ ...p }));
  const edited = new Set(ctx.substanceEdited);
  try {
    return await prisma.$transaction(tx => applyOperationTx(tx, ctx, operation, proposals));
  } catch (error) {
    // The in-memory rows were updated as the operation went; put them back with the rollback.
    proposals.splice(0, proposals.length, ...snapshot);
    ctx.substanceEdited.clear();
    for (const id of edited) ctx.substanceEdited.add(id);
    if (error instanceof DraftNoLongerEditable)
      return skipRefused(ctx, operation, 'target was shared since the turn read it');
    logger.warn('[stage4-capture] Operation refused by the database; skipped', {
      sessionId: ctx.sessionId,
      userId: ctx.actor.userId,
      type: operation.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function addOrRefine(
  db: CaptureDb,
  ctx: CaptureContext,
  operation: Extract<Stage4InventoryOperation, { type: 'ADD_PROPOSAL' }>,
  proposals: ProposalRow[],
): Promise<boolean> {
  const live = proposals.filter(p => p.status !== Stage4ProposalStatus.REMOVED);
  if (live.some(p => normalizeText(p.description) === normalizeText(operation.description))) return false;
  // A refinement of one of the caller's own drafts revises it; a near-copy of anything else (a shared proposal, the
  // partner's) is a new draft beside it, never a rewrite of it.
  const superseded = live.find(
    p => captureMayEdit(ctx, p) && isSupersededStrategy(p.description, operation.description),
  );
  if (superseded) {
    const before = proposalSnapshot(superseded);
    const kind = keptKind(superseded.kind, operation.kind);
    const substance = substanceEdit(superseded, {
      description: operation.description,
      duration: operation.duration,
      measureOfSuccess: operation.measureOfSuccess,
    });
    if (!(await updateOwnDraft(db, ctx, superseded.id, { ...substance, kind, status: Stage4ProposalStatus.ACTIVE }))) {
      throw new DraftNoLongerEditable();
    }
    if (Object.keys(substance).length > 0 || kind !== superseded.kind) ctx.substanceEdited.add(superseded.id);
    await linkNeeds(db, ctx, superseded.id, operation.needsAddressed);
    Object.assign(superseded, {
      description: operation.description,
      duration: operation.duration ?? null,
      measureOfSuccess: operation.measureOfSuccess ?? null,
      kind,
      status: Stage4ProposalStatus.ACTIVE,
    });
    await writeRevision(
      db,
      ctx,
      superseded.id,
      'REVISED',
      before,
      proposalSnapshot(superseded),
      REVISION_REASON.REFINED,
    );
    return true;
  }

  const created = await db.proposal.create({
    data: {
      sessionId: ctx.sessionId,
      // The caller's: the database creates a proposal for its caller only (proposal app_insert).
      createdByUserId: ctx.actor.userId,
      description: operation.description,
      duration: operation.duration,
      measureOfSuccess: operation.measureOfSuccess,
      // Written by the model's tool call during the participant's chat: a private draft until they share it.
      source: 'AI_CAPTURED',
      kind: operation.kind,
      status: Stage4ProposalStatus.ACTIVE,
    },
    select: { id: true, createdAt: true, updatedAt: true, createdByUserId: true },
  });
  await linkNeeds(db, ctx, created.id, operation.needsAddressed);
  proposals.push({
    id: created.id,
    sessionId: ctx.sessionId,
    createdByUserId: created.createdByUserId,
    source: 'AI_CAPTURED',
    kind: operation.kind,
    status: Stage4ProposalStatus.ACTIVE,
    description: operation.description,
    duration: operation.duration ?? null,
    measureOfSuccess: operation.measureOfSuccess ?? null,
    unresolvedNeedLabels: [],
    removedAt: null,
    removedByUserId: null,
    sharedAt: null,
    substanceVersion: 1,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
    needIds: [],
  });
  await writeRevision(
    db,
    ctx,
    created.id,
    'CREATED',
    null,
    {
      description: operation.description,
      needsAddressed: operation.needsAddressed,
      duration: operation.duration ?? null,
      measureOfSuccess: operation.measureOfSuccess ?? null,
      kind: operation.kind,
      status: Stage4ProposalStatus.ACTIVE,
      // The typed block's own wording, for either kind: a revision made before the share is the creator's alone
      // (proposal_revision app_select), so the partner never reads it (H3; was commitments only, work-k5fk.37).
      capturedQuote: operation.capturedQuote ?? null,
    },
    REVISION_REASON.CREATED,
  );
  return true;
}

async function applyOperationTx(
  db: CaptureDb,
  ctx: CaptureContext,
  operation: Stage4InventoryOperation,
  proposals: ProposalRow[],
): Promise<boolean> {
  if (operation.type === 'ADD_PROPOSAL') return addOrRefine(db, ctx, operation, proposals);

  const proposal = proposals.find(p => p.id === operation.proposalId);
  if (!proposal) return false;

  if (operation.type === 'REMOVE_PROPOSAL') {
    const removed = await updateOwnDraft(db, ctx, operation.proposalId, {
      status: Stage4ProposalStatus.REMOVED,
      removedAt: new Date(),
      removedByUserId: ctx.actor.userId,
    });
    if (!removed) throw new DraftNoLongerEditable();
    await writeRevision(
      db,
      ctx,
      operation.proposalId,
      'REMOVED',
      proposalSnapshot(proposal),
      { ...proposalSnapshot(proposal), status: Stage4ProposalStatus.REMOVED, removedByUserId: ctx.actor.userId },
      REVISION_REASON.REMOVED,
    );
    proposal.status = Stage4ProposalStatus.REMOVED;
    return true;
  }

  const kind = keptKind(proposal.kind, operation.kind);
  // Only the text that changes (work-k5fk.39); a field the operation leaves out is kept.
  const substance = substanceEdit(proposal, {
    description: operation.description ?? undefined,
    duration: operation.duration ?? undefined,
    measureOfSuccess: operation.measureOfSuccess ?? undefined,
  });
  // The creator never changes (t_proposal_app_moves): a kind change on the caller's own unshared draft keeps it theirs.
  if (
    !(await updateOwnDraft(db, ctx, operation.proposalId, { ...substance, kind, status: Stage4ProposalStatus.ACTIVE }))
  ) {
    throw new DraftNoLongerEditable();
  }
  if (Object.keys(substance).length > 0 || kind !== proposal.kind) ctx.substanceEdited.add(operation.proposalId);
  await linkNeeds(db, ctx, operation.proposalId, operation.needsAddressed);
  await writeRevision(
    db,
    ctx,
    operation.proposalId,
    'REVISED',
    proposalSnapshot(proposal),
    {
      ...proposalSnapshot(proposal),
      description: operation.description ?? proposal.description,
      needsAddressed: operation.needsAddressed ?? null,
      duration: operation.duration ?? proposal.duration,
      measureOfSuccess: operation.measureOfSuccess ?? proposal.measureOfSuccess,
      kind,
      status: Stage4ProposalStatus.ACTIVE,
    },
    REVISION_REASON.REVISED,
  );
  Object.assign(proposal, {
    description: operation.description ?? proposal.description,
    kind,
    status: Stage4ProposalStatus.ACTIVE,
  });
  return true;
}

export async function captureStage4Turn(input: Stage4CaptureInput): Promise<Stage4CaptureResult> {
  const closureSignal = inferClosureSuggestion(input.userMessage);
  const actor = await resolveParticipant(input.sessionId, input.userId);
  if (!actor) {
    return {
      operations: [],
      confidence: 0,
      rationale: 'No participant for this user in the session.',
      appliedOperationCount: 0,
      skippedOperationCount: 0,
    };
  }
  const ctx: CaptureContext = {
    sessionId: input.sessionId,
    actor: { sessionId: actor.sessionId, userId: actor.userId },
    substanceEdited: new Set(),
  };
  const proposals = (await loadProposals(input.sessionId, actor)) as ProposalRow[];
  const operations = extractOperations(input);

  let appliedOperationCount = 0;
  let skippedOperationCount = 0;
  for (const operation of operations) {
    if (await applyOperation(ctx, operation, proposals)) appliedOperationCount += 1;
    else skippedOperationCount += 1;
  }

  return {
    operations,
    closureSignal,
    confidence: operations.length > 0 ? TYPED_BLOCK_CONFIDENCE : 0,
    rationale:
      operations.length > 0
        ? 'Applied the typed Stage 4 block to the speaker’s own drafts.'
        : 'No typed Stage 4 operation in this turn.',
    appliedOperationCount,
    skippedOperationCount,
    substanceEditedProposalIds: [...ctx.substanceEdited],
  };
}
