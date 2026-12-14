/**
 * Until it is claimed, an invitation's id is its bearer secret: whoever reads it can claim the invitation and join
 * the session (M20). Telemetry records it in places our own log lines do not reach: request URLs, span attributes,
 * transaction names, network and console breadcrumbs (AR1-10, review 2026-12-10). These redact it there, on the
 * backend and on mobile alike.
 */

/** `/invitation/<id>` (the web link, the app route) and `/invitations/<id>` (the API). */
const INVITATION_PATH = /(\/invitations?\/)[^/?#\s"'`]+/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * The text with every invitation id replaced by `:id`: the path segment after `/invitation/` or `/invitations/`, and
 * any UUID in a text that mentions an invitation (a console line, an error message). A text that names no invitation
 * keeps its ids: session and user ids are not secrets.
 */
export function redactInvitationRefs(text: string): string {
  const out = text.replace(INVITATION_PATH, '$1:id');
  return /invitation/i.test(out) ? out.replace(UUID, ':id') : out;
}

const MAX_DEPTH = 16;

/**
 * Applies {@link redactInvitationRefs} to every string inside `value`, in place (a Sentry event, breadcrumb or
 * transaction may be mutated by its hook), and returns it. A string is returned redacted.
 */
export function redactInvitationRefsDeep<T>(value: T, depth = 0, seen: WeakSet<object> = new WeakSet()): T {
  if (typeof value === 'string') return redactInvitationRefs(value) as T;
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    record[key] = redactInvitationRefsDeep(record[key], depth + 1, seen);
  }
  return value;
}
