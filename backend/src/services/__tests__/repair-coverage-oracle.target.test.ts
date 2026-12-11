/**
 * TS-11 fix round 2 — no coverage side channel, over HTTP on real roles
 * (mwf_app request path, identity binding on).
 *
 * The Stage 4 share gate and the AI prompt's open-needs list must not move on
 * anything of the partner's that the participant may not see. Otherwise the
 * participant infers it from the gate's outcome or the prompt's list (the
 * closure-oracle class, review I3).
 *
 * H3 (work-3q76): a need counts as addressed when a proposal the participant
 * can see covers it — no stance is involved any more — and a proposal is
 * private until its creator shares it. So the two hidden things of Bob's that
 * could leak are an unshared stance and an unshared draft (owner decision Q3:
 * nothing the participant cannot read counts a need).
 *
 * Fixture STAGE4_REDESIGN_INVENTORY (no choices yet). Ada's "Appreciation" is
 * covered only by her own unshared commitment, so it is open for Bob. Bob sets
 * aside every other shared need, so "Appreciation" alone decides his gate.
 * Then Ada records an unshared WILLING on "checkin" and writes a second private
 * draft covering "Appreciation". The gate result and the prompt's open needs
 * must be the same before and after.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { actingAs, adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget(
  'Stage 4 coverage side channel (fix round 2): gate and prompt ignore a partner’s unshared WILLING and drafts',
  () => {
    let run: TargetRun;
    let ids: Awaited<ReturnType<typeof adaAndBob>>;
    let http: Awaited<ReturnType<typeof httpAs>>;
    const ada = () => ({ id: ids.adaUser, email: 'ada@e2e.test' });
    const bob = () => ({ id: ids.bobUser, email: 'bob@e2e.test' });

    beforeAll(async () => {
      run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `repair_cov_${process.pid}`);
      ids = await adaAndBob(run);
      http = await httpAs();
    });
    afterAll(async () => {
      if (run) await run.drop();
    });

    it('Bob’s share gate and open-needs prompt list are unchanged by Ada’s unshared WILLING and drafts', async () => {
      const sid = ids.session;
      const proposals = await run.sql<{ id: string; description: string }>(
        `SELECT id, description FROM proposal WHERE kind = 'SHARED_PROPOSAL' AND status = 'ACTIVE'`,
      );
      const checkin = proposals.find(p => p.description.startsWith('Try a Sunday'))!;
      const needs = await run.sql<{ id: string; label: string; shared_text: string }>(
        `SELECT n.id, n.label, s.shared_text FROM need n JOIN need_share s ON s.need_id = n.id`,
      );
      const appreciation = needs.find(n => n.label === 'Appreciation')!;

      // Bob: a stance on every shared proposal (none WILLING), every other shared need set aside.
      for (const p of proposals) {
        expect(
          (
            await http(bob(), 'post', `/sessions/${sid}/stage4/proposals/${p.id}/selection`, {
              decision: 'NOT_WILLING',
              expectedVersion: await versionOf(run, p.id),
            })
          ).status,
        ).toBe(200);
      }
      for (const n of needs.filter(x => x.id !== appreciation.id)) {
        expect((await http(bob(), 'post', `/sessions/${sid}/stage4/needs/${n.id}/decline`, {})).status).toBe(200);
      }

      const { getStage4OpenNeedsForPrompt } = await import('../stream-turn-context');
      const observe = async () => {
        const gate = await http(bob(), 'post', `/sessions/${sid}/stage4/share-selections`, {});
        return {
          status: gate.status,
          error: gate.body?.error?.message ?? null,
          prompt: await actingAs(ids.bobUser, () => getStage4OpenNeedsForPrompt(sid, ids.bobUser)),
        };
      };

      const before = await observe();
      // "Appreciation" is open for Bob, although Ada's unshared commitment covers it (Q3: her draft counts on her
      // screen only): the gate refuses, the prompt lists it by her shared text, as hers (quoted in the prompt: AI-3).
      expect(before.status).toBe(400);
      expect(before.error).toBe('Every need needs at least one option or to be set aside');
      expect(before.prompt).toEqual([{ needLabel: appreciation.shared_text, fromPartner: true }]);
      // Nothing shared: the refusal wrote no choices_shared.
      expect(await run.sql(`SELECT 1 FROM participant_milestone WHERE milestone_key = 'choices_shared'`)).toEqual([]);

      // Ada records WILLING on "checkin" — unshared (no choices_shared for Ada) …
      expect(
        (
          await http(ada(), 'post', `/sessions/${sid}/stage4/proposals/${checkin.id}/selection`, {
            decision: 'WILLING',
            expectedVersion: await versionOf(run, checkin.id),
          })
        ).status,
      ).toBe(200);
      expect(await run.sql(`SELECT 1 FROM participant_milestone WHERE milestone_key = 'choices_shared'`)).toEqual([]);
      // … and a second private draft covering "Appreciation" (as her capture or sub-chat writes it: unshared).
      const [{ id: draft }] = await run.sql<{ id: string }>(
        `INSERT INTO proposal (session_id, created_by_user_id, kind, source, description)
         VALUES ($1, $2, 'SHARED_PROPOSAL', 'AI_CAPTURED', 'PROBE_ADA_DRAFT') RETURNING id::text`,
        [sid, ids.adaUser],
      );
      await run.sql(`INSERT INTO proposal_need (proposal_id, need_id, session_id) VALUES ($1, $2, $3)`, [
        draft,
        appreciation.id,
        sid,
      ]);

      const after = await observe();
      expect(after).toEqual(before);
    });
  },
);
