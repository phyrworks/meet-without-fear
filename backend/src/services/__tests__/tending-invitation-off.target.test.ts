/**
 * work-k5fk.38 G10: a Tending NEW_PROCESS invitation addressed to a partner who turned session invitations off
 * (privacy.allowSessionInvites) is delivered nowhere: no push, no user-channel event, nothing in their list. The
 * accept still refuses it (invitations.ts), as before.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('an addressed invitation to a partner with invitations off is not delivered (work-k5fk.38 G10)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let http: Awaited<ReturnType<typeof httpAs>>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `b6_inv_off_${process.pid}`);
    ids = await adaAndBob(run);
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('no push, no event, no list entry; the accept is refused', async () => {
    const bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    expect((await http(bob, 'patch', '/auth/me/privacy-preferences', { allowSessionInvites: false })).status).toBe(200);
    await run.sql(
      `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
       VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')`,
      [ids.session, ids.adaUser],
    );
    const tending = await import('../tending.service');
    const result = await actingAs(ids.adaUser, () =>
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
    const realtime = await import('../realtime');
    const push = await import('../push');
    const userEvents = jest.spyOn(realtime, 'publishUserEvent');
    const pushes = jest.spyOn(push, 'sendPushNotification').mockResolvedValue(true);
    const ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    expect((await http(ada, 'post', `/sessions/${result.newSessionId}/topic-frame/confirm`)).status).toBe(200);
    const delivered = [...userEvents.mock.calls, ...pushes.mock.calls].filter(
      c => (c[2] as { kind?: string }).kind === 'invitation_received',
    );
    expect(delivered).toEqual([]);
    userEvents.mockRestore();
    pushes.mockRestore();
    expect((await http(bob, 'get', '/sessions')).body.data.pendingInvitations).toEqual([]);
    const [inv] = await run.sql<{ id: string }>(`SELECT id::text AS id FROM invitation WHERE session_id = $1`, [
      result.newSessionId,
    ]);
    const accept = await http(bob, 'post', `/invitations/${inv.id}/accept`);
    expect(accept.status).toBe(403);
  });
});
