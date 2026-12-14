/**
 * Push-token registration (AR1-11 follow-up, M17): a signed-in device whose user already granted notifications
 * registers its token at sign-in or launch, and again when the app returns to the foreground, at most once per
 * 12 hours. The server stops using tokens not refreshed for 90 days, so an active device must keep refreshing; a
 * signed-out device never registers.
 */
import { renderHook, act, waitFor } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import * as Notifications from 'expo-notifications';

const mockPost = jest.fn();
jest.mock('@/src/lib/api', () => ({
  post: (...args: unknown[]) => mockPost(...args),
  deleteDetached: jest.fn(),
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn(), replace: jest.fn() } }));

let mockUser: { id: string } | null = { id: 'user-a' };
jest.mock('../useAuthTypes', () => ({
  useAuth: () => ({ user: mockUser }),
}));

// eslint-disable-next-line import/first
import { useNotifications } from '../useNotifications';
// eslint-disable-next-line import/first
import { forgetPushRegistration } from '../../services/notifications';

const registrations = () => mockPost.mock.calls.filter(([url]) => url === '/auth/push-token');

let appStateListener: ((state: AppStateStatus) => void) | null = null;
const HOUR = 60 * 60 * 1000;
let now = Date.UTC(2026, 11, 14, 9, 0, 0);

async function returnToForeground() {
  await act(async () => {
    appStateListener?.('background');
    appStateListener?.('active');
    await Promise.resolve();
  });
}

describe('useNotifications registration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    forgetPushRegistration();
    mockUser = { id: 'user-a' };
    mockPost.mockResolvedValue({ registered: true });
    (Notifications.getPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'granted' });
    appStateListener = null;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
      appStateListener = listener as (state: AppStateStatus) => void;
      return { remove: jest.fn() } as never;
    });
    jest.spyOn(Date, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('registers once at sign-in when notifications are already allowed', async () => {
    renderHook(() => useNotifications());

    await waitFor(() => expect(registrations()).toHaveLength(1));
    expect(registrations()[0][1]).toEqual({ pushToken: 'ExponentPushToken[mock]', platform: 'ios' });
  });

  it('never registers while signed out, not even when the app comes back to the foreground', async () => {
    mockUser = null;
    renderHook(() => useNotifications());
    await returnToForeground();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(registrations()).toHaveLength(0);
  });

  it('registers again on returning to the foreground, at most once per 12 hours', async () => {
    renderHook(() => useNotifications());
    await waitFor(() => expect(registrations()).toHaveLength(1));

    now += 11 * HOUR;
    await returnToForeground();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(registrations()).toHaveLength(1);

    now += 2 * HOUR;
    await returnToForeground();
    await waitFor(() => expect(registrations()).toHaveLength(2));
  });

  it('does not register when the user has not allowed notifications (it never asks from here)', async () => {
    (Notifications.getPermissionsAsync as jest.Mock).mockResolvedValue({ status: 'denied' });
    renderHook(() => useNotifications());
    now += 13 * HOUR;
    await returnToForeground();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(registrations()).toHaveLength(0);
    expect(Notifications.requestPermissionsAsync).not.toHaveBeenCalled();
  });

  it('a new sign-in registers at once: the sign-out routine forgets the last registration', async () => {
    const { rerender } = renderHook(() => useNotifications());
    await waitFor(() => expect(registrations()).toHaveLength(1));

    mockUser = null;
    rerender({});
    forgetPushRegistration(); // what clearAccountDeviceState runs at every sign-out
    now += 1 * HOUR;
    mockUser = { id: 'user-b' };
    rerender({});

    await waitFor(() => expect(registrations()).toHaveLength(2));
  });
});
