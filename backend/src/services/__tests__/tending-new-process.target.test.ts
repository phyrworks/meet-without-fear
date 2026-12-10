/**
 * Review services F5 (work-k5fk.34): a Tending "New process" check-in resolves the session and starts a follow-up
 * session linked to it. The partner joins it the one way a human is seated on the target — by accepting an
 * invitation — so the new session is created as createSession creates one: the caller's seat, conversation and read
 * state, and a PENDING invitation named for the partner. Before, it had no invitation, so the partner could never
 * join it and never saw it. work-k5fk.38: the invitation is addressed to the partner (claimed for them at creation)
 * and delivered to them — a user-channel event and a push — when it becomes acceptable; nobody else can take it.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, randomUuidV7, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Tending NEW_PROCESS: the follow-up session can seat the partner (review services F5)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `b3_newproc_${process.pid}`);
    ids = await adaAndBob(run);
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('the new session has the caller’s invitation for the partner, and the partner joins it by accepting', async () => {
    // Ada's own (INDIVIDUAL) follow-up: a shared one is held for coordination until both check in.
    await run.sql(
      `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
       VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Check in')`,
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
    const linked = result.newSessionId!;
    expect(linked).toBeTruthy();
    expect(
      await run.sql(`SELECT status::text AS status, previous_session_id::text AS prev FROM session WHERE id = $1`, [
        linked,
      ]),
    ).toEqual([{ status: 'CREATED', prev: ids.session }]);
    const [invitation] = await run.sql<{ id: string; by: string; status: string; name: string | null }>(
      `SELECT id::text, invited_by_user_id::text AS by, status::text AS status, invitee_name AS name
       FROM invitation WHERE session_id = $1`,
      [linked],
    );
    expect(invitation).toMatchObject({ by: ids.adaUser, status: 'PENDING' });
    expect(invitation.name).toMatch(/Bob/);
    expect(
      await run.sql(`SELECT count(*)::int AS n FROM conversation_read_state WHERE session_id = $1 AND user_id = $2`, [
        linked,
        ids.adaUser,
      ]),
    ).toEqual([{ n: 1 }]);

    // work-k5fk.38: the invitation is addressed to the partner from the start (claimed for Bob): nobody else can
    // take it, and nothing is delivered yet — it cannot be accepted before Ada confirms the topic.
    expect(
      await run.sql(`SELECT claimed_by_user_id::text AS claimer, addressed, opened_at FROM invitation WHERE id = $1`, [
        invitation.id,
      ]),
    ).toEqual([{ claimer: ids.bobUser, addressed: true, opened_at: null }]);
    const realtime = await import('../realtime');
    const push = await import('../push');
    const userEvents = jest.spyOn(realtime, 'publishUserEvent');
    const pushes = jest.spyOn(push, 'sendPushNotification').mockResolvedValue(true);
    const deliveries = () => [
      ...userEvents.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'invitation_received'),
      ...pushes.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'invitation_received'),
    ];
    expect(deliveries()).toEqual([]);

    // Ada's Stage 0 there, as for any new session: she confirms the topic (the invitation is then acceptable and
    // is delivered to Bob — once, content-free) and the invitation message.
    const ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    expect((await http(ada, 'post', `/sessions/${linked}/topic-frame/confirm`)).status).toBe(200);
    expect(
      (await http(ada, 'post', `/sessions/${linked}/invitation/confirm`, { message: 'Shall we start again?' })).status,
    ).toBe(200);
    expect(userEvents.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'invitation_received')).toEqual([
      [ids.bobUser, 'session.updated', { sessionId: linked, kind: 'invitation_received', invitationId: invitation.id }],
    ]);
    expect(pushes.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'invitation_received')).toEqual([
      [
        ids.bobUser,
        'notification.pending_action',
        { kind: 'invitation_received', invitationId: invitation.id, screen: 'invitation' },
        linked,
      ],
    ]);
    userEvents.mockRestore();
    pushes.mockRestore();

    // G7: Ada is told it was sent to Bob — not that he opened it — until he does.
    const adaView = async () =>
      (await http(ada, 'get', `/sessions/${linked}/invitation`)).body.data.invitation as {
        name: string | null;
        claimedBy?: { id: string; openedAt: string | null };
      };
    expect((await adaView()).claimedBy).toMatchObject({ id: ids.bobUser, openedAt: null });
    // G11: Ada's own name for Bob stays hers.
    expect((await adaView()).name).toMatch(/Bob/);

    // G8: the invitation waits in Bob's session list.
    const bobUser = { id: ids.bobUser, email: 'bob@e2e.test' };
    const bobList = await http(bobUser, 'get', '/sessions');
    expect(bobList.body.data.pendingInvitations).toEqual([
      expect.objectContaining({ id: invitation.id, sessionId: linked, inviterName: expect.any(String) }),
    ]);

    // A non-partner with the link cannot see past the claim notice, take it, accept or decline it.
    const carolId = randomUuidV7();
    await run.sql(`INSERT INTO "user" (id, email, first_name) VALUES ($1, 'carol@e2e.test', 'Carol')`, [carolId]);
    const carol = { id: carolId, email: 'carol@e2e.test' };
    expect((await http(carol, 'get', `/invitations/${invitation.id}`)).status).toBe(403);
    expect((await http(carol, 'post', `/invitations/${invitation.id}/acknowledge`)).status).toBe(403);
    expect((await http(carol, 'post', `/invitations/${invitation.id}/accept`)).status).toBe(403);
    expect((await http(carol, 'post', `/invitations/${invitation.id}/decline`, {})).status).toBe(403);
    expect(
      await run.sql(
        `SELECT status::text AS status, claimed_by_user_id::text AS claimer FROM invitation WHERE id = $1`,
        [invitation.id],
      ),
    ).toEqual([{ status: 'PENDING', claimer: ids.bobUser }]);

    // The partner sees it and accepts it, and is seated — the follow-up is then in his session list.
    const bob = bobUser;
    const seen = await http(bob, 'get', `/invitations/${invitation.id}`);
    expect(seen.status).toBe(200);
    // G2 / G11: Bob learns it is addressed to him (no auto-accept), and never Ada's private name for him.
    expect(seen.body.data.invitation).toMatchObject({
      id: invitation.id,
      status: 'PENDING',
      addressed: true,
      name: null,
    });
    expect((await adaView()).claimedBy).toMatchObject({ openedAt: null });
    expect((await http(bob, 'post', `/invitations/${invitation.id}/acknowledge`)).status).toBe(200);
    expect((await adaView()).claimedBy?.openedAt).toEqual(expect.any(String));
    const accepted = await http(bob, 'post', `/invitations/${invitation.id}/accept`);
    expect(accepted.status).toBe(200);

    // H1: once accepted, Bob reads the invitation as a participant — and still never Ada's own name for him: not through
    // the API, and not through a raw read as the app role (no SELECT on the column).
    const bobView = await http(bob, 'get', `/sessions/${linked}/invitation`);
    expect(bobView.status).toBe(200);
    expect(bobView.body.data.invitation.name).toBeNull();
    await expect(
      run.as('mwf_app', ids.bobUser, `SELECT invitee_name FROM invitation WHERE id = $1`, [invitation.id]),
    ).rejects.toThrow(/permission denied/);
    expect(
      await run.as('mwf_app', ids.bobUser, `SELECT id::text AS id FROM invitation WHERE id = $1`, [invitation.id]),
    ).toEqual([{ id: invitation.id }]);
    expect((await adaView()).name).toMatch(/Bob/);
    const list = await http(bob, 'get', '/sessions');
    expect((list.body.data.items as Array<{ id: string }>).map(s => s.id)).toContain(linked);
  });
});
