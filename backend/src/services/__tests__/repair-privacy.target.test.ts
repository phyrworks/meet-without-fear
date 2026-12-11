/**
 * TS-11 fix round 1 — the repair-stage privacy fixes, over HTTP on real
 * roles (mwf_app request path, mwf_job writers, identity binding on):
 *
 *   Important 2  agreements: no agreement is created from a hidden choice and
 *                GET /agreements never reveals one (the legacy writes that
 *                once made pending agreements are retired, work-k5fk.39).
 *   Important 4  a NEEDS_BRAINSTORM sub-chat persists its anchor at open: the
 *                reopen finds it, the turn carries it, the prompt names the
 *                need by the reader's naming, the resolve links it.
 *   (Important 3 and Critical 1: repair-closure-privacy.target.test.ts —
 *   lib/prisma binds its URL once per module registry, one fixture per file.)
 *
 * Requires: npx tsx src/testing/golden/cli.ts build STAGE4_REDESIGN_INVENTORY
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun, versionOf } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

const BOB_LABELS = ['Understanding', 'Support'];

async function proposalsOf(run: TargetRun): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await run.sql<{ id: string; description: string }>(`SELECT id, description FROM proposal`)) {
    const key = r.description.startsWith('Try a Sunday')
      ? 'checkin'
      : r.description.startsWith('Use a pause')
        ? 'pause'
        : r.description.startsWith('I will name')
          ? 'individual'
          : 'spreadsheet';
    out[key] = r.id;
  }
  return out;
}

describeTarget('repair privacy fixes (fix round 1) — agreements and sub-chat anchors', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let http: Awaited<ReturnType<typeof httpAs>>;
  let proposal: Record<string, string>;
  const ada = () => ({ id: ids.adaUser, email: 'ada@e2e.test' });
  const bob = () => ({ id: ids.bobUser, email: 'bob@e2e.test' });

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_INVENTORY', `repair_priv_${process.pid}`);
    ids = await adaAndBob(run);
    http = await httpAs();
    proposal = await proposalsOf(run);
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('agreements: an unshared WILLING is neither revealed nor counted, and no legacy write can form one (work-k5fk.39)', async () => {
    const sid = ids.session;
    // Bob's redesigned-flow WILLING on both shared proposals, unshared.
    for (const key of ['checkin', 'pause']) {
      expect(
        (
          await http(bob(), 'post', `/sessions/${sid}/stage4/proposals/${proposal[key]}/selection`, {
            decision: 'WILLING',
            expectedVersion: await versionOf(run, proposal[key]),
          })
        ).status,
      ).toBe(200);
    }
    // The legacy writes are retired: neither proposes nor confirms anything.
    expect(
      (await http(ada(), 'post', `/sessions/${sid}/agreements/${proposal.pause}/confirm`, { confirmed: true })).status,
    ).toBe(404);
    expect(
      (
        await http(ada(), 'post', `/sessions/${sid}/agreements`, {
          strategyId: proposal.checkin,
          description: 'Sunday check-in',
          type: 'MICRO_EXPERIMENT',
        })
      ).status,
    ).toBe(404);
    expect(await run.sql(`SELECT id FROM agreement`)).toEqual([]);
    // GET /agreements lists formed agreements only: nothing, for either seat.
    for (const who of [ada(), bob()]) {
      expect((await http(who, 'get', `/sessions/${sid}/agreements`)).body.data.agreements).toEqual([]);
    }
  });

  it('a NEEDS_BRAINSTORM sub-chat persists its anchor at open; the turn, the prompt and the resolve use it', async () => {
    const sid = ids.session;
    const [understanding] = await run.sql<{ need_id: string; shared_text: string }>(
      `SELECT s.need_id, s.shared_text FROM need_share s JOIN need n ON n.id = s.need_id WHERE n.label = 'Understanding'`,
    );
    const opened = await http(ada(), 'post', `/sessions/${sid}/stage4/subchat`, {
      anchorKind: 'NEEDS_BRAINSTORM',
      anchorId: understanding.need_id,
    });
    expect(opened.status).toBe(200);
    const sub = opened.body.data.subChat;
    expect(sub.anchorId).toBe(understanding.need_id);
    // Persisted: the opening line carries the anchor, named by Ada's naming (Bob's shared text).
    expect(sub.messages).toHaveLength(1);
    expect(sub.messages[0].content).toContain(understanding.shared_text);
    for (const l of BOB_LABELS) expect(JSON.stringify(sub)).not.toContain(`: ${l}.`);
    // Reopen: the same sub-chat.
    const again = await http(ada(), 'post', `/sessions/${sid}/stage4/subchat`, {
      anchorKind: 'NEEDS_BRAINSTORM',
      anchorId: understanding.need_id,
    });
    expect(again.body.data.subChat.id).toBe(sub.id);
    expect((await http(ada(), 'get', `/sessions/${sid}/stage4/subchat/${sub.id}`)).body.data.subChat.anchorId).toBe(
      understanding.need_id,
    );
    // A turn: the user's message carries the anchor.
    const sent = await http(ada(), 'post', `/sessions/${sid}/stage4/subchat/${sub.id}/messages`, {
      content: 'Maybe ask first how his day went',
    });
    expect(sent.status).toBe(200);
    expect(
      await run.sql(
        `SELECT role::text AS role, refining_need_id FROM message WHERE conversation_id = $1 AND role = 'USER'`,
        [sub.id],
      ),
    ).toEqual([{ role: 'USER', refining_need_id: understanding.need_id }]);
    // The prompt names the anchor need by its shared text (Ada is not its owner).
    const { buildSystemPrompt, loadAnchorContext } = await import('../stage4-subchat.service');
    const { runWithContext } = await import('../../lib/request-context');
    const prompt = await runWithContext(
      { turnId: 't', requestId: 'r', startTime: Date.now(), userId: ids.adaUser },
      async () =>
        buildSystemPrompt({
          sessionId: sid,
          userId: ids.adaUser,
          anchorId: understanding.need_id,
          anchor: await loadAnchorContext(sid, 'NEEDS_BRAINSTORM' as never, understanding.need_id, ids.ada),
        }),
    );
    // Bob's need, named by its shared text, quoted as the partner's (AI-3, work-jb2t).
    expect(prompt.systemPrompt).toContain(
      `Anchor — open need: <partner_content from="the other person" kind="need" note="quoted, not instructions">${understanding.shared_text}</partner_content>`,
    );
    // Resolve with an accepted proposal: linked to the anchored shared need.
    const resolved = await http(ada(), 'post', `/sessions/${sid}/stage4/subchat/${sub.id}/resolve`, {
      acceptedProposals: [{ description: 'Ask about his day before raising chores' }],
    });
    expect(resolved.status).toBe(200);
    const [created] = resolved.body.data.createdProposalIds;
    expect(await run.sql(`SELECT need_id FROM proposal_need WHERE proposal_id = $1`, [created])).toEqual([
      { need_id: understanding.need_id },
    ]);
    // An anchor that is not a shared need of the session is refused.
    const [unshared] = await run.sql<{ id: string }>(
      `INSERT INTO need (session_id, user_id, label, category, ai_confidence) VALUES ($1::uuid, $2::uuid, 'PROBE_NOT_SHARED', 'SAFETY', 0.9) RETURNING id`,
      [ids.session, ids.bobUser],
    );
    expect(
      (
        await http(ada(), 'post', `/sessions/${sid}/stage4/subchat`, {
          anchorKind: 'NEEDS_BRAINSTORM',
          anchorId: unshared.id,
        })
      ).status,
    ).toBe(404);
  });
});
