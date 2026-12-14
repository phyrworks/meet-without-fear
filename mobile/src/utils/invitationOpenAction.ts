import type { InvitationLinkOrigin } from './invitationLinkOrigin';

/**
 * What opening an invitation's screen does (work-k5fk.38 G2, M19).
 *
 * A hand-shared link opened through the verified link (the https link on our host that the OS routed to the app;
 * not proof that the user came from our website, see invitationLinkOrigin.ts) is accepted on open for a signed-in
 * user (the owner's decision): they followed a link someone sent them to join, and the first opener is its invitee anyway
 * (work-k5fk.10.8). The same invitation reaching the app any other way — the custom scheme, which any page or app
 * can open, or no link at all — asks, with Accept and Decline (M19). An invitation addressed to them — a follow-up
 * session's, delivered by push and listed in their sessions — always asks (a push tap is not a yes).
 */
export type InvitationOpenAction = 'accept' | 'ask' | 'sign-in' | 'none';

export function invitationOpenAction(
  invitation: { status: string; addressed?: boolean } | null | undefined,
  isAuthenticated: boolean,
  linkOrigin: InvitationLinkOrigin | undefined,
): InvitationOpenAction {
  if (!invitation || invitation.status !== 'PENDING') return 'none';
  if (!isAuthenticated) return 'sign-in';
  if (invitation.addressed) return 'ask';
  return linkOrigin === 'verified-link' ? 'accept' : 'ask';
}
