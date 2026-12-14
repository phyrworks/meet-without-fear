/**
 * AR2-7: deliverAddressedInvitation runs in the inviter's request (sessions.ts, topic-frame.ts). The push it sends
 * asks Clerk about each of the addressee's devices and then Expo; the inviter's response must not wait for that.
 * The event on the addressee's channel is still published before it returns.
 */
const mockSendPush = jest.fn();
jest.mock('../push', () => ({ sendPushNotification: (...a: unknown[]) => mockSendPush(...a) }));
const mockPublishUserEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('../realtime', () => ({ publishUserEvent: (...a: unknown[]) => mockPublishUserEvent(...a) }));
jest.mock('../../lib/prisma', () => ({
  prisma: {
    session: { findUnique: jest.fn().mockResolvedValue({ previousSessionId: 'prev' }) },
    invitation: { findFirst: jest.fn().mockResolvedValue({ id: 'inv', claimedByUserId: 'bob' }) },
    $queryRaw: jest.fn().mockResolvedValue([{ ok: true }]),
  },
}));

import { deliverAddressedInvitation } from '../invitation-delivery';

it('publishes the event and starts the push, without waiting for the push', async () => {
  mockSendPush.mockReturnValue(new Promise(() => undefined));
  const settled = await Promise.race([
    deliverAddressedInvitation('session', 'ada').then(() => true),
    new Promise<boolean>(r => setTimeout(() => r(false), 200)),
  ]);
  expect(settled).toBe(true);
  expect(mockPublishUserEvent).toHaveBeenCalledWith('bob', 'session.updated', expect.anything());
  expect(mockSendPush).toHaveBeenCalledWith('bob', 'notification.pending_action', expect.anything(), 'session');
});
