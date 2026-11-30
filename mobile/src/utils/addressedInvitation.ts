/**
 * Invitations addressed to this user (a follow-up session's, work-k5fk.38 G8), as GET /sessions carries them
 * (`pendingInvitations`, first page). The session list shows each as "<inviter> invited you to a follow-up"; tapping
 * one opens the invitation screen, which asks before accepting (G2). The list query is refetched on every user-channel
 * event (useUserSessionUpdates), including the `invitation_received` one the delivery publishes.
 */
import type { AddressedInvitationDTO } from '@meet-without-fear/shared';

export function addressedInvitationLabel(invitation: Pick<AddressedInvitationDTO, 'inviterName'>): string {
  return invitation.inviterName
    ? `${invitation.inviterName} invited you to a follow-up`
    : 'You were invited to a follow-up';
}

export function pendingInvitationsOf(
  list: { pendingInvitations?: AddressedInvitationDTO[] } | undefined,
): AddressedInvitationDTO[] {
  return list?.pendingInvitations ?? [];
}
