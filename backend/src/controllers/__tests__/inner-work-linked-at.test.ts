/**
 * M32 (review 2026-12-10, PAR-1): the Inner Thoughts "Started a session with …" card is placed by the instant the
 * reflection was linked to the partner session. The target keeps no branching message (linkedAtMessageId is always
 * null), so the reflection DTO carries `linkedAt` — the caller's own reflection row, no new column.
 */

const mockReflection = {
  id: 'r1',
  userId: 'ada',
  title: 'Dishes',
  summary: null,
  theme: null,
  status: 'ACTIVE',
  createdAt: new Date('2026-12-01T10:00:00Z'),
  updatedAt: new Date('2026-12-01T10:20:00Z'),
  distilledAt: null,
  linkedSessionId: 'sess-1' as string | null,
  linkedAt: new Date('2026-12-01T10:15:00Z') as Date | null,
  contextSnapshot: null,
  messages: [],
  _count: { messages: 0 },
};
jest.mock('../../lib/prisma', () => ({
  prisma: { reflection: { findFirst: jest.fn(async () => mockReflection) } },
  getAiPrisma: () => ({}),
  getWorkerPrisma: () => ({}),
}));

import type { Request, Response } from 'express';
import { getInnerWorkSession } from '../inner-work';

async function get() {
  const json = jest.fn();
  const res = { status: jest.fn().mockReturnThis(), json } as unknown as Response;
  const req = { user: { id: 'ada' }, params: { id: 'r1' } } as unknown as Request;
  const next = jest.fn();
  getInnerWorkSession(req, res, next);
  await new Promise(r => setTimeout(r, 0));
  expect(next).not.toHaveBeenCalled();
  return json.mock.calls[0][0].data.session;
}

describe('the reflection DTO carries linkedAt (M32)', () => {
  it('a linked reflection: the link instant', async () => {
    const session = await get();
    expect(session).toMatchObject({ linkedPartnerSessionId: 'sess-1', linkedAt: '2026-12-01T10:15:00.000Z' });
  });

  it('an unlinked reflection: null', async () => {
    mockReflection.linkedSessionId = null;
    mockReflection.linkedAt = null;
    const session = await get();
    expect(session).toMatchObject({ linkedPartnerSessionId: null, linkedAt: null });
  });
});
