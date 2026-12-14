/**
 * Consent Controller
 *
 * Handles consent management operations:
 * - GET /sessions/:id/consent/pending - Get pending consent requests
 * - POST /sessions/:id/consent/revoke - Revoke previously granted consent
 * - GET /sessions/:id/consent/history - Get consent history
 *
 * Target shape (TS-10; spec §1.3 consent): a consent row names exactly one
 * target through its arc column (need_id | empathy_attempt_id | proposal_id |
 * share_offer_id | review_id); `target_kind` is generated from it and never
 * written. The decider is the target's owner (trigger T-consent-owner refuses
 * anything else with one fixed message); `decision` moves only NULL →
 * GRANTED | DENIED and GRANTED → REVOKED (T-consent-transitions). Every read
 * here is of the CALLER's own rows: there are no requester reads (spec §1.3
 * RLS "S mine(session_id, user_id) only").
 *
 * The DTO keeps the old `contentType` values (ruling R32): NEED →
 * IDENTIFIED_NEED, EMPATHY_ATTEMPT → EMPATHY_DRAFT, PROPOSAL →
 * STRATEGY_PROPOSAL, plus the two target-only kinds SHARE_OFFER →
 * CONTEXT_SHARE_OFFER and REVIEW → EMPATHY_REVIEW. `targetId` is the arc id.
 */

import { Request, Response } from 'express';
import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { ErrorCode, ConsentContentType } from '@meet-without-fear/shared';
import { notifyPartner } from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { partyOf, sessionParties, type SessionParty } from '../services/empathy-store';

type ConsentTargetKind = 'NEED' | 'EMPATHY_ATTEMPT' | 'PROPOSAL' | 'SHARE_OFFER' | 'REVIEW';

/** target_kind → the DTO's ConsentContentType (ruling R32). */
export const CONTENT_TYPE_OF: Record<ConsentTargetKind, ConsentContentType> = {
  NEED: ConsentContentType.IDENTIFIED_NEED,
  EMPATHY_ATTEMPT: ConsentContentType.EMPATHY_DRAFT,
  PROPOSAL: ConsentContentType.STRATEGY_PROPOSAL,
  SHARE_OFFER: ConsentContentType.CONTEXT_SHARE_OFFER,
  REVIEW: ConsentContentType.EMPATHY_REVIEW,
};

interface ConsentRow {
  id: string;
  targetKind: ConsentTargetKind;
  needId: string | null;
  empathyAttemptId: string | null;
  proposalId: string | null;
  shareOfferId: string | null;
  reviewId: string | null;
  decision: 'GRANTED' | 'DENIED' | 'REVOKED' | null;
  decidedAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

const CONSENT_SELECT = {
  id: true,
  targetKind: true,
  needId: true,
  empathyAttemptId: true,
  proposalId: true,
  shareOfferId: true,
  reviewId: true,
  decision: true,
  decidedAt: true,
  revokedAt: true,
  createdAt: true,
} as const;

/** The arc's target id. */
export function targetIdOf(
  r: Pick<ConsentRow, 'needId' | 'empathyAttemptId' | 'proposalId' | 'shareOfferId' | 'reviewId'>,
): string | null {
  return r.needId ?? r.empathyAttemptId ?? r.proposalId ?? r.shareOfferId ?? r.reviewId ?? null;
}

/** Kinds whose decision the co-participant learns of (they asked); a share-offer or review decision never notifies. */
const NOTIFIES_PARTNER: ReadonlySet<ConsentTargetKind> = new Set(['NEED', 'EMPATHY_ATTEMPT', 'PROPOSAL']);

async function consentCaller(
  req: Request,
  res: Response,
): Promise<{ me: SessionParty; parties: SessionParty[]; sessionId: string } | null> {
  const user = req.user;
  if (!user) {
    errorResponse(res, ErrorCode.UNAUTHORIZED, 'Authentication required', 401);
    return null;
  }
  const sessionId = req.params.id;
  const parties = await sessionParties(sessionId);
  const me = partyOf(parties, { userId: user.id });
  if (!me) {
    errorResponse(res, ErrorCode.NOT_FOUND, 'Session not found', 404);
    return null;
  }
  return { me, parties, sessionId };
}

// ============================================================================
// Controllers
// ============================================================================

/**
 * Get pending consent requests — the caller's own undecided rows.
 * GET /sessions/:id/consent/pending
 */
export async function getPendingConsents(req: Request, res: Response): Promise<void> {
  try {
    const caller = await consentCaller(req, res);
    if (!caller) return;
    const pending = (await prisma.consent.findMany({
      where: { sessionId: caller.sessionId, userId: caller.me.userId, decision: null },
      orderBy: { createdAt: 'desc' },
      select: CONSENT_SELECT,
    })) as ConsentRow[];

    successResponse(res, {
      pendingRequests: pending.map(r => ({
        id: r.id,
        contentType: CONTENT_TYPE_OF[r.targetKind],
        targetId: targetIdOf(r),
        createdAt: r.createdAt.toISOString(),
        metadata: null,
      })),
    });
  } catch (error) {
    logger.error('[getPendingConsents] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get pending consents', 500);
  }
}

/**
 * Had the revoked target already reached the partner (APIB-4 (d))? A revocation stops what has not crossed yet; it
 * does not take back what has. A need's revocation withdraws the share (`app.need_revoke_share`), so it never was;
 * an empathy statement was if any round of its direction was revealed (consent covers the direction, as
 * `app.empathy_set_status` reads it); a share offer once its context was delivered; a review's feedback is sent in the
 * transaction that records its consent. Every read is of the caller's own rows.
 */
async function alreadyDelivered(record: ConsentRow, userId: string, sessionId: string): Promise<boolean> {
  if (record.empathyAttemptId) {
    const attempt = await prisma.empathyAttempt.findFirst({
      where: { id: record.empathyAttemptId, authorUserId: userId },
      select: { subjectUserId: true },
    });
    if (!attempt) return false;
    const revealed = await prisma.empathyAttempt.count({
      where: { sessionId, authorUserId: userId, subjectUserId: attempt.subjectUserId, revealedAt: { not: null } },
    });
    return revealed > 0;
  }
  if (record.shareOfferId) {
    const offer = await prisma.contextShareOffer.findFirst({
      where: { id: record.shareOfferId, subjectUserId: userId },
      select: { deliveryStatus: true },
    });
    return !!offer && offer.deliveryStatus !== 'PENDING';
  }
  if (record.proposalId) {
    const proposal = await prisma.proposal.findFirst({
      where: { id: record.proposalId, createdByUserId: userId },
      select: { sharedAt: true },
    });
    return !!proposal?.sharedAt;
  }
  return !!record.reviewId;
}

/**
 * Revoke previously granted consent — the caller's own GRANTED row.
 * POST /sessions/:id/consent/revoke
 *
 * A need's revocation is `app.need_revoke_share(need)`: the share's
 * revoked_at and the consent's REVOKED in one transaction (spec §1.4). Every
 * other kind: GRANTED → REVOKED with revoked_at (decided_at kept). An empathy
 * statement's revocation before the reveal holds the reveal back
 * (`app.empathy_set_status` needs a GRANTED consent on the direction); a share
 * offer's before delivery holds the delivery back (`app.deliver_message`).
 * `alreadyDelivered` says when the target had reached the partner already:
 * the revocation is recorded but does not take that back.
 */
export async function revokeConsent(req: Request, res: Response): Promise<void> {
  try {
    const { consentRecordId } = req.body;
    const caller = await consentCaller(req, res);
    if (!caller) return;
    const { me, parties, sessionId } = caller;

    const record = (await prisma.consent.findFirst({
      where: { id: consentRecordId, sessionId, userId: me.userId, decision: 'GRANTED', revokedAt: null },
      select: CONSENT_SELECT,
    })) as ConsentRow | null;
    if (!record) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Granted consent record not found', 404);
      return;
    }

    let revokedAt = new Date();
    if (record.targetKind === 'NEED' && record.needId) {
      await prisma.$executeRaw`SELECT app.need_revoke_share(${record.needId}::uuid)`;
      const after = await prisma.consent.findUnique({ where: { id: record.id }, select: { revokedAt: true } });
      revokedAt = after?.revokedAt ?? revokedAt;
    } else {
      await prisma.consent.update({
        where: { id: record.id },
        data: { decision: 'REVOKED', revokedAt },
        select: { id: true },
      });
    }

    if (NOTIFIES_PARTNER.has(record.targetKind)) {
      const partner = parties.find(p => p.userId !== me.userId);
      if (partner?.userId) {
        await notifyPartner(sessionId, partner.userId, 'partner.consent_revoked', {
          contentType: CONTENT_TYPE_OF[record.targetKind],
          revokedAt: revokedAt.toISOString(),
        });
      }
    }

    successResponse(res, {
      revoked: true,
      revokedAt: revokedAt.toISOString(),
      alreadyDelivered: await alreadyDelivered(record, me.userId, sessionId),
    });
  } catch (error) {
    logger.error('[revokeConsent] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to revoke consent', 500);
  }
}

/**
 * Get consent history — the caller's own rows in this session.
 * GET /sessions/:id/consent/history
 */
export async function getConsentHistory(req: Request, res: Response): Promise<void> {
  try {
    const caller = await consentCaller(req, res);
    if (!caller) return;
    const records = (await prisma.consent.findMany({
      where: { sessionId: caller.sessionId, userId: caller.me.userId },
      orderBy: { createdAt: 'desc' },
      select: CONSENT_SELECT,
    })) as ConsentRow[];

    successResponse(res, {
      records: records.map(r => ({
        id: r.id,
        contentType: CONTENT_TYPE_OF[r.targetKind],
        targetId: targetIdOf(r),
        decision: r.decision,
        decidedAt: r.decidedAt?.toISOString() ?? null,
        revokedAt: r.revokedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
      })),
    });
  } catch (error) {
    logger.error('[getConsentHistory] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to get consent history', 500);
  }
}
