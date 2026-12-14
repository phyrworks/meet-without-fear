/**
 * M5 (AI-5, work-vvcv): a "refine" of a share suggestion delivers nothing. The model's rewrite becomes the offer's
 * suggestion and comes back to the subject; only the subject's later accept shares it — the exact text they were
 * shown. Before the fix the rewrite was delivered to the partner in the same call, unseen by the sharer.
 *
 * RECONCILER_SHOWN_B clone (Bob holds an open offer on Ada's round), over HTTP as mwf_app; delivery as mwf_ai. The
 * model is stubbed at reconciler/analysis getSonnetJson.
 */

import { createHash } from 'crypto';
import { createHarness, type Harness } from '../../testing/golden/driver';
import { withClient } from '../../testing/golden/db';
import { isTargetShape } from '../../testing/golden/shape';
import { decryptColumnValue } from '../../lib/prisma-encryption-middleware';

const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';
const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const REWRITE = 'M5_PROBE_REWRITE: I felt alone that week.';
/** AR1-12: what a device sends to name the suggestion it showed — SHA-256 hex of the text as the API returned it. */
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
let originalSuggestion = '';

describeTarget(
  'share suggestion refine: nothing is delivered until the subject accepts what they were shown (M5)',
  () => {
    let harness: Harness;
    const rows = async <T extends Record<string, unknown>>(sql: string): Promise<T[]> =>
      withClient(harness.fixture.target, async c => (await c.query<T>(sql)).rows, harness.fixture.database);
    const respond = (body: Record<string, unknown>) =>
      harness.step({
        label: `respond ${String(body.action)} as bob`,
        actor: harness.actors.userB!,
        tables: [],
        call: agent => agent.post(`/api/v1/sessions/${harness.sessionId}/reconciler/share-offer/respond`).send(body),
      });
    const offer = async () => {
      const [o] = await rows<{ status: string; delivery: string; suggested: string | null }>(
        `SELECT status::text AS status, delivery_status::text AS delivery, suggested_content AS suggested
       FROM context_share_offer`,
      );
      return { ...o, suggested: decryptColumnValue('context_share_offer', 'suggested_content', o.suggested) };
    };
    const sharedToAda = async () =>
      (
        await rows<{ content: string }>(
          `SELECT m.content FROM message m JOIN conversation c ON c.id = m.conversation_id
         JOIN "user" u ON u.id = c.user_id WHERE u.email = 'ada@e2e.test' AND m.kind = 'SHARED_CONTEXT'`,
        )
      ).map(r => decryptColumnValue('message', 'content', r.content));
    const consents = () => rows(`SELECT decision::text AS decision FROM consent WHERE share_offer_id IS NOT NULL`);

    beforeAll(async () => {
      harness = await createHarness({
        baseUrl: BASE_URL,
        stage: 'RECONCILER_SHOWN_B',
        runId: `m5_refine_${process.pid}`,
      });
    });
    afterAll(async () => {
      jest.restoreAllMocks();
      if (harness) await harness.teardown();
    });

    it('refine returns the rewrite as the new suggestion and shares nothing', async () => {
      const analysis = await import('../reconciler/analysis');
      jest.spyOn(analysis, 'getSonnetJson').mockResolvedValueOnce({ refinedContent: REWRITE });
      const before = await offer();
      expect(['PENDING', 'OFFERED']).toContain(before.status);
      originalSuggestion = before.suggested ?? '';
      expect(originalSuggestion).not.toBe('');

      const res = await respond({ action: 'refine', refinedContent: 'Make it softer' });
      expect(res.status).toBe(200);
      expect((res.body as { data: Record<string, unknown> }).data).toMatchObject({
        status: 'refined',
        sharedContent: null,
        suggestedContent: REWRITE,
      });
      const after = await offer();
      expect(after).toMatchObject({ status: before.status, delivery: 'PENDING', suggested: REWRITE });
      expect(await sharedToAda()).toEqual([]);
      expect(await consents()).toEqual([]);
    });

    // AR1-12: a second device still shows the original suggestion when the refine lands. Its accept names what it
    // showed, so it is refused and nothing goes to Ada.
    it('an accept naming a suggestion that is no longer the offer’s is refused (409) and delivers nothing', async () => {
      const stale = await respond({ action: 'accept', shownSuggestionSha256: sha256(originalSuggestion) });
      expect(stale.status).toBe(409);
      expect((stale.body as { error: { code: string } }).error.code).toBe('CONFLICT');
      const still = await offer();
      expect(['PENDING', 'OFFERED']).toContain(still.status);
      expect(still).toMatchObject({ delivery: 'PENDING', suggested: REWRITE });
      expect(await sharedToAda()).toEqual([]);
      expect(await consents()).toEqual([]);

      const malformed = await respond({ action: 'accept', shownSuggestionSha256: 'abc' });
      expect(malformed.status).toBe(400);
      expect(await sharedToAda()).toEqual([]);
    });

    it('the accept then shares exactly the rewrite the subject was shown', async () => {
      const res = await respond({ action: 'accept', shownSuggestionSha256: sha256(REWRITE) });
      expect(res.status).toBe(200);
      expect((res.body as { data: Record<string, unknown> }).data).toMatchObject({
        status: 'shared',
        sharedContent: REWRITE,
      });
      expect(await offer()).toMatchObject({ status: 'ACCEPTED', delivery: 'DELIVERED' });
      expect(await sharedToAda()).toEqual([REWRITE]);
      expect(await consents()).toEqual([{ decision: 'GRANTED' }]);
    });
  },
);
