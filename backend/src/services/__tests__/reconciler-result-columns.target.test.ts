/**
 * APIB-1 / RLS-1 (work-8xg3): the reconciler's analysis of an attempt stays with the reconciler.
 *
 * RECONCILER_SHOWN_B clone, app as `mwf_app` (identity binding on): the reconciler analysed Ada's attempt about Bob
 * (AWAITING_SHARING, not revealed) and offered Bob a share. Bob is the result's subject, so the row policy lets him
 * see the row; the column grants decide what he reads of it:
 *   - an analysis column (`gap_summary`, what Ada missed about him) is refused (permission denied);
 *   - the share-offer columns his card needs (`suggested_share_reason`) read fine (positive control);
 *   - GET /reconciler/status answers with flags only, no analysis.
 * (POST /reconciler/run's response is covered in reconciler-reader.target.test.ts.)
 *
 * Requires: npx tsx src/testing/golden/cli.ts build RECONCILER_SHOWN_B
 */

import { createHarness, type Harness } from '../../testing/golden/driver';
import { withClient } from '../../testing/golden/db';
import { isTargetShape } from '../../testing/golden/shape';
import { actingAs } from './target-roles';

const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';
const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget("the subject of an unrevealed attempt cannot read the reconciler's analysis of it (RLS-1)", () => {
  let harness: Harness;
  const sql = async <T extends Record<string, unknown>>(text: string): Promise<T[]> =>
    withClient(harness.fixture.target, async c => (await c.query<T>(text)).rows, harness.fixture.database);

  beforeAll(async () => {
    harness = await createHarness({ baseUrl: BASE_URL, stage: 'RECONCILER_SHOWN_B', runId: `rls1_${process.pid}` });
  });
  afterAll(async () => {
    if (harness) await harness.teardown();
  });

  it("the fixture: one result about Ada's unrevealed attempt, Bob its subject", async () => {
    expect(
      await sql(`SELECT s.email AS subject, a.revealed_at IS NULL AS unrevealed
                 FROM reconciler_result r JOIN empathy_attempt a ON a.id = r.attempt_id
                 JOIN "user" s ON s.id = r.subject_user_id`),
    ).toEqual([{ subject: 'bob@e2e.test', unrevealed: true }]);
  });

  // A Prisma query runs when it is awaited, so each one is awaited inside the context that binds Bob.
  it('refuses Bob an analysis column of that result', async () => {
    const { prisma } = await import('../../lib/prisma');
    await expect(
      actingAs(harness.actors.userB!.id, async () => await prisma.$queryRaw`SELECT gap_summary FROM reconciler_result`),
    ).rejects.toThrow(/permission denied/);
  });

  it("reads the share-offer card's columns for Bob (positive control)", async () => {
    const { prisma } = await import('../../lib/prisma');
    const rows = await actingAs(
      harness.actors.userB!.id,
      async () => await prisma.reconcilerResult.findMany({ select: { id: true, suggestedShareReason: true } }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].suggestedShareReason).toMatch(/exhaustion/);
  });

  it('GET /reconciler/status answers with flags only (APIB-1)', async () => {
    const res = await harness.step({
      label: 'reconciler status as bob',
      actor: harness.actors.userB!,
      tables: [],
      call: agent => agent.get(`/api/v1/sessions/${harness.sessionId}/reconciler/status`),
    });
    expect(res.status).toBe(200);
    expect((res.body as { data: object }).data).toEqual({
      sessionId: harness.sessionId,
      hasRun: true,
      pendingShareOffers: 1,
      readyForStage3: false,
    });
  });

  // The request paths that read the result behind Bob's offer work within the narrowed grant: a read of an analysis
  // column would be a permission-denied 500 here.
  it("Bob's share-offer card, pending actions, refinement chat and refine read the result within the grant", async () => {
    const bob = harness.actors.userB!;
    const sid = harness.sessionId;
    const get = (label: string, path: string) =>
      harness.step({ label, actor: bob, tables: [], call: agent => agent.get(`/api/v1/sessions/${sid}${path}`) });
    const post = (label: string, path: string, body: object) =>
      harness.step({
        label,
        actor: bob,
        tables: [],
        asyncBoundary: true,
        call: agent => agent.post(`/api/v1/sessions/${sid}${path}`).send(body),
      });

    const card = await get('share offer as bob', '/reconciler/share-offer');
    expect(card.status).toBe(200);
    const suggestion = (card.body as { data: { suggestion: { offerId: string; reason: string } } }).data.suggestion;
    expect(suggestion.reason).toMatch(/exhaustion/);

    const pending = await get('pending actions as bob', '/pending-actions');
    expect(pending.status).toBe(200);
    expect((pending.body as { data: { actions: { type: string }[] } }).data.actions.map(a => a.type)).toContain(
      'share_offer',
    );

    const chat = await post('refinement chat as bob', '/reconciler/refinement/message', {
      offerId: suggestion.offerId,
      messages: [{ role: 'user', content: 'Can you make it shorter?' }],
    });
    // No LLM fixture answers 'refinement-chat', so the mocked model returns nothing and the handler says so: that
    // answer comes after the offer and its result were read. A refused read lands in the catch-all instead
    // ('Failed to process refinement message').
    expect(chat.status).toBe(500);
    expect((chat.body as { error: { message: string } }).error.message).toBe('Failed to generate response');

    const refine = await post('refine share as bob', '/reconciler/share-offer/respond', {
      action: 'refine',
      refinedContent: 'Make it shorter, please.',
    });
    expect(refine.status).toBe(200);
  });
});
