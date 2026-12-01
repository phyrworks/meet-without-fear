/**
 * work-k5fk.38 H8 / J1 / J2: a NEW_PROCESS follow-up whose invitation is dead — expired unanswered, or marked EXPIRED
 * by an accept that came too late — is closed (ABANDONED, its invitation EXPIRED), so the starter sees it ended and a
 * new linked process can start (sql_session_one_live_follow_up). The decision and the move happen together under the
 * invitation's and the session's locks (app.follow_up_abandon_if_dead), by the database's clock: an accept committed in
 * between wins. A NEW_PROCESS that finds a dead follow-up closes it and starts a fresh one, never handing out its dead
 * invitation.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('dead follow-up invitations close their session and free the slot (H8, J1, J2)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let tending: typeof import('../tending.service');
  let http: Awaited<ReturnType<typeof httpAs>>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `k5fk38_expiry_${process.pid}`);
    ids = await adaAndBob(run);
    tending = await import('../tending.service');
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  /** A NEW_PROCESS by `userId` on an individual entry of theirs: the linked process it starts (or reuses). */
  const start = async (userId: string) => {
    await run.sql(
      `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
       VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')`,
      [ids.session, userId],
    );
    return actingAs(userId, () =>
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
  };
  const expireInvitation = (sessionId: string) =>
    run.sql(`UPDATE invitation SET expires_at = now() - interval '1 minute' WHERE session_id = $1`, [sessionId]);
  const state = (sessionId: string) =>
    run.sql<{ session: string; invitation: string }>(
      `SELECT s.status::text AS session, i.status::text AS invitation FROM session s JOIN invitation i ON i.session_id = s.id
       WHERE s.id = $1`,
      [sessionId],
    );
  const waitForWaiters = async (n: number) => {
    for (let i = 0; i < 400; i++) {
      const [w] = await run.sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE NOT l.granted AND a.datname = current_database()`,
      );
      if (w.n >= n) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`no ${n} waiting lock request(s)`);
  };

  it('expired unanswered: closed by the job, shown ended to the starter, and a new process can start', async () => {
    const first = (await start(ids.adaUser)).newSessionId!;
    expect(await tending.abandonExpiredFollowUps()).toEqual([]);

    await expireInvitation(first);
    expect(await tending.abandonExpiredFollowUps()).toEqual([first]);
    expect(await state(first)).toEqual([{ session: 'ABANDONED', invitation: 'EXPIRED' }]);
    expect(await tending.abandonExpiredFollowUps()).toEqual([]);

    const list = await http({ id: ids.adaUser, email: 'ada@e2e.test' }, 'get', '/sessions');
    expect((list.body.data.items as Array<{ id: string; status: string }>).find(s => s.id === first)?.status).toBe(
      'ABANDONED',
    );

    const second = (await start(ids.adaUser)).newSessionId!;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    await expireInvitation(second);
    expect(await tending.abandonExpiredFollowUps()).toEqual([second]);
  });

  it('an accept after expiry (410, the invitation EXPIRED, no PENDING left) still lets the job close it (J2)', async () => {
    const linked = (await start(ids.adaUser)).newSessionId!;
    const [inv] = await run.sql<{ id: string }>(`SELECT id::text AS id FROM invitation WHERE session_id = $1`, [
      linked,
    ]);
    await expireInvitation(linked);
    const accepted = await http({ id: ids.bobUser, email: 'bob@e2e.test' }, 'post', `/invitations/${inv.id}/accept`);
    expect(accepted.status).toBe(410);
    expect(await state(linked)).toEqual([{ session: 'CREATED', invitation: 'EXPIRED' }]);
    expect(await tending.abandonExpiredFollowUps()).toEqual([linked]);
    expect(await state(linked)).toEqual([{ session: 'ABANDONED', invitation: 'EXPIRED' }]);
  });

  it('a NEW_PROCESS that finds a dead follow-up closes it and starts a fresh one — the addressee too (J2)', async () => {
    const dead = (await start(ids.adaUser)).newSessionId!;
    await expireInvitation(dead);
    // Before the job runs: Bob (the dead one's addressee, no participant of it) chooses a new process.
    const bob = await start(ids.bobUser);
    expect(bob.newSessionId).toBeTruthy();
    expect(bob.newSessionId).not.toBe(dead);
    expect(bob.newSessionInvitationId).toBeUndefined();
    expect(await state(dead)).toEqual([{ session: 'ABANDONED', invitation: 'EXPIRED' }]);
    const [starter] = await run.sql<{ u: string }>(
      `SELECT user_id::text AS u FROM participant WHERE session_id = $1 AND added_by_user_id IS NULL`,
      [bob.newSessionId],
    );
    expect(starter.u).toBe(ids.bobUser);
    await expireInvitation(bob.newSessionId!);
    expect(await tending.abandonExpiredFollowUps()).toEqual([bob.newSessionId]);
  });

  it('a NEW_PROCESS blocked on a dead follow-up the worker is closing starts a fresh one, not the closed one (K1)', async () => {
    const dead = (await start(ids.adaUser)).newSessionId!;
    await expireInvitation(dead);
    const { Client } = await import('pg');
    const worker = new Client({ connectionString: run.fx.url });
    await worker.connect();
    try {
      // The worker's close, in flight: it holds the invitation's and the session's locks and has moved them (as
      // app.follow_up_abandon_if_dead does), not yet committed.
      await worker.query('BEGIN');
      await worker.query(`SELECT id FROM invitation WHERE session_id = $1 ORDER BY id FOR UPDATE`, [dead]);
      await worker.query(`SELECT id FROM session WHERE id = $1 FOR NO KEY UPDATE`, [dead]);
      await worker.query(`UPDATE session SET status = 'ABANDONED' WHERE id = $1`, [dead]);
      await worker.query(`UPDATE invitation SET status = 'EXPIRED' WHERE session_id = $1 AND status = 'PENDING'`, [
        dead,
      ]);
      const request = start(ids.adaUser); // finds it dead, and blocks closing it
      await waitForWaiters(1);
      await worker.query('COMMIT');
      const result = await request;
      expect(result.newSessionId).toBeTruthy();
      expect(result.newSessionId).not.toBe(dead);
      expect(result.newProcess).toBe('started');
      expect(await run.sql(`SELECT status::text AS status FROM session WHERE id = $1`, [result.newSessionId])).toEqual([
        { status: 'CREATED' },
      ]);
      await expireInvitation(result.newSessionId!);
      expect(await tending.abandonExpiredFollowUps()).toEqual([result.newSessionId]);
    } finally {
      await worker.end();
    }
  });

  it('an accept committed while the job waits on the invitation leaves the session ACTIVE (J1; last: it stays live)', async () => {
    const linked = (await start(ids.adaUser)).newSessionId!;
    const [inv] = await run.sql<{ id: string }>(`SELECT id::text AS id FROM invitation WHERE session_id = $1`, [
      linked,
    ]);
    await expireInvitation(linked); // the job's scan sees it dead…
    const { Client } = await import('pg');
    const accept = new Client({ connectionString: run.fx.url });
    await accept.connect();
    try {
      // …while an accept that checked it in time is in flight: it holds the invitation's row lock (as
      // app.invitation_answer does) and seats Bob.
      await accept.query('BEGIN');
      await accept.query(`SELECT id FROM invitation WHERE id = $1 FOR UPDATE`, [inv.id]);
      const job = tending.abandonExpiredFollowUps();
      await waitForWaiters(1);
      await accept.query(
        `UPDATE invitation SET status = 'ACCEPTED', accepted_by_user_id = $2, accepted_at = now(),
                claimed_by_user_id = $2, claimed_at = coalesce(claimed_at, now()), opened_at = coalesce(opened_at, now())
         WHERE id = $1`,
        [inv.id, ids.bobUser],
      );
      await accept.query(
        `INSERT INTO participant (session_id, user_id, kind, added_by_user_id) VALUES ($1, $2, 'human', $3)`,
        [linked, ids.bobUser, ids.adaUser],
      );
      await accept.query(`UPDATE session SET status = 'ACTIVE' WHERE id = $1`, [linked]);
      await accept.query('COMMIT');
      expect(await job).toEqual([]);
    } finally {
      await accept.end();
    }
    expect(await state(linked)).toEqual([{ session: 'ACTIVE', invitation: 'ACCEPTED' }]);
  });
});
