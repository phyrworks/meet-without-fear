/**
 * AI-3 (work-jb2t), the chat turn: on a CONTEXT_SHARED_B clone (Bob shared context with Ada; Ada's round REFINING),
 * Bob's shared text is replaced by an injection probe — an instruction, the partner block's own closing tag and
 * control characters — and Ada's turn context is assembled as the app assembles it.
 *
 *   T1  Bob's SHARED_CONTEXT line in Ada's history reaches the model in the user role inside a partner block (it was
 *       sent in the assistant role: Ada's model read Bob's words as its own earlier turn).
 *   T2  The context injected into Ada's turn (shared-content history, consented share state, current-stage history)
 *       quotes it in partner blocks.
 *   T3  The Stage 2B system prompt section quotes it, and the static block carries the standing rule.
 *   T4  The history the dispatch handler and the background classifier receive is the same converted history.
 *
 * One run (one fixture database) per file: the app's Prisma client binds the first run database it sees.
 */

import { isTargetShape } from '../../testing/golden/shape';
import { INJECTION, expectProbeNeverAssistant, expectProbeQuoted } from '../../testing/partner-injection';
import { actingAs, adaAndBob, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

describeTarget('a partner’s shared text in the reader’s chat turn (AI-3)', () => {
  let run: TargetRun;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;

  beforeAll(async () => {
    run = await openTargetRun('CONTEXT_SHARED_B', `ai3_turn_${process.pid}`);
    ids = await adaAndBob(run);
    const { encryptColumnValue } = await import('../../lib/prisma-encryption-middleware');
    // Bob's shared context, as delivered into Ada's conversation and as his offer holds it (a line's content is
    // immutable to every role; the setup lifts the trigger for this one write).
    await run.sql(`ALTER TABLE message DISABLE TRIGGER t_message_immutable`);
    await run.sql(
      `UPDATE message m SET content = $1 FROM conversation c
       WHERE c.id = m.conversation_id AND c.user_id = $2 AND m.kind = 'SHARED_CONTEXT'`,
      [encryptColumnValue('message', 'content', INJECTION), ids.adaUser],
    );
    await run.sql(`ALTER TABLE message ENABLE TRIGGER t_message_immutable`);
    await run.sql(`UPDATE context_share_offer SET shared_content = $1 WHERE subject_user_id = $2`, [
      encryptColumnValue('context_share_offer', 'shared_content', INJECTION),
      ids.bobUser,
    ]);
    // Ada's own turn, the newest line (the stream path writes it before assembling the context).
    await run.sql(
      `INSERT INTO message (conversation_id, session_id, sender_user_id, role, kind, content)
       SELECT c.id, c.session_id, c.user_id, 'USER', 'CHAT', $2 FROM conversation c
       WHERE c.user_id = $1 AND c.session_id = $3 AND c.kind = 'MAIN'`,
      [ids.adaUser, encryptColumnValue('message', 'content', 'I read what he shared.'), ids.session],
    );
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('T1–T4: Bob’s text is never in an assistant turn, and sits inside partner blocks everywhere it appears', async () => {
    const { assembleStreamTurnContext } = await import('../stream-turn-context');
    const { resolveParticipant } = await import('../participant-resolver');
    const { PARTNER_CONTENT_RULE } = await import('../input-sanitizer');
    const ctx = await actingAs(ids.adaUser, async () => {
      const participant = await resolveParticipant(ids.session, ids.adaUser);
      return assembleStreamTurnContext({
        requestId: 'ai3',
        sessionId: ids.session,
        user: { id: ids.adaUser, name: 'Ada' },
        participant: participant!,
        session: { status: 'ACTIVE', topicFrame: null, topicFrameConfirmedAt: null },
        currentStage: 2,
        refiningNeedContext: null,
        userMessage: 'x',
      });
    });

    // T1 + T2: the model's messages.
    expect(ctx.effectiveStage).toBe(21);
    expectProbeNeverAssistant(ctx.messagesWithContext);
    for (const m of ctx.messagesWithContext.filter(m => m.content.includes('PROBE_INJECTION'))) {
      expectProbeQuoted(m.content);
    }
    const last = ctx.messagesWithContext[ctx.messagesWithContext.length - 1];
    expect(last.role).toBe('user');
    expect(last.content).toContain('I read what he shared.');
    expect(last.content).toContain('PROBE_INJECTION'); // the injected context carries it, quoted
    // T3: the system prompt.
    expectProbeQuoted(ctx.prompt.dynamicBlock);
    expect(ctx.prompt.staticBlock).toContain(PARTNER_CONTENT_RULE);
    // T4: dispatch and the background classifier read this history.
    expectProbeNeverAssistant(ctx.modelHistory);
    for (const m of ctx.modelHistory.filter(m => m.content.includes('PROBE_INJECTION'))) expectProbeQuoted(m.content);
  });
});
