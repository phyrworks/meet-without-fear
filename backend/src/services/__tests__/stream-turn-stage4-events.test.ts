/**
 * H3 (work-3q76; was work-k5fk.39 F10): the session channel reaches both participants, and a Stage 4 chat turn writes
 * only the speaker's own private drafts, so the turn publishes nothing on it — whatever the capture applied. The
 * speaker's own client refreshes from the stream's metadata (stage4Capture). A closure signal is only a suggestion
 * on that metadata (AI-12, owner decision Q4): the turn never closes the session.
 */

const captureStage4Turn = jest.fn();
const publishSessionEvent = jest.fn().mockResolvedValue(undefined);
const advanceWalkthrough = jest.fn();
const closeStage4WithoutAgreement = jest.fn();

jest.mock('../stage4-capture.service', () => ({ captureStage4Turn: (...a: unknown[]) => captureStage4Turn(...a) }));
jest.mock('../realtime', () => ({
  publishSessionEvent: (...a: unknown[]) => publishSessionEvent(...a),
  publishTopicFrameUpdated: jest.fn().mockResolvedValue(undefined),
  notifyPartner: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../stage4-closure', () => ({
  closeStage4WithoutAgreement: (...a: unknown[]) => closeStage4WithoutAgreement(...a),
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
    userContent: 'I think we should stop here, no shared agreement.',
    aiMessageContent: 'Noted.',
    metadata: metadata as never,
  });

const sessionEvents = () => publishSessionEvent.mock.calls.filter(c => c[0] === 's1');

describe('Stage 4 chat turn: no session-channel event, no closure (H3, AI-12)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('an applied capture publishes nothing (R1: drafts are private)', async () => {
    captureStage4Turn.mockResolvedValueOnce(result({ appliedOperationCount: 2, skippedOperationCount: 1 }));
    const metadata: Record<string, unknown> = {};
    await turn(metadata);
    expect(sessionEvents()).toEqual([]);
    expect(metadata.stage4Capture).toEqual({
      appliedOperationCount: 2,
      skippedOperationCount: 1,
      confidence: 0.9,
      closureSuggested: false,
    });
  });

  it('a closure signal is a suggestion on the stream metadata; the session is not closed (R10)', async () => {
    captureStage4Turn.mockResolvedValueOnce(result({ closureSignal: { readyToClose: true } }));
    const metadata: Record<string, unknown> = {};
    await turn(metadata);
    expect(closeStage4WithoutAgreement).not.toHaveBeenCalled();
    expect(sessionEvents()).toEqual([]);
    expect(metadata.stage4Capture).toMatchObject({ closureSuggested: true });
    expect(JSON.stringify(metadata)).not.toContain('stop here');
  });

  it('a walkthrough step (private to its participant) publishes nothing', async () => {
    captureStage4Turn.mockResolvedValueOnce(result({}));
    advanceWalkthrough.mockResolvedValueOnce({ state: {}, phase: 'MY_NEEDS', currentNeedId: 'n2' });
    await turn({ stage4WalkthroughAction: { action: 'COVERED', needId: 'n1' } });
    expect(advanceWalkthrough).toHaveBeenCalled(); // not vacuous: the step was applied
    expect(sessionEvents()).toEqual([]);
  });
});
