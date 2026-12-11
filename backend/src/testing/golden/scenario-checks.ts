/**
 * Golden harness — the checks every recorded scenario makes, as one call.
 *
 * `session-read` and `empathy-reveal` spell these out inline; the TS-5
 * privacy scenarios (R1–R7) share them through `goldenScenarioChecks` so each
 * file carries only what is particular to its scenario. Must be called inside
 * a `describe` whose `beforeAll` sets up the harness and runs the steps.
 */

import { TOPIC_FRAME } from '../fixture-scenarios/scenarios';
import type { AllowList } from './allow-lists/types';
import type { Harness, StepResult } from './driver';
import { withClient } from './db';
import { isTargetShape } from './shape';
import { conceptGoldenName, recordOrVerify, recordOrVerifyConcept } from './runner';

export function goldenScenarioChecks(opts: {
  scenario: string;
  allowList: AllowList;
  harness: () => Harness;
  steps: () => StepResult[];
  /** See `recordOrVerifyConcept`'s `aliases`. */
  conceptAliases?: () => Array<{ id: string; sameAs: string }>;
  /**
   * TS-10: on the TARGET shape the byte-level golden is compared under this
   * allow-list (recordOrVerify's `targetAllowList`); required there.
   */
  byteTargetAllowList?: AllowList;
  /** TS-12: see recordOrVerify's `fixtureLabelsFirst` (target only). */
  byteFixtureLabels?: boolean;
  /** TS-12: see recordOrVerify's `extraLabels` (read when the checks run). */
  byteExtraLabels?: () => Record<string, string>;
}): void {
  const { scenario, allowList } = opts;
  const byte = () => ({
    scenario,
    harness: opts.harness(),
    steps: opts.steps(),
    tiedOrder: allowList.rules,
    targetAllowList: opts.byteTargetAllowList,
    fixtureLabelsFirst: isTargetShape() && opts.byteFixtureLabels === true,
    extraLabels: opts.byteExtraLabels?.(),
  });

  it('every identifier resolves to a structural label', async () => {
    const report = await recordOrVerify(byte());
    expect(report.unresolved).toEqual([]);
  });

  it('matches the recorded baseline', async () => {
    const report = await recordOrVerify(byte());
    if (report.recorded) {
      expect(process.env.GOLDEN_UPDATE?.split(',')).toContain(scenario);
      return;
    }
    if (report.diff) throw new Error(`Golden mismatch for "${scenario}":\n${report.diff}`);
    expect(report.diff).toBeNull();
  });

  it('matches the normalised concept baseline under its allow-list', async () => {
    const report = await recordOrVerifyConcept({
      scenario,
      harness: opts.harness(),
      steps: opts.steps(),
      allowList,
      aliases: opts.conceptAliases?.(),
    });
    expect(report.unresolved).toEqual([]);
    if (report.recorded) {
      expect(process.env.GOLDEN_UPDATE?.split(',')).toContain(conceptGoldenName(scenario));
      return;
    }
    if (report.violations.length) {
      throw new Error(`Normalised baseline mismatch for "${scenario}":\n${report.violations.join('\n')}`);
    }
    expect(report.unmatchedRules).toEqual([]);
  });

  it('every step reached quiescence (a timed-out step is not a baseline)', () => {
    expect(
      opts
        .steps()
        .filter(s => !s.settled)
        .map(s => s.label),
    ).toEqual([]);
  });
}

/**
 * TS-10, target shape only: the pair of `TARGET_MESSAGE_STAGE_RULE` — every
 * message a read returns carries its owner's stage at the message instant,
 * computed here independently from the run database's milestones. The
 * owner is the step's reader (`… as <email>`).
 */
export function targetMessageStageChecks(opts: { harness: () => Harness; steps: () => StepResult[] }): void {
  const run = isTargetShape() ? it : it.skip;
  run("mayDiffer pair: each message's DTO stage is its owner's stage at the message instant", async () => {
    const h = opts.harness();
    // Imported here, never at module load: stage-shim imports lib/prisma, whose
    // client must be created after the harness repoints DATABASE_URL.
    const { stageAt } = await import('../../services/stage-shim');
    const rows = await withClient(
      h.fixture.target,
      async c =>
        (
          await c.query<{ email: string; key: string; at: Date }>(
            `SELECT u.email, pm.milestone_key AS key, pm.reached_at AS at
             FROM participant_milestone pm JOIN "user" u ON u.id = pm.user_id
             WHERE pm.session_id = $1`,
            [h.sessionId],
          )
        ).rows,
      h.fixture.database,
    );
    const byEmail = new Map<string, Array<{ key: string; reachedAt: Date }>>();
    for (const r of rows)
      byEmail.set(r.email, [...(byEmail.get(r.email) ?? []), { key: r.key, reachedAt: new Date(r.at) }]);
    let checked = 0;
    for (const step of opts.steps()) {
      const email = /as (\S+)$/.exec(step.label)?.[1];
      const data = (step.body as { data?: { messages?: unknown } } | undefined)?.data;
      if (!email || !data?.messages) continue;
      const list = (
        Array.isArray(data.messages) ? data.messages : ((data.messages as { messages?: unknown[] }).messages ?? [])
      ) as Array<{
        stage: number;
        timestamp: string;
      }>;
      for (const m of list) {
        expect({ step: step.label, at: m.timestamp, stage: m.stage }).toEqual({
          step: step.label,
          at: m.timestamp,
          // Every fixture inviter reaches invitation_sent at journey start (scenarios.ts), so none is pending.
          stage: stageAt(byEmail.get(email) ?? [], new Date(m.timestamp), { invitationPending: false }),
        });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
}

/**
 * work-9klf, target shape only: the pairs of `TARGET_TOPIC_FRAME_RULES` and
 * `TARGET_TOPIC_FRAME_INITIAL_RULES` (raw values, before the masks):
 *   - the restored session row holds `TOPIC_FRAME`, confirmed;
 *   - every invitation a read returns carries `TOPIC_FRAME`, confirmed at the
 *     invitation's own messageConfirmedAt (confirmTopicFrame stamps both with
 *     one instant), and that is the restored row's instant.
 */
export function targetTopicFrameChecks(opts: {
  harness: () => Harness;
  steps: () => StepResult[];
  /** The scenario reads the invitation (default true): at least one read is checked. */
  invitationReads?: boolean;
}): void {
  const run = isTargetShape() ? it : it.skip;
  run("fixtureMask pair: a sent session's topic frame is confirmed at the invitation's message instant", () => {
    const initial = opts.harness().conceptInitial;
    const rows = initial?.tables.old_concept_session ?? [];
    expect(rows.map(r => ({ frame: r.topic_frame, confirmed: typeof r.topic_frame_confirmed_at }))).toEqual([
      { frame: TOPIC_FRAME, confirmed: 'string' },
    ]);
    // Snapshot text is UTC without a zone (snapshot.ts).
    const restoredAt = new Date(`${String(rows[0].topic_frame_confirmed_at).replace(' ', 'T')}Z`).toISOString();
    let checked = 0;
    for (const step of opts.steps()) {
      const inv = (step.body as { data?: { invitation?: Record<string, unknown> } } | undefined)?.data?.invitation;
      if (!inv || !('topicFrame' in inv)) continue;
      expect({ step: step.label, frame: inv.topicFrame, at: inv.topicFrameConfirmedAt }).toEqual({
        step: step.label,
        frame: TOPIC_FRAME,
        at: inv.messageConfirmedAt,
      });
      expect({ step: step.label, at: inv.topicFrameConfirmedAt }).toEqual({ step: step.label, at: restoredAt });
      checked++;
    }
    if (opts.invitationReads === false) expect(checked).toBe(0);
    else expect(checked).toBeGreaterThan(0);
  });
}

/**
 * work-keq6, target shape only: the pair of `MILESTONE_DTO_RULES` /
 * `milestoneMapMask` — the raw values the comparator only admits. For every
 * progress DTO a read returns (GET /progress, GET /state):
 *   - `myProgress.milestones` is EXACTLY the reader's participant_milestone
 *     rows reached by the end of the step (key → reachedAt ISO);
 *   - `partnerProgress.milestones`, when present, is EXACTLY the partner's
 *     rows reached by then ∩ PARTNER_VISIBLE_BY_STAGE (a LITERAL copy, so
 *     widening the production table fails here) of the stage the DTO
 *     reports — never wider than the old partner gates (privacy);
 *   - `witnessStartedAt` is the reader's stage-0 completion (stage shim),
 *     null before stage 1.
 * The reader is the step's `… as <email>`. From `partnerLeftFromStep` on the
 * partner has left (R5): their map must be empty.
 */
/**
 * The partner milestones the old per-stage gate JSON exposed (current stage
 * only), written out LITERALLY — never imported from stage-shim, so a wider
 * production PARTNER_VISIBLE_MILESTONES fails targetMilestoneChecks (and
 * stage-shim.test pins the production constant to this table).
 */
export const PARTNER_VISIBLE_BY_STAGE: Record<number, readonly string[]> = {
  0: ['compact_signed', 'invitation_sent'],
  1: ['feel_heard'],
  2: ['empathy_validated'],
  3: ['needs_confirmed', 'needs_validated', 'needs_shared'],
  4: ['choices_shared'],
};

export function targetMilestoneChecks(opts: {
  harness: () => Harness;
  steps: () => StepResult[];
  partnerLeftFromStep?: number;
}): void {
  const run = isTargetShape() ? it : it.skip;
  run(
    'milestones pair: progress DTO maps are the participant_milestone rows (partner: old-gate keys only)',
    async () => {
      const h = opts.harness();
      // Imported here, never at module load (see targetMessageStageChecks).
      const { stageCompletedAt } = await import('../../services/stage-shim');
      const rows = await withClient(
        h.fixture.target,
        async c =>
          (
            await c.query<{ email: string; key: string; at: Date }>(
              `SELECT u.email, pm.milestone_key AS key, pm.reached_at AS at
             FROM participant_milestone pm JOIN "user" u ON u.id = pm.user_id
             WHERE pm.session_id = $1`,
              [h.sessionId],
            )
          ).rows,
        h.fixture.database,
      );
      const emails = [...new Set(rows.map(r => r.email))];
      const reachedBy = (email: string | undefined, until: string): Array<{ key: string; reachedAt: Date }> =>
        rows
          .filter(r => r.email === email && new Date(r.at).toISOString() <= until)
          .map(r => ({ key: r.key, reachedAt: new Date(r.at) }));
      const asMap = (ms: Array<{ key: string; reachedAt: Date }>) =>
        Object.fromEntries(ms.map(m => [m.key, m.reachedAt.toISOString()]));
      const shares = await withClient(
        h.fixture.target,
        async c =>
          (
            await c.query<{ email: string; at: Date; revoked: Date | null }>(
              `SELECT u.email, ns.shared_at AS at, ns.revoked_at AS revoked
             FROM need_share ns JOIN "user" u ON u.id = ns.user_id
             WHERE ns.session_id = $1`,
              [h.sessionId],
            )
          ).rows,
        h.fixture.database,
      );
      let checked = 0;
      for (const [index, step] of opts.steps().entries()) {
        const email = /as (\S+)$/.exec(step.label)?.[1];
        const data = (step.body as { data?: Record<string, unknown> } | undefined)?.data;
        // GET /needs `sharedAt`: the reader's earliest share live at the step's end (NEEDS_SHARED_AT_RULE),
        // whatever the session's status (the needs list may be withheld; the own share is not).
        if (email && /: needs as \S+$/.test(step.label) && data && 'sharedAt' in data) {
          const until = new Date(step.window.to).toISOString();
          const live = shares
            .filter(r => r.email === email && new Date(r.at).toISOString() <= until)
            .filter(r => r.revoked === null || new Date(r.revoked).toISOString() > until)
            .map(r => new Date(r.at).toISOString())
            .sort();
          expect({ step: step.label, sharedAt: data.sharedAt }).toEqual({
            step: step.label,
            sharedAt: live[0] ?? null,
          });
          checked++;
          continue;
        }
        const progress = (data?.progress ?? data) as
          | {
              myProgress?: { stage: number; milestones?: Record<string, string> };
              partnerProgress?: { stage: number; milestones?: Record<string, string> };
              witnessStartedAt?: string | null;
            }
          | undefined;
        if (!email || !progress?.myProgress || !('witnessStartedAt' in progress)) continue;
        const until = new Date(step.window.to).toISOString();
        const mine = reachedBy(email, until);
        const partner = emails.find(e => e !== email);
        const partnerLeft = opts.partnerLeftFromStep !== undefined && index >= opts.partnerLeftFromStep;
        expect({ step: step.label, mine: progress.myProgress.milestones }).toEqual({
          step: step.label,
          mine: asMap(mine),
        });
        const stage1 = progress.myProgress.stage >= 1 ? stageCompletedAt(0, mine, { invitationPending: false }) : null;
        expect({ step: step.label, witnessStartedAt: progress.witnessStartedAt }).toEqual({
          step: step.label,
          witnessStartedAt: stage1?.toISOString() ?? null,
        });
        const p = progress.partnerProgress;
        if (p && p.milestones !== undefined) {
          const visible: readonly string[] = PARTNER_VISIBLE_BY_STAGE[p.stage] ?? [];
          const want = partnerLeft ? [] : reachedBy(partner, until).filter(m => visible.includes(m.key));
          // invitation_sent is `true`, never its instant (old partner gate: invitationSent without an instant).
          const wantMap: Record<string, string | true> = asMap(want);
          if (wantMap.invitation_sent !== undefined) wantMap.invitation_sent = true;
          expect({ step: step.label, partner: p.milestones }).toEqual({ step: step.label, partner: wantMap });
        }
        checked++;
      }
      expect(checked).toBeGreaterThan(0);
    },
  );
}

/**
 * TS-10, target shape only: the pairs of `TARGET_COMPACT_SIGNED_MASK` and
 * `TARGET_CONSENT_TARGET_ID_RULE`.
 *   - every `state` read's compact `mySignedAt` / `partnerSignedAt` is the
 *     reader's / partner's `compact_signed` instant (raw, before the mask);
 *   - every consent record a read returns names its row's arc target.
 */
export function targetFixtureDeltaChecks(opts: {
  harness: () => Harness;
  steps: () => StepResult[];
  /**
   * TS-12 (R5): from this step index on the partner has LEFT (account
   * deletion): their compact instant is no longer shown (null), as today.
   */
  partnerLeftFromStep?: number;
}): void {
  const run = isTargetShape() ? it : it.skip;
  const q = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
    const h = opts.harness();
    return withClient(h.fixture.target, async c => (await c.query<T>(sql, params)).rows, h.fixture.database);
  };

  targetTopicFrameChecks(opts);
  targetMilestoneChecks(opts);

  run("fixtureMask pair: compact signedAt is each signer's compact_signed instant", async () => {
    const signed = await q<{ email: string; at: Date }>(
      `SELECT u.email, pm.reached_at AS at FROM participant_milestone pm
       JOIN "user" u ON u.id = pm.user_id WHERE pm.milestone_key = 'compact_signed'`,
    );
    const at = (email: string) => signed.find(s => s.email === email)?.at;
    const iso = (d?: Date) => (d ? new Date(d).toISOString() : null);
    let checked = 0;
    for (const [index, step] of opts.steps().entries()) {
      const d = (
        step.body as
          | { data?: { compact?: { mySignedAt?: unknown; partnerSignedAt?: unknown }; mySignedAt?: unknown } }
          | undefined
      )?.data;
      const partnerLeft = opts.partnerLeftFromStep !== undefined && index >= opts.partnerLeftFromStep;
      // GET /state nests them under `compact`; GET /compact/status returns them at the top.
      const compact =
        d?.compact ?? (d && 'mySignedAt' in d ? (d as { mySignedAt?: unknown; partnerSignedAt?: unknown }) : undefined);
      const email = /as (\S+)$/.exec(step.label)?.[1];
      if (!compact || !email) continue;
      const partner = signed.find(s => s.email !== email)?.email;
      expect({ step: step.label, my: compact.mySignedAt, partner: compact.partnerSignedAt }).toEqual({
        step: step.label,
        my: iso(at(email)),
        partner: partner && !partnerLeft ? iso(at(partner)) : null,
      });
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });

  // Pair of REMOVED_PROPOSALS_RULE (allow-lists/common.ts; H3 review R1 item 9): every inventory's removedProposals
  // is exactly its reader's own REMOVED proposals — never the partner's — each card REMOVED and the reader's to restore
  // (canRemove: its creator's alone). No scenario
  // removes or restores a proposal in its steps, so the rows' final status is the status at every step.
  run('removedProposals pair: each inventory lists exactly its reader’s own removed proposals', async () => {
    const rows = await q<{ id: string; email: string }>(
      `SELECT p.id, u.email FROM proposal p JOIN "user" u ON u.id = p.created_by_user_id
       WHERE p.status = 'REMOVED'`,
    );
    for (const step of opts.steps()) {
      type Inventory = { removedProposals?: Array<{ id: string; status: string; canRemove?: boolean }> };
      const data = (step.body as { data?: { inventory?: Inventory; state?: { inventory?: Inventory } } } | undefined)
        ?.data;
      const inventory = data?.inventory ?? data?.state?.inventory;
      if (!inventory || !('removedProposals' in inventory)) continue;
      // A read names its reader by email; a write step ends "as <name>" (the fixtures' users are <name>@e2e.test).
      const reader =
        /as (\S+@\S+)$/.exec(step.label)?.[1] ?? `${/ as (\w+)$/.exec(step.label)?.[1] ?? '<unknown>'}@e2e.test`;
      const cards = inventory.removedProposals ?? [];
      expect({ step: step.label, ids: cards.map(c => c.id).sort() }).toEqual({
        step: step.label,
        ids: rows
          .filter(r => r.email === reader)
          .map(r => r.id)
          .sort(),
      });
      for (const c of cards)
        expect({ step: step.label, status: c.status, canRemove: c.canRemove }).toEqual({
          step: step.label,
          status: 'REMOVED',
          canRemove: true,
        });
    }
    // Not every scenario reads Stage 4; choices-hidden-until-shared pins a non-empty list.
  });

  run("mayDiffer pair: a consent record's targetId is its row's arc target", async () => {
    const rows = await q<{ id: string; target: string }>(
      `SELECT id, coalesce(need_id, empathy_attempt_id, proposal_id, share_offer_id, review_id)::text AS target FROM consent`,
    );
    const byId = new Map(rows.map(r => [r.id, r.target]));
    for (const step of opts.steps()) {
      const data = (step.body as { data?: { records?: unknown[]; pendingRequests?: unknown[] } } | undefined)?.data;
      for (const r of [...(data?.records ?? []), ...(data?.pendingRequests ?? [])] as Array<{
        id: string;
        targetId: string;
      }>) {
        expect({ step: step.label, id: r.id, targetId: r.targetId }).toEqual({
          step: step.label,
          id: r.id,
          targetId: byId.get(r.id),
        });
      }
    }
  });
}

/**
 * TS-10, target shape only: the pairs of `notifiedOnce` and `roundTwoInstants`.
 *   - the stamped offer carries delivery_notified_at, and the later reads
 *     count 0;
 *   - each empathy-status / partner-empathy instant listed is its row's
 *     submitted_at (the current round's for an author, the revealed round's
 *     for a subject).
 */
export function roundAndNotificationChecks(opts: {
  harness: () => Harness;
  steps: () => StepResult[];
  notified?: { stampStep: number; laterReads: number[] };
  instantReads?: number[];
}): void {
  const run = isTargetShape() ? it : it.skip;
  const q = async <T extends Record<string, unknown>>(sql: string): Promise<T[]> => {
    const h = opts.harness();
    return withClient(h.fixture.target, async c => (await c.query<T>(sql)).rows, h.fixture.database);
  };
  if (opts.notified) {
    run('notifiedOnce pair: the delivery is stamped once and counted once', async () => {
      const steps = opts.steps();
      const [offer] = await q<{ stamped: boolean }>(
        `SELECT delivery_notified_at IS NOT NULL AS stamped FROM context_share_offer`,
      );
      expect(offer.stamped).toBe(true);
      const count = (i: number) => (steps[i].body as { data: { sentTabUpdates: number } }).data.sentTabUpdates;
      expect(count(opts.notified!.stampStep)).toBe(1);
      for (const i of opts.notified!.laterReads) expect(count(i)).toBe(0);
    });
  }
  if (opts.instantReads) {
    run("roundTwoInstants pair: every attempt instant a read returns is its row's submitted_at", async () => {
      const rows = await q<{ id: string; at: Date }>(`SELECT id, submitted_at AS at FROM empathy_attempt`);
      const at = new Map(rows.map(r => [r.id, new Date(r.at).toISOString()]));
      const steps = opts.steps();
      for (const i of opts.instantReads!) {
        const d = (steps[i].body as { data: Record<string, { id: string; sharedAt: string } | null> }).data;
        for (const key of ['myAttempt', 'partnerAttempt', 'attempt']) {
          const a = d[key];
          if (a)
            expect({ step: steps[i].label, key, sharedAt: a.sharedAt }).toEqual({
              step: steps[i].label,
              key,
              sharedAt: at.get(a.id),
            });
        }
      }
    });
  }
}

/**
 * TS-10, target shape only: the pair of `authorAnalysisClosed` — at the
 * author's reads the closed values are exactly: no reconciler result in the
 * empathy status, no analysis of her direction and no offer count in the
 * reconciler status, `hasRun` false, and the summary's "has not run yet".
 */
export function authorClosureChecks(opts: {
  steps: () => StepResult[];
  empathyStatus?: number[];
  reconcilerStatus?: number[];
  summary?: number[];
  /** The author whose reads these are (TS-12: R5's Bob; default Ada). */
  email?: string;
}): void {
  const run = isTargetShape() ? it : it.skip;
  const who = (opts.email ?? 'ada@e2e.test').replace(/[.@]/g, m => '\\' + m);
  run('closure pair: the author reads no analysis of her attempt and no offer (R6/R7 closed)', () => {
    const steps = opts.steps();
    const data = (i: number) => (steps[i].body as { data?: Record<string, unknown> }).data ?? {};
    for (const i of opts.empathyStatus ?? []) {
      expect(steps[i].label).toMatch(new RegExp(`: empathy status as ${who}$`));
      expect(data(i).myReconcilerResult).toBeNull();
    }
    for (const i of opts.reconcilerStatus ?? []) {
      expect(steps[i].label).toMatch(new RegExp(`: reconciler status as ${who}$`));
      // APIB-1: flags only, never an analysis.
      expect(data(i)).toEqual({
        sessionId: expect.any(String),
        hasRun: false,
        pendingShareOffers: 0,
        readyForStage3: false,
      });
    }
    for (const i of opts.summary ?? []) {
      expect(steps[i].label).toMatch(new RegExp(`: reconciler summary as ${who}$`));
      expect((steps[i].body as { error?: { message?: string } }).error?.message).toBe('Reconciler has not run yet');
    }
  });
}

/**
 * TS-10, target shape only: the pair of `mockTurnIndex` — the streamed step's
 * text is the canned response the mock serves at the caller's own turn count
 * (fixture `user-a-full-journey`, index = own USER CHAT turns − 1).
 */
export function mockIndexChecks(opts: {
  harness: () => Harness;
  steps: () => StepResult[];
  step: number;
  email: string;
}): void {
  const run = isTargetShape() ? it : it.skip;
  run('mockTurnIndex pair: the streamed text is the fixture response at the caller’s turn count', async () => {
    const h = opts.harness();
    const [{ n }] = await withClient(
      h.fixture.target,
      async c =>
        (
          await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM message m
             JOIN "user" u ON u.id = m.sender_user_id WHERE u.email = $1 AND m.role = 'USER' AND m.kind = 'CHAT'`,
            [opts.email],
          )
        ).rows,
      h.fixture.database,
    );
    const { getFixtureResponseByIndex } = await import('../../lib/e2e-fixtures');
    const served = getFixtureResponseByIndex('user-a-full-journey', n - 1);
    const text = (opts.steps()[opts.step].sse ?? [])
      .filter(e => e.event === 'chunk' || (e.data as { text?: string })?.text)
      .map(e => (e.data as { text?: string }).text ?? '')
      .join('');
    // The visible text is the canned response without its hidden <thinking> block.
    const visible = served
      .replace(/<thinking>[\s\S]*?<\/thinking>/, '')
      .trim()
      .split('\n')[0];
    expect(text).toContain(visible);
  });
}
