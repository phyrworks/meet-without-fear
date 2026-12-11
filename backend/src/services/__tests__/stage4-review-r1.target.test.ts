/**
 * Stage 4 "private until shared", adversarial review round 1 (2026-12-10, work-3q76): the application-side fixes,
 * over HTTP and the services as mwf_app on a clone of STAGE4_REDESIGN_INVENTORY (Ada's shared "Sunday evening planning
 * check-in" covers Partnership and Support; Bob's shared "pause phrase" covers Understanding; Ada's need Appreciation
 * is covered by nothing; Bob's removed "spreadsheet"; no stance shared). The SQL refusals (R1-2, R1-4, R1-6) are in
 * stage4-private-drafts.target.test.ts; the sub-chat's (R1-2, R1-9c) in stage4-subchat.target.test.ts.
 *
 *   R1-7  Capture keeps only the needs a label resolves to: an unmatched model label is dropped, not stored.
 *   R1-3  A draft shared between capture's read and its write is not rewritten, removed or refined; no revision.
 *   R1-9b A stance on one's own unshared draft never holds one's own status at REVISING (item 10).
 *   R1-9a A repeat share of stances that stamps nothing tells the partner nothing.
 *   Item 9  The viewer's own removed proposals come back as cards to restore; never the partner's.
 *   R1-1  The closure summary counts a shared commitment by its creator's shared stance only.
 *
 * One run (one fixture database) per file: the app's Prisma client is bound to the first run database it sees.
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Who = { id: string; email: string };
type Card = { id: string; description: string; status?: string; kind?: string };

describeTarget('Stage 4 review round 1: the application-side fixes', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ada: Who;
  let bob: Who;
  let needOf: Record<string, string>;
  /** Ada's draft that addresses Appreciation (R1-7); her own gate counts it (Q3). */
  let appreciationDraft = '';
  /** Ada's draft with only unmatched labels (R1-7). */
  let unmatchedDraft = '';

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `r1_app_${process.pid}`);
    ids = await adaAndBob(run);
    ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    http = await httpAs();
    needOf = Object.fromEntries(
      (
        await run.sql<{ id: string; label: string }>(
          `SELECT ns.need_id::text AS id, n.label FROM need_share ns JOIN need n ON n.id = ns.need_id
           WHERE ns.session_id = $1`,
          [ids.session],
        )
      ).map(r => [r.label, r.id]),
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const stage4 = async (who: Who) => {
    const res = await http(who, 'get', `/sessions/${ids.session}/stage4`);
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const proposalId = async (prefix: string) =>
    (
      await run.sql<{ id: string }>(`SELECT id::text FROM proposal WHERE session_id = $1 AND description LIKE $2`, [
        ids.session,
        `${prefix}%`,
      ])
    )[0].id;
  const row = async (id: string) =>
    (
      await run.sql<{ description: string; status: string; shared: boolean; labels: string[] }>(
        `SELECT description, status::text AS status, shared_at IS NOT NULL AS shared,
                unresolved_need_labels AS labels
         FROM proposal WHERE id = $1`,
        [id],
      )
    )[0];
  const links = (id: string) =>
    run
      .sql<{ need: string }>(`SELECT need_id::text AS need FROM proposal_need WHERE proposal_id = $1 ORDER BY 1`, [id])
      .then(r => r.map(x => x.need));
  const revisionCount = async (id: string) =>
    (await run.sql<{ n: number }>(`SELECT count(*)::int AS n FROM proposal_revision WHERE proposal_id = $1`, [id]))[0]
      .n;
  const capture = async () => import('../stage4-capture.service');
  const turn = async (structuredProposals: unknown[]) =>
    actingAs(ada.id, async () =>
      (await capture()).captureStage4Turn({
        sessionId: ids.session,
        userId: ada.id,
        messageId: '019a0000-0000-7000-8000-0000000000c1',
        userMessage: 'ok',
        aiResponse: 'Noted.',
        structuredProposals: structuredProposals as never,
      }),
    );
  const add = (description: string, kind: string, needsAddressed: string[] = []) =>
    turn([{ action: 'ADD', classification: 'PROPOSAL', description, kind, needsAddressed }]);
  const choose = async (who: Who, decisions: Array<[string, 'WILLING' | 'NOT_WILLING']>) => {
    const res = await http(who, 'post', `/sessions/${ids.session}/stage4/selections`, {
      selections: await Promise.all(
        decisions.map(async ([id, decision]) => ({
          proposalId: id,
          decision,
          expectedVersion: await versionOf(run, id),
        })),
      ),
    });
    expect(res.status).toBe(200);
    return res.body.data;
  };

  it('R1-7: capture stores only the needs a label resolves to; an unmatched model label is dropped', async () => {
    expect(
      (
        await add('PROBE_R1_7_DRAFT write a thank-you note each Friday', 'SHARED_PROPOSAL', [
          'Appreciation',
          'PROBE_R1_7_UNMATCHED_LABEL',
        ])
      ).appliedOperationCount,
    ).toBe(1);
    appreciationDraft = await proposalId('PROBE_R1_7_DRAFT');
    expect(await links(appreciationDraft)).toEqual([needOf.Appreciation]);
    expect((await row(appreciationDraft)).labels).toEqual([]);

    expect(
      (await add('PROBE_R1_7_ONLY_UNMATCHED bake bread on Saturdays', 'SHARED_PROPOSAL', ['PROBE_R1_7_ONLY_LABEL']))
        .appliedOperationCount,
    ).toBe(1);
    unmatchedDraft = await proposalId('PROBE_R1_7_ONLY_UNMATCHED');
    expect(await links(unmatchedDraft)).toEqual([]);
    expect((await row(unmatchedDraft)).labels).toEqual([]);
  });

  describe('R1-3: a draft shared between capture’s read and its write', () => {
    /** The next capture turn reads Ada's proposals, and then Ada shares `id` (the Share tap racing the turn). */
    const shareAfterLoad = async (id: string) => {
      const store = await import('../stage4-store');
      const real = store.loadProposals;
      jest.spyOn(store, 'loadProposals').mockImplementationOnce(async (sessionId, viewer) => {
        const rows = await real(sessionId, viewer);
        await run.as('mwf_app', ada.id, `SELECT app.proposal_share($1)`, [id]);
        return rows;
      });
    };
    const snapshot = async (id: string) => ({
      row: await row(id),
      links: await links(id),
      revisions: await revisionCount(id),
    });

    it('a typed REVISE writes nothing to it and no revision', async () => {
      await add('PROBE_R1_3_A plan a phone-free dinner on Wednesdays', 'INDIVIDUAL_COMMITMENT');
      const id = await proposalId('PROBE_R1_3_A');
      const before = await snapshot(id);
      await shareAfterLoad(id);
      const result = await turn([
        {
          action: 'REVISE',
          targetProposalId: id,
          classification: 'PROPOSAL',
          description: 'PROBE_R1_3_A plan a phone-free dinner on Wednesdays and Fridays',
          kind: 'INDIVIDUAL_COMMITMENT',
          needsAddressed: ['Appreciation'],
        },
      ]);
      expect(result).toMatchObject({ appliedOperationCount: 0, skippedOperationCount: 1 });
      expect(await snapshot(id)).toEqual({ ...before, row: { ...before.row, shared: true } });
    });

    it('a typed REMOVE does not remove it and writes no revision', async () => {
      await add('PROBE_R1_3_B leave a voice memo at lunch', 'INDIVIDUAL_COMMITMENT');
      const id = await proposalId('PROBE_R1_3_B');
      const before = await snapshot(id);
      await shareAfterLoad(id);
      const result = await turn([
        { action: 'REMOVE', targetProposalId: id, classification: 'PROPOSAL', description: 'x' },
      ]);
      expect(result).toMatchObject({ appliedOperationCount: 0, skippedOperationCount: 1 });
      expect(await snapshot(id)).toEqual({ ...before, row: { ...before.row, shared: true } });
    });

    it('a near-copy ADD does not refine it and writes no revision', async () => {
      await add('PROBE_R1_3_C swap the school run on Mondays', 'INDIVIDUAL_COMMITMENT');
      const id = await proposalId('PROBE_R1_3_C');
      const before = await snapshot(id);
      await shareAfterLoad(id);
      const result = await add('PROBE_R1_3_C swap the school run on Mondays and Thursdays', 'INDIVIDUAL_COMMITMENT');
      expect(result).toMatchObject({ appliedOperationCount: 0, skippedOperationCount: 1 });
      expect(await snapshot(id)).toEqual({ ...before, row: { ...before.row, shared: true } });
    });
  });

  it('R1-9b / R1-9a: a stance on her own draft leaves Ada SUBMITTED, and sharing again then tells Bob nothing', async () => {
    const realtime = await import('../realtime');
    const notify = jest.spyOn(realtime, 'notifyPartner');
    const submitted = () =>
      notify.mock.calls.filter(c => (c[3] as { change?: string } | undefined)?.change === 'stage4_selection_submitted');
    const sunday = await proposalId('Try a Sunday');
    const pause = await proposalId('Use a pause phrase');
    await choose(ada, [
      [sunday, 'WILLING'],
      [pause, 'NOT_WILLING'],
    ]);
    // The first share: the milestone is newly reached, and Bob is told.
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/share-selections`)).status).toBe(200);
    expect(submitted()).toHaveLength(1);
    expect((await stage4(ada)).mySelectionStatus).toBe('SUBMITTED');

    // R1-9b: her stance on her own unshared draft is hers alone; choices_share can never stamp it, so it does not
    // hold her at REVISING (Bob, from shared facts, reads her SUBMITTED).
    const state = await choose(ada, [[appreciationDraft, 'WILLING']]);
    expect(state.state.mySelectionStatus).toBe('SUBMITTED');
    expect((await stage4(ada)).mySelectionStatus).toBe('SUBMITTED');
    expect((await stage4(bob)).partnerSelectionStatus).toBe('SUBMITTED');

    // R1-9a: sharing again stamps nothing (the draft's stance is skipped) and reaches no new milestone: no event.
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/share-selections`)).status).toBe(200);
    expect(submitted()).toHaveLength(1);
    // A real change shared still tells him.
    await choose(ada, [[pause, 'WILLING']]);
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/share-selections`)).status).toBe(200);
    expect(submitted()).toHaveLength(2);
    notify.mockRestore();
  });

  it('item 9: the viewer’s own removed proposals come back as cards to restore; never the partner’s', async () => {
    const removedOf = async (who: Who): Promise<Card[]> => (await stage4(who)).inventory.removedProposals;
    const spreadsheet = await proposalId('%spreadsheet');
    // Bob's own removed fixture proposal is his to restore; never on Ada's list.
    expect((await removedOf(bob)).map(c => c.id)).toEqual([spreadsheet]);
    expect((await removedOf(ada)).map(c => c.id)).toEqual([]);

    // Ada removes her unshared draft: hers to restore; Bob's state does not move.
    const bobBefore = JSON.stringify(await stage4(bob));
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${unmatchedDraft}/remove`)).status).toBe(
      200,
    );
    expect(await removedOf(ada)).toEqual([
      expect.objectContaining({ id: unmatchedDraft, status: 'REMOVED', description: expect.stringContaining('PROBE') }),
    ]);
    expect(JSON.stringify(await stage4(bob))).toEqual(bobBefore);

    // Ada removes her shared proposal: Bob's count moves, his list of cards does not.
    const sunday = await proposalId('Try a Sunday');
    const bobCount = (await stage4(bob)).inventory.removedProposalCount;
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${sunday}/remove`)).status).toBe(200);
    const bobAfter = await stage4(bob);
    expect(bobAfter.inventory.removedProposalCount).toBe(bobCount + 1);
    expect((bobAfter.inventory.removedProposals as Card[]).map(c => c.id)).toEqual([spreadsheet]);
    expect((await removedOf(ada)).map(c => c.id).sort()).toEqual([sunday, unmatchedDraft].sort());

    // Restore brings it back where it was.
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${sunday}/restore`)).status).toBe(200);
    const adaAfter = await stage4(ada);
    expect((adaAfter.inventory.removedProposals as Card[]).map(c => c.id)).toEqual([unmatchedDraft]);
    expect((adaAfter.inventory.sharedProposals as Card[]).map(c => c.id)).toContain(sunday);
  });

  it('R1-1: the closure summary counts a shared commitment by its creator’s shared stance, never a private one', async () => {
    const commit = async (text: string) => {
      const [{ id }] = await run.as<{ id: string }>(
        'mwf_app',
        ada.id,
        `INSERT INTO proposal (session_id, created_by_user_id, kind, description)
         VALUES ($1, $2, 'INDIVIDUAL_COMMITMENT', $3) RETURNING id::text`,
        [ids.session, ada.id, text],
      );
      await run.as('mwf_app', ada.id, `SELECT app.proposal_share($1)`, [id]);
      return id;
    };
    const stance = async (id: string, decision: 'WILLING' | 'NOT_WILLING') =>
      run.as('mwf_app', ada.id, `SELECT app.choice_set($1, $2, NULL, $3)`, [id, decision, await versionOf(run, id)]);
    // c1: shared WILLING, then privately NOT_WILLING; c2: shared NOT_WILLING, then privately WILLING; c3: shared WILLING.
    const c1 = await commit('PROBE_R1_1_C1 I will walk the dog at seven');
    const c2 = await commit('PROBE_R1_1_C2 I will call my sister on Sundays');
    const c3 = await commit('PROBE_R1_1_C3 I will keep Thursday evenings free');
    await stance(c1, 'WILLING');
    await stance(c2, 'NOT_WILLING');
    await stance(c3, 'WILLING');
    await run.as('mwf_app', ada.id, `SELECT app.choices_share($1)`, [ids.session]);
    await stance(c1, 'NOT_WILLING');
    await stance(c2, 'WILLING');

    const res = await http(bob, 'post', `/sessions/${ids.session}/stage4/close`, {
      kind: 'NO_SHARED_AGREEMENT',
      reason: 'USER_STOPPED',
      checkInDate: '2027-01-15',
    });
    expect(res.status).toBe(200);
    // Only c3: Ada's private current choices on c1 and c2 neither add to the count nor take from it, so the summary
    // is the same whichever way she privately moved.
    const [{ summary }] = await run.sql<{ summary: string }>(
      `SELECT summary FROM session_closure WHERE session_id = $1`,
      [ids.session],
    );
    expect(summary).toBe('Closed without a shared agreement, preserving 1 individual commitment.');
    // Her own follow-ups still follow her current choice, shared or not: c2 and c3, never c1.
    const followed = (
      await run.sql<{ id: string }>(
        `SELECT proposal_id::text AS id FROM follow_up
         WHERE session_id = $1 AND type = 'SCHEDULED_INDIVIDUAL_COMMITMENT'`,
        [ids.session],
      )
    ).map(r => r.id);
    expect(followed).toEqual(expect.arrayContaining([c2, c3]));
    expect(followed).not.toContain(c1);
  });
});
