/**
 * The invitation screen (M19, CLI-4 and CLI-8): a hand-shared invitation is accepted on open only when it arrived by
 * the verified web link; one that arrived by the custom scheme waits for a tap; and an accept the server refused is
 * not sent again — the screen says why and stops.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorCode } from '@meet-without-fear/shared';

import { ApiClientError } from '../lib/api';
import { recordInvitationLinkOrigin, resetInvitationLinkOrigins } from '../utils/invitationLinkOrigin';

const mockReplace = jest.fn();
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'inv-1' }),
  router: { replace: (...args: unknown[]) => mockReplace(...args), push: jest.fn() },
}));

jest.mock('@expo/vector-icons', () => ({ Ionicons: () => null }));

jest.mock('@/src/hooks/useAuth', () => ({
  useAuth: () => ({ isAuthenticated: true, isLoading: false }),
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
jest.mock('@/src/hooks/useInvitation', () => {
  const actual = jest.requireActual('@/src/hooks/useInvitation');
  return {
    ...actual,
    useInvitationDetails: () => ({
      invitation: handShared,
      isLoading: false,
      error: null,
      isExpired: false,
      isNotFound: false,
      isClaimedByOther: false,
      refetch: jest.fn(),
    }),
  };
});

const mockPost = jest.fn();
jest.mock('../lib/api', () => {
  const actual = jest.requireActual('../lib/api');
  return { ...actual, post: (...args: unknown[]) => mockPost(...args) };
});

jest.mock('../services/analytics', () => ({
  trackInvitationAccepted: jest.fn(),
  trackInvitationDeclined: jest.fn(),
  trackError: jest.fn(),
}));

// eslint-disable-next-line import/first
import InvitationScreen from '../../app/(public)/invitation/[id]';

async function renderScreen() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return await render(
      <QueryClientProvider client={queryClient}>
        <InvitationScreen />
      </QueryClientProvider>
    );
}

const acceptCalls = () => mockPost.mock.calls.filter(([url]) => url === '/invitations/inv-1/accept');

describe('InvitationScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetInvitationLinkOrigins();
  });

  it('a refused accept is sent once: the screen says why and sends nothing more', async () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-1');
    mockPost.mockRejectedValue(
      new ApiClientError(
        { code: ErrorCode.CONFLICT, message: 'You already have a live session with this person.' },
        409
      )
    );

    await renderScreen();

    await screen.findByText('You already have a live session with this person.');
    // Let any further render cycles run: a loop would POST again here.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(acceptCalls()).toHaveLength(1);
    expect(screen.queryByText('Try Again')).toBeNull();
  });

  it('a hand-shared invitation that arrived by the custom scheme waits for Accept', async () => {
    recordInvitationLinkOrigin('meetwithoutfear://invitation/inv-1');
    mockPost.mockResolvedValue({ session: { id: 'session-1' } });

    await renderScreen();

    const accept = await screen.findByTestId('invitation-accept');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(acceptCalls()).toHaveLength(0);

    await fireEvent.press(accept);
    await waitFor(() => expect(acceptCalls()).toHaveLength(1));
  });

  it('a hand-shared invitation opened through the verified web link is accepted on open (owner decision)', async () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-1');
    mockPost.mockResolvedValue({ session: { id: 'session-1' } });

    await renderScreen();

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/session/session-1'));
    expect(acceptCalls()).toHaveLength(1);
  });
});
