/**
 * work-k5fk.39: the legacy agreement writes and the stance "unshare" are retired.
 *
 *   - POST /sessions/:id/agreements and POST /sessions/:id/agreements/:agreementId/confirm: no screen made legacy
 *     agreements, and an agreement forms only at the Stage 4 closure, from current shared WILLING choices;
 *   - POST /sessions/:id/stage4/unshare-selections: a shared choice is never pulled back — a revision replaces it,
 *     and the earlier shared stance stays visible, marked replaced.
 *
 * Each answers 404 and writes nothing; GET /sessions/:id/agreements still lists the session's agreements.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_SHARED_SELECTIONS
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('retired Stage 4 routes (work-k5fk.39)', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  const ada = { id: '', email: 'ada@e2e.test' };
  const bob = { id: '', email: 'bob@e2e.test' };
  let proposalId = '';

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', `retired_${process.pid}`);
    ids = await adaAndBob(run);
    ada.id = ids.adaUser;
    bob.id = ids.bobUser;
    http = await httpAs();
    [{ id: proposalId }] = await run.sql<{ id: string }>(
      `SELECT id::text FROM proposal WHERE session_id = $1 AND kind = 'SHARED_PROPOSAL' AND status = 'ACTIVE'
       ORDER BY created_at, id LIMIT 1`,
      [ids.session],
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const writes = () =>
    run.sql<{ agreements: number; revisions: number; choices: number; milestones: number }>(
      `SELECT (SELECT count(*)::int FROM agreement) AS agreements,
              (SELECT count(*)::int FROM proposal_revision) AS revisions,
              (SELECT count(*)::int FROM proposal_choice) AS choices,
              (SELECT count(*)::int FROM participant_milestone WHERE milestone_key = 'choices_shared') AS milestones`,
    );

  it('POST /agreements, POST /agreements/:id/confirm and POST /stage4/unshare-selections answer 404 and write nothing', async () => {
    const before = await writes();
    const create = await http(bob, 'post', `/sessions/${ids.session}/agreements`, {
      strategyId: proposalId,
      description: 'probe',
      type: 'MICRO_EXPERIMENT',
    });
    expect(create.status).toBe(404);
    const confirm = await http(ada, 'post', `/sessions/${ids.session}/agreements/${proposalId}/confirm`, {
      confirmed: true,
    });
    expect(confirm.status).toBe(404);
    const unshare = await http(ada, 'post', `/sessions/${ids.session}/stage4/unshare-selections`, {});
    expect(unshare.status).toBe(404);
    expect(await writes()).toEqual(before);
  });

  it('GET /agreements still answers, with the agreements only', async () => {
    const res = await http(ada, 'get', `/sessions/${ids.session}/agreements`);
    expect(res.status).toBe(200);
    expect(res.body.data.agreements).toEqual([]);
  });
});
