/**
 * What opening an invitation's screen does (work-k5fk.38 G2).
 *
 * A hand-shared link is accepted on open for a signed-in user, as it always was: they followed a link someone sent
 * them to join, and the first opener is its invitee anyway (work-k5fk.10.8). An invitation addressed to them — a
 * follow-up session's, delivered by push and listed in their sessions — is never accepted just because it was opened
 * (a push tap is not a yes): the screen asks, with Accept and Decline.
 */
export type InvitationOpenAction = 'accept' | 'ask' | 'sign-in' | 'none';

export function invitationOpenAction(
  invitation: { status: string; addressed?: boolean } | null | undefined,
  isAuthenticated: boolean,
): InvitationOpenAction {
  if (!invitation || invitation.status !== 'PENDING') return 'none';
  if (!isAuthenticated) return 'sign-in';
  return invitation.addressed ? 'ask' : 'accept';
}
