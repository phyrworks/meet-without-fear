/**
 * AR2-3 (review 2026-12-10): the per-turn metrics line carries the turn id (session and user) and is written for
 * every turn. A crisis match puts the safety block into the model's input, so the provider's input-token and cache
 * counts jump with it; the line keeps calls, output tokens, duration and models only. The counts stay in
 * brain_activity, whose shape is unchanged.
 */
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import { finalizeTurnMetrics, recordContextSizes, recordLlmCall } from '../llm-telemetry';

it('the per-turn metrics line writes no input-token or cache counts', () => {
  recordLlmCall('s1-u1-3', {
    model: 'sonnet',
    operation: 'converse',
    inputTokens: 4321,
    outputTokens: 210,
    durationMs: 900,
    cacheReadInputTokens: 3000,
    cacheWriteInputTokens: 1234,
  });
  recordContextSizes('s1-u1-3', { pinnedTokens: 1, summaryTokens: 2, recentTokens: 3, ragTokens: 4 });
  finalizeTurnMetrics('s1-u1-3');

  const logged = JSON.stringify(mockLogger.info.mock.calls);
  expect(logged).toContain('tokens_out=210');
  for (const value of ['4321', '3000', '1234', 'tokens_in', 'cache_']) expect(logged).not.toContain(value);
});
