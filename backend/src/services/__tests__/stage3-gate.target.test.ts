/**
 * TS-12, real roles on a clone of the NEEDS_CONFIRMED target fixture (both in
 * Stage 3, needs confirmed, neither shared): the Stage 3 reveal gate. A "ready to
 * see the lists" turn is answered with canned gate text written by the job,
 * never the model, never partner prose; it advances with the caller's own needs
 * and milestones, and who has shared (need_share — work-keq6: not the
 * needs_shared milestone, which is session-scoped and written for everyone
 * only once all have shared, R33).
 *
 * Replaces resolveStage3GateTurn / saveAiTurnMessage / cleanupFailedStreamTurn
 * in the Prisma-mock suite services/__tests__/stream-turn-persistence.test.ts
 * (the failure cleanup is chat-turn.target.test.ts's).
 * Requires: npx tsx src/testing/golden/cli.ts build NEEDS_CONFIRMED
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun } from './target-roles';
import { parseStreamEvents, type StreamEvent } from '../../../../shared/src/testing/sse-fixtures';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Chunk = { type: 'text'; text: string } | { type: 'done' };

describeTarget('the Stage 3 reveal gate on the target (mwf_app, the gate reply by mwf_ai)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let app: never;
  let request: (a: never) => import('supertest').SuperTest<import('supertest').Test>;
  let bedrock: typeof import('../../lib/bedrock');
  let toolSpy: jest.SpyInstance;
  let streamSpy: jest.SpyInstance;

  beforeAll(async () => {
    run = await openTargetRun('NEEDS_CONFIRMED', `ts12_gate_${process.pid}`);
    ids = await adaAndBob(run);
    process.env.E2E_AUTH_BYPASS = 'true';
    request = (await import('supertest')).default as never;
    const appModule = await import('../../app');
    app = ((appModule as { default?: unknown }).default ?? appModule) as never;
    bedrock = await import('../../lib/bedrock');
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (run) await run.drop();
  });
  beforeEach(() => {
    toolSpy = jest
      .spyOn(bedrock, 'getModelCompletionWithTools')
      .mockResolvedValue({ text: null, toolInvocations: [] } as never);
    streamSpy = jest.spyOn(bedrock, 'getSonnetStreamingResponse');
  });
  afterEach(() => {
    toolSpy.mockRestore();
    streamSpy.mockRestore();
  });

  const stub = (chunks: Chunk[]) =>
    streamSpy.mockImplementation(() =>
      (async function* () {
        for (const c of chunks) yield c;
        yield { type: 'done' };
      })(),
    );

  const turn = async (who: 'ada' | 'bob', body: Record<string, unknown>) => {
    const userId = who === 'ada' ? ids.adaUser : ids.bobUser;
    const res = await request(app)
      .post(`/api/v1/sessions/${ids.session}/messages/stream`)
      .set('x-e2e-user-id', userId)
      .set('x-e2e-user-email', `${who}@e2e.test`)
      .set('Accept', 'text/event-stream')
      .buffer(true)
      .parse((r, cb) => {
        let raw = '';
        r.setEncoding('utf8');
        r.on('data', (c: string) => (raw += c));
        r.on('end', () => cb(null, raw));
      })
      .send(body);
    const raw = String(res.body ?? '');
    return { status: res.status, raw, events: raw.includes('event:') ? parseStreamEvents(raw) : ([] as StreamEvent[]) };
  };
  const ownMessages = async (seat: { sessionId: string; userId: string }) =>
    run.sql<{ role: string; content: string }>(
      `SELECT m.role::text AS role, m.content FROM message m JOIN conversation c ON c.id = m.conversation_id
       WHERE c.session_id = $1 AND c.user_id = $2 ORDER BY m.created_at, m.seq`,
      [seat.sessionId, seat.userId],
    );

  const READY = "I'm ready to see the needs lists";
  let bobLabels: string[] = [];
  const lastAi = async () => {
    const m = await ownMessages(ids.ada);
    return m[m.length - 1];
  };
  const gateTurn = async (expected: string) => {
    stub([{ type: 'text', text: 'PROBE_TS12_MODEL should never stream' }]);
    const t = await turn('ada', { content: READY });
    expect(t.status).toBe(200);
    expect(streamSpy).not.toHaveBeenCalled();
    expect(t.raw).not.toContain('PROBE_TS12_MODEL');
    const ai = await lastAi();
    expect(ai.role).toBe('AI');
    expect(ai.content).toContain(expected);
    for (const label of bobLabels) expect(t.raw + ai.content).not.toContain(label);
    expect(t.events.map(e => e.event)).toContain('complete');
  };

  beforeAll(async () => {
    bobLabels = (
      await run.sql<{ label: string }>(`SELECT label FROM need WHERE session_id = $1 AND user_id = $2`, [
        ids.session,
        ids.bobUser,
      ])
    ).map(r => r.label);
    expect(bobLabels.length).toBeGreaterThan(0);
  });

  it('a non-reveal turn and a negated reveal both go to the model', async () => {
    for (const content of ['I keep thinking about the weekend.', "I'm not ready to see the lists"]) {
      stub([
        { type: 'text', text: '<thinking>t</thinking>\n' },
        { type: 'text', text: 'PROBE_TS12_MODEL_REPLY' },
      ]);
      const t = await turn('ada', { content });
      expect(streamSpy).toHaveBeenCalled();
      expect(t.raw).toContain('PROBE_TS12_MODEL_REPLY');
      streamSpy.mockClear();
    }
  });

  it('the gate advances through own needs, own confirmation, then own share (wait for the partner)', async () => {
    const ms = (seat: { sessionId: string; userId: string }, key: string) =>
      run.sql(
        `INSERT INTO participant_milestone (session_id, user_id, milestone_key) VALUES ($1::uuid, $2::uuid, $3) ON CONFLICT DO NOTHING`,
        [seat.sessionId, seat.userId, key],
      );

    await run.sql(`UPDATE need SET deleted_at = now() WHERE session_id = $1 AND user_id = $2`, [
      ids.session,
      ids.adaUser,
    ]);
    await gateTurn("Let's first put words to what matters most");

    await run.sql(`UPDATE need SET deleted_at = NULL, confirmed_at = NULL WHERE session_id = $1 AND user_id = $2`, [
      ids.session,
      ids.adaUser,
    ]);
    await run.sql(
      `DELETE FROM participant_milestone WHERE session_id = $1 AND user_id = $2 AND milestone_key = 'needs_confirmed'`,
      [ids.session, ids.adaUser],
    );
    await gateTurn('Please review and confirm your needs');

    await run.sql(`UPDATE need SET confirmed_at = now() WHERE session_id = $1 AND user_id = $2`, [
      ids.session,
      ids.adaUser,
    ]);
    await ms(ids.ada, 'needs_confirmed');
    await gateTurn('you can choose to share them');

    // work-keq6: Ada shares, Bob has not. need_share exists, needs_shared does
    // not (R33), so Ada is still in Stage 3 and the gate tells her to wait —
    // the branch the old needs_shared-keyed check could never reach.
    const live = await run.sql<{ id: string }>(
      `SELECT id FROM need WHERE session_id = $1 AND user_id = $2 AND deleted_at IS NULL AND superseded_by_need_id IS NULL`,
      [ids.session, ids.adaUser],
    );
    const as = (r: import('supertest').Test) =>
      r.set('x-e2e-user-id', ids.adaUser).set('x-e2e-user-email', 'ada@e2e.test');
    // AR1-6: the share carries the previewed texts Ada was shown.
    const preview = await as(request(app).post(`/api/v1/sessions/${ids.session}/needs/share-preview`)).send({});
    expect(preview.status).toBe(200);
    const consent = await as(request(app).post(`/api/v1/sessions/${ids.session}/needs/consent`)).send({
      needIds: live.map(n => n.id),
      sharedTexts: preview.body.data.needs,
    });
    expect(consent.status).toBe(200);
    expect(consent.body.data).toMatchObject({ consented: true, waitingForPartner: true, needsRevealReady: false });
    expect(await run.sql(`SELECT 1 FROM participant_milestone WHERE milestone_key = 'needs_shared'`)).toEqual([]);
    const [share] = await run.sql<{ at: Date }>(
      `SELECT min(shared_at) AS at FROM need_share WHERE session_id = $1 AND user_id = $2`,
      [ids.session, ids.adaUser],
    );
    const needs = await as(request(app).get(`/api/v1/sessions/${ids.session}/needs`));
    expect(needs.body.data.sharedAt).toBe(new Date(share.at).toISOString());
    const progress = await as(request(app).get(`/api/v1/sessions/${ids.session}/progress`));
    expect(progress.body.data.myProgress).toMatchObject({ stage: 3 });
    expect(progress.body.data.myProgress.milestones).not.toHaveProperty('needs_shared');
    await gateTurn("We'll wait until your partner has shared theirs");

    // "I shared" does not depend on the session's status: outside ACTIVE the
    // needs list is withheld, the caller's own sharedAt is not (review round 1).
    const [{ status }] = await run.sql<{ status: string }>(`SELECT status::text AS status FROM session WHERE id = $1`, [
      ids.session,
    ]);
    await run.sql(`UPDATE session SET status = 'ABANDONED' WHERE id = $1`, [ids.session]);
    const inactive = await as(request(app).get(`/api/v1/sessions/${ids.session}/needs`));
    expect(inactive.body.data).toMatchObject({ needs: [], sharedAt: new Date(share.at).toISOString() });
    await run.sql(`UPDATE session SET status = $2::session_status WHERE id = $1`, [ids.session, status]);
  });

  it('PINNED (stage shim, work-yk0q): own needs_shared is Stage 3’s terminal milestone, so the caller is in Stage 4 and the gate no longer answers', async () => {
    // needs_shared ends Stage 3 (TERMINAL_MILESTONE); the job writes it for
    // everyone at the last share, so the "both lists ready" branch of
    // getStage3GateResponse stays unreachable. ("Wait for your partner" is
    // reachable since work-keq6 keyed "shared" on need_share: asserted above.)
    await run.sql(
      `INSERT INTO participant_milestone (session_id, user_id, milestone_key) VALUES ($1::uuid, $2::uuid, 'needs_shared') ON CONFLICT DO NOTHING`,
      [ids.session, ids.adaUser],
    );
    stub([
      { type: 'text', text: '<thinking>t</thinking>\n' },
      { type: 'text', text: 'PROBE_TS12_MODEL_REPLY' },
    ]);
    const t = await turn('ada', { content: READY });
    expect(streamSpy).toHaveBeenCalled();
    expect(t.raw).toContain('PROBE_TS12_MODEL_REPLY');
    for (const label of bobLabels) expect(t.raw).not.toContain(label);
  });
});
