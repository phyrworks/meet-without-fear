/**
 * The one sign-out routine (M17, M18): the session ends on the device at once and what the device holds for the
 * account is gone — its cached server data, its realtime connection, its pending invitation. Removing the push token
 * is a request sign-out starts and never waits for; the server's token rules make that correct.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient } from '@tanstack/react-query';

const mockDeleteDetached = jest.fn();
const mockPost = jest.fn();
jest.mock('../../lib/api', () => ({
  deleteDetached: (...args: unknown[]) => mockDeleteDetached(...args),
  del: jest.fn(),
  post: (...args: unknown[]) => mockPost(...args),
}));

// AR1-11: the notifications already on the device belong to the account that signed out.
const mockDismissAll = jest.fn(() => Promise.resolve());
const mockSetBadgeCount = jest.fn(() => Promise.resolve(true));
jest.mock('expo-notifications', () => ({
  setNotificationHandler: jest.fn(),
  getPermissionsAsync: jest.fn(() => Promise.resolve({ status: 'granted' })),
  getExpoPushTokenAsync: jest.fn(() => Promise.resolve({ data: 'ExponentPushToken[mock]' })),
  setNotificationChannelAsync: jest.fn(),
  AndroidImportance: { MAX: 5 },
  dismissAllNotificationsAsync: () => mockDismissAll(),
  setBadgeCountAsync: (count: number) => mockSetBadgeCount(count),
}));

const mockDisconnectAbly = jest.fn();
jest.mock('../../lib/ably', () => ({
  disconnectAbly: () => mockDisconnectAbly(),
}));

// eslint-disable-next-line import/first
import { clearAccountDeviceState, signOutAccount } from '../signOut';
// eslint-disable-next-line import/first
import { refreshPushRegistration } from '../notifications';

function cacheWithAccountData(): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(['sessions', 'list'], [{ id: 'session-of-a' }]);
  return queryClient;
}

/** Let every queued promise callback run. */
async function flushPromises(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const getSessionToken = jest.fn(async () => 'session-token-of-a');

describe('signOutAccount', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    mockDeleteDetached.mockResolvedValue(undefined);
  });

  it('ends the session at once while the push-token request is still out, with no timer', async () => {
    jest.useFakeTimers();
    try {
      mockDeleteDetached.mockReturnValue(new Promise(() => {})); // the request never answers
      const queryClient = cacheWithAccountData();
      const endClerkSession = jest.fn(async () => {});

      // No timer is advanced: sign-out must finish on promise callbacks alone.
      await signOutAccount({ queryClient, endClerkSession, getSessionToken });

      expect(endClerkSession).toHaveBeenCalled();
      expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
      // The request did go out, naming this device's token only, under the session that is ending.
      expect(mockDeleteDetached).toHaveBeenCalledWith('/auth/push-token', 'session-token-of-a', {
        pushToken: 'ExponentPushToken[mock]',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it("clears the device before Clerk answers: the account's data does not wait on the session ending", async () => {
    const queryClient = cacheWithAccountData();
    let finishSessionEnd: () => void = () => {};
    const endClerkSession = jest.fn(() => new Promise<void>((resolve) => (finishSessionEnd = resolve)));

    const done = signOutAccount({ queryClient, endClerkSession, getSessionToken });
    await flushPromises();

    expect(endClerkSession).toHaveBeenCalled();
    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
    expect(mockDisconnectAbly).toHaveBeenCalled();

    finishSessionEnd();
    await done;
  });

  it('clears the cached data, the realtime connection and the pending invitation', async () => {
    const queryClient = cacheWithAccountData();
    await AsyncStorage.setItem('pending_invitation', 'invitation-for-a');
    await AsyncStorage.setItem('mood_check_session-of-a', JSON.stringify({ completedAt: 1 }));
    await AsyncStorage.setItem('app_appearance', 'dark');

    await signOutAccount({ queryClient, endClerkSession: jest.fn(async () => {}), getSessionToken });

    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
    expect(mockDisconnectAbly).toHaveBeenCalled();
    expect(await AsyncStorage.getItem('pending_invitation')).toBeNull();
    expect(await AsyncStorage.getItem('mood_check_session-of-a')).toBeNull();
    // A device preference is not the account's: it stays.
    expect(await AsyncStorage.getItem('app_appearance')).toBe('dark');
  });

  it("a late or failed push-token request changes nothing for the next account", async () => {
    const queryClient = cacheWithAccountData();
    let failLate: (error: Error) => void = () => {};
    mockDeleteDetached.mockReturnValue(new Promise((_resolve, reject) => (failLate = reject)));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await signOutAccount({ queryClient, endClerkSession: jest.fn(async () => {}), getSessionToken });
    // The next account signs in and loads its data before the old request fails.
    queryClient.setQueryData(['sessions', 'list'], [{ id: 'session-of-b' }]);
    failLate(new Error('401 Unauthorized'));
    await flushPromises();

    expect(queryClient.getQueryData(['sessions', 'list'])).toEqual([{ id: 'session-of-b' }]);
    expect(mockDisconnectAbly).toHaveBeenCalledTimes(1);
    // Nothing about the failure is logged with the error (it can carry the request's headers).
    for (const call of warn.mock.calls) expect(call).toHaveLength(1);
    warn.mockRestore();
  });

  it('still clears the device when ending the session throws', async () => {
    const queryClient = cacheWithAccountData();
    const endClerkSession = jest.fn(async () => {
      throw new Error('clerk unreachable');
    });

    await expect(signOutAccount({ queryClient, endClerkSession, getSessionToken })).rejects.toThrow(
      'clerk unreachable'
    );
    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
  });
});

describe('clearAccountDeviceState', () => {
  it('removes the notifications already shown and clears the badge, with no request to the server (AR1-11)', async () => {
    jest.clearAllMocks();
    await clearAccountDeviceState(cacheWithAccountData());

    expect(mockDismissAll).toHaveBeenCalledTimes(1);
    expect(mockSetBadgeCount).toHaveBeenCalledWith(0);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockDeleteDetached).not.toHaveBeenCalled();
  });

  it('still clears everything else when the system refuses to dismiss them', async () => {
    jest.clearAllMocks();
    mockDismissAll.mockImplementationOnce(() => Promise.reject(new Error('UnavailabilityError')));
    mockSetBadgeCount.mockImplementationOnce(() => Promise.reject(new Error('UnavailabilityError')));
    const queryClient = cacheWithAccountData();
    await AsyncStorage.setItem('pending_invitation', 'invitation-for-a');

    await expect(clearAccountDeviceState(queryClient)).resolves.toBeUndefined();

    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
    expect(await AsyncStorage.getItem('pending_invitation')).toBeNull();
  });

  it("forgets this device's last push registration, so the next account registers at once", async () => {
    mockPost.mockResolvedValue({ registered: true });
    await refreshPushRegistration();
    await refreshPushRegistration(); // within 12 hours: not sent again
    expect(mockPost).toHaveBeenCalledTimes(1);

    await clearAccountDeviceState(cacheWithAccountData());
    await refreshPushRegistration();
    expect(mockPost).toHaveBeenCalledTimes(2);
  });

  it('can run twice (the explicit sign-out and the auth-state change both run it)', async () => {
    const queryClient = cacheWithAccountData();
    await clearAccountDeviceState(queryClient);
    await clearAccountDeviceState(queryClient);
    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
  });
});

describe('signOutAccount after an account deletion', () => {
  it('makes no push-token request: the account and its devices are gone already', async () => {
    jest.clearAllMocks();
    const endClerkSession = jest.fn(async () => {});
    await signOutAccount({
      queryClient: cacheWithAccountData(),
      endClerkSession,
      getSessionToken,
      accountDeleted: true,
    });
    await flushPromises();
    expect(mockDeleteDetached).not.toHaveBeenCalled();
    expect(getSessionToken).not.toHaveBeenCalled();
    expect(endClerkSession).toHaveBeenCalled();
  });
});
