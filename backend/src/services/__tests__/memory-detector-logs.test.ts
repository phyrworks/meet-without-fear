/**
 * Found while fixing AR1-9 (review 2026-12-10): memory detection logged the user's message (its first 100 chars), the
 * model's raw answer, the suggested text and the topic context. CLAUDE.md: never log message content. Counts and
 * lengths only.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));
jest.mock('../../utils/circuit-breaker', () => ({
  withHaikuCircuitBreaker: jest.fn(async (fn: () => Promise<unknown>) => fn()),
}));
jest.mock('../../lib/bedrock', () => ({
  getHaikuJson: jest.fn(async () => ({
    hasMemoryIntent: true,
    suggestions: [
      { category: 'COMMUNICATION', suggestedContent: 'Keep replies short around bedtime', confidence: 'high' },
    ],
    topicContext: 'bedtime arguments with Sam',
  })),
}));

import { detectMemoryIntent } from '../memory-detector';

it('memory detection logs none of the message, the answer, the suggestion or the topic', async () => {
  const result = await detectMemoryIntent(
    'Please always keep replies short around bedtime',
    's1',
    't1',
    'inner-thoughts',
    [{ role: 'user', content: 'Sam and I fight at bedtime' }],
  );
  expect(result.suggestions).toHaveLength(1);

  const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
  expect(logged).toContain('[Memory Detector]');
  for (const text of ['always keep', 'Keep replies short', 'bedtime', 'Sam']) {
    expect(logged).not.toContain(text);
  }
});
