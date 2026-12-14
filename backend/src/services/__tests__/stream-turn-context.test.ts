/**
 * assembleStreamTurnContext — the context of a streaming chat turn, the path users actually chat on — with its
 * readers mocked at the module boundary (no database).
 *
 * M23 (review 2026-12-10, AI-13): the crisis check ran only on the non-streaming orchestrator, whose callers pass
 * synthetic triggers. A real turn that names self-harm now gets the same safety block the orchestrator adds.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

const mockPrisma = {
  moodReading: { findFirst: jest.fn(async () => null) },
  empathyAttempt: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  draft: { findFirst: jest.fn(async () => null) },
  message: { findFirst: jest.fn(async () => null) },
};
jest.mock('../../lib/prisma', () => ({ prisma: mockPrisma }));
jest.mock('../../lib/request-context', () => ({ updateContext: jest.fn() }));
jest.mock('../conversation-summarizer', () => ({ getSessionSummary: jest.fn(async () => null) }));
jest.mock('../contacts', () => ({ pendingInviteeNames: jest.fn(async () => new Map()) }));
jest.mock('../participant-resolver', () => ({
  getPartnerParticipant: jest.fn(async () => ({ userId: 'bob', displayName: 'Bob' })),
  resolveParticipant: jest.fn(),
}));

const mockSharedVessel = { guidance: [] as unknown[], sharedContexts: [] as unknown[] };
jest.mock('../context-assembler', () => ({
  buildContextForParticipant: jest.fn(async () => ({
    sharedVessel: mockSharedVessel,
    notableFacts: [],
    sharedContentHistory: null,
    milestoneContext: null,
  })),
  formatContextForPrompt: jest.fn(() => 'BUNDLE'),
}));

const mockHistory: Array<{ id: string; role: string; kind: string; content: string; createdAt: Date }> = [];
jest.mock('../message-store', () => ({
  listConversationMessages: jest.fn(async () => mockHistory.slice().reverse()),
  countOwnTurns: jest.fn(async () => 1),
  legacyRole: (role: string) => role,
}));
jest.mock('../model-history', () => ({
  toModelTurn: (m: { role: string; content: string }) => ({
    role: m.role === 'USER' ? 'user' : 'assistant',
    content: m.content,
  }),
}));
jest.mock('../stage-shim', () => ({ loadStageStates: jest.fn(async () => new Map()) }));

const mockBuildStagePrompt = jest.fn((..._args: unknown[]) => ({ staticBlock: 'S', dynamicBlock: 'D' }));
jest.mock('../stage-prompts', () => ({ buildStagePrompt: (...a: unknown[]) => mockBuildStagePrompt(...a) }));
jest.mock('../llm-telemetry', () => ({ estimateContextSizes: jest.fn(() => ({})), recordContextSizes: jest.fn() }));
jest.mock('../stage4-store', () => ({}));
jest.mock('../tending.service', () => ({}));
jest.mock('../stage4-state', () => ({}));
jest.mock('../stage4-prompts', () => ({
  buildTendingConversationPrompt: jest.fn(),
  isExplicitAskForInput: () => false,
}));
jest.mock('../prejoin-edit-opener', () => ({ deriveAwaitingRevision: () => false }));

import { assembleStreamTurnContext } from '../stream-turn-context';

const participant = { sessionId: 's1', userId: 'ada', mainConversationId: 'c1' } as never;

async function turn(userMessage: string, currentStage = 1) {
  mockHistory.length = 0;
  mockHistory.push(
    { id: 'c1:1', role: 'AI', kind: 'CHAT', content: 'How are you?', createdAt: new Date('2026-12-01T10:00:00Z') },
    { id: 'c1:2', role: 'USER', kind: 'CHAT', content: userMessage, createdAt: new Date('2026-12-01T10:01:00Z') },
  );
  return assembleStreamTurnContext({
    requestId: 'r1',
    sessionId: 's1',
    user: { id: 'ada', name: 'Ada' },
    participant,
    session: { status: 'ACTIVE', topicFrame: null, topicFrameConfirmedAt: null },
    currentStage,
    refiningNeedContext: null,
    userMessage,
  });
}

const lastUserContent = (ctx: Awaited<ReturnType<typeof turn>>) =>
  ctx.messagesWithContext[ctx.messagesWithContext.length - 1].content;

describe('crisis check on the streaming turn (M23)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('a turn naming self-harm carries the safety block and the crisis resources', async () => {
    const ctx = await turn('Honestly some nights I want to kill myself.');
    const last = lastUserContent(ctx);
    expect(last).toContain('[SAFETY ALERT: Crisis signals detected in this message.');
    expect(last).toContain('988 Suicide & Crisis Lifeline');
    // Before the bundle, as the non-streaming orchestrator places it; the user's words still close the turn.
    expect(last.indexOf('[SAFETY ALERT')).toBeLessThan(last.indexOf('BUNDLE'));
    expect(last.endsWith('User message: Honestly some nights I want to kill myself.')).toBe(true);
  });

  it('an ordinary turn carries no safety block', async () => {
    const ctx = await turn('We argued about the dishes again.');
    expect(lastUserContent(ctx)).not.toContain('SAFETY ALERT');
    expect(lastUserContent(ctx)).not.toContain('988');
  });

  it('a "concern" level signal adds no resources, as on the non-streaming path', async () => {
    const ctx = await turn('Sometimes I feel unsafe when we fight.');
    expect(lastUserContent(ctx)).not.toContain('SAFETY ALERT');
  });

  it('the detection is logged without the message text', async () => {
    const text = 'Honestly some nights I want to kill myself.';
    await turn(text);
    const logged = JSON.stringify([
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
      ...mockLogger.error.mock.calls,
    ]);
    expect(logged).toContain('safety signal');
    expect(logged).not.toContain('kill myself');
  });
});
