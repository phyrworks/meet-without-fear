import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import * as Notifications from 'expo-notifications';

import { deleteDetached, post } from '@/src/lib/api';
import type { UpdatePushTokenRequest, UpdatePushTokenResponse } from '@meet-without-fear/shared';

Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

export type NotificationPermissionStatus = Notifications.PermissionStatus | 'unavailable';

export function canUsePushNotifications(): boolean {
  return Platform.OS === 'ios' || Platform.OS === 'android';
}

export async function getNotificationPermissionStatus(): Promise<NotificationPermissionStatus> {
  if (!canUsePushNotifications() || !Device.isDevice) {
    return 'unavailable';
  }

  const permission = await Notifications.getPermissionsAsync();
  return permission.status;
}

export async function requestNotificationPermission(): Promise<boolean> {
  if (!canUsePushNotifications() || !Device.isDevice) {
    return false;
  }

  const { status } = await Notifications.requestPermissionsAsync();
  return status === 'granted';
}

/** How often a signed-in device re-registers its token when it returns to the foreground. */
const REREGISTER_INTERVAL_MS = 12 * 60 * 60 * 1000;

/** When this app run last registered its token for the signed-in account; null after any sign-out. */
let lastRegisteredAt: number | null = null;
/** Bumped by every sign-out, so a registration still in flight then cannot mark the next account registered. */
let registrationEpoch = 0;
let refreshInFlight: Promise<boolean> | null = null;

/**
 * Register this device's token if the user already allowed notifications (never asks), unless this app run
 * registered it for this account less than 12 hours ago. The server stops using a token not refreshed for 90 days
 * and one whose sign-in has ended, so a device in use keeps refreshing: at sign-in, at launch, and on each return to
 * the foreground (useNotifications). Call only while signed in.
 */
export function refreshPushRegistration(): Promise<boolean> {
  if (lastRegisteredAt !== null && Date.now() - lastRegisteredAt < REREGISTER_INTERVAL_MS) {
    return Promise.resolve(false);
  }
  if (!refreshInFlight) {
    const registration: Promise<boolean> = registerForPushNotifications().finally(() => {
      // Only its own: after a sign-out the next account's registration may be the one in flight.
      if (refreshInFlight === registration) refreshInFlight = null;
    });
    refreshInFlight = registration;
  }
  return refreshInFlight;
}

/** Forget the last registration (the sign-out routine, every way a session ends): the next account registers at once. */
export function forgetPushRegistration(): void {
  lastRegisteredAt = null;
  registrationEpoch += 1;
  // A registration still in flight belongs to the account that just signed out; the next one must not join it (AR2-11).
  refreshInFlight = null;
}

export async function registerForPushNotifications(): Promise<boolean> {
  const epoch = registrationEpoch;
  if (!canUsePushNotifications() || !Device.isDevice) {
    return false;
  }

  const permission = await Notifications.getPermissionsAsync();
  if (permission.status !== 'granted') {
    return false;
  }

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync('default', {
      name: 'default',
      importance: Notifications.AndroidImportance.MAX,
    });
  }

  const projectId =
    Constants.expoConfig?.extra?.eas?.projectId ??
    Constants.easConfig?.projectId;

  const token = await Notifications.getExpoPushTokenAsync({ projectId });
  const platform = Platform.OS === 'android' ? 'android' : 'ios';
  registeredPushToken = token.data;

  const response = await post<UpdatePushTokenResponse, UpdatePushTokenRequest>(
    '/auth/push-token',
    {
      pushToken: token.data,
      platform,
    }
  );

  if (epoch === registrationEpoch) lastRegisteredAt = Date.now();
  return response.registered;
}

/** The token this app run registered, so sign-out can name it without asking Expo again. */
let registeredPushToken: string | null = null;

/** This device's Expo push token, if it has permission (it never registered otherwise). */
async function currentDevicePushToken(): Promise<string | null> {
  if (!canUsePushNotifications() || !Device.isDevice) return null;
  const permission = await Notifications.getPermissionsAsync();
  if (permission.status !== 'granted') return null;
  const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
  return (await Notifications.getExpoPushTokenAsync({ projectId })).data;
}

/**
 * Start removing this device's push token from the account that is signing out (M17), and return at once: sign-out
 * never waits for it. It names the token, so the account's other devices keep their notifications.
 *
 * Best effort and silent. The session token is asked for first, before anything else is awaited, so the request
 * can still authenticate if it gets out before the session ends; if it does not, nothing is sent. It goes through
 * `deleteDetached` (no refresh, no sign-out on a 401), and its outcome writes nothing: no cache, no navigation, no
 * message, so a late answer cannot reach the next account. The server makes this correct without it (a token
 * moves to whoever registers it next; batch A and the backend's session binding).
 */
export function startPushTokenUnregister(getSessionToken: () => Promise<string | null>): void {
  const sessionToken = getSessionToken();
  // Taken now, not after the request: a late answer must not forget a token the next account registered.
  const remembered = registeredPushToken;
  registeredPushToken = null;
  void (async () => {
    try {
      const [token, pushToken] = await Promise.all([sessionToken, remembered ?? currentDevicePushToken()]);
      if (!token || !pushToken) return;
      await deleteDetached('/auth/push-token', token, { pushToken });
    } catch {
      // Ignored on purpose; the error can carry the request's headers, so it is not logged either.
    }
  })();
}

/**
 * Remove this app's notifications from the tray and clear the icon badge (AR1-11): what was delivered belongs to the
 * account that signed out. Local only, no request; never rejects (a platform without the call is skipped).
 */
export async function dismissDeliveredNotifications(): Promise<void> {
  if (!canUsePushNotifications()) return;
  await Promise.allSettled([
    (async () => Notifications.dismissAllNotificationsAsync())(),
    (async () => Notifications.setBadgeCountAsync(0))(),
  ]);
}

export async function requestAndRegisterForPushNotifications(): Promise<boolean> {
  const granted = await requestNotificationPermission();
  if (!granted) {
    return false;
  }

  return registerForPushNotifications();
}
