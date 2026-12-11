/**
 * Stage 4 Routes
 *
 * Routes for the Strategic Repair stage of the Meet Without Fear process.
 * - GET /sessions/:id/strategies - The caller's own proposals
 * - GET /sessions/:id/stage4 - Get redesigned Stage 4 state
 * - POST /sessions/:id/stage4/proposals/:proposalId/share - Share one's own draft (alias: /stage4/commitments/...)
 * - POST /sessions/:id/stage4/proposals/:proposalId/remove|restore - Its creator removes or restores it
 * - GET /sessions/:id/agreements - The session's agreements
 *
 * Retired (owner decision Q5, H3 work-3q76): POST /sessions/:id/strategies, POST /sessions/:id/strategies/suggest and
 * POST /sessions/:id/stage4/proposals/suggest (404).
 *
 * The legacy agreement writes (POST /sessions/:id/agreements, POST .../agreements/:agreementId/confirm) are retired
 * (work-k5fk.39): an agreement forms only at the Stage 4 closure. So is POST /sessions/:id/stage4/unshare-selections:
 * a shared choice is never pulled back; choosing again replaces it (the earlier shared stance stays visible).
 */

import { Router } from 'express';
import { requireAuth, requireSessionAccess } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import {
  openStage4SubChat,
  getStage4SubChat,
  sendStage4SubChatMessage,
  resolveStage4SubChat,
} from '../controllers/stage4-subchat';
import {
  getStrategies,
  getStage4State,
  submitStage4ProposalSelection,
  submitStage4Selections,
  updateStage4WalkthroughNeedStatus,
  shareStage4Selections,
  shareStage4Proposal,
  removeStage4Proposal,
  restoreStage4Proposal,
  declineStage4Need,
  undeclineStage4Need,
  closeStage4,
  getAgreements,
} from '../controllers/stage4';

const router = Router();

// Get redesigned Stage 4 state
router.get('/sessions/:id/stage4', requireAuth, requireSessionAccess, asyncHandler(getStage4State));

// Submit one redesigned Stage 4 per-proposal willingness decision
router.post(
  '/sessions/:id/stage4/proposals/:proposalId/selection',
  requireAuth,
  requireSessionAccess,
  asyncHandler(submitStage4ProposalSelection),
);

// Submit redesigned Stage 4 per-proposal willingness decisions
router.post('/sessions/:id/stage4/selections', requireAuth, requireSessionAccess, asyncHandler(submitStage4Selections));

router.post(
  '/sessions/:id/stage4/walkthrough/needs/:needId',
  requireAuth,
  requireSessionAccess,
  asyncHandler(updateStage4WalkthroughNeedStatus),
);

// Share current user's Stage 4 selections with their partner
router.post(
  '/sessions/:id/stage4/share-selections',
  requireAuth,
  requireSessionAccess,
  asyncHandler(shareStage4Selections),
);

// Share one of the caller's own drafts with the partner, either kind (H3, work-3q76): its current text only. The
// commitments path is the older name of the same action (work-k5fk.37).
router.post(
  '/sessions/:id/stage4/proposals/:proposalId/share',
  requireAuth,
  requireSessionAccess,
  asyncHandler(shareStage4Proposal),
);
router.post(
  '/sessions/:id/stage4/commitments/:proposalId/share',
  requireAuth,
  requireSessionAccess,
  asyncHandler(shareStage4Proposal),
);

// Its creator removes or restores a proposal (owner decision Q2)
router.post(
  '/sessions/:id/stage4/proposals/:proposalId/remove',
  requireAuth,
  requireSessionAccess,
  asyncHandler(removeStage4Proposal),
);
router.post(
  '/sessions/:id/stage4/proposals/:proposalId/restore',
  requireAuth,
  requireSessionAccess,
  asyncHandler(restoreStage4Proposal),
);

// Mark a need as "leave for now"
router.post(
  '/sessions/:id/stage4/needs/:needId/decline',
  requireAuth,
  requireSessionAccess,
  asyncHandler(declineStage4Need),
);

// Remove a "leave for now" declination
router.delete(
  '/sessions/:id/stage4/needs/:needId/decline',
  requireAuth,
  requireSessionAccess,
  asyncHandler(undeclineStage4Need),
);

// Close redesigned Stage 4 from willingness selections
router.post('/sessions/:id/stage4/close', requireAuth, requireSessionAccess, asyncHandler(closeStage4));

// Stage 4 Sub-chat (Phase 3)
router.post('/sessions/:id/stage4/subchat', requireAuth, requireSessionAccess, asyncHandler(openStage4SubChat));
router.get(
  '/sessions/:id/stage4/subchat/:subChatId',
  requireAuth,
  requireSessionAccess,
  asyncHandler(getStage4SubChat),
);
router.post(
  '/sessions/:id/stage4/subchat/:subChatId/messages',
  requireAuth,
  requireSessionAccess,
  asyncHandler(sendStage4SubChatMessage),
);
router.post(
  '/sessions/:id/stage4/subchat/:subChatId/resolve',
  requireAuth,
  requireSessionAccess,
  asyncHandler(resolveStage4SubChat),
);

// Get anonymous strategy pool
router.get('/sessions/:id/strategies', requireAuth, requireSessionAccess, asyncHandler(getStrategies));

// Get agreements list
router.get('/sessions/:id/agreements', requireAuth, requireSessionAccess, asyncHandler(getAgreements));

export default router;
