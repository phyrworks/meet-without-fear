/**
 * M7 (PARB-3, APIB-6): the owner previews the text the partner will read, and the share delivers exactly that text.
 * The controller's wiring, with the stores mocked (the share path's database behavior: needs-share.target.test.ts).
 */
import { NeedCategory } from '@meet-without-fear/shared';
import type { Request, Response } from 'express';

const participant = {
  sessionId: '00000000-0000-7000-8000-000000000001',
  userId: '00000000-0000-7000-8000-000000000002',
  joinedAt: new Date(0),
  mainConversationId: null,
};
const needs = [
  {
    id: '00000000-0000-7000-8000-0000000000a1',
    label: 'For you to stop yelling at me',
    category: NeedCategory.SAFETY,
    evidence: ['you always yell'],
    confirmedAt: new Date(0),
  },
];

jest.mock('../../lib/prisma', () => ({
  prisma: { session: { findUnique: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) } },
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));
jest.mock('../../lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock('../../services/stage-shim', () => ({
  loadStageStates: jest.fn(async () => ({ get: () => ({ current: { stage: 3 } }) })),
}));
jest.mock('../../services/needs', () => ({
  listOwnNeeds: jest.fn(async () => needs),
  captureProposedNeedsForUser: jest.fn(),
  NEED_SELECT: {},
  toIdentifiedNeedDTO: jest.fn(),
  withNeedReframingWarning: jest.fn(),
}));
const shareNeeds = jest.fn();
const previewSharedTexts = jest.fn();
jest.mock('../../services/needs-share', () => {
  const actual = jest.requireActual('../../services/needs-share');
  return {
    ...actual,
    listSharedNeeds: jest.fn(async () => []),
    participantsWhoShared: jest.fn(async () => new Set()),
    shareNeeds: (...args: unknown[]) => shareNeeds(...args),
    previewSharedTexts: (...args: unknown[]) => previewSharedTexts(...args),
  };
});
jest.mock('../../services/realtime', () => ({
  notifyPartner: jest.fn(),
  publishMessageAIResponse: jest.fn(),
  publishSessionEvent: jest.fn(),
  publishUserEvent: jest.fn(),
}));
jest.mock('../../utils/session', () => ({ getPartnerUserId: jest.fn(async () => null) }));
jest.mock('../../services/message-store', () => ({ createFacilitatorMessage: jest.fn() }));
jest.mock('../../services/stage4-transition', () => ({ writeOwnStage4TransitionLine: jest.fn() }));
jest.mock('../../services/milestone-writer', () => ({ reachMilestone: jest.fn() }));

import { consentToShareNeeds, previewNeedsShare } from '../stage3';

function call(handler: (req: Request, res: Response) => Promise<void>, body: unknown = {}) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const req = { user: { id: participant.userId }, params: { id: participant.sessionId }, participant, body };
  return { res, run: () => handler(req as unknown as Request, res as unknown as Response) };
}

const PREVIEW = 'I want our talks to feel calm and safe.';

beforeEach(() => {
  jest.clearAllMocks();
  shareNeeds.mockResolvedValue({
    sharedAt: new Date(0),
    allShared: false,
    completedNow: false,
    sharedTexts: [{ needId: needs[0].id, sharedText: PREVIEW }],
  });
});

describe('POST /needs/share-preview', () => {
  it('returns the text each live need would be shared as', async () => {
    previewSharedTexts.mockResolvedValue([{ needId: needs[0].id, sharedText: PREVIEW }]);
    const { res, run } = call(previewNeedsShare);
    await run();
    expect(res.json.mock.calls[0][0].data).toEqual({ needs: [{ needId: needs[0].id, sharedText: PREVIEW }] });
    expect(shareNeeds).not.toHaveBeenCalled();
  });
});

describe('POST /needs/consent with the previewed texts', () => {
  it('shares each need with the text the owner was shown, and returns it', async () => {
    const { res, run } = call(consentToShareNeeds, {
      needIds: [needs[0].id],
      sharedTexts: [{ needId: needs[0].id, sharedText: PREVIEW }],
    });
    await run();
    expect(shareNeeds.mock.calls[0][0].needs[0].sharedText).toBe(PREVIEW);
    expect(res.json.mock.calls[0][0].data.sharedNeeds).toEqual([{ needId: needs[0].id, sharedText: PREVIEW }]);
  });

  // AR1-6: without the texts the owner was shown there is nothing they agreed to; the server does not rewrite unseen.
  it.each([
    ['no sharedTexts', { needIds: [needs[0].id] }],
    ['sharedTexts: null', { needIds: [needs[0].id], sharedTexts: null }],
  ])('refuses a share with %s (400), sharing nothing', async (_why, body) => {
    const { res, run } = call(consentToShareNeeds, body);
    await run();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json.mock.calls[0][0].error.message).toMatch(/preview/i);
    expect(shareNeeds).not.toHaveBeenCalled();
  });

  it.each([
    ['a text carrying the private label', [{ needId: needs[0].id, sharedText: 'For you to stop yelling at me' }]],
    ['a text for another need', [{ needId: '00000000-0000-7000-8000-0000000000ff', sharedText: PREVIEW }]],
    ['no text for a shared need', []],
    [
      'two texts for one need',
      [
        { needId: needs[0].id, sharedText: PREVIEW },
        { needId: needs[0].id, sharedText: PREVIEW },
      ],
    ],
  ])('refuses %s (400), sharing nothing', async (_why, sharedTexts) => {
    const { res, run } = call(consentToShareNeeds, { needIds: [needs[0].id], sharedTexts });
    await run();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(shareNeeds).not.toHaveBeenCalled();
  });
});
