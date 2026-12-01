/**
 * work-k5fk.38 G3: at most one linked session continues a session (sql_session_one_live_follow_up). Check-ins on a
 * shared follow-up are serialized, so of two concurrent last check-ins exactly one decides the cycle and starts the
 * process inside its transaction. The invitation is delivered once. (The individual path's reuse:
 * tending-new-process-reuse.target.test.ts.)
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Tending NEW_PROCESS starts at most one linked session (work-k5fk.38 G3)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let tending: typeof import('../tending.service');

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `k5fk38_np_${process.pid}`);
    ids = await adaAndBob(run);
    tending = await import('../tending.service');
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const checkIn = (userId: string) =>
    actingAs(userId, () =>
      tending.submitTendingCheckin({
        sessionId: ids.session,
        userId,
        orientations: {
          whatWorked: { reflection: '' },
          whereMoreSupport: { reflection: '' },
          whatComesNext: { continueChoice: 'NEW_PROCESS' as never },
        },
      }),
    );

  it('two shared cycles, both partners NEW_PROCESS at once: one linked session, delivered once', async () => {
    await run.sql(`UPDATE follow_up SET status = 'CANCELLED' WHERE session_id = $1 AND status IN ('OPEN', 'PARTIAL')`, [
      ids.session,
    ]);
    for (let i = 0; i < 2; i++) {
      await run.sql(
        `INSERT INTO follow_up (session_id, type, scope, status, scheduled_for, opened_at, response_deadline_at, summary)
         VALUES ($1, 'SCHEDULED_SHARED_AGREEMENT', 'SHARED', 'OPEN', now() - interval '1 day', now(),
                 now() + interval '14 days', 'Check in') RETURNING id`,
        [ids.session],
      );
    }
    const results = await Promise.all([checkIn(ids.adaUser), checkIn(ids.bobUser)]);
    const linked = await run.sql<{ id: string; starter: string }>(
      `SELECT s.id::text AS id, p.user_id::text AS starter FROM session s
       JOIN participant p ON p.session_id = s.id AND p.added_by_user_id IS NULL
       WHERE s.previous_session_id = $1`,
      [ids.session],
    );
    expect(linked).toHaveLength(1);
    expect(results.map(r => r.newSessionId).filter(Boolean)).toEqual([linked[0].id]);

    const push = await import('../push');
    const pushes = jest.spyOn(push, 'sendPushNotification').mockResolvedValue(true);
    const http = await httpAs();
    const starter = {
      id: linked[0].starter,
      email: linked[0].starter === ids.adaUser ? 'ada@e2e.test' : 'bob@e2e.test',
    };
    expect((await http(starter, 'post', `/sessions/${linked[0].id}/topic-frame/confirm`)).status).toBe(200);
    expect((await http(starter, 'post', `/sessions/${linked[0].id}/topic-frame/confirm`)).status).toBe(200);
    expect(
      (await http(starter, 'post', `/sessions/${linked[0].id}/invitation/confirm`, { message: 'Again?' })).status,
    ).toBe(200);
    expect(pushes.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'invitation_received')).toHaveLength(1);
    pushes.mockRestore();
  });
});
