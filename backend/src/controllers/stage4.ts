/**
 * Stage 4 Controller (TS-11: on the target tables — services/stage4-store.ts).
 *
 * Redesigned Stage 4:
 * - GET  /sessions/:id/stage4                                  - Stage 4 state
 * - POST /sessions/:id/stage4/proposals/:proposalId/selection  - one choice (proposal_choice)
 * - POST /sessions/:id/stage4/selections                       - several choices
 * - POST /sessions/:id/stage4/walkthrough/needs/:needId        - walkthrough (need_disposition)
 * - POST /sessions/:id/stage4/share-selections                 - choices_shared + each current row's shared_at
 * - POST /sessions/:id/stage4/proposals/:proposalId/share      - share one's own draft (app.proposal_share); alias
 *                                                                /stage4/commitments/:proposalId/share
 * - POST /sessions/:id/stage4/proposals/:proposalId/remove     - its creator removes it (owner decision Q2)
 * - POST /sessions/:id/stage4/proposals/:proposalId/restore    - its creator restores it
 * - POST|DELETE /sessions/:id/stage4/needs/:needId/decline     - need_disposition.declined_at
 * - POST /sessions/:id/stage4/close                            - closure (job path)
 * Legacy strategy pool / agreements:
 * - GET  /sessions/:id/strategies                              - the caller's own proposals
 * - GET  /sessions/:id/agreements                              - the session's agreements
 *
 * Retired (owner decision Q5, H3 work-3q76): POST /sessions/:id/strategies, POST /sessions/:id/strategies/suggest
 * and POST /sessions/:id/stage4/proposals/suggest. No screen reached them, and each wrote a proposal the partner could
 * see before its creator chose to share it.
 *
 * The legacy agreement writes (POST /sessions/:id/agreements and
 * /agreements/:agreementId/confirm) are retired (work-k5fk.39): no screen made
 * them, and an agreement forms only at the Stage 4 closure, from current shared
 * WILLING choices (services/stage4-closure.ts).
 *
 * Ranking is not in the product (spec §1.4 proposal_choice: "StrategyRanking
 * is not absorbed"): /strategies/rank, /strategies/overlap and
 * /strategies/ready are removed.
 */

import { getNicknameForSessionPartner } from '../services/contacts';
import { Request, Response } from 'express';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import {
  StrategyPhase,
  Stage4ClosureKind,
  Stage4ClosureReason,
  Stage4SelectionDecision,
} from '@meet-without-fear/shared';
import { notifyPartner, publishSessionEvent } from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { getPartnerUserId } from '../utils/session';
import { getStage4State as buildStage4State, Stage4StateNotFoundError, toAgreementDTO } from '../services/stage4-state';
import { stage4HandoffBridgeMessage } from '../services/stage4-prompts';
import { z } from 'zod';
import {
  getCounterpartParticipant,
  getPartnerParticipant,
  resolveParticipant,
  seatOf,
  type ResolvedParticipant,
} from '../services/participant-resolver';
import { loadStageStates } from '../services/stage-shim';
import { createFacilitatorMessageOnce } from '../services/message-store';
import {
  hasMilestone,
  loadAgreements,
  loadClosure,
  loadProposals,
  loadStage4Needs,
  loadVisibleCoverage,
  proposalRemovableBy,
  shareChoices,
  shareProposal,
  stanceScopeOf,
  ChoiceStaleError,
  recordChoice,
} from '../services/stage4-store';
import {
  advanceWalkthrough,
  declineNeed,
  Stage4WalkthroughNeedNotFoundError,
  undeclineNeed,
} from '../services/stage4-walkthrough';
import { closeStage4 as closeStage4Service, Stage4CloseError } from '../services/stage4-closure';

// ============================================================================
// Helpers
// ============================================================================

const stage4SelectionDecisionSchema = z.nativeEnum(Stage4SelectionDecision);

// expectedVersion: the proposal's substance_version the chooser read (work-k5fk.39 F4) — a choice never lands on text
// its chooser never saw.
const expectedVersionSchema = z.number().int().min(1);

const submitStage4SelectionRequestSchema = z.object({
  decision: stage4SelectionDecisionSchema,
  note: z.string().max(1000).optional(),
  expectedVersion: expectedVersionSchema,
});

const submitStage4SelectionsRequestSchema = z.object({
  selections: z
    .array(
      z.object({
        proposalId: z.string().min(1, 'Proposal ID is required'),
        decision: stage4SelectionDecisionSchema,
        note: z.string().max(1000).optional(),
        expectedVersion: expectedVersionSchema,
      }),
    )
    .min(1, 'At least one selection is required'),
});

const stage4NeedWalkthroughActionSchema = z.object({
  action: z.enum(['covered', 'skip', 'reset']),
});

const closeStage4RequestSchema = z.object({
  kind: z.nativeEnum(Stage4ClosureKind).optional(),
  reason: z.nativeEnum(Stage4ClosureReason).optional(),
  // No `summary` (AI-12, H3): the closure's summary is generated by the server from shared facts, never sent.
  checkInDate: z
    .string()
    .min(1, 'checkInDate is required')
    .refine(value => !Number.isNaN(new Date(value).getTime()), {
      message: 'checkInDate must be a valid ISO date string',
    })
    .optional(),
  // Optional, deprecated. Kept for backward compatibility — Phase 4 removes it.
  followUpDatesByProposalId: z.record(z.string()).optional(),
});

/** What every mutating Stage 4 endpoint checks first. */
interface Stage4Context {
  participant: ResolvedParticipant;
  sessionStatus: string;
  stage: number;
  closed: boolean;
}

async function stage4Context(req: Request, sessionId: string, userId: string): Promise<Stage4Context | null> {
  const participant = req.participant ?? (await resolveParticipant(sessionId, userId));
  if (!participant) return null;
  const [session, states, closure] = await Promise.all([
    prisma.session.findUnique({ where: { id: sessionId }, select: { status: true } }),
    loadStageStates([participant]),
    loadClosure(sessionId),
  ]);
  if (!session) return null;
  return {
    participant,
    sessionStatus: session.status,
    stage: states.get(participant)?.current.stage ?? 0,
    closed: Boolean(closure),
  };
}

/** Common refusals: not found, not active, not in Stage 4, already closed. Returns true when one was sent. */
function refuse(
  res: Response,
  ctx: Stage4Context | null,
  what: string,
  opts: { stage?: boolean; open?: boolean } = { stage: true, open: true },
): ctx is null {
  if (!ctx) {
    errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
    return true;
  }
  if (ctx.sessionStatus !== 'ACTIVE') {
    errorResponse(res, 'SESSION_NOT_ACTIVE', 'Session is not active', 400);
    return true;
  }
  if (opts.stage !== false && ctx.stage !== 4) {
    errorResponse(
      res,
      'VALIDATION_ERROR',
      `Cannot ${what}: you are in stage ${ctx.stage}, but stage 4 is required`,
      400,
    );
    return true;
  }
  if (opts.open !== false && ctx.closed) {
    errorResponse(res, 'CONFLICT', 'Stage 4 is already closed', 409);
    return true;
  }
  return false;
}

async function notifyStrategiesUpdated(sessionId: string, userId: string, change: string): Promise<void> {
  const partnerId = await getPartnerUserId(sessionId, userId);
  if (partnerId) {
    await notifyPartner(sessionId, partnerId, 'session.strategies_updated', { stage: 4, submittedBy: userId, change });
  }
}

// ============================================================================
// Controllers
// ============================================================================

/**
 * GET /sessions/:id/stage4
 */
export async function getStage4State(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    successResponse(res, await buildStage4State(req.params.id, user.id));
  } catch (error) {
    if (error instanceof Stage4StateNotFoundError) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }
    logger.error('[getStage4State] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get Stage 4 state', 500);
  }
}

/**
 * POST /sessions/:id/stage4/proposals/:proposalId/selection
 */
export async function submitStage4ProposalSelection(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const parseResult = submitStage4SelectionRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    await submitStage4SelectionsInternal(req, res, req.params.id, user.id, [
      { proposalId: req.params.proposalId, ...parseResult.data },
    ]);
  } catch (error) {
    logger.error('[submitStage4ProposalSelection] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to submit Stage 4 selection', 500);
  }
}

/**
 * POST /sessions/:id/stage4/selections
 */
export async function submitStage4Selections(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const parseResult = submitStage4SelectionsRequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    await submitStage4SelectionsInternal(req, res, req.params.id, user.id, parseResult.data.selections);
  } catch (error) {
    logger.error('[submitStage4Selections] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to submit Stage 4 selections', 500);
  }
}

/**
 * POST /sessions/:id/stage4/walkthrough/needs/:needId
 */
export async function updateStage4WalkthroughNeedStatus(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId, needId } = req.params;
    const parseResult = stage4NeedWalkthroughActionSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    const ctx = await stage4Context(req, sessionId, user.id);
    if (refuse(res, ctx, 'update Stage 4 walkthrough')) return;
    const { state } = await advanceWalkthrough({ sessionId, userId: user.id, needId, action: parseResult.data.action });
    successResponse(res, { state });
  } catch (error) {
    if (error instanceof Stage4StateNotFoundError) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }
    if (error instanceof Stage4WalkthroughNeedNotFoundError) {
      errorResponse(res, 'NOT_FOUND', 'Need not found', 404);
      return;
    }
    logger.error('[updateStage4WalkthroughNeedStatus] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to update Stage 4 walkthrough', 500);
  }
}

async function submitStage4SelectionsInternal(
  req: Request,
  res: Response,
  sessionId: string,
  userId: string,
  selections: Array<{ proposalId: string; decision: Stage4SelectionDecision; note?: string; expectedVersion: number }>,
): Promise<void> {
  const ctx = await stage4Context(req, sessionId, userId);
  if (refuse(res, ctx, 'submit Stage 4 selections')) return;

  const ids = [...new Set(selections.map(s => s.proposalId))];
  if (ids.length !== selections.length) {
    errorResponse(res, 'VALIDATION_ERROR', 'Proposal selections must be unique per request', 400);
    return;
  }
  const valid = new Set(
    (
      await prisma.proposal.findMany({ where: { sessionId, id: { in: ids }, status: 'ACTIVE' }, select: { id: true } })
    ).map(p => p.id),
  );
  if (ids.some(id => !valid.has(id))) {
    errorResponse(res, 'VALIDATION_ERROR', 'Selections must reference active proposals in this session', 400);
    return;
  }

  const submittedAt = new Date();
  // One transaction: a stale version on any of them (F4) writes none of them.
  let replacedShared = false;
  try {
    replacedShared = await prisma.$transaction(async tx => {
      let replaced = false;
      for (const s of selections) {
        const r = await recordChoice(
          {
            proposalId: s.proposalId,
            seat: ctx.participant,
            decision: s.decision,
            note: s.note ?? null,
            expectedVersion: s.expectedVersion,
          },
          tx,
        );
        replaced ||= r.replacedShared;
      }
      return replaced;
    });
  } catch (error) {
    if (error instanceof ChoiceStaleError) {
      errorResponse(res, 'CONFLICT', error.message, 409);
      return;
    }
    throw error;
  }

  // A new choice is private until the participant shares it. A revision after sharing never pulls the shared stance
  // back (work-k5fk.39: an unshare would only pretend): it stays the partner's to read, marked replaced, and the
  // partner is told the participant is revising.
  if (replacedShared) await notifyStrategiesUpdated(sessionId, userId, 'stage4_selection_revised');

  const state = await buildStage4State(sessionId, userId);
  successResponse(res, {
    submitted: state.mySelectionStatus === 'SUBMITTED',
    submittedAt: submittedAt.toISOString(),
    partnerSubmitted: state.partnerSelectionStatus === 'SUBMITTED',
    state,
  });
}

/**
 * Share the participant's choices: `choices_shared` (the first share) and each current
 * row's shared_at, once (work-k5fk.39). Requires a current stance on every active
 * proposal both see (a SHARED_PROPOSAL its creator shared: a private draft is not the
 * partner's to stand on), and every shared need covered by a proposal the participant
 * may see — their own drafts count, for their own gate (Q3) — or set aside ("leave for
 * now"). Who is willing is a separate fact and gates nothing here (PARD-1). Sharing again
 * after a revision shares the new rows; the replaced ones the partner already read stay
 * readable as earlier stances. Only stances on shared proposals are stamped
 * (app.choices_share).
 * POST /sessions/:id/stage4/share-selections
 */
export async function shareStage4Selections(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId } = req.params;
    const ctx = await stage4Context(req, sessionId, user.id);
    if (refuse(res, ctx, 'share Stage 4 selections', { stage: false, open: true })) return;
    const me = seatOf(ctx.participant);

    const [proposals, myChoices, needs, dispositions] = await Promise.all([
      loadProposals(sessionId, me),
      // Current choices only (work-k5fk.39): a replaced stance — revised, or cleared by an edit — is no stance now.
      prisma.proposalChoice.findMany({
        where: { ...me, proposal: { sessionId }, replacedAt: null },
        select: { proposalId: true, decision: true },
      }),
      loadStage4Needs(sessionId, me),
      prisma.needDisposition.findMany({ where: { ...me, declinedAt: { not: null } }, select: { needId: true } }),
    ]);
    // The proposals "submitted" is decided over, for both screens and the closure (stanceScopeOf, review R2-3): one
    // list, so the gate and the status never disagree.
    const activeShared = stanceScopeOf(proposals).sharedProposals;
    if (activeShared.length === 0) {
      errorResponse(
        res,
        'VALIDATION_ERROR',
        'No shared proposals to take a stance on yet: share one of your drafts, or wait for your partner to share one',
        400,
      );
      return;
    }
    const chosen = new Set(myChoices.map(c => c.proposalId));
    if (activeShared.some(p => !chosen.has(p.id))) {
      errorResponse(res, 'VALIDATION_ERROR', 'Take a stance on every shared proposal before sharing', 400);
      return;
    }
    // Gate (PARD-1): every shared need has at least one option the participant may see — their own drafts included
    // (Q3) — or is set aside. Visible coverage only: a proposal the partner has not shared counts for nothing here.
    const declined = new Set(dispositions.map(d => d.needId));
    const coverage = new Map((await loadVisibleCoverage(sessionId, me)).map(c => [c.needId, c]));
    const ungated = needs.filter(n => !coverage.get(n.id)?.hasCoveringProposal && !declined.has(n.id));
    if (ungated.length > 0) {
      errorResponse(res, 'VALIDATION_ERROR', 'Every need needs at least one option or to be set aside', 400);
      return;
    }

    const shared = await shareChoices(me);
    // Only when the partner can read something new (review R1-9a): a stance stamped now, or the first share. A repeat
    // share that stamped nothing (its only new stances are on the caller's own drafts, which no share stamps) is no
    // event: a content-free hint that the caller acted on something the partner cannot see.
    if (shared.reached || shared.stamped > 0) {
      await notifyStrategiesUpdated(sessionId, user.id, 'stage4_selection_submitted');
    }

    // Quiet hand-off bridge: the first share while the partner has not shared.
    try {
      const partner = await getPartnerParticipant(me);
      const partnerHasShared = partner
        ? await hasMilestone({ sessionId, userId: partner.userId }, 'choices_shared')
        : false;
      if (!partnerHasShared && ctx.participant.mainConversationId) {
        const nickname = await getNicknameForSessionPartner(sessionId, user.id);
        const bridge = stage4HandoffBridgeMessage(nickname || partner?.displayName || undefined);
        // Once per conversation, whatever the partner's name was at the time: a
        // repeat (or concurrent) share writes nothing (work-fdc1).
        await createFacilitatorMessageOnce({
          conversationId: ctx.participant.mainConversationId,
          dedupeKey: 'STAGE4_HANDOFF_BRIDGE',
          content: bridge,
        });
      }
    } catch (bridgeError) {
      logger.warn('[shareStage4Selections] Failed to persist handoff bridge message', { bridgeError });
    }

    successResponse(res, { state: await buildStage4State(sessionId, user.id) });
  } catch (error) {
    logger.error('[shareStage4Selections] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to share Stage 4 selections', 500);
  }
}

/**
 * Share one of the caller's own drafts with the partner, either kind (H3, work-3q76; was commitments only,
 * work-k5fk.37): each proposal is shared by its own action — a chat turn, the sub-chat and sharing one's stances share
 * none. app.proposal_share stamps its shared_at once; it is never unshared. The partner then reads its current text
 * (description, duration, measure of success) and need links, and nothing of its history before the share:
 * proposal_revision app_select keeps the earlier wordings and the quote it was captured from its creator's. Already
 * shared: 200, unchanged. 404 when the caller cannot see it or it is the partner's; 400 for a removed or converted one.
 * POST /sessions/:id/stage4/proposals/:proposalId/share (alias: /stage4/commitments/:proposalId/share)
 */
export async function shareStage4Proposal(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId, proposalId } = req.params;
    const ctx = await stage4Context(req, sessionId, user.id);
    if (refuse(res, ctx, 'share a proposal', { stage: false, open: true })) return;
    const me = seatOf(ctx.participant);

    // The app's side of app.proposal_share's refusals, checked first so each answers cleanly.
    const proposal = (await loadProposals(sessionId, me)).find(p => p.id === proposalId);
    if (!proposal || proposal.createdByUserId !== me.userId) {
      errorResponse(res, 'NOT_FOUND', 'Proposal not found', 404);
      return;
    }
    if (proposal.status !== 'ACTIVE' && proposal.status !== 'REVISED') {
      errorResponse(res, 'VALIDATION_ERROR', 'A removed or converted proposal is not shared', 400);
      return;
    }

    const stamped = await shareProposal(proposalId);
    if (stamped) await notifyStrategiesUpdated(sessionId, user.id, 'stage4_proposal_shared');
    successResponse(res, { state: await buildStage4State(sessionId, user.id) });
  } catch (error) {
    logger.error('[shareStage4Proposal] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to share the proposal', 500);
  }
}

/** Fixed revision reasons for the explicit remove and restore: never anyone's text. */
const REMOVE_REASON = 'Removed by its creator.';
const RESTORE_REASON = 'Restored by its creator.';

/**
 * Remove (`remove: true`) or restore one of the caller's own proposals (owner decision Q2: its creator alone; the
 * partner's answer to a shared proposal they dislike is "Not willing"). The database holds the same rule
 * (t_proposal_app_moves). No reason text. The partner is told only when the proposal is shared: a draft's removal is
 * the creator's own business. Already in the asked state: 200, unchanged.
 */
async function setRemoved(req: Request, res: Response, remove: boolean): Promise<void> {
  const user = req.user;
  if (!user) {
    errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
    return;
  }
  const { id: sessionId, proposalId } = req.params;
  const ctx = await stage4Context(req, sessionId, user.id);
  if (refuse(res, ctx, remove ? 'remove a proposal' : 'restore a proposal')) return;
  const me = seatOf(ctx.participant);
  const proposal = (await loadProposals(sessionId, me)).find(p => p.id === proposalId);
  if (!proposal) {
    errorResponse(res, 'NOT_FOUND', 'Proposal not found', 404);
    return;
  }
  if (!proposalRemovableBy(proposal, me)) {
    errorResponse(res, 'FORBIDDEN', 'Only the person who made a proposal removes or restores it', 403);
    return;
  }
  if (proposal.status === 'CONVERTED_TO_AGREEMENT') {
    errorResponse(res, 'VALIDATION_ERROR', 'A proposal that became an agreement is not removed or restored', 400);
    return;
  }
  const isRemoved = proposal.status === 'REMOVED';
  if (isRemoved !== remove) {
    const before = { status: proposal.status, removedAt: proposal.removedAt?.toISOString() ?? null };
    await prisma.$transaction(async tx => {
      const at = new Date();
      await tx.proposal.update({
        where: { id: proposalId },
        data: remove
          ? { status: 'REMOVED', removedAt: at, removedByUserId: me.userId }
          : { status: 'ACTIVE', removedAt: null, removedByUserId: null },
      });
      await tx.proposalRevision.create({
        data: {
          proposalId,
          sessionId,
          actorUserId: me.userId,
          action: remove ? 'REMOVED' : 'RESTORED',
          before: before as object,
          after: {
            status: remove ? 'REMOVED' : 'ACTIVE',
            removedAt: remove ? at.toISOString() : null,
            reasonText: remove ? REMOVE_REASON : RESTORE_REASON,
          } as object,
          reason: null,
        },
      });
    });
    if (proposal.sharedAt !== null) {
      await notifyStrategiesUpdated(
        sessionId,
        user.id,
        remove ? 'stage4_proposal_removed' : 'stage4_proposal_restored',
      );
    }
  }
  successResponse(res, { state: await buildStage4State(sessionId, user.id) });
}

/**
 * POST /sessions/:id/stage4/proposals/:proposalId/remove
 */
export async function removeStage4Proposal(req: Request, res: Response): Promise<void> {
  try {
    await setRemoved(req, res, true);
  } catch (error) {
    logger.error('[removeStage4Proposal] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to remove the proposal', 500);
  }
}

/**
 * POST /sessions/:id/stage4/proposals/:proposalId/restore
 */
export async function restoreStage4Proposal(req: Request, res: Response): Promise<void> {
  try {
    await setRemoved(req, res, false);
  } catch (error) {
    logger.error('[restoreStage4Proposal] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to restore the proposal', 500);
  }
}

/** The shared need exists in the session (a need_share id). */
async function sharedNeedExists(sessionId: string, needId: string): Promise<boolean> {
  return (await prisma.needShare.count({ where: { needId, sessionId, revokedAt: null } })) > 0;
}

/**
 * POST /sessions/:id/stage4/needs/:needId/decline
 */
export async function declineStage4Need(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId, needId } = req.params;
    const ctx = await stage4Context(req, sessionId, user.id);
    if (refuse(res, ctx, 'decline need')) return;
    if (!(await sharedNeedExists(sessionId, needId))) {
      errorResponse(res, 'NOT_FOUND', 'Need not found', 404);
      return;
    }
    await declineNeed(ctx.participant, needId);
    successResponse(res, { state: await buildStage4State(sessionId, user.id) });
  } catch (error) {
    logger.error('[declineStage4Need] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to decline need', 500);
  }
}

/**
 * DELETE /sessions/:id/stage4/needs/:needId/decline
 */
export async function undeclineStage4Need(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId, needId } = req.params;
    const ctx = await stage4Context(req, sessionId, user.id);
    if (refuse(res, ctx, 'undecline need')) return;
    if (!(await sharedNeedExists(sessionId, needId))) {
      errorResponse(res, 'NOT_FOUND', 'Need not found', 404);
      return;
    }
    await undeclineNeed(ctx.participant, needId);
    successResponse(res, { state: await buildStage4State(sessionId, user.id) });
  } catch (error) {
    logger.error('[undeclineStage4Need] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to undecline need', 500);
  }
}

/**
 * POST /sessions/:id/stage4/close
 */
export async function closeStage4(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId } = req.params;
    const parseResult = closeStage4RequestSchema.safeParse(req.body);
    if (!parseResult.success) {
      errorResponse(res, 'VALIDATION_ERROR', 'Invalid request body', 400, parseResult.error.issues);
      return;
    }
    const ctx = await stage4Context(req, sessionId, user.id);
    // A close after a close is "already closed" (409), whether it lost the race in the transaction
    // (Stage4CloseError) or came after the first committed and RESOLVED the session (review services#5).
    if (ctx?.closed) {
      errorResponse(res, 'CONFLICT', 'Stage 4 is already closed', 409);
      return;
    }
    if (refuse(res, ctx, 'close Stage 4')) return;

    const result = await closeStage4Service({ sessionId, seat: seatOf(ctx.participant), ...parseResult.data });

    const partnerId = await getPartnerUserId(sessionId, user.id);
    if (partnerId) {
      await notifyPartner(sessionId, partnerId, 'session.resolved', {
        closedBy: user.id,
        kind: result.kind,
        agreementIds: result.agreementIds,
      });
    }
    await publishSessionEvent(sessionId, 'session.resolved', {
      closureKind: result.kind,
      agreementIds: result.agreementIds,
    });

    const state = await buildStage4State(sessionId, user.id);
    if (!state.outcome) {
      errorResponse(res, 'INTERNAL_ERROR', 'Stage 4 closed but outcome was not available', 500);
      return;
    }
    successResponse(res, { closed: true, closedAt: result.closedAt.toISOString(), outcome: state.outcome, state });
  } catch (error) {
    if (error instanceof Stage4CloseError) {
      errorResponse(res, error.code, error.message, error.status);
      return;
    }
    logger.error('[closeStage4] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to close Stage 4', 500);
  }
}

/**
 * The legacy strategy pool: the participant's own proposals (the full pool
 * opened only for ranking, which no longer exists).
 * GET /sessions/:id/strategies
 */
export async function getStrategies(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId } = req.params;
    const participant = req.participant ?? (await resolveParticipant(sessionId, user.id));
    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { status: true } });
    if (!participant || !session) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }
    if (session.status !== 'ACTIVE') {
      successResponse(res, { strategies: [], phase: StrategyPhase.COLLECTING, aiSuggestionsAvailable: false });
      return;
    }
    const [own, needs] = await Promise.all([
      prisma.proposal.findMany({
        where: { sessionId, createdByUserId: participant.userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          description: true,
          duration: true,
          measureOfSuccess: true,
          unresolvedNeedLabels: true,
          needs: { select: { needId: true } },
        },
      }),
      loadStage4Needs(sessionId, participant),
    ]);
    const labelOf = new Map(needs.map(n => [n.id, n.label]));
    successResponse(res, {
      strategies: own.map(p => ({
        id: p.id,
        description: p.description,
        needsAddressed: [
          ...p.needs.map(n => labelOf.get(n.needId)).filter((l): l is string => Boolean(l)),
          ...p.unresolvedNeedLabels,
        ],
        duration: p.duration,
        measureOfSuccess: p.measureOfSuccess,
      })),
      phase: StrategyPhase.COLLECTING,
      aiSuggestionsAvailable: false,
      // Ranking is gone (spec §1.4): these stay false for older clients.
      myReadyToRank: false,
      partnerReadyToRank: false,
      canMarkReadyToRank: false,
      canRank: false,
      rankableStrategyCount: own.length,
    });
  } catch (error) {
    logger.error('[getStrategies] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get strategies', 500);
  }
}

/**
 * The session's agreements (formed at the Stage 4 closure; an agreement never changes once formed).
 * GET /sessions/:id/agreements
 */
export async function getAgreements(req: Request, res: Response): Promise<void> {
  try {
    const user = req.user;
    if (!user) {
      errorResponse(res, 'UNAUTHORIZED', 'Authentication required', 401);
      return;
    }
    const { id: sessionId } = req.params;
    const participant = req.participant ?? (await resolveParticipant(sessionId, user.id));
    if (!participant) {
      errorResponse(res, 'NOT_FOUND', 'Session not found', 404);
      return;
    }
    // A read: the partner, or the tombstone of one who left (TS-12, R5).
    const partner = (await getCounterpartParticipant(participant))?.userId ?? null;
    const agreements = await loadAgreements(sessionId);
    successResponse(res, {
      agreements: agreements.map(a => ({
        ...toAgreementDTO(a, participant.userId, partner),
        proposalId: a.proposalId,
      })),
    });
  } catch (error) {
    logger.error('[getAgreements] Error:', error);
    errorResponse(res, 'INTERNAL_ERROR', 'Failed to get agreements', 500);
  }
}
