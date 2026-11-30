import { useCallback, useEffect } from 'react';
import * as Notifications from 'expo-notifications';
import { router } from 'expo-router';

import {
  getNotificationPermissionStatus,
  registerForPushNotifications,
  requestAndRegisterForPushNotifications,
} from '@/src/services/notifications';
import { notificationRoute } from '@/src/utils/notificationRoute';

export function useNotifications() {
  useEffect(() => {
    let cancelled = false;

    getNotificationPermissionStatus()
      .then((status) => {
        if (cancelled || status !== 'granted') {
          return;
        }
        return registerForPushNotifications();
      })
      .catch((error) => {
        console.warn('[notifications] Failed to register existing push permission:', error);
      });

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
      cancelled = true;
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
