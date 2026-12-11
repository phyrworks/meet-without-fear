/**
 * work-k5fk.39: a participant's Stage 4 choices keep their history, and sharing is per row and never undone.
 *
 *   - proposal_choice is append-only: a revision stamps the current row replaced (REVISED) and adds a new current one;
 *     at most one current row per (proposal, participant);
 *   - the partner reads a participant's shared rows only — current and replaced — never a row that was not shared,
 *     so a private revision made before sharing stays private;
 *   - revising after sharing leaves the shared stance readable, marked replaced; the new one is private until shared
 *     again, and the partner sees the participant revising;
 *   - the share stamp is set once and never cleared; a stance is never rewritten (T-choice-append-only);
 *   - an agreement forms only from current, shared WILLING rows — the closure and T-agreement-parties both.
 *
 * Fixture STAGE4_REDESIGN_SHARED_SELECTIONS: both shared; both WILLING on "checkin", both NOT_WILLING on "pause".
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_SHARED_SELECTIONS
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Row = {
  id: string;
  decision: string;
  shared_at: Date | null;
  replaced_at: Date | null;
  replaced_reason: string | null;
};

describeTarget('Stage 4 choice history and per-row sharing (work-k5fk.39)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  const ada = { id: '', email: 'ada@e2e.test' };
  const bob = { id: '', email: 'bob@e2e.test' };
  const proposal: Record<string, string> = {};

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', `choice_hist_${process.pid}`);
    ids = await adaAndBob(run);
    ada.id = ids.adaUser;
    bob.id = ids.bobUser;
    http = await httpAs();
    for (const r of await run.sql<{ id: string; description: string }>(
      `SELECT id::text, description FROM proposal WHERE session_id = $1`,
      [ids.session],
    )) {
      if (r.description.startsWith('Try a Sunday')) proposal.checkin = r.id;
      else if (r.description.startsWith('Use a pause')) proposal.pause = r.id;
    }
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  /**
   * Set aside every need still open in `user`'s view ("leave for now"), so the share gate passes: the fixture leaves
   * one of Bob's needs uncovered, and an edit here can open more (as stage4-commitment-share does).
   */
  const declineOpenNeeds = async (user: { id: string; email: string }) => {
    const state = (await http(user, 'get', `/sessions/${ids.session}/stage4`)).body.data;
    for (const need of state.coverageAudit.open as Array<{ id: string }>) {
      expect((await http(user, 'post', `/sessions/${ids.session}/stage4/needs/${need.id}/decline`)).status).toBe(200);
    }
  };

  /** Bob's rows on a proposal as `who` reads them, as mwf_app (RLS), oldest first. */
  const bobRowsAs = (who: string, proposalId: string) =>
    run.as<Row>(
      'mwf_app',
      who,
      `SELECT id::text, decision::text, shared_at, replaced_at, replaced_reason::text
       FROM proposal_choice WHERE proposal_id = $1 AND user_id = $2 ORDER BY created_at, id`,
      [proposalId, ids.bobUser],
    );
  const allBobRows = (proposalId: string) =>
    run.sql<Row>(
      `SELECT id::text, decision::text, shared_at, replaced_at, replaced_reason::text
       FROM proposal_choice WHERE proposal_id = $1 AND user_id = $2 ORDER BY created_at, id`,
      [proposalId, ids.bobUser],
    );
  const select = (user: typeof bob, proposalId: string, decision: string) =>
    versionOf(run, proposalId).then(expectedVersion =>
      http(user, 'post', `/sessions/${ids.session}/stage4/proposals/${proposalId}/selection`, {
        decision,
        expectedVersion,
      }),
    );
  const stateOf = async (user: typeof ada) => {
    const res = await http(user, 'get', `/sessions/${ids.session}/stage4`);
    expect({ status: res.status, error: res.body?.error }).toEqual({ status: 200, error: undefined });
    return res.body.data;
  };
  const cardOf = (state: any, proposalId: string) =>
    state.inventory.sharedProposals.find((p: { id: string }) => p.id === proposalId);

  let sharedCheckin: Row;

  it('the fixture: every choice is shared and current', async () => {
    const rows = await allBobRows(proposal.checkin);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ decision: 'WILLING', replaced_at: null, replaced_reason: null });
    expect(rows[0].shared_at).not.toBeNull();
    sharedCheckin = rows[0];
  });

  it('re-sending the current stance writes nothing (it is not a revision)', async () => {
    expect((await select(bob, proposal.checkin, 'WILLING')).status).toBe(200);
    expect(await allBobRows(proposal.checkin)).toEqual([sharedCheckin]);
  });

  it('a revision after sharing keeps the shared stance as history and adds a private current one', async () => {
    expect((await select(bob, proposal.checkin, 'NOT_WILLING')).status).toBe(200);
    const rows = await allBobRows(proposal.checkin);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: sharedCheckin.id, decision: 'WILLING', replaced_reason: 'REVISED' });
    expect(rows[0].shared_at).toEqual(sharedCheckin.shared_at);
    expect(rows[0].replaced_at).not.toBeNull();
    expect(rows[1]).toMatchObject({ decision: 'NOT_WILLING', shared_at: null, replaced_at: null });

    // Bob reads both; Ada only the shared one, marked replaced — never his private new stance.
    expect((await bobRowsAs(ids.bobUser, proposal.checkin)).map(r => r.id)).toEqual(rows.map(r => r.id));
    expect(await bobRowsAs(ids.adaUser, proposal.checkin)).toEqual([rows[0]]);
  });

  it('Ada sees Bob revising: his earlier shared stance, marked changed, and no current one', async () => {
    const state = await stateOf(ada);
    expect(state.partnerSelectionStatus).toBe('REVISING');
    const card = cardOf(state, proposal.checkin);
    expect(card.partnerDecisionVisible).toBeUndefined();
    expect(card.partnerEarlierDecision).toMatchObject({ decision: 'WILLING', reason: 'REVISED' });
    expect(JSON.stringify(state)).not.toContain('"decision":"NOT_WILLING","reason"');
    expect(state.partnerSelections.map((s: { proposalId: string }) => s.proposalId)).not.toContain(proposal.checkin);
    // Bob's own view: revising, his new stance current.
    const mine = await stateOf(bob);
    expect(mine.mySelectionStatus).toBe('REVISING');
    expect(cardOf(mine, proposal.checkin).myDecision).toBe('NOT_WILLING');
  });

  it('no shared agreement while Bob revises: the closure refuses, and so does T-agreement-parties', async () => {
    // Bob back to WILLING, privately: current WILLING for both — but Bob's is not shared.
    expect((await select(bob, proposal.checkin, 'WILLING')).status).toBe(200);
    const close = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, { kind: 'SHARED_AGREEMENT' });
    expect(close.status).toBe(400);
    expect(close.body.error.message).toMatch(/Both partners must submit/);

    const { getWorkerPrisma } = await import('../../lib/prisma');
    const { withSessionScope } = await import('../../lib/request-context');
    const store = await import('../stage4-store');
    await expect(
      withSessionScope(ids.session, () =>
        getWorkerPrisma().$transaction(tx =>
          store.insertAgreementsTx(tx, {
            sessionId: ids.session,
            actorUserId: ids.adaUser,
            partyUserIds: [ids.adaUser, ids.bobUser],
            agreements: [{ proposalId: proposal.checkin, type: 'MICRO_EXPERIMENT', followUpAt: null }],
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(store.ProposalNotConvertibleError);
    expect(await run.sql(`SELECT id FROM agreement`)).toEqual([]);
  });

  it('a private revision made before sharing stays private once he shares', async () => {
    // pause: shared NOT_WILLING → WILLING (private) → NOT_WILLING (private), then share.
    expect((await select(bob, proposal.pause, 'WILLING')).status).toBe(200);
    expect((await select(bob, proposal.pause, 'NOT_WILLING')).status).toBe(200);
    await declineOpenNeeds(bob);
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/share-selections`, {})).status).toBe(200);

    const rows = await allBobRows(proposal.pause);
    expect(rows.map(r => [r.decision, r.replaced_reason, r.shared_at !== null])).toEqual([
      ['NOT_WILLING', 'REVISED', true],
      ['WILLING', 'REVISED', false],
      ['NOT_WILLING', null, true],
    ]);
    // Ada reads the two shared rows, never the private middle one.
    expect((await bobRowsAs(ids.adaUser, proposal.pause)).map(r => r.id)).toEqual([rows[0].id, rows[2].id]);
  });

  it('sharing again shares the new rows and keeps the first stamp on the old; Ada sees Bob submitted', async () => {
    const rows = await allBobRows(proposal.checkin);
    expect(rows[0]).toMatchObject({ id: sharedCheckin.id, shared_at: sharedCheckin.shared_at });
    expect(rows.at(-1)).toMatchObject({ decision: 'WILLING', replaced_at: null });
    expect(rows.at(-1)!.shared_at).not.toBeNull();
    // The private NOT_WILLING in between was replaced before the share: never shared.
    expect(rows[1]).toMatchObject({ decision: 'NOT_WILLING', shared_at: null, replaced_reason: 'REVISED' });

    const state = await stateOf(ada);
    expect(state.partnerSelectionStatus).toBe('SUBMITTED');
    const card = cardOf(state, proposal.checkin);
    expect(card.partnerDecisionVisible).toBe('WILLING');
    expect(card.partnerEarlierDecision).toBeUndefined();
  });

  it('a stance is never rewritten, a share never cleared, and one row per proposal and participant is current', async () => {
    const [current] = (await allBobRows(proposal.checkin)).slice(-1);
    // The app holds no write on the table at all: choices go through app.choice_set / app.choices_share.
    await expect(
      run.as('mwf_app', ids.bobUser, `UPDATE proposal_choice SET shared_at = NULL WHERE id = $1`, [current.id]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      run.as(
        'mwf_app',
        ids.bobUser,
        `INSERT INTO proposal_choice (proposal_id, session_id, user_id, decision) VALUES ($1, $2, $3, 'WILLING')`,
        [proposal.checkin, ids.session, ids.bobUser],
      ),
    ).rejects.toThrow(/permission denied/);
    // Behind the grants, for every writer: T-choice-append-only and sql_choice_one_current.
    await expect(run.sql(`UPDATE proposal_choice SET shared_at = NULL WHERE id = $1`, [current.id])).rejects.toThrow(
      /a shared choice stays shared/,
    );
    await expect(
      run.sql(`UPDATE proposal_choice SET decision = 'NOT_WILLING' WHERE id = $1`, [current.id]),
    ).rejects.toThrow(/a choice is never rewritten/);
    await expect(
      run.sql(`UPDATE proposal_choice SET replaced_at = NULL, replaced_reason = NULL WHERE id = $1`, [
        sharedCheckin.id,
      ]),
    ).rejects.toThrow(/a replaced choice stays replaced/);
    const [privateReplaced] = (await allBobRows(proposal.pause)).filter(r => r.shared_at === null);
    await expect(
      run.sql(`UPDATE proposal_choice SET shared_at = now() WHERE id = $1`, [privateReplaced.id]),
    ).rejects.toThrow(/a replaced choice is never shared/);
    await expect(
      run.sql(
        `INSERT INTO proposal_choice (proposal_id, session_id, user_id, decision) VALUES ($1, $2, $3, 'WILLING')`,
        [proposal.checkin, ids.session, ids.bobUser],
      ),
    ).rejects.toThrow(/sql_choice_one_current/);
  });

  // F4: a choice names the version of the text its chooser saw; another version is refused and writes nothing.
  it('a choice on a version its chooser did not see is refused with 409 and writes nothing', async () => {
    const before = await allBobRows(proposal.pause);
    const version = await versionOf(run, proposal.pause);
    const stale = await http(bob, 'post', `/sessions/${ids.session}/stage4/proposals/${proposal.pause}/selection`, {
      decision: 'WILLING',
      expectedVersion: version + 1,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toBe('This proposal changed; review it and choose again');
    const batch = await http(bob, 'post', `/sessions/${ids.session}/stage4/selections`, {
      selections: [
        {
          proposalId: proposal.checkin,
          decision: 'NOT_WILLING',
          expectedVersion: await versionOf(run, proposal.checkin),
        },
        { proposalId: proposal.pause, decision: 'WILLING', expectedVersion: version + 1 },
      ],
    });
    expect(batch.status).toBe(409);
    expect(await allBobRows(proposal.pause)).toEqual(before);
    // the batch is one transaction: the fresh first selection was not written either
    expect((await allBobRows(proposal.checkin)).at(-1)).toMatchObject({ decision: 'WILLING', replaced_at: null });
  });

  // F7: the stamps are clock_timestamp(), so a share in a transaction that started before a later-started one
  // committed a choice does not stamp that choice as shared before it was made (the CHECK would abort the share).
  it('a share in an older transaction stamps a choice committed after it began, without breaking the CHECKs', async () => {
    const { Client } = await import('pg');
    const { appUrlFor } = await import('./target-roles');
    const early = new Client({ connectionString: appUrlFor(run.fx.target, run.fx.database) });
    await early.connect();
    try {
      await early.query('BEGIN');
      await early.query("SELECT set_config('app.current_user_id', $1, true)", [ids.bobUser]);
      await early.query('SELECT now()'); // the transaction's start is fixed here
      await new Promise(r => setTimeout(r, 20));
      // committed meanwhile, by a transaction that started later
      expect((await select(bob, proposal.pause, 'WILLING')).status).toBe(200);
      const stamped = await early.query(`SELECT id FROM app.choices_share($1) AS id`, [ids.session]);
      await early.query('COMMIT');
      expect(stamped.rows.length).toBeGreaterThan(0);
    } finally {
      await early.end();
    }
    const [row] = (await allBobRows(proposal.pause)).slice(-1);
    expect(row.shared_at).not.toBeNull();
  });

  // F3: a shared proposal made after a participant's last share holds them "not submitted" until they share a stance
  // on it — for the partner's view and the closure alike (both facts are the partner's to see). A proposal is a
  // private draft until its creator shares it (H3, work-3q76; POST /strategies is retired, Q5), so the clock starts at
  // the share, not at the draft.
  it('a shared proposal added after both shared holds both in REVISING, and the closure waits, until each shares on it', async () => {
    const ctx = await import('../../lib/request-context');
    const capture = await import('../stage4-capture.service');
    const description = 'Swap one evening chore each week for a month';
    const result = await ctx.runWithContext(
      { turnId: 't', requestId: 'r', startTime: Date.now(), userId: ada.id },
      () =>
        capture.captureStage4Turn({
          sessionId: ids.session,
          userId: ada.id,
          messageId: '019a0000-0000-7000-8000-0000000000ef',
          userMessage: 'ok',
          aiResponse: 'Noted.',
          structuredProposals: [
            {
              action: 'ADD',
              classification: 'PROPOSAL',
              description,
              kind: 'SHARED_PROPOSAL',
              needsAddressed: ['Partnership'],
            },
          ] as never,
        }),
    );
    expect(result.appliedOperationCount).toBe(1);
    const [{ id: fresh }] = await run.sql<{ id: string }>(
      `SELECT id::text FROM proposal WHERE session_id = $1 AND created_by_user_id = $2 AND source = 'AI_CAPTURED'`,
      [ids.session, ada.id],
    );
    // Ada's draft holds nobody: Bob cannot see it, and nothing about the stances moves.
    expect((await stateOf(ada)).partnerSelectionStatus).toBe('SUBMITTED');
    expect((await stateOf(bob)).partnerSelectionStatus).toBe('SUBMITTED');
    const shared = await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${fresh}/share`, {});
    expect(shared.status).toBe(200);
    expect((await stateOf(ada)).partnerSelectionStatus).toBe('REVISING');
    expect((await stateOf(bob)).partnerSelectionStatus).toBe('REVISING');
    const refused = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, { kind: 'SHARED_AGREEMENT' });
    expect(refused.status).toBe(400);
    // Bob's private stance on it changes nothing for Ada …
    expect((await select(bob, fresh, 'NOT_WILLING')).status).toBe(200);
    expect((await stateOf(ada)).partnerSelectionStatus).toBe('REVISING');
    // … his shared one does; then Ada shares hers.
    for (const user of [bob, ada]) {
      if (user === ada) expect((await select(ada, fresh, 'NOT_WILLING')).status).toBe(200);
      await declineOpenNeeds(user);
      expect((await http(user, 'post', `/sessions/${ids.session}/stage4/share-selections`, {})).status).toBe(200);
    }
    expect((await stateOf(ada)).partnerSelectionStatus).toBe('SUBMITTED');
    expect((await stateOf(bob)).partnerSelectionStatus).toBe('SUBMITTED');
  });

  // F11: the conversion locks the proposal in the worker's transaction and copies the agreement's text from that
  // locked row; a proposal no longer ACTIVE / REVISED, or a party no longer currently and visibly WILLING, is refused
  // there (no conversion from text read earlier).
  it('insertAgreementsTx converts only a locked live proposal, with its text as locked, and refuses a removed one', async () => {
    const { getWorkerPrisma } = await import('../../lib/prisma');
    const { withSessionScope } = await import('../../lib/request-context');
    const store = await import('../stage4-store');
    const convert = (proposalId: string) =>
      withSessionScope(ids.session, () =>
        getWorkerPrisma().$transaction(tx =>
          store.insertAgreementsTx(tx, {
            sessionId: ids.session,
            actorUserId: ids.adaUser,
            partyUserIds: [ids.adaUser, ids.bobUser],
            agreements: [{ proposalId, type: 'MICRO_EXPERIMENT', followUpAt: null }],
          }),
        ),
      );
    // pause: removed after the closure would have read it
    await run.sql(`UPDATE proposal SET status = 'REMOVED', removed_at = now() WHERE id = $1`, [proposal.pause]);
    await expect(convert(proposal.pause)).rejects.toBeInstanceOf(store.ProposalNotConvertibleError);
    await run.sql(`UPDATE proposal SET status = 'ACTIVE', removed_at = NULL WHERE id = $1`, [proposal.pause]);
    // pause is live, but the parties are not both WILLING on it: refused under the lock, before the commit trigger
    await expect(convert(proposal.pause)).rejects.toBeInstanceOf(store.ProposalNotConvertibleError);
    expect(await run.sql(`SELECT id FROM agreement`)).toEqual([]);
    expect(await run.sql(`SELECT status::text AS status FROM proposal WHERE id = $1`, [proposal.pause])).toEqual([
      { status: 'ACTIVE' },
    ]);
  });

  it('with both current shared WILLING, the closure forms the agreement', async () => {
    const close = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, { kind: 'SHARED_AGREEMENT' });
    expect(close.status).toBe(200);
    expect(close.body.data.outcome.agreements).toHaveLength(1);
    expect(await run.sql(`SELECT proposal_id::text FROM agreement`)).toEqual([{ proposal_id: proposal.checkin }]);
  });
});
