/**
 * Consent Controller
 *
 * Handles consent management operations:
 * - GET /sessions/:id/consent/pending - Get pending consent requests
 * - POST /sessions/:id/consent/decide - Grant or deny consent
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
import { encryptColumnValue } from '../lib/prisma-encryption-middleware';
import { reencryptForSession } from '../lib/share-moments';
import { ErrorCode, ConsentContentType } from '@meet-without-fear/shared';
import { notifyPartner } from '../services/realtime';
import { successResponse, errorResponse } from '../utils/response';
import { partyOf, sessionParties, type SessionParty } from '../services/empathy-store';
import { getPgSqlState } from '../middleware/errors';

/** decideConsent: the row was decided by a concurrent request (rolls the decision back). */
class ConsentAlreadyDecided extends Error {}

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
 * Decide on a consent request (grant or deny) — the caller's own undecided row.
 * POST /sessions/:id/consent/decide
 *
 * A GRANTED need consent with the shared text shares the need through the
 * job's `app.need_share` (the only writer of need_share).
 */
export async function decideConsent(req: Request, res: Response): Promise<void> {
  try {
    const { consentRequestId, decision, editedContent } = req.body;
    if (!['GRANTED', 'DENIED'].includes(decision)) {
      errorResponse(res, ErrorCode.VALIDATION_ERROR, 'Decision must be GRANTED or DENIED', 400);
      return;
    }
    const caller = await consentCaller(req, res);
    if (!caller) return;
    const { me, parties, sessionId } = caller;

    const record = (await prisma.consent.findFirst({
      where: { id: consentRequestId, sessionId, userId: me.userId, decision: null },
      select: CONSENT_SELECT,
    })) as ConsentRow | null;
    if (!record) {
      errorResponse(res, ErrorCode.NOT_FOUND, 'Consent request not found', 404);
      return;
    }

    const now = new Date();
    const sharesNeed =
      decision === 'GRANTED' &&
      record.targetKind === 'NEED' &&
      !!record.needId &&
      typeof editedContent === 'string' &&
      editedContent.trim().length > 0;

    // One transaction (review services#4 / lifecycle F1; the base's "must all succeed or all fail together"): the
    // decision and, for a GRANTED need with its text, the share itself. app.need_share sees the GRANTED row written
    // here; if it refuses (the need was deleted or superseded meanwhile) the decision rolls back too, so the consent
    // stays undecided and the caller can decide again — never GRANTED with nothing shared.
    let updated: ConsentRow;
    try {
      updated = await prisma.$transaction(async tx => {
        // Only an undecided row (a concurrent decision on the same row finds none and answers 404).
        const moved = await tx.consent.updateMany({
          where: { id: record.id, decision: null },
          data: { decision: decision as 'GRANTED' | 'DENIED', decidedAt: now },
        });
        if (moved.count === 0) throw new ConsentAlreadyDecided();
        if (sharesNeed) {
          // need_share.shared_text is written under the session key (ciphertext in; TS-13) through app.need_share,
          // the owner's own definer call (work-k5fk.10.5: was the job's). Share moment (writer-principal rule): the
          // hook runs in the share's own transaction; W13 re-encrypts here.
          await tx.$executeRaw`SELECT app.need_share(${record.needId}::uuid, ${encryptColumnValue('need_share', 'shared_text', editedContent)})`;
          await reencryptForSession(
            { moment: 'need-share', sessionId, rows: [{ table: 'need_share', id: record.needId! }] },
            tx,
          );
        }
        return (await tx.consent.findUniqueOrThrow({ where: { id: record.id }, select: CONSENT_SELECT })) as ConsentRow;
      });
    } catch (error) {
      if (error instanceof ConsentAlreadyDecided) {
        errorResponse(res, ErrorCode.NOT_FOUND, 'Consent request not found', 404);
        return;
      }
      if (getPgSqlState(error) === 'P0002') {
        // app.need_share: the need was deleted or superseded since the request was made.
        errorResponse(res, ErrorCode.NOT_FOUND, 'The need this consent is for no longer exists', 404);
        return;
      }
      throw error;
    }

    let sharedContent: {
      id: string;
      sourceUserId: string;
      transformedContent: string;
      consentedAt: string;
      consentActive: boolean;
    } | null = null;
    if (sharesNeed) {
      sharedContent = {
        id: record.needId!,
        sourceUserId: me.userId,
        transformedContent: editedContent,
        consentedAt: now.toISOString(),
        consentActive: true,
      };
    }

    if (decision === 'GRANTED' && NOTIFIES_PARTNER.has(record.targetKind)) {
      const partner = parties.find(p => p.userId !== me.userId);
      if (partner?.userId) {
        await notifyPartner(sessionId, partner.userId, 'partner.consent_granted', {
          contentType: CONTENT_TYPE_OF[record.targetKind],
          consentedAt: now.toISOString(),
        });
      }
    }

    successResponse(res, {
      recorded: true,
      consentRecord: {
        id: updated.id,
        contentType: CONTENT_TYPE_OF[updated.targetKind],
        decision: updated.decision,
        decidedAt: updated.decidedAt?.toISOString() ?? null,
        revokedAt: updated.revokedAt?.toISOString() ?? null,
      },
      sharedContent,
    });
  } catch (error) {
    logger.error('[decideConsent] Error:', error);
    errorResponse(res, ErrorCode.INTERNAL_ERROR, 'Failed to record consent decision', 500);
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
