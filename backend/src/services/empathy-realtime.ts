/**
 * Stage 2 realtime nudges (TS-10, I1 / Ruling R36).
 *
 * A Stage 2 event without an addressee goes out on the SESSION channel, which
 * both participants' devices receive; an addressed one (`forUserId`) goes out on
 * the addressee's own user channel (M3, realtime.ts addresseeOf), where
 * mobile's session hook (mobile/src/hooks/useRealtime.ts) takes the events of
 * its session and hands them to UnifiedSessionScreen `onSessionEvent` like any
 * other. `excludeUserId` is still a client-side filter. Either way a Stage 2
 * payload carries no row content: the envelope, ids, direction status. Never a
 * status DTO (it holds the recipient's own unrevealed round), shared or draft
 * text, feedback, or a private AI note — the client refetches.
 *
 * `pingStage2Refresh` is the content-free stand-in for a private payload: an
 * addressed `empathy.status_updated` with no `empathyStatus`, on which mobile
 * invalidates the addressed user's empathy status and Stage 2 messages and
 * refetches them over the authenticated API.
 */
import { publishSessionEvent } from './realtime';

export async function pingStage2Refresh(sessionId: string, userId: string): Promise<void> {
  await publishSessionEvent(sessionId, 'empathy.status_updated', { stage: 2, forUserId: userId });
}
