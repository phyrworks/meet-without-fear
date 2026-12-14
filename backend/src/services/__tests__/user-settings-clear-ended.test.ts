/**
 * AR2-6: the push job judges a token's sign-in session ended, then clears the token. Between the two, the owner may
 * sign in again on the same phone and register the same token under a new session. The clear must then skip the
 * row: it is one UPDATE that matches the token AND the session that was judged ended, and it reports whether it
 * cleared anything. The race itself is in user-settings.target.test.ts (real database).
 */
const mockExecuteRaw = jest.fn();
jest.mock('../../lib/prisma', () => ({
  prisma: {},
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => mockExecuteRaw(strings.join('?'), values),
  }),
}));

import { clearEndedSessionTokenAsWorker } from '../user-settings';

const USER = '01900000-0000-7000-8000-000000000002';
const TOKEN = 'ExponentPushToken[phone-aaaaaaaaaaaa]';

beforeEach(() => mockExecuteRaw.mockReset());

it('is one statement that matches the user, the token and the ended session', async () => {
  mockExecuteRaw.mockResolvedValue(1);
  expect(await clearEndedSessionTokenAsWorker(USER, TOKEN, 'sess_ended')).toBe(true);
  expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
  const [sql, values] = mockExecuteRaw.mock.calls[0] as [string, unknown[]];
  const where = sql.replace(/\s+/g, ' ').split(/ WHERE /i)[1];
  expect(where).toMatch(/user_id = \?::uuid/);
  expect(where).toMatch(/push_token = \?/);
  expect(where).toMatch(/auth_session_id = \?/);
  expect(values).toEqual([USER, TOKEN, 'sess_ended']);
});

it('reports a skip when the row no longer holds that token with that session (zero rows)', async () => {
  mockExecuteRaw.mockResolvedValue(0);
  expect(await clearEndedSessionTokenAsWorker(USER, TOKEN, 'sess_ended')).toBe(false);
});
