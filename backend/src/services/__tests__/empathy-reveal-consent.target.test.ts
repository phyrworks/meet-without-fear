/**
 * FN-1 / APIB-4 (work-blfs): the empathy reveal reads the author's consent. On a FEEL_HEARD_B clone (Ada's round
 * HELD with her GRANTED submission consent; Bob has not submitted), the setup (superuser) gives Bob a round and
 * moves both to READY, so the reveal gate (every direction READY, both present) holds and only the consent decides.
 * `app.empathy_set_status(…, 'REVEALED')` runs as mwf_ai, scoped to the session, as reconciler/state.ts calls it:
 *   - Bob holds no consent on his direction: refused (check_violation);
 *   - a DENIED consent: refused;
 *   - a GRANTED consent he then REVOKED: refused;
 *   - a renewed GRANTED consent (a new row: the transitions never re-grant a REVOKED one): revealed, with the
 *     statement copy in Ada's conversation (positive control).
 * Each refused call leaves the round READY and Ada's conversation without Bob's statement.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('the empathy reveal needs the author’s GRANTED, unrevoked consent (FN-1)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let bobRound: string;

  const reveal = (attempt: string) =>
    run.as(
      'mwf_ai',
      ids.bobUser,
      `SELECT app.empathy_set_status($1::uuid, 'REVEALED'::empathy_status, NULL::text) AS id`,
      [attempt],
      ids.session,
    );
  const state = async () =>
    (
      await run.sql<{ status: string; revealed: boolean; copies: number }>(
        `SELECT a.status::text AS status, a.revealed_at IS NOT NULL AS revealed,
                (SELECT count(*)::int FROM message m WHERE m.source_attempt_id = a.id AND m.kind = 'EMPATHY_STATEMENT'
                   AND m.conversation_id IN (SELECT c.id FROM conversation c WHERE c.user_id = a.subject_user_id)) AS copies
         FROM empathy_attempt a WHERE a.id = $1`,
        [bobRound],
      )
    )[0];
  const consent = (decision: 'GRANTED' | 'DENIED') =>
    run.sql<{ id: string }>(
      `INSERT INTO consent (session_id, user_id, requested_by_user_id, empathy_attempt_id, decision, decided_at)
       VALUES ($1, $2, $2, $3, $4::consent_decision, now()) RETURNING id`,
      [ids.session, ids.bobUser, bobRound, decision],
    );
  const expectRefused = async () => {
    await expect(reveal(bobRound)).rejects.toMatchObject({ code: '23514' });
    expect(await state()).toEqual({ status: 'READY', revealed: false, copies: 0 });
  };

  beforeAll(async () => {
    run = await openTargetRun('FEEL_HEARD_B', `blfs_reveal_${process.pid}`);
    ids = await adaAndBob(run);
    [{ id: bobRound }] = await run.sql<{ id: string }>(
      `INSERT INTO empathy_attempt (session_id, author_user_id, subject_user_id, round, content, status)
       VALUES ($1, $2, $3, 1, 'Bob imagines how Ada felt', 'READY') RETURNING id`,
      [ids.session, ids.bobUser, ids.adaUser],
    );
    await run.sql(`UPDATE empathy_attempt SET status = 'READY' WHERE author_user_id = $1`, [ids.adaUser]);
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('refuses the reveal when the author holds no consent', async () => {
    await expectRefused();
  });

  it('refuses the reveal when the author DENIED consent', async () => {
    await consent('DENIED');
    await expectRefused();
  });

  it('refuses the reveal after the author REVOKED consent', async () => {
    const [{ id }] = await consent('GRANTED');
    await run.sql(`UPDATE consent SET decision = 'REVOKED', revoked_at = now() WHERE id = $1`, [id]);
    await expectRefused();
  });

  it('reveals once the author consents again (positive control)', async () => {
    await consent('GRANTED');
    await expect(reveal(bobRound)).resolves.toEqual([{ id: bobRound }]);
    expect(await state()).toEqual({ status: 'REVEALED', revealed: true, copies: 1 });
  });
});
