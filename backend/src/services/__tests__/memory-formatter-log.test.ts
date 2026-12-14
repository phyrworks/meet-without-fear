/**
 * AR3-1 (review round 3): the memory formatter logged the user's request (100 characters) and the model's whole
 * answer. It logs neither now: what was asked of it and what it answered are the user's.
 */
const mockInfo = jest.fn();
jest.mock('../../lib/logger', () => ({
  logger: { info: (...a: unknown[]) => mockInfo(...a), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockHaiku = jest.fn();
jest.mock('../../lib/bedrock', () => ({ getHaikuJson: (...a: unknown[]) => mockHaiku(...a) }));
jest.mock('../memory-validator', () => ({ validateMemory: () => ({ valid: true }) }));

import { formatMemoryRequest, processMemoryUpdate } from '../memory-formatter';

beforeEach(() => {
  mockInfo.mockReset();
  mockHaiku.mockReset();
});

it('formatting a request logs neither the request nor the answer', async () => {
  mockHaiku.mockResolvedValue({ valid: true, content: 'Partner is called Tomasz', category: 'RELATIONSHIP' });
  await formatMemoryRequest('Remember my partner Tomasz hits me when he drinks');
  const text = JSON.stringify(mockInfo.mock.calls);
  for (const secret of ['Tomasz', 'hits', 'drinks']) expect(text).not.toContain(secret);
});

it('an update logs neither the memory, the change nor the answer', async () => {
  mockHaiku.mockResolvedValue({ valid: true, updatedContent: 'Partner is called Tomasz', changesSummary: 'renamed' });
  await processMemoryUpdate('Partner is called Tom', 'RELATIONSHIP' as never, 'his name is Tomasz');
  const text = JSON.stringify(mockInfo.mock.calls);
  for (const secret of ['Tomasz', 'renamed']) expect(text).not.toContain(secret);
});
