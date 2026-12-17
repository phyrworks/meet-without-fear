/**
 * An invitation link opened while signed out, then sign-in, then the home screen (AR1-2, M19).
 *
 * The rule: an invitation is claimed and accepted with no tap only when it reached the app by the verified https
 * link. By any other route the app shows it and waits for Accept or Decline, and does not acknowledge it (which
 * claims it and shows the inviter the opener's name) before the tap. How the link arrived is stored with the pending
 * invitation, so the rule survives sign-in and an app restart.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { recordInvitationLinkOrigin, resetInvitationLinkOrigins } from '../utils/invitationLinkOrigin';

const mockReplace = jest.fn();
const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'inv-1' }),
  router: { replace: (...args: unknown[]) => mockReplace(...args), push: (...args: unknown[]) => mockPush(...args) },
  useRouter: () => ({ push: (...args: unknown[]) => mockPush(...args), replace: (...args: unknown[]) => mockReplace(...args) }),
}));

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));
jest.mock('lucide-react-native', () => ({
  ArrowRight: () => null,
  ArrowUp: () => null,
  Plus: () => null,
  Layers: () => null,
  UserPlus: () => null,
  Menu: () => null,
  Settings: () => null,
  X: () => null,
}));
jest.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: { children: React.ReactNode }) => children }));

let mockSignedIn = false;
jest.mock('@/src/hooks/useAuth', () => ({
  useAuth: () => ({
    isAuthenticated: mockSignedIn,
    isLoading: false,
    user: mockSignedIn ? { id: 'user-b', name: 'Blake', firstName: 'Blake' } : null,
  }),
}));

jest.mock('@/src/hooks', () => {
  const invitation = jest.requireActual('@/src/hooks/useInvitation');
  return {
    usePendingInvitation: invitation.usePendingInvitation,
    useBiometricAuth: () => ({ isAvailable: false, isEnrolled: false, hasPrompted: true, isLoading: false }),
    useSessionDrawer: () => ({ openDrawer: jest.fn() }),
  };
});
jest.mock('@/src/hooks/useUnreadSessionCount', () => ({ useUnreadSessionCount: () => ({ count: 0 }) }));
jest.mock('../hooks/useSessions', () => ({
  ...jest.requireActual('../hooks/useSessions'),
  useSessions: () => ({ data: { items: [], hasMore: false }, isLoading: false }),
}));
jest.mock('../components', () => ({
  BiometricPrompt: () => null,
  SessionDrawer: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../services/analytics', () => ({
  trackInvitationAccepted: jest.fn(),
  trackInvitationDeclined: jest.fn(),
  trackError: jest.fn(),
}));

const handShared = {
  id: 'inv-1',
  invitedBy: { id: 'inviter', name: 'Avery' },
  name: null,
  status: 'PENDING' as const,
  addressed: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2026-12-08T00:00:00.000Z',
  session: { id: 'session-1', status: 'INVITED', topicFrame: null },
};

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock('../lib/api', () => {
  const actual = jest.requireActual('../lib/api');
  return {
    ...actual,
    get: (...args: unknown[]) => mockGet(...args),
    post: (...args: unknown[]) => mockPost(...args),
  };
});

// eslint-disable-next-line import/first
import InvitationScreen from '../../app/(public)/invitation/[id]';
// eslint-disable-next-line import/first
import HomeScreen from '../../app/(auth)/(tabs)/index';

async function renderWithClient(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return await render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>);
}

const postsTo = (suffix: string) => mockPost.mock.calls.filter(([url]) => String(url).endsWith(suffix));

/** Let every effect and pending promise run: an automatic claim or accept would be sent here. */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

/** The link opens the invitation screen while signed out; the user signs in; the app (maybe restarted) shows home. */
async function openSignedOutThenSignInAndGoHome(link: string) {
  recordInvitationLinkOrigin(link);
  mockSignedIn = false;
  const invitationScreen = await renderWithClient(<InvitationScreen />);
  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(public)'));
  await invitationScreen.unmount();

  resetInvitationLinkOrigins(); // the in-memory record does not survive a restart; the stored origin must
  mockSignedIn = true;
  await renderWithClient(<HomeScreen />);
}

describe('a pending invitation after sign-in (AR1-2)', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    await AsyncStorage.clear();
    resetInvitationLinkOrigins();
    mockGet.mockImplementation(async (url: string) => {
      if (url === '/v1/invitations/inv-1') return { invitation: handShared };
      throw new Error(`unexpected GET ${url}`);
    });
    mockPost.mockImplementation(async (url: string) => {
      if (url.endsWith('/accept')) return { session: { id: 'session-1' } };
      return {};
    });
  });

  it('a custom-scheme link is neither claimed nor accepted until the user taps Accept', async () => {
    await openSignedOutThenSignInAndGoHome('meetwithoutfear://invitation/inv-1');

    const accept = await screen.findByText("Accept Avery's invitation");
    await settle();
    expect(postsTo('/acknowledge')).toHaveLength(0);
    expect(postsTo('/accept')).toHaveLength(0);
    expect(screen.getByText('Decline')).toBeTruthy();

    await fireEvent.press(accept);
    await waitFor(() => expect(postsTo('/accept')).toHaveLength(1));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/session/session-1'));
  });

  it('Decline on the home screen answers it and forgets it', async () => {
    await openSignedOutThenSignInAndGoHome('meetwithoutfear://invitation/inv-1');

    await fireEvent.press(await screen.findByText('Decline'));
    await waitFor(() => expect(postsTo('/decline')).toHaveLength(1));
    expect(postsTo('/accept')).toHaveLength(0);
    await waitFor(async () => expect(await AsyncStorage.getItem('pending_invitation')).toBeNull());
  });

  it('the verified https link through the same route is still accepted on open', async () => {
    await openSignedOutThenSignInAndGoHome('https://meetwithoutfear.com/invitation/inv-1');

    await waitFor(() => expect(postsTo('/accept')).toHaveLength(1));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/session/session-1'));
    await settle();
    expect(postsTo('/accept')).toHaveLength(1);
  });

  it('"This was me — sign in" on an invitation already opened keeps it for after sign-in, where it waits for the tap', async () => {
    const { ApiClientError } = jest.requireActual('../lib/api');
    const { ErrorCode } = jest.requireActual('@meet-without-fear/shared');
    mockGet.mockImplementation(async (url: string) => {
      if (url !== '/v1/invitations/inv-1') throw new Error(`unexpected GET ${url}`);
      // Signed out, the invitation reads as opened by someone else; signed in as its claimer, it reads normally.
      if (!mockSignedIn) throw new ApiClientError({ code: ErrorCode.FORBIDDEN, message: 'opened' }, 403);
      return { invitation: handShared };
    });
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-1');
    mockSignedIn = false;
    const invitationScreen = await renderWithClient(<InvitationScreen />);
    await fireEvent.press(await screen.findByLabelText('This was me, sign in'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/(public)'));
    await invitationScreen.unmount();

    mockSignedIn = true;
    await renderWithClient(<HomeScreen />);

    // Even by the verified link: someone else's claim is not accepted with no tap.
    await screen.findByText("Accept Avery's invitation");
    await settle();
    expect(postsTo('/acknowledge')).toHaveLength(0);
    expect(postsTo('/accept')).toHaveLength(0);
  });

  it('an invitation stored by an older app version, with no origin, waits for the tap', async () => {
    await AsyncStorage.setItem('pending_invitation', 'inv-1');
    mockSignedIn = true;
    await renderWithClient(<HomeScreen />);

    await screen.findByText("Accept Avery's invitation");
    await settle();
    expect(postsTo('/acknowledge')).toHaveLength(0);
    expect(postsTo('/accept')).toHaveLength(0);
  });
});
