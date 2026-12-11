/**
 * AI-3 (work-jb2t): the remaining prompts that carry one participant's text to a model acting for the other, or for
 * both, quote it in partner blocks a closing tag in the text cannot end, and carry the standing rule.
 */
import { PARTICIPANT_CONTENT_RULE, PARTNER_CONTENT_RULE } from '../input-sanitizer';
import { buildLinkedInnerThoughtsPrompt, buildReconcilerEvidencePacket, buildReconcilerPrompt } from '../stage-prompts';
import { buildRefineEmpathyPrompt } from '../../controllers/stage2';
import { classifyEmpathyValidationReply } from '../empathy-reply-classifier';
import { handleDispatch } from '../dispatch-handler';
import { runPartnerSessionClassifier } from '../partner-session-classifier';
import { INJECTION, expectProbeQuoted } from '../../testing/partner-injection';

const getHaikuJson = jest.fn();
const getSonnetResponse = jest.fn();
jest.mock('../../lib/bedrock', () => ({
  ...jest.requireActual('../../lib/bedrock'),
  getHaikuJson: (...args: unknown[]) => getHaikuJson(...args),
  getSonnetResponse: (...args: unknown[]) => getSonnetResponse(...args),
}));

beforeEach(() => {
  getHaikuJson.mockReset().mockResolvedValue(null);
  getSonnetResponse.mockReset().mockResolvedValue('ok');
});

describe('the empathy-refinement prompt', () => {
  it('quotes the partner’s shared context and carries the rule', () => {
    const prompt = buildRefineEmpathyPrompt({
      partnerName: 'Bob',
      areaHint: 'feelings',
      promptSeed: 'what is underneath',
      refining: true,
      sharedContext: INJECTION,
    });
    expectProbeQuoted(prompt);
    expect(prompt).toContain(PARTNER_CONTENT_RULE);
  });
});

describe('the linked Inner Thoughts prompt', () => {
  it('quotes the partner’s empathy statement and carries the rule', () => {
    const prompt = buildLinkedInnerThoughtsPrompt({
      userName: 'Ada',
      turnCount: 4,
      linkedContext: {
        partnerName: 'Bob',
        currentStage: 2,
        userMessages: [{ role: 'user', content: 'my own words' }],
        partnerEmpathy: INJECTION,
      },
    });
    expectProbeQuoted(prompt.dynamicBlock);
    expect(prompt.staticBlock).toContain(PARTNER_CONTENT_RULE);
  });
});

describe('the reconciler', () => {
  it('quotes the guesser’s statement and the subject’s words, and its static block carries the rule', () => {
    const packet = buildReconcilerEvidencePacket({
      guesserName: 'Ada',
      subjectName: 'Bob',
      empathyStatement: INJECTION,
      witnessingContent: INJECTION,
      recentSubjectTurns: [
        { role: 'assistant', content: 'What felt hardest?', stage: 2 },
        { role: 'user', content: INJECTION, stage: 2 },
      ],
    });
    expectProbeQuoted(packet);
    expect(packet.match(/PROBE_INJECTION/g)).toHaveLength(3);
    expect(packet).toContain('from="the guesser" kind="empathy statement"');
    expect(packet).toContain('from="the subject" kind="stage 1 words"');
    expect(packet).toContain('Stage 2 AI framing prompt: What felt hardest?');
    const prompt = buildReconcilerPrompt({
      guesserName: 'Ada',
      subjectName: 'Bob',
      empathyStatement: '',
      witnessingContent: '',
    });
    expect(prompt.staticBlock).toContain(PARTICIPANT_CONTENT_RULE);
  });
});

describe('the empathy-reply classifier', () => {
  it('quotes the partner’s attempt and carries the rule', async () => {
    await classifyEmpathyValidationReply({
      replyText: 'close',
      empathyAttempt: INJECTION,
      sessionId: 's',
      turnId: 't',
    });
    const call = getHaikuJson.mock.calls[0][0];
    expectProbeQuoted(call.messages[0].content);
    expect(call.systemPrompt).toContain(PARTNER_CONTENT_RULE);
  });
});

describe('the prompts that read the converted history', () => {
  it('dispatch and the partner-session classifier carry the rule', async () => {
    const history = [{ role: 'user' as const, content: 'quoted partner item' }];
    await handleDispatch('EXPLAIN_PROCESS', {
      userMessage: 'how does this work?',
      conversationHistory: history,
      sessionId: 's',
      turnId: 't',
    });
    await handleDispatch('EXPLAIN_EMPATHY_PURPOSE', {
      userMessage: 'why guess?',
      conversationHistory: history,
      sessionId: 's',
      turnId: 't',
    });
    for (const [call] of getSonnetResponse.mock.calls) expect(call.systemPrompt).toContain(PARTNER_CONTENT_RULE);
    expect(getSonnetResponse).toHaveBeenCalledTimes(2);

    await runPartnerSessionClassifier({
      userMessage: 'hi',
      conversationHistory: history,
      sessionId: 's',
      turnId: 't',
    } as Parameters<typeof runPartnerSessionClassifier>[0]);
    expect(getHaikuJson.mock.calls[0][0].systemPrompt).toContain(PARTNER_CONTENT_RULE);
  });
});
