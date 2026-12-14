import { useCallback, useEffect } from 'react';
import { AppState } from 'react-native';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';

import {
  getNotificationPermissionStatus,
  refreshPushRegistration,
  requestAndRegisterForPushNotifications,
} from '@/src/services/notifications';
import { useAuth } from './useAuthTypes';
import { notificationRoute } from '@/src/utils/notificationRoute';

export function useNotifications() {
  // Registration needs a signed-in account (the request is the account's). Keyed on the user id: a sign-in, an
  // account switch and a launch while signed in each register at once (the sign-out routine forgot the last one);
  // a return to the foreground registers again at most once per 12 hours (refreshPushRegistration). It never asks
  // for permission and does nothing without it.
  const { user } = useAuth();
  const userId = user?.id ?? null;
  useEffect(() => {
    if (!userId) return;
    const refresh = () => {
      refreshPushRegistration().catch(() => {
        console.warn('[notifications] Could not register this device for notifications');
      });
    };
    refresh();
    const appStateSubscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') refresh();
    });
    return () => appStateSubscription.remove();
  }, [userId]);

  useEffect(() => {
    const responseSubscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const data = response.notification.request.content.data as
        | Record<string, unknown>
        | undefined;

      const route = notificationRoute(data);
      if (!route) return;
      if (route.mode === 'replace') router.replace(route.path as never);
      else router.push(route.path as never);
    });

    return () => {
      responseSubscription.remove();
    };
  }, []);

  const shouldAskForSessionNotifications = useCallback(async () => {
    const status = await getNotificationPermissionStatus();
    return status === 'undetermined';
  }, []);

  const requestSessionNotifications = useCallback(async () => {
    try {
      return await requestAndRegisterForPushNotifications();
    } catch (error) {
      console.warn('[notifications] Failed to request push notifications:', error);
      return false;
    }
  }, []);

  return {
    shouldAskForSessionNotifications,
    requestSessionNotifications,
  };
}
