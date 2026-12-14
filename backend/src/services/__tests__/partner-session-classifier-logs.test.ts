/**
 * AR1-15 (review 2026-12-10): the background classifier logged the first 50 chars of the topic context it drew from
 * the user's conversation. CLAUDE.md: never log message content; counts and lengths only.
 */

jest.mock('../../utils/circuit-breaker', () => ({
  withHaikuCircuitBreaker: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));
const mockHaiku = jest.fn();
jest.mock('../../lib/bedrock', () => ({
  getHaikuJson: (...a: unknown[]) => mockHaiku(...a),
  BrainActivityCallType: { PARTNER_SESSION_CLASSIFICATION: 'PARTNER_SESSION_CLASSIFICATION' },
}));
jest.mock('../../lib/prisma', () => ({
  getAiPrisma: () => ({ $queryRaw: jest.fn(async () => []), $executeRaw: jest.fn(async () => 1) }),
}));
jest.mock('../../lib/request-context', () => ({
  withSessionScope: jest.fn(async (_s: string, fn: () => Promise<unknown>) => fn()),
}));
jest.mock('../../lib/prisma-encryption-middleware', () => ({
  encryptColumnValue: (_t: string, _c: string, v: unknown) => v,
}));
jest.mock('../embedding', () => ({ embedSessionContent: jest.fn(async () => undefined) }));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import { runPartnerSessionClassifier } from '../partner-session-classifier';

const input = {
  userMessage: 'Sam keeps cancelling our weekend plans.',
  conversationHistory: [],
  sessionId: 's1',
  userId: 'ada',
  turnId: 't1',
};

describe('partner-session classifier logs (AR1-15)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ['legacy', { topicContext: 'weekend plans with Sam', notableFacts: [{ category: 'People', fact: 'Sam cancels' }] }],
    [
      'diff',
      {
        topicContext: 'weekend plans with Sam',
        upsert: [{ category: 'People', fact: 'Sam cancels' }],
        delete: [],
      },
    ],
  ])('the %s format logs no topic text', async (_name, answer) => {
    mockHaiku.mockResolvedValueOnce(answer);
    await runPartnerSessionClassifier(input);
    const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
    expect(logged).toContain('classification complete');
    expect(logged).not.toContain('weekend');
  });
});
