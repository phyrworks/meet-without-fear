/**
 * The one sign-out routine (M17, M18): what this device holds for the account that signs out is gone before the
 * next account signs in — its push token, its cached server data, its realtime connection, its pending invitation.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient } from '@tanstack/react-query';

const mockDel = jest.fn();
jest.mock('../../lib/api', () => ({
  del: (...args: unknown[]) => mockDel(...args),
  post: jest.fn(),
}));

const mockDisconnectAbly = jest.fn();
jest.mock('../../lib/ably', () => ({
  disconnectAbly: () => mockDisconnectAbly(),
}));

import { clearAccountDeviceState, signOutAccount } from '../signOut';

function cacheWithAccountData(): QueryClient {
  const queryClient = new QueryClient();
  queryClient.setQueryData(['sessions', 'list'], [{ id: 'session-of-a' }]);
  return queryClient;
}

describe('signOutAccount', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    mockDel.mockResolvedValue({ registered: false });
  });

  it("removes this device's push token while the session can still authenticate, then ends it", async () => {
    const order: string[] = [];
    mockDel.mockImplementation(async () => {
      order.push('unregister');
      return { registered: false };
    });
    const endClerkSession = jest.fn(async () => {
      order.push('end-session');
    });

    await signOutAccount({ queryClient: cacheWithAccountData(), endClerkSession });

    // The named token only: the account's other devices keep their notifications.
    expect(mockDel).toHaveBeenCalledWith('/auth/push-token', { data: { pushToken: 'ExponentPushToken[mock]' } });
    expect(order).toEqual(['unregister', 'end-session']);
  });

  it('clears the cached data, the realtime connection and the pending invitation', async () => {
    const queryClient = cacheWithAccountData();
    await AsyncStorage.setItem('pending_invitation', 'invitation-for-a');
    await AsyncStorage.setItem('mood_check_session-of-a', JSON.stringify({ completedAt: 1 }));
    await AsyncStorage.setItem('app_appearance', 'dark');

    await signOutAccount({ queryClient, endClerkSession: jest.fn(async () => {}) });

    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
    expect(mockDisconnectAbly).toHaveBeenCalled();
    expect(await AsyncStorage.getItem('pending_invitation')).toBeNull();
    expect(await AsyncStorage.getItem('mood_check_session-of-a')).toBeNull();
    // A device preference is not the account's: it stays.
    expect(await AsyncStorage.getItem('app_appearance')).toBe('dark');
  });

  it('still signs out and clears when the unregister fails', async () => {
    mockDel.mockRejectedValue(new Error('offline'));
    const queryClient = cacheWithAccountData();
    const endClerkSession = jest.fn(async () => {});

    await signOutAccount({ queryClient, endClerkSession });

    expect(endClerkSession).toHaveBeenCalled();
    expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
  });

  it('does not wait on an unregister that never answers', async () => {
    jest.useFakeTimers();
    try {
      mockDel.mockReturnValue(new Promise(() => {}));
      const endClerkSession = jest.fn(async () => {});

      const done = signOutAccount({ queryClient: cacheWithAccountData(), endClerkSession });
      await jest.advanceTimersByTimeAsync(10_000);
      await done;

      expect(endClerkSession).toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('clearAccountDeviceState', () => {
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
    await signOutAccount({ queryClient: cacheWithAccountData(), endClerkSession, accountDeleted: true });
    expect(mockDel).not.toHaveBeenCalled();
    expect(endClerkSession).toHaveBeenCalled();
  });
});
