/**
 * M20 (CLI-5): an unclaimed invitation's id is its bearer secret — whoever holds it can claim it and join. It is
 * never sent to Mixpanel.
 */
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const mockTrack = jest.fn();
jest.mock('../mixpanel', () => ({ track: (...args: unknown[]) => mockTrack(...args) }));

const mockPost = jest.fn();
jest.mock('../../lib/api', () => {
  const actual = jest.requireActual('../../lib/api');
  return { ...actual, post: (...args: unknown[]) => mockPost(...args) };
});

// eslint-disable-next-line import/first
import { useDeclineInvitation } from '../../hooks/useSessions';

describe('invitation analytics', () => {
  it('declining an invitation sends Mixpanel no invitation id', async () => {
    mockPost.mockResolvedValue({ declined: true });
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const wrapper: React.FC<{ children: React.ReactNode }> = ({ children }) =>
      React.createElement(QueryClientProvider, { client: queryClient }, children);
    const { result } = await renderHook(() => useDeclineInvitation(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({ invitationId: 'inv-secret-123' });
    });

    expect(mockTrack).toHaveBeenCalledWith('Invitation Declined', expect.anything());
    expect(JSON.stringify(mockTrack.mock.calls)).not.toContain('inv-secret-123');
  });
});
