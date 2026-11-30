/**
 * work-k5fk.38 (review services S12-2 / S12-7, clients X1): the AI framing note that introduces a feedback card is
 * part of the card's unit of work. validateEmpathy writes the review, the consent, the round's move, its delivery
 * stamp and the card in one transaction; the note is the AI's row (AI connection), so it cannot join that
 * transaction — it is written only after the commit. A send whose card insert fails leaves no note behind, and the
 * retry that succeeds writes exactly one note and one card.
 *
 * FEEL_HEARD_B clone driven to the mutual reveal (as message-once-stage2.target.test.ts), app as mwf_app with
 * identity binding on. Requires: npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
 */

import { createHarness, type Harness } from '../../testing/golden/driver';
import { listTables, withClient } from '../../testing/golden/db';
import { isTargetShape } from '../../testing/golden/shape';

const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';
const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const FEEDBACK = 'K5FK38_FEEDBACK: it was the evenings I needed you to see.';

describeTarget('Stage 2 feedback: the framing note is written only with its card (work-k5fk.38)', () => {
  let harness: Harness;
  const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
    withClient(harness.fixture.target, async c => (await c.query<T>(sql, params)).rows, harness.fixture.database);
  const sendFeedback = () =>
    harness.step({
      label: 'feedback as ada',
      actor: harness.actors.userA,
      tables: [],
      call: agent =>
        agent
          .post(`/api/v1/sessions/${harness.sessionId}/empathy/validate`)
          .send({ validated: false, feedback: FEEDBACK }),
    });
  /** Bob's MAIN conversation: the AI lines and the feedback cards, in chat order. */
  const bobLines = () =>
    rows<{ role: string; kind: string }>(
      `SELECT m.role::text AS role, m.kind::text AS kind FROM message m
         JOIN conversation c ON c.id = m.conversation_id AND c.kind = 'MAIN'
         JOIN "user" u ON u.id = c.user_id
        WHERE u.email = 'bob@e2e.test' AND (m.role = 'AI' OR m.kind = 'VALIDATION_FEEDBACK')
        ORDER BY m.seq`,
    );

  beforeAll(async () => {
    harness = await createHarness({ baseUrl: BASE_URL, stage: 'FEEL_HEARD_B', runId: `k5fk38_fb_${process.pid}` });
    const scope = await listTables(harness.fixture.target, harness.fixture.database);
    for (const [label, path, body] of [
      ['draft as bob', 'draft', { content: 'I think you felt unseen when the plans changed.', readyToShare: true }],
      ['consent as bob', 'consent', { consent: true }],
    ] as const) {
      const res = await harness.step({
        label,
        actor: harness.actors.userB!,
        tables: scope,
        asyncBoundary: true,
        call: agent => agent.post(`/api/v1/sessions/${harness.sessionId}/empathy/${path}`).send(body),
      });
      expect(res.status).toBe(200);
    }
  });
  afterAll(async () => {
    if (harness) await harness.teardown();
  });

  it('a failed card insert leaves no framing note, and the retry writes one note and one card', async () => {
    expect(
      await rows(`SELECT status::text AS s FROM empathy_attempt ORDER BY round`).then(r => r.map(x => x.s)),
    ).toEqual(['REVEALED', 'REVEALED']);
    const before = await bobLines();

    // The card insert fails inside the transaction (a refusal the database raises at the INSERT).
    await rows(`CREATE FUNCTION k5fk38_refuse_card_fn() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'k5fk38: forced card failure'; END $$`);
    await rows(`CREATE TRIGGER k5fk38_refuse_card BEFORE INSERT ON message FOR EACH ROW
                WHEN (NEW.kind = 'VALIDATION_FEEDBACK') EXECUTE FUNCTION k5fk38_refuse_card_fn()`);
    const failed = await sendFeedback();
    expect(failed.status).toBe(500);
    expect(await bobLines()).toEqual(before);
    expect(await rows(`SELECT count(*)::int AS n FROM empathy_review WHERE feedback_sent_at IS NOT NULL`)).toEqual([
      { n: 0 },
    ]);

    await rows(`DROP TRIGGER k5fk38_refuse_card ON message`);
    await rows(`DROP FUNCTION k5fk38_refuse_card_fn()`);
    const sent = await sendFeedback();
    expect(sent.status).toBe(200);
    const after = await bobLines();
    expect(after.slice(0, before.length)).toEqual(before);
    // One card, then its framing note (written after the commit, so after the card in chat order).
    expect(after.slice(before.length)).toEqual([
      { role: 'USER', kind: 'VALIDATION_FEEDBACK' },
      { role: 'AI', kind: 'CHAT' },
    ]);
  });
});
