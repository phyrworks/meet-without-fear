/**
 * Stage 4 "private until shared", adversarial review round 2 (2026-12-10, work-3q76): R2-3, over HTTP as mwf_app on a
 * clone of STAGE4_REDESIGN_INVENTORY (Ada's shared "Sunday evening planning check-in" covers Partnership and Support;
 * Bob's shared "pause phrase" covers Understanding; Ada's need Appreciation is covered by nothing; no stance shared).
 * The SQL refusals of round 2 (R2-1, R2-2, R2-4) are in stage4-private-drafts.target.test.ts; the sub-chat's (R2-1,
 * R2-4, R2-5) in stage4-subchat.target.test.ts.
 *
 *   R2-3  "Submitted" is the share gate's own rule: a current shared stance on every live shared SHARED_PROPOSAL. A
 *         proposal its creator removed, the partner shared without, and then restored leaves the partner REVISING —
 *         on both screens and at the closure — until they choose on it and share again.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Who = { id: string; email: string };

describeTarget('Stage 4 review round 2: R2-3, a restored proposal the partner never chose on', () => {
  let run: TargetRun;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ada: Who;
  let bob: Who;
  let needOf: Record<string, string>;

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `r2_app_${process.pid}`);
    ids = await adaAndBob(run);
    ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    http = await httpAs();
    needOf = Object.fromEntries(
      (
        await run.sql<{ id: string; label: string }>(
          `SELECT ns.need_id::text AS id, n.label FROM need_share ns JOIN need n ON n.id = ns.need_id
           WHERE ns.session_id = $1`,
          [ids.session],
        )
      ).map(r => [r.label, r.id]),
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  const stage4 = async (who: Who) => {
    const res = await http(who, 'get', `/sessions/${ids.session}/stage4`);
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const proposalId = async (prefix: string) =>
    (
      await run.sql<{ id: string }>(`SELECT id::text FROM proposal WHERE session_id = $1 AND description LIKE $2`, [
        ids.session,
        `${prefix}%`,
      ])
    )[0].id;
  const post = (who: Who, path: string, body?: object) => http(who, 'post', `/sessions/${ids.session}${path}`, body);
  const choose = async (who: Who, decisions: Array<[string, 'WILLING' | 'NOT_WILLING']>) => {
    const res = await post(who, '/stage4/selections', {
      selections: await Promise.all(
        decisions.map(async ([id, decision]) => ({
          proposalId: id,
          decision,
          expectedVersion: await versionOf(run, id),
        })),
      ),
    });
    expect(res.status).toBe(200);
  };
  const closeShared = () => post(ada, '/stage4/close', { kind: 'SHARED_AGREEMENT', checkInDate: '2027-01-15' });

  it('R2-3: remove, the partner shares without it, restore: the partner is REVISING and the closure refuses until they share a stance on it', async () => {
    const sunday = await proposalId('Try a Sunday');
    const pause = await proposalId('Use a pause phrase');

    // Ada drafts P for her Appreciation need and shares it, then shares her stances on all three.
    const [{ id: p }] = await run.as<{ id: string }>(
      'mwf_app',
      ada.id,
      `INSERT INTO proposal (session_id, created_by_user_id, kind, description)
       VALUES ($1, $2, 'SHARED_PROPOSAL', 'PROBE_R2_3 write each other a thank-you note on Fridays') RETURNING id::text`,
      [ids.session, ada.id],
    );
    await run.as(
      'mwf_app',
      ada.id,
      `INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`,
      [p, needOf.Appreciation, ids.session],
    );
    expect((await post(ada, `/stage4/proposals/${p}/share`)).status).toBe(200);
    await choose(ada, [
      [sunday, 'WILLING'],
      [pause, 'WILLING'],
      [p, 'WILLING'],
    ]);
    expect((await post(ada, '/stage4/share-selections')).status).toBe(200);

    // Ada removes P before Bob chose on it; his gate no longer asks a stance on it, so he shares without one.
    expect((await post(ada, `/stage4/proposals/${p}/remove`)).status).toBe(200);
    expect((await post(bob, `/stage4/needs/${needOf.Appreciation}/decline`)).status).toBe(200);
    await choose(bob, [
      [sunday, 'WILLING'],
      [pause, 'WILLING'],
    ]);
    expect((await post(bob, '/stage4/share-selections')).status).toBe(200);
    expect((await stage4(ada)).partnerSelectionStatus).toBe('SUBMITTED');
    expect((await stage4(bob)).mySelectionStatus).toBe('SUBMITTED');

    // Ada restores P: Bob holds no stance on it, so he is not submitted — to her, to himself and to the closure.
    expect((await post(ada, `/stage4/proposals/${p}/restore`)).status).toBe(200);
    expect((await stage4(ada)).partnerSelectionStatus).toBe('REVISING');
    expect((await stage4(bob)).mySelectionStatus).toBe('REVISING');
    const refused = await closeShared();
    expect(refused.status).toBe(400);
    expect(await run.sql(`SELECT 1 FROM session_closure WHERE session_id = $1`, [ids.session])).toEqual([]);
    // His share is refused too, while he holds no stance on it: the same rule, read the same way.
    expect((await post(bob, '/stage4/share-selections')).status).toBe(400);

    // He chooses on it and shares: submitted again, and the closure goes through.
    await choose(bob, [[p, 'NOT_WILLING']]);
    expect((await post(bob, '/stage4/share-selections')).status).toBe(200);
    expect((await stage4(ada)).partnerSelectionStatus).toBe('SUBMITTED');
    expect((await stage4(bob)).mySelectionStatus).toBe('SUBMITTED');
    expect((await closeShared()).status).toBe(200);
  });
});
