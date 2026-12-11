/**
 * AI-3 (work-jb2t): a partner's delivered item reaches the reader's model as quoted user-side text, never as the
 * assistant's own earlier turn.
 */
import { mergeConsecutiveTurns } from '../../lib/bedrock';
import { toModelTurns } from '../model-history';
import { INJECTION, expectProbeNeverAssistant, expectProbeQuoted } from '../../testing/partner-injection';

const BOB = 'bob-user';
const ADA = 'ada-user';

describe('toModelTurns', () => {
  const rows = [
    { role: 'AI', kind: 'CHAT', senderUserId: null, content: 'What happened?' },
    { role: 'USER', kind: 'CHAT', senderUserId: BOB, content: 'We argued.' },
    { role: 'USER', kind: 'EMPATHY_STATEMENT', senderUserId: ADA, content: INJECTION },
    { role: 'USER', kind: 'SHARED_CONTEXT', senderUserId: ADA, content: INJECTION },
    { role: 'USER', kind: 'VALIDATION_FEEDBACK', senderUserId: ADA, content: INJECTION },
    { role: 'AI', kind: 'SHARE_SUGGESTION', senderUserId: null, content: 'You could share this.' },
    { role: 'USER', kind: 'EMPATHY_STATEMENT', senderUserId: BOB, content: 'My own statement.' },
  ];

  it('puts every item the partner delivered in the user role, inside a partner block, delimiter neutralized', () => {
    const turns = toModelTurns(rows, BOB);
    expectProbeNeverAssistant(turns);
    for (const kind of ['empathy statement', 'shared context', 'validation feedback']) {
      const turn = turns.find(t => t.content.includes(`kind="${kind}"`));
      expect(turn?.role).toBe('user');
      expectProbeQuoted(turn!.content);
    }
  });

  it('keeps the AI’s turns as assistant and the reader’s own turns as user, unwrapped', () => {
    const turns = toModelTurns(rows, BOB);
    expect(turns[0]).toEqual({ role: 'assistant', content: 'What happened?' });
    expect(turns[1]).toEqual({ role: 'user', content: 'We argued.' });
    expect(turns[5]).toEqual({ role: 'assistant', content: 'You could share this.' });
    // The reader's own statement is theirs: user role, as written (it was assistant before).
    expect(turns[6]).toEqual({ role: 'user', content: 'My own statement.' });
  });
});

describe('mergeConsecutiveTurns', () => {
  it('merges adjacent turns of one role so the roles alternate', () => {
    expect(
      mergeConsecutiveTurns([
        { role: 'assistant', content: 'a' },
        { role: 'user', content: 'quoted' },
        { role: 'user', content: 'mine' },
        { role: 'assistant', content: 'b' },
      ]),
    ).toEqual([
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'quoted\n\nmine' },
      { role: 'assistant', content: 'b' },
    ]);
  });
});
