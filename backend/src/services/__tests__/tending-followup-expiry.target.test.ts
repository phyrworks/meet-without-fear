/**
 * work-k5fk.38 H8: a NEW_PROCESS follow-up whose invitation expires unanswered is closed by the job (ABANDONED, its
 * invitation EXPIRED), so the starter sees it ended and a new linked process can start (sql_session_one_live_follow_up).
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('an expired follow-up invitation closes its session and frees the slot (H8)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `k5fk38_expiry_${process.pid}`);
    ids = await adaAndBob(run);
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('closed by the job, shown ended to the starter, and a new process can start', async () => {
    const tending = await import('../tending.service');
    const start = async () => {
      await run.sql(
        `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
         VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')`,
        [ids.session, ids.adaUser],
      );
      return actingAs(ids.adaUser, () =>
        tending.submitTendingCheckin({
          sessionId: ids.session,
          userId: ids.adaUser,
          orientations: {
            whatWorked: { reflection: '' },
            whereMoreSupport: { reflection: '' },
            whatComesNext: { continueChoice: 'NEW_PROCESS' as never },
          },
        }),
      );
    };
    const first = (await start()).newSessionId!;
    expect(await tending.abandonExpiredFollowUps()).toEqual([]);

    await run.sql(`UPDATE invitation SET expires_at = now() - interval '1 minute' WHERE session_id = $1`, [first]);
    expect(await tending.abandonExpiredFollowUps()).toEqual([first]);
    expect(
      await run.sql(
        `SELECT s.status::text AS session, i.status::text AS invitation FROM session s JOIN invitation i ON i.session_id = s.id
         WHERE s.id = $1`,
        [first],
      ),
    ).toEqual([{ session: 'ABANDONED', invitation: 'EXPIRED' }]);
    expect(await tending.abandonExpiredFollowUps()).toEqual([]);

    const http = await httpAs();
    const list = await http({ id: ids.adaUser, email: 'ada@e2e.test' }, 'get', '/sessions');
    expect((list.body.data.items as Array<{ id: string; status: string }>).find(s => s.id === first)?.status).toBe(
      'ABANDONED',
    );

    const second = (await start()).newSessionId!;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
  });
});
