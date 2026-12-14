/**
 * AR3-3 (review round 3): the model's dispatch tag is free text it writes, and it is its own classification of what
 * the user wrote (`SAFETY_CONCERN: …`). Those lines carry the user and session ids, and an error-level one reached
 * Sentry as extra.dispatchTag. They log that a dispatch happened, handled or not, never the tag.
 */
const mockLog = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLog }));
jest.mock('../../lib/bedrock', () => ({
  getSonnetResponse: jest.fn().mockResolvedValue('Here is how the process works.'),
  BrainActivityCallType: { ORCHESTRATED_RESPONSE: 'ORCHESTRATED_RESPONSE' },
}));

import { handleDispatch, type DispatchContext } from '../dispatch-handler';

const logged = () => JSON.stringify(Object.values(mockLog).flatMap(fn => fn.mock.calls));
const context: DispatchContext = {
  userMessage: 'm',
  conversationHistory: [],
  userName: 'Ann',
  partnerName: 'Bo',
  sessionId: 's',
  turnId: 't',
};

beforeEach(() => Object.values(mockLog).forEach(fn => fn.mockReset()));

it.each([
  'SAFETY_CONCERN: user describes being hit by her partner',
  'SAFETY_CONCERN_MENTAL_HEALTH_CRISIS',
  'EXPLAIN_SHARING_HISTORY_ABOUT_AFFAIR',
  'PARTNER_IS_CHEATING_UNKNOWN',
])('handleDispatch(%p) logs no tag', async tag => {
  await handleDispatch(tag, context);
  expect(logged()).not.toMatch(/SAFETY|CRISIS|hit|AFFAIR|CHEATING|SHARING_HISTORY/);
});

describe('stream turn resolution', () => {
  // The handler itself is not under test here.
  const mockHandle = jest.fn();
  beforeAll(() => {
    jest.resetModules();
    jest.doMock('../dispatch-handler', () => ({ handleDispatch: (...a: unknown[]) => mockHandle(...a) }));
  });

  async function resolve(dispatch: string, accumulatedText = 'Visible.') {
    const { resolveStreamTurn } = await import('../stream-turn-resolution');
    const captured = {
      thinking: '',
      draft: '',
      need: '',
      needAction: '',
      needs: '',
      stage4Proposals: '',
      stage4Walkthrough: '',
      dispatch,
    };
    return resolveStreamTurn({
      requestId: 'req-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      currentStage: 1,
      isInvitationPhase: false,
      content: 'user said this',
      history: [],
      userName: 'Ann',
      partnerName: 'Bo',
      session: { status: 'ACTIVE' },
      accumulatedText,
      metadata: {},
      captured,
      emitVisibleChunk: jest.fn(),
    } as never);
  }

  it.each([
    ['handled', 'Please try again.'],
    ['unhandled', null],
  ])('a %s dispatch logs no tag', async (_label, reply) => {
    mockHandle.mockResolvedValue(reply);
    await resolve('SAFETY_CONCERN_SELF_HARM').catch(() => undefined);
    expect(logged()).not.toMatch(/SAFETY|SELF_HARM/);
  });

  it('the empty-response error carries no tag', async () => {
    mockHandle.mockResolvedValue(null);
    await expect(resolve('SAFETY_CONCERN_SELF_HARM', '  ')).rejects.toThrow('AI response was empty');
    expect(logged()).not.toMatch(/SAFETY|SELF_HARM/);
  });
});
