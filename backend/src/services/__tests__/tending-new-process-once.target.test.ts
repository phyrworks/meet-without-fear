/**
 * work-k5fk.38 G3: at most one linked session continues a session (sql_session_one_live_follow_up). Check-ins on a
 * shared follow-up are serialized, so of two concurrent last check-ins exactly one decides the cycle and starts the
 * process inside its transaction; two NEW_PROCESS starts on the same session (each partner on their own entries) make
 * one session — the second reuses it, as its addressee. The invitation is delivered once.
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

  it('each partner choosing a new process on their own reuses the one linked session', async () => {
    const [existing] = await run.sql<{ id: string }>(
      `SELECT id::text AS id FROM session WHERE previous_session_id = $1`,
      [ids.session],
    );
    for (const u of [ids.adaUser, ids.bobUser]) {
      await run.sql(
        `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
         VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')`,
        [ids.session, u],
      );
    }
    const ada = await checkIn(ids.adaUser);
    const bob = await checkIn(ids.bobUser);
    expect(
      await run.sql(`SELECT count(*)::int AS n FROM session WHERE previous_session_id = $1`, [ids.session]),
    ).toEqual([{ n: 1 }]);
    const [starter] = await run.sql<{ u: string }>(
      `SELECT user_id::text AS u FROM participant WHERE session_id = $1 AND added_by_user_id IS NULL`,
      [existing.id],
    );
    const [inv] = await run.sql<{ id: string }>(
      `SELECT id::text AS id FROM invitation WHERE session_id = $1 AND addressed`,
      [existing.id],
    );
    const [mine, theirs] = starter.u === ids.adaUser ? [ada, bob] : [bob, ada];
    // The starter is back in their own follow-up; the partner is pointed at the invitation waiting for them.
    expect(mine).toMatchObject({ newSessionId: existing.id, newSessionInvitationId: undefined });
    expect(theirs).toMatchObject({ newSessionId: existing.id, newSessionInvitationId: inv.id });
  });
});
