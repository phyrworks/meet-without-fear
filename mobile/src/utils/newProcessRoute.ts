/**
 * Where a Tending check-in that chose NEW_PROCESS goes next (work-k5fk.38 G12.2, H7).
 *
 * On a shared check-in a new process starts only when both partners choose it. The backend says which case this is
 * (`newProcess`): started (or the partner's reused); waiting for the partner to check in — nothing about their choice
 * is known or said; or not chosen by both — said only once both have checked in. When the partner had already started
 * the linked session (addressed to the caller), the caller opens its invitation: they are not in that session until
 * they accept.
 */
export const NEW_PROCESS_WAITING_FOR_PARTNER =
  'A new process starts only when you both choose it. We are waiting for your partner to check in.';
export const NEW_PROCESS_NOT_CHOSEN_BY_BOTH =
  'You did not both choose a new process, so none was started. You can talk it over and start one together later.';

export type NewProcessStatus = 'started' | 'waiting_for_partner' | 'not_chosen_by_both';

export function newProcessRoute(
  result: { newSessionId?: string; newSessionInvitationId?: string; newProcess?: NewProcessStatus },
  sessionId: string,
): { path: string; notice?: string } {
  if (result.newSessionInvitationId) return { path: `/invitation/${result.newSessionInvitationId}` };
  if (result.newSessionId) return { path: `/session/${result.newSessionId}` };
  return {
    path: `/session/${sessionId}`,
    notice:
      result.newProcess === 'not_chosen_by_both' ? NEW_PROCESS_NOT_CHOSEN_BY_BOTH : NEW_PROCESS_WAITING_FOR_PARTNER,
  };
}
