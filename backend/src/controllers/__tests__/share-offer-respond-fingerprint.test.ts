/**
 * AR1-12 (work-vvcv): an accept may name the suggestion its device showed (`shownSuggestionSha256`, SHA-256 hex of the
 * text as the API returned it). The controller's wiring, with the service mocked: the fingerprint reaches the service,
 * a malformed one is a 400 before the service runs, and "the suggestion changed" is a 409. The database behavior
 * (nothing delivered on a stale accept): share-refine-no-delivery.target.test.ts.
 */
import type { Request, Response } from 'express';

const SESSION = '00000000-0000-7000-8000-000000000001';
const BOB = '00000000-0000-7000-8000-000000000002';
const ADA = '00000000-0000-7000-8000-000000000003';

jest.mock('../../lib/prisma', () => ({
  prisma: { session: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) } },
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));
jest.mock('../../lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock('../../lib/bedrock', () => ({ getModelCompletion: jest.fn(), BrainActivityCallType: {} }));
jest.mock('../../services/empathy-store', () => ({
  OFFER_RESULT_SELECT: {},
  sessionParties: jest.fn(async () => [{ userId: BOB }, { userId: ADA }]),
  partyOf: (parties: Array<{ userId: string }>, who: { userId: string }) =>
    parties.find(p => p.userId === who.userId) ?? null,
  withOneAttemptMeta: jest.fn(),
}));
const respondToShareSuggestion = jest.fn();
jest.mock('../../services/reconciler', () => {
  const actual = jest.requireActual('../../services/reconciler/sharing-errors');
  return {
    ...actual,
    respondToShareSuggestion: (...args: unknown[]) => respondToShareSuggestion(...args),
  };
});
jest.mock('../../services/realtime', () => ({ notifyPartner: jest.fn(), publishSessionEvent: jest.fn() }));
jest.mock('../../services/empathy-realtime', () => ({ pingStage2Refresh: jest.fn() }));

import { respondToShareOfferHandler } from '../reconciler';
import { ShownSuggestionChangedError } from '../../services/reconciler/sharing-errors';

const SHOWN = 'a'.repeat(64);

async function respond(body: unknown) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = { user: { id: BOB, name: 'Bob' }, params: { id: SESSION }, body };
  await respondToShareOfferHandler(req as unknown as Request, res as unknown as Response);
  const status = res.status.mock.calls.length ? res.status.mock.calls[0][0] : 200;
  return { status, body: res.json.mock.calls[0]?.[0] };
}

beforeEach(() => jest.clearAllMocks());

it('passes the shown fingerprint to the service', async () => {
  respondToShareSuggestion.mockResolvedValue({ status: 'declined', sharedContent: null, guesserUpdated: false });
  const res = await respond({ action: 'accept', shownSuggestionSha256: SHOWN });
  expect(res.status).toBe(200);
  expect(respondToShareSuggestion).toHaveBeenCalledWith(SESSION, BOB, {
    action: 'accept',
    refinedContent: undefined,
    shownSuggestionSha256: SHOWN,
  });
});

it.each([['abc'], ['A'.repeat(64)], [42]])('refuses a malformed fingerprint (%p) before the service runs', async v => {
  const res = await respond({ action: 'accept', shownSuggestionSha256: v });
  expect(res.status).toBe(400);
  expect(respondToShareSuggestion).not.toHaveBeenCalled();
});

it('answers 409 when the suggestion changed since it was shown', async () => {
  respondToShareSuggestion.mockRejectedValue(new ShownSuggestionChangedError());
  const res = await respond({ action: 'accept', shownSuggestionSha256: SHOWN });
  expect(res.status).toBe(409);
  expect(res.body).toMatchObject({ success: false, error: { code: 'CONFLICT' } });
  expect(JSON.stringify(res.body)).toMatch(/changed/i);
});
