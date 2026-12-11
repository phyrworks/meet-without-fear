/**
 * H3 (work-3q76; owner decisions 2026-12-10): a Stage 4 proposal of either kind is private to its creator until
 * its creator shares it (app.proposal_share), and the database holds that line — not the app. Plan refusal tests
 * R1–R5, R7, R12 and R13 at the SQL layer, as mwf_app / mwf_ai with the identity bound. Review round 1 adds R1-2
 * (only the creator writes need links and unresolved labels), R1-6 (only the creator changes a status) and R1-4 (a
 * revision's created_at is the database's clock). Round 2 adds R2-1 (what a proposal addresses is frozen at the share,
 * for its creator too), R2-2 (the revision boundary is strict) and R2-4 (a removed proposal is its creator's alone).
 *
 * STAGE4_REDESIGN_INVENTORY: Ada's shared "Sunday check-in", Bob's shared "pause phrase", Ada's private commitment,
 * Bob's removed "spreadsheet"; nobody has shared a stance yet.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type RunRole, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Stage 4 proposals are private until their creator shares them (H3, SQL layer)', () => {
  let run: TargetRun;
  let session: string;
  let ada: string;
  let bob: string;
  let checkin: string; // Ada's shared proposal
  let pause: string; // Bob's shared proposal
  let partnershipNeed: string; // Ada's need "Partnership", covered by the check-in

  const as = <T extends Record<string, unknown>>(role: RunRole, user: string, text: string, params: unknown[] = []) =>
    run.as<T>(role, user, text, params, role === 'mwf_ai' || role === 'mwf_worker' ? session : null);
  /** The SQLSTATE a statement fails with (or 'ok'). */
  const code = async (role: RunRole, user: string, text: string, params: unknown[] = []): Promise<string> => {
    try {
      await as(role, user, text, params);
      return 'ok';
    } catch (e) {
      return (e as { code?: string }).code ?? String(e);
    }
  };
  const count = async (user: string, table: string, where: string, params: unknown[]) =>
    Number(
      (await as<{ n: string }>('mwf_app', user, `SELECT count(*) AS n FROM ${table} WHERE ${where}`, params))[0].n,
    );

  /** A SHARED_PROPOSAL Ada drafts as mwf_app, with a need link and a CREATED revision carrying a chat quote. */
  const adaDrafts = async (description: string): Promise<string> => {
    const [{ id }] = await as<{ id: string }>(
      'mwf_app',
      ada,
      `INSERT INTO proposal (session_id, created_by_user_id, kind, description)
       VALUES ($1, $2, 'SHARED_PROPOSAL', $3) RETURNING id::text`,
      [session, ada, description],
    );
    await as('mwf_app', ada, `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`, [
      id,
      partnershipNeed,
      session,
    ]);
    await as(
      'mwf_app',
      ada,
      `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after)
       VALUES ($1, $2, $3, 'CREATED', $4::jsonb)`,
      [id, session, ada, JSON.stringify({ description, capturedQuote: 'PROBE_ADA_PRIVATE_CHAT_LINE' })],
    );
    return id;
  };
  const coveringIdsFor = async (user: string, needId: string) =>
    (
      await as<{ ids: string[] }>(
        'mwf_app',
        user,
        `SELECT covering_proposal_ids::text[] AS ids FROM v_need_coverage WHERE need_id = $1`,
        [needId],
      )
    )[0]?.ids ?? [];
  const willingIdsFor = async (user: string, needId: string) =>
    (
      await as<{ ids: string[] }>(
        'mwf_app',
        user,
        `SELECT willing_user_ids::text[] AS ids FROM v_need_coverage WHERE need_id = $1`,
        [needId],
      )
    )[0]?.ids ?? [];

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `h3_sql_${process.pid}`);
    const ids = await adaAndBob(run);
    session = ids.session;
    ada = ids.adaUser;
    bob = ids.bobUser;
    const byText = async (like: string) =>
      (
        await run.sql<{ id: string }>(`SELECT id::text FROM proposal WHERE session_id = $1 AND description LIKE $2`, [
          session,
          like,
        ])
      )[0].id;
    checkin = await byText('Try a Sunday%');
    pause = await byText('Use a pause phrase%');
    [{ id: partnershipNeed }] = await run.sql<{ id: string }>(
      `SELECT ns.need_id::text AS id FROM need_share ns WHERE ns.session_id = $1 AND ns.shared_text = 'Carrying the load as a team'`,
      [session],
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('R1: Ada’s unshared SHARED_PROPOSAL, its need links and its revisions are invisible to Bob', async () => {
    const draft = await adaDrafts('PROBE_R1 Ada drafts a shared walk');
    expect(await count(ada, 'proposal', 'id = $1', [draft])).toBe(1);
    expect(await count(bob, 'proposal', 'id = $1', [draft])).toBe(0);
    expect(await count(bob, 'proposal_need', 'proposal_id = $1', [draft])).toBe(0);
    expect(await count(bob, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(0);
    expect(await coveringIdsFor(ada, partnershipNeed)).toContain(draft);
    expect(await coveringIdsFor(bob, partnershipNeed)).not.toContain(draft);
  });

  it('R2: Bob writes nothing of Ada’s unshared draft: no update, no need link added or deleted, no revision', async () => {
    const draft = await adaDrafts('PROBE_R2 Ada drafts a shared dinner');
    expect(
      await as('mwf_app', bob, `UPDATE proposal SET description = 'PROBE_BOB_WROTE' RETURNING id::text`),
    ).not.toContainEqual({ id: draft });
    expect(
      await as('mwf_app', bob, `DELETE FROM proposal_need WHERE proposal_id = $1 RETURNING need_id`, [draft]),
    ).toEqual([]);
    const [{ id: support }] = await run.sql<{ id: string }>(
      `SELECT need_id::text AS id FROM need_share WHERE session_id = $1 AND shared_text = 'Having backup when things pile up'`,
      [session],
    );
    expect(
      await code('mwf_app', bob, `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`, [
        draft,
        support,
        session,
      ]),
    ).toBe('42501');
    expect(
      await code(
        'mwf_app',
        bob,
        `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action) VALUES ($1, $2, $3, 'REVISED')`,
        [draft, session, bob],
      ),
    ).toBe('42501');
    const [row] = await run.sql<{ description: string; links: string }>(
      `SELECT description, (SELECT count(*) FROM proposal_need WHERE proposal_id = p.id)::text AS links
       FROM proposal p WHERE id = $1`,
      [draft],
    );
    expect(row).toEqual({ description: 'PROBE_R2 Ada drafts a shared dinner', links: '1' });
  });

  it('R3: Bob cannot take a stance on Ada’s unshared draft (app.choice_set answers "not found")', async () => {
    const draft = await adaDrafts('PROBE_R3 Ada drafts a shared morning');
    expect(
      await code('mwf_app', bob, `SELECT app.choice_set($1, 'WILLING', NULL, $2)`, [
        draft,
        await versionOf(run, draft),
      ]),
    ).toBe('P0002');
    // Its creator may: her own private stance on her own draft.
    expect(
      await code('mwf_app', ada, `SELECT app.choice_set($1, 'WILLING', NULL, $2)`, [
        draft,
        await versionOf(run, draft),
      ]),
    ).toBe('ok');
  });

  it('R5: only the creator shares a proposal of either kind, once; never a removed one; mwf_app never writes shared_at', async () => {
    const draft = await adaDrafts('PROBE_R5 Ada drafts a shared errand');
    expect(await code('mwf_app', bob, `SELECT app.proposal_share($1)`, [draft])).toBe('P0002');
    expect(await code('mwf_app', ada, `UPDATE proposal SET shared_at = now() WHERE id = $1`, [draft])).toBe('42501');
    expect(await as('mwf_app', ada, `SELECT app.proposal_share($1) AS stamped`, [draft])).toEqual([{ stamped: true }]);
    expect(await as('mwf_app', ada, `SELECT app.proposal_share($1) AS stamped`, [draft])).toEqual([{ stamped: false }]);
    expect(await count(bob, 'proposal', 'id = $1', [draft])).toBe(1);
    const [{ id: removed }] = await run.sql<{ id: string }>(
      `INSERT INTO proposal (session_id, created_by_user_id, kind, status, description, removed_at, removed_by_user_id)
       VALUES ($1, $2, 'SHARED_PROPOSAL', 'REMOVED', 'PROBE_R5_REMOVED', now(), $2) RETURNING id::text`,
      [session, ada],
    );
    expect(await code('mwf_app', ada, `SELECT app.proposal_share($1)`, [removed])).toBe('23514');
    expect(await count(bob, 'proposal', 'id = $1', [removed])).toBe(0);
  });

  it('R4: once shared, Bob reads the current text but no revision made before the share and no captured quote', async () => {
    const draft = await adaDrafts('PROBE_R4 first wording');
    await as('mwf_app', ada, `UPDATE proposal SET description = 'PROBE_R4 current wording' WHERE id = $1`, [draft]);
    await as(
      'mwf_app',
      ada,
      `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, before, after)
       VALUES ($1, $2, $3, 'REVISED', $4::jsonb, $5::jsonb)`,
      [
        draft,
        session,
        ada,
        JSON.stringify({ description: 'PROBE_R4 first wording' }),
        JSON.stringify({ description: 'PROBE_R4 current wording' }),
      ],
    );
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [draft]);
    expect(await as('mwf_app', bob, `SELECT description FROM proposal WHERE id = $1`, [draft])).toEqual([
      { description: 'PROBE_R4 current wording' },
    ]);
    expect(await count(bob, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(0);
    // A refinement after the share is both members' to read (Q2: either may refine a shared proposal).
    await as(
      'mwf_app',
      bob,
      `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after)
       VALUES ($1, $2, $3, 'SUBCHAT_REFINED', $4::jsonb)`,
      [draft, session, bob, JSON.stringify({ description: 'PROBE_R4 refined after share' })],
    );
    const bobReads = await as<{ action: string; after: unknown }>(
      'mwf_app',
      bob,
      `SELECT action::text AS action, after FROM proposal_revision WHERE proposal_id = $1`,
      [draft],
    );
    expect(bobReads.map(r => r.action)).toEqual(['SUBCHAT_REFINED']);
    expect(JSON.stringify(bobReads)).not.toContain('PROBE_ADA_PRIVATE_CHAT_LINE');
    expect(JSON.stringify(bobReads)).not.toContain('first wording');
    expect(await count(ada, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(3);
  });

  it('R7: Bob reads no stance of Ada’s, nor her willingness in coverage, until he has shared one of his own (APIB-3)', async () => {
    await as('mwf_app', ada, `SELECT app.choice_set($1, 'WILLING', NULL, $2)`, [
      checkin,
      await versionOf(run, checkin),
    ]);
    const stamped = await as<{ id: string }>('mwf_app', ada, `SELECT id::text FROM app.choices_share($1) AS id`, [
      session,
    ]);
    expect(stamped.length).toBeGreaterThan(0);
    expect(await count(bob, 'proposal_choice', 'user_id = $1', [ada])).toBe(0);
    expect(await willingIdsFor(bob, partnershipNeed)).not.toContain(ada);
    expect(await willingIdsFor(ada, partnershipNeed)).toContain(ada);

    await as('mwf_app', bob, `SELECT app.choice_set($1, 'NOT_WILLING', NULL, $2)`, [
      pause,
      await versionOf(run, pause),
    ]);
    // A stance he has not shared does not open Ada's.
    expect(await count(bob, 'proposal_choice', 'user_id = $1', [ada])).toBe(0);
    await as('mwf_app', bob, `SELECT app.choices_share($1)`, [session]);
    expect(await count(bob, 'proposal_choice', 'user_id = $1 AND proposal_id = $2', [ada, checkin])).toBe(1);
    expect(await willingIdsFor(bob, partnershipNeed)).toContain(ada);
  });

  it('R6 (SQL): sharing stances stamps none on an unshared proposal; once it is shared, Bob reads none until Ada shares again', async () => {
    const draft = await adaDrafts('PROBE_R6 Ada drafts a shared garden');
    await as('mwf_app', ada, `SELECT app.choice_set($1, 'WILLING', NULL, $2)`, [draft, await versionOf(run, draft)]);
    const [{ id: draftChoice }] = await run.sql<{ id: string }>(
      `SELECT id::text FROM proposal_choice WHERE proposal_id = $1 AND user_id = $2 AND replaced_at IS NULL`,
      [draft, ada],
    );
    const stamped = (
      await as<{ id: string }>('mwf_app', ada, `SELECT id::text FROM app.choices_share($1) AS id`, [session])
    ).map(r => r.id);
    expect(stamped).not.toContain(draftChoice);
    expect(await run.sql(`SELECT shared_at FROM proposal_choice WHERE id = $1`, [draftChoice])).toEqual([
      { shared_at: null },
    ]);
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [draft]);
    expect(await count(bob, 'proposal', 'id = $1', [draft])).toBe(1);
    expect(await count(bob, 'proposal_choice', 'proposal_id = $1 AND user_id = $2', [draft, ada])).toBe(0);
    // Sharing again (now that the proposal is shared) releases it.
    expect(
      (await as<{ id: string }>('mwf_app', ada, `SELECT id::text FROM app.choices_share($1) AS id`, [session])).map(
        r => r.id,
      ),
    ).toEqual([draftChoice]);
    expect(await count(bob, 'proposal_choice', 'proposal_id = $1 AND user_id = $2', [draft, ada])).toBe(1);
  });

  it('R12: the creator never changes; the kind changes only by the creator while unshared; only the creator removes or restores (Q2)', async () => {
    const reassign = `UPDATE proposal SET created_by_user_id = $2 WHERE id = $1`;
    expect(await code('mwf_app', ada, reassign, [checkin, bob])).toBe('42501');
    // Bob cannot take Ada's shared proposal over as his own commitment (was allowed: work-k5fk.10.9).
    expect(
      await code(
        'mwf_app',
        bob,
        `UPDATE proposal SET kind = 'INDIVIDUAL_COMMITMENT', created_by_user_id = $2 WHERE id = $1`,
        [checkin, bob],
      ),
    ).toBe('42501');
    // Once shared, not even its creator changes its kind.
    expect(
      await code('mwf_app', ada, `UPDATE proposal SET kind = 'INDIVIDUAL_COMMITMENT' WHERE id = $1`, [checkin]),
    ).toBe('42501');
    // While unshared, its creator may.
    const draft = await adaDrafts('PROBE_R12 Ada drafts a shared plan');
    expect(
      await code('mwf_app', ada, `UPDATE proposal SET kind = 'INDIVIDUAL_COMMITMENT' WHERE id = $1`, [draft]),
    ).toBe('ok');
    // Q2: Bob may refine Ada's shared proposal, but not remove it; Ada may remove and restore it.
    expect(
      await as(
        'mwf_app',
        bob,
        `UPDATE proposal SET duration = 'PROBE_R12 three weeks' WHERE id = $1 RETURNING id::text`,
        [checkin],
      ),
    ).toEqual([{ id: checkin }]);
    const remove = `UPDATE proposal SET status = 'REMOVED', removed_at = now(), removed_by_user_id = $2 WHERE id = $1`;
    expect(await code('mwf_app', bob, remove, [checkin, bob])).toBe('42501');
    expect(await code('mwf_app', ada, remove, [checkin, ada])).toBe('ok');
    const restore = `UPDATE proposal SET status = 'ACTIVE', removed_at = NULL, removed_by_user_id = NULL WHERE id = $1`;
    // Once removed, it is not Bob's to write at all (review R2-4: proposal app_update matches no removed proposal of
    // another's), so his restore matches nothing — before, t_proposal_app_moves refused it (42501).
    expect(await as('mwf_app', bob, `${restore} RETURNING id`, [checkin])).toEqual([]);
    expect(await run.sql(`SELECT status::text AS status FROM proposal WHERE id = $1`, [checkin])).toEqual([
      { status: 'REMOVED' },
    ]);
    expect(await code('mwf_app', ada, restore, [checkin])).toBe('ok');
  });

  // Review round 1 (2026-12-10), R1-2 option (b) and R1-6: either member refines a shared proposal's TEXT (Q2), but
  // only its creator changes what it addresses (its need links, its unresolved labels) or its status.
  it('R1-2: Bob adds no need link to Ada’s shared proposal, deletes none, and writes none of its unresolved labels', async () => {
    const shared = await adaDrafts('PROBE_R1_2 Ada shares a weekly walk');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [shared]);
    const [{ id: support }] = await run.sql<{ id: string }>(
      `SELECT need_id::text AS id FROM need_share WHERE session_id = $1 AND shared_text = 'Having backup when things pile up'`,
      [session],
    );
    const links = () =>
      run.sql<{ need: string }>(`SELECT need_id::text AS need FROM proposal_need WHERE proposal_id = $1 ORDER BY 1`, [
        shared,
      ]);
    const before = await links();
    expect(before).toEqual([{ need: partnershipNeed }]);
    expect(
      await code('mwf_app', bob, `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`, [
        shared,
        support,
        session,
      ]),
    ).toBe('42501');
    expect(
      await as('mwf_app', bob, `DELETE FROM proposal_need WHERE proposal_id = $1 RETURNING need_id`, [shared]),
    ).toEqual([]);
    expect(
      await code(
        'mwf_app',
        bob,
        `UPDATE proposal SET unresolved_need_labels = ARRAY['PROBE_BOB_LABEL'] WHERE id = $1`,
        [shared],
      ),
    ).toBe('42501');
    expect(await links()).toEqual(before);
    expect(await run.sql(`SELECT unresolved_need_labels FROM proposal WHERE id = $1`, [shared])).toEqual([
      { unresolved_need_labels: [] },
    ]);
  });

  // Review round 2, R2-1: what a proposal addresses is frozen once it is shared, for everyone, its creator included —
  // links are not substance, so a relink would re-point it while the partner's stance stood. While it is a draft, its
  // creator relinks it freely.
  it('R2-1: once shared, not even its creator adds or deletes a need link or writes its unresolved labels', async () => {
    const [{ id: support }] = await run.sql<{ id: string }>(
      `SELECT need_id::text AS id FROM need_share WHERE session_id = $1 AND shared_text = 'Having backup when things pile up'`,
      [session],
    );
    const link = `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`;
    const unlink = `DELETE FROM proposal_need WHERE proposal_id = $1 RETURNING need_id`;
    const label = `UPDATE proposal SET unresolved_need_labels = ARRAY['PROBE_ADA_LABEL'] WHERE id = $1`;
    const linksOf = (id: string) =>
      run.sql<{ need: string }>(`SELECT need_id::text AS need FROM proposal_need WHERE proposal_id = $1 ORDER BY 1`, [
        id,
      ]);

    // A draft: hers to relink.
    const draft = await adaDrafts('PROBE_R2_1 Ada drafts a Saturday brunch');
    expect(await code('mwf_app', ada, link, [draft, support, session])).toBe('ok');
    expect(await code('mwf_app', ada, label, [draft])).toBe('ok');
    expect((await as('mwf_app', ada, unlink, [draft])).length).toBe(2);

    // Shared: frozen, for her too.
    const shared = await adaDrafts('PROBE_R2_1 Ada shares a Sunday brunch');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [shared]);
    const before = await linksOf(shared);
    expect(before).toEqual([{ need: partnershipNeed }]);
    expect(await code('mwf_app', ada, link, [shared, support, session])).toBe('42501');
    expect(await as('mwf_app', ada, unlink, [shared])).toEqual([]);
    expect(await code('mwf_app', ada, label, [shared])).toBe('42501');
    expect(await linksOf(shared)).toEqual(before);
    expect(await run.sql(`SELECT unresolved_need_labels FROM proposal WHERE id = $1`, [shared])).toEqual([
      { unresolved_need_labels: [] },
    ]);
    // Its wording stays hers to refine.
    expect(
      await code('mwf_app', ada, `UPDATE proposal SET duration = 'PROBE_R2_1 one month' WHERE id = $1`, [shared]),
    ).toBe('ok');
  });

  // Review round 2, R2-4: a removed proposal is its creator's alone to write — the partner neither rewords it (it
  // would come back, at her restore, in his words) nor rewrites when it was removed; and its removal time moves only
  // with a removal or a restore, for anyone.
  it('R2-4: Bob writes nothing of Ada’s removed shared proposal; removed_at moves only with a removal or restore', async () => {
    const shared = await adaDrafts('PROBE_R2_4 Ada shares a Friday film night');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [shared]);
    expect(
      await code(
        'mwf_app',
        ada,
        `UPDATE proposal SET status = 'REMOVED', removed_at = now(), removed_by_user_id = $2 WHERE id = $1`,
        [shared, ada],
      ),
    ).toBe('ok');
    const state = () =>
      run.sql(`SELECT description, duration, status::text AS status, removed_at FROM proposal WHERE id = $1`, [shared]);
    const before = await state();
    expect(
      await as('mwf_app', bob, `UPDATE proposal SET description = 'PROBE_R2_4_BOB' WHERE id = $1 RETURNING id`, [
        shared,
      ]),
    ).toEqual([]);
    expect(
      await as(
        'mwf_app',
        bob,
        `UPDATE proposal SET removed_at = removed_at - interval '1 day' WHERE id = $1 RETURNING id`,
        [shared],
      ),
    ).toEqual([]);
    // Not even its creator rewrites when it was removed, short of a restore.
    expect(
      await code('mwf_app', ada, `UPDATE proposal SET removed_at = removed_at - interval '1 day' WHERE id = $1`, [
        shared,
      ]),
    ).toBe('42501');
    expect(await state()).toEqual(before);
    // She still refines it while removed, and restores it.
    expect(
      await code('mwf_app', ada, `UPDATE proposal SET duration = 'PROBE_R2_4 two weeks' WHERE id = $1`, [shared]),
    ).toBe('ok');
    expect(
      await code(
        'mwf_app',
        ada,
        `UPDATE proposal SET status = 'ACTIVE', removed_at = NULL, removed_by_user_id = NULL WHERE id = $1`,
        [shared],
      ),
    ).toBe('ok');
  });

  // Review round 2 follow-up (R2-4 one level out, and R1-9c): proposal_revision app_insert holds a non-creator to what
  // the sub-chat refine writes — SUBCHAT_REFINED, no before, no reason — and never on a removed proposal, the same
  // line proposal app_update holds. Bob could otherwise append REMOVED / RESTORED / CONVERTED history to Ada's
  // proposal, or a before of his own wording, and, while she had removed it, a refinement of text she never saw.
  it('R2-4b: Bob appends only a sub-chat refinement to Ada’s shared proposal, and none while she has removed it', async () => {
    const shared = await adaDrafts('PROBE_R2_4B Ada shares a Saturday swim');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [shared]);
    const revise = (user: string, action: string, extra: { before?: object; reason?: string } = {}) =>
      code(
        'mwf_app',
        user,
        `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, before, after, reason)
         VALUES ($1, $2, $3, $4::revision_action, $5::jsonb, $6::jsonb, $7::proposal_revision_reason)`,
        [
          shared,
          session,
          user,
          action,
          extra.before ? JSON.stringify(extra.before) : null,
          JSON.stringify({ description: 'PROBE_R2_4B refined', duration: null, measureOfSuccess: null }),
          extra.reason ?? null,
        ],
      );
    expect(await revise(bob, 'SUBCHAT_REFINED')).toBe('ok');
    for (const action of ['CREATED', 'REVISED', 'REMOVED', 'RESTORED', 'CONVERTED', 'CAPTURE_SKIPPED', 'COVERED']) {
      expect({ action, code: await revise(bob, action) }).toEqual({ action, code: '42501' });
    }
    expect(await revise(bob, 'SUBCHAT_REFINED', { before: { description: 'PROBE_R2_4B_BOB_BEFORE' } })).toBe('42501');
    expect(await revise(bob, 'SUBCHAT_REFINED', { reason: 'MUTUAL_CLOSURE' })).toBe('42501');

    expect(
      await code(
        'mwf_app',
        ada,
        `UPDATE proposal SET status = 'REMOVED', removed_at = now(), removed_by_user_id = $2 WHERE id = $1`,
        [shared, ada],
      ),
    ).toBe('ok');
    expect(await revise(bob, 'SUBCHAT_REFINED')).toBe('42501');
    // Its creator still writes its history while it is removed (her refinement, her restore).
    expect(await revise(ada, 'SUBCHAT_REFINED')).toBe('ok');
    expect(
      await run.sql(
        `SELECT actor_user_id::text AS actor, action::text AS action FROM proposal_revision
         WHERE proposal_id = $1 AND action <> 'CREATED' ORDER BY created_at`,
        [shared],
      ),
    ).toEqual([
      { actor: bob, action: 'SUBCHAT_REFINED' },
      { actor: ada, action: 'SUBCHAT_REFINED' },
    ]);

    // Nor on one converted to an agreement (proposal app_update refuses its refinement too). Set up as the owner.
    const agreed = await adaDrafts('PROBE_R2_4B Ada shares a Sunday market');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [agreed]);
    await run.sql(`UPDATE proposal SET status = 'CONVERTED_TO_AGREEMENT' WHERE id = $1`, [agreed]);
    expect(
      await code(
        'mwf_app',
        bob,
        `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after)
         VALUES ($1, $2, $3, 'SUBCHAT_REFINED', $4::jsonb)`,
        [agreed, session, bob, JSON.stringify({ description: 'PROBE_R2_4B_AGREED' })],
      ),
    ).toBe('42501');
  });

  it('R1-6: Bob changes no status of Ada’s shared proposal (REVISED would hide it from both screens)', async () => {
    expect(await code('mwf_app', bob, `UPDATE proposal SET status = 'REVISED' WHERE id = $1`, [checkin])).toBe('42501');
    expect(await run.sql(`SELECT status::text AS status FROM proposal WHERE id = $1`, [checkin])).toEqual([
      { status: 'ACTIVE' },
    ]);
    // A refinement of its text, which leaves the status as it is, stays his (Q2).
    expect(
      await code('mwf_app', bob, `UPDATE proposal SET duration = 'PROBE_R1_6 two weeks' WHERE id = $1`, [checkin]),
    ).toBe('ok');
  });

  it('R1-4: a revision’s created_at is the database’s clock at the insert; the app cannot write it', async () => {
    const draft = await adaDrafts('PROBE_R1_4 Ada drafts a shared breakfast');
    const insert = `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after, created_at)
                    VALUES ($1, $2, $3, 'REVISED', $4::jsonb, now() + interval '1 day')`;
    expect(
      await code('mwf_app', ada, insert, [draft, session, ada, JSON.stringify({ capturedQuote: 'PROBE_R1_4_FUTURE' })]),
    ).toBe('42501');
    // Stamped at the insert (clock_timestamp), not at the transaction's start: a later share reads it as earlier.
    const [stamp] = await as<{ late: boolean }>(
      'mwf_app',
      ada,
      `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after)
       SELECT $1, $2, $3, 'REVISED', $4::jsonb FROM (SELECT pg_sleep(0.2)) s
       RETURNING created_at > now() + interval '0.1 second' AS late`,
      [draft, session, ada, JSON.stringify({ capturedQuote: 'PROBE_R1_4_PAST' })],
    );
    expect(stamp).toEqual({ late: true });
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [draft]);
    expect(await count(bob, 'proposal', 'id = $1', [draft])).toBe(1);
    expect(await count(bob, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(0);
    expect(await count(ada, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(2);
  });

  // Review round 2, R2-2: both instants are rounded to the millisecond (ts_ms), so a revision made just before the
  // share can carry the share's own millisecond. The boundary is strict: such a revision stays the creator's.
  it('R2-2: a revision dated in the same millisecond as the share stays its creator’s', async () => {
    const draft = await adaDrafts('PROBE_R2_2 Ada drafts a shared picnic');
    await as('mwf_app', ada, `SELECT app.proposal_share($1)`, [draft]);
    // Set up as the owner (exempt from t_proposal_revision_stamp): the rounding collision, made exact.
    await run.sql(
      `INSERT INTO proposal_revision (proposal_id, session_id, actor_user_id, action, after, created_at)
       SELECT p.id, p.session_id, p.created_by_user_id, 'REVISED', $2::jsonb, p.shared_at FROM proposal p WHERE p.id = $1`,
      [draft, JSON.stringify({ capturedQuote: 'PROBE_R2_2_SAME_MILLISECOND' })],
    );
    expect(await count(bob, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(0);
    expect(await count(ada, 'proposal_revision', 'proposal_id = $1', [draft])).toBe(2);
  });

  it('R13 (SQL): mwf_ai holds no grant on any proposal table', async () => {
    for (const table of ['proposal', 'proposal_choice', 'proposal_need', 'proposal_revision']) {
      expect(await code('mwf_ai', ada, `SELECT 1 FROM ${table} LIMIT 1`)).toBe('42501');
    }
  });
});
