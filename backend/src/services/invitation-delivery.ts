/**
 * Delivering an addressed invitation to its invitee (work-k5fk.38).
 *
 * An invitation is normally a link the inviter shares by their own channels: its first signed-in opener claims it
 * (work-k5fk.10.8). A follow-up session's invitation (tending NEW_PROCESS, previous_session_id set) is different:
 * its invitee is known — the other human of the session it continues — so it is addressed to them at creation
 * (app.invitation_address_partner claims it for them) and the app delivers it the way it tells a known partner of
 * anything: an event on their user channel and a push notification. It is delivered once, when it becomes
 * acceptable — the inviter's confirmation of the session's topic moves the session CREATED → INVITED.
 *
 * The notification is content-free: the session and invitation ids, nothing of the check-in that led to it or of
 * the new session's topic. Nobody else is told: the invitation is the addressee's alone.
 */

import { logger } from '../lib/logger';
import { prisma } from '../lib/prisma';
import { publishUserEvent } from './realtime';
import { sendPushNotification } from './push';

/** The push and user-event `kind` of a delivered invitation. */
export const INVITATION_RECEIVED_KIND = 'invitation_received';

/**
 * Tell the addressee of `inviterUserId`'s pending invitation for `sessionId` that it is waiting for them — only for
 * a follow-up session's invitation (addressed at creation). Called by the inviter's request that makes the session
 * INVITED. Failures are logged, never thrown: the invitation stands, and the link still works for its addressee.
 */
export async function deliverAddressedInvitation(sessionId: string, inviterUserId: string): Promise<void> {
  try {
    const session = await prisma.session.findUnique({ where: { id: sessionId }, select: { previousSessionId: true } });
    if (!session?.previousSessionId) return;
    const invitation = await prisma.invitation.findFirst({
      where: { sessionId, invitedByUserId: inviterUserId, status: 'PENDING', claimedByUserId: { not: null } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, claimedByUserId: true },
    });
    if (!invitation?.claimedByUserId) return;
    const to = invitation.claimedByUserId;
    await publishUserEvent(to, 'session.updated', {
      sessionId,
      kind: INVITATION_RECEIVED_KIND,
      invitationId: invitation.id,
    });
    await sendPushNotification(
      to,
      'notification.pending_action',
      { kind: INVITATION_RECEIVED_KIND, invitationId: invitation.id, screen: 'invitation' },
      sessionId,
    );
  } catch (error) {
    logger.warn('[invitation-delivery] Failed to deliver an addressed invitation', { sessionId, error });
  }
}
