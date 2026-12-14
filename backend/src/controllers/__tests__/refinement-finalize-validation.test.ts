/**
 * AR2-10 (work-vvcv): POST /sessions/:id/reconciler/refinement/finalize is the app's real share route for context:
 * its `content` is what the partner reads. It is validated by a schema (a string, trimmed, non-empty, at most
 * REFINEMENT_CONTENT_MAX characters; offerId a UUID) and answered 400 otherwise, with nothing read or shared. A valid
 * body shares the trimmed text. The service is mocked; the share itself is in the reconciler target tests.
 */
import type { Request, Response } from 'express';
import { REFINEMENT_CONTENT_MAX } from '@meet-without-fear/shared';

const SESSION = '00000000-0000-7000-8000-000000000001';
const BOB = '00000000-0000-7000-8000-000000000002';
const ADA = '00000000-0000-7000-8000-000000000003';
const OFFER = '00000000-0000-7000-8000-000000000004';

const mockFindOffer = jest.fn();
const mockSessionFind = jest.fn().mockResolvedValue({ status: 'ACTIVE' });
jest.mock('../../lib/prisma', () => ({
  prisma: {
    session: { findUnique: (...a: unknown[]) => mockSessionFind(...a) },
    contextShareOffer: { findFirst: (...a: unknown[]) => mockFindOffer(...a), count: jest.fn().mockResolvedValue(1) },
  },
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));
jest.mock('../../lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock('../../lib/bedrock', () => ({ getModelCompletion: jest.fn(), BrainActivityCallType: {} }));
jest.mock('../../services/empathy-store', () => ({
  OFFER_RESULT_SELECT: {},
  sessionParties: jest.fn(async () => [
    { userId: BOB, name: 'Bob' },
    { userId: ADA, name: 'Ada' },
  ]),
  partyOf: (parties: Array<{ userId: string }>, who: { userId: string }) =>
    parties.find(p => p.userId === who.userId) ?? null,
  withOneAttemptMeta: async (offer: unknown) => offer,
}));
const mockShareAccepted = jest.fn();
jest.mock('../../services/reconciler', () => ({
  ...jest.requireActual('../../services/reconciler/sharing-errors'),
  shareAccepted: (...a: unknown[]) => mockShareAccepted(...a),
  resumeUndeliveredShare: jest.fn().mockResolvedValue(null),
  generateContextReceivedReflection: jest.fn().mockResolvedValue('reflection'),
}));
jest.mock('../../services/realtime', () => ({ notifyPartner: jest.fn(), publishSessionEvent: jest.fn() }));
jest.mock('../../services/empathy-realtime', () => ({ pingStage2Refresh: jest.fn() }));

import { refinementFinalizeHandler } from '../reconciler';

async function finalize(body: unknown) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = { user: { id: BOB, name: 'Bob' }, params: { id: SESSION }, body };
  await refinementFinalizeHandler(req as unknown as Request, res as unknown as Response);
  const status = res.status.mock.calls.length ? res.status.mock.calls[0][0] : 200;
  return { status, body: res.json.mock.calls[0]?.[0] };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFindOffer.mockResolvedValue({ id: OFFER, attempt: { authorUserId: ADA } });
  mockShareAccepted.mockResolvedValue({ sharedMessageId: 'm1' });
});

it.each([
  ['no content', { offerId: OFFER }],
  ['empty content', { offerId: OFFER, content: '' }],
  ['whitespace only', { offerId: OFFER, content: ' \n\t ' }],
  ['a number', { offerId: OFFER, content: 42 }],
  ['an object', { offerId: OFFER, content: { text: 'I felt alone' } }],
  ['an array', { offerId: OFFER, content: ['I felt alone'] }],
  ['too long', { offerId: OFFER, content: 'a'.repeat(REFINEMENT_CONTENT_MAX + 1) }],
  ['no offer id', { content: 'I felt alone' }],
  ['an offer id that is not a UUID', { offerId: 'x', content: 'I felt alone' }],
])('%s: 400, nothing read, nothing shared', async (_label, body) => {
  const res = await finalize(body);
  expect(res.status).toBe(400);
  expect(res.body).toMatchObject({ success: false, error: { code: 'VALIDATION_ERROR' } });
  expect(mockSessionFind).not.toHaveBeenCalled();
  expect(mockFindOffer).not.toHaveBeenCalled();
  expect(mockShareAccepted).not.toHaveBeenCalled();
});

it('shares the trimmed text, at the maximum length too', async () => {
  const atMax = 'b'.repeat(REFINEMENT_CONTENT_MAX);
  for (const [content, shared] of [
    ['  I felt alone that night.  \n', 'I felt alone that night.'],
    [atMax, atMax],
  ]) {
    mockShareAccepted.mockClear();
    const res = await finalize({ offerId: OFFER, content });
    expect(res.status).toBe(200);
    expect(mockShareAccepted).toHaveBeenCalledWith(
      expect.objectContaining({ offerId: OFFER, sharedContent: shared, refinement: shared }),
    );
    expect(res.body.data.sharedContent).toBe(shared);
  }
});
