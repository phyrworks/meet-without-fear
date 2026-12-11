/**
 * A person's name is one line (AI-3, work-jb2t): no control characters (Unicode Cc: C0, DEL, C1 — line feed, carriage
 * return, tab, NEL…) and no Unicode line or paragraph separator. Names are set into AI prompts, so a line break in one
 * would add a line to the prompt. The person_name domain and participant.display_name refuse the same set
 * (`[[:cntrl:]\u2028\u2029]` under pg_c_utf8); joiners such as ZWNJ, written in Persian names, are not refused.
 */
const NOT_ONE_LINE = /[\p{Cc}\u2028\u2029]/u;

export const ONE_LINE_NAME_MESSAGE = 'Name must be on one line';

export function isOneLineName(value: string): boolean {
  return !NOT_ONE_LINE.test(value);
}
