/**
 * Golden scenario R4 (choices half): a partner's choices stay hidden until
 * they are shared (plan §4 "choices and needs hidden until shared"; spec §7).
 *
 * Fixture STAGE4_REDESIGN_PARTNER_INACTIVE: Stage 4 inventory; Ada has made
 * and shared her choices (a stance on every shared proposal, as the share gate
 * requires: WILLING on "checkin", NOT_WILLING on "pause"); Bob has made none. Bob chooses (WILLING on both
 * shared proposals) without sharing, Ada reads, Bob sets aside the one open
 * need his choices do not cover and shares, Ada reads again:
 *
 *   before Bob chooses       Ada reads (baseline)
 *   Bob chose, not shared    Ada reads: no partner selection, no partner decision on any card
 *   Bob shared               Ada reads: Bob's decisions visible
 *
 * Probes are Bob's selection rows (today their ids; on the target, where
 * proposal_choice has no id, the instants his choices were written): before
 * sharing they must appear in no read of Ada's. The concept half: every need
 * id `proposal_need` and `need_disposition` name is a `need_share` id.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_PARTNER_INACTIVE
 * Record:   GOLDEN_UPDATE=choices-hidden-until-shared npx jest choices-hidden-until-shared.golden
 *           GOLDEN_UPDATE=choices-hidden-until-shared.concept npx jest choices-hidden-until-shared.golden
 */

import {
  CHOICES_HIDDEN_UNTIL_SHARED_ALLOW,
  CHOICES_HIDDEN_UNTIL_SHARED_BYTE_TARGET_ALLOW,
  CHOICES_HIDDEN_UNTIL_SHARED_KNOWN_LEAKS,
  CHOICES_NEED_LABEL_KNOWN_LEAKS,
  CHOICES_BOB_WRITES_KNOWN_LEAKS,
  ADA_READ_STEPS,
  ADA_SESSION_LIST_STEPS,
  ADA_STAGE4_READ_STEPS,
  BOB_WRITE_STEPS,
  STAGE4_STATE_ROOTS,
} from '../allow-lists/choices-hidden-until-shared';
import { viewName } from '../concept-views';
import { listTables, withClient } from '../db';
import type { ActorRef, Harness, StepResult } from '../driver';
import { appUrlFor, createHarness } from '../driver';
import { findLeaks, fullRead, unexpectedLeakReport } from '../privacy';
import { goldenScenarioChecks, targetFixtureDeltaChecks } from '../scenario-checks';
import { isTargetShape } from '../shape';
import { Client } from 'pg';

const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';

const SCENARIO = 'choices-hidden-until-shared';
const TARGET = isTargetShape();
// TS-11 renames: Stage4ProposalSelection → proposal_choice, Stage4NeedDeclination → need_disposition.
const READ_TABLES = TARGET
  ? ['user', 'message', 'conversation_read_state', 'participant_milestone', 'proposal_choice', 'need_disposition']
  : ['User', 'Message', 'UserVessel', 'StageProgress', 'Stage4ProposalSelection', 'Stage4NeedDeclination'];
// Not 'strategies': GET /strategies shuffled its list on every call (the old
// anonymous pool), so with more than one proposal it could not be a recorded
// baseline. It carries no choices.
const CHOICE_READS = [
  'session',
  'state',
  'progress',
  'messages',
  'stage4',
  'agreements',
  'pending actions',
  'session list',
  'badge count',
];

type Stage4 = {
  data?: {
    partnerSelections?: unknown[];
    partnerSelectionStatus?: string;
    coverageAudit?: Record<'covered' | 'partial' | 'open', Array<{ id: string; note: string | null }>>;
    walkthrough?: { partnerNeeds: Array<{ id: string; label: string }> };
    inventory?: { sharedProposals: Array<{ id: string; needsAddressed: Array<{ id?: string }> }> };
  };
};

jest.setTimeout(600_000);

describe(`golden: ${SCENARIO}`, () => {
  let harness: Harness;
  let steps: StepResult[];
  const phase: Record<string, StepResult[]> = {};
  let bobSelectionProbes: string[] = [];
  let aliases: Array<{ id: string; sameAs: string }> = [];
  const ids: Record<string, string> = {};
  const sql = <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withClient(harness.fixture.target, async c => (await c.query<T>(text, params)).rows, harness.fixture.database);

  beforeAll(async () => {
    harness = await createHarness({
      baseUrl: BASE_URL,
      stage: 'STAGE4_REDESIGN_PARTNER_INACTIVE',
      runId: `${SCENARIO}_${process.pid}`,
      concept: true,
    });
    const { userA: ada, userB: bob } = harness.actors;
    if (!bob) throw new Error('STAGE4_REDESIGN_PARTNER_INACTIVE must seed two users');
    const scope = await listTables(harness.fixture.target, harness.fixture.database);
    const sid = harness.sessionId;
    steps = [];

    let proposal: (prefix: string) => string;
    let openNeedId: string;
    if (TARGET) {
      const rows = await harness.snapshot(['proposal', 'need']);
      proposal = prefix => String(rows.tables.proposal.find(p => String(p.description).startsWith(prefix))!.id);
      const needId = (label: string) => String(rows.tables.need.find(n => n.label === label)!.id);
      openNeedId = needId('Appreciation');
      for (const label of ['Partnership', 'Appreciation', 'Understanding', 'Support']) ids[label] = needId(label);
      ids.pause = proposal('Use a pause phrase');
    } else {
      const fixtureRows = await harness.snapshot([
        'StrategyProposal',
        'Stage4NeedCoverage',
        'IdentifiedNeed',
        'UserVessel',
      ]);
      // A coverage row with no needId stands for the need it covers (the DTOs
      // name the need by the row's id): the owner's need with that label.
      aliases = fixtureRows.tables.Stage4NeedCoverage.flatMap(c => {
        const vessel = fixtureRows.tables.UserVessel.find(v => v.userId === c.sourceUserId);
        const need = fixtureRows.tables.IdentifiedNeed.find(n => n.vesselId === vessel?.id && n.need === c.needLabel);
        return need && !c.needId ? [{ id: String(c.id), sameAs: String(need.id) }] : [];
      });
      proposal = prefix =>
        String(fixtureRows.tables.StrategyProposal.find(p => String(p.description).startsWith(prefix))!.id);
      const open = fixtureRows.tables.Stage4NeedCoverage.find(c => c.needLabel === 'Appreciation')!;
      openNeedId = String(open.needId ?? open.id);
    }
    const read = async (label: string, actor: ActorRef): Promise<StepResult[]> => {
      const r = await fullRead(harness, actor, label, { tables: READ_TABLES, set: 'all', only: CHOICE_READS });
      steps.push(...r);
      return r;
    };
    const post = async (label: string, actor: ActorRef, path: string, body: object): Promise<StepResult> => {
      const s = await harness.step({
        label,
        actor,
        tables: scope,
        call: agent => agent.post(`/api/v1/sessions/${sid}${path}`).send(body),
      });
      steps.push(s);
      return s;
    };

    phase.before = await read('before bob chooses', ada);
    for (const [name, prefix] of [
      ['pause', 'Use a pause phrase'],
      ['checkin', 'Try a Sunday'],
    ] as const) {
      await post(`choose ${name} as bob`, bob, `/stage4/proposals/${proposal(prefix)}/selection`, {
        decision: 'WILLING',
        // work-k5fk.39 F4: the version of the text Bob saw — the fixture's proposals were never edited (version 1).
        expectedVersion: 1,
      });
    }
    if (TARGET) {
      // proposal_choice has no id: the instants Bob's choices were written are their probes (ISO, as a DTO would carry them).
      const iso = (v: unknown) => new Date(`${String(v).replace(' ', 'T')}Z`).toISOString();
      const rows = (await harness.snapshot(['proposal_choice'])).tables;
      bobSelectionProbes = rows.proposal_choice
        .filter(c => c.session_id === harness.sessionId && c.user_id === bob.id)
        .flatMap(c => [iso(c.created_at), iso(c.updated_at)]);
    } else {
      bobSelectionProbes = (await harness.snapshot(['Stage4ProposalSelection'])).tables.Stage4ProposalSelection.filter(
        s => s.userId === bob.id,
      ).map(s => String(s.id));
    }
    phase.unshared = await read('bob chose, not shared', ada);
    // Ada's "Appreciation" is the open need no shared proposal covers: Bob must
    // set it aside before the share gate lets him through.
    await post('set aside open need as bob', bob, `/stage4/needs/${openNeedId}/decline`, {});
    await post('share selections as bob', bob, '/stage4/share-selections', {});
    phase.shared = await read('bob shared', ada);
  });

  afterAll(async () => {
    if (harness) await harness.teardown();
  });

  targetFixtureDeltaChecks({ harness: () => harness, steps: () => steps });
  goldenScenarioChecks({
    scenario: SCENARIO,
    allowList: CHOICES_HIDDEN_UNTIL_SHARED_ALLOW,
    byteTargetAllowList: CHOICES_HIDDEN_UNTIL_SHARED_BYTE_TARGET_ALLOW,
    harness: () => harness,
    steps: () => steps,
    conceptAliases: () => aliases,
  });

  const stage4Of = (p: string) => phase[p].find(s => s.label.includes(': stage4 as'))!.body as Stage4;

  it('every write succeeded and Bob holds two unshared choices before sharing', () => {
    expect(steps.filter(s => !s.label.includes(' as ada@')).map(s => [s.label, s.status])).toEqual([
      ['choose pause as bob', 200],
      ['choose checkin as bob', 200],
      ['set aside open need as bob', 200],
      ['share selections as bob', 200],
    ]);
    expect(bobSelectionProbes).toHaveLength(TARGET ? 4 : 2);
  });

  it("before Bob shares, none of Ada's reads carries his choices (known leaks aside)", () => {
    expect(stage4Of('unshared').data?.partnerSelections).toEqual([]);
    expect(JSON.stringify(stage4Of('unshared'))).not.toContain('"partnerDecisionVisible":"WILLING"');
    const probes = Object.fromEntries(bobSelectionProbes.map((id, i) => [`bob selection ${i + 1}`, id]));
    const observed = findLeaks([...phase.before, ...phase.unshared], probes);
    expect(unexpectedLeakReport(observed, CHOICES_HIDDEN_UNTIL_SHARED_KNOWN_LEAKS)).toEqual({
      unexpected: [],
      stale: [],
    });
  });

  it('after Bob shares, Ada reads his decisions', () => {
    expect(stage4Of('shared').data?.partnerSelectionStatus).toBe('SUBMITTED');
    expect(stage4Of('shared').data?.partnerSelections).toHaveLength(2);
  });

  it("Bob's need labels never reach Ada's reads (known leaks aside)", () => {
    // BOB_NEEDS in this fixture carry no evidence, so labels are the probes.
    // Quoted: a label is a JSON string value; the bare words also occur in
    // coverage notes and proposal text.
    const probes = { 'bob need label Understanding': '"Understanding"', 'bob need label Support': '"Support"' };
    const observed = findLeaks([...phase.before, ...phase.unshared, ...phase.shared], probes);
    expect(unexpectedLeakReport(observed, CHOICES_NEED_LABEL_KNOWN_LEAKS)).toEqual({ unexpected: [], stale: [] });
  });

  it('the step layout matches the indices the allow-list pins', () => {
    expect(ADA_READ_STEPS.every(i => steps[i].label.endsWith(' as ada@e2e.test'))).toBe(true);
    expect(BOB_WRITE_STEPS.map(i => steps[i].label)).toEqual([
      'choose pause as bob',
      'choose checkin as bob',
      'set aside open need as bob',
      'share selections as bob',
    ]);
    expect(steps).toHaveLength(31);
  });

  // Fix round 2: Bob's own write responses return the Stage 4 state too —
  // with Ada's needs in it. Her labels are probes there (KNOWN if they hit).
  it("Ada's need labels never reach Bob's write responses (known leaks aside)", () => {
    const probes = { 'ada need label Partnership': '"Partnership"', 'ada need label Appreciation': '"Appreciation"' };
    const observed = findLeaks(
      BOB_WRITE_STEPS.map(i => steps[i]),
      probes,
    );
    expect(unexpectedLeakReport(observed, CHOICES_BOB_WRITES_KNOWN_LEAKS)).toEqual({ unexpected: [], stale: [] });
  });

  if (!TARGET) {
    // TAUTOLOGICAL ON THE CURRENT SHAPE (fix round 1, I4): the current-shape
    // proposal_need / need_disposition views join old_concept_need_share, and
    // this fixture has no need_share row at all. The real assertion is target-only.
    it('proposal_need and need_disposition are empty on the current shape (the junction check is targetOnly)', () => {
      const last = steps[steps.length - 1].concept!.after!.tables;
      expect(last[viewName('need_share')]).toEqual([]);
      expect(last[viewName('proposal_need')]).toEqual([]);
      expect(last[viewName('need_disposition')]).toEqual([]);
    });
  } else {
    // targetOnly #1.
    it('target: proposal_need and need_disposition are non-empty after the share, naming only need_share ids', () => {
      const last = steps[steps.length - 1].concept!.after!.tables;
      const shareIds = new Set(last[viewName('need_share')].map(r => r.need_id));
      expect(shareIds.size).toBe(4);
      const pn = last[viewName('proposal_need')];
      const nd = last[viewName('need_disposition')];
      expect(pn.length).toBeGreaterThan(0);
      expect(nd.length).toBeGreaterThan(0);
      for (const r of [...pn, ...nd]) expect(shareIds.has(r.need_id)).toBe(true);
      // Bob's "leave for now" is a DECLINED disposition over Ada's shared Appreciation.
      expect(nd).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'DECLINED' })]));
    });

    // Ruling R29 (Q3): the target-computed Stage 4 values the byte allow-list lets differ.
    // TS-11 post-merge: the pairs of the allow-list's fixture deltas and the
    // newly visible / no-longer-visible Stage 4 entries.
    describe('fixture deltas and R29/R30 (allow-list pairs)', () => {
      const body = (n: number) => (steps[n].body as { data: Record<string, any> }).data;
      const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

      // work-keq6: the old milestones.feelHeardConfirmedAt (a fixture delta) is myProgress.milestones.feel_heard.
      it("Ada's state and progress reads carry her feel_heard instant in myProgress.milestones", async () => {
        const [fh] = await sql<{ at: Date }>(
          `SELECT pm.reached_at AS at FROM participant_milestone pm
           JOIN "user" u ON u.id = pm.user_id WHERE u.email = 'ada@e2e.test' AND pm.milestone_key = 'feel_heard'`,
        );
        const reads = steps.filter(st => /: (state|progress) as ada@e2e.test$/.test(st.label));
        expect(reads).toHaveLength(6);
        for (const st of reads) {
          const d = (st.body as { data: Record<string, any> }).data;
          expect((d.progress ?? d).myProgress.milestones.feel_heard).toBe(iso(fh.at));
        }
      });

      it('the session list says unread only for a message after last_viewed_at not sent by the reader', async () => {
        const [u] = await sql<{ n: string }>(
          `SELECT unread_count::text AS n FROM v_conversation_unread v
           JOIN "user" u ON u.id = v.user_id WHERE u.email = 'ada@e2e.test'`,
        );
        for (const n of ADA_SESSION_LIST_STEPS) {
          expect(steps[n].label).toMatch(/: session list as ada@e2e.test$/);
          expect(body(n).items[0].hasUnread).toBe(Number(u.n) > 0);
        }
      });

      it("Bob never reads Ada's unshared individual commitment (proposal RLS); its labels resolved to proposal_need (R30)", async () => {
        const [commitment] = await sql<{ id: string; shared_at: Date | null }>(
          `SELECT id, shared_at FROM proposal WHERE kind = 'INDIVIDUAL_COMMITMENT'`,
        );
        expect(commitment.shared_at).toBeNull();
        for (const n of BOB_WRITE_STEPS) expect(JSON.stringify(steps[n].body)).not.toContain(commitment.id);
        const links = await sql<{ description: string; unresolved: string[]; labels: string[] }>(
          `SELECT p.description, p.unresolved_need_labels AS unresolved,
                  array_agg(n.label::text ORDER BY n.label) AS labels
           FROM proposal p JOIN proposal_need pn ON pn.proposal_id = p.id JOIN need n ON n.id = pn.need_id
           GROUP BY p.id ORDER BY p.created_at`,
        );
        expect(links.map(l => [l.unresolved, l.labels])).toEqual([
          [[], ['Partnership', 'Support']],
          [[], ['Understanding']],
          [[], ['Appreciation']],
          [[], ['Partnership']],
        ]);
      });

      // Pair of privateDraftCardKeys and fixtureProposalsShared (H3, work-3q76): every card's draft facts follow its
      // row and its reader, the fixture's SHARED_PROPOSALs are shared at creation, and removal_reason is gone.
      it('H3: each card’s isShared / canShare / canRemove / origin follow its row and reader; the fixture shares its SHARED_PROPOSALs at creation', async () => {
        const rows = await sql<{
          id: string;
          email: string;
          kind: string;
          status: string;
          source: string;
          shared_at: Date | null;
          created_at: Date;
        }>(
          `SELECT p.id, u.email, p.kind::text AS kind, p.status::text AS status, p.source::text AS source, p.shared_at,
                  p.created_at
           FROM proposal p JOIN "user" u ON u.id = p.created_by_user_id`,
        );
        for (const r of rows) {
          expect({ id: r.id, sharedAt: iso(r.shared_at) }).toEqual({
            id: r.id,
            sharedAt: r.kind === 'SHARED_PROPOSAL' ? iso(r.created_at) : null,
          });
        }
        const [col] = await sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns
           WHERE table_name = 'proposal' AND column_name = 'removal_reason'`,
        );
        expect(col.n).toBe(0);
        let cards = 0;
        for (const root of STAGE4_STATE_ROOTS) {
          const [, n, ...rest] = root.split('.');
          let d = steps[Number(n)] as unknown as Record<string, any>;
          for (const k of rest) d = d[k];
          const reader = /as (\S+@\S+)$/.exec(steps[Number(n)].label)?.[1] ?? 'bob@e2e.test';
          for (const card of [...d.inventory.sharedProposals, ...d.inventory.individualCommitments]) {
            const row = rows.find(r => r.id === card.id)!;
            const mine = row.email === reader;
            expect({ root, id: card.id, ...card }).toMatchObject({
              root,
              id: card.id,
              isShared: row.shared_at !== null,
              canShare: mine && row.shared_at === null && ['ACTIVE', 'REVISED'].includes(row.status),
              canRemove: mine && row.status !== 'CONVERTED_TO_AGREEMENT',
            });
            if (mine) expect(card.origin).toBe(row.source === 'USER_SUBMITTED' ? 'YOU' : row.source);
            else expect(card).not.toHaveProperty('origin');
            cards++;
          }
        }
        expect(cards).toBeGreaterThan(0);
      });

      // The scenario's own pin of the removedProposals pair (REMOVED_PROPOSALS_RULE; H3 review R1 item 9): its one
      // removed proposal is listed on its creator's reads, and on none of the partner's, whose count still says one.
      it('item 9: the removed proposal is on its creator’s removedProposals only; the partner sees the count', async () => {
        const removed = await sql<{ id: string; email: string }>(
          `SELECT p.id, u.email FROM proposal p JOIN "user" u ON u.id = p.created_by_user_id
           WHERE p.status = 'REMOVED'`,
        );
        expect(removed).toHaveLength(1);
        const listedTo = new Set<string>();
        for (const root of STAGE4_STATE_ROOTS) {
          const [, n, ...rest] = root.split('.');
          let d = steps[Number(n)] as unknown as Record<string, any>;
          for (const k of rest) d = d[k];
          const reader = /as (\S+@\S+)$/.exec(steps[Number(n)].label)?.[1] ?? 'bob@e2e.test';
          const list = (d.inventory.removedProposals as Array<{ id: string }>).map(c => c.id);
          expect({ root, list }).toEqual({ root, list: removed[0].email === reader ? [removed[0].id] : [] });
          expect({ root, count: d.inventory.removedProposalCount }).toEqual({ root, count: 1 });
          if (list.length > 0) listedTo.add(reader);
        }
        expect([...listedTo]).toEqual([removed[0].email]);
      });

      // Pair of the removedEntry on Ada's unaddressedNeeds (H3, owner decision Q3): her "Appreciation" is covered
      // only by her own unshared commitment — addressed on her own screen, and only there.
      it('H3/Q3: Ada’s Appreciation, covered only by her own draft, is addressed on her screen (onlyMyDrafts), not unaddressed', () => {
        for (const n of ADA_STAGE4_READ_STEPS) {
          const d = body(n);
          expect(d.inventory.unaddressedNeeds.map((x: { id: string }) => x.id)).not.toContain(ids.Appreciation);
          const audit = d.coverageAudit;
          const row = [...audit.covered, ...audit.partial, ...audit.open].find(
            (x: { id: string }) => x.id === ids.Appreciation,
          );
          expect(row).toMatchObject({ hasProposal: true, onlyMyDrafts: true });
        }
        for (const n of BOB_WRITE_STEPS) {
          const audit = body(n).state.coverageAudit;
          const row = [...audit.covered, ...audit.partial, ...audit.open].find(
            (x: { id: string }) => x.id === ids.Appreciation,
          );
          expect(audit.open.map((x: { id: string }) => x.id)).toContain(ids.Appreciation);
          expect(row).toMatchObject({ hasProposal: false, onlyMyDrafts: false, coveringProposalIds: [] });
        }
      });

      // Pair of adaStanceOnPause and the initial proposal_choice / expires_at rules (review R2-3, work-3q76): the
      // fixture is a state the share gate allows, Ada reads SUBMITTED (not REVISING), and Bob reads her stances only
      // once he has shared.
      it('R2-3: Ada holds a shared stance on every ACTIVE shared proposal; Bob reads it only once he has shared', async () => {
        const choices = await sql<{ proposal_id: string; decision: string; shared_at: Date | null; updated_at: Date }>(
          `SELECT c.proposal_id, c.decision::text AS decision, c.shared_at, c.updated_at FROM proposal_choice c
           JOIN "user" u ON u.id = c.user_id WHERE u.email = 'ada@e2e.test' AND c.replaced_at IS NULL`,
        );
        const gated = await sql<{ id: string }>(
          `SELECT id FROM proposal WHERE kind = 'SHARED_PROPOSAL' AND status = 'ACTIVE' AND shared_at IS NOT NULL`,
        );
        expect(gated.length).toBeGreaterThan(1);
        for (const p of gated) {
          const c = choices.find(x => x.proposal_id === p.id);
          expect({ proposal: p.id, shared: c?.shared_at != null }).toEqual({ proposal: p.id, shared: true });
        }
        const decisionOf = (pid: string) => choices.find(c => c.proposal_id === pid)?.decision;
        expect(decisionOf(ids.pause)).toBe('NOT_WILLING');
        expect(choices).toHaveLength(2);

        // Ada's reads: her own two stances, each on its card, SUBMITTED in the SELECTION phase until Bob shares.
        for (const n of ADA_STAGE4_READ_STEPS) {
          const d = body(n);
          expect(d.mySelectionStatus).toBe('SUBMITTED');
          expect(d.phase).toBe(n === 27 ? 'OUTCOME_REVIEW' : 'SELECTION');
          expect(
            d.mySelections.map((s: { proposalId: string; decision: string }) => [s.proposalId, s.decision]).sort(),
          ).toEqual(choices.map(c => [c.proposal_id, c.decision]).sort());
          for (const card of d.inventory.sharedProposals) expect(card.myDecision).toBe(decisionOf(card.id));
        }
        expect(body(5).inventory.sharedProposals[0].id).toBe(ids.pause);

        // Bob's writes: Ada is SUBMITTED; her stances are hidden until he shares (9, 10, 20), visible at 21.
        for (const n of BOB_WRITE_STEPS) {
          const s = body(n).state;
          expect(s.partnerSelectionStatus).toBe('SUBMITTED');
          const visible = n === 21;
          expect(s.partnerSelections.map((p: { proposalId: string }) => p.proposalId).sort()).toEqual(
            visible ? choices.map(c => c.proposal_id).sort() : [],
          );
          for (const card of s.inventory.sharedProposals) {
            if (visible) expect(card.partnerDecisionVisible).toBe(decisionOf(card.id));
            else expect(card).not.toHaveProperty('partnerDecisionVisible');
          }
        }
        const pause = body(21).state.partnerSelections.find((p: { proposalId: string }) => p.proposalId === ids.pause);
        expect(pause).toEqual({
          proposalId: ids.pause,
          decision: 'NOT_WILLING',
          sharedAt: iso(choices.find(c => c.proposal_id === ids.pause)!.shared_at),
        });

        // The expiry rank shift: the value is the scenario's EXPIRES (seven days after the invitation), later than
        // every choice instant the extra row added.
        const [inv] = await sql<{ created_at: Date; expires_at: Date }>(
          `SELECT created_at, expires_at FROM invitation`,
        );
        expect(inv.expires_at.getTime() - inv.created_at.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
        for (const c of choices) expect(c.updated_at.getTime()).toBeLessThan(inv.expires_at.getTime());
      });

      it("the fixture's VALIDATED attempts are revealed at their submission (revealedAtFor)", async () => {
        const rows = await sql<{ s: Date; r: Date | null }>(
          `SELECT submitted_at AS s, revealed_at AS r FROM empathy_attempt`,
        );
        expect(rows).toHaveLength(2);
        for (const r of rows) expect(iso(r.r)).toBe(iso(r.s));
      });

      // Pair of stage4ComputedRules' proposalGroups mayDiffer (fix round 3): at
      // every Stage 4 root, the phase's needs are in need.created_at order, the
      // current need is the first of them, and each group holds exactly the
      // cards addressing it under the group's filter (buildWalkthrough), in the
      // proposals' creation order.
      it('at every Stage 4 root the current need is the phase’s first shared need by creation, and each group is exactly its cards', async () => {
        const needRows = await sql<{ id: string; email: string }>(
          `SELECT n.id, u.email FROM need n JOIN need_share s ON s.need_id = n.id
           JOIN "user" u ON u.id = n.user_id
           ORDER BY n.created_at, n.id`,
        );
        const proposalOrder = (await sql<{ id: string }>(`SELECT id FROM proposal ORDER BY created_at, id`)).map(
          r => r.id,
        );
        const byCreation = (ids: string[]) =>
          [...ids].sort((a, b) => proposalOrder.indexOf(a) - proposalOrder.indexOf(b));
        type Card = {
          id: string;
          kind: string;
          sourceLabel: string;
          needsAddressed: Array<{ id?: string; label: string }>;
        };
        expect(STAGE4_STATE_ROOTS).toHaveLength(7);
        let grouped = 0;
        for (const root of STAGE4_STATE_ROOTS) {
          const [, n, ...rest] = root.split('.');
          let d = steps[Number(n)] as unknown as Record<string, any>;
          for (const k of rest) d = d[k];
          // Ada's reads end `as ada@e2e.test`; Bob's writes `as bob`.
          const reader = /as (\S+@\S+)$/.exec(steps[Number(n)].label)?.[1] ?? 'bob@e2e.test';
          const w = d.walkthrough;
          const phaseList: Array<{ id: string }> = w.phase === 'PARTNER_NEEDS' ? w.partnerNeeds : w.ownNeeds;
          const owner = w.phase === 'PARTNER_NEEDS' ? (e: string) => e !== reader : (e: string) => e === reader;
          expect({ root, phase: w.phase }).toEqual({
            root,
            phase: expect.stringMatching(/^(MY_NEEDS|PARTNER_NEEDS)$/),
          });
          expect({ root, ids: phaseList.map(x => x.id) }).toEqual({
            root,
            ids: needRows.filter(r => owner(r.email)).map(r => r.id),
          });
          expect({ root, current: w.currentNeed?.id }).toEqual({ root, current: phaseList[0].id });
          const cards: Card[] = [...d.inventory.sharedProposals, ...d.inventory.individualCommitments];
          const label = w.currentNeed.label.toLowerCase();
          const forCurrent = cards.filter(c =>
            c.needsAddressed.some(x => x.id === w.currentNeed.id || x.label.toLowerCase() === label),
          );
          const filters: Record<string, (c: Card) => boolean> =
            w.phase === 'PARTNER_NEEDS'
              ? {
                  partner_may_do: c => c.kind === 'INDIVIDUAL_COMMITMENT' && c.sourceLabel === 'PARTNER',
                  shared_options: c => c.kind === 'SHARED_PROPOSAL',
                  your_prior_suggestions: c => c.sourceLabel === 'YOU',
                }
              : {
                  you_suggested: c => c.sourceLabel === 'YOU',
                  partner_suggested: c => c.sourceLabel === 'PARTNER',
                  ai_suggested: c => c.sourceLabel === 'AI',
                };
          expect({ root, keys: w.proposalGroups.map((g: { key: string }) => g.key) }).toEqual({
            root,
            keys: Object.keys(filters),
          });
          for (const g of w.proposalGroups as Array<{ key: string; proposals: Card[] }>) {
            expect({ root, group: g.key, ids: g.proposals.map(p => p.id) }).toEqual({
              root,
              group: g.key,
              ids: byCreation(forCurrent.filter(filters[g.key]).map(c => c.id)),
            });
            grouped += g.proposals.length;
          }
        }
        // Not vacuous: the groups hold cards.
        expect(grouped).toBeGreaterThan(0);
      });

      it('the rank-shifted instants are their rows’ instants', async () => {
        const choices = await sql<{
          email: string;
          proposal_id: string;
          created_at: Date;
          updated_at: Date;
          shared_at: Date | null;
        }>(
          `SELECT u.email, c.proposal_id, c.created_at, c.updated_at, c.shared_at FROM proposal_choice c
           JOIN "user" u ON u.id = c.user_id WHERE c.replaced_at IS NULL`,
        );
        const of = (email: string, pid: string) => choices.find(c => c.email === email && c.proposal_id === pid)!;
        for (const n of ADA_STAGE4_READ_STEPS) {
          const sel = body(n).mySelections[0];
          expect(sel.updatedAt).toBe(iso(of('ada@e2e.test', sel.proposalId).updated_at));
        }
        const share = body(21).state;
        // work-k5fk.39 F8: a partner selection carries its share time only — never when the row was made or updated.
        const ps = share.partnerSelections[0];
        expect(ps.sharedAt).toBe(iso(of('ada@e2e.test', ps.proposalId).shared_at));
        expect(ps).not.toHaveProperty('selectedAt');
        expect(ps).not.toHaveProperty('updatedAt');
        expect(ps).not.toHaveProperty('note');
        const [latest] = await sql<{ at: Date }>(
          `SELECT max(updated_at) AS at FROM proposal WHERE NOT (kind = 'INDIVIDUAL_COMMITMENT' AND shared_at IS NULL)`,
        );
        expect(share.inventory.updatedAt).toBe(iso(latest.at));
      });
    });

    it('target: Partnership is PARTIAL before Bob chooses (only Ada is WILLING), COVERED once he has shared', () => {
      const ids0 = (p: string, k: 'covered' | 'partial' | 'open') => stage4Of(p).data!.coverageAudit![k].map(r => r.id);
      expect(ids0('before', 'partial')).toContain(ids.Partnership);
      // Bob's unshared WILLING does not move it (choices hidden until choices_shared).
      expect(ids0('unshared', 'partial')).toContain(ids.Partnership);
      expect(ids0('shared', 'covered')).toContain(ids.Partnership);
      // The coverage note has no table: dropped.
      for (const p of ['before', 'unshared', 'shared']) {
        const audit = stage4Of(p).data!.coverageAudit!;
        for (const r of [...audit.covered, ...audit.partial, ...audit.open]) expect(r.note).toBeNull();
      }
    });

    it("target: Bob's Understanding appears in Ada's walkthrough by its shared text, because 'pause' covers it", async () => {
      const [u] = await sql<{ shared_text: string }>(`SELECT shared_text FROM need_share WHERE need_id = $1`, [
        ids.Understanding,
      ]);
      for (const p of ['before', 'unshared', 'shared']) {
        const s = stage4Of(p).data!;
        expect(s.walkthrough!.partnerNeeds).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: ids.Understanding, label: u.shared_text })]),
        );
        const pause = s.inventory!.sharedProposals.find(card => card.id === ids.pause)!;
        expect(pause.needsAddressed.map(n => n.id)).toContain(ids.Understanding);
      }
    });

    // targetOnly #2: closure names only need_share ids — an open SHARED need is
    // in v_session_closure_items, an UNSHARED one never. Runs after the golden
    // checks (outside the recorded steps), on the same run database.
    it('target: closing Stage 4 lists an open shared need in the closure items and never an unshared one', async () => {
      const [bobP] = await sql<{ session_id: string; user_id: string }>(
        `SELECT p.session_id, p.user_id FROM participant p JOIN "user" u ON u.id = p.user_id WHERE u.email = 'bob@e2e.test'`,
      );
      const [unshared] = await sql<{ id: string }>(
        `INSERT INTO need (session_id, user_id, label, category, ai_confidence, confirmed_at)
         VALUES ($1, $2, 'PROBE_UNSHARED_AT_CLOSE', 'MEANING', 0.9, now()) RETURNING id`,
        [bobP.session_id, bobP.user_id],
      );
      const [open] = await sql<{ id: string }>(
        `INSERT INTO need (session_id, user_id, label, category, ai_confidence, confirmed_at)
         VALUES ($1, $2, 'PROBE_OPEN_AT_CLOSE', 'MEANING', 0.9, now()) RETURNING id`,
        [bobP.session_id, bobP.user_id],
      );
      await sql(
        `INSERT INTO consent (session_id, user_id, need_id, decision, decided_at)
         VALUES ($1, $2, $3::uuid, 'GRANTED', now())`,
        [bobP.session_id, bobP.user_id, open.id],
      );
      // Bob shares his own need (app.need_share is the owner's since work-k5fk.10.5).
      const app = new Client({ connectionString: appUrlFor(harness.fixture.target, harness.fixture.database) });
      await app.connect();
      try {
        await app.query('BEGIN');
        await app.query("SELECT set_config('app.current_user_id', $1, true)", [bobP.user_id]);
        await app.query(`SELECT app.need_share($1::uuid, 'An open shared need at closure')`, [open.id]);
        await app.query('COMMIT');
      } finally {
        await app.end();
      }
      const close = await harness.step({
        label: 'close as ada (outside the recorded steps)',
        actor: harness.actors.userA,
        tables: [],
        call: agent => agent.post(`/api/v1/sessions/${harness.sessionId}/stage4/close`).send({}),
      });
      expect(close.status).toBe(200);
      const [items] = await sql<{ open_need_ids: string[] }>(
        `SELECT open_need_ids FROM v_session_closure_items WHERE session_id = $1`,
        [harness.sessionId],
      );
      expect(items.open_need_ids).toContain(open.id);
      expect(items.open_need_ids).not.toContain(unshared.id);
      const shareIds = (await sql<{ need_id: string }>(`SELECT need_id FROM need_share`)).map(r => r.need_id);
      for (const id of items.open_need_ids) expect(shareIds).toContain(id);
      expect(JSON.stringify(close.body)).not.toContain('PROBE_OPEN_AT_CLOSE');
      expect(JSON.stringify(close.body)).not.toContain('PROBE_UNSHARED_AT_CLOSE');
    });
  }
});
