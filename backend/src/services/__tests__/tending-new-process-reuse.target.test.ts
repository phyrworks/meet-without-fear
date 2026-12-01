/**
 * work-k5fk.38 G3 / H10: on the individual path, the first partner's NEW_PROCESS creates the linked session and the
 * second partner's reuses it — as its addressee, pointed at the invitation waiting for them — so one live follow-up
 * continues the session (sql_session_one_live_follow_up). A fresh clone: nothing linked exists before the first start.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Tending NEW_PROCESS on individual entries: the first creates, the second reuses (H10)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `k5fk38_reuse_${process.pid}`);
    ids = await adaAndBob(run);
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('Ada starts it; Bob, choosing a new process on his own, reuses it and is pointed at his invitation', async () => {
    const tending = await import('../tending.service');
    const linkedCount = async () =>
      (
        await run.sql<{ n: number }>(`SELECT count(*)::int AS n FROM session WHERE previous_session_id = $1`, [
          ids.session,
        ])
      )[0].n;
    expect(await linkedCount()).toBe(0);
    for (const u of [ids.adaUser, ids.bobUser]) {
      await run.sql(
        `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
         VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')`,
        [ids.session, u],
      );
    }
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

    const ada = await checkIn(ids.adaUser);
    expect(await linkedCount()).toBe(1);
    expect(ada).toMatchObject({ newProcess: 'started', newSessionInvitationId: undefined });
    const [linked] = await run.sql<{ id: string }>(
      `SELECT id::text AS id FROM session WHERE previous_session_id = $1`,
      [ids.session],
    );
    expect(ada.newSessionId).toBe(linked.id);

    const bob = await checkIn(ids.bobUser);
    expect(await linkedCount()).toBe(1);
    const [inv] = await run.sql<{ id: string }>(
      `SELECT id::text AS id FROM invitation WHERE session_id = $1 AND addressed AND claimed_by_user_id = $2`,
      [linked.id, ids.bobUser],
    );
    expect(bob).toMatchObject({ newProcess: 'started', newSessionId: linked.id, newSessionInvitationId: inv.id });
  });
});
