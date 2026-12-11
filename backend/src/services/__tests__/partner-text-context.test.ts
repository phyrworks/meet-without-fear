/**
 * AI-3 (work-jb2t): the context injected into a participant's turn quotes what the partner shared — the shared-content
 * history, the consented share state, and the current/prior stage history — in partner blocks a closing tag in the
 * text cannot end. The participant's own items stay as they were.
 */
import { formatContextForPrompt, formatSharedContentHistory, type ContextBundle } from '../context-assembler';
import type { MemoryIntentResult } from '../memory-intent';
import { INJECTION, expectProbeQuoted } from '../../testing/partner-injection';

const AT = new Date('2026-12-01T10:00:00Z');

const bundle = (overrides: Partial<ContextBundle>): ContextBundle => ({
  conversationContext: { recentTurns: [], turnCount: 0, sessionDurationMinutes: 0, timeSinceLastUserTurnMs: null },
  emotionalThread: { initialIntensity: null, currentIntensity: null, trend: 'unknown', notableShifts: [] },
  stageContext: { stage: 2, milestones: {} },
  userName: 'Ada',
  intent: { intent: 'emotional_validation', depth: 'light' } as MemoryIntentResult,
  assembledAt: AT.toISOString(),
  ...overrides,
});

describe('formatSharedContentHistory', () => {
  it('quotes the partner’s statement, shared context and shared need; keeps the participant’s own as written', () => {
    const text = formatSharedContentHistory({
      empathyAttempts: [
        {
          direction: 'partner_to_user',
          status: 'REVEALED',
          content: INJECTION,
          submittedAt: AT,
          deliveredAt: AT,
          revealedAt: AT,
          validatedAt: null,
        },
        {
          direction: 'user_to_partner',
          status: 'REVEALED',
          content: 'My own guess.',
          submittedAt: AT,
          deliveredAt: AT,
          revealedAt: AT,
          validatedAt: null,
        },
      ],
      sharedContexts: [
        {
          direction: 'partner_to_user',
          status: 'ACCEPTED',
          deliveryStatus: 'DELIVERED',
          content: INJECTION,
          sharedAt: AT,
          deliveredAt: AT,
        },
      ],
      sharedNeeds: [{ direction: 'partner_to_user', category: 'CONNECTION', sharedText: INJECTION, sharedAt: AT }],
      guidance: [],
    })!;
    expectProbeQuoted(text);
    expect(text.match(/PROBE_INJECTION/g)).toHaveLength(3);
    for (const kind of ['empathy statement', 'shared context', 'shared need']) expect(text).toContain(`kind="${kind}"`);
    expect(text).toContain('You shared an empathy statement: "My own guess."');
  });
});

describe('formatContextForPrompt', () => {
  it('quotes the partner’s items in the consented share state and the current and prior stage history', () => {
    const text = formatContextForPrompt(
      bundle({
        consentedShareState: {
          items: [
            { kind: 'empathy_attempt', direction: 'partner_to_user', lifecycleStatus: 'REVEALED', content: INJECTION },
            { kind: 'additional_context', direction: 'user_to_partner', lifecycleStatus: 'ACCEPTED', content: 'mine' },
          ],
        },
        currentStageHistory: {
          stage: 2,
          messages: [
            { role: 'user', content: 'my turn', stage: 2, timestamp: AT.toISOString() },
            { role: 'shared_context', content: INJECTION, stage: 2, timestamp: AT.toISOString(), fromPartner: true },
          ],
        },
        priorStageSummaries: {
          stages: [
            {
              stage: 1,
              userTurnCount: 1,
              assistantTurnCount: 0,
              highlights: [
                {
                  role: 'empathy_statement',
                  content: INJECTION,
                  stage: 1,
                  timestamp: AT.toISOString(),
                  fromPartner: true,
                },
              ],
            },
          ],
        },
      }),
    );
    expectProbeQuoted(text);
    expect(text.match(/PROBE_INJECTION/g)).toHaveLength(3);
    expect(text).toContain('- You shared additional context (ACCEPTED): mine');
    expect(text).toContain('- User: my turn');
  });
});
