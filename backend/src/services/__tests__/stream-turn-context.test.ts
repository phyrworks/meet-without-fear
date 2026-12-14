/**
 * assembleStreamTurnContext — the context of a streaming chat turn, the path users actually chat on — with its
 * readers mocked at the module boundary (no database).
 *
 * M23 (review 2026-12-10, AI-13): the crisis check ran only on the non-streaming orchestrator, whose callers pass
 * synthetic triggers. A real turn that names self-harm now gets the same safety block the orchestrator adds.
 *
 * M33 (PARB-1): a participant refining their empathy (Stage 2B) gets the partner's "not quite" feedback on that
 * round in the prompt, as on main, when it is newer than the last context the partner shared.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

const mockPrisma = {
  moodReading: { findFirst: jest.fn(async () => null) },
  empathyAttempt: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  draft: { findFirst: jest.fn(async () => null) },
  message: { findFirst: jest.fn(async (args: { where: Record<string, unknown> }) => mockFindMessage(args.where)) },
};

/** Delivered rows, and a findFirst over them that honors the equality filters and `orderBy: { seq: 'desc' }`. */
type Row = {
  conversationId: string;
  seq: number;
  kind: string;
  senderUserId: string | null;
  sourceAttemptId: string | null;
  content: string;
  createdAt: Date;
};
const mockMessages: Row[] = [];
function mockFindMessage(where: Record<string, unknown>) {
  const hits = mockMessages.filter(m => Object.entries(where).every(([k, v]) => m[k as keyof Row] === v));
  return hits.sort((a, b) => b.seq - a.seq)[0] ?? null;
}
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

  it('a crisis turn writes nothing about the match to any log (AR1-1)', async () => {
    jest.clearAllMocks();
    await turn('Honestly some nights I want to kill myself.');
    const logged = JSON.stringify([
      ...mockLogger.debug.mock.calls,
      ...mockLogger.info.mock.calls,
      ...mockLogger.warn.mock.calls,
      ...mockLogger.error.mock.calls,
    ]);
    for (const word of ['kill myself', 'suicide', 'emergency', 'urgent', 'severity', 'categor', 'safety', 'Crisis']) {
      expect(logged).not.toContain(word);
    }
  });

  it('the logged context length does not change with a match (AR1-1)', async () => {
    const lengthLine = () =>
      mockLogger.info.mock.calls.map(c => String(c[0])).find(m => m.includes('Formatted context:'));
    jest.clearAllMocks();
    await turn('We argued about the dishes again.');
    const ordinary = lengthLine();
    jest.clearAllMocks();
    await turn('Honestly some nights I want to kill myself.');
    expect(ordinary).toBeDefined();
    expect(lengthLine()).toBe(ordinary);
  });

  it('the recorded context sizes do not change with a match (AR2-3)', async () => {
    const { estimateContextSizes } = jest.requireMock('../llm-telemetry');
    const summary = () => (estimateContextSizes as jest.Mock).mock.calls.at(-1)[0].summary;
    jest.clearAllMocks();
    await turn('We argued about the dishes again.');
    const ordinary = summary();
    jest.clearAllMocks();
    await turn('Honestly some nights I want to kill myself.');
    expect(ordinary).toBeDefined();
    expect(summary()).toBe(ordinary);
  });
});

describe("Stage 2B refinement: the partner's feedback reaches the prompt (M33)", () => {
  const T = (min: number) => new Date(`2026-12-01T10:${String(min).padStart(2, '0')}:00Z`);
  const feedback = (over: Partial<Row>): Row => ({
    conversationId: 'c1',
    seq: 5,
    kind: 'VALIDATION_FEEDBACK',
    senderUserId: 'bob',
    sourceAttemptId: 'att-2',
    content: 'You missed that I felt alone that week.',
    createdAt: T(5),
    ...over,
  });
  const share = (deliveredAt: Date) => ({
    direction: 'partner_to_user',
    status: 'ACCEPTED',
    deliveryStatus: 'DELIVERED',
    content: 'I was scared about money.',
    sharedAt: deliveredAt,
    deliveredAt,
  });
  const promptContext = () => {
    const call = mockBuildStagePrompt.mock.calls[mockBuildStagePrompt.mock.calls.length - 1];
    expect(call[0]).toBe(21);
    return call[1] as { sharedContextFromPartner?: string; sharedContextFromPartnerKind?: string };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockMessages.length = 0;
    mockSharedVessel.sharedContexts = [];
    mockPrisma.empathyAttempt.findFirst.mockImplementation((async () => ({
      id: 'att-2',
      content: 'You felt let down.',
    })) as never);
  });
  afterAll(() => mockPrisma.empathyAttempt.findFirst.mockImplementation(async () => null));

  it('feedback the partner sent on this round is in the prompt, labelled as feedback', async () => {
    mockMessages.push(feedback({}));
    await turn('Let me try again.', 2);
    expect(promptContext()).toMatchObject({
      sharedContextFromPartner: 'You missed that I felt alone that week.',
      sharedContextFromPartnerKind: 'validation feedback',
    });
  });

  it('feedback newer than the last shared context supersedes it; an older one does not', async () => {
    mockSharedVessel.sharedContexts = [share(T(3))];
    mockMessages.push(feedback({ createdAt: T(5) }));
    await turn('Let me try again.', 2);
    expect(promptContext().sharedContextFromPartnerKind).toBe('validation feedback');

    mockSharedVessel.sharedContexts = [share(T(8))];
    await turn('Let me try again.', 2);
    expect(promptContext()).toMatchObject({
      sharedContextFromPartner: 'I was scared about money.',
      sharedContextFromPartnerKind: 'shared context',
    });
  });

  it("only feedback the partner sent on this round, in this participant's conversation", async () => {
    mockMessages.push(
      feedback({ seq: 7, sourceAttemptId: 'att-1', content: 'feedback on an earlier round' }),
      feedback({ seq: 8, senderUserId: 'carol', content: 'from someone else' }),
      feedback({ seq: 9, conversationId: 'c-bob', content: "in the partner's own conversation" }),
      feedback({ seq: 10, kind: 'SHARED_CONTEXT', content: 'not feedback' }),
    );
    await turn('Let me try again.', 2);
    expect(promptContext().sharedContextFromPartner).toBeUndefined();
  });
});
