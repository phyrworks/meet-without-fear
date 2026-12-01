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

  /** `n` fresh OPEN shared follow-ups (no other open one in the session), their window closing at `deadline`. */
  const openSharedFollowUps = async (n: number, deadline = "now() + interval '14 days'"): Promise<string[]> => {
    await run.sql(`UPDATE follow_up SET status = 'CANCELLED' WHERE session_id = $1 AND status IN ('OPEN', 'PARTIAL')`, [
      ids.session,
    ]);
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      const [row] = await run.sql<{ id: string }>(
        `INSERT INTO follow_up (session_id, type, scope, status, scheduled_for, opened_at, response_deadline_at, summary)
         VALUES ($1, 'SCHEDULED_SHARED_AGREEMENT', 'SHARED', 'OPEN', now() - interval '1 day', now(), ${deadline},
                 'Check in on the walks') RETURNING id`,
        [ids.session],
      );
      out.push(row.id);
    }
    return out;
  };
  const openSharedFollowUp = async (deadline?: string): Promise<string> => (await openSharedFollowUps(1, deadline))[0];
  const checkIn = (userId: string, continueChoice: string, extra: Record<string, unknown> = {}) =>
    actingAs(userId, () =>
      tending.submitTendingCheckin({
        sessionId: ids.session,
        userId,
        orientations: {
          whatWorked: { reflection: `K5FK38 ${userId} worked` },
          whereMoreSupport: { reflection: '' },
          whatComesNext: { continueChoice: continueChoice as never },
        },
        ...extra,
      }),
    );
  const sessionStatus = async () =>
    (await run.sql<{ s: string }>(`SELECT status::text AS s FROM session WHERE id = $1`, [ids.session]))[0].s;
  /** A check-in whose request died before its resolution ran: the row alone, written as it would have been. */
  const strandedCheckin = (followUpId: string, userId: string, choice: string) =>
    run.sql(
      `INSERT INTO follow_up_checkin (follow_up_id, session_id, user_id, continue_choice, submitted_at)
       VALUES ($1, $2, $3, $4::continue_choice, now())`,
      [followUpId, ids.session, userId, choice],
    );
  /** Until `n` lock requests in this database are waiting (pg_locks, not granted): a deterministic interleave (J7). */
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
  const continuations = (userId: string) =>
    run.sql<{ type: string; status: string; summary: string | null }>(
      `SELECT type::text AS type, status::text AS status, summary FROM follow_up
       WHERE session_id = $1 AND scope = 'INDIVIDUAL' AND owner_user_id = $2 AND status = 'SCHEDULED'`,
      [ids.session, userId],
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

    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    const first = await checkIn(ids.adaUser, 'EXTEND');
    expect(await statusOf(id)).toBe('PARTIAL');
    // G9: the partner hears that a check-in was submitted, and on which follow-up — never what was chosen.
    const submitted = events.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'tending_checkin_submitted');
    expect(submitted.map(c => c[2])).toEqual([{ kind: 'tending_checkin_submitted', tendingEntryId: id }]);
    events.mockRestore();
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

  it('two concurrent last check-ins resolve it once: one next round, and whoever sees it resolved gets its date', async () => {
    const id = await openSharedFollowUp();
    const before = (await nextRounds())[0].n;
    const results = await Promise.all([checkIn(ids.adaUser, 'EXTEND'), checkIn(ids.bobUser, 'EXTEND')]);
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(await nextRounds()).toEqual([{ n: before + 1 }]);
    const resolvedSeen = results.filter(r => r.coordinationCycle?.status === 'RESOLVED');
    expect(resolvedSeen.length).toBeGreaterThan(0);
    for (const r of resolvedSeen) expect(r.nextScheduledFor).toBeInstanceOf(Date);
  });

  it('a still-open need is session-wide: identical answers give every shared agreement the same outcome (G6)', async () => {
    const [a, b] = await openSharedFollowUps(2);
    const statusBefore = await sessionStatus();
    const stillOpen = {
      needOutcomes: [{ needLabel: 'Rest', resolutionStatus: 'STILL_OPEN' }],
      resolvedEnoughOverride: true,
    };
    await checkIn(ids.adaUser, 'FULL_CLOSURE', stillOpen);
    await checkIn(ids.bobUser, 'FULL_CLOSURE', stillOpen);
    expect([await statusOf(a), await statusOf(b)]).toEqual(['COMPLETED', 'COMPLETED']);
    // Neither agreement is a full closure (a need is still open), so the session is not resolved by either.
    expect(await sessionStatus()).toBe(statusBefore);
    const facts = await run.sql<{ open: boolean }>(
      `SELECT reports_open_need AS open FROM follow_up_checkin WHERE follow_up_id = ANY($1::uuid[])`,
      [[a, b]],
    );
    expect(facts.map(f => f.open)).toEqual([true, true, true, true]);
  });

  it('a resolution that never ran (a crash after the last check-in committed) is completed by the job, once (G5)', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    const before = (await nextRounds())[0].n;
    await checkIn(ids.adaUser, 'EXTEND');
    await strandedCheckin(id, ids.bobUser, 'EXTEND');
    expect(await statusOf(id)).toBe('PARTIAL');
    // Even past the window: both checked in, so the job resolves it rather than expiring it.
    await run.sql(`UPDATE follow_up SET response_deadline_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    const job = await tending.expireTimedOutTendingCycles();
    expect(job.resolved).toEqual([id]);
    expect(job.cycleIds).not.toContain(id);
    expect(await statusOf(id)).toBe('COMPLETED');
    expect(await nextRounds()).toEqual([{ n: before + 1 }]);
    expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([]);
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

    // G4: the present partner's side continues — Ada chose to extend, so she has her own next check-in on the
    // agreement (INDIVIDUAL, hers): no shared obligation for Bob, and he cannot see it.
    const adaNext = await continuations(ids.adaUser);
    expect(adaNext).toEqual([{ type: 'SCHEDULED_SHARED_AGREEMENT', status: 'SCHEDULED', summary: expect.anything() }]);
    expect(await continuations(ids.bobUser)).toEqual([]);
    const bobEntries = await actingAs(ids.bobUser, () => tending.listTendingEntries(ids.session, ids.bobUser));
    expect(bobEntries.filter(e => e.scope === 'INDIVIDUAL' && e.ownerUserId === ids.adaUser)).toEqual([]);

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

  it('a lone new process on a timed-out cycle starts nothing and continues nothing (G4)', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    const adaBefore = (await continuations(ids.adaUser)).length;
    await checkIn(ids.adaUser, 'NEW_PROCESS');
    await run.sql(`UPDATE follow_up SET response_deadline_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    expect((await tending.expireTimedOutTendingCycles()).cycleIds).toEqual([id]);
    expect(await continuations(ids.adaUser)).toHaveLength(adaBefore);
    expect(
      await run.sql(`SELECT count(*)::int AS n FROM session WHERE previous_session_id = $1`, [ids.session]),
    ).toEqual([{ n: 0 }]);
  });

  it('a lone ANOTHER_ROUND on a timed-out cycle continues nothing (H9: only a lone EXTEND does)', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    const adaBefore = (await continuations(ids.adaUser)).length;
    await checkIn(ids.adaUser, 'ANOTHER_ROUND');
    await run.sql(`UPDATE follow_up SET response_deadline_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    expect((await tending.expireTimedOutTendingCycles()).cycleIds).toEqual([id]);
    expect(await continuations(ids.adaUser)).toHaveLength(adaBefore);
  });

  it('the job waits for a check-in in flight at the deadline, then does not expire the cycle it completed (H2)', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    await checkIn(ids.adaUser, 'EXTEND');
    await run.sql(`UPDATE follow_up SET response_deadline_at = now() - interval '1 minute' WHERE id = $1`, [id]);
    // Bob's check-in, mid-flight: its transaction holds the follow-up's check-in lock (as lockSharedFollowUps does).
    const { Client } = await import('pg');
    const bob = new Client({ connectionString: run.fx.url });
    await bob.connect();
    try {
      await bob.query('BEGIN');
      await bob.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 38))', [id]);
      const job = tending.expireTimedOutTendingCycles();
      await waitForWaiters(1); // the job reaches the check-in lock and waits on it
      await bob.query(
        `INSERT INTO follow_up_checkin (follow_up_id, session_id, user_id, continue_choice, submitted_at)
         VALUES ($1, $2, $3, 'EXTEND', now())`,
        [id, ids.session, ids.bobUser],
      );
      await bob.query('COMMIT');
      const result = await job;
      expect(result.cycleIds).not.toContain(id);
      expect(await statusOf(id)).toBe('PARTIAL');
    } finally {
      await bob.end();
    }
    // The next run resolves it (both checked in), once.
    expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([id]);
    expect(await statusOf(id)).toBe('COMPLETED');
  });

  it('the other interleave: the job expires first, and the check-in waiting on its lock is then refused (J7)', async () => {
    const id = await openSharedFollowUp("now() + interval '1 hour'");
    await checkIn(ids.adaUser, 'EXTEND');
    const { Client } = await import('pg');
    const gate = new Client({ connectionString: run.fx.url });
    await gate.connect();
    try {
      // Hold the check-in lock; the job queues on it first, then Bob's check-in (past the service's checks) behind it.
      await gate.query('BEGIN');
      await gate.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 38))', [id]);
      const job = tending.expireTimedOutTendingCycles(new Date(Date.now() + 2 * 3_600_000));
      await waitForWaiters(1);
      const bob = checkIn(ids.bobUser, 'EXTEND').then(
        () => null,
        (e: unknown) => e,
      );
      await waitForWaiters(2);
      await gate.query('COMMIT');
      expect((await job).cycleIds).toEqual([id]);
      expect(await statusOf(id)).toBe('EXPIRED');
      // Bob's insert ran after the expiry committed: app_insert refused it, nothing of his was written.
      expect(String(await bob)).toMatch(/row-level security/);
      expect(
        await run.sql(`SELECT count(*)::int AS n FROM follow_up_checkin WHERE follow_up_id = $1 AND user_id = $2`, [
          id,
          ids.bobUser,
        ]),
      ).toEqual([{ n: 0 }]);
    } finally {
      await gate.end();
    }
  });

  it('unsharing an entry that was never shared tells the partner nothing (J4)', async () => {
    const [own] = await run.sql<{ id: string }>(
      `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
       VALUES ($1, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', 'SCHEDULED', $2, now() + interval '1 day', NULL, 'Mine')
       RETURNING id::text AS id`,
      [ids.session, ids.adaUser],
    );
    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    const share = (optedInShared: boolean) =>
      actingAs(ids.adaUser, () =>
        tending.setIndividualEntryShare({ entryId: own.id, userId: ids.adaUser, optedInShared }),
      );
    const kinds = () =>
      events.mock.calls
        .map(c => c[2] as { kind?: string; tendingEntryId?: string })
        .filter(d => d.tendingEntryId === own.id)
        .map(d => d.kind);
    await share(false);
    expect(kinds()).toEqual([]);
    await share(true);
    await share(true);
    await share(false);
    expect(kinds()).toEqual(['tending_entry_shared', 'tending_entry_unshared']);
    events.mockRestore();
  });

  it('a new process the job recovers, whose deciding check-in did start it, is announced as started (J3)', async () => {
    const id = await openSharedFollowUp();
    await strandedCheckin(id, ids.adaUser, 'NEW_PROCESS');
    await strandedCheckin(id, ids.bobUser, 'NEW_PROCESS');
    // The deciding check-in's transaction started the linked session; only the follow-up's own move never ran.
    // (as startLinkedProcessTx makes it: the starter seated, an invitation pending for the partner — live, K2)
    const [linked] = await run.sql<{ id: string }>(
      `INSERT INTO session (status, previous_session_id) VALUES ('CREATED', $1) RETURNING id::text AS id`,
      [ids.session],
    );
    await run.sql(`INSERT INTO participant (session_id, user_id, kind) VALUES ($1, $2, 'human')`, [
      linked.id,
      ids.adaUser,
    ]);
    await run.sql(
      `INSERT INTO invitation (session_id, invited_by_user_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', now() + interval '7 days')`,
      [linked.id, ids.adaUser],
    );
    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    try {
      expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([id]);
      const announced = events.mock.calls
        .map(c => c[2] as { kind?: string; resultSummary?: string })
        .filter(d => d.kind === 'tending_coordination_resolved');
      expect(announced).toHaveLength(1);
      expect(announced[0].resultSummary).toMatch(/has been started/);
      expect(announced[0].resultSummary).not.toMatch(/none was started/);
    } finally {
      events.mockRestore();
      await run.sql(`UPDATE session SET status = 'ABANDONED' WHERE id = $1`, [linked.id]);
    }
  });

  it('a response on an INDIVIDUAL entry is heard only on its owner’s own channel (H3)', async () => {
    const [own] = await run.sql<{ id: string }>(
      `INSERT INTO follow_up (session_id, type, scope, status, owner_user_id, scheduled_for, opened_at, summary)
       VALUES ($1, 'SCHEDULED_SHARED_AGREEMENT', 'INDIVIDUAL', 'OPEN', $2, now() - interval '1 day', now(), 'Mine')
       RETURNING id::text AS id`,
      [ids.session, ids.adaUser],
    );
    const realtime = await import('../realtime');
    const sessionEvents = jest.spyOn(realtime, 'publishSessionEvent');
    const userEvents = jest.spyOn(realtime, 'publishUserEvent');
    await actingAs(ids.adaUser, () =>
      tending.submitTendingResponse({ entryId: own.id, userId: ids.adaUser, status: 'WORKED' }),
    );
    expect(
      sessionEvents.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'tending_response_submitted'),
    ).toEqual([]);
    expect(
      userEvents.mock.calls.filter(c => (c[2] as { kind?: string }).kind === 'tending_response_submitted'),
    ).toEqual([
      [
        ids.adaUser,
        'session.updated',
        { sessionId: ids.session, kind: 'tending_response_submitted', tendingEntryId: own.id },
      ],
    ]);
    sessionEvents.mockRestore();
    userEvents.mockRestore();
  });

  it('a new process the job decides is announced truthfully: none was started (H4)', async () => {
    const id = await openSharedFollowUp();
    await strandedCheckin(id, ids.adaUser, 'NEW_PROCESS');
    await strandedCheckin(id, ids.bobUser, 'NEW_PROCESS');
    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([id]);
    const announced = events.mock.calls
      .map(c => c[2] as { kind?: string; resultSummary?: string })
      .filter(d => d.kind === 'tending_coordination_resolved');
    expect(announced).toHaveLength(1);
    expect(announced[0].resultSummary).toMatch(/none was started/);
    expect(announced[0].resultSummary).not.toMatch(/has been started/);
    events.mockRestore();
    expect(
      await run.sql(
        `SELECT count(*)::int AS n FROM session WHERE previous_session_id = $1 AND status IN ('CREATED', 'INVITED', 'ACTIVE')`,
        [ids.session],
      ),
    ).toEqual([{ n: 0 }]);
  });

  it('a new process not yet decided says it waits for the partner; once both answered otherwise, says so (H7)', async () => {
    const id = await openSharedFollowUp();
    const first = await checkIn(ids.adaUser, 'NEW_PROCESS');
    expect(first).toMatchObject({ newProcess: 'waiting_for_partner', newSessionId: undefined });
    await checkIn(ids.bobUser, 'EXTEND');
    expect(await statusOf(id)).toBe('COMPLETED');

    const id2 = await openSharedFollowUp();
    await checkIn(ids.adaUser, 'EXTEND');
    const second = await checkIn(ids.bobUser, 'NEW_PROCESS');
    expect(second).toMatchObject({ newProcess: 'not_chosen_by_both', newSessionId: undefined });
    expect(await statusOf(id2)).toBe('COMPLETED');
  });

  it('a job-decided new process with only a dead follow-up around announces none was started (K2)', async () => {
    // A follow-up still CREATED whose only invitation expired unanswered: not live (J2's rule).
    const [dead] = await run.sql<{ id: string }>(
      `INSERT INTO session (status, previous_session_id) VALUES ('CREATED', $1) RETURNING id::text AS id`,
      [ids.session],
    );
    await run.sql(`INSERT INTO participant (session_id, user_id, kind) VALUES ($1, $2, 'human')`, [
      dead.id,
      ids.adaUser,
    ]);
    await run.sql(
      `INSERT INTO invitation (session_id, invited_by_user_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', now() - interval '1 minute')`,
      [dead.id, ids.adaUser],
    );
    const id = await openSharedFollowUp();
    await strandedCheckin(id, ids.adaUser, 'NEW_PROCESS');
    await strandedCheckin(id, ids.bobUser, 'NEW_PROCESS');
    const realtime = await import('../realtime');
    const events = jest.spyOn(realtime, 'publishSessionEvent');
    try {
      expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([id]);
      const announced = events.mock.calls
        .map(c => c[2] as { kind?: string; resultSummary?: string })
        .filter(d => d.kind === 'tending_coordination_resolved');
      expect(announced).toHaveLength(1);
      expect(announced[0].resultSummary).toMatch(/none was started/);
    } finally {
      events.mockRestore();
      await run.sql(`UPDATE session SET status = 'ABANDONED' WHERE id = $1`, [dead.id]);
    }
  });

  it('a full closure the job decides resolves the session, as the worker scoped to it (last: the session ends)', async () => {
    const id = await openSharedFollowUp();
    await strandedCheckin(id, ids.adaUser, 'FULL_CLOSURE');
    await strandedCheckin(id, ids.bobUser, 'FULL_CLOSURE');
    expect((await tending.expireTimedOutTendingCycles()).resolved).toEqual([id]);
    expect(await sessionStatus()).toBe('RESOLVED');
  });
});
