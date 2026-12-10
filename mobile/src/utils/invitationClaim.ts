/**
 * What the inviter is told about who opened their invitation (work-k5fk.35 C13). The first signed-in person to
 * open an invitation claims it: only they can accept or decline it (work-k5fk.10.8). The session state carries
 * the claimant to the inviter only (invitation.claimedBy), while the invitation is PENDING or DECLINED. An invitation
 * addressed to a known partner (work-k5fk.38) is claimed for them from the start; until they open it (claimedBy.openedAt)
 * the inviter is told it was sent to them.
 */
import type { InvitationClaimantDTO } from '@meet-without-fear/shared';

export function invitationClaimDescription(
  invitation: { isInviter: boolean; status: string; claimedBy?: InvitationClaimantDTO } | null | undefined,
): string | null {
  if (!invitation?.isInviter || !invitation.claimedBy) return null;
  const who = invitation.claimedBy.name || 'Someone';
  if (invitation.status === 'PENDING') {
    // An invitation addressed to them (a follow-up's, work-k5fk.38) is theirs before they open it: "sent", not "opened".
    if (!invitation.claimedBy.openedAt) return `Sent to ${who}.`;
    return `${who} opened your invitation. They haven't joined yet; only they can accept it now.`;
  }
  if (invitation.status === 'DECLINED') return `${who} opened your invitation and declined it.`;
  return null;
}
