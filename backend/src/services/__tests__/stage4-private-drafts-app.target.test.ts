/**
 * H3 (work-3q76), the application side, over HTTP and the services as mwf_app on a clone of
 * STAGE4_REDESIGN_INVENTORY (Ada's shared "Sunday evening planning check-in" covers Partnership and Support; Bob's
 * shared "pause phrase" covers Understanding; Ada's need Appreciation is covered by nothing; no stance shared). The
 * SQL refusals are stage4-private-drafts.target.test.ts; capture's own rules are stage4-capture.target.test.ts.
 *
 *   R1   A draft Ada's chat captured reaches Bob through no read: state, strategies, prompt, sub-chat prompt.
 *   Q3   It addresses Ada's need on her own screen and gate only ("only your draft").
 *   R13  Bob's prompt inventory and sub-chat prompt carry nothing of it.
 *   R14  A need with a shared proposal and no WILLING is not open, not in the prompt's open list, not a gate.
 *   R6   Sharing stances does not share a stance on a draft; once the draft is shared Bob reads none of Ada's on it.
 *   R9   A proposal shared after both shared their stances leaves both REVISING (keyed on shared_at, not created_at),
 *        and a shared-agreement close is refused.
 *   R5   Only its creator shares it; sharing again changes nothing. Only its creator removes or restores it (Q2).
 *   R11  The retired routes answer 404 (Q5).
 *   R10  The closure summary is the server's: no client text, no open-need count.
 *
 * One run (one fixture database) per file: the app's Prisma client is bound to the first run database it sees.
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { Stage4SubChatAnchor } from '@meet-without-fear/shared';
import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const DRAFT = 'PROBE_ADA_DRAFT write one thank-you note each Friday this month';

type Who = { id: string; email: string };
type Card = {
  id: string;
  description: string;
  isShared?: boolean;
  canShare?: boolean;
  canRemove?: boolean;
  origin?: string;
  partnerDecisionVisible?: string;
};
type Row = {
  id: string;
  label: string;
  hasProposal?: boolean;
  onlyMyDrafts?: boolean;
  iAmWilling?: boolean;
  partnerWilling?: boolean;
};

describeTarget('Stage 4: a draft is private until its creator shares it (H3, app side)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ada: Who;
  let bob: Who;
  let draft: string;
  let needOf: Record<string, string>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `h3_app_${process.pid}`);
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
  const cards = async (who: Who): Promise<Card[]> => {
    const s = await stage4(who);
    return [...s.inventory.sharedProposals, ...s.inventory.individualCommitments];
  };
  const rows = async (who: Who): Promise<Row[]> => {
    const audit = (await stage4(who)).coverageAudit;
    return [...audit.covered, ...audit.partial, ...audit.open];
  };
  const openIds = async (who: Who): Promise<string[]> =>
    ((await stage4(who)).coverageAudit.open as Row[]).map(r => r.id);
  const proposalId = async (prefix: string) =>
    (
      await run.sql<{ id: string }>(`SELECT id::text FROM proposal WHERE session_id = $1 AND description LIKE $2`, [
        ids.session,
        `${prefix}%`,
      ])
    )[0].id;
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
  };
  const services = async () => ({
    capture: await import('../stage4-capture.service'),
    context: await import('../stream-turn-context'),
    subchat: await import('../stage4-subchat.service'),
  });

  it('R1/Q3/R13: a draft Ada’s chat captured reaches Bob through no read; it addresses Ada’s need for Ada only', async () => {
    const { capture, context, subchat } = await services();
    const bobBefore = await stage4(bob);
    const result = await actingAs(ada.id, () =>
      capture.captureStage4Turn({
        sessionId: ids.session,
        userId: ada.id,
        messageId: '019a0000-0000-7000-8000-0000000000aa',
        userMessage: 'PROBE_CHAT_LINE I could write him a note on Fridays.',
        aiResponse: 'Noted.',
        structuredProposals: [
          {
            action: 'ADD',
            classification: 'PROPOSAL',
            description: DRAFT,
            kind: 'SHARED_PROPOSAL',
            needsAddressed: ['Appreciation'],
          },
        ] as never,
      }),
    );
    expect(result.appliedOperationCount).toBe(1);
    draft = await proposalId('PROBE_ADA_DRAFT');

    // Bob: nothing, through any read.
    const bobAfter = await stage4(bob);
    expect(JSON.stringify(bobAfter)).not.toContain('PROBE_ADA_DRAFT');
    expect(JSON.stringify(bobAfter)).not.toContain(draft);
    expect(bobAfter.inventory.removedProposalCount).toBe(bobBefore.inventory.removedProposalCount);
    expect(await openIds(bob)).toContain(needOf.Appreciation);
    expect((await rows(bob)).find(r => r.id === needOf.Appreciation)).toMatchObject({
      hasProposal: false,
      onlyMyDrafts: false,
    });
    expect(JSON.stringify((await http(bob, 'get', `/sessions/${ids.session}/strategies`)).body)).not.toContain(draft);
    const bobPrompt = await actingAs(bob.id, () => context.getStage4InventoryPromptContext(ids.session, bob.id));
    const bobSubchat = await actingAs(bob.id, () =>
      subchat.buildSystemPrompt({
        sessionId: ids.session,
        userId: bob.id,
        anchor: { anchorKind: Stage4SubChatAnchor.NO_OVERLAP },
        anchorId: null,
      }),
    );
    for (const text of [bobPrompt ?? '', bobSubchat.systemPrompt]) {
      expect(text).not.toContain('PROBE_ADA_DRAFT');
      expect(text).not.toContain(draft);
    }

    // Ada: her own draft, marked so, and it addresses her need on her own screen (Q3).
    expect((await cards(ada)).find(c => c.id === draft)).toMatchObject({
      isShared: false,
      canShare: true,
      canRemove: true,
      origin: 'AI_CAPTURED',
    });
    expect(await openIds(ada)).not.toContain(needOf.Appreciation);
    expect((await rows(ada)).find(r => r.id === needOf.Appreciation)).toMatchObject({
      hasProposal: true,
      onlyMyDrafts: true,
    });
    const adaPrompt = await actingAs(ada.id, () => context.getStage4InventoryPromptContext(ids.session, ada.id));
    expect(adaPrompt).toMatch(new RegExp(`id=${draft} .*visibility=draft`));
  });

  it('R14: a need with a shared proposal and no WILLING is not open, not in the prompt’s open list, and no gate', async () => {
    const { context } = await services();
    // Partnership: covered by Ada's shared Sunday check-in; nobody is willing on anything yet.
    expect(await openIds(ada)).not.toContain(needOf.Partnership);
    expect((await rows(ada)).find(r => r.id === needOf.Partnership)).toMatchObject({
      hasProposal: true,
      onlyMyDrafts: false,
      iAmWilling: false,
    });
    const open = await actingAs(ada.id, () => context.getStage4OpenNeedsForPrompt(ids.session, ada.id));
    expect((open ?? []).map(n => n.needLabel)).not.toContain('Partnership');

    // The gate: a stance on every SHARED proposal (not on the draft), every need with an option — Appreciation by
    // Ada's own draft (Q3) — and nobody WILLING anywhere: she may share.
    const sunday = await proposalId('Try a Sunday');
    const pause = await proposalId('Use a pause phrase');
    await choose(ada, [
      [sunday, 'NOT_WILLING'],
      [pause, 'NOT_WILLING'],
      [draft, 'WILLING'],
    ]);
    const shared = await http(ada, 'post', `/sessions/${ids.session}/stage4/share-selections`);
    expect(shared.status).toBe(200);
  });

  it('R6: sharing stances shares none on a draft', async () => {
    const rowsOf = await run.sql<{ proposal_id: string; shared: boolean }>(
      `SELECT proposal_id::text, shared_at IS NOT NULL AS shared FROM proposal_choice
       WHERE user_id = $1 AND replaced_at IS NULL`,
      [ada.id],
    );
    expect(rowsOf.find(r => r.proposal_id === draft)).toMatchObject({ shared: false });
    expect(rowsOf.filter(r => r.proposal_id !== draft).every(r => r.shared)).toBe(true);
  });

  it('R9/R6/R5: shared after both shared their stances — both are REVISING; Bob reads none of Ada’s stances on it', async () => {
    // Bob takes his stances and shares (Appreciation has no option he can see: he sets it aside).
    const sunday = await proposalId('Try a Sunday');
    const pause = await proposalId('Use a pause phrase');
    await choose(bob, [
      [sunday, 'WILLING'],
      [pause, 'WILLING'],
    ]);
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/share-selections`)).status).toBe(400);
    expect(
      (await http(bob, 'post', `/sessions/${ids.session}/stage4/needs/${needOf.Appreciation}/decline`)).status,
    ).toBe(200);
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/share-selections`)).status).toBe(200);
    expect((await stage4(bob)).mySelectionStatus).toBe('SUBMITTED');

    // Only its creator shares it.
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/share`)).status).toBe(404);
    const share = await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/share`);
    expect(share.status).toBe(200);
    const [{ shared_at: first }] = await run.sql<{ shared_at: Date }>(`SELECT shared_at FROM proposal WHERE id = $1`, [
      draft,
    ]);
    expect(first).not.toBeNull();
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/commitments/${draft}/share`)).status).toBe(200);
    expect(
      (await run.sql<{ shared_at: Date }>(`SELECT shared_at FROM proposal WHERE id = $1`, [draft]))[0].shared_at,
    ).toEqual(first);

    // Made before Bob's share, shared after it: Bob has no stance on it, so he is revising (R9; was SUBMITTED, keyed
    // on created_at). Ada's stance on it was never shared: she is revising too, and Bob reads none of it (R6).
    const bobState = await stage4(bob);
    expect(bobState.mySelectionStatus).toBe('REVISING');
    const bobsCard = (bobState.inventory.sharedProposals as Card[]).find(c => c.id === draft)!;
    expect(bobsCard).toMatchObject({ description: DRAFT, isShared: true, canShare: false, canRemove: false });
    expect(bobsCard.partnerDecisionVisible).toBeUndefined();
    expect(bobsCard.origin).toBeUndefined();
    expect((await stage4(ada)).mySelectionStatus).toBe('REVISING');

    const close = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, {
      kind: 'SHARED_AGREEMENT',
      checkInDate: '2027-01-15',
    });
    expect(close.status).toBe(400);
  });

  it('Q2: only its creator removes or restores a proposal; the partner hears of it only when it is shared', async () => {
    const pause = await proposalId('Use a pause phrase');
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${pause}/remove`)).status).toBe(403);
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/remove`)).status).toBe(403);

    const before = (await stage4(bob)).inventory.removedProposalCount;
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/remove`)).status).toBe(200);
    expect((await stage4(bob)).inventory.removedProposalCount).toBe(before + 1);
    expect((await http(bob, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/restore`)).status).toBe(403);
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${draft}/restore`)).status).toBe(200);
    expect((await cards(bob)).map(c => c.id)).toContain(draft);

    // A draft's removal changes nothing Bob reads.
    const { capture } = await services();
    await actingAs(ada.id, () =>
      capture.captureStage4Turn({
        sessionId: ids.session,
        userId: ada.id,
        messageId: '019a0000-0000-7000-8000-0000000000ab',
        userMessage: 'ok',
        aiResponse: 'Noted.',
        structuredProposals: [
          {
            action: 'ADD',
            classification: 'PROPOSAL',
            description: 'PROBE_SECOND_DRAFT a shared calendar for the school runs',
            kind: 'SHARED_PROPOSAL',
            needsAddressed: [],
          },
        ] as never,
      }),
    );
    const second = await proposalId('PROBE_SECOND_DRAFT');
    const bobBefore = JSON.stringify(await stage4(bob));
    expect((await http(ada, 'post', `/sessions/${ids.session}/stage4/proposals/${second}/remove`)).status).toBe(200);
    expect(JSON.stringify(await stage4(bob))).toEqual(bobBefore);
  });

  it('R11: the retired routes answer 404 (Q5)', async () => {
    for (const path of ['strategies', 'strategies/suggest', 'stage4/proposals/suggest']) {
      const res = await http(ada, 'post', `/sessions/${ids.session}/${path}`, {
        description: 'PROBE_RETIRED a proposal typed into a retired route',
        needsAddressed: ['Appreciation'],
        needId: needOf.Appreciation,
      });
      expect(res.status).toBe(404);
    }
    const [{ n }] = await run.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM proposal WHERE session_id = $1 AND description LIKE 'PROBE_RETIRED%'`,
      [ids.session],
    );
    expect(n).toBe(0);
  });

  it('R10: the closure summary is the server’s, with no client text and no open-need count', async () => {
    const res = await http(ada, 'post', `/sessions/${ids.session}/stage4/close`, {
      kind: 'NO_SHARED_AGREEMENT',
      reason: 'USER_STOPPED',
      summary: 'PROBE_CLIENT_SUMMARY from Ada’s own words',
      checkInDate: '2027-01-15',
    });
    expect(res.status).toBe(200);
    const [{ summary }] = await run.sql<{ summary: string }>(
      `SELECT summary FROM session_closure WHERE session_id = $1`,
      [ids.session],
    );
    expect(summary).not.toContain('PROBE');
    expect(summary).not.toMatch(/need/i);
    expect(summary).toBe('Closed without a shared agreement, preserving 0 individual commitments.');
  });
});
