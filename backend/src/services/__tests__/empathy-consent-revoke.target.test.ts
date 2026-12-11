/**
 * FN-1 / APIB-4 (work-blfs), over HTTP on a FEEL_HEARD_B clone (Ada's round HELD with her GRANTED submission
 * consent; Bob writes his draft here):
 *   - `consent: false` submits nothing: 400, no round, no consent row for Bob;
 *   - Ada revokes before the reveal (`alreadyDelivered: false`); Bob then consents, the reconciler readies both
 *     directions, and the reveal is refused as an answer, not an error: Bob's consent answers 200, both rounds stay
 *     READY, neither statement reaches the other's conversation;
 *   - Ada consents again (`POST /empathy/consent`): a new GRANTED row, and the held-back reveal goes through;
 *   - a revocation after the reveal answers `alreadyDelivered: true` and takes nothing back.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
 */

import { createHarness, type Harness } from '../../testing/golden/driver';
import { listTables, withClient } from '../../testing/golden/db';
import { isTargetShape } from '../../testing/golden/shape';

const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';
const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget(
  'empathy consent: declining submits nothing; a revocation before the reveal holds it back (FN-1)',
  () => {
    let harness: Harness;
    let scope: string[];
    const rows = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> =>
      withClient(harness.fixture.target, async c => (await c.query<T>(sql, params)).rows, harness.fixture.database);
    const post = (who: 'userA' | 'userB', path: string, body: object) =>
      harness.step({
        label: `${path} as ${who}`,
        actor: harness.actors[who]!,
        tables: scope,
        asyncBoundary: true,
        call: agent => agent.post(`/api/v1/sessions/${harness.sessionId}${path}`).send(body),
      });
    /** Each direction's current round, and the statement copies in the subjects' conversations. */
    const rounds = async () =>
      rows<{ author: string; status: string; revealed: boolean; copies: number }>(
        `SELECT u.email AS author, a.status::text AS status, a.revealed_at IS NOT NULL AS revealed,
              (SELECT count(*)::int FROM message m JOIN conversation c ON c.id = m.conversation_id
               WHERE c.user_id = a.subject_user_id AND m.kind = 'EMPATHY_STATEMENT' AND m.sender_user_id = a.author_user_id) AS copies
       FROM empathy_attempt a JOIN "user" u ON u.id = a.author_user_id
       WHERE a.round = (SELECT max(x.round) FROM empathy_attempt x WHERE x.author_user_id = a.author_user_id)
       ORDER BY u.email`,
      );
    const consentsOf = async (email: string) =>
      rows<{ id: string; decision: string }>(
        `SELECT c.id, c.decision::text AS decision FROM consent c JOIN "user" u ON u.id = c.user_id
       WHERE u.email = $1 AND c.empathy_attempt_id IS NOT NULL ORDER BY c.created_at, c.id`,
        [email],
      );

    beforeAll(async () => {
      harness = await createHarness({ baseUrl: BASE_URL, stage: 'FEEL_HEARD_B', runId: `blfs_revoke_${process.pid}` });
      scope = await listTables(harness.fixture.target, harness.fixture.database);
      const draft = await post('userB', '/empathy/draft', {
        content: 'I think you felt unseen when the plans changed.',
        readyToShare: true,
      });
      expect(draft.status).toBe(200);
    });
    afterAll(async () => {
      if (harness) await harness.teardown();
    });

    it('consent: false is refused with a 400 and writes nothing', async () => {
      const res = await post('userB', '/empathy/consent', { consent: false });
      expect(res.status).toBe(400);
      expect((res.body as { error: { message: string } }).error.message).toMatch(/consent must be true/i);
      expect((await rounds()).map(r => r.author)).toEqual(['ada@e2e.test']);
      expect(await consentsOf('bob@e2e.test')).toEqual([]);
    });

    it('Ada revokes before the reveal: answered as not yet delivered', async () => {
      const [granted] = await consentsOf('ada@e2e.test');
      expect(granted.decision).toBe('GRANTED');
      const res = await post('userA', '/consent/revoke', { consentRecordId: granted.id });
      expect(res.status).toBe(200);
      expect((res.body as { data: object }).data).toMatchObject({ revoked: true, alreadyDelivered: false });
    });

    it('Bob consents: both directions READY, the reveal held back, no error', async () => {
      const res = await post('userB', '/empathy/consent', { consent: true });
      expect(res.status).toBe(200);
      expect(await rounds()).toEqual([
        { author: 'ada@e2e.test', status: 'READY', revealed: false, copies: 0 },
        { author: 'bob@e2e.test', status: 'READY', revealed: false, copies: 0 },
      ]);
    });

    it('Ada consents again: a new GRANTED row, and both statements are revealed', async () => {
      const res = await post('userA', '/empathy/consent', { consent: true });
      expect(res.status).toBe(200);
      expect((await consentsOf('ada@e2e.test')).map(c => c.decision)).toEqual(['REVOKED', 'GRANTED']);
      expect(await rounds()).toEqual([
        { author: 'ada@e2e.test', status: 'REVEALED', revealed: true, copies: 1 },
        { author: 'bob@e2e.test', status: 'REVEALED', revealed: true, copies: 1 },
      ]);
    });

    it('a revocation after the reveal says the statement was already delivered and takes nothing back', async () => {
      const granted = (await consentsOf('ada@e2e.test')).find(c => c.decision === 'GRANTED')!;
      const res = await post('userA', '/consent/revoke', { consentRecordId: granted.id });
      expect(res.status).toBe(200);
      expect((res.body as { data: object }).data).toMatchObject({ revoked: true, alreadyDelivered: true });
      expect((await rounds())[0]).toEqual({ author: 'ada@e2e.test', status: 'REVEALED', revealed: true, copies: 1 });
    });
  },
);
