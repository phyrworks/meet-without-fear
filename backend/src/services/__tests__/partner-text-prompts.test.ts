/**
 * AI-3 (work-jb2t): the system prompt sections that carry the partner's text quote it in partner blocks a closing tag
 * in the text cannot end, and every stage prompt carries the standing rule.
 */
import { PARTNER_CONTENT_RULE } from '../input-sanitizer';
import { buildStagePrompt, type PromptContext } from '../stage-prompts';
import {
  buildTendingConversationPrompt,
  coverageReviewOpenNeedsClause,
  needsBrainstormPersona,
  proposalRefinementPersona,
} from '../stage4-prompts';
import type { ContextBundle } from '../context-assembler';
import type { MemoryIntentResult } from '../memory-intent';
import { INJECTION, expectProbeQuoted } from '../../testing/partner-injection';

const bundle: ContextBundle = {
  conversationContext: { recentTurns: [], turnCount: 0, sessionDurationMinutes: 5, timeSinceLastUserTurnMs: null },
  emotionalThread: { initialIntensity: null, currentIntensity: null, trend: 'unknown', notableShifts: [] },
  stageContext: { stage: 2, milestones: {} },
  userName: 'Ada',
  partnerName: 'Bob',
  intent: { intent: 'emotional_validation', depth: 'light' } as MemoryIntentResult,
  assembledAt: new Date().toISOString(),
};
const context = (overrides: Partial<PromptContext> = {}): PromptContext => ({
  userName: 'Ada',
  partnerName: 'Bob',
  turnCount: 3,
  emotionalIntensity: 5,
  contextBundle: bundle,
  ...overrides,
});

describe('the stage prompts', () => {
  it('every stage’s static block carries the standing rule', () => {
    for (const stage of [0, 1, 2, 3, 4, 21]) {
      expect(buildStagePrompt(stage, context()).staticBlock).toContain(PARTNER_CONTENT_RULE);
    }
    expect(buildStagePrompt(0, context(), { isInvitationPhase: true }).staticBlock).toContain(PARTNER_CONTENT_RULE);
    expect(buildStagePrompt(0, context(), { isOnboarding: true }).staticBlock).toContain(PARTNER_CONTENT_RULE);
  });

  it('Stage 2B quotes the partner’s shared context', () => {
    const prompt = buildStagePrompt(21, context({ sharedContextFromPartner: INJECTION }));
    expectProbeQuoted(prompt.dynamicBlock);
  });

  it('Stage 2B quotes the partner’s validation feedback, labelled as feedback (M33)', () => {
    for (const stage of [21, 2]) {
      const prompt = buildStagePrompt(
        stage,
        context({
          empathyDraft: 'my draft',
          isRefiningEmpathy: true,
          sharedContextFromPartner: INJECTION,
          sharedContextFromPartnerKind: 'validation feedback',
        }),
      );
      expectProbeQuoted(prompt.dynamicBlock);
      expect(prompt.dynamicBlock).toContain('kind="validation feedback"');
      expect(prompt.dynamicBlock).not.toContain('kind="shared context"');
    }
  });

  it('Stage 2 refinement quotes the partner’s shared context', () => {
    const prompt = buildStagePrompt(
      2,
      context({ empathyDraft: 'my draft', isRefiningEmpathy: true, sharedContextFromPartner: INJECTION }),
    );
    expectProbeQuoted(prompt.dynamicBlock);
  });

  it('Stage 4 quotes the partner’s open need; the participant’s own stays in quotes', () => {
    const prompt = buildStagePrompt(
      4,
      context({ stage4OpenNeeds: [{ needLabel: 'Rest' }, { needLabel: INJECTION, fromPartner: true }] }),
    );
    expectProbeQuoted(prompt.dynamicBlock);
    expect(prompt.dynamicBlock).toContain('  - "Rest"');
  });

  it('the resolved-session Tending prompt quotes an entry the partner wrote', () => {
    const tending = buildTendingConversationPrompt('whatHappened', {
      userName: 'Ada',
      partnerName: 'Bob',
      entries: [
        { id: 'f1', summary: INJECTION, scope: 'SHARED', successCriteria: INJECTION, fromPartner: true },
        { id: 'f2', summary: 'my walk', scope: 'INDIVIDUAL', successCriteria: 'three walks' },
      ],
    });
    expectProbeQuoted(tending);
    expect(tending.match(/PROBE_INJECTION/g)).toHaveLength(2);
    expect(tending).toContain('- f2: my walk (INDIVIDUAL); success criteria: three walks');
    const prompt = buildStagePrompt(4, context({ tendingConversationPrompt: tending }));
    expectProbeQuoted(prompt.dynamicBlock);
  });
});

describe('the Stage 4 sub-chat personas', () => {
  it('quote the partner’s need and proposal; keep the participant’s own in quotes', () => {
    expectProbeQuoted(needsBrainstormPersona(INJECTION, true));
    expectProbeQuoted(proposalRefinementPersona(INJECTION, true));
    expect(needsBrainstormPersona('Rest')).toContain('one specific named need: "Rest".');
    expect(proposalRefinementPersona('Walk daily')).toContain('one specific proposal: "Walk daily".');
  });

  it('the coverage clause quotes only the partner’s needs', () => {
    const clause = coverageReviewOpenNeedsClause([{ needLabel: INJECTION, fromPartner: true }, { needLabel: 'Rest' }]);
    expectProbeQuoted(clause);
    expect(clause).toContain('  - "Rest"');
  });
});
