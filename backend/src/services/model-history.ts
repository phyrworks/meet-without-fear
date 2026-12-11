/**
 * A participant's conversation as model turns (AI-3, work-jb2t).
 *
 * A MAIN conversation holds the participant's own turns, the AI's replies, and items DELIVERED from the partner
 * (an empathy statement, shared context, validation feedback: role USER, the partner as sender). The old mapping sent
 * every row that was not a USER chat turn in the assistant role, so the reader's model read the partner's words as
 * its own earlier reply. Here a row is:
 *   - the AI's (role AI or SYSTEM): assistant;
 *   - the reader's own (role USER, sent by the reader): user, as written;
 *   - anyone else's (role USER, any other sender): user, inside a partner block (quotePartnerContent).
 * Consecutive same-role turns are merged at the model boundary (lib/bedrock.ts mergeConsecutiveTurns).
 */

import { quotePartnerContent, type PartnerContentKind } from './input-sanitizer';

export interface ModelTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** The columns a row needs to be placed: its target role and kind, and who sent it. */
export interface HistoryRow {
  role: string;
  kind: string;
  senderUserId: string | null;
  content: string;
}

const KIND_LABEL: Record<string, PartnerContentKind> = {
  EMPATHY_STATEMENT: 'empathy statement',
  SHARED_CONTEXT: 'shared context',
  VALIDATION_FEEDBACK: 'validation feedback',
};

/** Written by someone other than the reader: a USER-role row the reader did not send. */
export function isFromPartner(row: Pick<HistoryRow, 'role' | 'senderUserId'>, readerUserId: string): boolean {
  return row.role === 'USER' && row.senderUserId !== readerUserId;
}

/** One row as the reader's model receives it. */
export function toModelTurn(row: HistoryRow, readerUserId: string): ModelTurn {
  if (isFromPartner(row, readerUserId)) {
    return { role: 'user', content: quotePartnerContent(row.content, KIND_LABEL[row.kind] ?? 'shared item') };
  }
  return { role: row.role === 'USER' ? 'user' : 'assistant', content: row.content };
}

/** The rows, in order, as the reader's model receives them. */
export function toModelTurns(rows: HistoryRow[], readerUserId: string): ModelTurn[] {
  return rows.map(row => toModelTurn(row, readerUserId));
}
