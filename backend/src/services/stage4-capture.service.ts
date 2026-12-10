/**
 * Stage 4 capture (TS-11): proposals captured from the conversation, on the
 * target tables. The extraction (typed `<stage4_proposals>` blocks, the
 * compatibility heuristics, the destructive-intent and selection detectors)
 * is unchanged; what it writes moved:
 *
 *   StrategyProposal            → proposal (created_by_user_id; AI-sourced)
 *   needsAddressed[] labels     → proposal_need over need_share ids (matched against the
 *                                 session's shared needs as the actor names them);
 *                                 unmatched labels → unresolved_need_labels
 *   Stage4ProposalRevision      → proposal_revision (no message id: the triggering text
 *                                 is in before/after, spec §1.4)
 *   Stage4ProposalSelection     → proposal_choice
 *   refreshStage4NeedCoverage   → nothing: coverage is v_need_coverage
 */

import {
  ProposalInventoryDTO,
  Stage4CoverageAuditDTO,
  Stage4ClosureKind,
  Stage4ClosureReason,
  Stage4ProposalKind,
  Stage4ProposalStatus,
  Stage4SelectionDecision,
} from '@meet-without-fear/shared';
import type { Prisma } from '../generated/prisma/client';
import { prisma } from '../lib/prisma';
import { logger } from '../lib/logger';
import { getPgSqlState } from '../middleware/errors';
import { isSupersededStrategy } from '../utils/strategy-dedupe';
import { resolveParticipant, type Seat } from './participant-resolver';
import {
  loadProposals,
  proposalEditableBy,
  resolveNeedLabels,
  CHOICE_STALE_SQLSTATE,
  ChoiceStaleError,
  recordChoice,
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
  currentInventory?: ProposalInventoryDTO;
  confirmedNeeds?: Stage4NeedDTO[];
  recentStage4Messages?: Array<{ role: 'USER' | 'AI'; userId?: string; content: string; timestamp: string }>;
  structuredProposals?: Stage4StructuredProposalInput[];
  compatibilityProposedStrategies?: string[];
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

export type Stage4NeedDTO = {
  id?: string;
  label: string;
  sourceUserId?: string;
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
      ownerUserId?: string;
      reason?: string;
    }
  | {
      type: 'REMOVE_PROPOSAL';
      proposalId: string;
      reason?: string;
    }
  | {
      type: 'RESTORE_PROPOSAL';
      proposalId: string;
      reason?: string;
    };

export type Stage4SelectionCaptureDTO = {
  userId: string;
  decisions: Array<{
    proposalId: string;
    decision: Stage4SelectionDecision;
    note?: string;
  }>;
};

export type Stage4ClosureSignalDTO = {
  readyToClose: boolean;
  kind?: Stage4ClosureKind;
  reason?: Stage4ClosureReason;
  summary?: string;
};

export type Stage4TendingTimingDTO = {
  proposalId?: string;
  agreementId?: string;
  suggestedFollowUpDate?: string;
  sourceText?: string;
};

export type Stage4CaptureResult = {
  operations: Stage4InventoryOperation[];
  coverageAudit?: Stage4CoverageAuditDTO;
  selection?: Stage4SelectionCaptureDTO;
  closureSignal?: Stage4ClosureSignalDTO;
  tendingTiming?: Stage4TendingTimingDTO;
  confidence: number;
  rationale: string;
  appliedOperationCount: number;
  skippedOperationCount: number;
  /** Proposals this turn sent back to "needs agreement" by rewriting their substance (work-k5fk.39). */
  substanceEditedProposalIds?: string[];
  /** A captured choice replaced one the participant had shared: the partner sees them revising. */
  selectionRevisedShared?: boolean;
  /**
   * Something the partner can see changed (F10): a proposal both see added, edited, removed or restored, or a shared
   * stance revised. Only then does the turn publish on the session channel.
   */
  partnerVisibleChange?: boolean;
};

/** A proposal as the extraction reads it (the DTO enums for status and kind). */
type ProposalRow = Omit<StoreProposalRow, 'status' | 'kind'> & {
  status: Stage4ProposalStatus;
  kind: Stage4ProposalKind;
};

const CAPTURE_CONFIDENCE_THRESHOLD = 0.7;
const DESTRUCTIVE_CONFIDENCE_THRESHOLD = 0.85;

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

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

function hasEnoughSpecificity(description: string): boolean {
  const normalized = normalizeText(description);
  if (normalized.length < 12) return false;
  return !['communicate better', 'be nicer', 'try harder', 'do better'].includes(normalized);
}

function getOverlapScore(haystack: string, needle: string): number {
  const haystackWords = new Set(normalizeText(haystack).split(' ').filter(Boolean));
  const needleWords = normalizeText(needle)
    .split(' ')
    .filter(word => word.length > 2);
  if (needleWords.length === 0) return 0;
  const overlap = needleWords.filter(word => haystackWords.has(word)).length;
  return overlap / needleWords.length;
}

function findReferencedProposal(
  text: string,
  proposals: ProposalRow[],
  allowedStatus: Stage4ProposalStatus[],
): { proposal: ProposalRow | null; confidence: number } {
  const candidates = proposals.filter(proposal => allowedStatus.includes(proposal.status));
  if (candidates.length === 0) return { proposal: null, confidence: 0 };

  const quoted = text.match(/["'“”](.+?)["'“”]/)?.[1];
  const referenceText = quoted ?? text;
  const direct = candidates.find(proposal =>
    normalizeText(referenceText).includes(normalizeText(proposal.description)),
  );
  if (direct) return { proposal: direct, confidence: quoted ? 0.95 : 0.9 };

  const scored = candidates
    .map(proposal => ({ proposal, score: getOverlapScore(referenceText, proposal.description) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score >= 0.6) return { proposal: scored[0].proposal, confidence: 0.82 };

  if (candidates.length === 1 && /\b(that|it|this|the proposal|the idea)\b/i.test(text)) {
    return { proposal: candidates[0], confidence: 0.88 };
  }

  return { proposal: null, confidence: 0 };
}

function findLooseRevisionProposal(
  text: string,
  proposals: ProposalRow[],
): { proposal: ProposalRow | null; confidence: number } {
  const candidates = proposals.filter(proposal =>
    [Stage4ProposalStatus.ACTIVE, Stage4ProposalStatus.REVISED].includes(proposal.status),
  );
  const scored = candidates
    .map(proposal => ({ proposal, score: getOverlapScore(text, proposal.description) }))
    .sort((a, b) => b.score - a.score);
  if (scored[0] && scored[0].score >= 0.35 && (!scored[1] || scored[0].score - scored[1].score >= 0.15)) {
    return { proposal: scored[0].proposal, confidence: 0.86 };
  }
  return { proposal: null, confidence: 0 };
}

/**
 * Compatibility fallback for the legacy free-text `ProposedStrategy` capture
 * path. The authoritative source for proposal kind is the `kind` field on the
 * typed `<stage4_proposals>` block; this function is only reached when no typed
 * block was emitted.
 *
 * Uses only generic, scenario-agnostic signals (pronouns and common commitment
 * verbs). Scenario-specific regexes are explicitly avoided per the gold-loop
 * Stage 4 supplement. When uncertain, defaults to INDIVIDUAL_COMMITMENT — the
 * safer default, since auto-promoting an ambiguous fragment to a SHARED proposal
 * pulls the partner into a commitment they did not author.
 */
function inferProposalKind(text: string): Stage4ProposalKind {
  // Explicit individual-commitment self-references.
  if (/\b(?:mine alone|just for me|my commitment|individual commitment|my own)\b/i.test(text)) {
    return Stage4ProposalKind.INDIVIDUAL_COMMITMENT;
  }
  // Generic shared/joint phrasing.
  if (/\b(?:we|both of us|together|each of us|we each|one thing each)\b/i.test(text) || /\blet's\b/i.test(text)) {
    return Stage4ProposalKind.SHARED_PROPOSAL;
  }
  // First-person commitment phrasing.
  if (/\b(?:i can|i could|i will|i'll|i would|i want to|i am going to|i'm going to)\b/i.test(text)) {
    return Stage4ProposalKind.INDIVIDUAL_COMMITMENT;
  }
  // Uncertain — never auto-promote a fragment to SHARED.
  return Stage4ProposalKind.INDIVIDUAL_COMMITMENT;
}

function isNonCommitmentFirstPerson(raw: string): boolean {
  return [
    /\bi\s+can\s+(?:see|understand|recognize|hear|imagine|tell|appreciate)\b/i,
    /\bi\s+could\s+(?:see|understand|recognize|hear|imagine|tell|appreciate)\b/i,
    /\bi\s+would\s+(?:worry|be worried|be concerned|feel|think)\b/i,
    /\bi\s+(?:think|feel|worry|wonder|guess)\b/i,
  ].some(pattern => pattern.test(raw));
}

function isConcreteProposal(description: string): boolean {
  return hasEnoughSpecificity(description);
}

const TOPIC_OVERLAP_THRESHOLD = 0.6;
const MIN_STEM_LENGTH = 4;

function normalizeWord(word: string): string {
  return word.replace(/[''\u2019]s$/i, '').replace(/(?:ing|tion|ment|ness|ates|ated|ting|ted|ies|es|ed|ly|s)$/i, '');
}

function fuzzyWordMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const stemA = normalizeWord(a);
  const stemB = normalizeWord(b);
  if (stemA.length >= MIN_STEM_LENGTH && stemB.length >= MIN_STEM_LENGTH && stemA === stemB) return true;
  return false;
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

function isTopicRestatement(description: string, topicFrame: string | undefined): boolean {
  if (!topicFrame) return false;
  return getTopicOverlapScore(description, topicFrame) >= TOPIC_OVERLAP_THRESHOLD;
}

function hasRemoveIntent(text: string): boolean {
  return [
    /\b(?:remove|delete)\b.*\b(?:proposal|idea|strategy|that|this|it|one)\b/i,
    /\b(?:drop|scratch)\s+(?:that|this|it|one|that one|this one)\b/i,
    /\b(?:take|taking)\s+(?:that|this|it|one|that one|this one|proposal|idea|strategy|that proposal|this proposal|that idea|this idea)\s+(?:off|back)\b/i,
    /\b(?:that|this|it|one|that one|this one)\s+comes\s+off(?:\s+the\s+list)?\b/i,
    /\bi'?m\s+taking\s+(?:that|this|it|one|that one|this one)\s+back\b/i,
  ].some(pattern => pattern.test(text));
}

function extractAddOperations(input: Stage4CaptureInput): Stage4InventoryOperation[] {
  const operations: Stage4InventoryOperation[] = [];
  for (const proposal of input.structuredProposals ?? []) {
    const action = proposal.action ?? 'ADD';
    if (action === 'IGNORE') continue;
    if (action === 'REMOVE' && proposal.targetProposalId) {
      operations.push({
        type: 'REMOVE_PROPOSAL',
        proposalId: proposal.targetProposalId,
        reason: proposal.description,
      });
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
        ownerUserId:
          proposal.kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT
            ? (proposal.ownerUserId ?? input.userId)
            : proposal.ownerUserId,
        needsAddressed: proposal.needsAddressed ?? [],
        duration: proposal.duration,
        measureOfSuccess: proposal.measureOfSuccess,
        reason: proposal.description,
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
  if (input.structuredProposals !== undefined) {
    return operations;
  }

  const compatibility = input.compatibilityProposedStrategies ?? [];

  compatibility.forEach((description, index) => {
    const cleaned = cleanProposalDescription(description);
    if (!isConcreteProposal(cleaned)) return;
    if (isTopicRestatement(cleaned, input.topicFrame)) return;
    const kind = inferProposalKind(description);
    operations.push({
      type: 'ADD_PROPOSAL',
      tempKey: `compat-${index}`,
      kind,
      ownerUserId: kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT ? input.userId : undefined,
      description: cleaned,
      needsAddressed: [],
      capturedQuote: description,
    });
  });

  const addPatterns = [
    /\b(?:what if we|we could|we can|we should|we might|let's|let us)\s+(.+?)(?:$|[.!?]\s)/gi,
    /\b(?:i can|i could|i will|i'll|i would|i want to|i am going to|i'm going to)\s+(.+?)(?:$|[.!?]\s)/gi,
  ];

  addPatterns.forEach(pattern => {
    for (const match of input.userMessage.matchAll(pattern)) {
      const raw = match[0];
      if (/\b(?:not willing|willing|remove|delete|take .* off|drop that|change|revise|update)\b/i.test(raw)) {
        continue;
      }
      if (isNonCommitmentFirstPerson(raw)) continue;
      const description = cleanProposalDescription(match[1] ?? '');
      if (!isConcreteProposal(description)) continue;
      if (isTopicRestatement(description, input.topicFrame)) continue;
      const kind = inferProposalKind(raw);
      operations.push({
        type: 'ADD_PROPOSAL',
        tempKey: `heuristic-${operations.length}`,
        kind,
        ownerUserId: kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT ? input.userId : undefined,
        description,
        needsAddressed: [],
        capturedQuote: raw.trim(),
      });
    }
  });

  return operations;
}

// Private until shared (work-k5fk.32 S1 sweep): an operation read from the participant's own chat turn carries no
// `reason` — the turn is a line of their private conversation, and the reason lands in proposal.removal_reason and
// the revision's envelope, which every member who sees the proposal reads (was `reason: text`).
function extractDestructiveOrRevisionOperation(
  text: string,
  proposals: ProposalRow[],
): { operation: Stage4InventoryOperation | null; confidence: number; lowConfidenceAction?: string } {
  if (hasRemoveIntent(text)) {
    const match = findReferencedProposal(text, proposals, [Stage4ProposalStatus.ACTIVE, Stage4ProposalStatus.REVISED]);
    if (match.proposal) {
      return {
        operation: {
          type: 'REMOVE_PROPOSAL',
          proposalId: match.proposal.id,
        },
        confidence: match.confidence,
      };
    }
    return { operation: null, confidence: 0.4, lowConfidenceAction: 'REMOVE_PROPOSAL' };
  }

  if (/\b(?:restore|bring back|put back)\b/i.test(text)) {
    const match = findReferencedProposal(text, proposals, [Stage4ProposalStatus.REMOVED]);
    if (match.proposal) {
      return {
        operation: {
          type: 'RESTORE_PROPOSAL',
          proposalId: match.proposal.id,
        },
        confidence: match.confidence,
      };
    }
    return { operation: null, confidence: 0.4, lowConfidenceAction: 'RESTORE_PROPOSAL' };
  }

  const reviseMatch = text.match(/\b(?:change|revise|update)\b.+?\bto\b\s+(.+?)(?:$|[.!?]\s)/i);
  if (reviseMatch) {
    const match = findReferencedProposal(text, proposals, [Stage4ProposalStatus.ACTIVE, Stage4ProposalStatus.REVISED]);
    const description = cleanProposalDescription(reviseMatch[1] ?? '');
    if (match.proposal && hasEnoughSpecificity(description)) {
      return {
        operation: {
          type: 'REVISE_PROPOSAL',
          proposalId: match.proposal.id,
          description,
        },
        confidence: match.confidence,
      };
    }
    return { operation: null, confidence: 0.45, lowConfidenceAction: 'REVISE_PROPOSAL' };
  }

  if (
    /\b(?:should be|is|make it|mark it|keep it)\s+(?:an?\s+)?individual\b/i.test(text) ||
    /\bnot shared\b/i.test(text)
  ) {
    const directMatch = findReferencedProposal(text, proposals, [
      Stage4ProposalStatus.ACTIVE,
      Stage4ProposalStatus.REVISED,
    ]);
    const match = directMatch.proposal ? directMatch : findLooseRevisionProposal(text, proposals);
    if (match.proposal) {
      return {
        operation: {
          type: 'REVISE_PROPOSAL',
          proposalId: match.proposal.id,
          kind: Stage4ProposalKind.INDIVIDUAL_COMMITMENT,
        },
        confidence: match.confidence,
      };
    }
    return { operation: null, confidence: 0.45, lowConfidenceAction: 'REVISE_PROPOSAL' };
  }

  return { operation: null, confidence: 0 };
}

function extractSelection(
  text: string,
  userId: string,
  proposals: ProposalRow[],
): Stage4SelectionCaptureDTO | undefined {
  let decision: Stage4SelectionDecision | null = null;
  if (/\b(?:not willing|won't|do not want|don't want|no to)\b/i.test(text)) {
    decision = Stage4SelectionDecision.NOT_WILLING;
  } else if (/\b(?:willing|yes to|i can try|i'd try|i would try|works for me)\b/i.test(text)) {
    decision = Stage4SelectionDecision.WILLING;
  }
  if (!decision) return undefined;

  const match = findReferencedProposal(text, proposals, [Stage4ProposalStatus.ACTIVE, Stage4ProposalStatus.REVISED]);
  if (!match.proposal || match.confidence < CAPTURE_CONFIDENCE_THRESHOLD) return undefined;

  return {
    userId,
    decisions: [
      {
        proposalId: match.proposal.id,
        decision,
        // No note (work-k5fk.39 F2): a shared choice's note reaches the partner, and the participant's chat message
        // is theirs alone — sharing a stance never shares the chat it came from.
      },
    ],
  };
}

function inferClosureSignalFromUserMessage(message: string): Stage4ClosureSignalDTO | undefined {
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

  if (!explicitStop && !declinesSharedRepair) return undefined;

  const boundaryLanguage = /\b(?:boundary|safety|safe|space|separat|ending|end this|protect)\b/i.test(message);

  return {
    readyToClose: true,
    kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
    reason: boundaryLanguage ? Stage4ClosureReason.BOUNDARY_HONORED : Stage4ClosureReason.USER_STOPPED,
    summary: message,
  };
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
  /** The present participants' user ids (the AI names owners by user id). */
  members: Set<string>;
  /** The user's own text: the capture lineage recorded in a revision (no message id). */
  userMessage: string;
  /**
   * Proposals whose substance this turn rewrote (description, duration, measure of success or kind): the database
   * sent each back to "needs agreement" (T-proposal-substance-edit, work-k5fk.39).
   */
  substanceEdited: Set<string>;
  /**
   * Whether this turn changed something the partner can see (F10): a proposal both see was added, edited, removed or
   * restored — a SHARED_PROPOSAL, or a commitment its creator shared. Choices it records are unshared.
   */
  partnerVisible: boolean;
}

/** May the co-participants see the proposal (proposal app_select's arm for a member who is not its creator)? */
const seenByPartner = (p: Pick<ProposalRow, 'kind' | 'sharedAt'>): boolean =>
  p.kind === Stage4ProposalKind.SHARED_PROPOSAL || p.sharedAt !== null;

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
    removalReason: proposal.removalReason,
  };
}

async function writeRevision(
  db: CaptureDb | typeof prisma,
  ctx: CaptureContext,
  proposalId: string,
  action: 'CREATED' | 'REVISED' | 'REMOVED' | 'RESTORED' | 'CAPTURE_SKIPPED',
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  /** The text that explains the revision (a chat turn, the coach's proposal text): user/model-derived. */
  reasonText?: string | null,
): Promise<void> {
  // R47: `reason` is a plaintext marker column filtered by value; the explaining
  // text is user/model-derived, so it goes into the encrypted `after` envelope
  // (proposal_revision.after, R46) and `reason` stays null.
  // Private until shared (work-k5fk.32 S1 sweep): the participant's chat turn itself is NOT copied in. A revision
  // is read by every member who may see the proposal (proposal_revision app_select), and the turn is a line of the
  // participant's private conversation — was `capturedFromUserMessage`.
  await db.proposalRevision.create({
    data: {
      proposalId,
      sessionId: ctx.sessionId,
      actorUserId: ctx.actor.userId,
      action,
      ...(before ? { before: before as object } : {}),
      after: { ...after, reasonText: reasonText ?? null } as object,
      reason: null,
    },
  });
}

/**
 * Link the proposal to the shared needs its labels name (unmatched labels kept as text). No labels (missing or
 * empty: the model often omits them on a wording-only revise) leaves the links as they are (PARD-2): relinking to
 * nothing would delete every link.
 */
async function linkNeeds(
  db: CaptureDb,
  ctx: CaptureContext,
  proposalId: string,
  labels: string[] | undefined,
): Promise<void> {
  if (!labels?.length) return;
  const { needIds, unresolved } = await resolveNeedLabels(ctx.sessionId, ctx.actor, labels);
  await setProposalNeeds(db, proposalId, needIds, unresolved);
}

/** A present participant of the session (by user id), as the proposal's creator column. */
function creatorColumns(ctx: CaptureContext, userId: string): { createdByUserId: string } {
  if (userId !== ctx.actor.userId && !ctx.members.has(userId)) {
    throw new Error(`user ${userId} is not a present participant of the session`);
  }
  return { createdByUserId: userId };
}

/**
 * May capture, acting for the caller, write to this proposal: the sub-chat's rule (stage4-subchat.service.ts
 * resolve) and the database's (proposal app_update, proposal_revision app_insert) — the caller's own, or a
 * SHARED_PROPOSAL, never the partner's commitment (shared or not), and never one converted to an agreement
 * (the worker's; work-k5fk.10.9). Review services#3 (work-k5fk.34).
 */
function captureMayEdit(ctx: CaptureContext, proposal: ProposalRow): boolean {
  return proposal.status !== Stage4ProposalStatus.CONVERTED_TO_AGREEMENT && proposalEditableBy(proposal, ctx.actor);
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

async function auditSkippedDestructiveCapture(
  ctx: CaptureContext,
  proposals: ProposalRow[],
  input: Stage4CaptureInput,
  action: string,
  confidence: number,
): Promise<void> {
  const match = findReferencedProposal(input.userMessage, proposals, [
    Stage4ProposalStatus.ACTIVE,
    Stage4ProposalStatus.REVISED,
    Stage4ProposalStatus.REMOVED,
  ]);
  if (!match.proposal || !proposalEditableBy(match.proposal, ctx.actor)) {
    logger.info('[stage4-capture] Skipped low-confidence destructive capture without an editable proposal match', {
      sessionId: input.sessionId,
      userId: input.userId,
      action,
      confidence,
    });
    return;
  }
  await writeRevision(
    prisma,
    ctx,
    match.proposal.id,
    'CAPTURE_SKIPPED',
    proposalSnapshot(match.proposal),
    { requestedAction: action, confidence },
    'Low-confidence destructive Stage 4 capture was not applied.',
  );
}

/**
 * The kind an edit leaves a proposal with: the operation's, except that an individual commitment stays one (owner
 * decision 2026-11-25, work-k5fk.37). Its revision history is its creator's alone and a shared proposal's is every
 * member's, so reclassifying it would release its earlier wordings; the database refuses the move
 * (t_proposal_app_moves). Its creator shares it with POST /stage4/commitments/:proposalId/share instead.
 */
function keptKind(current: Stage4ProposalKind, requested?: Stage4ProposalKind): Stage4ProposalKind {
  return current === Stage4ProposalKind.INDIVIDUAL_COMMITMENT ? current : (requested ?? current);
}

/**
 * Apply one operation, or skip it. The refusals are checked first (captureMayEdit; a row is created only for the
 * caller, as the proposal app_insert policy has it), and each applied operation is its own transaction: a write the
 * database still refuses (a partner converting the proposal meanwhile) rolls the operation back and is skipped with a
 * log, never thrown into the streamed turn (review services#3, work-k5fk.34).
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
    if (!target) return false;
    if (!captureMayEdit(ctx, target)) return skipRefused(ctx, operation, 'target not editable by the caller');
  }
  const snapshot = proposals.map(p => ({ ...p }));
  const edited = new Set(ctx.substanceEdited);
  const partnerVisible = ctx.partnerVisible;
  try {
    return await prisma.$transaction(tx => applyOperationTx(tx, ctx, operation, proposals));
  } catch (error) {
    // The in-memory rows were updated as the operation went; put them back with the rollback.
    proposals.splice(0, proposals.length, ...snapshot);
    ctx.substanceEdited.clear();
    for (const id of edited) ctx.substanceEdited.add(id);
    ctx.partnerVisible = partnerVisible;
    logger.warn('[stage4-capture] Operation refused by the database; skipped', {
      sessionId: ctx.sessionId,
      userId: ctx.actor.userId,
      type: operation.type,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

async function applyOperationTx(
  db: CaptureDb,
  ctx: CaptureContext,
  operation: Stage4InventoryOperation,
  proposals: ProposalRow[],
): Promise<boolean> {
  if (operation.type === 'ADD_PROPOSAL') {
    const live = proposals.filter(p => p.status !== Stage4ProposalStatus.REMOVED);
    if (live.some(p => normalizeText(p.description) === normalizeText(operation.description))) return false;
    const superseded = live.find(p => isSupersededStrategy(p.description, operation.description));
    if (superseded && !captureMayEdit(ctx, superseded)) {
      // A refinement of a converted proposal or of the partner's commitment: neither is the caller's to rewrite,
      // and a near-copy beside it would duplicate it.
      return skipRefused(ctx, operation, 'supersedes a proposal the caller may not edit');
    }
    if (superseded) {
      if (seenByPartner(superseded)) ctx.partnerVisible = true;
      const before = proposalSnapshot(superseded);
      const kind = keptKind(superseded.kind, operation.kind);
      // Only the text that changes (work-k5fk.39: a rewrite of the substance sends it back to "needs agreement").
      const substance = substanceEdit(superseded, {
        description: operation.description,
        duration: operation.duration,
        measureOfSuccess: operation.measureOfSuccess,
      });
      await db.proposal.update({
        where: { id: superseded.id },
        data: {
          ...substance,
          kind,
          status: Stage4ProposalStatus.ACTIVE,
          // Becoming an individual commitment makes it the actor's own (the database refuses one handed to anyone
          // else: t_proposal_app_moves).
          ...(kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT &&
          superseded.kind !== Stage4ProposalKind.INDIVIDUAL_COMMITMENT
            ? creatorColumns(ctx, ctx.actor.userId)
            : {}),
        },
      });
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
        'Captured refined Stage 4 proposal superseding an existing draft.',
      );
      return true;
    }

    if (operation.kind === Stage4ProposalKind.SHARED_PROPOSAL) ctx.partnerVisible = true;
    const created = await db.proposal.create({
      data: {
        sessionId: ctx.sessionId,
        // The caller's: the database creates a proposal for its caller only (proposal app_insert).
        ...creatorColumns(ctx, ctx.actor.userId),
        description: operation.description,
        duration: operation.duration,
        measureOfSuccess: operation.measureOfSuccess,
        // The participant's own idea, said in their chat: theirs ("You suggested"), not an AI suggestion — the
        // source labels a card (stage4-state proposalSourceLabel), and every proposal now has a creator (review
        // services#1; base labelled by a creator-less AI row).
        source: 'USER_SUBMITTED',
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
      source: 'USER_SUBMITTED',
      kind: operation.kind,
      status: Stage4ProposalStatus.ACTIVE,
      description: operation.description,
      duration: operation.duration ?? null,
      measureOfSuccess: operation.measureOfSuccess ?? null,
      unresolvedNeedLabels: [],
      removedAt: null,
      removedByUserId: null,
      removalReason: null,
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
        // The sentence of the participant's own chat it was captured from: kept only on an individual commitment,
        // whose revisions are its creator's alone (proposal_revision app_select) and which never becomes a shared
        // proposal (t_proposal_app_moves). A shared proposal's revisions are every member's, and the line is private
        // until shared (owner decision 2026-11-25, work-k5fk.37).
        capturedQuote:
          operation.kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT ? (operation.capturedQuote ?? null) : null,
      },
      'Captured from Stage 4 conversation.',
    );
    return true;
  }

  const proposal = proposals.find(p => p.id === operation.proposalId);
  if (!proposal) return false;
  // Removing, restoring or revising a proposal the partner sees (its state before the change) is theirs to see.
  if (seenByPartner(proposal)) ctx.partnerVisible = true;

  if (operation.type === 'REMOVE_PROPOSAL') {
    const now = new Date();
    await db.proposal.update({
      where: { id: operation.proposalId },
      data: {
        status: Stage4ProposalStatus.REMOVED,
        removedAt: now,
        removedByUserId: ctx.actor.userId,
        // null, not undefined: a removal read from the chat carries no reason, and leaves no earlier one behind
        removalReason: operation.reason ?? null,
      },
    });
    await writeRevision(
      db,
      ctx,
      operation.proposalId,
      'REMOVED',
      proposalSnapshot(proposal),
      {
        ...proposalSnapshot(proposal),
        status: Stage4ProposalStatus.REMOVED,
        removedByUserId: ctx.actor.userId,
        removalReason: operation.reason ?? null,
      },
      operation.reason,
    );
    return true;
  }

  if (operation.type === 'RESTORE_PROPOSAL') {
    await db.proposal.update({
      where: { id: operation.proposalId },
      data: {
        status: Stage4ProposalStatus.ACTIVE,
        removedAt: null,
        removedByUserId: null,
        removalReason: null,
      },
    });
    await writeRevision(
      db,
      ctx,
      operation.proposalId,
      'RESTORED',
      proposalSnapshot(proposal),
      {
        ...proposalSnapshot(proposal),
        status: Stage4ProposalStatus.ACTIVE,
        removedAt: null,
        removedByUserId: null,
        removalReason: null,
      },
      operation.reason,
    );
    return true;
  }

  const kind = keptKind(proposal.kind, operation.kind);
  // Only the text that changes (work-k5fk.39: a rewrite of the substance sends it back to "needs agreement"); a field
  // the operation leaves out is kept.
  const substance = substanceEdit(proposal, {
    description: operation.description ?? undefined,
    duration: operation.duration ?? undefined,
    measureOfSuccess: operation.measureOfSuccess ?? undefined,
  });
  if (Object.keys(substance).length > 0 || kind !== proposal.kind) ctx.substanceEdited.add(operation.proposalId);
  await db.proposal.update({
    where: { id: operation.proposalId },
    data: {
      ...substance,
      kind,
      // The creator moves only when the edit makes the proposal the actor's own commitment; it is never
      // re-assigned from the model's output (work-k5fk.10.9: the database refuses any other change of
      // created_by_user_id, t_proposal_app_moves).
      ...(kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT &&
      proposal.kind !== Stage4ProposalKind.INDIVIDUAL_COMMITMENT
        ? creatorColumns(ctx, ctx.actor.userId)
        : {}),
      status: Stage4ProposalStatus.ACTIVE,
    },
  });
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
    operation.reason,
  );
  return true;
}

export async function captureStage4Turn(input: Stage4CaptureInput): Promise<Stage4CaptureResult> {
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
  const participants = await prisma.participant.findMany({
    where: { sessionId: input.sessionId, leftAt: null },
    select: { userId: true },
  });
  const ctx: CaptureContext = {
    sessionId: input.sessionId,
    actor: { sessionId: actor.sessionId, userId: actor.userId },
    members: new Set(participants.map(p => p.userId)),
    userMessage: input.userMessage,
    substanceEdited: new Set(),
    partnerVisible: false,
  };
  const proposals = (await loadProposals(input.sessionId, actor)) as ProposalRow[];
  // The text the participant was answering: a choice read from this turn names the version read here (F4), so one on
  // a proposal this same turn edited, or someone edited meanwhile, is refused and skipped.
  const versionAtStart = new Map(proposals.map(p => [p.id, p.substanceVersion]));

  const operations = extractAddOperations(input);
  const destructiveOrRevision = extractDestructiveOrRevisionOperation(input.userMessage, proposals);
  if (destructiveOrRevision.operation) operations.push(destructiveOrRevision.operation);

  const selection = extractSelection(input.userMessage, input.userId, proposals);
  const confidence =
    operations.length > 0 || selection
      ? Math.max(
          input.structuredProposals !== undefined && operations.length > 0 ? 0.92 : 0,
          operations.some(operation => operation.type === 'ADD_PROPOSAL') ? 0.78 : 0,
          destructiveOrRevision.confidence,
          selection ? 0.82 : 0,
        )
      : 0;

  let appliedOperationCount = 0;
  let skippedOperationCount = 0;

  if (
    destructiveOrRevision.lowConfidenceAction &&
    destructiveOrRevision.confidence < DESTRUCTIVE_CONFIDENCE_THRESHOLD
  ) {
    skippedOperationCount += 1;
    await auditSkippedDestructiveCapture(
      ctx,
      proposals,
      input,
      destructiveOrRevision.lowConfidenceAction,
      destructiveOrRevision.confidence,
    );
  }

  for (const operation of operations) {
    const isDestructive = operation.type === 'REMOVE_PROPOSAL' || operation.type === 'RESTORE_PROPOSAL';
    const requiredConfidence = isDestructive ? DESTRUCTIVE_CONFIDENCE_THRESHOLD : CAPTURE_CONFIDENCE_THRESHOLD;
    const operationConfidence = isDestructive ? destructiveOrRevision.confidence : confidence;
    if (operationConfidence < requiredConfidence) {
      skippedOperationCount += 1;
      continue;
    }
    if (await applyOperation(ctx, operation, proposals)) appliedOperationCount += 1;
    else skippedOperationCount += 1;
  }

  // A choice read from the chat is recorded like a typed one (append-only, work-k5fk.39): a revision after sharing
  // replaces the shared stance — which the partner keeps reading, as an earlier stance — with a private one.
  let selectionRevisedShared = false;
  if (selection) {
    for (const decision of selection.decisions) {
      try {
        const r = await recordChoice({
          proposalId: decision.proposalId,
          seat: actor,
          decision: decision.decision as 'WILLING' | 'NOT_WILLING',
          note: decision.note,
          expectedVersion: versionAtStart.get(decision.proposalId) ?? 0,
        });
        selectionRevisedShared ||= r.replacedShared;
      } catch (error) {
        // app.choice_set's known refusals end in a skip, never in the streamed turn (work-k5fk.39 F6): the proposal
        // was removed or converted (this turn's own operation, or a partner meanwhile; check_violation), the caller
        // left (P0002), or its text changed since the turn read it (MWC01).
        const refusal = error instanceof ChoiceStaleError ? CHOICE_STALE_SQLSTATE : getPgSqlState(error);
        if (refusal !== '23514' && refusal !== 'P0002' && refusal !== CHOICE_STALE_SQLSTATE) throw error;
        skippedOperationCount += 1;
        logger.warn('[stage4-capture] Choice refused by the database; skipped', {
          sessionId: ctx.sessionId,
          userId: ctx.actor.userId,
          proposalId: decision.proposalId,
          sqlState: refusal,
        });
      }
    }
  }

  return {
    operations,
    selection,
    closureSignal: inferClosureSignalFromUserMessage(input.userMessage),
    confidence,
    rationale:
      operations.length > 0 || selection
        ? 'Captured deterministic Stage 4 inventory or selection signal from the conversation turn.'
        : 'No high-confidence Stage 4 inventory operation detected.',
    appliedOperationCount,
    skippedOperationCount,
    substanceEditedProposalIds: [...ctx.substanceEdited],
    selectionRevisedShared,
    // A revision of a shared stance is the partner's to see too (they read it replaced).
    partnerVisibleChange: ctx.partnerVisible || selectionRevisedShared,
  };
}
