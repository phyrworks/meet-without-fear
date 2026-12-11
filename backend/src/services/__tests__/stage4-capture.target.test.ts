/**
 * TS-12, real roles on a clone of the STAGE4_REDESIGN_INVENTORY target fixture (Ada's shared "Sunday evening
 * planning check-in", Bob's shared "pause phrase", Ada's private commitment "name when I am overloaded", Bob's removed
 * "spreadsheet"; both parties' needs shared): the Stage 4 chat capture on the target `proposal` / `proposal_revision`
 * / `proposal_need` tables as mwf_app, identity-bound. No Prisma mock, no LLM.
 *
 * H3 (work-3q76, owner decisions Q4 2026-12-10): a chat turn writes only private drafts of its own speaker.
 *   - Only the model's typed <stage4_proposals> block writes. No regex reads the user's message for a proposal, a
 *     removal, a restore, a revision, a kind change or a stance.
 *   - A typed ADD is the speaker's private draft (shared_at NULL, source AI_CAPTURED), with the quote it came from on
 *     its CREATED revision (pre-share revisions are the creator's alone).
 *   - A typed REVISE or REMOVE applies only to the speaker's own unshared draft; a shared proposal (theirs or the
 *     partner's) is skipped, and so is a near-copy that would rewrite one (a new draft is made instead).
 *   - No model text becomes a revision's reason: the reason is a fixed marker.
 *   - The closure signal is a content-free suggestion; "complete enough to start" is none.
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('Stage 4 capture on the target (mwf_app, identity-bound)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ctx: typeof import('../../lib/request-context');
  let capture: typeof import('../stage4-capture.service');
  type TurnInput = Parameters<typeof capture.captureStage4Turn>[0];
  const turnAs = (userId: string, over: Partial<TurnInput>) =>
    ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId }, () =>
      capture.captureStage4Turn({
        sessionId: ids.session,
        userId,
        messageId: '019a0000-0000-7000-8000-0000000000ee',
        userMessage: 'ok',
        aiResponse: 'Noted.',
        ...over,
      }),
    );
  const turn = (over: Partial<TurnInput>) => turnAs(ids.adaUser, over);
  type P = {
    id: string;
    description: string;
    kind: string;
    status: string;
    owner: string | null;
    duration: string | null;
    source: string;
    shared: boolean;
  };
  const proposals = () =>
    run.sql<P>(
      `SELECT id, description, kind::text AS kind, status::text AS status, created_by_user_id AS owner, duration,
              source::text AS source, shared_at IS NOT NULL AS shared
       FROM proposal WHERE session_id = $1 ORDER BY created_at, id`,
      [ids.session],
    );
  const revisions = (proposalId: string) =>
    run.sql<{ action: string; actor: string; quote: string | null; reason: string | null }>(
      `SELECT action::text AS action, actor_user_id AS actor, after->>'capturedQuote' AS quote,
              after->>'reasonText' AS reason
       FROM proposal_revision WHERE proposal_id = $1 ORDER BY created_at, id`,
      [proposalId],
    );
  const allRows = async () => ({
    proposals: await proposals(),
    revisions: await run.sql(`SELECT id FROM proposal_revision WHERE session_id = $1 ORDER BY id`, [ids.session]),
    choices: await run.sql(`SELECT id FROM proposal_choice WHERE session_id = $1 ORDER BY id`, [ids.session]),
    links: await run.sql(
      `SELECT pn.proposal_id, pn.need_id FROM proposal_need pn JOIN proposal p ON p.id = pn.proposal_id
       WHERE p.session_id = $1 ORDER BY 1, 2`,
      [ids.session],
    ),
  });
  const byPrefix = async (prefix: string) => (await proposals()).find(p => p.description.startsWith(prefix))!;
  /** A typed ADD of Ada's, returning the new row. */
  const adaDraft = async (description: string, kind = 'SHARED_PROPOSAL', needsAddressed: string[] = []) => {
    const before = await proposals();
    const result = await turn({
      userMessage: `PROBE_CHAT_LINE ${description}`,
      structuredProposals: [{ action: 'ADD', classification: 'PROPOSAL', description, kind, needsAddressed }] as never,
    });
    expect(result.appliedOperationCount).toBe(1);
    const added = (await proposals()).filter(p => !before.some(b => b.id === p.id));
    expect(added).toHaveLength(1);
    return added[0];
  };

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `ts12_s4cap_${process.pid}`);
    ids = await adaAndBob(run);
    ctx = await import('../../lib/request-context');
    capture = await import('../stage4-capture.service');
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('a typed ADD of either kind is Ada’s private draft (AI_CAPTURED) with its quote on the CREATED revision (H3)', async () => {
    for (const kind of ['SHARED_PROPOSAL', 'INDIVIDUAL_COMMITMENT']) {
      // Distinct texts: a near-copy of Ada's first draft would revise it rather than add a second.
      const description =
        kind === 'SHARED_PROPOSAL'
          ? 'one quiet walk together after dinner each evening this week'
          : 'I will put my phone away at dinner on weeknights';
      const added = await adaDraft(description, kind);
      expect(added).toMatchObject({ kind, status: 'ACTIVE', owner: ids.adaUser, source: 'AI_CAPTURED', shared: false });
      expect(await revisions(added.id)).toEqual([
        { action: 'CREATED', actor: ids.adaUser, quote: added.description, reason: expect.any(String) },
      ]);
    }
  });

  // Q4: no regex reads the user's message. Each of these used to write (a proposal, a removal, a restore, a revision,
  // a kind change, a stance); with no typed block, none writes anything.
  it('with no typed block, nothing in the user’s message writes anything (Q4)', async () => {
    const pause = await byPrefix('Use a pause phrase');
    const sunday = await byPrefix('Try a Sunday evening planning');
    const spreadsheet = await byPrefix('Track every chore');
    const before = await allRows();
    for (const userMessage of [
      'I can send a Sunday planning text each week for a month.',
      'We could cook dinner together every Thursday this month.',
      `Please remove the proposal "${pause.description}".`,
      `Please restore "${spreadsheet.description}".`,
      `Change "${sunday.description}" to a Monday morning planning call for ten minutes.`,
      `"${sunday.description}" should be individual, not shared.`,
      `I am willing on "${sunday.description}".`,
      `Not willing on "${pause.description}".`,
    ]) {
      const result = await turn({
        userMessage,
        compatibilityProposedStrategies: ['water the plants each week'],
      } as never);
      expect(result.appliedOperationCount).toBe(0);
    }
    expect(await allRows()).toEqual(before);
  });

  // R8: a typed REVISE or REMOVE of a shared proposal — Ada's own or Bob's — writes nothing and is skipped; nor does a
  // near-copy rewrite one (it becomes a new private draft instead).
  it('a typed REVISE, REMOVE or near-copy never touches a shared proposal, Ada’s or Bob’s (R8)', async () => {
    const sunday = await byPrefix('Try a Sunday evening planning');
    const pause = await byPrefix('Use a pause phrase');
    expect([sunday.shared, pause.shared]).toEqual([true, true]);
    const before = await allRows();
    const result = await turn({
      userMessage: 'PROBE_CHAT_LINE change both',
      structuredProposals: [
        ...[sunday, pause].flatMap(t => [
          {
            action: 'REVISE',
            targetProposalId: t.id,
            classification: 'PROPOSAL',
            description: `${t.description} PROBE_MODEL_EDIT`,
            kind: 'SHARED_PROPOSAL',
            needsAddressed: [],
          },
          { action: 'REMOVE', targetProposalId: t.id, classification: 'PROPOSAL', description: 'PROBE_MODEL_REASON' },
        ]),
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(0);
    expect(result.skippedOperationCount).toBe(4);
    expect(await allRows()).toEqual(before);

    // A refinement of the shared proposal's text: a new private draft beside it, the shared row untouched.
    const refined = await adaDraft(`${sunday.description} for a month`);
    expect(refined).toMatchObject({ shared: false, owner: ids.adaUser });
    expect((await proposals()).find(p => p.id === sunday.id)).toEqual(sunday);
  });

  it('a typed REVISE of Ada’s own draft applies, keeps its need links, and records a fixed reason (PARD-2, H3)', async () => {
    const draft = await adaDraft('one quiet conversation this Friday without the kids in the room', 'SHARED_PROPOSAL', [
      'Appreciation',
    ]);
    const linkLabels = () =>
      run.sql<{ label: string }>(
        `SELECT n.label FROM proposal_need pn JOIN need n ON n.id = pn.need_id WHERE pn.proposal_id = $1`,
        [draft.id],
      );
    expect(await linkLabels()).toEqual([{ label: 'Appreciation' }]);
    const result = await turn({
      userMessage: 'Let us make it Saturday morning instead.',
      structuredProposals: [
        {
          action: 'REVISE',
          targetProposalId: draft.id,
          classification: 'PROPOSAL',
          description: 'one quiet conversation this Saturday morning PROBE_MODEL_EDIT',
          kind: 'SHARED_PROPOSAL',
          needsAddressed: [],
        },
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(1);
    expect((await proposals()).find(p => p.id === draft.id)).toMatchObject({
      description: 'one quiet conversation this Saturday morning PROBE_MODEL_EDIT',
      shared: false,
    });
    expect(await linkLabels()).toEqual([{ label: 'Appreciation' }]);
    const revised = (await revisions(draft.id)).find(r => r.action === 'REVISED')!;
    expect(revised.reason).not.toContain('PROBE');
  });

  it('a typed REMOVE of Ada’s own draft is a soft remove by Ada with a fixed reason', async () => {
    const draft = await adaDraft('a ten minute check-in on Wednesday evenings');
    const result = await turn({
      structuredProposals: [
        { action: 'REMOVE', targetProposalId: draft.id, classification: 'PROPOSAL', description: 'PROBE_MODEL_REASON' },
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(1);
    const [row] = await run.sql<{ status: string; by: string }>(
      `SELECT status::text AS status, removed_by_user_id AS by FROM proposal WHERE id = $1`,
      [draft.id],
    );
    expect(row).toEqual({ status: 'REMOVED', by: ids.adaUser });
    const removed = (await revisions(draft.id)).find(r => r.action === 'REMOVED')!;
    expect(removed.reason).not.toContain('PROBE');
  });

  it('a typed REVISE of Ada’s commitment as a shared proposal keeps it her commitment (work-k5fk.37)', async () => {
    const target = await byPrefix('I will name when I am overloaded');
    expect(target.shared).toBe(false);
    const result = await turn({
      structuredProposals: [
        {
          action: 'REVISE',
          targetProposalId: target.id,
          classification: 'PROPOSAL',
          description: 'name when we are overloaded before either of us disappears',
          kind: 'SHARED_PROPOSAL',
          needsAddressed: [],
        },
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(1);
    expect((await proposals()).find(p => p.id === target.id)).toMatchObject({
      kind: 'INDIVIDUAL_COMMITMENT',
      owner: ids.adaUser,
      description: 'name when we are overloaded before either of us disappears',
    });
  });

  it('reflections, topic-frame restatements and an empty typed block write nothing', async () => {
    const before = await allRows();
    for (const over of [
      { structuredProposals: [{ action: 'IGNORE', classification: 'REFLECTION', description: 'I got sharp' }] },
      {
        topicFrame: "Ada's son leaves his bike on Bob's lawn",
        structuredProposals: [
          {
            action: 'ADD',
            classification: 'PROPOSAL',
            description: "When her son leaves his bike on Bob's lawn, Ada moves it immediately",
            kind: 'INDIVIDUAL_COMMITMENT',
            needsAddressed: [],
          },
        ],
      },
      { structuredProposals: [] },
    ]) {
      const result = await turn(over as never);
      expect(result.appliedOperationCount).toBe(0);
    }
    expect(await allRows()).toEqual(before);
  });

  // Review services#3 (work-k5fk.34): never the partner's row, never a row created for anyone but the caller.
  it('Bob’s capture never edits Ada’s draft nor creates one owned by Ada: each is skipped (services#3)', async () => {
    // Ada's fixture commitment (an earlier test revised its text, so find it by what it is).
    const commitment = (await proposals()).find(
      p => p.kind === 'INDIVIDUAL_COMMITMENT' && p.owner === ids.adaUser && p.source === 'USER_SUBMITTED',
    )!;
    const before = await allRows();
    const result = await turnAs(ids.bobUser, {
      structuredProposals: [
        {
          action: 'REVISE',
          targetProposalId: commitment.id,
          classification: 'PROPOSAL',
          description: 'name it within the hour when overloaded, before disappearing',
          kind: 'INDIVIDUAL_COMMITMENT',
          ownerUserId: ids.adaUser,
          needsAddressed: [],
        },
        { action: 'REMOVE', targetProposalId: commitment.id, classification: 'PROPOSAL', description: 'not needed' },
        {
          action: 'ADD',
          classification: 'PROPOSAL',
          description: 'Ada will call Bob every evening for two weeks',
          kind: 'INDIVIDUAL_COMMITMENT',
          ownerUserId: ids.adaUser,
          needsAddressed: [],
        },
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(0);
    expect(result.skippedOperationCount).toBe(3);
    expect(await allRows()).toEqual(before);
  });

  it('a draft converted to an agreement is never revised or removed by capture (services#3)', async () => {
    const draft = await adaDraft('a shared calendar for the school pickups this term');
    await run.sql(`UPDATE proposal SET status = 'CONVERTED_TO_AGREEMENT' WHERE id = $1`, [draft.id]);
    const before = await allRows();
    const result = await turn({
      structuredProposals: [
        {
          action: 'REVISE',
          targetProposalId: draft.id,
          classification: 'PROPOSAL',
          description: `${draft.description} and the holidays`,
          kind: 'SHARED_PROPOSAL',
          needsAddressed: [],
        },
        { action: 'REMOVE', targetProposalId: draft.id, classification: 'PROPOSAL', description: 'done with it' },
      ] as never,
    });
    expect(result.appliedOperationCount).toBe(0);
    expect(result.skippedOperationCount).toBe(2);
    expect(await allRows()).toEqual(before);
  });

  // AI-12 / Q4: a closure suggestion carries nothing from the message; "complete enough to start" is none.
  it('the closure signal is a content-free suggestion', async () => {
    const stop = await turn({ userMessage: 'PROBE_CHAT_LINE I think we should stop here, no shared agreement.' });
    expect(stop.closureSignal).toEqual({ readyToClose: true });
    const start = await turn({
      userMessage:
        'That feels complete enough to start. I am nervous, but this list feels small enough that I could actually try it.',
    });
    expect(start.closureSignal).toBeUndefined();
  });
});
