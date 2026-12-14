/**
 * Stage 1 Controller
 *
 * Handles the Witness stage endpoints:
 * - POST /sessions/:id/messages - Send message and get AI response
 * - POST /sessions/:id/feel-heard - Confirm user feels heard
 * - GET /sessions/:id/messages - Get conversation history
 */

import { loadSessionPartner, pendingInviteeNames } from '../services/contacts';
import { Request, Response } from 'express';
import { Prisma } from '../generated/prisma/client';
import { logger } from '../lib/logger';
import { getAiPrisma, prisma } from '../lib/prisma';
import { withSerializableRetry } from '../lib/serializable-retry';
import { getSonnetResponse, BrainActivityCallType } from '../lib/bedrock';
import { buildInitialMessagePrompt, buildStagePromptString } from '../services/stage-prompts';
import { parseMicroTagResponse } from '../utils/micro-tag-parser';
import { type SessionStateToolInput } from '../services/stage-tools';
import { applyStage3NeedActions, persistTurnState } from '../services/stream-turn-actions';
import { admitStreamTurn } from '../services/stream-turn-admission';
import { scheduleStreamTurnBackgroundJobs } from '../services/stream-turn-background';
import {
  cleanupFailedStreamTurn,
  isReadyForStage3RevealText,
  resolveStage3GateTurn,
  saveAiTurnMessage,
} from '../services/stream-turn-persistence';
import { assembleStreamTurnContext } from '../services/stream-turn-context';
import { runStreamTurnModel } from '../services/stream-turn-model';
import { resolveStreamTurn } from '../services/stream-turn-resolution';
import { feelHeardRequestSchema, getMessagesQuerySchema, type StreamEvent } from '@meet-without-fear/shared';
import { notifyPartner, publishSessionEvent } from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { isSessionCreator } from '../utils/session';
import { embedSessionContent } from '../services/embedding';
import { runReconcilerForDirection } from '../services/reconciler';
import { updateContext } from '../lib/request-context';
import { consolidateGlobalFacts } from '../services/global-memory';
import { finalizeTurnMetrics } from '../services/llm-telemetry';
import { scrubVisibleAIText } from '../utils/visible-text';
import {
  createFacilitatorMessage,
  listConversationMessages,
  MESSAGE_SELECT,
  withMessageId,
  toMessageDTO,
  type StoredMessage,
} from '../services/message-store';
import { loadInvitationPending, loadMilestones, loadStageStates } from '../services/stage-shim';
import { getPartnerParticipant, loadSessionParties } from '../services/participant-resolver';
import { ensureOwnStage4TransitionLine } from '../services/stage4-transition';
import { reachMilestone } from '../services/milestone-writer';

// Re-exported for existing callers that import these from this controller.
export { scrubVisibleAIText, isReadyForStage3RevealText };

// ============================================================================
// Helpers
// ============================================================================

/**
 * Get a fallback initial message when AI is unavailable
 */
function getFallbackInitialMessage(
  userName: string,
  partnerName: string | undefined,
  isInvitationPhase: boolean,
  isInvitee: boolean,
): string {
  const partner = partnerName || 'them';

  if (isInvitee) {
    return `I'd like to hear your side now. What's been happening from your point of view with ${partner}?`;
  }

  if (isInvitationPhase) {
    return `Hey ${userName}, what's going on with ${partner}?`;
  }

  return `Hey ${userName}, what's on your mind?`;
}

const STAGE2_ROADMAP_COPY = `Here's what comes next: there are a few more steps in this process. First, each of you tries to understand what the other person might be going through. Then you'll each explore what matters most to you, and eventually use that to get clearer about what is possible next, whether together or separately.`;

function buildStage2TransitionFallback(
  partnerName: string | undefined,
  partnerStatus: 'not_joined' | 'in_progress' | 'completed',
): string {
  const partner = partnerName || 'your partner';
  const mutualPhrase =
    partnerStatus === 'not_joined'
      ? `${partnerName || 'Your partner'} will be doing this same thing for you on their side.`
      : `${partnerName || 'Your partner'} is doing this same thing for you on their side.`;

  return `That gives us enough to move to the next step.\n\n${STAGE2_ROADMAP_COPY}\n\nThis next part may feel unusual: try to imagine what ${partner} might be experiencing, even if you are still upset with them. This is not about excusing, agreeing, softening your boundary, or deciding what happens next. It is a guess about how this may be landing for ${partner}, while keeping your own truth intact. ${mutualPhrase}\n\nWhat do you think might be going on for ${partner} in all of this?`;
}

function scrubStage2RepairFraming(content: string): string {
  const researchToRepairRegex = new RegExp(
    [
      "there is a lot of research|there's a lot of research|research shows",
      'genuinely tr(?:y|ies)ing to see',
      'work things out',
    ].join('[^.]*'),
    'gi',
  );
  const moveForwardTogetherRegex = new RegExp(['once you both feel', 'move forward together'].join('[^.]*'), 'gi');

  return content
    .replace(researchToRepairRegex, 'This is not about excusing, agreeing, or deciding what happens next')
    .replace(
      moveForwardTogetherRegex,
      'If something feels off, you can say what is missing before the process continues.',
    );
}

// ============================================================================
// Controllers
// ============================================================================

/**
 * Send a message in Stage 1 and get AI witness response
 * POST /sessions/:id/messages
 *
 * @deprecated This endpoint is deprecated. Use POST /sessions/:id/messages/stream instead.
 * The streaming endpoint provides real-time token streaming and better error handling.
 */
export async function sendMessage(req: Request, res: Response): Promise<void> {
  logger.warn(
    '[sendMessage] DEPRECATED: Fire-and-forget endpoint called. Clients should use /messages/stream instead.',
  );

  errorResponse(
    res,
    'ENDPOINT_DEPRECATED',
    'This endpoint is deprecated. Please use POST /sessions/:id/messages/stream for SSE streaming.',
    410, // HTTP 410 Gone
  );
}

/**
 * Confirm that user feels heard and can proceed
 * POST /sessions/:id/feel-heard
 */
export async function confirmFeelHeard(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }

    const { id: sessionId } = req.params;

    // Validate request body
    const parseResult = feelHeardRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }

    // `feedback` has no target column (plan §3 step 7, gen/maps.ts "EXTENSION:
    // messages.ts feel-heard feedback; free text with no target column"): it is
    // validated and not stored.
    const { confirmed } = parseResult.data;

    // The caller's participant (requireSessionAccess). No participant: no access.
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;

    if (!participant || !session) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }

    // The participant's progress (stage shim)
    const stageState = (await loadStageStates([participant])).get(participant);
    // A participant row IS having joined (the old check was "has a StageProgress row").
    const hasJoined = true;

    // Check session allows feel-heard confirmation
    // Allow ACTIVE status for all users, and INVITED status for:
    // 1. The session creator, OR
    // 2. Users who have already joined (have progress) - defensive check for edge cases
    if (session.status !== 'ACTIVE') {
      if (session.status === 'INVITED') {
        const isCreator = await isSessionCreator(sessionId, user.id);

        if (!isCreator && !hasJoined) {
          errorResponse(res, 'SESSION_NOT_ACTIVE', 'Session is not active', 400);
          return;
        }

        // If user has joined but session status is still INVITED, move it to
        // ACTIVE — through app.session_set_status, the only writer of
        // session.status (spec §4), as the current participant who joined
        // (work-k5fk.10.5: was the job's).
        if (hasJoined && !isCreator) {
          await prisma.$executeRaw`SELECT app.session_set_status(${sessionId}::uuid, 'ACTIVE'::public.session_status)`;
          logger.info(`[confirmFeelHeard] Updated session ${sessionId} status to ACTIVE (user has joined)`);
        }
        // Creator can proceed while session is INVITED
      } else {
        errorResponse(res, 'SESSION_NOT_ACTIVE', 'Session is not active', 400);
        return;
      }
    }

    // Check user is in stage 1
    const currentStage = stageState?.current.stage ?? 0;
    if (currentStage !== 1) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot confirm feel-heard: you are in stage ${currentStage}, but stage 1 is required`,
        400,
      );
      return;
    }

    // Generate turnId for this user action
    const turnId = `${sessionId}-${user.id}-feel-heard`;
    // Update request context so all downstream code can access this turnId
    updateContext({ turnId, sessionId, userId: user.id, seated: true });

    const now = new Date();
    const confirmedAt = now.toISOString();

    // Confirmed: the participant reaches `feel_heard` (self-assertable — the
    // app connection). That milestone completes stage 1, so the stage shim
    // now reports stage 2 — the old "advance to Stage 2" row is implied.
    // Not confirmed: nothing to record (milestones are append-only facts).
    let advancedToStage2 = false;
    if (confirmed) {
      advancedToStage2 = await reachMilestone(participant, 'feel_heard', now);
      if (advancedToStage2) logger.info(`[confirmFeelHeard] Advanced user ${user.id} to Stage 2`);
    }
    // Answered either way: the AI's offer is no longer pending (work-k5fk.34; conversation_read_state.feel_heard_offered_at).
    await prisma.conversationReadState.updateMany({
      where: { sessionId: participant.sessionId, userId: participant.userId, feelHeardOfferedAt: { not: null } },
      data: { feelHeardOfferedAt: null },
    });

    const partner = await getPartnerParticipant(participant);
    const partnerState = partner
      ? (await loadStageStates([{ sessionId, userId: partner.userId, joinedAt: partner.joinedAt }])).get({
          sessionId,
          userId: partner.userId,
        })
      : undefined;

    // Generate AI transition message when user confirms they feel heard
    let transitionMessage: {
      id: string;
      content: string;
      timestamp: string;
      stage: number;
    } | null = null;

    if (confirmed && participant.mainConversationId) {
      try {
        // Get partner name (using my nickname for them; work-k5fk.2) and status for the transition message
        const partnerMember = await loadSessionPartner(sessionId, user.id);

        let partnerName: string | undefined;
        let partnerStatus: 'not_joined' | 'in_progress' | 'completed' = 'not_joined';

        if (partnerMember) {
          // Use nickname (what I call my partner) → firstName → name
          partnerName = partnerMember.nickname || partnerMember.firstName || partnerMember.name || undefined;

          // The partner has begun once they are a participant (old: had a StageProgress row).
          if (partnerState) {
            partnerStatus = 'in_progress';
          }
        } else {
          // Partner hasn't joined yet - get name from invitation
          // The caller's own invitation's name for them (work-k5fk.38 H1: the inviter's alone)
          partnerName = (await pendingInviteeNames([sessionId], participant.userId)).get(sessionId) || undefined;
        }

        const transitionContent = scrubStage2RepairFraming(buildStage2TransitionFallback(partnerName, partnerStatus));

        // The facilitator's first Stage 2 message, into the participant's
        // conversation (job connection).
        const aiMessage = await createFacilitatorMessage({
          conversationId: participant.mainConversationId,
          content: transitionContent.trim(),
        });

        // Embed session content for cross-session retrieval (non-blocking)
        // Per fact-ledger architecture, we embed at session level
        embedSessionContent(sessionId, user.id, turnId).catch((err: unknown) =>
          logger.warn('[confirmFeelHeard] Failed to embed session content:', err),
        );

        transitionMessage = {
          id: aiMessage.id,
          content: aiMessage.content,
          timestamp: aiMessage.createdAt.toISOString(),
          stage: 2, // Stage 2 transition message
        };

        logger.info(`[confirmFeelHeard] Generated transition message for session ${sessionId}`);
      } catch (error) {
        logger.error('[confirmFeelHeard] Failed to generate transition message:', error);
        // Continue without transition message - not a critical failure
      }
    }

    // Check if partner has also completed (their feel_heard milestone — S-class)
    const partnerCompleted = partnerState?.milestones.some(m => m.key === 'feel_heard') ?? false;
    const canAdvance = confirmed && partnerCompleted;

    // Notify partner of stage completion
    if (confirmed) {
      if (partner?.userId) {
        await notifyPartner(sessionId, partner.userId, 'partner.stage_completed', {
          stage: 1,
          completedBy: user.id,
        });
      }

      // Consolidate global facts when Stage 1 completes (fire-and-forget)
      // Per fact-ledger architecture, we merge session facts into user's global profile
      consolidateGlobalFacts(user.id, sessionId, turnId).catch((err: unknown) =>
        logger.warn('[confirmFeelHeard] Failed to consolidate global facts:', err),
      );
    }

    // If both partners are ready, publish advancement event
    if (canAdvance) {
      await publishSessionEvent(sessionId, 'partner.advanced', {
        fromStage: 1,
        toStage: 2,
      });
    }

    // If the partner's attempt about this participant is HELD, trigger the
    // asymmetric reconciler for that direction (partner = guesser, current
    // user = subject whose Stage 1 is now complete). The status is read from
    // v_empathy_direction_status — a content-free projection both parties of
    // the direction may see (the attempt itself is the partner's, unrevealed).
    let reconcilerTriggered = false;

    if (confirmed && partner?.userId) {
      const partnerId = partner.userId;
      const held = await prisma.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status FROM v_empathy_direction_status
        WHERE session_id = ${sessionId}::uuid
          AND author_user_id = ${partner.userId}::uuid
          AND subject_user_id = ${participant.userId}::uuid
          AND status = 'HELD'`;

      if (held.length > 0) {
        logger.info(`[confirmFeelHeard] Partner ${partnerId} has HELD empathy - triggering reconciler (non-blocking)`);

        // Trigger reconciler in the background
        (async () => {
          try {
            logger.info(
              `[confirmFeelHeard] Calling runReconcilerForDirection for sessionId=${sessionId}, guesserId=${partnerId}, subjectId=${user.id}`,
            );
            const result = await runReconcilerForDirection(sessionId, partnerId, user.id);

            logger.info(
              `[confirmFeelHeard] Reconciler completed: status=${result.empathyStatus}, hasSuggestion=${!!result.shareOffer}`,
            );

            // If there's a share suggestion, notify the current user (subject).
            // The event's audience field is the realtime envelope's user id
            // (shared contract, plan §5 "Realtime"); mobile filters on it.
            if (result.empathyStatus === 'AWAITING_SHARING' && result.shareOffer) {
              logger.info(
                `[confirmFeelHeard] Significant gaps found - notifying subject ${user.id} of share suggestion`,
              );
              // Session channel, content-free (R36; fix round 1, I2): the guesser's device is on
              // this channel too. Same addressed ping as stage2's consent path; the subject's
              // device refetches its own status and share offer.
              await notifyPartner(sessionId, user.id, 'empathy.share_suggestion', {
                forUserId: user.id,
                guesserName: 'your partner',
                triggeredByUserId: user.id,
              });
            }

            if (result.empathyStatus === 'READY') {
              logger.info(
                `[confirmFeelHeard] No significant gaps - empathy marked READY, waiting for partner to complete Stage 2`,
              );
            }
          } catch (error) {
            logger.error('[confirmFeelHeard] Reconciler background task failed:', error);
          }
        })();
        reconcilerTriggered = true;
      } else {
        logger.info(`[confirmFeelHeard] Partner ${partnerId} does not have HELD empathy - reconciler NOT triggered`);
      }
    }

    successResponse(res, {
      confirmed,
      confirmedAt,
      canAdvance,
      partnerCompleted,
      transitionMessage,
      advancedToStage: advancedToStage2 ? 2 : null,
      reconcilerTriggered,
    });
  } catch (error) {
    logger.error('[confirmFeelHeard] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to confirm feel-heard', 500);
  }
}

/**
 * Get conversation history for the current user in a session
 * GET /sessions/:id/messages
 */
export async function getConversationHistory(req: Request, res: Response): Promise<void> {
  const requestId = `get-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  try {
    logger.info(`[getConversationHistory:${requestId}] ========== REQUEST START ==========`);
    const user = req.user;
    if (!user) {
      logger.info(`[getConversationHistory:${requestId}] ERROR: No user in request`);
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }

    const { id: sessionId } = req.params;
    logger.info(`[getConversationHistory:${requestId}] Session ID: ${sessionId}, User ID: ${user.id}`);

    // Validate query params
    const parseResult = getMessagesQuerySchema.safeParse(req.query);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid query parameters', 400, parseResult.error.issues);
      return;
    }

    const { limit, beforeSeq, afterSeq, order } = parseResult.data;

    // The caller's participant, resolved once by requireSessionAccess (TS-9).
    // No participant (the invitee fallback) has no conversation to read.
    const participant = req.participant;
    if (!participant?.mainConversationId) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }

    // The caller's own Stage 4 transition line, if the mutual share completed in a partner's request (written
    // here, from the caller's own request: services/stage4-transition.ts).
    if (!participant.leftAt) await ensureOwnStage4TransitionLine(participant, participant.mainConversationId);

    // The caller's MAIN conversation IS the audience: no sender/recipient
    // filter exists any more (target shape: no recipient column).
    logger.info(
      `[getConversationHistory:${requestId}] Fetching messages with limit=${limit}, beforeSeq=${beforeSeq ?? 'none'}, afterSeq=${afterSeq ?? 'none'}, order=${order}`,
    );
    const [messages, milestones, invitationPending] = await Promise.all([
      listConversationMessages({
        conversationId: participant.mainConversationId,
        limit,
        order,
        beforeSeq,
        afterSeq,
      }),
      loadMilestones([participant]),
      loadInvitationPending([participant]),
    ]);

    logger.info(`[getConversationHistory:${requestId}] Fetched ${messages.length} messages from database`);

    // Check if there are more messages
    const hasMore = messages.length > limit;
    let resultMessages = hasMore ? messages.slice(0, limit) : messages;

    logger.info(
      `[getConversationHistory:${requestId}] Returning ${resultMessages.length} messages (hasMore=${hasMore})`,
    );

    // If fetched in descending order, reverse to return chronological order for display
    // This allows us to fetch the latest N messages but display them oldest-first
    if (order === 'desc') {
      resultMessages = resultMessages.reverse();
    }

    const ownerMilestones = milestones.get(participant) ?? [];
    const ownerInvitationPending = invitationPending.has(participant);
    successResponse(res, {
      messages: resultMessages.map(m => ({
        ...toMessageDTO(m, { sessionId, ownerMilestones, ownerInvitationPending }),
        refiningNeedId: m.refiningNeedId ?? null,
      })),
      hasMore,
    });
  } catch (error) {
    logger.error('[getConversationHistory] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get messages', 500);
  }
}

/**
 * Get AI-generated initial message for a session/stage
 * POST /sessions/:id/messages/initial
 */
export async function getInitialMessage(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }

    const { id: sessionId } = req.params;

    // The caller's participant (requireSessionAccess) and its conversation.
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    const conversationId = participant?.mainConversationId;
    if (!participant || !session || !conversationId) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }

    // Already a message in the participant's own conversation?
    const existingMessages = await prisma.message.findFirst({
      where: { conversationId },
      select: { seq: true },
    });

    if (existingMessages) {
      // Already has messages, don't generate a new initial message
      errorResponse(res, 'VALIDATION_ERROR', 'Session already has messages', 400);
      return;
    }

    // The participant's current stage (stage shim)
    const stageState = (await loadStageStates([participant])).get(participant);
    const currentStage = stageState?.current.stage ?? 0;

    // Determine if this is the invitation phase
    const isInvitationPhase = session.status === 'CREATED';

    // Get user's first name
    const userName = user.firstName || user.name || 'there';

    // Find the session's invitation to determine inviter/invitee status
    const invitation = await prisma.invitation.findFirst({
      where: { sessionId },
      select: { invitedByUserId: true },
    });

    // Determine if the current user is the invitee (NOT the person who sent the invitation)
    const isInvitee = invitation ? invitation.invitedByUserId !== participant.userId : false;

    // Get partner name - for inviter it's from the invitation, for invitee it's from the inviter
    let partnerName: string | undefined;
    if (isInvitee) {
      // Invitee: partner is the inviter
      const inviterUserId = invitation?.invitedByUserId;
      // The inviter's "user" row is theirs under RLS: their name comes from app.session_parties (review F7).
      const inviter = inviterUserId
        ? (await loadSessionParties([sessionId])).find(p => p.userId === inviterUserId && !p.isTombstone)
        : undefined;
      partnerName = inviter?.userName || undefined;
    } else {
      // Inviter: partner name is from the invitation (theirs alone to read; work-k5fk.38 H1)
      partnerName = (await pendingInviteeNames([sessionId], participant.userId)).get(sessionId) || undefined;

      // Older sessions created from an existing person may have a blank
      // invitation name. Once the partner has joined, recover it from what
      // the inviter calls them (user_contact) or their names, so the opening
      // prompt does not ask who the user already selected.
      if (!partnerName) {
        const partnerMember = await loadSessionPartner(sessionId, user.id);
        partnerName = partnerMember?.nickname || partnerMember?.firstName || partnerMember?.name || undefined;
      }
    }

    // Check if this session originated from an Inner Thoughts session
    let innerThoughtsContext: { summary: string; themes: string[]; fullContext?: string } | undefined;
    if (!isInvitee && isInvitationPhase) {
      // The caller's OWN reflection this session was started from (Inner Work never crosses participants):
      // linked to it and written before the session existed. `linkedTrigger` is not in the target; a reflection
      // opened from inside the session is linked too, but it is not the origin and its transcript must not draft
      // the invitation (review services IW-1, work-k5fk.34).
      const originInnerThoughts = await prisma.reflection.findFirst({
        where: { linkedSessionId: sessionId, userId: user.id, createdAt: { lt: session.createdAt } },
        orderBy: { createdAt: 'asc' },
        select: {
          summary: true,
          theme: true,
          messages: {
            orderBy: { createdAt: 'asc' },
            select: { role: true, content: true },
          },
        },
      });

      if (originInnerThoughts) {
        // Build a richer context from the messages if available
        let fullContext = '';
        if (originInnerThoughts.messages.length > 0) {
          fullContext = originInnerThoughts.messages
            .map(m => `${m.role === 'USER' ? 'User' : 'AI'}: ${m.content}`)
            .join('\n\n');
        }

        innerThoughtsContext = {
          summary: originInnerThoughts.summary || '',
          themes: originInnerThoughts.theme ? [originInnerThoughts.theme] : [],
          fullContext: fullContext || undefined,
        };
      }
    }

    // Build the initial message prompt
    let prompt: string;
    if (!isInvitee && isInvitationPhase && innerThoughtsContext) {
      // Use the actual invitation crafting prompt with extra context
      // This allows the AI to propose an invitation in the first message
      prompt = buildStagePromptString(
        0,
        {
          userName,
          partnerName,
          turnCount: 1,
          emotionalIntensity: 5,
          contextBundle: {
            conversationContext: {
              recentTurns: [],
              turnCount: 0,
              sessionDurationMinutes: 0,
            },
            emotionalThread: {
              initialIntensity: null,
              currentIntensity: null,
              trend: 'unknown',
              notableShifts: [],
            },
            stageContext: {
              stage: 0,
              milestones: {},
            },
            userName,
            partnerName,
            intent: {
              intent: 'stage_enforcement',
              depth: 'minimal',
              reason: 'Stage 0 - onboarding with minimal context',
              threshold: 0.6,
              maxCrossSession: 0,
              allowCrossSession: false,
              surfaceStyle: 'silent',
            },
            assembledAt: new Date().toISOString(),
          },
          innerThoughtsContext,
        },
        { isInvitationPhase: true },
      );
    } else {
      prompt = buildInitialMessagePrompt(
        currentStage,
        { userName, partnerName, isInvitee, topicFrame: session.topicFrame, innerThoughtsContext },
        isInvitationPhase,
      );
    }

    // Generate turnId for this user action - the invitee accessing their session
    const turnId = `${sessionId}-${user.id}-welcome`;
    // Update request context so all downstream code can access this turnId
    updateContext({ turnId, sessionId, userId: user.id, seated: true });

    // Get AI response
    let responseContent: string;
    try {
      // AWS Bedrock requires conversations to start with a user message
      const aiResponse = await getSonnetResponse({
        systemPrompt: prompt,
        messages: [{ role: 'user', content: 'Please generate an initial greeting.' }],
        maxTokens: 512,
        sessionId,
        turnId,
        operation: 'stage1-initial-message',
        callType: BrainActivityCallType.ORCHESTRATED_RESPONSE,
      });

      if (aiResponse) {
        // Parse the semantic tag response (micro-tag format)
        const parsed = parseMicroTagResponse(aiResponse);
        responseContent =
          parsed.response.trim() || getFallbackInitialMessage(userName, partnerName, isInvitationPhase, isInvitee);
      } else {
        // Fallback if AI unavailable
        responseContent = getFallbackInitialMessage(userName, partnerName, isInvitationPhase, isInvitee);
      }
    } catch (error) {
      logger.error('[getInitialMessage] AI response error:', error);
      responseContent = getFallbackInitialMessage(userName, partnerName, isInvitationPhase, isInvitee);
    }

    // Save the AI message (trim whitespace that Claude sometimes adds).
    // This endpoint can be called twice during the Ready/compact transition;
    // make the final write idempotent so concurrent calls do not create twins:
    // one Serializable transaction on the AI connection (the facilitator's
    // rows are the AI's, scoped to the seated session) checks the participant's conversation, then writes.
    // The probe is "the conversation holds a line" — its first, by seq (work-k5fk.4).
    // Not "seq 1 exists": a failed first stream turn writes and deletes seq 1, so
    // an empty conversation can start at 2 (step 7 review F1). It reads only the
    // key — the AI may SELECT (conversation_id, seq, created_at) from message
    // (tables.sql) — and the line is re-read on the app connection after the
    // transaction. Two concurrent calls queue on the conversation row
    // (t_message_seq takes the number under its lock); under Serializable the
    // later one loses (P2034, or SQLSTATE 40001 through the raw INSERT) and its
    // retry (withSerializableRetry) finds the line.
    const written = await withSerializableRetry(() =>
      getAiPrisma().$transaction(
        async tx => {
          const existing = await tx.message.findFirst({
            where: { conversationId },
            orderBy: { seq: 'asc' },
            select: { seq: true },
          });
          if (existing) return { existingSeq: existing.seq };
          return {
            created: await createFacilitatorMessage({
              conversationId,
              content: responseContent.trim(),
              client: tx,
            }),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      ),
    );
    const aiMessage: StoredMessage =
      written.created ??
      (withMessageId(
        await prisma.message.findUniqueOrThrow({
          where: { conversationId_seq: { conversationId, seq: written.existingSeq! } },
          select: MESSAGE_SELECT,
        }),
      ) as StoredMessage);

    // Embed session content for cross-session retrieval (non-blocking)
    // Per fact-ledger architecture, we embed at session level
    embedSessionContent(sessionId, user.id, turnId).catch((err: unknown) =>
      logger.warn('[getInitialMessage] Failed to embed session content:', err),
    );

    logger.info(`[getInitialMessage] Generated initial message for session ${sessionId}, stage ${currentStage}`);

    successResponse(res, {
      message: toMessageDTO(aiMessage, {
        sessionId,
        ownerMilestones: stageState?.milestones ?? [],
        ownerInvitationPending: stageState?.invitationPending ?? false,
      }),
    });
  } catch (error) {
    logger.error('[getInitialMessage] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get initial message', 500);
  }
}

// ============================================================================
// Streaming Endpoint (SSE)
// ============================================================================

/**
 * Send SSE event to client.
 *
 * The event vocabulary and payload shapes are defined once in
 * `shared/src/contracts/stream.ts` (`StreamEvent`); both this emitter and the
 * mobile consumer compile against that contract.
 */
function sendSSE(res: Response, event: StreamEvent): void {
  res.write(`event: ${event.event}\n`);
  res.write(`data: ${JSON.stringify(event.data)}\n\n`);
}

/**
 * Send a message with streaming AI response
 * POST /sessions/:id/messages/stream
 *
 * Uses Server-Sent Events (SSE) to stream the AI response in real-time.
 * Events:
 * - user_message: User message saved (includes ID)
 * - chunk: Text delta from AI
 * - text_complete: AI text finished streaming (sent before DB saves)
 * - complete: AI response complete (includes messageId and metadata)
 * - error: Error occurred (includes retryable flag)
 */
export async function sendMessageStream(req: Request, res: Response): Promise<void> {
  const requestId = `stream-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

  // Track if client disconnected
  let clientDisconnected = false;
  req.on('close', () => {
    clientDisconnected = true;
    logger.info(`[sendMessageStream:${requestId}] Client disconnected`);
  });

  try {
    logger.info(`[sendMessageStream:${requestId}] ========== SSE STREAM REQUEST START ==========`);

    // Rejections here are plain JSON — no SSE header has been flushed yet.
    const admission = await admitStreamTurn({ requestId, req });
    if (!admission.admitted) {
      res.status(admission.status).json(admission.body);
      return;
    }

    const { user, sessionId, participant, content, session, currentStage, refiningNeedContext, userMessage } =
      admission;

    // Set up SSE headers
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
    res.flushHeaders();

    // Send user_message event
    sendSSE(res, {
      event: 'user_message',
      data: {
        id: userMessage.id,
        content: userMessage.content,
        timestamp: userMessage.createdAt.toISOString(),
        refiningNeedId: userMessage.refiningNeedId ?? null,
      },
    });

    const stage3Gate = await resolveStage3GateTurn({ participant, currentStage, content });
    if (stage3Gate) {
      if (!clientDisconnected) {
        sendSSE(res, { event: 'chunk', data: { text: stage3Gate.text } });
        sendSSE(res, { event: 'metadata', data: { metadata: {} } });
        sendSSE(res, { event: 'text_complete', data: { metadata: {} } });
        sendSSE(res, { event: 'complete', data: { messageId: stage3Gate.aiMessage.id, metadata: {} } });
      }
      res.end();
      logger.info(`[sendMessageStream:${requestId}] Stage 3 ready text handled via gate response`);
      return;
    }

    const {
      modelHistory: history,
      userTurnCount,
      turnId,
      partnerName,
      userName,
      isInvitationPhase,
      effectiveStage,
      prompt,
      messagesWithContext,
    } = await assembleStreamTurnContext({
      requestId,
      sessionId,
      user,
      participant,
      session,
      currentStage,
      refiningNeedContext,
      userMessage: content,
    });

    let accumulatedText = '';
    let metadata: SessionStateToolInput = {};
    let streamError: Error | null = null;
    let isDispatchMessage = false; // Track if this is a dispatch response (skip processing)

    try {
      const modelResult = await runStreamTurnModel({
        requestId,
        sessionId,
        turnId,
        currentStage,
        isInvitationPhase,
        userTurnCount,
        prompt,
        messagesWithContext,
        emitVisibleChunk: text => sendSSE(res, { event: 'chunk', data: { text } }),
        isClientDisconnected: () => clientDisconnected,
      });

      // The empty-response guard inside throws into the stream error path below.
      const resolution = await resolveStreamTurn({
        requestId,
        sessionId,
        turnId,
        currentStage,
        isInvitationPhase,
        content,
        history,
        userName,
        partnerName,
        session,
        accumulatedText: modelResult.accumulatedText,
        metadata: modelResult.metadata,
        captured: modelResult.captured,
        emitVisibleChunk: text => sendSSE(res, { event: 'chunk', data: { text } }),
      });
      accumulatedText = resolution.accumulatedText;
      metadata = resolution.metadata;
      isDispatchMessage = resolution.isDispatchMessage;

      finalizeTurnMetrics(turnId);
    } catch (error) {
      logger.error(`[sendMessageStream:${requestId}] Stream error:`, error);
      streamError = error instanceof Error ? error : new Error(String(error));
    }

    // On stream failure the user message is removed so a retry starts fresh,
    // and no AI message is saved.
    if (streamError) {
      await cleanupFailedStreamTurn({
        requestId,
        sessionId,
        userId: user.id,
        userMessageId: userMessage.id,
      });

      // Send SSE error event if client still connected
      if (!clientDisconnected) {
        sendSSE(res, {
          event: 'error',
          data: {
            message: 'An error occurred while generating the response.',
            retryable: true,
          },
        });
      }

      // End response and return early - do NOT save fallback AI message
      res.end();
      logger.info(`[sendMessageStream:${requestId}] ========== SSE STREAM ENDED (ERROR) ==========`);
      return;
    }

    await applyStage3NeedActions({
      requestId,
      sessionId,
      userId: user.id,
      currentStage,
      refiningNeedContext,
      userContent: content,
      aiResponseText: accumulatedText,
      metadata,
    });

    // Signal that text streaming is complete (before DB saves for faster UX)
    if (!clientDisconnected) {
      sendSSE(res, { event: 'metadata', data: { metadata } });
      sendSSE(res, { event: 'text_complete', data: { metadata } });
    }

    const aiMessage = await saveAiTurnMessage({
      requestId,
      sessionId,
      participant,
      accumulatedText,
      effectiveStage,
      refiningNeedContext,
    });

    await persistTurnState({
      requestId,
      sessionId,
      userId: user.id,
      currentStage,
      effectiveStage,
      isInvitationPhase,
      session,
      participant,
      userMessageId: userMessage.id,
      userContent: content,
      aiMessageContent: aiMessage.content,
      metadata,
    });

    // Send complete event (streamError case is handled above with early return)
    if (!clientDisconnected) {
      sendSSE(res, { event: 'complete', data: { messageId: aiMessage.id, metadata } });
    }

    scheduleStreamTurnBackgroundJobs({
      requestId,
      sessionId,
      userId: user.id,
      turnId,
      isDispatchMessage,
      content,
      history,
      partnerName,
    });

    // End response
    res.end();
    logger.info(`[sendMessageStream:${requestId}] ========== SSE STREAM COMPLETE ==========`);
  } catch (error) {
    logger.error(`[sendMessageStream:${requestId}] Error:`, error);

    // If headers already sent, try to send error event
    if (res.headersSent) {
      try {
        sendSSE(res, {
          event: 'error',
          data: {
            message: 'An unexpected error occurred.',
            retryable: true,
          },
        });
        res.end();
      } catch {
        // Ignore - client may have disconnected
      }
    } else {
      res.status(500).json({ error: 'Failed to process message' });
    }
  }
}
