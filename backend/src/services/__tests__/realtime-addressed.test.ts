/**
 * M3 (review 2026-12-10, CLI-6 / API-4): an event addressed to one participant travels on that participant's own
 * user channel (`meetwithoutfear:user:{id}`, subscribe-only for its owner), never on the session channel both
 * partners' tokens may subscribe to. `forUserId` used to be a client-side filter only, so the partner's device
 * received every addressed event: the timing of each private AI turn, its failures, need captures, and so on.
 *
 * Ably and the worker client are mocked at the module boundary: this is about which channel each publish lands on.
 */

const mockWire: Array<{ channel: string; name: string; data: Record<string, unknown> }> = [];

jest.mock('ably', () => {
  const MockRest = jest.fn().mockImplementation(() => ({
    channels: {
      get: jest.fn((channel: string) => ({
        publish: jest.fn(async (name: string, data: Record<string, unknown>) => {
          mockWire.push({ channel, name, data });
        }),
        presence: { get: jest.fn(async () => ({ items: [] })) },
      })),
    },
  }));
  return { __esModule: true, default: { Rest: MockRest }, Rest: MockRest };
});

jest.mock('../push', () => ({ sendPushNotification: jest.fn().mockResolvedValue(true) }));

// notifySessionMembers reads the session's human members on the worker connection.
jest.mock('../../lib/prisma', () => {
  const tx = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([{ user_id: 'ada' }, { user_id: 'bob' }]),
  };
  const worker = { $transaction: jest.fn((fn: (t: typeof tx) => unknown) => fn(tx)) };
  return { prisma: {}, getWorkerPrisma: () => worker };
});

import {
  notifyPartner,
  publishContextUpdated,
  publishMessageAIResponse,
  publishMessageError,
  publishPendingAction,
  publishSessionEvent,
  publishTopicFrameUpdated,
  resetAblyClient,
} from '../realtime';

const SID = 'sess-1';
const SESSION = `meetwithoutfear:session:${SID}`;
const ADA = 'meetwithoutfear:user:ada';
const BOB = 'meetwithoutfear:user:bob';

/** Fire-and-forget member notification runs after the publish resolves. */
const settle = () => new Promise(r => setTimeout(r, 0));
const channelsOf = (name: string) => mockWire.filter(w => w.name === name).map(w => w.channel);
const updatedPings = () => mockWire.filter(w => w.name === 'session.updated').map(w => w.channel);

describe('addressed realtime events go to the addressee only (M3)', () => {
  beforeEach(() => {
    mockWire.length = 0;
    process.env.ABLY_API_KEY = 'test-app.key:secret';
    delete process.env.ENABLE_AUDIT_STREAM;
    resetAblyClient();
  });

  it('an event with forUserId is published on the addressee user channel, not the session channel', async () => {
    await publishSessionEvent(SID, 'need.captured', { forUserId: 'ada', userId: 'ada' });
    await settle();
    expect(channelsOf('need.captured')).toEqual([ADA]);
    // The member ping that refreshes session lists also reaches the addressee only.
    expect(updatedPings()).toEqual([ADA]);
    expect(mockWire.find(w => w.channel === SESSION)).toBeUndefined();
    expect(mockWire.find(w => w.channel === BOB)).toBeUndefined();
  });

  it('the envelope still names the session, so the addressee client can route it', async () => {
    await publishSessionEvent(SID, 'empathy.status_updated', { stage: 2, forUserId: 'bob' });
    const [w] = mockWire.filter(x => x.name === 'empathy.status_updated');
    expect(w).toMatchObject({ channel: BOB, data: { sessionId: SID, forUserId: 'bob', stage: 2 } });
  });

  it('an event without an addressee stays on the session channel and pings every member but the actor', async () => {
    await publishSessionEvent(SID, 'partner.needs_shared', { stage: 3, sharedBy: 'ada' }, 'ada');
    await settle();
    expect(channelsOf('partner.needs_shared')).toEqual([SESSION]);
    expect(updatedPings()).toEqual([BOB]);
  });

  it('notifyPartner with an addressed payload routes the same way', async () => {
    await notifyPartner(SID, 'bob', 'empathy.revealed', {
      direction: 'outgoing',
      guesserUserId: 'bob',
      forUserId: 'bob',
    });
    expect(channelsOf('empathy.revealed')).toEqual([BOB]);
  });

  it('message.ai_response and message.error go to the addressee user channel', async () => {
    await publishMessageAIResponse(SID, 'ada', {
      id: 'm1',
      sessionId: SID,
      senderId: null,
      role: 'AI',
      content: 'private',
      stage: 1,
      timestamp: new Date().toISOString(),
    } as never);
    await publishMessageError(SID, 'ada', 'u1', 'Sorry', true);
    await settle();
    expect(channelsOf('message.ai_response')).toEqual([ADA]);
    expect(channelsOf('message.error')).toEqual([ADA]);
    // Bob's device hears nothing of Ada's private turn: no event, no list ping.
    expect(mockWire.filter(w => w.channel === BOB || w.channel === SESSION)).toEqual([]);
  });

  it('a pending action goes to its addressee', async () => {
    await publishPendingAction(SID, 'bob', 'share_offer', 'offer-1');
    expect(channelsOf('notification.pending_action')).toEqual([BOB]);
  });

  it('context.updated never reaches a participant channel; it goes to the audit stream when that is on', async () => {
    await publishContextUpdated(SID, 'ada', new Date().toISOString());
    expect(mockWire).toEqual([]);

    process.env.ENABLE_AUDIT_STREAM = 'true';
    await publishContextUpdated(SID, 'ada', new Date().toISOString());
    expect(channelsOf('context.updated')).toEqual(['ai-audit-stream']);
  });
});

// AR1-15 (review 2026-12-10): an unconfirmed topic-frame draft is its author's private text. The event that says it
// changed carries no text (CLAUDE.md rule 7: the client refetches) and goes to the author alone.
describe('topic-frame draft event (AR1-15)', () => {
  beforeEach(() => {
    mockWire.length = 0;
    process.env.ABLY_API_KEY = 'test-app.key:secret';
    resetAblyClient();
  });

  it("carries no topic text and goes to the author's own channel only", async () => {
    await publishTopicFrameUpdated(SID, 'ada');
    const sent = mockWire.filter(w => w.name === 'session.topic_frame_updated');
    expect(sent.map(w => w.channel)).toEqual([ADA]);
    expect(Object.keys(sent[0].data).sort()).toEqual(['confirmed', 'forUserId', 'sessionId', 'timestamp']);
    expect(sent[0].data).toMatchObject({ sessionId: SID, forUserId: 'ada', confirmed: false });
  });
});
