/**
 * AR1-15 (review 2026-12-10): a Stage 0 topic-frame draft is its author's private text until they confirm it. The
 * turn that saves it announces the change with no text (the author's client refetches) and logs no text.
 */

const mockSessionUpdate = jest.fn().mockResolvedValue({});
jest.mock('../../lib/prisma', () => ({
  prisma: {
    session: { update: (...a: unknown[]) => mockSessionUpdate(...a) },
    conversationReadState: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
  },
}));
const mockPublishTopicFrameUpdated = jest.fn().mockResolvedValue(undefined);
jest.mock('../realtime', () => ({
  publishSessionEvent: jest.fn().mockResolvedValue(undefined),
  publishTopicFrameUpdated: (...a: unknown[]) => mockPublishTopicFrameUpdated(...a),
  notifyPartner: jest.fn().mockResolvedValue(undefined),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import { persistTurnState } from '../stream-turn-actions';

const DRAFT = 'Feeling unheard by Sam about weekend plans';

it('saving a topic-frame draft publishes no text and logs no text (AR1-15)', async () => {
  await persistTurnState({
    requestId: 'r',
    sessionId: 's1',
    userId: 'ada',
    currentStage: 0,
    effectiveStage: 0,
    isInvitationPhase: true,
    session: { topicFrame: null, topicFrameConfirmedAt: null },
    participant: { sessionId: 's1', userId: 'ada' } as never,
    userMessageId: 'm',
    userContent: 'Sam never listens about weekends.',
    aiMessageContent: 'Here is a draft.',
    metadata: { topicFrame: DRAFT } as never,
  });

  expect(mockSessionUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { topicFrame: DRAFT } }));
  expect(mockPublishTopicFrameUpdated).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(mockPublishTopicFrameUpdated.mock.calls)).not.toContain('weekend');
  expect(mockPublishTopicFrameUpdated).toHaveBeenCalledWith('s1', 'ada');

  const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
  expect(logged).toContain('topic frame');
  expect(logged).not.toContain('weekend');
});
