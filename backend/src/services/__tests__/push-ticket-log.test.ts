/**
 * AR3-9 (review round 3): Expo's error ticket message quotes the push token ("…ExponentPushToken[…] is not a
 * registered push notification recipient"). It was passed to the logger as a string meta, inert only because the
 * logger has no format.splat(). The failure is logged with Expo's error code only. Expo, the device store and the
 * session gate are mocked at their boundaries.
 */
const TOKEN = 'ExponentPushToken[ar39-secret-aaaaaaaaaa]';
const mockSend = jest.fn();
jest.mock('expo-server-sdk', () => {
  const Expo = jest.fn().mockImplementation(() => ({ sendPushNotificationsAsync: mockSend }));
  (Expo as unknown as { isExpoPushToken: () => boolean }).isExpoPushToken = () => true;
  return { Expo };
});
jest.mock('../push-session-gate', () => ({ deliverableTokens: async () => [TOKEN] }));
jest.mock('../user-settings', () => ({ pushDevicesAsWorker: async () => [], clearPushTokenAsWorker: jest.fn() }));
jest.mock('../../lib/prisma', () => ({ prisma: {} }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLog }));

import { sendPushNotification, sendTestPushNotification, resetExpoClient } from '../push';

const errorTicket = {
  status: 'error',
  message: `"${TOKEN}" is not a registered push notification recipient`,
  details: { error: 'DeviceNotRegistered' },
};

beforeEach(() => {
  Object.values(mockLog).forEach(fn => fn.mockReset());
  mockSend.mockReset().mockResolvedValue([errorTicket]);
  resetExpoClient();
});

const logged = () => JSON.stringify(Object.values(mockLog).flatMap(fn => fn.mock.calls));

it('a failed send is logged without the ticket message (it quotes the token)', async () => {
  expect(await sendPushNotification('u1', 'session.paused', {}, 's1')).toBe(false);
  expect(logged()).toContain('DeviceNotRegistered');
  expect(logged()).not.toContain('ar39-secret');
});

it('a failed test send likewise', async () => {
  await sendTestPushNotification('u1');
  expect(logged()).not.toContain('ar39-secret');
});
