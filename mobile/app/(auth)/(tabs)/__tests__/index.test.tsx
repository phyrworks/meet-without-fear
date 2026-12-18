/**
 * HomeScreen Tests
 *
 * Tests for the simplified home screen with greeting and quick actions.
 */

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import HomeScreen from '../index';
import { SessionSummaryDTO, SessionStatus, Stage, StageStatus } from '@meet-without-fear/shared';

// Mock expo-router
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useRouter: () => ({
    push: mockPush,
  }),
}));

// Mock lucide-react-native
jest.mock('lucide-react-native', () => ({
  ArrowRight: () => null,
  ArrowUp: () => null,
  Plus: () => null,
  Heart: () => null,
  UserPlus: () => null,
  Layers: () => null,
  Menu: () => null,
  Settings: () => null,
}));

// Mock useSessions hook
const mockUseSessions = jest.fn();
const mockAcceptInvitation = jest.fn();
// The accept's outcome: success by default; a test sets an error to see the refusal path.
let mockAcceptError: unknown = null;
jest.mock('../../../../src/hooks/useSessions', () => ({
  useSessions: () => mockUseSessions(),
  useAcceptInvitation: (options) => {
    mockAcceptInvitation.mockImplementation(async (params) => {
      if (mockAcceptError) {
        await options.onError?.(mockAcceptError);
        return;
      }
      // Simulate successful acceptance
      options.onSuccess?.({ session: { id: 'accepted-session' } });
    });
    return {
      mutate: mockAcceptInvitation,
      isPending: false,
    };
  },
  useDeclineInvitation: (options) => ({
    mutate: async () => {
      if (mockDeclineError) await options.onError?.(mockDeclineError);
      else await options.onSuccess?.();
    },
    isPending: false,
  }),
}));
let mockDeclineError: unknown = null;

jest.mock('@/src/hooks/useUnreadSessionCount', () => ({
  useUnreadSessionCount: () => ({ count: 0, isLoading: false }),
}));

// Mock useAuth hook
const mockUseAuth = jest.fn();
jest.mock('@/src/hooks/useAuth', () => ({
  useAuth: () => mockUseAuth(),
}));

// Mock useBiometricAuth, usePendingInvitation, and useCreateInnerThoughtsSession hooks to prevent async state updates
const mockUsePendingInvitation = jest.fn();
const mockCreateInnerThoughts = jest.fn();
const mockOpenDrawer = jest.fn();
jest.mock('@/src/hooks', () => ({
  useBiometricAuth: () => ({
    isAvailable: false,
    isEnrolled: false,
    isEnabled: false,
    isLoading: false,
    biometricType: null,
    biometricName: null,
    hasPrompted: true, // Already prompted, so no async effects
    error: null,
    checkAvailability: jest.fn(),
    authenticate: jest.fn(),
    enableBiometric: jest.fn(),
    disableBiometric: jest.fn(),
    markPrompted: jest.fn(),
    refresh: jest.fn(),
  }),
  usePendingInvitation: () => mockUsePendingInvitation(),
  useCreateInnerThoughtsSession: () => ({
    mutate: mockCreateInnerThoughts,
    isPending: false,
  }),
  useSessionDrawer: () => ({
    openDrawer: mockOpenDrawer,
  }),
  useUnreadSessionCount: () => ({
    count: 0,
  }),
}));

// Mock useInvitationDetails hook
const mockUseInvitationDetails = jest.fn();
jest.mock('@/src/hooks/useInvitation', () => ({
  useInvitationDetails: () => mockUseInvitationDetails(),
  describeAcceptInvitationError: (err: { status?: number; message?: string }) =>
    err.status && err.status < 500
      ? { message: err.message, keepPending: false }
      : { message: 'Could not accept the invitation right now. Please try again.', keepPending: true },
  describeDeclineInvitationError: (err: { status?: number; message?: string }) =>
    err.status && err.status < 500
      ? { message: err.message, keepPending: false }
      : { message: 'Could not decline the invitation right now. Please try again.', keepPending: true },
}));

// Mock components that may have dependencies
jest.mock('../../../../src/components', () => ({
  BiometricPrompt: ({ visible, testID }) => {
    const { View, Text } = require('react-native');
    if (!visible) return null;
    return (
      <View testID={testID || 'biometric-prompt'}>
        <Text>Biometric Prompt</Text>
      </View>
    );
  },
  Logo: () => null,
  ChatInput: ({ onSend, placeholder, testID }) => {
    const { View, TextInput, TouchableOpacity, Text } = require('react-native');
    return (
      <View testID={testID || 'chat-input'}>
        <TextInput placeholder={placeholder} testID="chat-input-field" />
        <TouchableOpacity onPress={() => onSend?.('test message')} testID="chat-input-send">
          <Text>Send</Text>
        </TouchableOpacity>
      </View>
    );
  },
  SessionDrawer: ({ children }) => children,
}));

// Mock react-native-safe-area-context
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }) => children,
}));

// Helper to create mock session
function createMockSession(overrides: Partial<SessionSummaryDTO> = {}): SessionSummaryDTO {
  return {
    id: 'session-1',
    status: SessionStatus.ACTIVE,
    createdAt: '2024-01-01T00:00:00Z',
    updatedAt: '2024-01-02T00:00:00Z',
    partner: {
      id: 'user-2',
      name: 'Jane Doe',
      nickname: 'Jane',
    },
    myProgress: {
      stage: Stage.WITNESS,
      status: StageStatus.IN_PROGRESS,
      startedAt: '2024-01-01T00:00:00Z',
      completedAt: null,
    },
    partnerProgress: {
      stage: Stage.WITNESS,
      status: StageStatus.IN_PROGRESS,
      startedAt: '2024-01-01T00:00:00Z',
      completedAt: null,
    },
    statusSummary: {
      userStatus: 'Working on The Witness',
      partnerStatus: 'Jane is also working',
    },
    selfActionNeeded: [],
    partnerActionNeeded: [],
    hasUnread: false,
    lastViewedAt: '2024-01-02T00:00:00Z',
    lastSeenChatItemId: null,
    ...overrides,
  };
}

async function renderWithProviders(component: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
    },
  });

  return await render(
      <QueryClientProvider client={queryClient}>
        {component}
      </QueryClientProvider>
    );
}

describe('HomeScreen', () => {
  beforeAll(() => {
    jest.useFakeTimers();
    // Local time, not an offset: the greeting reads local getHours(), so a fixed
    // offset made this pass only in UTC-7 (a UTC runner read "Good afternoon").
    jest.setSystemTime(new Date(2026, 4, 9, 9, 0, 0));
  });

  afterAll(() => {
    jest.useRealTimers();
  });

  beforeEach(() => {
    mockPush.mockClear();
    mockUseSessions.mockClear();
    mockUseAuth.mockClear();
    mockUsePendingInvitation.mockClear();
    mockUseInvitationDetails.mockClear();
    mockAcceptInvitation.mockClear();

    // Default auth state - logged in user
    mockUseAuth.mockReturnValue({
      user: { id: 'user-1', name: 'Test User', firstName: 'Test', email: 'test@example.com' },
      isAuthenticated: true,
      isLoading: false,
    });

    // Default pending invitation state - no pending invitation
    mockUsePendingInvitation.mockReturnValue({
      pendingInvitation: null,
      isLoading: false,
      clearInvitation: jest.fn(),
    });

    // Default invitation details state - no invitation
    mockUseInvitationDetails.mockReturnValue({
      invitation: null,
      isLoading: false,
      error: null,
      isExpired: false,
      isNotFound: false,
      refetch: jest.fn(),
    });
  });

  it('shows loading state while fetching sessions', async () => {
    mockUseSessions.mockReturnValue({
      data: undefined,
      isLoading: true,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('shows loading state while auth is loading', async () => {
    mockUseAuth.mockReturnValue({
      user: null,
      isAuthenticated: false,
      isLoading: true,
    });
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText('Loading...')).toBeTruthy();
  });

  it('shows greeting with user name', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText('Good morning, Test')).toBeTruthy();
  });

  it('shows main question', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText('What would you like to work through?')).toBeTruthy();
  });

  it('shows New Conversation and Inner Thoughts entry points', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText('New conversation')).toBeTruthy();
    expect(screen.getByText('Inner thoughts')).toBeTruthy();
  });

  it('shows Continue button when there is a recent session with partner nickname', async () => {
    const session = createMockSession({
      id: 'session-1',
      partner: { id: 'user-2', name: 'Jane Doe', nickname: 'Jane' },
    });

    mockUseSessions.mockReturnValue({
      data: { items: [session], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByLabelText('Continue with Jane')).toBeTruthy();
  });

  it('uses partner name when nickname is not available', async () => {
    const session = createMockSession({
      id: 'session-1',
      partner: { id: 'user-2', name: 'Jane Doe', nickname: null },
    });

    mockUseSessions.mockReturnValue({
      data: { items: [session], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByLabelText('Continue with Jane Doe')).toBeTruthy();
  });

  it('does not show Continue button when no sessions exist', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.queryByText(/Continue with/)).toBeNull();
  });

  it('navigates to new session screen when New Session pressed', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    await fireEvent.press(screen.getByLabelText('Start new session'));

    expect(mockPush).toHaveBeenCalledWith('/session/new');
  });

  it('navigates to session when Continue pressed', async () => {
    const session = createMockSession({
      id: 'recent-session',
      partner: { id: 'user-2', name: 'Jane', nickname: 'Jane' },
    });

    mockUseSessions.mockReturnValue({
      data: { items: [session], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    await fireEvent.press(screen.getByLabelText('Continue with Jane'));

    expect(mockPush).toHaveBeenCalledWith('/session/recent-session');
  });

  it('routes home composer directly into a new inner thoughts session', async () => {
    const session = createMockSession({
      id: 'recent-session',
      partner: { id: 'user-2', name: 'Jane', nickname: 'Jane' },
    });

    mockUseSessions.mockReturnValue({
      data: { items: [session], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    await fireEvent.changeText(screen.getByPlaceholderText("What's on your mind?"), 'I feel stuck');
    await fireEvent.press(screen.getByLabelText('Send'));

    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/inner-work/self-reflection/[id]',
      params: {
        id: 'new',
        initialMessage: 'I feel stuck',
      },
    });
  });

  it('shows the most recently updated session for Continue button', async () => {
    const olderSession = createMockSession({
      id: 'older-session',
      partner: { id: 'user-2', name: 'Older Partner', nickname: 'Old' },
      updatedAt: '2024-01-01T00:00:00Z',
    });
    const newerSession = createMockSession({
      id: 'newer-session',
      partner: { id: 'user-3', name: 'Newer Partner', nickname: 'New' },
      updatedAt: '2024-01-03T00:00:00Z',
    });

    mockUseSessions.mockReturnValue({
      data: { items: [olderSession, newerSession], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    // Should show the newer session's partner
    expect(screen.getByLabelText('Continue with New')).toBeTruthy();
    expect(screen.queryByLabelText('Continue with Old')).toBeNull();
  });

  it('does not show biometric prompt when already prompted', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });

    await renderWithProviders(<HomeScreen />);

    // Biometric prompt should not be visible since hasPrompted is true
    expect(screen.queryByTestId('biometric-prompt')).toBeNull();
  });

  it('shows Accept invitation button when there is a pending invitation', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });
    mockUsePendingInvitation.mockReturnValue({
      pendingInvitation: 'invite-123',
      isLoading: false,
      clearInvitation: jest.fn(),
    });
    mockUseInvitationDetails.mockReturnValue({
      invitation: {
        id: 'invite-123',
        invitedBy: { id: 'user-2', name: 'Jane' },
        status: 'PENDING',
        createdAt: '2024-01-01T00:00:00Z',
        expiresAt: '2024-01-08T00:00:00Z',
        name: null,
        session: { id: 'session-1', status: 'CREATED' },
      },
      isLoading: false,
      error: null,
      isExpired: false,
      isNotFound: false,
      refetch: jest.fn(),
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.getByText("Accept Jane's invitation")).toBeTruthy();
  });

  // work-k5fk.35 C10: a refused accept says why, instead of clearing the invitation silently.
  describe('when the accept fails', () => {
    const pending = (clearInvitation: jest.Mock) => {
      mockUseSessions.mockReturnValue({ data: { items: [], hasMore: false }, isLoading: false });
      mockUsePendingInvitation.mockReturnValue({ pendingInvitation: 'invite-123', isLoading: false, clearInvitation });
      mockUseInvitationDetails.mockReturnValue({
        invitation: {
          id: 'invite-123',
          invitedBy: { id: 'user-2', name: 'Jane' },
          status: 'PENDING',
          createdAt: '2024-01-01T00:00:00Z',
          expiresAt: '2024-01-08T00:00:00Z',
          name: null,
          session: { id: 'session-1', status: 'INVITED' },
        },
        isLoading: false,
        error: null,
        isExpired: false,
        isNotFound: false,
        refetch: jest.fn(),
      });
    };
    let alertSpy: jest.SpyInstance;
    beforeEach(() => {
      alertSpy = jest.spyOn(require('react-native').Alert, 'alert').mockImplementation(() => {});
    });
    afterEach(() => {
      mockAcceptError = null;
      mockDeclineError = null;
      alertSpy.mockRestore();
    });

    it('a failed Decline says it could not decline, and keeps the invitation to retry (AR2-13)', async () => {
      const clearInvitation = jest.fn();
      pending(clearInvitation);
      mockDeclineError = { status: 0, message: 'Network error' };
      await renderWithProviders(<HomeScreen />);
      await fireEvent.press(screen.getByLabelText("Decline Jane's invitation"));
      await waitFor(() =>
        expect(alertSpy).toHaveBeenCalledWith(
          "Couldn't decline the invitation",
          'Could not decline the invitation right now. Please try again.'
        )
      );
      expect(clearInvitation).not.toHaveBeenCalled();
    });

    it('a refusal (e.g. a live session with this person) is shown, and the invitation is cleared', async () => {
      const clearInvitation = jest.fn();
      pending(clearInvitation);
      const live = 'You already have a session in progress with this person. Finish or archive it before starting another.';
      mockAcceptError = { status: 409, message: live };
      await renderWithProviders(<HomeScreen />);
      await fireEvent.press(screen.getByText("Accept Jane's invitation"));
      await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Couldn't accept the invitation", live));
      expect(clearInvitation).toHaveBeenCalled();
    });

    it('a network failure is shown and the invitation is kept to retry', async () => {
      const clearInvitation = jest.fn();
      pending(clearInvitation);
      mockAcceptError = { status: 0, message: 'Network error' };
      await renderWithProviders(<HomeScreen />);
      await fireEvent.press(screen.getByText("Accept Jane's invitation"));
      await waitFor(() =>
        expect(alertSpy).toHaveBeenCalledWith(
          "Couldn't accept the invitation",
          'Could not accept the invitation right now. Please try again.'
        )
      );
      expect(clearInvitation).not.toHaveBeenCalled();
    });
  });

  it('does not show Continue button when there is a pending invitation', async () => {
    const session = createMockSession({
      id: 'session-1',
      partner: { id: 'user-2', name: 'Bob', nickname: 'Bob' },
    });

    mockUseSessions.mockReturnValue({
      data: { items: [session], hasMore: false },
      isLoading: false,
    });
    mockUsePendingInvitation.mockReturnValue({
      pendingInvitation: 'invite-123',
      isLoading: false,
      clearInvitation: jest.fn(),
    });
    mockUseInvitationDetails.mockReturnValue({
      invitation: {
        id: 'invite-123',
        invitedBy: { id: 'user-3', name: 'Jane' },
        status: 'PENDING',
        createdAt: '2024-01-01T00:00:00Z',
        expiresAt: '2024-01-08T00:00:00Z',
        name: null,
        session: { id: 'session-2', status: 'CREATED' },
      },
      isLoading: false,
      error: null,
      isExpired: false,
      isNotFound: false,
      refetch: jest.fn(),
    });

    await renderWithProviders(<HomeScreen />);

    // Accept invitation should show, Continue should not
    expect(screen.getByText("Accept Jane's invitation")).toBeTruthy();
    expect(screen.queryByText('Continue with Bob')).toBeNull();
  });

  it('does not show Accept invitation when invitation is not PENDING', async () => {
    mockUseSessions.mockReturnValue({
      data: { items: [], hasMore: false },
      isLoading: false,
    });
    mockUsePendingInvitation.mockReturnValue({
      pendingInvitation: 'invite-123',
      isLoading: false,
      clearInvitation: jest.fn(),
    });
    mockUseInvitationDetails.mockReturnValue({
      invitation: {
        id: 'invite-123',
        invitedBy: { id: 'user-2', name: 'Jane' },
        status: 'ACCEPTED', // Already accepted
        createdAt: '2024-01-01T00:00:00Z',
        expiresAt: '2024-01-08T00:00:00Z',
        name: null,
        session: { id: 'session-1', status: 'ACTIVE' },
      },
      isLoading: false,
      error: null,
      isExpired: false,
      isNotFound: false,
      refetch: jest.fn(),
    });

    await renderWithProviders(<HomeScreen />);

    expect(screen.queryByText(/Accept.*invitation/)).toBeNull();
  });
});
