/**
 * Sessions Controller
 *
 * Handles session-level operations:
 * - GET /sessions/:id - Get session details
 * - POST /sessions/:id/pause - Pause active session
 * - POST /sessions/:id/resume - Resume paused session
 * - GET /sessions/:id/progress - Get stage progress for both users
 * - POST /sessions/:id/resolve - Resolve session
 * - POST /sessions/:id/stages/advance - Advance to next stage
 * - GET /sessions/:id/invitation - Get invitation details
 * - POST /sessions/:id/invitation/confirm - Confirm invitation message
 */

import { inviteeNamesISent, loadSessionPartner, pendingInviteeNames } from '../services/contacts';
import { Request, Response } from 'express';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import {
  DEFAULT_PRIVACY_PREFERENCES,
  ErrorCode,
  MessageRole,
  Stage,
  parseMessageId,
  type MarkSharedContextViewedResponse,
} from '@meet-without-fear/shared';
import { markSharedContextViewed } from '../services/shared-context-view';
import {
  notifyPartner,
  publishSessionEvent,
  publishMessageAIResponse,
  publishMessageError,
} from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { getPartnerUserId, isSessionCreator, departedParticipantUsers } from '../utils/session';
import { getCoParticipants, getPartnerParticipant, seatOf, type Seat } from '../services/participant-resolver';
import { pingStage2Refresh } from '../services/empathy-realtime';
import {
  loadMilestones,
  loadStageStates,
  progressDTO,
  unreachedStageMilestones,
  witnessStartedAt,
} from '../services/stage-shim';
import { reachMilestone } from '../services/milestone-writer';
import { displayStatus, isSessionPaused } from '../services/session-status';
import { createFacilitatorMessage, lastSeenMessageIdOf, listConversationMessages } from '../services/message-store';
import { getOrchestratedResponse, type FullAIContext } from '../services/ai';
import { toModelTurns } from '../services/model-history';
import { embedSessionContent } from '../services/embedding';
import { updateSessionSummary, getSessionSummary } from '../services/conversation-summarizer';
import { updateContext } from '../lib/request-context';
import { invitationClaimantFor } from '../services/invitation-peek';
import { deliverAddressedInvitation, markSessionInvited } from '../services/invitation-delivery';

async function getShowActivityStatus(userId: string): Promise<boolean> {
  // The caller's own preferences document (user_preferences.doc, spec §1.7).
  const prefs = await prisma.userPreferences.findUnique({ where: { userId }, select: { doc: true } });
  const value = (prefs?.doc as { privacy?: { showActivityStatus?: unknown } } | null)?.privacy?.showActivityStatus;
  return typeof value === 'boolean' ? value : DEFAULT_PRIVACY_PREFERENCES.showActivityStatus;
}

// ============================================================================
// Controllers
// ============================================================================

/**
 * Get session details
 * GET /sessions/:id
 */
export async function getSession(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;

    // The caller's participant (requireSessionAccess); no participant, no session.
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;

    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    // The other human, and what I call them (my own user_contact entry; work-k5fk.2)
    const partnerMember = await loadSessionPartner(sessionId, user.id);
    const myNickname = partnerMember?.nickname ?? null;
    // Before the invitee joins: the inviter's name for them, from the invitation they sent.
    const inviteeName = partnerMember
      ? null
      : ((await pendingInviteeNames([sessionId], user.id)).get(sessionId) ?? null);

    // Current progress (stage shim)
    const state = (await loadStageStates([participant])).get(participant);
    const currentProgress = progressDTO(state, { milestones: 'none' });

    // A partner who left (account deletion, leaving) shows no name (TS-12, R5).
    const partnerLeft =
      !!partnerMember && (await departedParticipantUsers([sessionId])).has(`${sessionId}:${partnerMember.userId}`);
    // Use nickname (what I call my partner) with fallback to their actual name
    const partnerDisplayName = partnerLeft
      ? null
      : myNickname || partnerMember?.firstName || partnerMember?.name || null;

    successResponse(res, {
      session: {
        id: session.id,
        status: displayStatus(session.status, await isSessionPaused(sessionId)),
        currentStage: currentProgress.stage,
        stageStatus: currentProgress.status,
        partner: partnerMember
          ? {
              id: partnerMember.userId,
              name: partnerDisplayName,
              nickname: partnerLeft ? null : myNickname,
            }
          : { id: '', name: inviteeName, nickname: inviteeName },
        myProgress: {
          stage: currentProgress.stage,
          status: currentProgress.status,
        },
        createdAt: session.createdAt.toISOString(),
        resolvedAt: session.resolvedAt?.toISOString() ?? null,
      },
    });
  } catch (error) {
    logger.error('[getSession] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get session', 500);
  }
}

/**
 * Pause an active session
 * POST /sessions/:id/pause
 *
 * Target shape (TS-9): PAUSED is not a session status any more; a paused
 * session is one whose present participants have reached the `paused`
 * milestone (spec §1.1 participant_milestone, "Absorbs … Session.status
 * PAUSED"). `paused` is a system key: written through the job connection.
 * The response keeps its shape (`status: 'PAUSED'`).
 */
export async function pauseSession(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    const paused = await isSessionPaused(sessionId);
    if (session.status !== 'ACTIVE' || paused) {
      errorResponse(
        res,
        ErrorCode.SESSION_NOT_ACTIVE,
        `Cannot pause session: current status is ${paused ? 'PAUSED' : session.status}`,
        400,
      );
      return;
    }

    const now = new Date();
    const present = await prisma.participant.findMany({
      where: { sessionId, leftAt: null },
      select: { sessionId: true, userId: true },
    });
    for (const p of present) await reachMilestone(p, 'paused', now);

    // Notify partner
    const partner = await getPartnerParticipant(participant);
    if (partner?.userId) {
      await notifyPartner(sessionId, partner.userId, 'session.paused', {
        pausedBy: user.id,
        pausedAt: now.toISOString(),
      });
    }

    successResponse(res, {
      paused: true,
      pausedAt: now.toISOString(),
      status: 'PAUSED',
    });
  } catch (error) {
    logger.error('[pauseSession] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to pause session', 500);
  }
}

/**
 * Resume a paused session
 * POST /sessions/:id/resume
 *
 * Un-reaching a milestone is a DELETE by the job (spec §1.1).
 */
export async function resumeSession(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    if (!(await isSessionPaused(sessionId))) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, `Cannot resume session: current status is ${session.status}`, 400);
      return;
    }

    // Un-reaching `paused` for everyone (app.session_resume, a current participant's definer call; work-k5fk.10.5).
    await prisma.$executeRaw`SELECT app.session_resume(${sessionId}::uuid)`;
    const now = new Date();

    // Notify partner
    const partner = await getPartnerParticipant(participant);
    if (partner?.userId) {
      await notifyPartner(sessionId, partner.userId, 'session.resumed', {
        resumedBy: user.id,
        resumedAt: now.toISOString(),
      });
    }

    successResponse(res, {
      resumed: true,
      resumedAt: now.toISOString(),
      status: displayStatus(session.status, false),
    });
  } catch (error) {
    logger.error('[resumeSession] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to resume session', 500);
  }
}

/**
 * Get stage progress for both users
 * GET /sessions/:id/progress
 */
export async function getProgress(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;

    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    // Both participants' progress (stage shim). Each carries a milestones
    // map (participant_milestone, key → reachedAt): every milestone for the
    // caller; for the partner only what the old gate JSON exposed
    // (PARTNER_VISIBLE_MILESTONES).
    const partner = await getPartnerParticipant(participant);
    const partnerSeat = partner ? { sessionId, userId: partner.userId } : null;
    const states = await loadStageStates([
      participant,
      ...(partner && partnerSeat ? [{ ...partnerSeat, joinedAt: partner.joinedAt }] : []),
    ]);
    const myState = states.get(participant);
    const partnerState = partnerSeat ? states.get(partnerSeat) : undefined;

    // The AI's unanswered feel-heard offer is the caller's own read state (work-k5fk.34).
    const readState = await prisma.conversationReadState.findUnique({
      where: { sessionId_userId: { sessionId, userId: participant.userId } },
      select: { feelHeardOfferedAt: true },
    });
    const myProgress = {
      ...progressDTO(myState, { milestones: 'own' }),
      feelHeardCheckOffered: readState?.feelHeardOfferedAt != null,
    };
    const partnerProgress = progressDTO(partnerState, { milestones: 'partner' });

    successResponse(res, {
      myProgress,
      partnerProgress,
      sessionStatus: session.status,
      witnessStartedAt: witnessStartedAt(myState),
    });
  } catch (error) {
    logger.error('[getProgress] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get progress', 500);
  }
}

/**
 * Resolve session
 * POST /sessions/:id/resolve
 */
export async function resolveSession(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;

    // requireSessionAccess resolved the caller's present participant
    const session = req.participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;

    if (!session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    // Check session is active
    if (session.status !== 'ACTIVE') {
      errorResponse(
        res,
        ErrorCode.SESSION_NOT_ACTIVE,
        `Cannot resolve session: current status is ${session.status}`,
        400,
      );
      return;
    }

    // Check if there are agreed agreements (agreement rows exist only once every party was WILLING)
    const agreements = await prisma.agreement.findMany({
      where: { sessionId, status: 'AGREED' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, description: true, type: true, status: true, createdAt: true, followUpAt: true },
    });

    if (agreements.length === 0) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Cannot resolve session: no agreed agreements found', 400);
      return;
    }

    const now = new Date();

    // RESOLVED through the sole status writer (it stamps resolved_at), then
    // every present human reaches `closed` (a system milestone: app.reach_milestone) —
    // the old "mark all stage progress COMPLETED". The caller is a current participant.
    await prisma.$executeRaw`SELECT app.session_set_status(${sessionId}::uuid, 'RESOLVED'::session_status)`;
    const present = await prisma.participant.findMany({
      where: { sessionId, kind: 'human', leftAt: null },
      select: { sessionId: true, userId: true },
    });
    for (const p of present) await reachMilestone(p, 'closed', now);

    // Notify partner
    const partnerId = await getPartnerUserId(sessionId, user.id);
    if (partnerId) {
      await notifyPartner(sessionId, partnerId, 'session.resolved', {
        resolvedBy: user.id,
        resolvedAt: now.toISOString(),
      });
    }

    // Get agreements with follow-up dates
    const followUpScheduled = agreements.some(a => a.followUpAt !== null);

    successResponse(res, {
      resolved: true,
      resolvedAt: now.toISOString(),
      agreements: agreements.map(a => ({
        id: a.id,
        description: a.description,
        type: a.type,
        status: a.status,
        // An agreement row is created at the moment all parties agreed
        agreedAt: a.createdAt.toISOString(),
        followUpDate: a.followUpAt?.toISOString() ?? null,
      })),
      followUpScheduled,
    });
  } catch (error) {
    logger.error('[resolveSession] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to resolve session', 500);
  }
}

// ============================================================================
// Stage Advancement
// ============================================================================

/**
 * Advance to the next stage
 * POST /sessions/:id/stages/advance
 *
 * Target shape (TS-9): there is no stage row to complete or create. A stage
 * is complete when its terminal milestone is reached (stage shim), and the
 * next stage is current from that instant — so this endpoint writes nothing
 * and never reports `advanced: true` (fix round 1: it reported it for any
 * stage > 0, and fired partner.advanced on every call). It answers with the
 * participant's current stage and that stage's unreached required milestones.
 * No mobile screen calls it (useAdvanceStage is exported, unused).
 */
export async function advanceStage(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    const state = (await loadStageStates([participant])).get(participant);
    const current = progressDTO(state, { milestones: 'own' });
    const currentStage = current.stage;

    // Check session status allows advancement (ACTIVE; the creator from
    // stage 0 while INVITED).
    if (session.status !== 'ACTIVE') {
      const creatorAtStart =
        session.status === 'INVITED' && currentStage <= 1 && (await isSessionCreator(sessionId, user.id));
      if (!creatorAtStart) {
        errorResponse(
          res,
          ErrorCode.SESSION_NOT_ACTIVE,
          `Cannot advance stage: session status is ${session.status}`,
          400,
        );
        return;
      }
    }

    // Nothing changes here, so nothing is reported as advanced and no
    // partner.advanced event is sent (the milestone writers are where a stage
    // changes). The current stage's unreached milestones say what is missing.
    successResponse(res, {
      advanced: false,
      newStage: currentStage,
      newStatus: current.status,
      advancedAt: null,
      blockedReason: 'GATES_NOT_SATISFIED',
      unreachedMilestones: unreachedStageMilestones(currentStage, state?.milestones ?? [], {
        invitationPending: state?.invitationPending ?? false,
      }),
    });
  } catch (error) {
    logger.error('[advanceStage] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to advance stage', 500);
  }
}

// ============================================================================
// Invitation Message Endpoints
// ============================================================================

/**
 * Get invitation details for a session
 * GET /sessions/:id/invitation
 */
export async function getInvitation(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    // The session's latest invitation (both inviter and invitee may see it; invitee_name is omitted — H1)
    const invitation = await prisma.invitation.findFirst({
      where: { sessionId },
      orderBy: { createdAt: 'desc' },
    });
    if (!invitation) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Invitation not found', 404);
      return;
    }

    const claimant = await invitationClaimantFor(invitation, participant.userId);
    const isInviter = invitation.invitedByUserId === participant.userId;
    // The inviter's own name for the invitee — possibly a private nickname — is theirs alone (work-k5fk.38 H1): read
    // through app.invitee_names_i_sent, and never returned to anyone else (the accepted invitee included).
    const name = isInviter
      ? ((await inviteeNamesISent({ sessionIds: [sessionId] })).find(r => r.invitationId === invitation.id)
          ?.inviteeName ?? null)
      : null;
    successResponse(res, {
      invitation: {
        id: invitation.id,
        name,
        messageConfirmed: invitation.messageConfirmedAt !== null,
        messageConfirmedAt: invitation.messageConfirmedAt?.toISOString() ?? null,
        acceptedAt: invitation.acceptedAt?.toISOString() ?? null,
        // work-k5fk.10.8: the inviter sees who opened it first (its invitee), until they are seated
        ...(claimant ? { claimedBy: claimant } : {}),
        status: invitation.status,
        expiresAt: invitation.expiresAt.toISOString(),
        isInviter: invitation.invitedByUserId === participant.userId,
        topicFrame: session.topicFrame ?? null,
        topicFrameConfirmedAt: session.topicFrameConfirmedAt?.toISOString() ?? null,
      },
    });
  } catch (error) {
    logger.error('[getInvitation] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get invitation', 500);
  }
}

/**
 * Confirm invitation message (ready to share)
 * POST /sessions/:id/invitation/confirm
 *
 * Target shape (TS-9): the inviter reaches `compact_signed` (self-assertable,
 * app connection) and `invitation_sent` (a system fact, job connection) — the
 * old `{ compactSigned, invitationSent }` gates of the completed stage-0 row —
 * which moves them to stage 1 in the stage shim. Session status moves to
 * INVITED through app.session_set_status. The transition message is written
 * into the inviter's conversation through the job connection.
 */
export async function confirmInvitationMessage(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    const session = participant ? await prisma.session.findUnique({ where: { id: sessionId } }) : null;
    if (!participant || !session) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }

    // The invitation this participant sent
    const invitation = await prisma.invitation.findFirst({
      where: { sessionId, invitedByUserId: participant.userId },
      orderBy: { createdAt: 'desc' },
    });
    if (!invitation) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Invitation not found', 404);
      return;
    }

    // Idempotent short-circuit: only when the message is confirmed AND the
    // inviter already sent it (invitation_sent). message_confirmed_at alone is
    // not enough: confirmTopicFrame sets it eagerly so the partner can accept
    // the link before the inviter closes the share modal.
    const milestones = (await loadMilestones([participant])).get(participant) ?? [];
    if (invitation.messageConfirmedAt && milestones.some(m => m.key === 'invitation_sent')) {
      successResponse(res, {
        confirmed: true,
        invitation: {
          id: invitation.id,
          messageConfirmed: true,
          messageConfirmedAt: invitation.messageConfirmedAt.toISOString(),
          topicFrame: session.topicFrame ?? null,
        },
      });
      return;
    }

    if (!session.topicFrame || !session.topicFrameConfirmedAt) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Topic frame must be confirmed before sharing invitation', 400);
      return;
    }

    const now = new Date();

    // Confirm — only the message_confirmed_at timestamp.
    const updatedInvitation = await prisma.invitation.update({
      where: { id: invitation.id },
      data: { messageConfirmedAt: invitation.messageConfirmedAt ?? now },
    });

    // Session → INVITED (ready for partner to accept), through its only writer.
    // Acceptable now: a follow-up session's addressed invitation is delivered to its partner — only by the call that
    // moved the session (work-k5fk.38 G12.1).
    if (await markSessionInvited(sessionId)) await deliverAddressedInvitation(sessionId, user.id);

    // Stage 0 complete: compact signed (if not yet) and invitation sent.
    await reachMilestone(participant, 'compact_signed', now);
    await reachMilestone(participant, 'invitation_sent', now);

    // Proactive transition message from the AI, from this participant's own
    // conversation (summary-aware: only messages after the summary boundary).
    const existingSummary = await getSessionSummary(sessionId, user.id);
    const summaryBoundary = existingSummary?.summary.newestMessageAt;
    const historyLimit = summaryBoundary ? 30 : 20;
    const conversationId = participant.mainConversationId;
    const historyDesc = conversationId
      ? await listConversationMessages({
          conversationId,
          limit: historyLimit - 1,
          order: 'desc',
          newerThan: summaryBoundary,
        })
      : [];
    const history = historyDesc.slice().reverse();

    // Get partner name for context
    // The inviter's own name for the invitee (work-k5fk.38 H1: read through app.invitee_names_i_sent)
    const partnerName =
      (await inviteeNamesISent({ sessionIds: [sessionId] })).find(r => r.invitationId === invitation.id)?.inviteeName ||
      undefined;

    // Generate turnId for this user action - used for cost attribution
    // Includes userId to differentiate between users in the same session
    const turnId = `${sessionId}-${user.id}-invitation-confirm`;
    // Update request context so all downstream code can access this turnId
    updateContext({ turnId, sessionId, userId: user.id, seated: true });

    // Build AI context for transition
    const aiContext: FullAIContext = {
      sessionId,
      userId: user.id,
      turnId,
      userName: user.name || 'there',
      partnerName,
      stage: 1,
      turnCount: 0, // Starting fresh in Stage 1
      emotionalIntensity: 5,
      sessionDurationMinutes: 0,
      isFirstTurnInSession: false,
      isInvitationPhase: false,
      isStageTransition: true,
      previousStage: 0,
      topicFrame: session.topicFrameConfirmedAt ? session.topicFrame : undefined,
    };

    // Notify session that invitation was confirmed
    await publishSessionEvent(sessionId, 'invitation.confirmed', {
      confirmedBy: user.id,
      triggeredByUserId: user.id,
      timestamp: new Date().toISOString(),
    });

    // Return HTTP response IMMEDIATELY — don't block on AI generation.
    // The transition message will arrive via Ably (message.ai_response event).
    successResponse(res, {
      confirmed: true,
      invitation: {
        id: updatedInvitation.id,
        messageConfirmed: updatedInvitation.messageConfirmedAt !== null,
        messageConfirmedAt: updatedInvitation.messageConfirmedAt?.toISOString() ?? null,
        topicFrame: session.topicFrame,
      },
      advancedToStage: 1,
    });

    // Generate transition message in background (fire-and-forget)
    (async () => {
      try {
        const historyWithTrigger = [
          // AI-3: a partner's delivered item is quoted, in the user role (model-history.ts)
          ...toModelTurns(history, user.id),
          { role: 'user' as const, content: '[I just sent the invitation and am ready to continue.]' },
        ];

        const orchestratorResult = await getOrchestratedResponse(historyWithTrigger, aiContext);
        if (!conversationId) throw new Error(`Participant (${sessionId}, ${user.id}) has no MAIN conversation`);

        const aiMessage = await createFacilitatorMessage({
          conversationId,
          content: orchestratorResult.response,
        });

        logger.info('[confirmInvitationMessage] Generated transition message:', aiMessage.id);

        // Deliver via Ably so the mobile client picks it up
        await publishMessageAIResponse(sessionId, user.id, {
          id: aiMessage.id,
          seq: aiMessage.seq,
          sessionId,
          senderId: null,
          role: MessageRole.AI,
          content: aiMessage.content,
          stage: Stage.WITNESS,
          timestamp: aiMessage.createdAt.toISOString(),
        });

        // Summarize and embed (non-blocking)
        updateSessionSummary(sessionId, user.id, turnId)
          .then(() => embedSessionContent(sessionId, user.id, turnId))
          .catch((err: unknown) => logger.warn('[confirmInvitationMessage] Failed to update summary/embedding:', err));
      } catch (err) {
        logger.error('[confirmInvitationMessage] Failed to generate transition message:', err);
        // Notify client of the error so they can retry
        await publishMessageError(sessionId, user.id, '', 'Failed to generate transition message', true).catch(
          () => {},
        );
      }
    })();
  } catch (error) {
    logger.error('[confirmInvitationMessage] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to confirm invitation message', 500);
  }
}

// ============================================================================
// Session Read State
// ============================================================================

/**
 * Mark session as viewed
 * POST /sessions/:id/viewed
 *
 * Updates lastViewedAt and optionally the seen message (body lastSeenSeq) on the participant's
 * conversation_read_state (target shape, TS-9). This is called when the user
 * opens/views a session to mark it as "read".
 */
export async function markSessionViewed(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    if (!participant) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }
    const { lastSeenSeq } = (req.body ?? {}) as { lastSeenSeq?: unknown };

    const now = new Date();

    // work-k5fk.4: the seen message is (the caller's MAIN conversation, lastSeenSeq),
    // pinned by conversation_read_state's key to a message of the caller's session.
    // Only a message that exists there is kept; any other value (absent, not a
    // positive integer, no such line) reads as null, as a non-message chat-item id did.
    const conversationId = participant.mainConversationId;
    const seen =
      conversationId &&
      Number.isInteger(lastSeenSeq) &&
      (lastSeenSeq as number) >= 1 &&
      (lastSeenSeq as number) <= 2147483647
        ? await prisma.message.findUnique({
            where: { conversationId_seq: { conversationId, seq: lastSeenSeq as number } },
            select: { conversationId: true, seq: true },
          })
        : null;
    const seenColumns = { lastSeenConversationId: seen?.conversationId ?? null, lastSeenSeq: seen?.seq ?? null };

    const readState = await prisma.conversationReadState.upsert({
      where: { sessionId_userId: seatOf(participant) },
      update: { lastViewedAt: now, lastActiveAt: now, ...seenColumns },
      create: {
        ...seatOf(participant),
        lastViewedAt: now,
        lastActiveAt: now,
        ...seenColumns,
      },
    });

    // Notify partner that this user viewed the session (for delivery status updates)
    // Fire-and-forget - don't block the response. R36 / work-t4zp: the session
    // channel reaches every participant's device, so it carries presence only —
    // never a status DTO (each holds its owner's own round). The co-participants,
    // whose delivered content this view may have marked seen, get an addressed,
    // content-free status ping and refetch their own status over the API.
    // M3 (API-4): with "Show activity status" off, nothing goes out. The event's
    // arrival was itself the view's timestamp, and so is the ping's (it fires on
    // every view); the partner's "Seen" line catches up on their next status read.
    (async () => {
      try {
        if (!(await getShowActivityStatus(user.id))) return;
        await publishSessionEvent(
          sessionId,
          'partner.session_viewed',
          {
            viewedAt: now.toISOString(),
            activeAt: now.toISOString(),
            presenceVisible: true,
          },
          user.id,
        );
        await pingCoParticipants(participant);
      } catch (err) {
        logger.error('[markSessionViewed] Failed to publish session_viewed event:', err);
      }
    })();

    successResponse(res, {
      success: true,
      lastViewedAt: readState.lastViewedAt?.toISOString() ?? now.toISOString(),
      lastSeenChatItemId: lastSeenMessageIdOf(readState),
    });
  } catch (error) {
    logger.error('[markSessionViewed] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to mark session as viewed', 500);
  }
}

/**
 * An addressed, content-free status ping to each present human co-participant
 * (R36): their client invalidates and refetches its own empathy status, whose
 * delivery stamps this participant's view may just have moved to SEEN.
 */
async function pingCoParticipants(seat: Seat): Promise<void> {
  for (const co of await getCoParticipants(seat)) {
    if (co.kind === 'human' && !co.leftAt) await pingStage2Refresh(seat.sessionId, co.userId);
  }
}

/**
 * Mark a received shared frame as viewed (work-2doq)
 * POST /sessions/:id/shared-context-viewed  { messageId }
 *
 * Mobile posts this when the recipient's chat actually shows the inline
 * "Context from X" / "Feedback from X" frame on screen. It advances the
 * caller's own conversation_read_state.last_viewed_share_tab_at (the column
 * name predates the removal of the Share tab), which drives the sender's
 * "Seen" line, the caller's hasUnviewedSharedContext and their unviewed
 * context_received actions. Only a frame delivered INTO the caller's own
 * conversation by someone else is accepted; anything else is 404. Idempotent
 * and monotonic (services/shared-context-view.ts): a frame already covered
 * writes and publishes nothing.
 */
export async function markSharedContextViewedHandler(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const sessionId = req.params.id;
    const participant = req.participant;
    if (!participant) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
      return;
    }
    const messageId = (req.body as { messageId?: unknown } | undefined)?.messageId;
    if (!parseMessageId(messageId)) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'messageId must be a message id', 400);
      return;
    }

    const now = new Date();
    const result = await markSharedContextViewed(participant, messageId as string, now);
    if (result.status === 'not_found') {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Shared context not found', 404);
      return;
    }

    // Only a view that moved the instant can change the sender's status.
    // Fire-and-forget: presence only on the session channel (the event keeps
    // its Share-tab-era name), and an addressed content-free status ping to
    // the co-participants, whose client refetches its own empathy status and
    // so sees "Seen" (R36 / work-t4zp).
    // M3 (API-4): with "Show activity status" off the presence event is not
    // sent at all; the ping still goes, since this view changed a read
    // receipt the sender's "Seen" line shows.
    if (result.advanced) {
      (async () => {
        try {
          if (await getShowActivityStatus(user.id)) {
            await publishSessionEvent(
              sessionId,
              'partner.share_tab_viewed',
              {
                viewedAt: now.toISOString(),
                activeAt: now.toISOString(),
                presenceVisible: true,
              },
              user.id,
            );
          }
          await pingCoParticipants(participant);
        } catch (err) {
          logger.error('[markSharedContextViewed] Failed to publish share_tab_viewed event:', err);
        }
      })();
    }

    const body: MarkSharedContextViewedResponse = {
      success: true,
      advanced: result.advanced,
      lastViewedSharedContextAt: result.lastViewedShareTabAt.toISOString(),
    };
    successResponse(res, body);
  } catch (error) {
    logger.error('[markSharedContextViewed] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to mark shared context as viewed', 500);
  }
}

/**
 * Get count of sessions with unread content
 * GET /sessions/unread-count
 *
 * The number of the caller's live, unarchived sessions whose MAIN conversation
 * has messages after their last view that they did not send
 * (`v_conversation_unread`, target shape). Used for the Sessions tab badge.
 */
export async function getUnreadSessionCount(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
      return;
    }

    const rows = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n
      FROM v_conversation_unread u
      JOIN participant p ON p.session_id = u.session_id AND p.user_id = u.user_id
      JOIN session s ON s.id = p.session_id
      WHERE p.user_id = ${user.id}::uuid AND p.left_at IS NULL
        AND s.status IN ('ACTIVE', 'INVITED', 'CREATED')
        AND u.unread_count > 0`;

    successResponse(res, { count: Number(rows[0]?.n ?? 0) });
  } catch (error) {
    logger.error('[getUnreadSessionCount] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get unread count', 500);
  }
}
