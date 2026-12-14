/**
 * Which of a user's push tokens the job may send to (owner decision 2026-12-14, work-vvcv).
 *
 * Sign-out never waits on the server: the device ends its session at once and its unregister request is
 * fire-and-forget. So the server must be right without it. A token is used only when
 *   (a) it was registered within PUSH_TOKEN_MAX_AGE_DAYS (user_device.last_seen_at, stamped by app.claim_push_token
 *       on each registration), and
 *   (b) the Clerk sign-in session it was registered in (user_device.auth_session_id, the verified token's sid) is
 *       still active.
 *
 * The backend has no Clerk webhooks, so (b) asks Clerk (`clerkClient.sessions.getSession`, @clerk/backend 2.x), with
 * the answer cached in memory per session for SESSION_STATUS_FRESH_MS; a lookup gets CLERK_LOOKUP_TIMEOUT_MS and a
 * slower one counts as a lookup failure. A session that is no longer active (or that
 * Clerk no longer knows: 404) is ended: its token is not used and is cleared, by the worker, only while the row still
 * holds that token with that session (AR2-6: the owner may have signed in again and re-registered it meanwhile). When Clerk cannot be asked, a cached answer up to
 * SESSION_STATUS_STALE_MS old is used; without one the token is not used (fail closed), nothing is cleared, and a
 * count is logged with no ids. A token with no recorded session is used only under the e2e auth bypass, where there is
 * no Clerk session to check. A Clerk `session.ended` webhook would be the better signal
 * (docs/architecture/integrations.md).
 */

import { isE2EBypassEnabled } from '../lib/e2e-bypass';
import { logger } from '../lib/logger';
import { clearEndedSessionTokenAsWorker } from './user-settings';

/** A token is used only when it was registered within this many days. */
export const PUSH_TOKEN_MAX_AGE_DAYS = 90;
/** A session's status is asked of Clerk at most once in this window. */
export const SESSION_STATUS_FRESH_MS = 5 * 60_000;
/** When Clerk cannot be asked, a cached answer up to this old is still used. */
export const SESSION_STATUS_STALE_MS = 60 * 60_000;
/**
 * A Clerk session lookup that has not answered in this long is a lookup failure (AR2-7): the stale cache or fail-closed
 * rule below applies. It bounds how long one device's check can hold a push send.
 */
export const CLERK_LOOKUP_TIMEOUT_MS = 2_000;

/** One of the recipient's devices, as the worker reads it (user-settings.ts pushDevicesAsWorker). */
export interface PushDevice {
  pushToken: string;
  authSessionId: string | null;
  lastSeenAt: Date | null;
}

/** active: send. pending: not yet (no send, no clear). ended: no send, clear. unknown: Clerk could not be asked. */
type SessionVerdict = 'active' | 'pending' | 'ended';

const cache = new Map<string, { verdict: SessionVerdict; at: number }>();

/** Tests: forget every cached answer. */
export function resetSessionStatusCache(): void {
  cache.clear();
}

function verdictOf(status: string): SessionVerdict {
  if (status === 'active') return 'active';
  if (status === 'pending') return 'pending';
  // ended, removed, revoked, expired, abandoned, replaced — and any status this code does not know
  return 'ended';
}

/** `p`, or a rejection (not a 404: a lookup failure) once CLERK_LOOKUP_TIMEOUT_MS has passed. */
async function withinLookupTimeout<T>(p: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Clerk session lookup timed out')), CLERK_LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The session's verdict, from the cache or Clerk; null when Clerk could not be asked and nothing usable is cached. */
async function sessionVerdict(sessionId: string, now: number): Promise<SessionVerdict | null> {
  const cached = cache.get(sessionId);
  if (cached && now - cached.at < SESSION_STATUS_FRESH_MS) return cached.verdict;
  try {
    const { clerkClient } = await import('@clerk/express');
    const session = await withinLookupTimeout(clerkClient.sessions.getSession(sessionId));
    const verdict = verdictOf(session.status);
    cache.set(sessionId, { verdict, at: now });
    return verdict;
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) {
      cache.set(sessionId, { verdict: 'ended', at: now });
      return 'ended';
    }
    if (cached && now - cached.at < SESSION_STATUS_STALE_MS) return cached.verdict;
    return null;
  }
}

/**
 * The tokens of `devices` the job may send to now (rules above). Clears, as the worker, each token whose sign-in
 * session has ended.
 */
export async function deliverableTokens(userId: string, devices: PushDevice[], now = new Date()): Promise<string[]> {
  const at = now.getTime();
  const maxAgeMs = PUSH_TOKEN_MAX_AGE_DAYS * 86_400_000;
  const out: string[] = [];
  let unknown = 0;
  for (const d of devices) {
    if (!d.lastSeenAt || at - d.lastSeenAt.getTime() > maxAgeMs) continue;
    if (!d.authSessionId) {
      if (isE2EBypassEnabled()) out.push(d.pushToken);
      continue;
    }
    const verdict = await sessionVerdict(d.authSessionId, at);
    if (verdict === 'active') out.push(d.pushToken);
    // Compare-and-clear (AR2-6): skipped if the owner has since re-registered this token under a new session.
    else if (verdict === 'ended') await clearEndedSessionTokenAsWorker(userId, d.pushToken, d.authSessionId);
    else if (verdict === null) unknown += 1;
  }
  if (unknown > 0) {
    // No ids: the count is what operations needs to see the gate failing closed.
    logger.warn('[Push] sign-in session status unavailable; tokens not used', { count: unknown });
  }
  return out;
}
