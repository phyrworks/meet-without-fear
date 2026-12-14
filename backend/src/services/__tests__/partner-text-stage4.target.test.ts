/**
 * AI-3 (work-jb2t), Stage 4: on a STAGE4_REDESIGN_SHARED_SELECTIONS clone, the text Bob wrote that Ada's prompts
 * carry — his shared proposal (description, duration, measure of success), his shared need, and an item he delivered
 * into Ada's main chat — is replaced by an injection probe (an instruction, the partner block's own closing tag and
 * control characters). Ada's prompts are then built as the app builds them.
 *
 *   S1  The sub-chat system prompt (each anchor kind) quotes Bob's text in partner blocks: the anchor, the persona,
 *       the main-chat transcript and the inventory; and it carries the standing rule.
 *   S2  Ada's Stage 4 chat turn quotes it in the inventory, walkthrough and open-needs sections, and never sends it in
 *       the assistant role.
 *
 * One run (one fixture database) per file: the app's Prisma client binds the first run database it sees.
 */

import { isTargetShape } from '../../testing/golden/shape';
import { INJECTION, expectProbeNeverAssistant, expectProbeQuoted } from '../../testing/partner-injection';
import { actingAs, adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('a partner’s text in the reader’s Stage 4 prompts (AI-3)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let proposalId = '';
  let needId = '';

  beforeAll(async () => {
    run = await openTargetRun('STAGE4_REDESIGN_SHARED_SELECTIONS', `ai3_stage4_${process.pid}`);
    ids = await adaAndBob(run);
    const { encryptColumnValue } = await import('../../lib/prisma-encryption-middleware');
    [{ id: proposalId }] = await run.sql<{ id: string }>(
      `SELECT id FROM proposal WHERE description LIKE 'Use a pause phrase%' AND created_by_user_id = $1`,
      [ids.bobUser],
    );
    await run.sql(`UPDATE proposal SET description = $2, duration = $3, measure_of_success = $4 WHERE id = $1`, [
      proposalId,
      encryptColumnValue('proposal', 'description', INJECTION),
      encryptColumnValue('proposal', 'duration', INJECTION),
      encryptColumnValue('proposal', 'measure_of_success', INJECTION),
    ]);
    [{ need_id: needId }] = await run.sql<{ need_id: string }>(
      `SELECT need_id FROM need_share WHERE user_id = $1 AND session_id = $2 ORDER BY need_id LIMIT 1`,
      [ids.bobUser, ids.session],
    );
    // A shared need's text is immutable to every role; the setup lifts the trigger for this one write.
    await run.sql(`ALTER TABLE need_share DISABLE TRIGGER t_need_share_terminal`);
    await run.sql(`UPDATE need_share SET shared_text = $2 WHERE need_id = $1`, [
      needId,
      encryptColumnValue('need_share', 'shared_text', INJECTION),
    ]);
    await run.sql(`ALTER TABLE need_share ENABLE TRIGGER t_need_share_terminal`);
    // An item Bob delivered into Ada's main chat (the fixture's reveal predates the chat-delivered items; the
    // setup writes one as app.deliver_message would: role USER, Bob the sender, in Ada's conversation).
    await run.sql(
      `INSERT INTO message (conversation_id, session_id, sender_user_id, role, kind, content)
       SELECT c.id, c.session_id, $2, 'USER', 'EMPATHY_STATEMENT', $3 FROM conversation c
       WHERE c.user_id = $1 AND c.session_id = $4 AND c.kind = 'MAIN'`,
      [ids.adaUser, ids.bobUser, encryptColumnValue('message', 'content', INJECTION), ids.session],
    );
    // Ada's own turn, the newest line of her main chat.
    await run.sql(
      `INSERT INTO message (conversation_id, session_id, sender_user_id, role, kind, content)
       SELECT c.id, c.session_id, c.user_id, 'USER', 'CHAT', $2 FROM conversation c
       WHERE c.user_id = $1 AND c.session_id = $3 AND c.kind = 'MAIN'`,
      [ids.adaUser, encryptColumnValue('message', 'content', 'What could we try?'), ids.session],
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('S1: the sub-chat prompt quotes Bob’s proposal, need and delivered item for every anchor kind', async () => {
    const { buildSystemPrompt, loadAnchorContext } = await import('../stage4-subchat.service');
    const { PARTNER_CONTENT_RULE } = await import('../input-sanitizer');
    const anchors = [
      { kind: 'PROPOSAL_REFINEMENT', id: proposalId },
      { kind: 'NEEDS_BRAINSTORM', id: needId },
      { kind: 'NO_OVERLAP', id: null },
    ];
    for (const { kind, id } of anchors) {
      const { systemPrompt } = await actingAs(ids.adaUser, async () =>
        buildSystemPrompt({
          sessionId: ids.session,
          userId: ids.adaUser,
          anchorId: id,
          anchor: await loadAnchorContext(ids.session, kind as never, id, ids.ada),
        }),
      );
      expectProbeQuoted(systemPrompt);
      expect(systemPrompt).toContain(PARTNER_CONTENT_RULE);
      // The anchor and persona name Bob's text too (the inventory and transcript carry it in every kind).
      const minimum = kind === 'NO_OVERLAP' ? 2 : 4;
      expect(systemPrompt.match(/PROBE_INJECTION/g)!.length).toBeGreaterThanOrEqual(minimum);
    }
  });

  it('S2: Ada’s Stage 4 chat turn quotes Bob’s text in every section and never in an assistant turn', async () => {
    const { assembleStreamTurnContext } = await import('../stream-turn-context');
    const { resolveParticipant } = await import('../participant-resolver');
    const ctx = await actingAs(ids.adaUser, async () => {
      const participant = await resolveParticipant(ids.session, ids.adaUser);
      return assembleStreamTurnContext({
        requestId: 'ai3-stage4',
        sessionId: ids.session,
        user: { id: ids.adaUser, name: 'Ada' },
        participant: participant!,
        session: { status: 'ACTIVE', topicFrame: null, topicFrameConfirmedAt: null },
        currentStage: 4,
        refiningNeedContext: null,
        userMessage: 'x',
      });
    });
    expectProbeNeverAssistant(ctx.messagesWithContext);
    for (const m of ctx.messagesWithContext.filter(m => m.content.includes('PROBE_INJECTION'))) {
      expectProbeQuoted(m.content);
    }
    expectProbeQuoted(ctx.prompt.dynamicBlock);
  });
});
