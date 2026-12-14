/**
 * Stage 2 Controller
 *
 * Handles the Perspective Stretch / Empathy stage endpoints:
 * - POST /sessions/:id/empathy/draft - Save empathy draft
 * - GET /sessions/:id/empathy/draft - Get current draft
 * - POST /sessions/:id/empathy/consent - Consent to share
 * - GET /sessions/:id/empathy/partner - Get partner's empathy
 * - POST /sessions/:id/empathy/validate - Validate partner's empathy
 *
 * Target shape (TS-10; spec §1.2, §6 "Empathy & reconciler"): see
 * services/empathy-store.ts for the rules — immutable rounds, every status
 * move through app.empathy_set_status (the caller's own on the app
 * connection, the reconciler's and the reveal on the job connection), the
 * waiting state from v_empathy_direction_status, drafts in `draft`, the
 * subject's verdict in `empathy_review` (feedback only on explicit send).
 */

import { Request, Response } from 'express';
import { pendingInviteeNames } from '../services/contacts';
import { logger } from '../lib/logger';
import { errorClass } from '../types/turn-trace';
import { prisma } from '../lib/prisma';
import {
  EmpathyStatus,
  saveEmpathyDraftRequestSchema,
  editPreJoinDraftFirstRequestSchema,
  consentToShareRequestSchema,
  validateEmpathyRequestSchema,
  skipRefinementRequestSchema,
  saveValidationFeedbackDraftRequestSchema,
  refineValidationFeedbackRequestSchema,
} from '@meet-without-fear/shared';
import { notifyPartner, publishSessionEvent } from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { getPgSqlState } from '../middleware/errors';
import { getModelCompletion, getSonnetResponse, BrainActivityCallType } from '../lib/bedrock';
import { extractJsonFromResponse } from '../utils/json-extractor';
import { embedSessionContent } from '../services/embedding';
import { updateSessionSummary } from '../services/conversation-summarizer';
import {
  runReconciler,
  getShareSuggestionForUser,
  respondToShareSuggestion as reconcilerRespondToShareSuggestion,
  ShownSuggestionChangedError,
  SUGGESTION_FINGERPRINT_PATTERN,
  getSharedContextForGuesser,
  generateShareSuggestion,
  hasContextAlreadyBeenShared,
  generateValidationFeedbackReflection,
  persistAnalysis,
  supersedeCurrentResult,
} from '../services/reconciler';
import { generateAbstractGuidance, getWitnessingContent } from '../services/reconciler/analysis';
import { GUIDANCE_AREA_PHRASES, guidancePhrases } from '../services/reconciler/guidance-phrases';
import { isSessionCreator } from '../utils/session';
import { updateContext } from '../lib/request-context';
import { routeModel, scoreAmbiguity } from '../services/model-router';
import { transition } from '../services/empathy-state-machine';
import { cleanVisibleAIText } from '../utils/visible-text';
import { reachMilestone } from '../services/milestone-writer';
import { loadCurrentStages } from '../services/stage-shim';
import { aiNote, deliver, messageDTO, ownStatementCopy, validatedWaitNote } from '../services/empathy-messages';
import {
  currentAttempt,
  directionOf,
  directionStatuses,
  findDraft,
  grantedSubmissionConsent,
  grantSubmissionConsent,
  jobMoveIfUnchanged,
  markAttemptDelivery,
  partyOf,
  recordReview,
  resubmitAttempt,
  revealedAttemptAbout,
  reviewOf,
  departedCounterpart,
  sessionParties,
  setAttemptStatus,
  submitAttempt,
  upsertDraft,
  deleteEmpathyDraft,
  openInvitationOf,
  currentGuidance,
  type EmpathySubject,
  type AttemptRow,
  type SessionParty,
  type TargetEmpathyStatus,
} from '../services/empathy-store';
import { attemptDTO } from '../services/empathy-status';
import { saveEmpathyDraft } from '../services/empathy-draft-save';
import {
  deriveAwaitingRevision,
  openPreJoinDraftRevision,
  recoverStaleOpenerForRead,
} from '../services/prejoin-edit-opener';
import { getPartnerParticipant, type Seat } from '../services/participant-resolver';
import { withMessageId } from '../services/message-store';
import { PARTNER_CONTENT_RULE, promptName, quotePartnerContent } from '../services/input-sanitizer';

/** app.deliver_message's refusal of a second VALIDATION_FEEDBACK for the same round (trailer.sql). */
const FEEDBACK_ALREADY_DELIVERED_SQLSTATE = 'MWE01';
const FEEDBACK_ALREADY_SENT_MESSAGE = 'Feedback on this empathy statement was already sent';
/** validateEmpathy: this round's feedback was already sent (found under the attempt's lock); rolls the send back. */
class FeedbackAlreadySent extends Error {}

// ============================================================================
// Helpers
// ============================================================================

interface Stage2Caller {
  userId: string;
  sessionId: string;
  /** The caller's participant key: (sessionId, userId). */
  seat: Seat;
  me: SessionParty;
  partner: SessionParty | null;
  /**
   * TS-12 (R5): for READS only — the present partner, or else the one departed
   * human co-participant (the tombstone), whose delivered rows stay readable.
   */
  counterpart: SessionParty | null;
  parties: SessionParty[];
}

/**
 * The caller's participant and the partner (the one other present human), from
 * `req.participant` (resolved once by requireSessionAccess, TS-9). Answers 404
 * itself when the caller is not a participant.
 */
async function stage2Caller(req: Request, res: Response): Promise<Stage2Caller | null> {
  const user = req.user;
  if (!user) {
    errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
    return null;
  }
  const sessionId = req.params.id;
  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId: user.id });
  if (!me) {
    errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
    return null;
  }
  const seat: Seat = { sessionId, userId: me.userId };
  const others = parties.filter(p => p.userId !== me.userId);
  const partner = others.length === 1 ? others[0] : null;
  const counterpart = partner ?? (others.length === 0 ? await departedCounterpart(seat) : null);
  return { userId: user.id, sessionId, seat, me, partner, counterpart, parties };
}

/** ACTIVE for everyone; INVITED for the session's creator only (as before). */
async function sessionAllowsStage2(sessionId: string, userId: string, res: Response): Promise<boolean> {
  const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { status: true } });
  if (!session) {
    errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
    return false;
  }
  if (session.status === 'ACTIVE') return true;
  if (session.status === 'INVITED' && (await isSessionCreator(sessionId, userId))) return true;
  errorResponse(res, 'SESSION_NOT_ACTIVE', 'Session is not active', 400);
  return false;
}

/**
 * The subject of the caller's EMPATHY draft for reads and deletes: the present
 * partner, else the caller's open (not accepted) invitation (work-99k2), else
 * none. Writes go through saveEmpathyDraft, which resolves it under a lock.
 */
async function empathySubjectOf(caller: Stage2Caller): Promise<EmpathySubject | null> {
  if (caller.partner) return { aboutUserId: caller.partner.userId };
  if (caller.parties.length !== 1) return null;
  const invitation = await openInvitationOf(caller.seat);
  return invitation ? { invitationId: invitation.id } : null;
}

async function stageOf(seat: Seat): Promise<number> {
  return (await loadCurrentStages([seat])).get(seat)?.stage ?? 0;
}

// ============================================================================
// Helper: Trigger Reconciler and Update Statuses (symmetric path)
// ============================================================================

/**
 * Runs the reconciler for both directions and moves each still-HELD current
 * round to READY or AWAITING_SHARING (job, status-version guarded). Called when
 * both participants have submitted. A direction the asymmetric reconciler
 * already processed (not HELD) keeps its status.
 */
async function triggerReconcilerAndUpdateStatuses(sessionId: string): Promise<void> {
  try {
    const result = await runReconciler(sessionId);
    if (!result.bothCompleted) {
      logger.warn(`[triggerReconcilerAndUpdateStatuses] Reconciler incomplete: ${result.blockingReason}`);
      return;
    }

    const statuses: Record<string, TargetEmpathyStatus | null> = {};
    for (const d of result.directions) {
      if (!d) continue;
      if (d.data.status !== 'HELD') {
        statuses[d.guesser.id] = d.data.status as TargetEmpathyStatus;
        logger.info('[triggerReconcilerAndUpdateStatuses] Direction already processed; status kept', {
          status: d.data.status,
        });
        continue;
      }
      const rec = d.result.recommendation;
      const hasSignificantGaps =
        rec.action === 'OFFER_SHARING' || (rec.action === 'OFFER_OPTIONAL' && !!rec.suggestedShareFocus);
      const alreadyShared =
        hasSignificantGaps && (await hasContextAlreadyBeenShared(sessionId, d.guesser.id, d.subject.id));
      const next: TargetEmpathyStatus = hasSignificantGaps && !alreadyShared ? 'AWAITING_SHARING' : 'READY';

      if (next === 'AWAITING_SHARING') {
        const witnessing = await getWitnessingContent(sessionId, d.subject.id);
        await generateShareSuggestion(sessionId, d.guesser, d.subject, d.result, witnessing, {
          attemptId: d.data.attemptId,
          storedResultId: d.result.storedResultId,
          fresh: !!d.result.fresh,
        });
      } else if (d.result.fresh) {
        await persistAnalysis({
          attemptId: d.data.attemptId,
          sessionId,
          authorUserId: d.guesser.id,
          subjectUserId: d.subject.id,
          result: d.result,
          guidance: d.result.abstractGuidance ?? generateAbstractGuidance(d.result),
        });
      }

      const moved = await jobMoveIfUnchanged(d.data.attemptId, d.data.statusVersion, next);
      statuses[d.guesser.id] = moved ? next : null;
      logger.info(`[triggerReconcilerAndUpdateStatuses] Direction → ${next}`, {
        moved,
        alignment: d.result.alignment.score,
        gaps: d.result.gaps.severity,
      });

      if (moved && next === 'AWAITING_SHARING' && d.subject.id) {
        // Session channel, content-free (I1/R36): the author's device is on
        // this channel too. Mobile handles this event only on the session
        // channel and refetches the subject's status and offer itself.
        await notifyPartner(sessionId, d.subject.id, 'empathy.share_suggestion', {
          forUserId: d.subject.id,
          guesserName: 'your partner',
          triggeredByUserId: d.subject.id,
        });
      }
    }

    // One addressed, content-free ping per participant (I1/R36). The old
    // broadcast carried both users' full status DTOs, each holding that user's
    // unrevealed round. `statuses` is direction status, which both may read.
    for (const p of await sessionParties(sessionId)) {
      await publishSessionEvent(sessionId, 'empathy.status_updated', {
        stage: 2,
        statuses: statuses as Record<string, EmpathyStatus | null>,
        forUserId: p.userId,
      });
    }

    const { checkAndRevealBothIfReady } = await import('../services/reconciler');
    await checkAndRevealBothIfReady(sessionId);
  } catch (error) {
    logger.error('[triggerReconcilerAndUpdateStatuses] Error:', error);
    throw error;
  }
}

// ============================================================================
// Controllers
// ============================================================================

/**
 * Save or update empathy draft
 * POST /sessions/:id/empathy/draft
 */
export async function saveDraft(req: Request, res: Response): Promise<void> {
  try {
    const parseResult = saveEmpathyDraftRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    const { content, readyToShare, resolvePreJoinReview } = parseResult.data;

    const caller = await stage2Caller(req, res);
    if (!caller) return;
    if (!(await sessionAllowsStage2(caller.sessionId, caller.userId, res))) return;

    const currentStage = await stageOf(caller.seat);
    if (currentStage !== 2) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot save empathy draft: you are in stage ${currentStage}, but stage 2 is required`,
        400,
      );
      return;
    }
    // spec §1.1 draft: an EMPATHY draft is about the partner, or — before they
    // have joined — about the open invitation (work-99k2: A's draft is kept
    // from the moment they write it; consent waits for the join). A pending
    // pre-join review is ended only by the author's explicit choice.
    const result = await saveEmpathyDraft({
      seat: caller.seat,
      content,
      readyToShare,
      resolvePreJoinReview,
    });
    if (result.status === 'no_subject') {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        'Cannot save empathy draft: there is no partner or pending invitation',
        400,
      );
      return;
    }

    successResponse(res, {
      draftId: result.draft.id,
      savedAt: result.draft.updatedAt.toISOString(),
      readyToShare: result.draft.readyToShare,
      // work-99k2: the write was skipped — the pre-join draft awaits its author's review.
      ...(result.status === 'review_pending' ? { preJoinReviewPending: true } : {}),
    });
  } catch (error) {
    logger.error('[saveDraft] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to save draft', 500);
  }
}

/**
 * Get current empathy draft
 * GET /sessions/:id/empathy/draft
 */
export async function getDraft(req: Request, res: Response): Promise<void> {
  try {
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { me, seat, sessionId, counterpart: partner } = caller;

    // work-99k2: with no partner yet, the draft is held against the pending
    // invitation; it cannot be consented to until the partner joins.
    const pendingInvitation = !partner && caller.parties.length === 1 ? await openInvitationOf(seat) : null;
    const draft = partner
      ? await findDraft({ seat, kind: 'EMPATHY', aboutUserId: partner.userId })
      : pendingInvitation
        ? await findDraft({ seat, kind: 'EMPATHY', invitationId: pendingInvitation.id })
        : null;
    const alreadyConsented = partner ? await grantedSubmissionConsent(sessionId, me.userId, partner.userId) : false;
    const myAttempt = partner ? await currentAttempt(sessionId, me.userId, partner.userId) : null;
    const isRefining = myAttempt?.status === 'REFINING';

    const canConsent = !!(caller.partner && draft && draft.readyToShare && (!alreadyConsented || isRefining));

    // A draft last written before the partner joined, never sent: the author
    // reviews it before anything is shared (send as is / edit first / set
    // aside). Derived, not flagged: the re-point at accept keeps updated_at
    // (repointInvitationDrafts); while it is pending, saveEmpathyDraft skips
    // every write but the author's explicit choice, so only that (or a
    // submitted round, or setting it aside) ends it.
    const preJoinReview =
      caller.partner && draft && !myAttempt && draft.updatedAt < caller.partner.joinedAt
        ? { writtenAt: draft.updatedAt.toISOString(), partnerJoinedAt: caller.partner.joinedAt.toISOString() }
        : null;

    // work-9309: reopened by Edit first, the AI's proposal not yet made — the
    // old draft's Review/Share panel stays hidden (owner decision 2026-11-09).
    const awaitingRevision = deriveAwaitingRevision({ reopenedAt: draft?.reopenedAt, roundSubmitted: !!myAttempt });
    // A reopen whose opener was lost (the process died mid-generation) gets the
    // template once it is older than the generation could take (at most once).
    if (awaitingRevision && draft && caller.partner) {
      await recoverStaleOpenerForRead({
        sessionId: caller.sessionId,
        userId: caller.userId,
        conversationId: me.mainConversationId,
        partnerName: await reopenPartnerName(caller),
        draft,
      });
    }

    successResponse(res, {
      draft: draft
        ? {
            id: draft.id,
            content: draft.content,
            readyToShare: draft.readyToShare,
            version: draft.version,
            updatedAt: draft.updatedAt.toISOString(),
          }
        : null,
      canConsent,
      alreadyConsented,
      awaitingPartner: !!pendingInvitation,
      preJoinReview,
      awaitingRevision,
    });
  } catch (error) {
    logger.error('[getDraft] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get draft', 500);
  }
}

/**
 * Set the empathy draft aside (discard it) — work-99k2's review after the
 * join, "start over from where you are now". Never touches a submitted round.
 * DELETE /sessions/:id/empathy/draft
 */
export async function deleteDraft(req: Request, res: Response): Promise<void> {
  try {
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    if (!(await sessionAllowsStage2(caller.sessionId, caller.userId, res))) return;
    const currentStage = await stageOf(caller.seat);
    if (currentStage !== 2) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot set the empathy draft aside: you are in stage ${currentStage}, but stage 2 is required`,
        400,
      );
      return;
    }
    // A draft already consented to (a submitted round) is not set aside here.
    if (caller.partner && (await currentAttempt(caller.sessionId, caller.userId, caller.partner.userId))) {
      errorResponse(res, 'CONFLICT', 'Cannot set aside an empathy statement that has already been shared', 409);
      return;
    }
    const subject = await empathySubjectOf(caller);
    const deleted = subject ? await deleteEmpathyDraft(caller.seat, subject) : false;
    successResponse(res, { deleted });
  } catch (error) {
    logger.error('[deleteDraft] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to set the draft aside', 500);
  }
}

/**
 * "Edit first" in the review of a pre-join draft (work-9309): ends the review
 * (the draft kept as written) and the AI opens the revision conversation in
 * the caller's own chat, generated in the background (202). At most one
 * opener: only the call that ends a pending review schedules it; a later call
 * gets `resolved: true` and the existing opener while the reopen is in effect,
 * else `resolved: false` — and never writes one.
 * POST /sessions/:id/empathy/draft/edit-first
 */
export async function editPreJoinDraftFirst(req: Request, res: Response): Promise<void> {
  try {
    const parseResult = editPreJoinDraftFirstRequestSchema.safeParse(req.body ?? {});
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    if (!(await sessionAllowsStage2(caller.sessionId, caller.userId, res))) return;
    const currentStage = await stageOf(caller.seat);
    if (currentStage !== 2) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot edit the empathy draft: you are in stage ${currentStage}, but stage 2 is required`,
        400,
      );
      return;
    }
    if (!caller.partner || !caller.me.mainConversationId) {
      successResponse(res, { resolved: false, opener: null, reopenedAt: null });
      return;
    }

    const [partnerName, session] = await Promise.all([
      reopenPartnerName(caller),
      prisma.session.findUnique({
        where: { id: caller.sessionId },
        select: { topicFrame: true, topicFrameConfirmedAt: true },
      }),
    ]);
    updateContext({
      turnId: `${caller.sessionId}-${caller.userId}-prejoin-edit-first`,
      sessionId: caller.sessionId,
      userId: caller.userId,
      seated: true,
    });
    const result = await openPreJoinDraftRevision({
      sessionId: caller.sessionId,
      userId: caller.userId,
      userName: req.user?.name || caller.me.name || 'there',
      mainConversationId: caller.me.mainConversationId,
      partnerName,
      topicFrame: session?.topicFrameConfirmedAt ? session.topicFrame : undefined,
      timeZone: parseResult.data.timeZone,
    });
    // 202 while the opener is generated in the background (it arrives via
    // Ably / the client's refetch: the first AI message at or after
    // `reopenedAt`); 200 otherwise.
    const { resolved, opener, reopenedAt } = result;
    const accepted = 'generation' in result && !!result.generation;
    successResponse(res, { resolved, opener, reopenedAt }, accepted ? 202 : 200);
  } catch (error) {
    logger.error('[editPreJoinDraftFirst] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to open the draft for editing', 500);
  }
}

/**
 * The partner's name as the opener says it (work-9309): their participant
 * display name, else their name, else the name the author invited them by.
 */
async function reopenPartnerName(caller: Stage2Caller): Promise<string | undefined> {
  const [partner, invitee] = await Promise.all([
    getPartnerParticipant(caller.seat),
    // The caller's own invitation's name for the partner (work-k5fk.38 H1: the inviter's alone)
    pendingInviteeNames([caller.sessionId], caller.userId),
  ]);
  return partner?.displayName || caller.partner?.name || invitee.get(caller.sessionId) || undefined;
}

/** The caller's own newest EMPATHY_STATEMENT copy, as the consent response's empathyMessage. */
async function ownStatementMessage(me: SessionParty) {
  if (!me.mainConversationId) return null;
  return prisma.message
    .findFirst({
      where: { conversationId: me.mainConversationId, kind: 'EMPATHY_STATEMENT', senderUserId: me.userId },
      orderBy: { seq: 'desc' },
      select: { conversationId: true, seq: true, content: true, createdAt: true },
    })
    .then(m => (m ? withMessageId(m) : null));
}

/**
 * Consent to share empathy with partner
 * POST /sessions/:id/empathy/consent
 *
 * Inserts round 1 of the caller's direction (HELD) with its submission
 * consent, the caller's own statement copy, and the `empathy_submitted`
 * milestone. When the partner's direction is already submitted the reconciler
 * runs for both (in the background); the response then reports the display
 * status ANALYZING ("both submitted, the review is running" — the target has
 * no ANALYZING row status; ruling R32).
 */
export async function consentToShare(req: Request, res: Response): Promise<void> {
  try {
    // FN-1 / APIB-4: only `consent: true` submits. A `false` is refused here, before anything is read or written
    // (it used to store the round with a DENIED consent and run the reconciler on it).
    const parseResult = consentToShareRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      const declined = (req.body as { consent?: unknown } | undefined)?.consent === false;
      errorResponse(
        res,
        'VALIDATION_ERROR',
        declined
          ? 'consent must be true: declining to share does not submit the statement, so there is nothing to send'
          : 'Invalid request body',
        400,
        parseResult.error.issues,
      );
      return;
    }
    const consent = parseResult.data.consent;

    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, me, seat, partner, userId } = caller;
    if (!(await sessionAllowsStage2(sessionId, userId, res))) return;

    const currentStage = await stageOf(seat);
    if (currentStage !== 2) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot consent to share: you are in stage ${currentStage}, but stage 2 is required`,
        400,
      );
      return;
    }
    if (!partner) {
      errorResponse(res, 'VALIDATION_ERROR', 'Cannot share an empathy statement before your partner has joined', 400);
      return;
    }

    const draft = await findDraft({ seat, kind: 'EMPATHY', aboutUserId: partner.userId });
    if (!draft || !draft.readyToShare) {
      errorResponse(res, 'VALIDATION_ERROR', 'Draft must be marked as ready to share before consenting', 400);
      return;
    }

    const partnerSubmitted = async () => !!directionOf(await directionStatuses(sessionId), partner.userId, me.userId);

    const respondWithExistingAttempt = async (existing: AttemptRow) => {
      const [partnerHas, message] = await Promise.all([partnerSubmitted(), ownStatementMessage(me)]);
      successResponse(res, {
        consented: true,
        consentedAt: existing.submittedAt.toISOString(),
        partnerConsented: partnerHas,
        canReveal: partnerHas && consent,
        status: existing.status,
        empathyMessage: {
          id: message?.id ?? existing.id,
          content: message?.content ?? existing.content,
          timestamp: (message?.createdAt ?? existing.submittedAt).toISOString(),
          stage: 2,
        },
        transitionMessage: null,
      });
    };

    // Idempotency: a retry/double-click answers with the existing round.
    const existing = await currentAttempt(sessionId, me.userId, partner.userId);
    if (existing) {
      // FN-1 (c): the author revoked their consent and now consents again. The revoked row stays REVOKED (the
      // transitions never re-grant it); the new decision is a new GRANTED row on the current round, and the reveal
      // the revocation held back is checked again.
      if (!(await grantedSubmissionConsent(sessionId, me.userId, partner.userId))) {
        await grantSubmissionConsent({ sessionId, authorUserId: me.userId, attemptId: existing.id });
        import('../services/reconciler')
          .then(({ checkAndRevealBothIfReady }) => checkAndRevealBothIfReady(sessionId))
          .catch((err: unknown) => logger.warn('[consentToShare] Reveal check after a renewed consent failed:', err));
      }
      await respondWithExistingAttempt(existing);
      return;
    }

    const now = new Date();
    const attempt = await submitAttempt({
      sessionId,
      authorUserId: me.userId,
      subjectUserId: partner.userId,
      content: draft.content,
      granted: consent,
      at: now,
    });
    if (!attempt) {
      const concurrent = await currentAttempt(sessionId, me.userId, partner.userId);
      if (concurrent) {
        await respondWithExistingAttempt(concurrent);
        return;
      }
      errorResponse(res, 'CONFLICT', 'Empathy attempt already exists for this session', 409);
      return;
    }

    // The submission milestone (a system fact: the job).
    await reachMilestone(seat, 'empathy_submitted', now);

    // "Empathy statement sent" line in the author's own chat, naming the round.
    const empathyMessage = me.mainConversationId
      ? await ownStatementCopy({
          conversationId: me.mainConversationId,
          sessionId,
          userId,
          content: draft.content,
          attemptId: attempt.id,
        })
      : null;

    const turnId = `${sessionId}-${userId}-consent-share`;
    updateContext({ turnId, sessionId, userId });
    updateSessionSummary(sessionId, userId, turnId)
      .then(() => embedSessionContent(sessionId, userId, turnId))
      .catch((err: unknown) => logger.warn('[consentToShare] Failed to update summary/embedding:', err));

    const bothShared = await partnerSubmitted();
    if (bothShared) {
      triggerReconcilerAndUpdateStatuses(sessionId).catch(err =>
        logger.warn('[consentToShare] Failed to run reconciler after both shared:', err),
      );
    }

    if (partner.userId) {
      // Content-free (I1/R36): the partner's status DTO holds the partner's own
      // unrevealed round, and this goes out on the shared session channel.
      await notifyPartner(
        sessionId,
        partner.userId,
        'partner.empathy_shared',
        { stage: 2, sharedBy: userId },
        { excludeUserId: userId },
      );
    }

    let transitionMessage: { id: string; content: string; timestamp: string; stage: number } | null = null;
    try {
      let transitionContent = bothShared
        ? `Your empathy attempt has been submitted. Both empathy statements are now submitted. We'll show the next review or waiting step once the privacy-protected review is ready.`
        : `Your empathy attempt has been submitted. ${partner.name || 'Your partner'} will do the same perspective-taking step on their side. While you wait, you can use Inner Thoughts if you want a private place to process what came up.`;
      transitionContent = cleanVisibleAIText(transitionContent)
        .replace(
          new RegExp(['once you both feel', 'move forward together'].join('[^.]*'), 'gi'),
          'If something feels off, you can say what is missing before the process continues.',
        )
        .replace(new RegExp(['before', 'moving forward together'].join('\\s+'), 'gi'), 'before the process continues');

      if (me.mainConversationId) {
        const aiMessage = await aiNote(me.mainConversationId, transitionContent);
        updateSessionSummary(sessionId, userId, turnId)
          .then(() => embedSessionContent(sessionId, userId, turnId))
          .catch((err: unknown) =>
            logger.warn('[consentToShare] Failed to update summary/embedding after transition:', err),
          );
        const dto = await messageDTO(aiMessage, { sessionId, userId: me.userId });
        transitionMessage = { id: dto.id, content: dto.content, timestamp: dto.timestamp, stage: dto.stage };
      }
    } catch (error) {
      logger.error('[consentToShare] Failed to generate transition message:', error);
    }

    const statementDto = empathyMessage ? await messageDTO(empathyMessage, { sessionId, userId: me.userId }) : null;
    successResponse(res, {
      consented: consent,
      consentedAt: attempt.submittedAt.toISOString(),
      partnerConsented: bothShared,
      canReveal: bothShared && consent,
      // Display status: HELD, or ANALYZING once both directions are submitted.
      status: bothShared ? 'ANALYZING' : attempt.status,
      empathyMessage: {
        id: statementDto?.id ?? attempt.id,
        content: statementDto?.content ?? attempt.content,
        timestamp: statementDto?.timestamp ?? attempt.submittedAt.toISOString(),
        stage: statementDto?.stage ?? 2,
      },
      transitionMessage,
    });
  } catch (error) {
    logger.error('[consentToShare] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to consent to share', 500);
  }
}

/**
 * Get partner's empathy attempt
 * GET /sessions/:id/empathy/partner
 *
 * The attempt is the partner's latest round about the caller with
 * `revealed_at` set; the status shown while nothing is revealed comes from
 * v_empathy_direction_status (no content).
 */
export async function getPartnerEmpathy(req: Request, res: Response): Promise<void> {
  try {
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { me, counterpart: partner, sessionId } = caller;

    const revealed = partner ? await revealedAttemptAbout(sessionId, me.userId, partner.userId) : null;
    const direction = partner ? directionOf(await directionStatuses(sessionId), partner.userId, me.userId) : undefined;
    const review = revealed ? await reviewOf(revealed.id, caller.seat) : null;

    successResponse(res, {
      attempt: revealed && partner ? attemptDTO(revealed, partner, review, { statusVersion: true }) : null,
      waitingForPartner: !revealed,
      partnerStatus: direction?.status ?? null,
      validated: review ? review.validated : false,
      validatedAt: review ? review.updatedAt.toISOString() : null,
      awaitingRevision: review ? review.validated === false : false,
    });
  } catch (error) {
    logger.error('[getPartnerEmpathy] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get partner empathy', 500);
  }
}

/**
 * Validate partner's empathy attempt
 * POST /sessions/:id/empathy/validate
 *
 * The caller is the SUBJECT of the partner's revealed round. Their verdict is
 * the `empathy_review` row; feedback is written only on this explicit send
 * (with its consent, arc review_id). The round moves as the subject's own
 * move (app connection): VALIDATED, or REFINING when feedback is sent; the
 * job stamps the delivery and delivers the feedback into the author's
 * conversation.
 */
export async function validateEmpathy(req: Request, res: Response): Promise<void> {
  try {
    const parseResult = validateEmpathyRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    const { validated, feedback } = parseResult.data;
    const trimmedFeedback = feedback?.trim();
    if (!validated && !trimmedFeedback) {
      errorResponse(res, 'VALIDATION_ERROR', 'Feedback is required when empathy is not validated', 400);
      return;
    }

    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, me, seat, partner, userId } = caller;
    if (!(await sessionAllowsStage2(sessionId, userId, res))) return;

    const currentStage = await stageOf(seat);
    if (currentStage !== 2) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        `Cannot validate empathy: you are in stage ${currentStage}, but stage 2 is required`,
        400,
      );
      return;
    }

    const partnerAttempt = partner ? await revealedAttemptAbout(sessionId, me.userId, partner.userId) : null;
    if (!partner || !partnerAttempt) {
      errorResponse(res, 'NOT_FOUND', 'Partner empathy attempt not found', 404);
      return;
    }
    if (partnerAttempt.status !== 'REVEALED' && partnerAttempt.status !== 'VALIDATED') {
      errorResponse(res, 'VALIDATION_ERROR', 'Partner empathy is not ready for validation yet', 409);
      return;
    }

    // Refused before any write (review services#4 / F7): feedback on a round already validated (the database would
    // refuse its delivery after the framing note), and a second feedback on the same round — one card per source
    // attempt (MWE01; a re-revealed round after skip-refinement keeps its attempt id). The second check is repeated
    // under the attempt's lock in the transaction below, for a concurrent send.
    if (!validated && partnerAttempt.status === 'VALIDATED') {
      errorResponse(res, 'CONFLICT', 'This empathy statement was already validated', 409);
      return;
    }
    if (!validated && (await reviewOf(partnerAttempt.id, seat))?.feedbackSentAt) {
      errorResponse(res, 'CONFLICT', FEEDBACK_ALREADY_SENT_MESSAGE, 409);
      return;
    }

    const now = new Date();
    const sentFeedback = validated ? null : (trimmedFeedback ?? null);
    // The AI framing note's text: an LLM call, before any lock is taken (the note is written after the commit).
    const framingMessage =
      sentFeedback && partner.mainConversationId
        ? await generateValidationFeedbackReflection(sessionId, partner.name || 'User', me.name || 'your partner')
        : null;

    // One transaction on the subject's own connection (review services#4): the review, the feedback's consent, the
    // round's move, its delivery stamp and the feedback card — all or nothing, so a failure or a 409 leaves none of
    // them. The move comes first: app.empathy_set_status locks the session and then the attempt until commit, so a
    // concurrent send waits there and then finds this one's review (and is refused before writing anything).
    let review: Awaited<ReturnType<typeof recordReview>>;
    try {
      review = await prisma.$transaction(async tx => {
        if (validated) {
          if (partnerAttempt.status === 'REVEALED') {
            await setAttemptStatus(partnerAttempt.id, 'VALIDATED', { actor: 'participant', client: tx });
          }
          const row = await recordReview({
            attemptId: partnerAttempt.id,
            sessionId,
            reviewerUserId: me.userId,
            validated,
            sentFeedback: null,
            at: now,
            client: tx,
          });
          await markAttemptDelivery(partnerAttempt.id, 'SEEN', now, tx);
          return row;
        }
        await setAttemptStatus(partnerAttempt.id, transition(partnerAttempt.status, 'VALIDATION_FEEDBACK_SENT'), {
          actor: 'participant',
          client: tx,
        });
        const sent = await tx.empathyReview.findUnique({
          where: {
            attemptId_sessionId_reviewerUserId: { attemptId: partnerAttempt.id, sessionId, reviewerUserId: me.userId },
          },
          select: { feedbackSentAt: true },
        });
        if (sent?.feedbackSentAt) throw new FeedbackAlreadySent();
        const row = await recordReview({
          attemptId: partnerAttempt.id,
          sessionId,
          reviewerUserId: me.userId,
          validated,
          sentFeedback,
          at: now,
          client: tx,
        });
        // The explicit send's consent (spec §1.3: arc review_id, no requester).
        await tx.consent.create({
          data: { sessionId, userId: me.userId, reviewId: row.id, decision: 'GRANTED', decidedAt: now },
          select: { id: true },
        });
        await markAttemptDelivery(partnerAttempt.id, 'DELIVERED', now, tx);
        if (partner.mainConversationId) {
          await deliver({
            toConversationId: partner.mainConversationId,
            sessionId,
            fromUserId: me.userId,
            kind: 'VALIDATION_FEEDBACK',
            content: sentFeedback!,
            sourceAttemptId: partnerAttempt.id,
            createdAt: now,
            client: tx,
          });
        }
        return row;
      });
    } catch (error) {
      // Feedback on this round was already sent: by an earlier request, or a concurrent one that committed first
      // (app.deliver_message refuses a second card with MWE01, work-k5fk.10.29).
      if (error instanceof FeedbackAlreadySent || getPgSqlState(error) === FEEDBACK_ALREADY_DELIVERED_SQLSTATE) {
        errorResponse(res, 'CONFLICT', FEEDBACK_ALREADY_SENT_MESSAGE, 409);
        return;
      }
      throw error;
    }

    // The card's AI framing note (work-k5fk.38, review S12-2 / X1). It is the AI's row, written on the AI connection,
    // so it cannot join the transaction above: it is written only once that commit has succeeded — a refused,
    // concurrent or failed send leaves no note. It follows the card in chat order (seq) and its text says so. A
    // failure here costs only the note: the card is already delivered.
    if (partner.mainConversationId && framingMessage) {
      try {
        await aiNote(partner.mainConversationId, framingMessage, new Date(now.getTime() + 100));
      } catch (error) {
        logger.warn('[validateEmpathy] Failed to write the feedback framing note', { sessionId, error });
      }
    }

    // Content-free (I1/R36): no status DTO, no feedback text. The addressed
    // status_updated makes the partner's device refetch its own status.
    if (validated) {
      await notifyPartner(
        sessionId,
        partner.userId,
        'partner.stage_completed',
        { stage: 2, validated, completedBy: userId, triggeredByUserId: userId },
        { excludeUserId: userId },
      );
    }
    await notifyPartner(
      sessionId,
      partner.userId,
      'empathy.status_updated',
      {
        status: validated ? 'VALIDATED' : 'REFINING',
        forUserId: partner.userId,
        validatedBy: userId,
        feedbackShared: !validated,
        triggeredByUserId: userId,
      },
      { excludeUserId: userId },
    );

    // The reveal check after a validation (review services#2): my own round may be READY (I skipped refinement or
    // resubmitted) beside this direction, now VALIDATED. Idempotent; a failure is logged, never this request's — the
    // review is committed, and the next skip / resubmit / analysis re-runs the check.
    if (validated) {
      try {
        const { checkAndRevealBothIfReady } = await import('../services/reconciler');
        await checkAndRevealBothIfReady(sessionId);
      } catch (err) {
        logger.warn('[validateEmpathy] reveal check after validation failed', { error: (err as Error).message });
      }
    }

    // Has the partner validated MY attempt? My own round's status says so.
    const myAttempt = await currentAttempt(sessionId, me.userId, partner.userId);
    const partnerHasValidatedMyAttempt = myAttempt?.status === 'VALIDATED';
    if (validated && !partnerHasValidatedMyAttempt && me.mainConversationId) {
      const waitMessage =
        "You confirmed this feels right. We'll hold here while your partner reviews what you shared. Once they respond, we'll move you into the next step.";
      // Once per conversation: a repeat (or concurrent) validate writes nothing (work-fdc1).
      await validatedWaitNote(me.mainConversationId, waitMessage, now);
    }

    successResponse(res, {
      validated,
      validatedAt: now.toISOString(),
      feedbackShared: !!review.feedbackSentAt,
      awaitingRevision: validated === false,
      canAdvance: validated,
      partnerValidated: partnerHasValidatedMyAttempt,
    });

    if (validated && partnerHasValidatedMyAttempt) {
      triggerStage3Transition(sessionId, userId, caller.parties).catch(err =>
        logger.error('[validateEmpathy] Failed to trigger stage 3 transition:', err),
      );
    }
  } catch (error) {
    logger.error('[validateEmpathy] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to validate empathy', 500);
  }
}

/**
 * Handle "Skip Refinement" / "Acceptance Check"
 * POST /sessions/:id/empathy/skip-refinement
 *
 * The author accepts the difference and stops refining (fix1 I3). Only the
 * REFINING flow: the author's own round REFINING → READY, made AS THE
 * PARTICIPANT (the author may make that move; spec §1.2 table), then the
 * reveal check (job, gate re-checked in the database). Never VALIDATED: that
 * move is the subject's (or the job's on the subject's behalf), not the
 * author's. A round that is already READY or later answers as it is.
 *
 * Refused (409) while the round is HELD (its analysis is pending) or
 * AWAITING_SHARING: the subject's share offer is open, it is theirs to answer,
 * and skipping past it would leave an accept with no REFINING round to land
 * on. A refused or failed status move is an error, never a success.
 */
export async function skipRefinement(req: Request, res: Response): Promise<void> {
  try {
    const parseResult = skipRefinementRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400);
      return;
    }
    const { willingToAccept } = parseResult.data;

    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, me, partner } = caller;

    const attempt = partner ? await currentAttempt(sessionId, me.userId, partner.userId) : null;
    if (!partner || !attempt) {
      errorResponse(res, 'NOT_FOUND', 'Empathy attempt not found', 404);
      return;
    }

    if (attempt.status === 'HELD' || attempt.status === 'AWAITING_SHARING') {
      errorResponse(
        res,
        'CONFLICT',
        attempt.status === 'AWAITING_SHARING'
          ? 'Your partner is still deciding whether to share more context'
          : 'Your understanding is still being reviewed',
        409,
      );
      return;
    }

    let status: TargetEmpathyStatus = attempt.status;
    if (status === 'REFINING') {
      // The author's own move, on the app connection under their identity.
      // A refusal from app.empathy_set_status propagates (500), not a success.
      await setAttemptStatus(attempt.id, 'READY', { actor: 'participant' });
      status = 'READY';
    }
    if (status === 'READY') {
      // The reveal check (job; idempotent — it reveals only READY rounds once
      // every direction is ready). Also on a retry that finds the round
      // already READY: a check that failed after the READY move committed is
      // re-run, not skipped (fix round 2).
      const { checkAndRevealBothIfReady } = await import('../services/reconciler');
      await checkAndRevealBothIfReady(sessionId);
      status = (await currentAttempt(sessionId, me.userId, partner.userId))?.status ?? status;
    }

    await notifyPartner(sessionId, partner.userId, 'partner.skipped_refinement', { willingToAccept });

    successResponse(res, { success: true, status });
  } catch (error) {
    logger.error('[skipRefinement] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to skip refinement', 500);
  }
}

/**
 * Save Validation Feedback Draft (Feedback Coach Flow)
 * POST /sessions/:id/empathy/validation-feedback/draft
 *
 * The unsent text is the subject's private `draft(kind VALIDATION_FEEDBACK)`
 * pointing at the attempt it answers (participant key; spec §1.2 empathy_review
 * "the unsent coached text is a draft"). The author never reads it.
 */
export async function saveValidationFeedbackDraft(req: Request, res: Response): Promise<void> {
  try {
    const parseResult = saveValidationFeedbackDraftRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400);
      return;
    }
    const { content, readyToShare } = parseResult.data;

    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { me, seat, sessionId, partner } = caller;
    // The attempt the feedback answers: the revealed round about me. Nothing
    // before the reveal (m1): the subject never reads an unrevealed row, not
    // even for its id, and a draft never points at an unrevealed round.
    const target = partner ? await revealedAttemptAbout(sessionId, me.userId, partner.userId) : null;
    if (!target) {
      errorResponse(res, 'NOT_FOUND', 'Partner empathy attempt not found', 404);
      return;
    }

    const draft = await upsertDraft({
      seat,
      kind: 'VALIDATION_FEEDBACK',
      attemptId: target.id,
      content,
      readyToShare: readyToShare ?? false,
    });

    successResponse(res, {
      draftId: draft.id,
      savedAt: draft.updatedAt.toISOString(),
      readyToShare: draft.readyToShare,
    });
  } catch (error) {
    logger.error('[saveValidationFeedbackDraft] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to save feedback draft', 500);
  }
}

/**
 * Refine Validation Feedback (Feedback Coach Flow)
 * POST /sessions/:id/empathy/validation-feedback/refine
 */
export async function refineValidationFeedback(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId } = req.params;

    const parseResult = refineValidationFeedbackRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400);
      return;
    }
    const { message, history } = parseResult.data;

    const turnId = `${sessionId}-${user.id}-feedback-refine-${Date.now()}`;
    updateContext({ turnId, sessionId, userId: user.id });
    const isRefinement = history && history.length > 0;

    const systemPrompt = `You are a Feedback Coach for Meet Without Fear.
The user wants to give feedback to their partner about an empathy statement that felt "off" or inaccurate.
Your goal is to help them rephrase their feedback to be constructive, specific, and non-blaming (Non-Violent Communication style).

CRITICAL: Preserve the user's concrete meaning: their specific facts, descriptions, and intensity. The goal is to restructure how they say it, not what they need understood. Do not replace concrete details with vague summaries or softer language. Keep the Meet Without Fear process guardrails: do not preserve personal attacks, threats, ultimatums, or requests for an outside side conversation verbatim; translate those into direct, non-blaming language while preserving the substance.

User's current message: "${message}"

1. Keep the conversational coaching response concise: 1-2 short sentences, no more than 45 words.
2. Acknowledge the validity of their feeling without over-explaining or giving a long lesson.
3. Explicitly tell them they can keep refining or send the proposed feedback as-is.
4. Draft a "Proposed Feedback" statement that they can send inside Meet Without Fear. This should be:
   - Direct and honest — preserve the user's specific words and details.
   - Focus on what was missed or misunderstood.
   - Use "I" framing ("I felt...", "My experience was...") but keep the user's actual details intact.
   - Ask the partner to revise their empathy attempt in the app, not to start a direct side conversation.
   - Do not include wording like "ask me directly", "can we talk about this", "can we try that", or other language that implies the next step is an outside conversation.
   - End with an in-app revision request, such as "Could you revise your understanding with that in mind?"
${
  isRefinement
    ? `
IMPORTANT — This is a refinement round. The user has already seen your previous proposed feedback and is now telling you what to adjust. Their current message is a correction directed at YOU (the coach), not new raw feedback about the partner. Apply their adjustment to the most recent proposed feedback, using the history for the original context.`
    : ''
}

Respond in JSON format:
\`\`\`json
{
  "response": "Your conversational coaching response to the user",
  "proposedFeedback": "The refined feedback statement ready to be sent"
}
\`\`\``;

    const routingDecision = routeModel({
      requestType: 'rewrite',
      conflictIntensity: 4,
      ambiguityScore: scoreAmbiguity(message),
      messageLength: message.length,
    });

    const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
    if (isRefinement) {
      for (const entry of history) {
        messages.push({ role: entry.role === 'coach' ? 'assistant' : 'user', content: entry.content });
      }
      messages.push({ role: 'user', content: message });
    } else {
      messages.push({ role: 'user', content: 'Help me refine this.' });
    }

    const aiResponse = await getModelCompletion(routingDecision.model, {
      systemPrompt,
      messages,
      maxTokens: 512,
      sessionId,
      operation: `feedback-refinement-${routingDecision.model}`,
      turnId,
      callType: BrainActivityCallType.ORCHESTRATED_RESPONSE,
    });

    let response = "I'm here to help you phrase that.";
    let proposedFeedback = '';
    if (aiResponse) {
      try {
        const parsed = extractJsonFromResponse(aiResponse) as Record<string, unknown>;
        response = typeof parsed.response === 'string' ? parsed.response : aiResponse;
        proposedFeedback = typeof parsed.proposedFeedback === 'string' ? parsed.proposedFeedback : '';
      } catch {
        response = aiResponse;
      }
    }

    successResponse(res, { response, proposedFeedback });
  } catch (error) {
    logger.error('[refineValidationFeedback] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to refine feedback', 500);
  }
}

/**
 * Both directions validated: each participant's transition message (job),
 * the session-scoped `empathy_validated` milestone for both (written once all
 * have validated — the stage-shim writer contract), and the end of the Stage 2
 * sharing window (open offers EXPIRED, job).
 */
async function triggerStage3Transition(sessionId: string, userId: string, parties: SessionParty[]) {
  try {
    const actor = partyOf(parties, { userId });
    const nameOf = (p?: SessionParty) => p?.name || 'User';
    const messages: Array<{ id: string; content: string; timestamp: string; forUserId: string }> = [];

    for (const p of parties) {
      const other = parties.find(o => o.userId !== p.userId);
      const uName = nameOf(p);
      const pName = other ? nameOf(other) : 'Partner';

      const transitionPrompt = `You are Meet Without Fear, a Process Guardian.
You are speaking PRIVATELY to ${uName} alone. Address them as "you" — never "both of you" or any group language.
${uName} has just completed the Empathy Exchange (Stage 2), where they worked to understand ${pName}'s experience.

Your goal is to transition ${uName} into Stage 3: Needs Mapping.
In Stage 3, ${uName} will explore what they themselves need most from this situation.

Generate a warm, personal transition message (2-3 sentences) that:
1. Acknowledges the effort ${uName} put into understanding ${pName}.
2. Invites ${uName} personally to now turn inward and share what they need most.

Respond in JSON format:
\`\`\`json
{
  "response": "Your message addressed to ${uName} personally, using 'you'"
}
\`\`\``;

      const aiResponse = await getSonnetResponse({
        systemPrompt: transitionPrompt,
        messages: [{ role: 'user', content: 'Generate transition message.' }],
        maxTokens: 512,
        sessionId,
        operation: 'stage3-transition',
        turnId: `${sessionId}-stage3-transition-${p.userId}-${Date.now()}`,
        callType: BrainActivityCallType.ORCHESTRATED_RESPONSE,
      });

      let content = `${uName}, you did something meaningful — you really tried to understand ${pName}'s experience. Now it's your turn: let's explore what you need most from this situation.`;
      if (aiResponse) {
        try {
          const parsed = extractJsonFromResponse(aiResponse) as Record<string, unknown>;
          if (typeof parsed.response === 'string') content = cleanVisibleAIText(parsed.response);
        } catch (e) {
          logger.warn('Failed to parse transition AI response', { error: errorClass(e) });
        }
      }

      // The milestone first: the transition message is the participant's first stage-3 row.
      await reachMilestone({ sessionId, userId: p.userId }, 'empathy_validated');
      if (p.mainConversationId) {
        const msg = await aiNote(p.mainConversationId, content);
        messages.push({
          id: msg.id,
          content: msg.content,
          timestamp: msg.createdAt.toISOString(),
          forUserId: p.userId,
        });
      }
    }

    // Stage 2 sharing window closed: open offers expire (app.share_offers_expire, a current
    // participant's definer call; work-k5fk.10.5: was the job's UPDATE).
    const uids = parties.map(p => p.userId);
    await prisma.$executeRaw`SELECT app.share_offers_expire(${sessionId}::uuid, ${uids}::uuid[])`;

    if (parties.length > 1) {
      for (const m of messages) {
        await publishSessionEvent(sessionId, 'partner.stage_completed', {
          forUserId: m.forUserId,
          previousStage: 2,
          currentStage: 3,
          userId,
          triggeredByUserId: userId,
          // No `message` (I1/R36): the transition note is private to its
          // owner; mobile refetches messages on previousStage 2.
        });
      }
      await publishSessionEvent(sessionId, 'stage.progress', {
        previousStage: 2,
        stage: 3,
        userId,
        triggeredByUserId: userId,
      });
    }

    void actor;
    const embedTurnId = `${sessionId}-stage3-transition-${Date.now()}`;
    embedSessionContent(sessionId, userId, embedTurnId).catch((err: unknown) =>
      logger.warn('[Stage2] Failed to embed session content:', err),
    );
  } catch (error) {
    logger.error('[triggerStage3Transition] Error:', error);
  }
}

// ============================================================================
// Refinement Flow (Phase 4)
// ============================================================================

/**
 * Get empathy exchange status for UI state management
 * GET /sessions/:id/empathy/status
 */
export async function getEmpathyExchangeStatus(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { buildEmpathyExchangeStatus } = await import('../services/empathy-status');
    successResponse(res, await buildEmpathyExchangeStatus(req.params.id, user.id));
  } catch (error) {
    logger.error('[getEmpathyExchangeStatus] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get empathy exchange status', 500);
  }
}

/** The statuses in which the author refines and resubmits (NEEDS_WORK ≡ AWAITING_SHARING on the target). */
const REFINABLE: ReadonlySet<string> = new Set(['AWAITING_SHARING', 'REFINING']);

/**
 * Refine empathy statement through conversation with AI
 * POST /sessions/:id/empathy/refine
 *
 * Uses only the abstract guidance (reconciler_guidance, author-visible) and the
 * context delivered into the author's own conversation.
 */
/**
 * The empathy-refinement system prompt. The partner's shared context is quoted in a partner block (AI-3,
 * work-jb2t): it was set in plain quotes a `"` in the text could close, its words read as the prompt's own.
 */
export function buildRefineEmpathyPrompt(input: {
  partnerName: string;
  areaHint: string;
  promptSeed: string;
  refining: boolean;
  sharedContext: string | null | undefined;
}): string {
  const { areaHint, promptSeed, refining, sharedContext } = input;
  const partnerName = promptName(input.partnerName, 'your partner');
  const sharedContextSection =
    refining && sharedContext
      ? `

IMPORTANT: ${partnerName} has shared something additional to help you understand:
${quotePartnerContent(sharedContext, 'shared context')}

Use this shared context to help the user deepen their empathy and incorporate this insight into their empathy statement.`
      : '';

  return `You are Meet Without Fear, a compassionate Process Guardian helping someone deepen their empathy for ${partnerName}.

${PARTNER_CONTENT_RULE}

The user has shared their attempt to imagine ${partnerName}'s perspective, but there may be more to explore. Your role is to gently help them think more deeply.

Area to explore: ${areaHint}
Guiding question theme: ${promptSeed}${sharedContextSection}

Guidelines:
- Ask curious, open-ended questions
- Help them imagine ${partnerName}'s experience${
    refining
      ? `
- You CAN reference the shared context above to help them refine their understanding`
      : `
- DO NOT reveal specific things ${partnerName} said
- DO NOT tell them what they "missed"`
  }
- Validate their insights while encouraging deeper exploration
- If they express new understanding, offer to help incorporate it

When they seem ready to revise their statement, propose a revision in JSON format:
\`\`\`json
{
  "response": "Your conversational response",
  "proposedRevision": "The revised empathy statement (or null if not proposing)",
  "canResubmit": true/false
}
\`\`\``;
}

export async function refineEmpathy(req: Request, res: Response): Promise<void> {
  try {
    const { message } = req.body;
    if (!message || typeof message !== 'string') {
      errorResponse(res, 'VALIDATION_ERROR', 'Message is required', 400);
      return;
    }
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, me, partner, userId } = caller;

    const attempt = partner ? await currentAttempt(sessionId, me.userId, partner.userId) : null;
    if (!attempt) {
      errorResponse(res, 'NOT_FOUND', 'Empathy attempt not found', 404);
      return;
    }
    if (!REFINABLE.has(attempt.status)) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        'Empathy refinement is only available when status is NEEDS_WORK or REFINING',
        400,
      );
      return;
    }

    // The result is the subject's (R6): its attempt and supersession come through app.result_facts (work-k5fk.10.7).
    const [guidance] = await currentGuidance(
      await prisma.reconcilerGuidance.findMany({
        where: { sessionId, authorUserId: me.userId },
        select: { areaHint: true, guidanceType: true, resultId: true },
      }),
      attempt.id,
    );
    const partnerName = partner?.name ?? 'your partner';
    // Q4 (work-k5fk.9): the stored area label and type, as their phrases (the seed is derived from the type)
    const phrases = guidance ? guidancePhrases(guidance) : null;
    const areaHint = phrases?.areaHint ?? GUIDANCE_AREA_PHRASES.deeper_emotions;
    const promptSeed = phrases?.promptSeed ?? 'what might be underneath the surface';

    const refining = attempt.status === 'REFINING';
    const contextResult = refining ? await getSharedContextForGuesser(sessionId, userId) : null;
    const systemPrompt = buildRefineEmpathyPrompt({
      partnerName,
      areaHint,
      promptSeed,
      refining,
      sharedContext: contextResult?.hasSharedContext ? contextResult.content : null,
    });

    const turnId = `${sessionId}-${userId}-empathy-refinement-${Date.now()}`;
    updateContext({ turnId, sessionId, userId });

    const aiResponse = await getSonnetResponse({
      systemPrompt,
      messages: [{ role: 'user', content: message }],
      maxTokens: 1024,
      sessionId,
      operation: 'empathy-refinement',
      turnId,
      callType: BrainActivityCallType.ORCHESTRATED_RESPONSE,
    });

    let response =
      "I'd love to help you explore this further. What do you think might be going on for them beneath the surface?";
    let proposedRevision: string | null = null;
    let canResubmit = false;
    if (aiResponse) {
      try {
        const parsed = extractJsonFromResponse(aiResponse) as Record<string, unknown>;
        response = typeof parsed.response === 'string' ? parsed.response : aiResponse;
        proposedRevision = typeof parsed.proposedRevision === 'string' ? parsed.proposedRevision : null;
        canResubmit = typeof parsed.canResubmit === 'boolean' ? parsed.canResubmit : !!proposedRevision;
      } catch {
        response = aiResponse;
      }
    }

    successResponse(res, { response, proposedRevision, canResubmit });
  } catch (error) {
    logger.error('[refineEmpathy] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to refine empathy', 500);
  }
}

/**
 * Resubmit revised empathy statement for re-analysis
 * POST /sessions/:id/empathy/resubmit
 *
 * A NEW ROUND: `app.empathy_set_status(round n, 'SUPERSEDED', content)` (the
 * author, app connection) retires round n and inserts round n+1 HELD; the
 * author's chat gains the new statement naming round n+1; the reconciler runs
 * for this direction in the background.
 */
export async function resubmitEmpathy(req: Request, res: Response): Promise<void> {
  try {
    const { content } = req.body;
    if (!content || typeof content !== 'string') {
      errorResponse(res, 'VALIDATION_ERROR', 'Content is required', 400);
      return;
    }
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, me, partner, userId } = caller;

    const attempt = partner ? await currentAttempt(sessionId, me.userId, partner.userId) : null;
    if (!partner || !attempt) {
      errorResponse(res, 'NOT_FOUND', 'Empathy attempt not found', 404);
      return;
    }
    if (!REFINABLE.has(attempt.status)) {
      errorResponse(res, 'VALIDATION_ERROR', 'Can only resubmit when status is NEEDS_WORK or REFINING', 400);
      return;
    }

    const normalize = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
    if (normalize(content) === normalize(attempt.content)) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        "Your empathy statement hasn't changed. Please revise it based on the feedback you received before resubmitting.",
        400,
      );
      return;
    }

    const newRoundId = await resubmitAttempt(attempt.id, content);
    // The retired round's analysis is no longer current (job).
    await supersedeCurrentResult(attempt.id);

    const newMessage = me.mainConversationId
      ? await ownStatementCopy({
          conversationId: me.mainConversationId,
          sessionId,
          userId,
          content,
          attemptId: newRoundId,
        })
      : null;
    logger.info(`[resubmitEmpathy] Round ${attempt.round + 1} (${newRoundId}) supersedes round ${attempt.round}`);

    const turnId = `${sessionId}-${userId}-resubmit-empathy`;
    updateContext({ turnId, sessionId, userId });
    embedSessionContent(sessionId, userId, turnId).catch((err: unknown) =>
      logger.warn('[resubmitEmpathy] Failed to embed session content:', err),
    );

    if (partner.userId) {
      triggerReconcilerForUser(sessionId, userId, partner.userId).catch(err =>
        logger.warn('[resubmitEmpathy] Failed to run reconciler:', err),
      );
    }

    let transitionMessage: { id: string; content: string; timestamp: string; stage: number } | null = null;
    try {
      const transitionContent = `You're showing real understanding here. We'll send this through a separate privacy-protected review to check whether your updated perspective is ready to share.`;
      if (me.mainConversationId) {
        const aiMessage = await aiNote(me.mainConversationId, transitionContent);
        embedSessionContent(sessionId, userId, turnId).catch((err: unknown) =>
          logger.warn('[resubmitEmpathy] Failed to embed session content:', err),
        );
        updateSessionSummary(sessionId, userId, turnId).catch(err =>
          logger.warn('[resubmitEmpathy] Failed to update session summary after transition:', err),
        );
        const dto = await messageDTO(aiMessage, { sessionId, userId: me.userId });
        transitionMessage = { id: dto.id, content: dto.content, timestamp: dto.timestamp, stage: dto.stage };
      }
    } catch (error) {
      logger.error('[resubmitEmpathy] Failed to generate transition message:', error);
    }

    const statementDto = newMessage ? await messageDTO(newMessage, { sessionId, userId: me.userId }) : null;
    successResponse(res, {
      // Display status (the target round is HELD while the review runs).
      status: 'ANALYZING',
      message:
        'We are sending this through a separate privacy-protected review to check whether your updated understanding is ready to share...',
      empathyMessage: {
        id: statementDto?.id ?? newRoundId,
        content,
        timestamp: statementDto?.timestamp ?? new Date().toISOString(),
        stage: statementDto?.stage ?? 2,
        deliveryStatus: 'pending',
      },
      transitionMessage,
    });
  } catch (error) {
    logger.error('[resubmitEmpathy] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to resubmit empathy', 500);
  }
}

/**
 * Run the reconciler for a single direction after a resubmit (asymmetric
 * flow: the partner may not have submitted), then check the reveal.
 */
async function triggerReconcilerForUser(sessionId: string, guesserId: string, subjectId: string): Promise<void> {
  const { runReconcilerForDirection, checkAndRevealBothIfReady } = await import('../services/reconciler');
  try {
    const result = await runReconcilerForDirection(sessionId, guesserId, subjectId);
    if (!result.result) {
      logger.warn('[triggerReconcilerForUser] No reconciler result returned');
      return;
    }
    logger.info(`[triggerReconcilerForUser] Reconciler complete: empathyStatus=${result.empathyStatus}`);
    await checkAndRevealBothIfReady(sessionId);
  } catch (error) {
    logger.error('[triggerReconcilerForUser] Error:', error);
    throw error;
  }
}

// ============================================================================
// Share Suggestion Flow (Asymmetric Reconciler)
// ============================================================================

/**
 * Get share suggestion for current user
 * GET /sessions/:id/empathy/share-suggestion
 */
export async function getShareSuggestion(req: Request, res: Response): Promise<void> {
  try {
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    if ((await stageOf(caller.seat)) !== 2) {
      successResponse(res, { hasSuggestion: false, suggestion: null });
      return;
    }
    const result = await getShareSuggestionForUser(caller.sessionId, caller.userId);
    if (!result.hasSuggestion || !result.suggestion) {
      successResponse(res, { hasSuggestion: false, suggestion: null });
      return;
    }
    successResponse(res, {
      hasSuggestion: true,
      suggestion: {
        guesserName: result.suggestion.guesserName,
        suggestedContent: result.suggestion.suggestedContent,
        reason: result.suggestion.reason,
        canRefine: result.suggestion.canRefine,
      },
    });
  } catch (error) {
    logger.error('[getShareSuggestion] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get share suggestion', 500);
  }
}

/**
 * Respond to share suggestion
 * POST /sessions/:id/empathy/share-suggestion/respond
 */
export async function respondToShareSuggestion(req: Request, res: Response): Promise<void> {
  try {
    const { action, refinedContent, shownSuggestionSha256 } = req.body;
    if (!action || !['accept', 'decline', 'refine'].includes(action)) {
      errorResponse(res, 'VALIDATION_ERROR', 'Action must be one of: accept, decline, refine', 400);
      return;
    }
    if (
      shownSuggestionSha256 !== undefined &&
      (typeof shownSuggestionSha256 !== 'string' || !SUGGESTION_FINGERPRINT_PATTERN.test(shownSuggestionSha256))
    ) {
      errorResponse(res, 'VALIDATION_ERROR', 'shownSuggestionSha256 must be 64 lowercase hex characters', 400);
      return;
    }
    if (action === 'refine' && (!refinedContent || typeof refinedContent !== 'string')) {
      errorResponse(res, 'VALIDATION_ERROR', 'refinedContent is required when action is refine', 400);
      return;
    }
    const caller = await stage2Caller(req, res);
    if (!caller) return;
    const { sessionId, partner, userId } = caller;

    let result;
    try {
      result = await reconcilerRespondToShareSuggestion(sessionId, userId, {
        action: action as 'accept' | 'decline' | 'refine',
        refinedContent: action === 'refine' ? refinedContent : undefined,
        shownSuggestionSha256,
      });
    } catch (error) {
      if (error instanceof ShownSuggestionChangedError) {
        // AR1-12: nothing was shared. The device shows the current suggestion and asks again.
        errorResponse(res, 'CONFLICT', 'The share suggestion changed since it was shown; nothing was shared', 409);
        return;
      }
      errorResponse(res, 'VALIDATION_ERROR', 'No pending share suggestion found or already responded', 400);
      return;
    }

    if (result.status === 'shared' && partner?.userId) {
      // Content-free (I1/R36): the guesser's status DTO holds the guesser's
      // unrevealed round. Mobile refetches on this event. A refine delivers
      // nothing, so it tells the guesser nothing (M5).
      await publishSessionEvent(
        sessionId,
        'empathy.refining',
        { guesserId: partner.userId, forUserId: partner.userId, hasNewContext: true },
        userId,
      );
    }

    successResponse(res, {
      success: true,
      status: result.status,
      sharedContent: result.sharedContent,
      ...(result.status === 'refined' ? { suggestedContent: result.suggestedContent ?? null } : {}),
    });
  } catch (error) {
    logger.error('[respondToShareSuggestion] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to respond to share suggestion', 500);
  }
}
