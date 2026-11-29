/**
 * work-k5fk.39: before a proposal becomes an agreement, an edit to its agreed substance — description, duration,
 * measure of success, kind — sends it back to "needs agreement". T-proposal-substance-edit stamps every participant's
 * current choice on it replaced (PROPOSAL_EDITED); nothing is deleted, and everyone chooses again.
 *
 *   - set-based: a multi-row UPDATE replaces each choice once, and only on the proposals whose substance changed;
 *   - idempotent: a second edit finds no current row to replace;
 *   - a no-op update, a non-substance update (status, unresolved labels) or a re-pointing of linked needs replaces
 *     nothing;
 *   - a converted proposal's choices are its agreement's evidence and are never touched;
 *   - the edit paths: the sub-chat resolve sends a proposal back only when its text changes, and both people's
 *     Stage 4 state then shows it needs choosing again.
 *
 * Fixture STAGE4_REDESIGN_SHARED_SELECTIONS: both shared; both WILLING on "checkin", both NOT_WILLING on "pause".
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_SHARED_SELECTIONS
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Choice = { user_id: string; decision: string; replaced_at: Date | null; replaced_reason: string | null };

describeTarget('T-proposal-substance-edit (work-k5fk.39)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  const ada = { id: '', email: 'ada@e2e.test' };
  const bob = { id: '', email: 'bob@e2e.test' };
  const proposal: Record<string, string> = {};

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', `substance_${process.pid}`);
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

  const choicesOn = (proposalId: string) =>
    run.sql<Choice>(
      `SELECT user_id::text, decision::text, replaced_at, replaced_reason::text FROM proposal_choice
       WHERE proposal_id = $1 ORDER BY user_id, created_at, id`,
      [proposalId],
    );
  const current = async (proposalId: string) => (await choicesOn(proposalId)).filter(c => c.replaced_at === null);
  /** Re-choose as both (a fresh current row each), so the next case starts from current choices again. */
  const chooseAgain = async (proposalId: string, decision: string) => {
    for (const user of [ada, bob]) {
      const r = await http(user, 'post', `/sessions/${ids.session}/stage4/proposals/${proposalId}/selection`, {
        decision,
        expectedVersion: await versionOf(run, proposalId),
      });
      expect(r.status).toBe(200);
    }
  };

  // F4: substance_version is the trigger's alone — Prisma sends the column's literal default on every create, so the
  // app may name it, but whatever it names, a new proposal starts at 1 and an UPDATE cannot move it.
  it('substance_version is the trigger\'s alone: 1 at birth whatever the writer names, never set by an UPDATE', async () => {
    const [born] = await run.as<{ v: number }>(
      'mwf_app',
      ids.adaUser,
      `INSERT INTO proposal (session_id, created_by_user_id, description, substance_version)
       VALUES ($1, $2, 'PROBE_VERSION_PROPOSAL', 7) RETURNING substance_version AS v`,
      [ids.session, ids.adaUser],
    );
    expect(born.v).toBe(1);
    await run.sql(`UPDATE proposal SET substance_version = 9 WHERE description = 'PROBE_VERSION_PROPOSAL'`);
    expect(
      await run.sql(`SELECT substance_version AS v FROM proposal WHERE description = 'PROBE_VERSION_PROPOSAL'`),
    ).toEqual([{ v: 1 }]);
    await run.sql(`DELETE FROM proposal WHERE description = 'PROBE_VERSION_PROPOSAL'`);
  });

  it('a no-op, a non-substance update and a re-pointing of linked needs replace nothing', async () => {
    const before = await choicesOn(proposal.checkin);
    expect(before.filter(c => c.replaced_at === null)).toHaveLength(2);
    await run.sql(
      `UPDATE proposal SET description = description, duration = duration, measure_of_success = measure_of_success,
                           kind = kind WHERE id = $1`,
      [proposal.checkin],
    );
    await run.sql(`UPDATE proposal SET status = 'REVISED', unresolved_need_labels = '{}' WHERE id = $1`, [
      proposal.checkin,
    ]);
    await run.sql(`UPDATE proposal SET status = 'ACTIVE' WHERE id = $1`, [proposal.checkin]);
    await run.sql(`DELETE FROM proposal_need WHERE proposal_id = $1`, [proposal.checkin]);
    expect(await choicesOn(proposal.checkin)).toEqual(before);
  });

  it('an edit of the description clears every current choice into history (PROPOSAL_EDITED), deleting none', async () => {
    const before = await choicesOn(proposal.checkin);
    await run.sql(`UPDATE proposal SET description = 'Try a Sunday check-in, twenty minutes' WHERE id = $1`, [
      proposal.checkin,
    ]);
    const after = await choicesOn(proposal.checkin);
    expect(after).toHaveLength(before.length);
    expect(after.map(c => [c.user_id, c.decision, c.replaced_reason])).toEqual(
      before.map(c => [c.user_id, c.decision, 'PROPOSAL_EDITED']),
    );
    expect(after.every(c => c.replaced_at !== null)).toBe(true);
  });

  it('is idempotent: a second edit finds nothing current and moves no stamp', async () => {
    const before = await choicesOn(proposal.checkin);
    await run.sql(`UPDATE proposal SET description = 'Try a Sunday check-in, thirty minutes' WHERE id = $1`, [
      proposal.checkin,
    ]);
    expect(await choicesOn(proposal.checkin)).toEqual(before);
  });

  it('both see that it needs choosing again; Ada her own cleared stance, and Bob as needing to choose', async () => {
    const state = (await http(ada, 'get', `/sessions/${ids.session}/stage4`)).body.data;
    const card = state.inventory.sharedProposals.find((p: { id: string }) => p.id === proposal.checkin);
    expect(card.myDecision).toBeUndefined();
    expect(card.myEarlierDecision).toMatchObject({ decision: 'WILLING', reason: 'PROPOSAL_EDITED' });
    expect(card.partnerDecisionVisible).toBeUndefined();
    expect(card.partnerEarlierDecision).toMatchObject({ decision: 'WILLING', reason: 'PROPOSAL_EDITED' });
    expect(state.mySelectionStatus).toBe('REVISING');
    expect(state.partnerSelectionStatus).toBe('REVISING');
    // and no shared agreement can close on it
    const close = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, { kind: 'SHARED_AGREEMENT' });
    expect(close.status).toBe(400);
  });

  it('a multi-row UPDATE replaces each current choice once, only where the substance changed', async () => {
    await chooseAgain(proposal.checkin, 'WILLING');
    const pauseBefore = await choicesOn(proposal.pause);
    // One statement over both proposals: checkin's duration changes, pause's is written unchanged.
    await run.sql(
      `UPDATE proposal SET duration = CASE WHEN id = $1 THEN 'Two Sundays' ELSE duration END WHERE id IN ($1, $2)`,
      [proposal.checkin, proposal.pause],
    );
    expect(await current(proposal.checkin)).toEqual([]);
    const checkin = await choicesOn(proposal.checkin);
    // two rounds of history for each of the two, each round replaced exactly once
    expect(checkin.filter(c => c.replaced_reason === 'PROPOSAL_EDITED')).toHaveLength(4);
    expect(await choicesOn(proposal.pause)).toEqual(pauseBefore);

    // Both substance columns of both proposals change in one statement: every current row once.
    await chooseAgain(proposal.checkin, 'WILLING');
    await run.sql(`UPDATE proposal SET measure_of_success = 'We both say it helped' WHERE id IN ($1, $2)`, [
      proposal.checkin,
      proposal.pause,
    ]);
    expect(await current(proposal.checkin)).toEqual([]);
    expect(await current(proposal.pause)).toEqual([]);
    const pause = await choicesOn(proposal.pause);
    expect(pause).toHaveLength(pauseBefore.length);
    expect(pause.every(c => c.replaced_reason === 'PROPOSAL_EDITED' || c.replaced_reason === 'REVISED')).toBe(true);
  });

  it('the sub-chat resolve sends a proposal back only when its text changes', async () => {
    await chooseAgain(proposal.checkin, 'WILLING');
    const opened = await http(bob, 'post', `/sessions/${ids.session}/stage4/subchat`, {
      anchorKind: 'PROPOSAL_REFINEMENT',
      anchorId: proposal.checkin,
    });
    expect(opened.status).toBe(200);
    const [{ description, duration }] = await run.sql<{ description: string; duration: string | null }>(
      `SELECT description, duration FROM proposal WHERE id = $1`,
      [proposal.checkin],
    );
    // the stored text is ciphertext: read it back the way the app does
    const { decryptRawRows } = await import('../../lib/prisma-encryption-middleware');
    const [plain] = decryptRawRows([{ description, duration }], {
      description: 'proposal.description',
      duration: 'proposal.duration',
    });
    const resolve = await http(
      bob,
      'post',
      `/sessions/${ids.session}/stage4/subchat/${opened.body.data.subChat.id}/resolve`,
      {
        updatedProposals: [{ proposalId: proposal.checkin, description: plain.description, duration: plain.duration }],
      },
    );
    expect(resolve.status).toBe(200);
    expect(await current(proposal.checkin)).toHaveLength(2);

    const again = await http(bob, 'post', `/sessions/${ids.session}/stage4/subchat`, {
      anchorKind: 'PROPOSAL_REFINEMENT',
      anchorId: proposal.checkin,
    });
    const edit = await http(
      bob,
      'post',
      `/sessions/${ids.session}/stage4/subchat/${again.body.data.subChat.id}/resolve`,
      { updatedProposals: [{ proposalId: proposal.checkin, description: 'Try a Sunday check-in, after dinner' }] },
    );
    expect(edit.status).toBe(200);
    expect(await current(proposal.checkin)).toEqual([]);
  });

  it("a converted proposal's choices are never touched", async () => {
    await chooseAgain(proposal.checkin, 'WILLING');
    await chooseAgain(proposal.pause, 'NOT_WILLING');
    for (const user of [ada, bob]) {
      await declineOpenNeeds(user);
      expect((await http(user, 'post', `/sessions/${ids.session}/stage4/share-selections`, {})).status).toBe(200);
    }
    const close = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, { kind: 'SHARED_AGREEMENT' });
    expect(close.status).toBe(200);
    const before = await choicesOn(proposal.checkin);
    await run.sql(`UPDATE proposal SET description = 'An edit after the agreement formed' WHERE id = $1`, [
      proposal.checkin,
    ]);
    expect(await choicesOn(proposal.checkin)).toEqual(before);
  });
});
