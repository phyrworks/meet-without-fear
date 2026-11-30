/**
 * Where a Tending check-in that chose NEW_PROCESS goes next (work-k5fk.38 G12.2).
 *
 * On a shared check-in a new process starts only when both partners choose it: the caller's choice alone starts
 * nothing, and that is said plainly rather than dropped silently. When the partner had already started the linked
 * session (addressed to the caller), the caller opens its invitation — they are not in that session until they accept.
 */
export const NEW_PROCESS_NEEDS_BOTH =
  'A new process starts only when you both choose it, so it has not started. You can talk it over and start one together later.';

export function newProcessRoute(
  result: { newSessionId?: string; newSessionInvitationId?: string },
  sessionId: string,
): { path: string; notice?: string } {
  if (result.newSessionInvitationId) return { path: `/invitation/${result.newSessionInvitationId}` };
  if (result.newSessionId) return { path: `/session/${result.newSessionId}` };
  return { path: `/session/${sessionId}`, notice: NEW_PROCESS_NEEDS_BOTH };
}
