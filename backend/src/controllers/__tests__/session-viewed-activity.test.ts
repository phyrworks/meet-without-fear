/**
 * M3 (review 2026-12-10, API-4): "Show activity status: off" holds for viewing a session.
 *
 * POST /sessions/:id/viewed used to publish partner.session_viewed with nulled times when the preference was off:
 * the event's arrival was itself the timestamp. And the content-free status ping to the partner went out on every
 * view. With the preference off, neither goes out; the partner's "Seen" line catches up on their next status read.
 * A shared-context view that moved the read instant is a read receipt, not presence: its status ping still goes,
 * the presence event does not.
 */

const prefs = { doc: null as unknown };
const mockPrisma = {
  userPreferences: { findUnique: jest.fn(async () => prefs) },
  message: { findUnique: jest.fn(async () => null) },
  conversationReadState: {
    upsert: jest.fn(async () => ({ lastViewedAt: new Date(), lastSeenConversationId: null, lastSeenSeq: null })),
  },
};
jest.mock('../../lib/prisma', () => ({ prisma: mockPrisma, getAiPrisma: () => ({}), getWorkerPrisma: () => ({}) }));

const mockPublishSessionEvent = jest.fn(async () => undefined);
jest.mock('../../services/realtime', () => ({
  notifyPartner: jest.fn(),
  publishSessionEvent: (...a: unknown[]) => mockPublishSessionEvent(...(a as [])),
  publishMessageAIResponse: jest.fn(),
  publishMessageError: jest.fn(),
}));
const mockPing = jest.fn(async () => undefined);
jest.mock('../../services/empathy-realtime', () => ({
  pingStage2Refresh: (...a: unknown[]) => mockPing(...(a as [])),
}));
jest.mock('../../services/participant-resolver', () => ({
  ...jest.requireActual('../../services/participant-resolver'),
  getCoParticipants: jest.fn(async () => [{ kind: 'human', userId: 'bob', leftAt: null }]),
}));
const mockMarkShared = jest.fn();
jest.mock('../../services/shared-context-view', () => ({
  markSharedContextViewed: (...a: unknown[]) => mockMarkShared(...a),
}));

import type { Request, Response } from 'express';
import { markSessionViewed, markSharedContextViewedHandler } from '../sessions';

const SID = '00000000-0000-7e00-8000-000000000001';
const participant = { sessionId: SID, userId: 'ada', mainConversationId: null };

function req(body: unknown = {}) {
  return { user: { id: 'ada' }, params: { id: SID }, participant, body } as unknown as Request;
}
function res() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response;
}
/** The handlers publish fire-and-forget after responding. */
const settle = () => new Promise(r => setTimeout(r, 10));
const published = () => mockPublishSessionEvent.mock.calls.map(c => (c as unknown[])[1]);

describe('viewing a session honors "Show activity status" (M3)', () => {
  beforeEach(() => {
    mockPublishSessionEvent.mockClear();
    mockPing.mockClear();
  });

  it('activity on: the partner hears of the view and gets the status ping', async () => {
    prefs.doc = { privacy: { showActivityStatus: true } };
    await markSessionViewed(req(), res());
    await settle();
    expect(published()).toEqual(['partner.session_viewed']);
    expect(mockPing).toHaveBeenCalledWith(SID, 'bob');
  });

  it('activity off: nothing goes out, neither the presence event nor the per-view ping', async () => {
    prefs.doc = { privacy: { showActivityStatus: false } };
    const r = res();
    await markSessionViewed(req(), r);
    await settle();
    expect(published()).toEqual([]);
    expect(mockPing).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(200);
  });

  it('activity off, shared context viewed: the read receipt ping goes, the presence event does not', async () => {
    prefs.doc = { privacy: { showActivityStatus: false } };
    mockMarkShared.mockResolvedValueOnce({ status: 'ok', advanced: true, lastViewedShareTabAt: new Date() });
    await markSharedContextViewedHandler(req({ messageId: '00000000-0000-7e00-8000-000000000002:3' }), res());
    await settle();
    expect(published()).toEqual([]);
    expect(mockPing).toHaveBeenCalledWith(SID, 'bob');
  });
});
