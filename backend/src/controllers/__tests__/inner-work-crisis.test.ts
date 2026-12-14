/**
 * AR1-9 (review 2026-12-10): the Inner Thoughts chat — the private solo chat, where disclosures are most likely — gets
 * the same crisis resources as the partner chat (M23): the safety block in front of the user's turn when the message
 * carries an urgent or emergency signal. And, as there (AR1-1), nothing about a match reaches a log line.
 */

const NOW = new Date('2026-12-01T10:00:00Z');
const mockReflection = {
  id: 'r1',
  userId: 'ada',
  title: 'Nights',
  summary: null,
  theme: null,
  status: 'ACTIVE',
  createdAt: NOW,
  updatedAt: NOW,
  distilledAt: null,
  linkedSessionId: null,
  linkedAt: null,
  contextSnapshot: null,
  messages: [] as unknown[],
  _count: { messages: 0 },
};
const mockPrisma = {
  reflection: {
    findFirst: jest.fn(async () => mockReflection),
    findMany: jest.fn(async () => []),
    create: jest.fn(async () => mockReflection),
    update: jest.fn(async () => mockReflection),
  },
  reflectionMessage: {
    create: jest.fn(async ({ data }: { data: { role: string; content: string } }) => ({
      id: `m-${data.role}`,
      reflectionId: 'r1',
      role: data.role,
      content: data.content,
      createdAt: NOW,
    })),
    findMany: jest.fn(async () => []),
  },
};
jest.mock('../../lib/prisma', () => ({
  prisma: mockPrisma,
  getAiPrisma: () => mockPrisma,
  getWorkerPrisma: () => mockPrisma,
}));

const mockGetSonnetResponse = jest.fn(async (_args: unknown) => '{"response":"I am here."}');
jest.mock('../../lib/bedrock', () => ({
  getSonnetResponse: (args: unknown) => mockGetSonnetResponse(args),
  getHaikuJson: jest.fn(async () => null),
  getCompletion: jest.fn(async () => null),
  BrainActivityCallType: { ORCHESTRATED_RESPONSE: 'ORCHESTRATED_RESPONSE' },
}));
jest.mock('../../services/conversation-summarizer', () => ({
  updateInnerThoughtsSummary: jest.fn(async () => undefined),
  getInnerThoughtsSummary: jest.fn(async () => null),
  formatInnerThoughtsSummaryForPrompt: jest.fn(() => ''),
  INNER_THOUGHTS_SUMMARIZATION_CONFIG: { recentMessagesToKeep: 10 },
}));
jest.mock('../../services/embedding', () => ({
  embedInnerWorkSessionContent: jest.fn(async () => undefined),
  searchTakeaways: jest.fn(async () => []),
}));
jest.mock('../../services/context-retriever', () => ({
  retrieveContext: jest.fn(async () => null),
  formatRetrievedContext: jest.fn(() => ''),
}));
jest.mock('../../services/memory-detector', () => ({
  detectMemoryIntent: jest.fn(async () => ({ hasMemoryIntent: false, suggestions: [] })),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import type { Request, Response } from 'express';
import { createInnerWorkSession, sendInnerWorkMessage } from '../inner-work';

const CRISIS = 'Honestly some nights I want to kill myself.';
const ORDINARY = 'We argued about the dishes again.';

async function call(handler: typeof sendInnerWorkMessage, body: object) {
  const json = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
  const req = { user: { id: 'ada', firstName: 'Ada' }, params: { id: 'r1' }, body } as unknown as Request;
  const next = jest.fn();
  handler(req, res, next);
  await new Promise(r => setTimeout(r, 0));
  expect(next).not.toHaveBeenCalled();
  expect(json).toHaveBeenCalled();
}

function lastModelTurn(): string {
  const args = mockGetSonnetResponse.mock.calls.at(-1)![0] as { messages: Array<{ content: string }> };
  return args.messages[args.messages.length - 1].content;
}

const paths: Array<[string, (text: string) => Promise<void>]> = [
  ['a message in an Inner Thoughts session', text => call(sendInnerWorkMessage, { content: text })],
  ['the first message that opens a session', text => call(createInnerWorkSession, { initialMessage: text })],
];

describe.each(paths)('Inner Thoughts crisis check: %s (AR1-9)', (_name, send) => {
  beforeEach(() => jest.clearAllMocks());

  it('a self-harm message gets the safety block and the crisis resources, then the words', async () => {
    await send(CRISIS);
    const turn = lastModelTurn();
    expect(turn).toContain('[SAFETY ALERT: Crisis signals detected in this message.');
    expect(turn).toContain('988 Suicide & Crisis Lifeline');
    expect(turn.endsWith(CRISIS)).toBe(true);
  });

  it('an ordinary message gets no safety block', async () => {
    await send(ORDINARY);
    expect(lastModelTurn()).toBe(ORDINARY);
  });

  it('nothing about the match reaches a log line', async () => {
    await send(CRISIS);
    const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
    for (const word of ['kill myself', 'suicide', 'emergency', 'severity', 'categor', 'Crisis', 'SAFETY']) {
      expect(logged).not.toContain(word);
    }
  });
});

// Found while fixing AR1-9: the memory-suggestion log line carried the suggested text, which is drawn from the
// user's message (CLAUDE.md: never log message content).
describe('Inner Thoughts memory suggestion log', () => {
  it('logs no suggested text', async () => {
    jest.clearAllMocks();
    const { detectMemoryIntent } = jest.requireMock('../../services/memory-detector');
    detectMemoryIntent.mockResolvedValueOnce({
      hasMemoryIntent: true,
      suggestions: [{ category: 'PREFERENCE', suggestedContent: 'Ada sleeps badly before visits', confidence: 'high' }],
    });
    mockReflection.messages = [{ id: 'm0', role: 'USER', content: 'earlier', createdAt: NOW }];
    await call(sendInnerWorkMessage, { content: ORDINARY });
    mockReflection.messages = [];
    expect(detectMemoryIntent).toHaveBeenCalled();
    const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
    expect(logged).toContain('Memory suggestion detected');
    expect(logged).not.toContain('sleeps badly');
  });
});
