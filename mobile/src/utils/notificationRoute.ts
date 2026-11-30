/**
 * Where a tapped push notification opens. The backend's push payload carries `screen` and `sessionId`
 * (services/push.ts); a follow-up session's invitation, delivered to the partner it is addressed to
 * (work-k5fk.38), carries `screen: 'invitation'` and `invitationId` — it opens the invitation, since the
 * invitee is not a participant of that session until they accept.
 */
export type NotificationRoute = { path: string; mode: 'push' | 'replace' };

export function notificationRoute(data: Record<string, unknown> | undefined): NotificationRoute | null {
  const screen = typeof data?.screen === 'string' ? data.screen : undefined;
  if (screen === 'invitation') {
    const invitationId = typeof data?.invitationId === 'string' ? data.invitationId : undefined;
    return invitationId ? { path: `/invitation/${invitationId}`, mode: 'push' } : null;
  }
  const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : undefined;
  if (sessionId) return { path: `/session/${sessionId}`, mode: 'replace' };
  if (screen === 'home') return { path: '/(auth)/(tabs)', mode: 'push' };
  return null;
}
