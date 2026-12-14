/**
 * TS-13, real roles with FIELD_ENCRYPTION_KEY set, on a clone of the
 * STAGE4_REDESIGN_PARTNER_INACTIVE target fixture: the needs / repair /
 * follow-up encrypted columns, each written by its real writer (mwf_app with
 * identity binding on, mwf_job for the job's writers), are ciphertext at rest
 * and read back as plaintext — through the model API and through every raw
 * reader (v_need_shared, proposal_choice, the closure's proposal read).
 *
 * The share moments of the writer-principal rule call the W13 hook
 * (lib/share-moments.ts reencryptForSession): need share, choices shared,
 * a SHARED check-in.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_PARTNER_INACTIVE
 */

import { COVERAGE, expectSealed } from './encryption-at-rest';
import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(240_000);

describeTarget('encryption at rest: needs, repair and follow-up columns (FIELD_ENCRYPTION_KEY set, real roles)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ctx: typeof import('../../lib/request-context');
  let moments: typeof import('../../lib/share-moments');
  let hook: jest.SpyInstance;
  let store: typeof import('../stage4-store');
  let prisma: typeof import('../../lib/prisma').prisma;
  const proposal: Record<string, string> = {};
  let probeProposalId = '';
  const proven = new Set<string>();
  const asUser = <T>(userId: string, fn: () => Promise<T>): Promise<T> =>
    ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId }, async () => await fn());
  const momentsCalled = (moment: string) =>
    hook.mock.calls
      .filter(([e]) => (e as { moment: string }).moment === moment)
      .map(([e, client]) => {
        // fix round 1 (minor 6): every hook runs inside the share's transaction, which it is handed
        expect(client).toBeDefined();
        return e;
      });

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_PARTNER_INACTIVE', `ts13_repair_${process.pid}`);
    ids = await adaAndBob(run);
    ctx = await import('../../lib/request-context');
    moments = await import('../../lib/share-moments');
    store = await import('../stage4-store');
    ({ prisma } = await import('../../lib/prisma'));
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
  // jest.config restoreMocks: spies are restored before every test, so the hook spy is per test
  beforeEach(() => {
    hook = jest.spyOn(moments, 'reencryptForSession');
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (run) await run.drop();
  });

  it('need.label / need.evidence (captureSingleNeedForUser, model API as mwf_app): sealed, read back', async () => {
    const needs = await import('../needs');
    const { need } = await asUser(ids.bobUser, () =>
      needs.captureSingleNeedForUser(ids.session, ids.bobUser, {
        need: 'Connection',
        category: 'CONNECTION' as never,
        description: 'PROBE_TS13_NEED_LABEL',
        evidence: ['PROBE_TS13_EVIDENCE quote'],
      }),
    );
    await expectSealed(run, 'need', 'label', `id = $1`, [need.id]);
    await expectSealed(run, 'need', 'evidence', `id = $1`, [need.id]);
    const own = await asUser(ids.bobUser, () => needs.listOwnNeeds(ids.bob));
    const back = own.find(n => n.id === need.id);
    expect(back).toMatchObject({ label: 'PROBE_TS13_NEED_LABEL', evidence: ['PROBE_TS13_EVIDENCE quote'] });
    proven.add('need.label');
    proven.add('need.evidence');
  });

  it('need_share.shared_text (shareNeeds → app.need_share as the owner, mwf_app): sealed; every raw reader of v_need_shared decrypts; the hook runs', async () => {
    const [need] = await run.sql<{ id: string }>(
      `INSERT INTO need (label, category, ai_confidence, confirmed_at, user_id, session_id)
       VALUES ('PROBE_TS13_SHARE_LABEL', 'MEANING', 0.9, now(), $1::uuid, $2::uuid) RETURNING id`,
      [ids.bobUser, ids.session],
    );
    hook.mockClear();
    const share = await import('../needs-share');
    await asUser(ids.bobUser, () =>
      share.shareNeeds({
        sessionId: ids.session,
        seat: ids.bob,
        needs: [
          {
            id: need.id,
            label: 'PROBE_TS13_SHARE_LABEL',
            category: 'MEANING' as never,
            evidence: [],
            sharedText: share.fallbackSharedText('PROBE_TS13_SHARE_LABEL', 'MEANING' as never),
          },
        ],
      }),
    );
    await expectSealed(run, 'need_share', 'shared_text', `need_id = $1`, [need.id]);
    const expected = share.fallbackSharedText('PROBE_TS13_SHARE_LABEL', 'MEANING' as never);
    // listSharedNeeds (needs-share.ts), loadStage4Needs (stage4-store.ts): raw reads of v_need_shared
    const listed = await asUser(ids.adaUser, () => share.listSharedNeeds(ids.session));
    expect(listed.find(n => n.needId === need.id)?.sharedText).toBe(expected);
    const s4 = await asUser(ids.adaUser, () => store.loadStage4Needs(ids.session, ids.ada));
    expect(s4.find(n => n.id === need.id)?.sharedText).toBe(expected);
    // context-assembler.ts: the third raw reader
    const assembler = await import('../context-assembler');
    const bundle = await asUser(ids.adaUser, () =>
      assembler.buildContextForParticipant(ids.ada, {
        intent: {
          intent: 'stage_enforcement',
          depth: 'full',
          reason: 'test',
          threshold: 0.6,
          maxCrossSession: 0,
          allowCrossSession: false,
          surfaceStyle: 'silent',
        } as never,
      }),
    );
    expect(JSON.stringify(bundle)).not.toContain('enc:v1:');
    expect(JSON.stringify(bundle)).toContain(expected);
    // W13 hook at the share moment
    expect(momentsCalled('need-share')).toEqual([
      { moment: 'need-share', sessionId: ids.session, rows: [{ table: 'need_share', id: need.id }] },
    ]);
    proven.add('need_share.shared_text');
  });

  it('proposal.description (a typed capture ADD as mwf_app): sealed, read back by the model API', async () => {
    // POST /strategies is retired (Q5, H3 work-3q76): Bob's chat capture writes his private draft through the app client.
    const capture = await import('../stage4-capture.service');
    const added = await asUser(ids.bobUser, () =>
      capture.captureStage4Turn({
        sessionId: ids.session,
        userId: ids.bobUser,
        messageId: '019a0000-0000-7000-8000-0000000000ee',
        userMessage: 'ok',
        aiResponse: 'Noted.',
        structuredProposals: [
          {
            action: 'ADD',
            classification: 'PROPOSAL',
            description: 'PROBE_TS13_PROPOSAL take a walk on Sundays',
            kind: 'SHARED_PROPOSAL',
            needsAddressed: ['Partnership'],
            duration: 'PROBE_TS13_DURATION two weeks',
            measureOfSuccess: 'PROBE_TS13_MEASURE we both feel rested',
          },
        ] as never,
      }),
    );
    expect(added.appliedOperationCount).toBe(1);
    const [row] = await run.sql<{ id: string }>(
      `SELECT p.id::text FROM proposal p JOIN proposal_revision r ON r.proposal_id = p.id AND r.action = 'CREATED'
       WHERE p.session_id = $1 AND p.created_by_user_id = $2 ORDER BY p.created_at DESC LIMIT 1`,
      [ids.session, ids.bobUser],
    );
    probeProposalId = row.id;
    await expectSealed(run, 'proposal', 'description', `id = $1`, [row.id]);
    const p = await asUser(ids.bobUser, () => store.loadProposal(row.id));
    expect(p?.description).toBe('PROBE_TS13_PROPOSAL take a walk on Sundays');
    proven.add('proposal.description');
    // Capture stores no unmatched label (review R1-7): 'Partnership' is Ada's private label, which Bob reads only as
    // shared text, so it resolves to nothing and is dropped. The column's remaining writer is the sub-chat resolve,
    // through setProposalNeeds with its unresolved labels: write it that way, as Bob (mwf_app), to prove it sealed.
    const [dropped] = await run.sql<{ n: number }>(
      `SELECT cardinality(unresolved_need_labels)::int AS n FROM proposal WHERE id = $1`,
      [row.id],
    );
    expect(dropped.n).toBe(0);
    await asUser(ids.bobUser, () => store.setProposalNeeds(prisma, row.id, [], ['Partnership']));
    // R46: duration, measure of success, the unresolved need labels (proposal.removal_reason is gone: H3)
    for (const column of ['duration', 'measure_of_success', 'unresolved_need_labels']) {
      await expectSealed(run, 'proposal', column, `id = $1`, [row.id]);
      proven.add(`proposal.${column}`);
    }
    const back = await asUser(ids.bobUser, () =>
      prisma.proposal.findUnique({
        where: { id: row.id },
        select: { duration: true, measureOfSuccess: true, unresolvedNeedLabels: true },
      }),
    );
    expect(back).toMatchObject({
      duration: 'PROBE_TS13_DURATION two weeks',
      measureOfSuccess: 'PROBE_TS13_MEASURE we both feel rested',
    });
    // The label the sub-chat path wrote reads back in the clear through the model API.
    expect(back?.unresolvedNeedLabels).toEqual(['Partnership']);
  });

  it('fix round 2 (R47): a captured REVISE and REMOVE keep the model text out of proposal_revision.reason; a fixed marker in the encrypted after', async () => {
    const capture = await import('../stage4-capture.service');
    const asBob = <T>(fn: () => Promise<T>) => asUser(ids.bobUser, fn);
    for (const structuredProposals of [
      [
        {
          action: 'REVISE',
          targetProposalId: probeProposalId,
          classification: 'PROPOSAL',
          description: 'take a long walk together every Sunday morning',
          kind: 'SHARED_PROPOSAL',
          needsAddressed: [],
        },
      ],
      [
        {
          action: 'REMOVE',
          targetProposalId: probeProposalId,
          classification: 'PROPOSAL',
          description: 'PROBE_REASON',
        },
      ],
    ]) {
      const r = await asBob(() =>
        capture.captureStage4Turn({
          sessionId: ids.session,
          userId: ids.bobUser,
          messageId: '019a0000-0000-7000-8000-0000000000ef',
          userMessage: 'Please PROBE_CHAT',
          aiResponse: 'Noted.',
          structuredProposals: structuredProposals as never,
        }),
      );
      expect(r.appliedOperationCount).toBe(1);
    }
    const rows = await run.sql<{ action: string; reason: string | null; after: unknown; before: unknown }>(
      `SELECT action::text AS action, reason, after, before FROM proposal_revision
       WHERE proposal_id = $1 AND action IN ('REVISED', 'REMOVED') ORDER BY created_at, id`,
      [probeProposalId],
    );
    expect(rows.map(r => r.action)).toEqual(['REVISED', 'REMOVED']);
    for (const r of rows) {
      // the marker column never holds anyone's text; the row nowhere holds it in plaintext
      expect(r.reason).toBeNull();
      expect(JSON.stringify(r)).not.toContain('Please');
      expect(JSON.stringify(r)).not.toContain('PROBE_TS13_PROPOSAL');
    }
    await expectSealed(run, 'proposal_revision', 'after', `proposal_id = $1 AND action IN ('REVISED', 'REMOVED')`, [
      probeProposalId,
    ]);
    await expectSealed(run, 'proposal_revision', 'before', `proposal_id = $1 AND action IN ('REVISED', 'REMOVED')`, [
      probeProposalId,
    ]);
    // Decrypted, the revision holds the proposal's snapshot and a fixed reason, never the chat turn or the model's
    // reason text (H3, work-3q76; work-k5fk.32 S1 sweep).
    const back = await asBob(() =>
      prisma.proposalRevision.findMany({
        where: { proposalId: probeProposalId, action: { in: ['REVISED', 'REMOVED'] } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { action: true, after: true },
      }),
    );
    expect(back.map(b => (b.after as { description?: string }).description)).toEqual([
      'take a long walk together every Sunday morning',
      'take a long walk together every Sunday morning',
    ]);
    for (const b of back) {
      expect(JSON.stringify(b.after)).not.toContain('Please');
      expect(JSON.stringify(b.after)).not.toContain('PROBE_REASON');
      expect((b.after as Record<string, unknown>).capturedFromUserMessage).toBeUndefined();
    }
    const removed = await asBob(() =>
      prisma.proposal.findUnique({ where: { id: probeProposalId }, select: { status: true } }),
    );
    expect(removed).toEqual({ status: 'REMOVED' });
  });

  it('proposal_choice.note (recordChoice, raw INSERT as mwf_app): sealed; loadVisibleChoices (raw) decrypts; sharing calls the hook', async () => {
    await asUser(ids.bobUser, async () =>
      store.recordChoice({
        proposalId: proposal.checkin,
        expectedVersion: await versionOf(run, proposal.checkin),
        seat: ids.bob,
        decision: 'WILLING',
        note: 'PROBE_TS13_NOTE yes',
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
    await expectSealed(
      run,
      'proposal_choice',
      'note',
      `proposal_id = $1 AND session_id = $2 AND user_id = $3 AND replaced_at IS NULL`,
      [proposal.checkin, ids.session, ids.bobUser],
    );
    const own = await asUser(ids.bobUser, () => store.loadVisibleChoices(ids.session, ids.bob));
    expect(own.find(c => c.proposalId === proposal.checkin)?.note).toBe('PROBE_TS13_NOTE yes');
    hook.mockClear();
    await asUser(ids.bobUser, () => store.shareChoices(ids.bob));
    expect(momentsCalled('choices-shared')).toEqual([
      expect.objectContaining({ moment: 'choices-shared', sessionId: ids.session }),
    ]);
    const seenByAda = await asUser(ids.adaUser, () => store.loadVisibleChoices(ids.session, ids.ada));
    expect(seenByAda.find(c => c.userId === ids.bobUser && c.proposalId === proposal.checkin)?.note).toBe(
      'PROBE_TS13_NOTE yes',
    );
    proven.add('proposal_choice.note');
  });

  it('agreement.description, session_closure.summary, follow_up.summary (closeStage4, raw INSERTs as mwf_worker): sealed, plaintext on read', async () => {
    await asUser(ids.adaUser, async () =>
      store.recordChoice({
        proposalId: proposal.individual,
        expectedVersion: await versionOf(run, proposal.individual),
        seat: ids.ada,
        decision: 'WILLING',
      }),
    );
    await asUser(ids.adaUser, async () =>
      store.recordChoice({
        proposalId: proposal.pause,
        expectedVersion: await versionOf(run, proposal.pause),
        seat: ids.ada,
        decision: 'NOT_WILLING',
      }),
    );
    // the agreed proposal carries a duration and a measure (R46), set by its creator through the model API
    const [creator] = await run.sql<{ user_id: string }>(
      `SELECT pr.created_by_user_id AS user_id FROM proposal pr WHERE pr.id = $1`,
      [proposal.checkin],
    );
    await asUser(creator.user_id, () =>
      prisma.proposal.update({
        where: { id: proposal.checkin },
        data: { duration: 'PROBE_TS13_AGREED_DURATION', measureOfSuccess: 'PROBE_TS13_AGREED_MEASURE' },
      }),
    );
    // The edit sent "checkin" back to "needs agreement" (T-proposal-substance-edit, work-k5fk.39): both choose it
    // again and share, so it can form the agreement.
    for (const [user, seat] of [
      [ids.adaUser, ids.ada],
      [ids.bobUser, ids.bob],
    ] as const) {
      await asUser(user, async () =>
        store.recordChoice({
          proposalId: proposal.checkin,
          expectedVersion: await versionOf(run, proposal.checkin),
          seat,
          decision: 'WILLING',
        }),
      );
      await asUser(user, () => store.shareChoices(seat));
    }
    const closure = await import('../stage4-closure');
    const result = await asUser(ids.adaUser, () => closure.closeStage4({ sessionId: ids.session, seat: ids.ada }));
    expect(result.agreementIds).toHaveLength(1);
    await expectSealed(run, 'agreement', 'description', `id = $1`, [result.agreementIds[0]]);
    await expectSealed(run, 'session_closure', 'summary', `session_id = $1`, [ids.session]);
    await expectSealed(run, 'follow_up', 'summary', `session_id = $1`, [ids.session]);
    // the closure read the proposals raw (stage4-closure.ts) and decrypted them:
    // the agreement and the summary hold the proposal's plaintext, not its ciphertext
    const [fixtureProposal] = await run.sql<{ description: string }>(`SELECT description FROM proposal WHERE id = $1`, [
      proposal.checkin,
    ]);
    const agreements = await asUser(ids.adaUser, () => store.loadAgreements(ids.session));
    expect(agreements.map(a => a.description)).toEqual([fixtureProposal.description]);
    // R46: duration / measure copied from the (raw-read, decrypted) proposal; the revision snapshots
    await expectSealed(run, 'agreement', 'duration', `id = $1`, [result.agreementIds[0]]);
    await expectSealed(run, 'agreement', 'measure_of_success', `id = $1`, [result.agreementIds[0]]);
    expect(agreements.map(a => [a.duration, a.measureOfSuccess])).toEqual([
      ['PROBE_TS13_AGREED_DURATION', 'PROBE_TS13_AGREED_MEASURE'],
    ]);
    await expectSealed(run, 'proposal_revision', 'before', `proposal_id = $1 AND action = 'CONVERTED'`, [
      proposal.checkin,
    ]);
    await expectSealed(run, 'proposal_revision', 'after', `proposal_id = $1 AND action = 'CONVERTED'`, [
      proposal.checkin,
    ]);
    const revision = await asUser(ids.adaUser, () =>
      prisma.proposalRevision.findFirst({
        where: { proposalId: proposal.checkin, action: 'CONVERTED' },
        select: { before: true, after: true },
      }),
    );
    expect(revision?.after).toEqual({ agreementId: result.agreementIds[0], status: 'CONVERTED_TO_AGREEMENT' });
    for (const c of [
      'agreement.duration',
      'agreement.measure_of_success',
      'proposal_revision.before',
      'proposal_revision.after',
    ])
      proven.add(c);
    const closed = await asUser(ids.adaUser, () => store.loadClosure(ids.session));
    expect(closed?.summary).toEqual(expect.any(String));
    expect(closed?.summary).not.toContain('enc:v1:');
    const tending = await import('../tending.service');
    const entries = await asUser(ids.adaUser, () => tending.listTendingEntries(ids.session, ids.adaUser));
    expect(JSON.stringify(entries)).not.toContain('enc:v1:');
    expect(JSON.stringify(entries)).toContain('Check in on the shared agreement');
    proven.add('agreement.description');
    proven.add('session_closure.summary');
    proven.add('follow_up.summary');
  });

  it('follow_up_note.content (createTendingBetweenPeriodNote, model API): sealed, read back', async () => {
    const tending = await import('../tending.service');
    const note = await asUser(ids.adaUser, () =>
      tending.createTendingBetweenPeriodNote({
        sessionId: ids.session,
        userId: ids.adaUser,
        content: 'PROBE_TS13_NOTE_BETWEEN',
      }),
    );
    await expectSealed(run, 'follow_up_note', 'content', `id = $1`, [note.id]);
    const notes = await asUser(ids.adaUser, () => tending.listTendingBetweenPeriodNotes(ids.session, ids.adaUser));
    expect(notes.find(n => n.id === note.id)?.content).toBe('PROBE_TS13_NOTE_BETWEEN');
    proven.add('follow_up_note.content');
  });

  it('follow_up_checkin.payload (envelope) / reflection_summary (submitTendingCheckin, model API): sealed; a SHARED check-in calls the hook', async () => {
    const tending = await import('../tending.service');
    const [{ due_at }] = await run.sql<{ due_at: Date }>(`SELECT max(scheduled_for) AS due_at FROM follow_up`);
    await tending.openDueTendingEntries(new Date(due_at.getTime() + 1000));
    const [shared] = await run.sql<{ id: string }>(
      `SELECT id FROM follow_up WHERE type = 'SCHEDULED_SHARED_AGREEMENT' AND status = 'OPEN'`,
    );
    // AR1-3: a SHARED check-in carries no reflection (a private note instead), so reflection_summary is proven on
    // an INDIVIDUAL follow-up of Ada's, checked in on in the same submission.
    const [individual] = await run.sql<{ id: string }>(
      `INSERT INTO follow_up (session_id, type, scope, owner_user_id, status, scheduled_for, opened_at)
       VALUES ($1::uuid, 'SCHEDULED_INDIVIDUAL_COMMITMENT', 'INDIVIDUAL', $2::uuid, 'OPEN', now(), now()) RETURNING id`,
      [ids.session, ids.adaUser],
    );
    hook.mockClear();
    const result = await asUser(ids.adaUser, () =>
      tending.submitTendingCheckin({
        sessionId: ids.session,
        userId: ids.adaUser,
        orientations: {
          whatWorked: { reflection: 'PROBE_TS13_REFLECTION we planned Sunday' },
          whereMoreSupport: { reflection: '' },
          whatComesNext: { continueChoice: 'EXTEND' as never },
        },
        entryOutcomes: [{ tendingEntryId: shared.id, followThroughStatus: 'HAPPENED' as never }],
        reminders: [
          {
            scope: 'PRIVATE' as never,
            remindAt: new Date(Date.now() + 86_400_000).toISOString(),
            note: 'PROBE_TS13_REMINDER',
          },
        ],
      }),
    );
    expect(result.checkin?.id).toEqual(expect.any(String));
    // R46: the reminder's note (user key)
    await expectSealed(run, 'reminder', 'note', `user_id = $1 AND note IS NOT NULL`, [ids.adaUser]);
    const reminder = await asUser(ids.adaUser, () =>
      prisma.reminder.findFirst({ where: { userId: ids.adaUser, note: { not: null } }, select: { note: true } }),
    );
    expect(reminder?.note).toBe('PROBE_TS13_REMINDER');
    proven.add('reminder.note');
    await expectSealed(run, 'follow_up_checkin', 'payload', `follow_up_id = $1`, [shared.id]);
    await expectSealed(run, 'follow_up_checkin', 'reflection_summary', `follow_up_id = $1`, [individual.id]);
    const checkin = await asUser(ids.adaUser, () =>
      prisma.followUpCheckin.findFirst({
        where: { followUpId: shared.id },
        select: { payload: true, reflectionSummary: true },
      }),
    );
    expect(checkin?.reflectionSummary).toBeNull();
    const own = await asUser(ids.adaUser, () =>
      prisma.followUpCheckin.findFirst({ where: { followUpId: individual.id }, select: { reflectionSummary: true } }),
    );
    expect(own?.reflectionSummary).toContain('PROBE_TS13_REFLECTION');
    expect(Object.keys(checkin?.payload as object).sort()).toEqual([
      'adjustments',
      'carriedNotes',
      'entryOutcomes',
      'needOutcomes',
      'partialClosures',
      'responses',
    ]);
    expect(momentsCalled('checkin-shared-submit')).toEqual([
      {
        moment: 'checkin-shared-submit',
        sessionId: ids.session,
        rows: [{ table: 'follow_up_checkin', id: expect.any(String) }],
      },
    ]);
    proven.add('follow_up_checkin.payload');
    proven.add('follow_up_checkin.reflection_summary');
  });

  it('covers every needs/repair/follow-up column of the map', () => {
    expect([...proven].sort()).toEqual([...COVERAGE.repair].sort());
  });
});
