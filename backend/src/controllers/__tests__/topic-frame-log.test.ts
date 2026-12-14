/**
 * AR1-15 (review 2026-12-10): confirming a topic frame logged the topic text. CLAUDE.md: never log message content;
 * ids and lengths only.
 */

const TOPIC = 'Feeling unheard by Sam about weekend plans';
const mockSession = { id: 's1', topicFrame: TOPIC, topicFrameConfirmedAt: null as Date | null };
jest.mock('../../lib/prisma', () => ({
  prisma: {
    session: {
      findFirst: jest.fn(async () => mockSession),
      update: jest.fn(async () => ({ ...mockSession, topicFrameConfirmedAt: new Date() })),
    },
    invitation: { updateMany: jest.fn(async () => ({ count: 1 })) },
  },
}));
jest.mock('../../utils/session', () => ({ isSessionCreator: jest.fn(async () => true) }));
jest.mock('../../services/invitation-delivery', () => ({
  markSessionInvited: jest.fn(async () => false),
  deliverAddressedInvitation: jest.fn(async () => undefined),
}));
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../../lib/logger', () => ({ logger: mockLogger }));

import type { Request, Response } from 'express';
import { confirmTopicFrame } from '../topic-frame';

it('confirming the topic frame logs no topic text (AR1-15)', async () => {
  const json = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
  const req = { user: { id: 'ada' }, params: { id: 's1' } } as unknown as Request;
  await confirmTopicFrame(req, res);

  expect(res.status).not.toHaveBeenCalledWith(500);
  const logged = JSON.stringify(Object.values(mockLogger).flatMap(fn => fn.mock.calls));
  expect(logged).toContain('[confirmTopicFrame]');
  expect(logged).not.toContain('weekend');
});
