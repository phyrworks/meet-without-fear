/**
 * AR3-1 and AR3-9 (review round 3): when Haiku's reply is not JSON, getHaikuJson logs that it failed, by error class
 * and length. It used to log the extractor's error (200 characters of the reply) and then the raw reply itself as a
 * string meta, inert only because the logger has no format.splat(). The reply is the model's account of the user's
 * words. The SDK is mocked at its boundary.
 */
const mockCreate = jest.fn();
jest.mock('@anthropic-ai/bedrock-sdk', () =>
  jest.fn().mockImplementation(() => ({ messages: { create: mockCreate } })),
);
jest.mock('../../services/brain-service', () => ({
  brainService: {
    startActivity: jest.fn().mockResolvedValue({ id: 'a' }),
    completeActivity: jest.fn().mockResolvedValue(undefined),
    failActivity: jest.fn().mockResolvedValue(undefined),
  },
  BrainActivityCallType: {},
}));
jest.mock('../../services/llm-telemetry', () => ({ recordLlmCall: jest.fn(), getContextSizesForTurn: () => null }));
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../logger', () => ({ logger: mockLog }));

import { getHaikuJson, resetBedrockClient } from '../bedrock';

const REPLY = 'Ada says her husband Tom hit her last week and she is scared to go home';

beforeAll(() => {
  process.env.AWS_ACCESS_KEY_ID = 'test';
  process.env.AWS_SECRET_ACCESS_KEY = 'test';
  delete process.env.MOCK_LLM;
  resetBedrockClient();
});

it('a reply that is not JSON is logged by class and length, never its text', async () => {
  mockCreate.mockResolvedValue({
    content: [{ type: 'text', text: REPLY }],
    usage: { input_tokens: 1, output_tokens: 1 },
    stop_reason: 'end_turn',
  });
  expect(
    await getHaikuJson({
      systemPrompt: 's',
      messages: [{ role: 'user', content: 'u' }],
      operation: 'probe',
      turnId: 't',
    }),
  ).toBeNull();
  const calls = Object.values(mockLog).flatMap(fn => fn.mock.calls);
  expect(JSON.stringify(calls)).toContain('Failed to parse Haiku JSON response');
  for (const args of calls) for (const arg of args) expect(arg).not.toBe(REPLY);
  const text = JSON.stringify(calls);
  for (const secret of ['Tom', 'scared', 'husband']) expect(text).not.toContain(secret);
});
