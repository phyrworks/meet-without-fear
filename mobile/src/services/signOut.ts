/**
 * The one sign-out routine (M17, M18, work-vvcv).
 *
 * Whatever ends a session — the Sign Out button, account deletion, an unrecoverable 401, the web storage guard, a
 * session Clerk revoked — the next account on this device must not find the previous one's data. Two parts:
 * - `signOutAccount`, the explicit sign-out: removes this device's push token while the session can still
 *   authenticate that request, ends the Clerk session, then clears the device state.
 * - `clearAccountDeviceState`, run by `signOutAccount` and again by the auth provider whenever Clerk reports the
 *   signed-in user gone or changed, so the routes that never call `signOutAccount` clear the same things.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { QueryClient } from '@tanstack/react-query';

import { disconnectAbly } from '../lib/ably';
import { clearPendingInvitation } from '../hooks/useInvitation';
import { unregisterThisDevicePushToken } from './notifications';

/** How long sign-out waits on the push-token removal before going on without it. */
const UNREGISTER_TIMEOUT_MS = 5_000;

/** AsyncStorage keys that belong to the signed-in account, by prefix (device preferences are not listed: they stay). */
const ACCOUNT_STORAGE_PREFIXES = ['mood_check_'];

/**
 * Clear what this device holds for the account: the query cache (its keys carry no user id), the realtime
 * connection (authenticated as that user), the pending invitation (else the next account claims it) and the
 * account's own AsyncStorage entries. Safe to run more than once.
 */
export async function clearAccountDeviceState(queryClient: QueryClient): Promise<void> {
  queryClient.clear();
  disconnectAbly();
  await clearPendingInvitation();
  try {
    const keys = await AsyncStorage.getAllKeys();
    const accountKeys = keys.filter((key) => ACCOUNT_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix)));
    if (accountKeys.length > 0) await AsyncStorage.multiRemove(accountKeys);
  } catch (error) {
    console.warn('[signOut] Could not clear account storage:', error);
  }
}

/** Resolves when `promise` settles or after `ms`, whichever comes first; never rejects. */
function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    promise
      .catch((error) => console.warn('[signOut] Could not remove the push token:', error))
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

/**
 * Sign out: remove this device's push token (best effort, bounded; not after an account deletion), end the Clerk
 * session, clear the device state.
 * The device state is cleared even if ending the session throws.
 */
export async function signOutAccount({
  queryClient,
  endClerkSession,
  accountDeleted = false,
}: {
  queryClient: QueryClient;
  endClerkSession: () => Promise<unknown>;
  /** The account is gone with its devices: no request for the push token (one could sign the identity up again). */
  accountDeleted?: boolean;
}): Promise<void> {
  if (!accountDeleted) await settleWithin(unregisterThisDevicePushToken(), UNREGISTER_TIMEOUT_MS);
  try {
    await endClerkSession();
  } finally {
    await clearAccountDeviceState(queryClient);
  }
}
