/**
 * Stream Turn Context
 *
 * Context assembly for a streaming chat turn, extracted (behavior-preserving)
 * from `sendMessageStream`: summary-aware history load, turn counting,
 * partner resolution, context-bundle assembly, Stage 2B (Informed Empathy)
 * routing, Stage 4 prompt contexts, Tending context, stage prompt build, and
 * the final model message array with injected context.
 *
 * Target shape (TS-9): history is the participant's MAIN conversation; the
 * context — including everything shared by the partner — comes from the
 * single entry point `buildContextForParticipant`. The Stage 4 / Tending
 * helpers above the assembly are the repair cluster's (TS-11): they read the
 * participant's own rows and the session's S-class repair rows only (shared
 * proposals, need_share via v_need_shared, coverage) — never a partner's
 * need label, unshared choice or private individual commitment.
 */

import { logger } from '../lib/logger';
import { pendingInviteeNames } from './contacts';
import { prisma } from '../lib/prisma';
import { getSessionSummary } from './conversation-summarizer';
import { buildContextForParticipant, formatContextForPrompt } from './context-assembler';
import type { MemoryIntentResult } from './memory-intent';
import { getPartnerParticipant, resolveParticipant, type ResolvedParticipant } from './participant-resolver';
import { loadProposals, loadStage4Needs, loadVisibleCoverage } from './stage4-store';
import { loadFollowUpsForParticipant } from './tending.service';
import { followUpCheckinPayloadSchema } from '@meet-without-fear/shared';
import { countOwnTurns, legacyRole, listConversationMessages } from './message-store';
import { loadStageStates } from './stage-shim';
import { deriveAwaitingRevision } from './prejoin-edit-opener';
import { buildStagePrompt } from './stage-prompts';
import {
  buildTendingConversationPrompt,
  isExplicitAskForInput,
  type TendingConversationPromptContext,
} from './stage4-prompts';
import { getStage4State as buildStage4State, Stage4StateNotFoundError } from './stage4-state';
import { CONTEXT_WINDOW, trimConversationHistory } from '../utils/token-budget';
import { estimateContextSizes, recordContextSizes } from './llm-telemetry';
import { updateContext } from '../lib/request-context';
import type { RefiningNeedContext } from './stream-turn-actions';
import { toModelTurn, type ModelTurn } from './model-history';
import { promptText } from './input-sanitizer';
import { detectCrisis, withCrisisResources } from './crisis-detector';

// ============================================================================
// Stage 4 / Tending prompt-context helpers
// ============================================================================

/**
 * The Stage 4 inventory for the prompt: the proposals THIS participant may see — their own (drafts marked
 * visibility=draft) and the partner's once shared; never the partner's drafts (H3, work-3q76).
 */
export async function getStage4InventoryPromptContext(
  sessionId: string,
  currentUserId: string,
): Promise<string | null> {
  const me = await resolveParticipant(sessionId, currentUserId);
  if (!me) return null;
  const proposals = (await loadProposals(sessionId, me))
    .sort((a, b) => a.updatedAt.getTime() - b.updatedAt.getTime())
    .slice(0, 12)
    .filter(proposal => proposal.status !== 'REMOVED');
  if (proposals.length === 0) return null;

  return proposals
    .map(proposal => {
      // AI-3: a proposal this participant did not write is the partner's text, quoted.
      const theirs = proposal.createdByUserId !== me.userId;
      const owner =
        proposal.createdByUserId === me.userId
          ? 'current user'
          : proposal.createdByUserId
            ? 'partner'
            : 'shared/no owner';
      const details = [
        `id=${proposal.id}`,
        `kind=${proposal.kind}`,
        `owner=${owner}`,
        // A draft is the current user's alone until they share it (H3): the partner has not seen it.
        `visibility=${proposal.sharedAt !== null ? 'shared' : 'draft'}`,
        `description=${field(proposal.description, theirs, 'proposal')}`,
      ];
      if (proposal.duration) details.push(`duration=${field(proposal.duration, theirs, 'proposal duration')}`);
      if (proposal.measureOfSuccess)
        details.push(`success=${field(proposal.measureOfSuccess, theirs, 'proposal success measure')}`);
      return `- ${details.join(' | ')}`;
    })
    .join('\n');
}

/** One field of a Stage 4 line: the participant's own in quotes, as before; the partner's in a partner block (AI-3). */
function field(text: string, theirs: boolean, kind: Parameters<typeof promptText>[2]): string {
  return theirs ? promptText(text, true, kind, { inline: true }) : `"${text}"`;
}

async function getStage4WalkthroughPromptContext(sessionId: string, currentUserId: string): Promise<string | null> {
  try {
    const state = await buildStage4State(sessionId, currentUserId);
    const walkthrough = state.walkthrough;
    const lines = [
      `phase=${walkthrough.phase}`,
      `currentIndex=${walkthrough.currentIndex + 1}`,
      `totalInPhase=${walkthrough.totalInPhase}`,
    ];

    if (walkthrough.currentNeed) {
      lines.push(
        `currentNeedId=${walkthrough.currentNeed.id}`,
        `currentNeedLabel=${field(walkthrough.currentNeed.label, walkthrough.currentNeed.source !== 'YOU', 'need')}`,
        `currentNeedSource=${walkthrough.currentNeed.source}`,
        `currentNeedStatus=${walkthrough.currentNeed.status}`,
      );
    } else {
      lines.push('currentNeedId=null');
    }

    const formatNeed = (need: (typeof walkthrough.ownNeeds)[number]) =>
      `- id=${need.id} | status=${need.status} | label=${field(need.label, need.source !== 'YOU', 'need')}`;
    if (walkthrough.ownNeeds.length > 0) {
      lines.push('ownNeeds:', ...walkthrough.ownNeeds.map(formatNeed));
    }
    if (walkthrough.partnerNeeds.length > 0) {
      lines.push('partnerNeeds:', ...walkthrough.partnerNeeds.map(formatNeed));
    }

    const currentProposalLines = walkthrough.proposalGroups.flatMap(group =>
      group.proposals.map(proposal => {
        const theirs = proposal.sourceLabel !== 'YOU';
        const details = [
          `- group=${group.key}`,
          `id=${proposal.id}`,
          `kind=${proposal.kind}`,
          `description=${field(proposal.description, theirs, 'proposal')}`,
        ];
        if (proposal.duration) details.push(`duration=${field(proposal.duration, theirs, 'proposal duration')}`);
        if (proposal.measureOfSuccess)
          details.push(`success=${field(proposal.measureOfSuccess, theirs, 'proposal success measure')}`);
        return details.join(' | ');
      }),
    );
    if (currentProposalLines.length > 0) {
      lines.push('currentNeedProposals:', ...currentProposalLines);
    }

    return lines.join('\n');
  } catch (error) {
    if (error instanceof Stage4StateNotFoundError) return null;
    logger.warn('[getStage4WalkthroughPromptContext] failed', { error });
    return null;
  }
}

/**
 * Stage 4 Phase 6 — open needs (no proposal this participant may see covers it — their own drafts count, Q3 — and
 * not declined), so the AI can surface one at a time in main chat. Who is willing is a separate fact (PARD-1): a need
 * with an option nobody has agreed to yet is not open. TS-11: over the shared needs (v_need_shared / v_need_coverage);
 * the participant's own needs by their own label, the partner's by the
 * shared text — never the partner's private label.
 */
export async function getStage4OpenNeedsForPrompt(
  sessionId: string,
  userId: string,
): Promise<Array<{ needLabel: string; fromPartner?: boolean }> | null> {
  try {
    const me = await resolveParticipant(sessionId, userId);
    if (!me) return null;
    const [needs, coverage, declined] = await Promise.all([
      loadStage4Needs(sessionId, me),
      // Visible coverage only: a proposal the partner has not shared covers nothing here.
      loadVisibleCoverage(sessionId, me),
      prisma.needDisposition.findMany({
        where: { sessionId, userId: me.userId, declinedAt: { not: null } },
        select: { needId: true },
      }),
    ]);
    const declinedIds = new Set(declined.map(d => d.needId));
    const byNeed = new Map(coverage.map(c => [c.needId, c]));
    const labels = needs
      .filter(n => !byNeed.get(n.id)?.hasCoveringProposal && !declinedIds.has(n.id))
      // AI-3: the partner's need is their shared text: quoted in the prompt (coverageReviewOpenNeedsClause).
      .map(n => (n.ownerUserId === me.userId ? { needLabel: n.label } : { needLabel: n.label, fromPartner: true }));
    return labels.length > 0 ? labels : null;
  } catch (err) {
    logger.warn('[getStage4OpenNeedsForPrompt] failed', { error: err });
    return null;
  }
}

/**
 * Stage 4 Phase 6 (Surface 6) — listen-first mode. Active when the session is
 * RESOLVED and the user hasn't yet explicitly asked the AI for input since
 * re-entry. Once any user message in history matches the explicit-ask regex,
 * advice mode persists for the rest of the conversation.
 */
async function isStage4ListenFirstMode(
  _sessionId: string,
  _userId: string,
  sessionStatus: string,
  history: Array<{ role: string; content: string }>,
): Promise<boolean> {
  if (sessionStatus !== 'RESOLVED') return false;
  const askedForInput = history.some(m => m.role === 'USER' && isExplicitAskForInput(m.content));
  return !askedForInput;
}

async function getTendingConversationContextForPrompt(
  sessionId: string,
  userId: string,
): Promise<TendingConversationPromptContext | null> {
  try {
    const me = await resolveParticipant(sessionId, userId);
    if (!me) return null;
    // TS-11: follow_up (what the participant may see), the participant's OWN
    // shared needs (their labels), their carried-forward notes, and their own
    // latest check-ins' payloads.
    const [entries, needs, selectedNotes, latestCheckins] = await Promise.all([
      loadFollowUpsForParticipant(sessionId, me).then(rows => rows.slice(0, 8)),
      loadStage4Needs(sessionId, me).then(rows => rows.filter(n => n.ownerUserId === me.userId).slice(0, 8)),
      prisma.followUpNote.findMany({
        where: { sessionId, userId: me.userId, carryForward: true },
        orderBy: [{ createdAt: 'asc' }],
        take: 8,
        select: { id: true, content: true, carriedIntoCheckinId: true },
      }),
      prisma.followUpCheckin.findMany({
        where: { sessionId, userId: me.userId },
        orderBy: [{ submittedAt: 'desc' }],
        take: 3,
        select: { id: true, continueChoice: true, nextAction: true, payload: true },
      }),
    ]);

    if (entries.length === 0 && selectedNotes.length === 0 && latestCheckins.length === 0) {
      return null;
    }
    const agreementIds = entries.map(e => e.agreementId).filter((id): id is string => Boolean(id));
    const agreements = new Map(
      (
        await prisma.agreement.findMany({
          where: { id: { in: agreementIds } },
          select: { id: true, measureOfSuccess: true, proposal: { select: { createdByUserId: true } } },
        })
      ).map(a => [a.id, a] as const),
    );
    // AI-3: whose words an entry carries — an individual commitment's owner, else the agreed proposal's creator.
    // Unknown counts as the partner's: quoted.
    const fromPartner = (entry: (typeof entries)[number]): boolean => {
      if (entry.ownerUserId) return entry.ownerUserId !== me.userId;
      const creator = entry.agreementId ? agreements.get(entry.agreementId)?.proposal.createdByUserId : undefined;
      return creator !== me.userId;
    };

    const latestStructuredOutcomes = latestCheckins
      .flatMap(checkin => {
        const parsed = followUpCheckinPayloadSchema.safeParse(checkin.payload);
        const payload = parsed.success ? parsed.data : null;
        return [
          `Check-in ${checkin.id}: continueChoice=${checkin.continueChoice ?? 'none'} nextAction=${checkin.nextAction ?? 'none'}`,
          ...(payload?.entryOutcomes ?? []).map(
            outcome =>
              `Entry ${outcome.followUpId}: followThrough=${outcome.followThroughStatus}; helpfulness=${outcome.helpfulnessStatus ?? 'none'}; blockers=${outcome.blockerCategories.join(', ') || 'none'}; stillWorthTrying=${outcome.stillWorthTrying ?? 'unknown'}`,
          ),
          ...(payload?.needOutcomes ?? []).map(
            outcome =>
              `Need ${outcome.needLabel}: ${outcome.resolutionStatus}${outcome.nextAction ? `; nextAction=${outcome.nextAction}` : ''}`,
          ),
          ...(payload?.adjustments ?? []).map(
            adjustment =>
              `Adjustment ${adjustment.followUpId}: ${adjustment.revisedCommitmentText ?? 'no text'}${adjustment.revisedCadence ? `; cadence=${adjustment.revisedCadence}` : ''}${adjustment.revisedSuccessCriteria ? `; success=${adjustment.revisedSuccessCriteria}` : ''}`,
          ),
        ];
      })
      .join('\n');

    return {
      entries: entries.map(entry => ({
        id: entry.id,
        summary: entry.summary,
        scope: entry.scope,
        successCriteria: entry.agreementId ? (agreements.get(entry.agreementId)?.measureOfSuccess ?? null) : null,
        fromPartner: fromPartner(entry),
      })),
      needs: needs.map(need => ({ id: need.id, label: need.label })),
      selectedBetweenPeriodNotes: selectedNotes.map(note => ({
        id: note.id,
        content: note.content,
        consentToShareWithPartner: note.carriedIntoCheckinId !== null,
      })),
      latestStructuredOutcomes: latestStructuredOutcomes || null,
    };
  } catch (err) {
    logger.warn('[getTendingConversationContextForPrompt] failed', { sessionId, userId, error: err });
    return null;
  }
}

// ============================================================================
// Turn context assembly
// ============================================================================

export interface StreamTurnContextParams {
  requestId: string;
  sessionId: string;
  user: { id: string; name?: string | null };
  /** The caller's participant (requireSessionAccess → req.participant). */
  participant: ResolvedParticipant;
  session: { status: string; topicFrame: string | null; topicFrameConfirmedAt: Date | null };
  currentStage: number;
  refiningNeedContext: RefiningNeedContext | null;
  /** The text of this turn's user message, for the crisis check (M23). */
  userMessage: string;
}

/** One history row as the prompt layer reads it: the DTO's single role. */
export interface TurnHistoryMessage {
  id: string;
  role: string;
  content: string;
  timestamp: Date;
  /** The row as the model receives it (AI-3: a partner's delivered item is quoted, in the user role). */
  turn: ModelTurn;
}

export interface StreamTurnContext {
  /** Chronological (oldest-first) recent history of the participant's conversation. */
  history: TurnHistoryMessage[];
  userTurnCount: number;
  stageTurnCount: number;
  turnId: string;
  partnerId: string | null;
  partnerName: string | undefined;
  userName: string;
  isInvitationPhase: boolean;
  /** Stage used for prompting/persistence (21 = Stage 2B Informed Empathy). */
  effectiveStage: number;
  prompt: { staticBlock: string; dynamicBlock: string };
  /** Trimmed history with the context bundle injected into the last user message. */
  messagesWithContext: Array<{ role: 'user' | 'assistant'; content: string }>;
  /** The history as model turns (no context injected): what dispatch and the background classifier read. */
  modelHistory: ModelTurn[];
}

export async function assembleStreamTurnContext(params: StreamTurnContextParams): Promise<StreamTurnContext> {
  const { requestId, sessionId, user, participant, session, currentStage, refiningNeedContext, userMessage } = params;
  const conversationId = participant.mainConversationId;
  if (!conversationId)
    throw new Error(`Participant (session ${sessionId}, user ${participant.userId}) has no MAIN conversation`);

  // ===========================================================================
  // Conversation history (summary-aware): the participant's own conversation
  // ===========================================================================
  const existingSummary = await getSessionSummary(sessionId, user.id);
  const summaryBoundary = existingSummary?.summary.newestMessageAt;
  const historyLimit = summaryBoundary ? 30 : 20;

  const historyDesc = await listConversationMessages({
    conversationId,
    limit: historyLimit - 1, // the store reads limit + 1
    order: 'desc',
    newerThan: summaryBoundary,
  });
  const history: TurnHistoryMessage[] = historyDesc
    .slice()
    .reverse()
    .map(m => ({
      id: m.id,
      role: legacyRole(m.role, m.kind),
      content: m.content,
      timestamp: m.createdAt,
      turn: toModelTurn(m, participant.userId),
    }));

  // Count ALL own turns (not just the window), and the turns in the CURRENT
  // stage — stage-specific guards (feel-heard check, early-stage guidance)
  // need stage-scoped counts. The stage's start is the stage shim's.
  const stageStates = await loadStageStates([participant]);
  const stageStart = stageStates.get(participant)?.rows.find(r => r.stage === currentStage)?.startedAt ?? undefined;
  const [userTurnCount, stageTurnCount] = await Promise.all([
    countOwnTurns(conversationId, participant),
    countOwnTurns(conversationId, participant, stageStart),
  ]);
  const turnId = `${sessionId}-${user.id}-${userTurnCount}`;
  updateContext({ turnId, sessionId, userId: user.id, seated: true });

  // Partner (v_co_participant), or the invitee's name before they joined.
  const partner = await getPartnerParticipant(participant);
  const partnerId = partner?.userId ?? null;
  let partnerName: string | undefined;
  if (partner) {
    partnerName = partner.displayName || undefined;
  } else if (session.status === 'CREATED' || session.status === 'INVITED') {
    // The caller's own invitation's name for the partner (work-k5fk.38 H1: the inviter's alone)
    partnerName = (await pendingInviteeNames([sessionId], participant.userId)).get(sessionId) || undefined;
  }

  const userName = user.name || 'there';
  const isInvitationPhase = session.status === 'CREATED';

  // Create intent for context assembly - use 'light' depth to load notable facts
  const streamingIntent: MemoryIntentResult = {
    intent: 'stage_enforcement',
    depth: 'light', // Changed from 'minimal' to ensure notable facts are included
    reason: 'Streaming response',
    threshold: 0.6,
    maxCrossSession: 0,
    allowCrossSession: false,
    surfaceStyle: 'silent',
  };

  // The single entry point: everything the prompt may know beyond this
  // participant's own rows comes from its shared vessel (TS-9).
  const [contextBundle, emotionalIntensity, capturedNeeds] = await Promise.all([
    buildContextForParticipant(participant, { intent: streamingIntent, stage: currentStage }),
    (async () => {
      const latest = await prisma.moodReading.findFirst({
        where: { sessionId, userId: participant.userId },
        orderBy: { recordedAt: 'desc' },
        select: { intensity: true },
      });
      return latest?.intensity ?? 5; // Default if no reading
    })(),
    // Stage 3: the participant's own captured needs, so the AI avoids duplicates
    currentStage === 3
      ? (async () => {
          const needs = await prisma.need.findMany({
            where: { sessionId, userId: participant.userId, deletedAt: null },
            orderBy: { createdAt: 'asc' },
            select: { id: true, label: true, confirmedAt: true },
          });
          return needs.length > 0
            ? needs.map(n => ({ id: n.id, need: n.label, confirmed: n.confirmedAt !== null }))
            : null;
        })()
      : Promise.resolve(null),
  ]);

  // Stage gate: no shared content for Stages 0-1 (witnessing).
  const sharedContentHistory = currentStage >= 2 ? contextBundle.sharedContentHistory : null;
  const milestoneContext = contextBundle.milestoneContext;

  logger.info(
    `[sendMessageStream:${requestId}] Context assembled: notableFacts=${contextBundle.notableFacts?.length ?? 0}, emotionalIntensity=${emotionalIntensity}`,
  );

  // ===========================================================================
  // Stage 2B routing: the participant's own attempt in REFINING → Stage 21
  // (Informed Empathy). Gap context is the reconciler GUIDANCE about their own
  // attempt (abstract hints only; never the subject's raw content), and the
  // context the subject shared comes from the shared vessel — both through
  // buildContextForParticipant. The old direct reads of the reconciler result
  // and of the guesser's shared context are gone (plan §5; P3 §7).
  // ===========================================================================
  let effectiveStage = currentStage;
  let reconcilerGapContext:
    | {
        areaHint: string | null;
        guidanceType: string | null;
        promptSeed: string | null;
        iteration: number;
      }
    | undefined;
  let previousEmpathyContent: string | null = null;
  let stage2BSharedContext: string | null = null;
  let stage2BSharedContextKind: 'shared context' | 'validation feedback' | undefined;
  let isRefiningEmpathy = false;
  let empathyDraftContent: string | null = null;
  let revisingReopenedDraft = false;

  if (currentStage === 2) {
    const refiningAttempt = await prisma.empathyAttempt.findFirst({
      where: { sessionId, authorUserId: participant.userId, status: 'REFINING' },
      orderBy: { submittedAt: 'desc' },
      select: { id: true, content: true },
    });
    const ownDraft = await prisma.draft.findFirst({
      where: { sessionId, userId: participant.userId, kind: 'EMPATHY' },
      orderBy: { updatedAt: 'desc' },
      select: { content: true, reopenedAt: true, aboutUserId: true },
    });

    if (refiningAttempt) {
      effectiveStage = 21; // Stage 2B: Informed Empathy
      previousEmpathyContent = refiningAttempt.content;
      isRefiningEmpathy = true;
      logger.info(`[sendMessageStream:${requestId}] Stage 2B routing: user has REFINING empathy, using stage 21`);

      // The current draft, else the previous attempt as the starting draft.
      empathyDraftContent = ownDraft?.content ?? refiningAttempt.content;

      const guidance = contextBundle.sharedVessel.guidance;
      reconcilerGapContext = guidance.length ? guidance[guidance.length - 1] : undefined;

      const delivered = contextBundle.sharedVessel.sharedContexts.filter(
        c => c.direction === 'partner_to_user' && c.content,
      );
      const lastShare = delivered.length ? delivered[delivered.length - 1] : null;
      stage2BSharedContext = lastShare?.content ?? null;
      stage2BSharedContextKind = stage2BSharedContext ? 'shared context' : undefined;

      // M33 (review 2026-12-10, PARB-1): the partner's "not quite" feedback on THIS round, as main fed it. Only what
      // the partner delivered into this participant's own conversation about the attempt being refined; it
      // supersedes an older shared context, since it is the partner's latest word. Quoted as the partner's text
      // (stage-prompts.ts quotePartnerContent, kind 'validation feedback').
      const feedback = partner
        ? await prisma.message.findFirst({
            where: {
              conversationId,
              kind: 'VALIDATION_FEEDBACK',
              senderUserId: partner.userId,
              sourceAttemptId: refiningAttempt.id,
            },
            orderBy: { seq: 'desc' },
            select: { content: true, createdAt: true },
          })
        : null;
      const shareAt = lastShare ? (lastShare.deliveredAt ?? lastShare.sharedAt) : null;
      if (feedback?.content && (!shareAt || feedback.createdAt >= shareAt)) {
        stage2BSharedContext = feedback.content;
        stage2BSharedContextKind = 'validation feedback';
      }
    } else if (ownDraft) {
      // Regular Stage 2 — the AI can see/edit the current draft
      empathyDraftContent = ownDraft.content;
      // work-9309: reopened by Edit first and not yet re-proposed — the AI
      // helps revise and proposes without the early-stage wait.
      if (partner && ownDraft.aboutUserId === partner.userId) {
        const submitted = await prisma.empathyAttempt.count({
          where: { sessionId, authorUserId: participant.userId, subjectUserId: partner.userId },
        });
        revisingReopenedDraft = deriveAwaitingRevision({
          reopenedAt: ownDraft.reopenedAt,
          roundSubmitted: submitted > 0,
        });
      }
      logger.info(
        `[sendMessageStream:${requestId}] Stage 2: found existing empathy draft (${empathyDraftContent.length} chars)`,
      );
    }
  }
  const stage4InventoryContext = currentStage === 4 ? await getStage4InventoryPromptContext(sessionId, user.id) : null;

  const stage4WalkthroughContext =
    currentStage === 4 ? await getStage4WalkthroughPromptContext(sessionId, user.id) : null;

  const stage4OpenNeeds = currentStage === 4 ? await getStage4OpenNeedsForPrompt(sessionId, user.id) : null;

  const stage4ListenFirstMode = await isStage4ListenFirstMode(sessionId, user.id, session.status, history);
  const tendingConversationContext =
    session.status === 'RESOLVED' ? await getTendingConversationContextForPrompt(sessionId, user.id) : null;
  const tendingConversationPrompt = tendingConversationContext
    ? buildTendingConversationPrompt('whatHappened', {
        ...tendingConversationContext,
        userName,
        partnerName,
      })
    : null;

  const prompt = buildStagePrompt(
    effectiveStage,
    {
      userName,
      currentUserId: user.id,
      partnerUserId: partnerId,
      partnerName,
      turnCount: stageTurnCount,
      emotionalIntensity,
      contextBundle,
      sharedContentHistory,
      milestoneContext,
      reconcilerGapContext,
      previousEmpathyContent,
      sharedContextFromPartner: stage2BSharedContext || undefined,
      sharedContextFromPartnerKind: stage2BSharedContextKind,
      empathyDraft: empathyDraftContent || undefined,
      isRefiningEmpathy: isRefiningEmpathy || undefined,
      revisingReopenedDraft: revisingReopenedDraft || undefined,
      refiningNeed: refiningNeedContext,
      capturedNeeds,
      stage4InventoryContext,
      stage4WalkthroughContext,
      stage4OpenNeeds,
      stage4ListenFirstMode,
      tendingConversationContext,
      tendingConversationPrompt,
      topicFrame: session.topicFrameConfirmedAt ? session.topicFrame : undefined,
    },
    { isInvitationPhase },
  );

  // Format context bundle and inject into last user message (includes notable facts).
  // M23 (review 2026-12-10, AI-13): the crisis check, with the outcome the non-streaming orchestrator gives — the
  // resources in front of the context when the message carries an urgent or emergency signal. This is the path
  // users chat on; the orchestrator's callers pass synthetic triggers.
  const bundleContext = formatContextForPrompt(contextBundle, {
    sharedContentHistory,
    milestoneContext,
  });
  // The length is of the bundle alone: logged after the crisis block, its jump would mark a match (AR1-1).
  logger.info(`[sendMessageStream:${requestId}] Formatted context: ${bundleContext.length} chars`);
  const formattedContext = withCrisisResources(bundleContext, detectCrisis(userMessage));

  // Filter out empty messages to prevent Bedrock ValidationException
  const validHistory = history.filter(m => m.content && m.content.trim().length > 0);
  if (validHistory.length !== history.length) {
    logger.warn(
      `[sendMessageStream:${requestId}] Filtered out ${history.length - validHistory.length} empty message(s) from history`,
    );
  }

  const summaryExists = Boolean(summaryBoundary);
  // AI-3: the row's model turn — the AI's as assistant, the participant's own as user, a partner's delivered item
  // quoted in the user role. Adjacent user turns are merged at the model boundary (bedrock mergeConsecutiveTurns).
  const modelHistory = validHistory.map(m => m.turn);
  const { trimmed: trimmedHistory, truncated } = trimConversationHistory(
    modelHistory,
    summaryExists ? CONTEXT_WINDOW.recentTurnsWithSummary : CONTEXT_WINDOW.recentTurnsWithoutSummary,
  );

  if (truncated > 0) {
    logger.info(`[sendMessageStream:${requestId}] Trimmed ${truncated} old messages (summaryExists=${summaryExists})`);
  }

  // Build messages with context injected into the last user message
  const messagesWithContext = trimmedHistory.map((m, i) => {
    const isLastUserMessage = i === trimmedHistory.length - 1 && m.role === 'user';
    const content =
      isLastUserMessage && formattedContext.trim()
        ? `Context:\n${formattedContext}\n\nUser message: ${m.content}`
        : m.content;
    return {
      role: m.role,
      content,
    };
  });

  recordContextSizes(
    turnId,
    estimateContextSizes({
      pinned: `${prompt.staticBlock}\n\n${prompt.dynamicBlock}`,
      // The bundle alone: measured with the crisis block, a match would show as a jump (AR2-3).
      summary: bundleContext,
      recentMessages: trimmedHistory,
      rag: '',
    }),
  );

  return {
    history,
    userTurnCount,
    stageTurnCount,
    turnId,
    partnerId,
    partnerName,
    userName,
    isInvitationPhase,
    effectiveStage,
    prompt,
    messagesWithContext,
    modelHistory,
  };
}
