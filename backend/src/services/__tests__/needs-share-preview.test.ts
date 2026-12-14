/**
 * M7 (PARB-3, APIB-6): the partner reads an AI-rewritten version of each shared need. The owner reads that exact
 * text before they share (the preview), and what is shared is that text — not a second rewrite the owner never saw.
 */
import { NeedCategory } from '@meet-without-fear/shared';

const getModelCompletion = jest.fn();
jest.mock('../../lib/bedrock', () => ({ getModelCompletion: (...args: unknown[]) => getModelCompletion(...args) }));
jest.mock('../../lib/logger', () => ({ logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } }));

/** The text each app.need_share call wrote, by need id. */
const written = new Map<string, string>();
const tx = {
  consent: { findFirst: jest.fn().mockResolvedValue(null), create: jest.fn().mockResolvedValue({}) },
  $executeRaw: jest.fn(async (_strings: TemplateStringsArray, needId: string, text: string) => {
    written.set(needId, text);
    return 1;
  }),
};
jest.mock('../../lib/prisma', () => ({
  prisma: {
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    participant: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  },
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));
jest.mock('../../lib/prisma-encryption-middleware', () => ({
  decryptRawRows: (rows: unknown) => rows,
  encryptColumnValue: (_t: string, _c: string, v: string) => v,
}));
jest.mock('../../lib/share-moments', () => ({ reencryptForSession: jest.fn() }));
jest.mock('../milestone-writer', () => ({ reachMilestone: jest.fn() }));

import { isShareableText, previewSharedTexts, shareNeeds } from '../needs-share';

const seat = { sessionId: '00000000-0000-7000-8000-000000000001', userId: '00000000-0000-7000-8000-000000000002' };
const need = {
  id: '00000000-0000-7000-8000-0000000000a1',
  label: 'For you to stop yelling at me',
  category: NeedCategory.SAFETY,
  evidence: ['you always yell'],
};

beforeEach(() => {
  jest.clearAllMocks();
  written.clear();
});

describe('previewSharedTexts', () => {
  it("returns each need's rewritten text to its owner and writes nothing", async () => {
    getModelCompletion.mockResolvedValueOnce('I want our talks to feel calm and safe.');

    const preview = await previewSharedTexts(seat.sessionId, [need]);

    expect(preview).toEqual([{ needId: need.id, sharedText: 'I want our talks to feel calm and safe.' }]);
    expect(written.size).toBe(0);
    expect(tx.consent.create).not.toHaveBeenCalled();
  });
});

describe('shareNeeds with the text the owner was shown', () => {
  it('shares exactly that text and asks the model for nothing', async () => {
    getModelCompletion.mockResolvedValue('A different rewrite the owner never saw.');

    await shareNeeds({
      sessionId: seat.sessionId,
      seat,
      needs: [{ ...need, sharedText: 'I want our talks to feel calm and safe.' }],
    });

    expect(written.get(need.id)).toBe('I want our talks to feel calm and safe.');
    expect(getModelCompletion).not.toHaveBeenCalled();
  });

  it('reports the text shared for each need, for the owner', async () => {
    const result = await shareNeeds({
      sessionId: seat.sessionId,
      seat,
      needs: [{ ...need, sharedText: 'I want our talks to feel calm and safe.' }],
    });

    expect(result.sharedTexts).toEqual([{ needId: need.id, sharedText: 'I want our talks to feel calm and safe.' }]);
  });
});

describe('isShareableText', () => {
  it('accepts a rewrite that carries no private wording', () => {
    expect(isShareableText('I want our talks to feel calm and safe.', need)).toBe(true);
  });

  it.each([
    ['empty', '   '],
    ['the private label, verbatim', 'I need for you to stop yelling at me'],
    ['an evidence quote, verbatim', 'When you always yell I shut down'],
    ['over 200 characters', 'calm '.repeat(41)],
  ])('refuses %s', (_why, text) => {
    expect(isShareableText(text, need)).toBe(false);
  });
});
