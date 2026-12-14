/**
 * Realtime privacy helpers.
 *
 * Session-channel events are broadcast to both participants. Since M3 (review
 * 2026-12-10) the backend publishes an event with a recipient (`forUserId`, or an
 * inline message's `forUserId`) on that recipient's own user channel instead
 * (backend/src/services/realtime.ts addresseeOf), and useRealtime never handles
 * an addressed event from the session channel. The checks below remain as a
 * second line in the screen handlers.
 */

export type AddressedRealtimePayload = {
  forUserId?: unknown;
  message?: unknown;
};

/** The one user a payload is addressed to, if any: an inline message's `forUserId`, else `forUserId`. */
export function realtimePayloadAddressee(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') return undefined;

  const addressedPayload = payload as AddressedRealtimePayload;

  const forUserId = typeof addressedPayload.forUserId === 'string' && addressedPayload.forUserId
    ? addressedPayload.forUserId
    : undefined;
  const message = addressedPayload.message && typeof addressedPayload.message === 'object'
    ? addressedPayload.message as { forUserId?: unknown }
    : undefined;
  const messageForUserId = typeof message?.forUserId === 'string' && message.forUserId
    ? message.forUserId
    : undefined;

  return messageForUserId ?? forUserId;
}

export function isRealtimePayloadAddressedToCurrentUser(
  payload: unknown,
  currentUserId: string | null | undefined
): boolean {
  const recipientId = realtimePayloadAddressee(payload);
  if (!recipientId) return true;

  return !!currentUserId && recipientId === currentUserId;
}

export function canInsertRealtimeMessageForCurrentUser(
  message: ({ forUserId?: unknown; [key: string]: unknown }) | null | undefined,
  currentUserId: string | null | undefined
): boolean {
  if (!message) return false;
  return isRealtimePayloadAddressedToCurrentUser({ message }, currentUserId);
}
