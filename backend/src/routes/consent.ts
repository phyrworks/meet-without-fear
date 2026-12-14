/**
 * Consent Routes
 *
 * Routes for consent management operations:
 * - GET /sessions/:id/consent/pending - Get pending consent requests
 * - POST /sessions/:id/consent/revoke - Revoke previously granted consent
 * - GET /sessions/:id/consent/history - Get consent history
 */

import { Router } from 'express';
import { requireAuth, requireSessionAccess } from '../middleware/auth';
import { asyncHandler } from '../middleware/errors';
import { getPendingConsents, revokeConsent, getConsentHistory } from '../controllers/consent';

const router = Router();

/**
 * @route GET /api/v1/sessions/:id/consent/pending
 * @description Get pending consent requests
 * @access Private - requires authentication and session access
 */
router.get('/sessions/:id/consent/pending', requireAuth, requireSessionAccess, asyncHandler(getPendingConsents));

/**
 * @route POST /api/v1/sessions/:id/consent/revoke
 * @description Revoke previously granted consent
 * @access Private - requires authentication and session access
 */
router.post('/sessions/:id/consent/revoke', requireAuth, requireSessionAccess, asyncHandler(revokeConsent));

/**
 * @route GET /api/v1/sessions/:id/consent/history
 * @description Get consent history for the session
 * @access Private - requires authentication and session access
 */
router.get('/sessions/:id/consent/history', requireAuth, requireSessionAccess, asyncHandler(getConsentHistory));

export default router;
