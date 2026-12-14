/**
 * Where the Inner Thoughts "Started a session with …" card goes (M32, review 2026-12-10).
 *
 * The backend keeps no branching message (the reflection DTO's `linkedAtMessageId` is always null), so the card is
 * placed at the instant the reflection was linked to the partner session (`linkedAt`). A reflection opened FROM a
 * partner session is linked when it is created, before its first message: that is not a branch, and gets no card.
 */
export interface InnerThoughtsLink {
  linkedPartnerSessionId: string | null;
  linkedAt?: string | null;
}

export function innerThoughtsBranchPoint(
  session: InnerThoughtsLink | null | undefined,
  messages: readonly { timestamp: string }[]
): { partnerSessionId: string; timestamp: string } | null {
  const partnerSessionId = session?.linkedPartnerSessionId;
  const linkedAt = session?.linkedAt;
  if (!partnerSessionId || !linkedAt) return null;

  const linkedMs = Date.parse(linkedAt);
  if (Number.isNaN(linkedMs)) return null;
  const branchedMidConversation = messages.some((m) => Date.parse(m.timestamp) <= linkedMs);
  if (!branchedMidConversation) return null;

  return { partnerSessionId, timestamp: linkedAt };
}
