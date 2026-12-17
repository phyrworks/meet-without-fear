/**
 * useAuth Hook Tests
 *
 * Tests for the simplified Clerk-first authentication hook.
 */

import React from 'react';
import { renderHook, waitFor, act } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Mock Clerk
const mockGetToken = jest.fn().mockResolvedValue('mock-token');
const mockSignOut = jest.fn().mockResolvedValue(undefined);
let mockIsSignedIn = true;
let mockIsLoaded = true;
const mockClerkUser = {
  id: 'clerk-user-id',
  emailAddresses: [{ emailAddress: 'test@example.com' }],
  fullName: 'Test User',
  firstName: 'Test',
  lastName: 'User',
  createdAt: new Date(),
};

jest.mock('@clerk/clerk-expo', () => ({
  useAuth: () => ({
    isSignedIn: mockIsSignedIn,
    isLoaded: mockIsLoaded,
    signOut: mockSignOut,
    getToken: mockGetToken,
  }),
  useUser: () => ({
    user: mockIsSignedIn ? mockClerkUser : null,
  }),
}));

// Mock API client
const mockApiGet = jest.fn();
const mockDeleteDetached = jest.fn().mockResolvedValue(undefined);
jest.mock('../../lib/api', () => ({
  apiClient: {
    get: (...args: unknown[]) => mockApiGet(...args),
  },
  deleteDetached: (...args: unknown[]) => mockDeleteDetached(...args),
  del: jest.fn(),
  post: jest.fn(),
}));

const mockDisconnectAbly = jest.fn();
jest.mock('../../lib/ably', () => ({
  disconnectAbly: () => mockDisconnectAbly(),
}));


import { useAuthProvider, useAuth, AuthContext } from '../useAuth';

/**
 * Create a fresh QueryClient for each test
 */
function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });
}

/**
 * Wrapper that provides QueryClientProvider for hooks that need it
 */
function createQueryClientWrapper(): React.FC<{ children: React.ReactNode }> {
  const queryClient = createTestQueryClient();
  return ({ children }) =>
    React.createElement(QueryClientProvider, { client: queryClient }, children);
}

/**
 * Helper to create a wrapper with AuthContext
 */
function createAuthWrapper(
  authValue: ReturnType<typeof useAuthProvider>
): React.FC<{ children: React.ReactNode }> {
  return ({ children }) =>
    React.createElement(AuthContext.Provider, { value: authValue }, children);
}

describe('useAuthProvider', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSignedIn = true;
    mockIsLoaded = true;
    mockApiGet.mockResolvedValue({
      data: {
        data: {
          user: {
            id: 'backend-user-id',
            email: 'test@example.com',
            name: 'Test User',
            firstName: 'Test',
            lastName: 'User',
            biometricEnabled: false,
            createdAt: new Date().toISOString(),
          },
        },
      },
    });
  });

  describe('initial state', () => {
    it('starts with loading state when Clerk not loaded', async () => {
      mockIsLoaded = false;
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      expect(result.current.isLoading).toBe(true);
    });

    it('syncs backend profile when signed in', async () => {
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.isAuthenticated).toBe(true);
      expect(result.current.user).toBeTruthy();
      expect(result.current.user?.id).toBe('backend-user-id');
      expect(mockApiGet).toHaveBeenCalledWith('/auth/me');
    });

    it('is not authenticated when not signed in', async () => {
      mockIsSignedIn = false;

      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.isAuthenticated).toBe(false);
      expect(result.current.user).toBeNull();
    });
  });

  describe('backend sync', () => {
    it('falls back to Clerk user data on API error', async () => {
      mockApiGet.mockRejectedValueOnce(new Error('API Error'));

      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      // Should still be authenticated with Clerk data
      expect(result.current.isAuthenticated).toBe(true);
      expect(result.current.user).toBeTruthy();
      expect(result.current.user?.id).toBe('clerk-user-id');
      expect(result.current.user?.email).toBe('test@example.com');
    });
  });

  // work-k5fk.35 C4: an account the backend refuses must not get a made-up user (the Clerk id as user.id).
  describe.each([
    ['EMAIL_NOT_VERIFIED', 403],
    ['ACCOUNT_LINK_CONFLICT', 409],
    // work-k5fk.34 (platform L3): a verified email the database refuses
    ['EMAIL_NOT_ACCEPTED', 403],
  ])('when /auth/me refuses the account with %s', (code, status) => {
    it('builds no user and reports the account problem', async () => {
      mockApiGet.mockRejectedValueOnce(Object.assign(new Error('refused'), { code, status }));

      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.user).toBeNull();
      expect(result.current.accountProblem).toBe(code);
    });
  });

  it('reports no account problem on a normal sign-in', async () => {
    const wrapper = createQueryClientWrapper();
    const { result } = await renderHook(() => useAuthProvider(), { wrapper });
    await waitFor(() => {
      expect(result.current.isLoading).toBe(false);
    });
    expect(result.current.accountProblem).toBeNull();
  });

  describe('signOut', () => {
    // M17: sign-out ends the session at once. Removing this device's push token is a request it starts, under the
    // session that is ending, and never waits for.
    it('ends the Clerk session without waiting for the push-token request', async () => {
      mockDeleteDetached.mockReturnValueOnce(new Promise(() => {})); // never answers
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      await act(async () => {
        await result.current.signOut();
      });

      expect(mockSignOut).toHaveBeenCalled();
      expect(mockDeleteDetached).toHaveBeenCalledWith('/auth/push-token', 'mock-token', {
        pushToken: 'ExponentPushToken[mock]',
      });
    });

    // M18: a forced sign-out (an unrecoverable 401, the web guard, a session Clerk revoked) never runs signOut above;
    // the next account on the device must still not find this one's data, connection or pending invitation.
    it('clears the cache, realtime and the pending invitation when the session ends by any other route', async () => {
      const queryClient = createTestQueryClient();
      const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
        React.createElement(QueryClientProvider, { client: queryClient }, children);
      const { result, rerender } = await renderHook(() => useAuthProvider(), { wrapper });
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });
      queryClient.setQueryData(['sessions', 'list'], [{ id: 'session-of-a' }]);
      await AsyncStorage.setItem('pending_invitation', 'invitation-for-a');

      mockIsSignedIn = false;
      await rerender({});

      await waitFor(async () => {
        expect(queryClient.getQueryData(['sessions', 'list'])).toBeUndefined();
        expect(mockDisconnectAbly).toHaveBeenCalled();
        expect(await AsyncStorage.getItem('pending_invitation')).toBeNull();
      });
    });

    it('keeps a pending invitation stored while signed out (the link tapped before signing in)', async () => {
      mockIsSignedIn = false;
      await AsyncStorage.setItem('pending_invitation', 'invitation-tapped-signed-out');
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });
      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(await AsyncStorage.getItem('pending_invitation')).toBe('invitation-tapped-signed-out');
    });

    it('calls Clerk signOut and clears user', async () => {
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      await waitFor(() => {
        expect(result.current.isLoading).toBe(false);
      });

      expect(result.current.user).toBeTruthy();

      await act(async () => {
        await result.current.signOut();
      });

      expect(mockSignOut).toHaveBeenCalled();
      expect(result.current.user).toBeNull();
    });
  });

  describe('getToken', () => {
    it('delegates to Clerk getToken', async () => {
      const wrapper = createQueryClientWrapper();
      const { result } = await renderHook(() => useAuthProvider(), { wrapper });

      const token = await result.current.getToken();

      expect(token).toBe('mock-token');
      expect(mockGetToken).toHaveBeenCalled();
    });
  });
});

describe('useAuth', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSignedIn = true;
    mockIsLoaded = true;
    mockApiGet.mockResolvedValue({
      data: {
        data: {
          user: {
            id: 'backend-user-id',
            email: 'test@example.com',
            name: 'Test User',
            firstName: 'Test',
            lastName: 'User',
            biometricEnabled: false,
            createdAt: new Date().toISOString(),
          },
        },
      },
    });
  });

  it('throws when used outside AuthProvider', async () => {
    // Suppress console.error for this test
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(renderHook(() => useAuth())).rejects.toThrow('useAuth must be used within an AuthProvider');

    consoleSpy.mockRestore();
  });

  it('returns context value when inside AuthProvider', async () => {
    const queryWrapper = createQueryClientWrapper();
    const { result: providerResult } = await renderHook(() => useAuthProvider(), { wrapper: queryWrapper });

    await waitFor(() => {
      expect(providerResult.current.isLoading).toBe(false);
    });

    const authWrapper = createAuthWrapper(providerResult.current);
    const { result } = await renderHook(() => useAuth(), { wrapper: authWrapper });

    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.user).toBeTruthy();
    expect(typeof result.current.signOut).toBe('function');
    expect(typeof result.current.getToken).toBe('function');
  });
});
