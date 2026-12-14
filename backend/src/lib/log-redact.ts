/**
 * What a log line may not carry: the data a Postgres error quotes (work-k5fk.30).
 *
 * A constraint violation's DETAIL quotes the row — "Failing row contains (<every column>)" for a CHECK or NOT
 * NULL, "Key (<cols>)=(<values>)" for a unique or foreign key — and with no FIELD_ENCRYPTION_KEY (dev, test, and
 * production until REQUIRE_FIELD_ENCRYPTION) those columns are plaintext: a private message, a need, an empathy
 * attempt. errorHandler already answers and logs a violation by its SQLSTATE and constraint only; this is the
 * same rule for every other log call (`logger.error('… failed', error)` in the services), applied once in the
 * logger's format, so it reaches the console and Sentry alike.
 *
 * Where it hides, per driver shape (errors.ts has the full list): a node-postgres DatabaseError's own `detail`
 * (and `message` when a function RAISEs with one in it); a Prisma error's `meta.driverAdapterError.cause.detail`
 * and `cause.originalMessage`; Prisma 6's `meta.message`, which embeds "DETAIL: …". Every `detail` string is
 * dropped and every other string has its quoting tail cut (scrubPgDetail); identifiers (code, constraint,
 * column, table) stay, so a log still says which rule fired.
 */

import { redactTopicTags } from '@meet-without-fear/shared';

/**
 * Removes the parts of a Postgres error text that quote data. Over-strips by
 * design: values can contain parentheses and newlines, so everything from the
 * first marker to the end of the text goes.
 */
export function scrubPgDetail(text: string): string {
  return text
    .replace(/\bDETAIL:[\s\S]*$/, 'DETAIL: [redacted]')
    .replace(/Failing row contains[\s\S]*$/, 'Failing row contains [redacted]')
    .replace(/\bKey \([\s\S]*$/, 'Key [redacted]');
}

/**
 * A JSON.parse SyntaxError quotes its input (V8, Node 20 and later): `Unexpected token 'S', "Sorry, I c"... is not
 * valid JSON`, `..."er", "x": oops and m"... is not valid JSON`, `"undefined" is not valid JSON`; older engines
 * `Unexpected token I in JSON at position 0`. The input is often a model reply or a transcript (AR3-1). The quoted
 * part, and the token, become `[snippet]`. Messages that quote nothing (`Unexpected end of JSON input`, `Expected
 * ':' after property name in JSON at position 4`) are left as they are.
 */
const JSON_SNIPPET_QUOTED = /(Unexpected token '[^\n]{1,4}?', )?(?:\.\.\.)?"[\s\S]*?"(?:\.\.\.)? is not valid JSON/g;
const JSON_SNIPPET_TOKEN = /Unexpected token (?!\[snippet\])[^\n]{1,4}? in JSON/g;

export function scrubJsonParseSnippet(text: string): string {
  return text
    .replace(JSON_SNIPPET_QUOTED, (_m, token?: string) =>
      token ? 'Unexpected token [snippet] is not valid JSON' : '[snippet] is not valid JSON',
    )
    .replace(JSON_SNIPPET_TOKEN, 'Unexpected token [snippet] in JSON');
}

/** A log string: no Postgres row data, no JSON.parse input. */
function scrubLogText(text: string): string {
  return scrubJsonParseSnippet(scrubPgDetail(text));
}

const MAX_DEPTH = 8;

/** A copy of `value` safe to log: every `detail` string redacted, every other string scrubbed. */
export function redactForLog(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') return scrubLogText(value);
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(v => redactForLog(v, depth + 1, seen));
  if (value instanceof Date || Buffer.isBuffer(value)) return value;
  const out: Record<string, unknown> = {};
  // An Error's name, message and stack are own non-enumerable (or inherited) properties: carry them over too.
  if (value instanceof Error) {
    out.name = value.name;
    out.message = scrubLogText(value.message);
    if (value.stack) out.stack = scrubStack(value.stack);
  }
  for (const [k, v] of Object.entries(value)) {
    out[k] =
      k === 'detail' && typeof v === 'string'
        ? '[redacted]'
        : k === 'stack' && typeof v === 'string'
          ? scrubStack(v)
          : redactForLog(v, depth + 1, seen);
  }
  return out;
}

/** A stack whose header quoted data keeps its frames under the scrubbed header. */
function scrubStack(stack: string): string {
  const scrubbed = scrubLogText(stack);
  if (scrubbed === stack) return stack;
  const frames = stack.split('\n').filter(line => /^\s+at /.test(line));
  return [scrubbed.split('\n')[0], ...frames].join('\n');
}

/**
 * Redacts a winston info object in place (its string keys; the splat's arguments too, which a transport could
 * read), for logger.ts's format.
 */
export function redactLogInfo<T extends Record<string | symbol, unknown>>(info: T): T {
  for (const k of Object.keys(info)) {
    const v = info[k];
    (info as Record<string, unknown>)[k] =
      k === 'detail' && typeof v === 'string'
        ? '[redacted]'
        : k === 'stack' && typeof v === 'string'
          ? scrubStack(v)
          : redactForLog(v);
  }
  const splat = Symbol.for('splat');
  if (Array.isArray(info[splat]))
    (info as Record<symbol, unknown>)[splat] = (info[splat] as unknown[]).map(v => redactForLog(v));
  return info;
}

/**
 * A request path or URL for a log line or a telemetry event.
 *
 * - `/invitations/<id>` names its route, `/invitations/:id` (M20, API-9). Until it is claimed, an invitation's id is
 *   its bearer secret: whoever reads it in a log can claim the invitation and join.
 * - The query string and fragment are dropped (AR2-1): TTS sends the text to speak as `?text=`, the knowledge-base
 *   search sends the user's words as `?q=`.
 * - `/knowledge-base/topics/<tag>` names its route, `/knowledge-base/topics/:tag` (AR2-1): the tag is a theme drawn
 *   from the user's content. It is the one route parameter that is free text (routes/knowledge-base.ts). The shared
 *   redactTopicTags does it, the same function mobile's scrubber calls.
 */
// Case-insensitive (AR3-8): Express routes /api/Invitations/<id> to the same handler.
export function logPath(path: string): string {
  return redactTopicTags(path.split(/[?#]/)[0].replace(/(\/invitations\/)[^/]+/gi, '$1:id'));
}
