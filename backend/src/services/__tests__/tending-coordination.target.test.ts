/**
 * work-k5fk.38: a shared Tending follow-up (a coordination cycle) resolves exactly once.
 *
 *   - While someone present has not checked in it is held PARTIAL; the check-in that completes the set resolves it
 *     in that same request: the choices together decide (coordinateSharedCheckins), and the outcome is applied once —
 *     concurrent last check-ins schedule one next round, not two.
 *   - A cycle whose response window passes is closed by the worker's job (EXPIRED, v_follow_up_cycle TIMED_OUT),
 *     once, with a content-free event. The one check-in that was made stays hidden: the absent partner can no longer
 *     check in (service and RLS), so can never read it.
 *
 * Real roles on a clone of STAGE4_REDESIGN_INVENTORY (Ada and Bob seated): mwf_app with identity binding on,
 * mwf_worker for the job. Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Tending shared check-ins: each coordination cycle resolves once (work-k5fk.38)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let tending: typeof import('../tending.service');

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `k5fk38_cycle_${process.pid}`);
    ids = await adaAndBob(run);
    tending = await import('../tending.service');
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  /** A fresh OPEN shared follow-up (no other open one in the session), its window closing at `deadline`. */
  const openSharedFollowUp = async (deadline = "now() + interval '14 days'"): Promise<string> => {
    await run.sql(`UPDATE follow_up SET status = 'CANCELLED' WHERE session_id = $1 AND status IN ('OPEN', 'PARTIAL')`, [
      ids.session,
    ]);
    const [row] = await run.sql<{ id: string }>(
      `INSERT INTO follow_up (session_id, type, scope, status, scheduled_for, opened_at, response_deadline_at, summary)
       VALUES ($1, 'SCHEDULED_SHARED_AGREEMENT', 'SHARED', 'OPEN', now() - interval '1 day', now(), ${deadline},
               'Check in on the walks') RETURNING id`,
      [ids.session],
    );
    return row.id;
  };
  const checkIn = (userId: string, continueChoice: string) =>
    actingAs(userId, () =>
      tending.submitTendingCheckin({
        sessionId: ids.session,
        userId,
        orientations: {
          whatWorked: { reflection: `K5FK38 ${userId} worked` },
          whereMoreSupport: { reflection: '' },
          whatComesNext: { continueChoice: continueChoice as never },
        },
      }),
    );
  const statusOf = async (id: string) =>
    (await run.sql<{ status: string }>(`SELECT status::text AS status FROM follow_up WHERE id = $1`, [id]))[0].status;
  const nextRounds = () =>
    run.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM follow_up WHERE session_id = $1 AND scope = 'SHARED' AND status = 'SCHEDULED'`,
      [ids.session],
    );

  it('both choose to extend: held PARTIAL after the first, resolved by the second — COMPLETED and one next round', async () => {
    const id = await openSharedFollowUp();
    const before = (await nextRounds())[0].n;

    const first = await checkIn(ids.adaUser, 'EXTEND');
    expect(await statusOf(id)).toBe('PARTIAL');
    expect(first.coordinationCycle).toMatchObject({ id, status: 'WAITING_FOR_PARTNER' });
    expect(await nextRounds()).toEqual([{ n: before }]);

    const second = await checkIn(ids.bobUser, 'EXTEND');
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(second.coordinationCycle).toMatchObject({ id, status: 'RESOLVED' });
    expect(second.nextScheduledFor).toBeInstanceOf(Date);
    expect(await nextRounds()).toEqual([{ n: before + 1 }]);

    // Resolved once: the job finds nothing to time out, even past the window.
    expect((await tending.expireTimedOutTendingCycles(new Date(Date.now() + 30 * 86_400_000))).cycleIds).not.toContain(
      id,
    );
    expect(await statusOf(id)).toBe('COMPLETED');
  });

  it('mixed choices (one full closure, one extension) complete the cycle with no new shared round', async () => {
    const id = await openSharedFollowUp();
    const before = (await nextRounds())[0].n;
    await checkIn(ids.adaUser, 'FULL_CLOSURE');
    await checkIn(ids.bobUser, 'EXTEND');
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(await nextRounds()).toEqual([{ n: before }]);
  });

  it('two concurrent last check-ins resolve it once: one next round', async () => {
    const id = await openSharedFollowUp();
    const before = (await nextRounds())[0].n;
    await Promise.all([checkIn(ids.adaUser, 'EXTEND'), checkIn(ids.bobUser, 'EXTEND')]);
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(await nextRounds()).toEqual([{ n: before + 1 }]);
  });

  it('a timed-out cycle is closed once by the job, and the one check-in made stays hidden from the absent partner', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    const before = (await nextRounds())[0].n;
    await checkIn(ids.adaUser, 'EXTEND');
    expect(await statusOf(id)).toBe('PARTIAL');

    // The window closes (before the job has run): Bob can no longer check in — the service has nothing open for him,
    // and the database refuses a check-in written past the window.
    await run.sql(`UPDATE follow_up SET response_deadline_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    await expect(checkIn(ids.bobUser, 'EXTEND')).rejects.toThrow(/No open Tending entries/);
    const payload = JSON.stringify({
      entryOutcomes: [],
      needOutcomes: [],
      adjustments: [],
      partialClosures: [],
      responses: [],
      carriedNotes: [],
    });
    await expect(
      run.as(
        'mwf_app',
        ids.bobUser,
        `INSERT INTO follow_up_checkin (follow_up_id, session_id, user_id, payload, submitted_at)
         VALUES ($1, $2, $3, $4::jsonb, now())`,
        [id, ids.session, ids.bobUser, payload],
      ),
    ).rejects.toThrow(/row-level security/);

    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    const expired = await tending.expireTimedOutTendingCycles();
    expect(expired.cycleIds).toEqual([id]);
    expect(await statusOf(id)).toBe('EXPIRED');
    expect(events.mock.calls.map(c => [c[0], c[1], c[2]])).toEqual([
      [ids.session, 'notification.pending_action', { kind: 'tending_coordination_timed_out', coordinationCycleId: id }],
    ]);
    events.mockRestore();
    expect((await tending.expireTimedOutTendingCycles()).expired).toBe(0);
    expect(await nextRounds()).toEqual([{ n: before }]);

    // Nothing of Ada's check-in reaches Bob, before or after: not the row, not the cycle's submitted set.
    expect(
      await run.as('mwf_app', ids.bobUser, `SELECT id FROM follow_up_checkin WHERE follow_up_id = $1`, [id]),
    ).toEqual([]);
    const bobCycles = await actingAs(ids.bobUser, () =>
      tending.listTendingCoordinationCycles(ids.session, ids.bobUser),
    );
    expect(bobCycles.find(c => c.id === id)).toBeUndefined();
    const adaCycles = await actingAs(ids.adaUser, () =>
      tending.listTendingCoordinationCycles(ids.session, ids.adaUser),
    );
    expect(adaCycles.find(c => c.id === id)).toMatchObject({ status: 'TIMED_OUT', submittedUserIds: [ids.adaUser] });
  });
});
