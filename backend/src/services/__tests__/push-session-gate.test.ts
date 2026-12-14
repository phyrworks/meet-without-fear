/**
 * Owner decision 2026-12-14: sign-out never waits on the server, so the server must not keep pushing to a phone whose
 * sign-in has ended. A token is used only when it was registered within 90 days and its Clerk sign-in session is
 * still active. Clerk is mocked at the SDK boundary.
 */
const mockGetSession = jest.fn();
jest.mock('@clerk/express', () => ({
  clerkClient: { sessions: { getSession: (...args: unknown[]) => mockGetSession(...args) } },
}));
// AR2-6: an ended session's token is cleared only while the row still holds that token AND that session.
const mockClear = jest.fn();
jest.mock('../user-settings', () => ({
  clearEndedSessionTokenAsWorker: (...args: unknown[]) => mockClear(...args),
}));
const mockWarn = jest.fn();
jest.mock('../../lib/logger', () => ({
  logger: { warn: (...a: unknown[]) => mockWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  CLERK_LOOKUP_TIMEOUT_MS,
  PUSH_TOKEN_MAX_AGE_DAYS,
  SESSION_STATUS_FRESH_MS,
  SESSION_STATUS_STALE_MS,
  deliverableTokens,
  resetSessionStatusCache,
  type PushDevice,
} from '../push-session-gate';

const USER = '01900000-0000-7000-8000-000000000002';
const NOW = new Date('2026-12-14T12:00:00Z');
const DAY = 86_400_000;
const device = (token: string, authSessionId: string | null, ageMs = 0): PushDevice => ({
  pushToken: `ExponentPushToken[${token}]`,
  authSessionId,
  lastSeenAt: new Date(NOW.getTime() - ageMs),
});
const clerkError = (status: number) => Object.assign(new Error(`clerk ${status}`), { status });

beforeEach(() => {
  resetSessionStatusCache();
  mockGetSession.mockReset();
  mockClear.mockReset();
  mockWarn.mockReset();
  delete process.env.E2E_AUTH_BYPASS;
});

describe('age', () => {
  it(`uses a token seen within ${PUSH_TOKEN_MAX_AGE_DAYS} days, not one seen before`, async () => {
    mockGetSession.mockResolvedValue({ status: 'active' });
    const fresh = device('fresh', 'sess_a', (PUSH_TOKEN_MAX_AGE_DAYS - 1) * DAY);
    const stale = device('stale', 'sess_a', (PUSH_TOKEN_MAX_AGE_DAYS + 1) * DAY);
    const never = { ...device('never', 'sess_a'), lastSeenAt: null };
    expect(await deliverableTokens(USER, [fresh, stale, never], NOW)).toEqual([fresh.pushToken]);
    expect(mockClear).not.toHaveBeenCalled();
  });
});

describe('sign-in session', () => {
  it('uses a token whose session is active', async () => {
    mockGetSession.mockResolvedValue({ status: 'active' });
    const d = device('a', 'sess_active');
    expect(await deliverableTokens(USER, [d], NOW)).toEqual([d.pushToken]);
    expect(mockGetSession).toHaveBeenCalledWith('sess_active');
  });

  it.each(['ended', 'removed', 'revoked', 'expired', 'abandoned', 'replaced'])(
    'does not use a token whose session is %s, and clears it',
    async status => {
      mockGetSession.mockResolvedValue({ status });
      const d = device('gone', 'sess_gone');
      expect(await deliverableTokens(USER, [d], NOW)).toEqual([]);
      expect(mockClear).toHaveBeenCalledWith(USER, d.pushToken, 'sess_gone');
    },
  );

  it('a session Clerk no longer knows (404) is ended: not used, cleared', async () => {
    mockGetSession.mockRejectedValue(clerkError(404));
    const d = device('gone', 'sess_unknown');
    expect(await deliverableTokens(USER, [d], NOW)).toEqual([]);
    expect(mockClear).toHaveBeenCalledWith(USER, d.pushToken, 'sess_unknown');
  });

  it('a pending session is not used yet, and not cleared', async () => {
    mockGetSession.mockResolvedValue({ status: 'pending' });
    expect(await deliverableTokens(USER, [device('p', 'sess_pending')], NOW)).toEqual([]);
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('asks Clerk once per session within five minutes', async () => {
    mockGetSession.mockResolvedValue({ status: 'active' });
    const d = device('a', 'sess_cached');
    await deliverableTokens(USER, [d], NOW);
    await deliverableTokens(USER, [d], new Date(NOW.getTime() + SESSION_STATUS_FRESH_MS - 1));
    expect(mockGetSession).toHaveBeenCalledTimes(1);
    await deliverableTokens(USER, [d], new Date(NOW.getTime() + SESSION_STATUS_FRESH_MS + 1));
    expect(mockGetSession).toHaveBeenCalledTimes(2);
  });
});

describe('when Clerk cannot be asked', () => {
  it('uses a cached answer up to an hour old', async () => {
    mockGetSession.mockResolvedValueOnce({ status: 'active' });
    const d = device('a', 'sess_flaky');
    await deliverableTokens(USER, [d], NOW);
    mockGetSession.mockRejectedValue(clerkError(503));
    const later = new Date(NOW.getTime() + SESSION_STATUS_STALE_MS - 1);
    expect(await deliverableTokens(USER, [{ ...d, lastSeenAt: later }], later)).toEqual([d.pushToken]);
  });

  it('with no cached answer (or one over an hour old): does not send, clears nothing, logs a count without ids', async () => {
    mockGetSession.mockRejectedValue(clerkError(503));
    const d = device('a', 'sess_down');
    expect(await deliverableTokens(USER, [d, device('b', 'sess_down_2')], NOW)).toEqual([]);
    expect(mockClear).not.toHaveBeenCalled();
    expect(mockWarn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockWarn.mock.calls);
    expect(logged).toContain('"count":2');
    for (const id of [USER, 'sess_down', 'sess_down_2', d.pushToken]) expect(logged).not.toContain(id);
  });

  it('an answer over an hour old is not used', async () => {
    mockGetSession.mockResolvedValueOnce({ status: 'active' });
    const d = device('a', 'sess_old');
    await deliverableTokens(USER, [d], NOW);
    mockGetSession.mockRejectedValue(clerkError(503));
    const later = new Date(NOW.getTime() + SESSION_STATUS_STALE_MS + 1);
    expect(await deliverableTokens(USER, [{ ...d, lastSeenAt: later }], later)).toEqual([]);
  });
});

describe('a Clerk lookup that does not answer (AR2-7)', () => {
  afterEach(() => jest.useRealTimers());
  const hang = () => new Promise(() => undefined);
  /** Runs the gate under fake timers; 'pending' if it has not settled once the timeout has passed. */
  async function settleAfterTimeout(p: Promise<string[]>): Promise<string[] | 'pending'> {
    let out: string[] | 'pending' = 'pending';
    void p.then(v => (out = v));
    await jest.advanceTimersByTimeAsync(CLERK_LOOKUP_TIMEOUT_MS + 1);
    return out;
  }

  it(`gives up after ${CLERK_LOOKUP_TIMEOUT_MS} ms: a lookup failure — not sent, not cleared, counted`, async () => {
    jest.useFakeTimers({ now: NOW });
    mockGetSession.mockImplementation(hang);
    expect(CLERK_LOOKUP_TIMEOUT_MS).toBe(2000);
    expect(await settleAfterTimeout(deliverableTokens(USER, [device('a', 'sess_slow')], NOW))).toEqual([]);
    expect(mockClear).not.toHaveBeenCalled();
    expect(JSON.stringify(mockWarn.mock.calls)).toContain('"count":1');
  });

  it('falls back to a cached answer up to an hour old, as any lookup failure does', async () => {
    mockGetSession.mockResolvedValueOnce({ status: 'active' });
    const d = device('a', 'sess_slow_cached');
    await deliverableTokens(USER, [d], NOW);
    const later = new Date(NOW.getTime() + SESSION_STATUS_FRESH_MS + 1);
    jest.useFakeTimers({ now: later });
    mockGetSession.mockImplementation(hang);
    expect(await settleAfterTimeout(deliverableTokens(USER, [{ ...d, lastSeenAt: later }], later))).toEqual([
      d.pushToken,
    ]);
  });
});

describe('a token with no sign-in session', () => {
  it('is not used, outside the e2e auth bypass', async () => {
    expect(await deliverableTokens(USER, [device('n', null)], NOW)).toEqual([]);
    expect(mockGetSession).not.toHaveBeenCalled();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('is used under the e2e auth bypass, where there is no Clerk session to check', async () => {
    process.env.E2E_AUTH_BYPASS = 'true'; // NODE_ENV is 'test' (src/__tests__/env.ts)
    const d = device('n', null);
    expect(await deliverableTokens(USER, [d], NOW)).toEqual([d.pushToken]);
    expect(mockGetSession).not.toHaveBeenCalled();
  });
});
