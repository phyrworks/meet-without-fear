/**
 * The one sign-out routine (M17, M18, work-vvcv).
 *
 * Whatever ends a session — the Sign Out button, account deletion, an unrecoverable 401, the web storage guard, a
 * session Clerk revoked — the next account on this device must not find the previous one's data. Two parts:
 * - `signOutAccount`, the explicit sign-out: starts removing this device's push token (never waited for), clears the
 *   device state and ends the Clerk session at once. Nothing waits on a request to our server.
 * - `clearAccountDeviceState`, run by `signOutAccount` and again by the auth provider whenever Clerk reports the
 *   signed-in user gone or changed, so the routes that never call `signOutAccount` clear the same things.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { QueryClient } from '@tanstack/react-query';

import { disconnectAbly } from '../lib/ably';
import { clearPendingInvitation } from '../hooks/useInvitation';
import { dismissDeliveredNotifications, forgetPushRegistration, startPushTokenUnregister } from './notifications';

/** AsyncStorage keys that belong to the signed-in account, by prefix (device preferences are not listed: they stay). */
const ACCOUNT_STORAGE_PREFIXES = ['mood_check_'];

/**
 * Clear what this device holds for the account: the query cache (its keys carry no user id), the realtime
 * connection (authenticated as that user), the record of its push registration, the notifications in the tray and
 * the icon badge (AR1-11), the pending invitation (else the next account claims it) and the account's own
 * AsyncStorage entries. All local: no request to the server. Safe to run more than once.
 */
export async function clearAccountDeviceState(queryClient: QueryClient): Promise<void> {
  queryClient.clear();
  disconnectAbly();
  forgetPushRegistration();
  const notificationsDismissed = dismissDeliveredNotifications();
  await clearPendingInvitation();
  try {
    const keys = await AsyncStorage.getAllKeys();
    const accountKeys = keys.filter((key) => ACCOUNT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix)));
    if (accountKeys.length > 0) await AsyncStorage.multiRemove(accountKeys);
  } catch (error) {
    console.warn('[signOut] Could not clear account storage:', error);
  }
  await notificationsDismissed;
}

/**
 * Sign out, with no request to our server in front of it:
 * 1. start removing this device's push token (fire-and-forget; not after an account deletion);
 * 2. clear the device state — its synchronous part (query cache, realtime) runs before this function first awaits;
 * 3. end the Clerk session, started in the same tick, so neither waits on the other.
 * The device is cleared first because a screen still mounted would only show the account's data for as long as it
 * stays on the device: clearing it before Clerk answers removes it at once. A mounted query may refetch in the moment
 * before Clerk answers; the auth provider clears again when Clerk reports the session gone (useAuthProviderClerk),
 * and that sign-in change also unmounts the account's screens.
 * Rejects if ending the session fails; the device is cleared either way.
 */
export async function signOutAccount({
  queryClient,
  endClerkSession,
  getSessionToken,
  accountDeleted = false,
}: {
  queryClient: QueryClient;
  endClerkSession: () => Promise<unknown>;
  /** The ending session's token, for the push-token request; asked for before the session ends. */
  getSessionToken: () => Promise<string | null>;
  /** The account is gone with its devices: no request for the push token (one could sign the identity up again). */
  accountDeleted?: boolean;
}): Promise<void> {
  if (!accountDeleted) startPushTokenUnregister(getSessionToken);
  const cleared = clearAccountDeviceState(queryClient);
  const ended = endClerkSession();
  const [, sessionEnd] = await Promise.allSettled([cleared, ended]);
  if (sessionEnd.status === 'rejected') throw sessionEnd.reason;
}
