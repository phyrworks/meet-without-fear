/**
 * work-k5fk.39 F10: the session channel reaches both participants, so a Stage 4 turn publishes on it only when
 * something the partner can see changed — a proposal both see added, edited, removed or restored, or a shared stance
 * revised — and then with no capture details (no counts, no "a choice was captured", no walkthrough need): each
 * client refetches its own state. A private choice, a private commitment or a walkthrough step publishes nothing;
 * the participant's own client refreshes from the stream's metadata.
 */

const captureStage4Turn = jest.fn();
const publishSessionEvent = jest.fn().mockResolvedValue(undefined);
const advanceWalkthrough = jest.fn();

jest.mock('../stage4-capture.service', () => ({ captureStage4Turn: (...a: unknown[]) => captureStage4Turn(...a) }));
jest.mock('../realtime', () => ({
  publishSessionEvent: (...a: unknown[]) => publishSessionEvent(...a),
  publishTopicFrameUpdated: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../stage4-auto-closure.service', () => ({
  applyStage4AutoClosureFromSignal: jest.fn().mockResolvedValue({ closed: false }),
}));
jest.mock('../stage4-walkthrough', () => ({ advanceWalkthrough: (...a: unknown[]) => advanceWalkthrough(...a) }));
jest.mock('../stage4-state', () => ({
  getStage4State: jest
    .fn()
    .mockResolvedValue({ walkthrough: { phase: 'MY_NEEDS', currentNeed: { id: 'n1', status: 'in_progress' } } }),
}));

import { persistTurnState } from '../stream-turn-actions';

const result = (over: Record<string, unknown>) => ({
  operations: [],
  confidence: 0.9,
  rationale: 'x',
  appliedOperationCount: 0,
  skippedOperationCount: 0,
  partnerVisibleChange: false,
  ...over,
});

const turn = (metadata: Record<string, unknown> = {}) =>
  persistTurnState({
    requestId: 'r',
    sessionId: 's1',
    userId: 'ada',
    currentStage: 4,
    effectiveStage: 4,
    isInvitationPhase: false,
    session: { topicFrame: null, topicFrameConfirmedAt: null },
    participant: { sessionId: 's1', userId: 'ada' } as never,
    userMessageId: 'm',
    userContent: 'I am willing on the Sunday one',
    aiMessageContent: 'Noted.',
    metadata: metadata as never,
  });

const strategiesEvents = () => publishSessionEvent.mock.calls.filter(c => c[1] === 'session.strategies_updated');

describe('Stage 4 turn events on the session channel (work-k5fk.39 F10)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('a captured private choice, or a private commitment, publishes nothing', async () => {
    captureStage4Turn.mockResolvedValueOnce(
      result({ selection: { userId: 'ada', decisions: [{ proposalId: 'p', decision: 'WILLING' }] } }),
    );
    await turn();
    captureStage4Turn.mockResolvedValueOnce(result({ appliedOperationCount: 1 }));
    await turn();
    expect(strategiesEvents()).toEqual([]);
  });

  it('a change the partner can see publishes, with no capture details', async () => {
    captureStage4Turn.mockResolvedValueOnce(
      result({ appliedOperationCount: 2, skippedOperationCount: 1, partnerVisibleChange: true }),
    );
    await turn();
    expect(strategiesEvents()).toEqual([['s1', 'session.strategies_updated', { stage: 4, updatedBy: 'ada' }]]);
  });

  it('a walkthrough step (private to its participant) publishes nothing', async () => {
    captureStage4Turn.mockResolvedValueOnce(result({}));
    advanceWalkthrough.mockResolvedValueOnce({ state: {}, phase: 'MY_NEEDS', currentNeedId: 'n2' });
    await turn({ stage4WalkthroughAction: { action: 'COVERED', needId: 'n1' } });
    expect(advanceWalkthrough).toHaveBeenCalled(); // not vacuous: the step was applied
    expect(strategiesEvents()).toEqual([]);
  });
});
