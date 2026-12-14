/**
 * Owner decision 2026-12-14: a push token is bound to the sign-in session it was registered in. The session id is
 * the verified Clerk token's `sid` claim, put into the request context by the auth middleware — never anything the
 * request body says.
 */
import type { NextFunction, Request, Response } from 'express';

const mockVerifyToken = jest.fn();
jest.mock('@clerk/express', () => ({
  verifyToken: (...args: unknown[]) => mockVerifyToken(...args),
  clerkClient: { users: { getUser: jest.fn() } },
}));
const USER_ID = '01900000-0000-7000-8000-000000000001';
jest.mock('../../lib/prisma', () => ({
  prisma: {
    user: {
      findUnique: jest.fn(async () => ({ id: USER_ID, email: 'ada@example.test', kind: 'human', name: 'Ada' })),
    },
  },
  getAuthPrisma: () => ({ $queryRaw: jest.fn(async () => [{ id: USER_ID }]) }),
  getE2EToolingPrisma: () => ({}),
}));

import { requireAuth } from '../auth';
import { getRequestContext, runWithContext } from '../../lib/request-context';

const run = async (body: unknown = {}) => {
  const req = { headers: { authorization: 'Bearer token' }, body } as unknown as Request;
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response;
  let seen: string | undefined;
  await runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now() }, async () => {
    const next: NextFunction = () => {
      seen = getRequestContext()?.authSessionId;
    };
    await requireAuth(req, res, next);
  });
  return seen;
};

beforeEach(() => {
  process.env.CLERK_SECRET_KEY = 'sk_test_xxx';
  delete process.env.E2E_AUTH_BYPASS;
  mockVerifyToken.mockReset();
});

it('puts the verified token’s sid into the request context', async () => {
  mockVerifyToken.mockResolvedValue({ sub: 'user_clerk_1', sid: 'sess_verified_1' });
  expect(await run()).toBe('sess_verified_1');
});

it('takes no session id from the request body', async () => {
  mockVerifyToken.mockResolvedValue({ sub: 'user_clerk_1' });
  expect(await run({ authSessionId: 'sess_from_body', sid: 'sess_from_body' })).toBeUndefined();
});
