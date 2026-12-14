/**
 * TS-11, real roles on a clone of the STAGE4_REDESIGN_PARTNER_INACTIVE target
 * fixture (mwf_app for the request path, mwf_job for the job's writers,
 * identity binding on): the repair stage and follow-up on the target tables.
 *
 *   - proposal_need refuses a need id that is not a need_share id;
 *   - a co-participant's proposal_choice is hidden before choices_shared and
 *     visible after (the RLS arm, applied by the read);
 *   - agreement creation (job) is refused at COMMIT by the deferred
 *     T-agreement-parties when a party is not WILLING or missing, and
 *     succeeds with every present human WILLING;
 *   - closure (job): session_closure, the session RESOLVED, `closed` for both;
 *     the three arrays come from v_session_closure_items and name only
 *     need_share ids;
 *   - follow-up: a check-in payload rejected by the shared zod contract and
 *     accepted when valid (one follow_up_checkin row); the open-due job (as
 *     mwf_job) opens only due SCHEDULED follow_up rows.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_PARTNER_INACTIVE
 */

import { uuidv7 } from '@meet-without-fear/shared';
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('repair and follow-up on the target, as mwf_app and mwf_worker with identity binding on', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let store: typeof import('../stage4-store');
  let closure: typeof import('../stage4-closure');
  let state: typeof import('../stage4-state');
  let tending: typeof import('../tending.service');
  let ctx: typeof import('../../lib/request-context');
  const proposal: Record<string, string> = {};
  const asUser = <T>(userId: string, fn: () => Promise<T>): Promise<T> =>
    ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId }, async () => await fn());

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_PARTNER_INACTIVE', `repair_${process.pid}`);
    ids = await adaAndBob(run);
    store = await import('../stage4-store');
    closure = await import('../stage4-closure');
    state = await import('../stage4-state');
    tending = await import('../tending.service');
    ctx = await import('../../lib/request-context');
    for (const r of await run.sql<{ id: string; description: string }>(`SELECT id, description FROM proposal`)) {
      const key = r.description.startsWith('Try a Sunday')
        ? 'checkin'
        : r.description.startsWith('Use a pause')
          ? 'pause'
          : r.description.startsWith('I will name')
            ? 'individual'
            : 'spreadsheet';
      proposal[key] = r.id;
    }
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('the fixture: every proposal_need names a need_share id; four shared needs', async () => {
    expect(await run.sql(`SELECT count(*)::int AS n FROM need_share`)).toEqual([{ n: 4 }]);
    expect(
      await run.sql(
        `SELECT count(*)::int AS n FROM proposal_need pn WHERE NOT EXISTS (SELECT 1 FROM need_share s WHERE s.need_id = pn.need_id)`,
      ),
    ).toEqual([{ n: 0 }]);
    expect((await run.sql<{ n: number }>(`SELECT count(*)::int AS n FROM proposal_need`))[0].n).toBeGreaterThan(0);
  });

  it('proposal_need refuses a need that was never shared (FK to need_share), as mwf_app', async () => {
    const [unshared] = await run.sql<{ id: string }>(
      `INSERT INTO need (session_id, user_id, label, category, ai_confidence) VALUES ($1::uuid, $2::uuid, 'PROBE_UNSHARED', 'SAFETY', 0.9) RETURNING id`,
      [ids.session, ids.adaUser],
    );
    // On Ada's own unshared draft, which she may relink (review R2-1: a shared proposal's links are frozen, and the
    // policy would refuse first): the foreign key is what refuses.
    const [draft] = await run.as<{ id: string }>(
      'mwf_app',
      ids.adaUser,
      `INSERT INTO proposal (session_id, created_by_user_id, kind, description)
       VALUES ($1, $2, 'SHARED_PROPOSAL', 'PROBE_FK_DRAFT') RETURNING id::text`,
      [ids.session, ids.adaUser],
    );
    await expect(
      run.as(
        'mwf_app',
        ids.adaUser,
        `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1::uuid, $2, (SELECT x.session_id FROM proposal x WHERE x.id = $1::uuid))`,
        [draft.id, unshared.id],
      ),
    ).rejects.toThrow(/proposal_need_need_id_fkey|foreign key/);
  });

  it("Bob's choice is hidden from Ada before his choices_shared and visible after", async () => {
    await asUser(ids.bobUser, async () =>
      store.recordChoice({
        proposalId: proposal.checkin,
        expectedVersion: await versionOf(run, proposal.checkin),
        seat: ids.bob,
        decision: 'WILLING',
      }),
    );
    await asUser(ids.bobUser, async () =>
      store.recordChoice({
        proposalId: proposal.pause,
        expectedVersion: await versionOf(run, proposal.pause),
        seat: ids.bob,
        decision: 'WILLING',
      }),
    );
    const before = await asUser(ids.adaUser, () => store.loadVisibleChoices(ids.session, ids.ada));
    expect(before.filter(c => c.userId === ids.bobUser)).toEqual([]);
    // The fixture's own shared stances: Ada holds one on every ACTIVE shared proposal, as the share gate requires
    // (review R2-3) — WILLING on "checkin", NOT_WILLING on "pause".
    expect(
      before
        .filter(c => c.userId === ids.adaUser)
        .map(c => c.proposalId)
        .sort(),
    ).toEqual([proposal.checkin, proposal.pause].sort());
    const dtoBefore = await asUser(ids.adaUser, () => state.getStage4State(ids.session, ids.adaUser));
    expect(dtoBefore.partnerSelections).toEqual([]);
    expect(JSON.stringify(dtoBefore)).not.toContain('"partnerDecisionVisible"');
    // Coverage is computed over the choices Ada may read: Bob's unshared WILLING
    // on "checkin" does not move her Partnership to COVERED (only Ada is WILLING).
    const [partnership] = await run.sql<{ id: string }>(`SELECT id FROM need WHERE label = 'Partnership'`);
    expect(dtoBefore.coverageAudit.partial.map(r => r.id)).toContain(partnership.id);
    expect(dtoBefore.coverageAudit.covered.map(r => r.id)).not.toContain(partnership.id);

    await asUser(ids.bobUser, () => store.shareChoices(ids.bob));
    const after = await asUser(ids.adaUser, () => store.loadVisibleChoices(ids.session, ids.ada));
    expect(
      after
        .filter(c => c.userId === ids.bobUser)
        .map(c => c.proposalId)
        .sort(),
    ).toEqual([proposal.checkin, proposal.pause].sort());
    const dtoAfter = await asUser(ids.adaUser, () => state.getStage4State(ids.session, ids.adaUser));
    expect(dtoAfter.partnerSelectionStatus).toBe('SUBMITTED');
    expect(dtoAfter.partnerSelections).toHaveLength(2);
    expect(dtoAfter.coverageAudit.covered.map(r => r.id)).toContain(partnership.id);
  });

  it('agreement creation (job) is refused when a party is not WILLING, and when a present human is left out', async () => {
    // The closure's agreement writes (insertAgreementsTx), alone in a worker transaction scoped to the session.
    const { getWorkerPrisma } = await import('../../lib/prisma');
    const make = (proposalId: string, parties: string[]) =>
      ctx.withSessionScope(ids.session, () =>
        getWorkerPrisma().$transaction(tx =>
          store.insertAgreementsTx(tx, {
            sessionId: ids.session,
            actorUserId: ids.adaUser,
            partyUserIds: parties,
            agreements: [{ proposalId, type: 'MICRO_EXPERIMENT', followUpAt: null }],
          }),
        ),
      );
    // Ada is not WILLING on "pause" (Bob is): refused under the proposal's lock (work-k5fk.39 F11) …
    await expect(make(proposal.pause, [ids.adaUser, ids.bobUser])).rejects.toBeInstanceOf(
      store.ProposalNotConvertibleError,
    );
    // … and, behind the app, by the deferred T-agreement-parties at COMMIT for a writer that skips that check.
    await expect(
      run.as(
        'mwf_worker',
        null,
        `WITH a AS (INSERT INTO agreement (session_id, proposal_id, type, status, description)
                    VALUES ($1, $2, 'MICRO_EXPERIMENT', 'AGREED', 'x') RETURNING id)
         INSERT INTO agreement_party (agreement_id, session_id, user_id)
         SELECT a.id, $1, u FROM a, unnest(ARRAY[$3::uuid, $4::uuid]) AS u`,
        [ids.session, proposal.pause, ids.adaUser, ids.bobUser],
        ids.session,
      ),
    ).rejects.toThrow(/every present participant, each WILLING/);
    // Both WILLING on "checkin", but Bob left out of the party set.
    await expect(make(proposal.checkin, [ids.adaUser])).rejects.toThrow(/every present participant, each WILLING/);
    expect(await run.sql(`SELECT * FROM agreement`)).toEqual([]);
    expect(await run.sql(`SELECT status::text AS status FROM proposal WHERE id = $1`, [proposal.pause])).toEqual([
      { status: 'ACTIVE' },
    ]);
  });

  it('closure (job): the agreement with both parties, session_closure, RESOLVED, closed for both; arrays from v_session_closure_items', async () => {
    // A shared need nobody addresses, and an unshared one (never in any array).
    const [open] = await run.sql<{ id: string }>(
      `INSERT INTO need (session_id, user_id, label, category, ai_confidence, confirmed_at) VALUES ($1::uuid, $2::uuid, 'PROBE_OPEN_LABEL', 'MEANING', 0.9, now()) RETURNING id`,
      [ids.session, ids.bobUser],
    );
    await run.as(
      'mwf_app',
      ids.bobUser,
      `INSERT INTO consent (session_id, user_id, need_id, decision, decided_at) VALUES ($1::uuid, $2::uuid, $3, 'GRANTED', now())`,
      [ids.session, ids.bobUser, open.id],
    );
    await run.as('mwf_app', ids.bobUser, `SELECT app.need_share($1::uuid, 'An open shared need')`, [open.id]);
    // Ada keeps her individual commitment (she is WILLING on it).
    await asUser(ids.adaUser, async () =>
      store.recordChoice({
        proposalId: proposal.individual,
        expectedVersion: await versionOf(run, proposal.individual),
        seat: ids.ada,
        decision: 'WILLING',
      }),
    );
    // Ada set aside nothing; Bob has shared his choices (above), and Ada's are the fixture's — a shared stance on
    // every ACTIVE shared proposal (review R2-3), so both are submitted.

    const result = await asUser(ids.adaUser, () => closure.closeStage4({ sessionId: ids.session, seat: ids.ada }));
    expect(result.kind).toBe('SHARED_AGREEMENT');
    expect(result.agreementIds).toHaveLength(1);

    const agreements = await run.sql<{ id: string; proposal_id: string; status: string }>(
      `SELECT id, proposal_id, status::text AS status FROM agreement`,
    );
    expect(agreements).toEqual([{ id: result.agreementIds[0], proposal_id: proposal.checkin, status: 'AGREED' }]);
    expect(
      (await run.sql<{ user_id: string }>(`SELECT user_id FROM agreement_party ORDER BY user_id`)).map(r => r.user_id),
    ).toEqual([ids.adaUser, ids.bobUser].sort());
    expect(await run.sql(`SELECT status::text AS status FROM proposal WHERE id = $1`, [proposal.checkin])).toEqual([
      { status: 'CONVERTED_TO_AGREEMENT' },
    ]);
    expect(await run.sql(`SELECT kind::text AS kind, reason::text AS reason FROM session_closure`)).toEqual([
      { kind: 'SHARED_AGREEMENT', reason: 'MUTUAL_SELECTION' },
    ]);
    expect(await run.sql(`SELECT status::text AS status FROM session`)).toEqual([{ status: 'RESOLVED' }]);
    expect(
      await run.sql(`SELECT count(*)::int AS n FROM participant_milestone WHERE milestone_key = 'closed'`),
    ).toEqual([{ n: 2 }]);

    const [items] = await run.as<{
      agreement_ids: string[];
      individual_commitment_ids: string[];
      open_need_ids: string[];
    }>(
      'mwf_app',
      ids.adaUser,
      `SELECT agreement_ids, individual_commitment_ids, open_need_ids FROM v_session_closure_items WHERE session_id = $1`,
      [ids.session],
    );
    expect(items.agreement_ids).toEqual(result.agreementIds);
    expect(items.individual_commitment_ids).toEqual([proposal.individual]);
    expect(items.open_need_ids).toContain(open.id);
    const shareIds = (await run.sql<{ need_id: string }>(`SELECT need_id FROM need_share`)).map(r => r.need_id);
    for (const id of items.open_need_ids) expect(shareIds).toContain(id);

    // The state's outcome is those arrays.
    const dto = await asUser(ids.adaUser, () => state.getStage4State(ids.session, ids.adaUser));
    expect(dto.outcome?.agreements.map(a => a.id)).toEqual(items.agreement_ids);
    expect(dto.outcome?.individualCommitments.map(p => p.id)).toEqual(items.individual_commitment_ids);
    expect(dto.outcome?.openNeeds.map(n => n.id).sort()).toEqual([...items.open_need_ids].sort());
    // Ada reads Bob's open need by its shared text, never its label.
    expect(JSON.stringify(dto)).not.toContain('PROBE_OPEN_LABEL');
    expect(JSON.stringify(dto)).toContain('An open shared need');

    // Follow-ups scheduled at closure (job): the shared agreement and Ada's commitment.
    expect(
      await run.sql(
        `SELECT type::text AS type, scope::text AS scope, status::text AS status FROM follow_up ORDER BY type`,
      ),
    ).toEqual([
      { type: 'SCHEDULED_INDIVIDUAL_COMMITMENT', scope: 'INDIVIDUAL', status: 'SCHEDULED' },
      { type: 'SCHEDULED_SHARED_AGREEMENT', scope: 'SHARED', status: 'SCHEDULED' },
    ]);
  });

  it('the open-due job (mwf_worker) opens only due SCHEDULED follow-ups', async () => {
    const [{ due_at }] = await run.sql<{ due_at: Date }>(`SELECT max(scheduled_for) AS due_at FROM follow_up`);
    // One not yet due, one due but cancelled.
    await run.sql(
      `INSERT INTO follow_up (session_id, type, scope, status, scheduled_for, summary)
       VALUES ($1, 'SCHEDULED_SHARED_AGREEMENT', 'SHARED', 'SCHEDULED', $2::timestamptz + interval '30 days', 'later'),
              ($1, 'SCHEDULED_SHARED_AGREEMENT', 'SHARED', 'CANCELLED', $2::timestamptz - interval '1 day', 'cancelled')`,
      [ids.session, due_at],
    );
    const { getWorkerPrisma } = await import('../../lib/prisma');
    const [who] = await getWorkerPrisma().$queryRaw<Array<{ u: string }>>`SELECT session_user AS u`;
    expect(who.u).toBe('mwf_worker');
    const result = await tending.openDueTendingEntries(new Date(due_at.getTime() + 1000));
    expect(result.opened).toBe(2);
    const rows = await run.sql<{ summary: string; status: string; deadline: boolean }>(
      `SELECT summary, status::text AS status, response_deadline_at IS NOT NULL AS deadline FROM follow_up ORDER BY summary`,
    );
    expect(rows.find(r => r.summary === 'later')?.status).toBe('SCHEDULED');
    expect(rows.find(r => r.summary === 'cancelled')?.status).toBe('CANCELLED');
    expect(rows.filter(r => r.status === 'OPEN')).toHaveLength(2);
    // The SHARED one got its coordination deadline.
    expect(rows.find(r => r.summary?.startsWith('Check in on the shared agreement'))?.deadline).toBe(true);
    expect((await tending.openDueTendingEntries(new Date(due_at.getTime() + 1000))).opened).toBe(0);
  });

  it('a check-in payload is rejected by the shared zod contract and accepted when valid (one follow_up_checkin row)', async () => {
    expect(() => tending.validateCheckinPayload({ entryOutcomes: [{ followUpId: 'nope' }] })).toThrow(
      /Invalid check-in payload/,
    );
    expect(() =>
      tending.validateCheckinPayload({
        entryOutcomes: [],
        needOutcomes: [],
        adjustments: [],
        partialClosures: [],
        responses: [],
        carriedNotes: [],
        extra: true,
      }),
    ).toThrow(/Invalid check-in payload/);
    const [shared] = await run.sql<{ id: string }>(
      `SELECT id FROM follow_up WHERE type = 'SCHEDULED_SHARED_AGREEMENT' AND status = 'OPEN'`,
    );
    // An invalid response status never reaches the table.
    await expect(
      asUser(ids.adaUser, () =>
        tending.submitTendingResponse({ entryId: shared.id, userId: ids.adaUser, status: 'BOGUS' }),
      ),
    ).rejects.toThrow(/Invalid check-in payload/);
    expect(await run.sql(`SELECT * FROM follow_up_checkin`)).toEqual([]);

    // Fix round 1 (Important 5): an invalid reminder instant is refused before
    // any write — no check-in left behind, so the retry below is accepted.
    await expect(
      asUser(ids.adaUser, () =>
        tending.submitTendingCheckin({
          sessionId: ids.session,
          userId: ids.adaUser,
          orientations: {
            whatWorked: { reflection: 'We planned Sunday' },
            whereMoreSupport: { reflection: '' },
            whatComesNext: { continueChoice: 'EXTEND' as never },
          },
          reminders: [{ scope: 'PRIVATE' as never, remindAt: 'not-a-date' }],
        }),
      ),
    ).rejects.toThrow(/valid instant/);
    expect(await run.sql(`SELECT * FROM follow_up_checkin`)).toEqual([]);
    expect(await run.sql(`SELECT * FROM reminder`)).toEqual([]);

    // work-yvt0: a needId that is not one of this session's shared needs —
    // never minted, or a need of the session that was never shared — is
    // refused alike, before any write.
    const [unshared] = await run.sql<{ id: string }>(
      `INSERT INTO need (session_id, user_id, label, category, ai_confidence) VALUES ($1::uuid, $2::uuid, 'PROBE_UNSHARED_NEED', 'SAFETY', 0.9) RETURNING id`,
      [ids.session, ids.adaUser],
    );
    for (const needId of [uuidv7(), unshared.id]) {
      await expect(
        asUser(ids.adaUser, () =>
          tending.submitTendingCheckin({
            sessionId: ids.session,
            userId: ids.adaUser,
            orientations: {
              whatWorked: { reflection: '' },
              whereMoreSupport: { reflection: '' },
              whatComesNext: { continueChoice: 'EXTEND' as never },
            },
            needOutcomes: [{ needId, needLabel: 'Partnership', resolutionStatus: 'STILL_OPEN' as never }],
          }),
        ),
      ).rejects.toThrow(tending.TendingInvalidStateError);
    }
    expect(await run.sql(`SELECT * FROM follow_up_checkin`)).toEqual([]);

    // AR1-3: the session-wide free text too — the two reflections, the resolved-enough override note and each need
    // outcome's note and changed label — is Ada's alone on a SHARED follow-up (no screen shows it to the partner).
    const [sharedNeed] = await run.sql<{ need_id: string }>(
      `SELECT need_id FROM need_share WHERE session_id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1`,
      [ids.session, ids.bobUser],
    );
    const result = await asUser(ids.adaUser, () =>
      tending.submitTendingCheckin({
        sessionId: ids.session,
        userId: ids.adaUser,
        orientations: {
          whatWorked: {
            reflection: 'PROBE_PRIVATE_REFLECTION_WORKED',
            perEntryNotes: { [shared.id]: 'PROBE_PRIVATE_ENTRY_NOTE' },
          },
          whereMoreSupport: { reflection: 'PROBE_PRIVATE_REFLECTION_SUPPORT' },
          whatComesNext: { continueChoice: 'EXTEND' as never },
        },
        resolvedEnoughOverride: true,
        resolvedEnoughOverrideNote: 'PROBE_PRIVATE_OVERRIDE_NOTE',
        needOutcomes: [
          {
            needId: sharedNeed.need_id,
            needLabel: 'Partnership',
            resolutionStatus: 'STILL_OPEN' as never,
            note: 'PROBE_PRIVATE_NEED_NOTE',
            changedNeedLabel: 'PROBE_PRIVATE_CHANGED_NEED',
          },
        ],
        // M6 (PARC-2, APIB-7): the per-entry free text is the participant's private note on a SHARED follow-up too.
        entryOutcomes: [
          {
            tendingEntryId: shared.id,
            followThroughStatus: 'HAPPENED' as never,
            whatHappened: 'PROBE_PRIVATE_WHAT_HAPPENED',
            helpedNeed: 'PROBE_PRIVATE_HELPED_NEED',
            blockerNote: 'PROBE_PRIVATE_BLOCKER_NOTE',
          },
        ],
        // PRIVATE by default (R34): never in a SHARED follow-up's check-in.
        adjustments: [{ tendingEntryId: shared.id, revisedCommitmentText: 'PROBE_PRIVATE_ADJUSTMENT' }],
        reminders: [{ scope: 'PRIVATE' as never, remindAt: new Date(Date.now() + 86_400_000).toISOString() }],
      }),
    );
    expect(result.checkin?.id).toEqual(expect.any(String));
    const rows = await run.sql<{ follow_up_id: string; user_id: string; payload: Record<string, unknown[]> }>(
      `SELECT follow_up_id, user_id, payload FROM follow_up_checkin WHERE follow_up_id = $1`,
      [shared.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].user_id).toBe(ids.adaUser);
    expect(Object.keys(rows[0].payload).sort()).toEqual([
      'adjustments',
      'carriedNotes',
      'entryOutcomes',
      'needOutcomes',
      'partialClosures',
      'responses',
    ]);
    expect(rows[0].payload.entryOutcomes).toHaveLength(1);
    // R34: the SHARED follow-up's check-in (readable by Bob) carries no PRIVATE-scope item…
    const [row] = await run.sql<{ payload: unknown; reflection_summary: string | null }>(
      `SELECT payload, reflection_summary FROM follow_up_checkin WHERE follow_up_id = $1`,
      [shared.id],
    );
    expect(JSON.stringify(row)).not.toContain('PROBE_PRIVATE');
    expect(rows[0].payload.adjustments).toEqual([]);
    // …they are Ada's own follow_up_note rows (P-class).
    const notes = await run.sql<{ content: string; user_id: string }>(`SELECT content, user_id FROM follow_up_note`);
    expect(notes.every(n => n.user_id === ids.adaUser)).toBe(true);
    expect(notes.map(n => n.content).join('\n')).toContain('PROBE_PRIVATE_ADJUSTMENT');
    expect(notes.map(n => n.content).join('\n')).toContain('PROBE_PRIVATE_ENTRY_NOTE');
    // M6, AR1-3: the free text is kept, in Ada's own notes, never in the partner-readable check-in.
    for (const probe of [
      'PROBE_PRIVATE_WHAT_HAPPENED',
      'PROBE_PRIVATE_HELPED_NEED',
      'PROBE_PRIVATE_BLOCKER_NOTE',
      'PROBE_PRIVATE_REFLECTION_WORKED',
      'PROBE_PRIVATE_REFLECTION_SUPPORT',
      'PROBE_PRIVATE_OVERRIDE_NOTE',
      'PROBE_PRIVATE_NEED_NOTE',
      'PROBE_PRIVATE_CHANGED_NEED',
    ]) {
      expect(notes.map(n => n.content).join('\n')).toContain(probe);
    }
    // No SHARED check-in of the submission carries any of it (the session-wide answers ride on the first one).
    const sharedRows = await run.sql<{ payload: unknown; reflection_summary: string | null }>(
      `SELECT c.payload, c.reflection_summary FROM follow_up_checkin c JOIN follow_up f ON f.id = c.follow_up_id
       WHERE f.scope = 'SHARED'`,
    );
    expect(sharedRows.length).toBeGreaterThan(0);
    expect(JSON.stringify(sharedRows)).not.toContain('PROBE_PRIVATE');
    expect(row.reflection_summary).toBeNull();
    // The structured need outcome stays on the shared row: which shared need, and how it stands.
    expect(rows[0].payload.needOutcomes).toEqual([
      expect.objectContaining({
        needId: sharedNeed.need_id,
        resolutionStatus: 'STILL_OPEN',
        note: null,
        changedNeedLabel: null,
      }),
    ]);
    // The structured answers stay on the shared row.
    expect(rows[0].payload.entryOutcomes).toEqual([
      expect.objectContaining({
        followThroughStatus: 'HAPPENED',
        whatHappened: null,
        helpedNeed: null,
        blockerNote: null,
      }),
    ]);
    // The reminder of the same transaction exists.
    expect(await run.sql(`SELECT count(*)::int AS n FROM reminder`)).toEqual([{ n: 1 }]);
    // The shared follow-up waits for Bob (v_follow_up_cycle).
    expect(
      await run.as('mwf_app', ids.adaUser, `SELECT status FROM v_follow_up_cycle WHERE follow_up_id = $1`, [shared.id]),
    ).toEqual([{ status: 'WAITING_FOR_PARTNER' }]);

    // AR1-3: the quick response's reflection is the writer's own too (Bob answers the same SHARED follow-up).
    await asUser(ids.bobUser, () =>
      tending.submitTendingResponse({
        entryId: shared.id,
        userId: ids.bobUser,
        status: 'WORKED',
        reflection: 'PROBE_PRIVATE_RESPONSE_REFLECTION',
        continueChoice: 'EXTEND' as never,
      }),
    );
    const bobRows = await run.sql(
      `SELECT payload, reflection_summary FROM follow_up_checkin WHERE follow_up_id = $1 AND user_id = $2`,
      [shared.id, ids.bobUser],
    );
    expect(bobRows).toHaveLength(1);
    expect(JSON.stringify(bobRows)).not.toContain('PROBE_PRIVATE');
    const bobNotes = await run.sql<{ content: string }>(`SELECT content FROM follow_up_note WHERE user_id = $1`, [
      ids.bobUser,
    ]);
    expect(bobNotes.map(n => n.content).join('\n')).toContain('PROBE_PRIVATE_RESPONSE_REFLECTION');
  });
});
