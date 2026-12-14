/**
 * Until it is claimed, an invitation's id is its bearer secret: whoever reads it can claim the invitation and join
 * the session (M20). Telemetry records it in places our own log lines do not reach: request URLs, span attributes,
 * transaction names, network and console breadcrumbs (AR1-10, review 2026-12-10). These redact it there, on the
 * backend and on mobile alike.
 */

/** `/invitations/<id>` (the API): every segment after it is the id. */
const API_PATH = /(\/invitations\/)[^/?#\s"'`]+/gi;
/**
 * `/invitation/<id>` (the web link, the app route). Only an id-shaped segment: the API also has fixed words there,
 * `/sessions/:id/invitation/confirm` (AR2-12).
 */
const LINK_PATH = /(\/invitation\/)[0-9a-z_-]{16,}/gi;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const NAMES_INVITATION = /invitation/i;

/**
 * The text with every invitation id replaced by `:id`: the path segment after `/invitations/` or `/invitation/`, and
 * any UUID in a text that mentions an invitation (a console line, an error message), or every UUID when `named` says
 * the text's key or a sibling names an invitation. A text that names no invitation keeps its ids: session and user
 * ids are not secrets.
 */
export function redactInvitationRefs(text: string, named = false): string {
  const out = text.replace(API_PATH, '$1:id').replace(LINK_PATH, '$1:id');
  return named || NAMES_INVITATION.test(out) ? out.replace(UUID, ':id') : out;
}

const MAX_DEPTH = 16;

/**
 * Applies {@link redactInvitationRefs} to every string inside `value`, in place (a Sentry event, breadcrumb or
 * transaction may be mutated by its hook), and returns it. A string is returned redacted.
 *
 * A string counts as named (AR2-12) when a key on its path names an invitation, at any depth (`extra.invitationId`,
 * `extra.pendingInvitation.claim.id`: the same rule as mobile's scrubber), or, in an array, when a sibling string
 * does (a console breadcrumb's `arguments: ['[Invitation] opened', <id>]`). Other keys of the same object keep their
 * ids.
 */
export function redactInvitationRefsDeep<T>(
  value: T,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
  named = false,
): T {
  if (typeof value === 'string') return redactInvitationRefs(value, named) as T;
  if (value === null || typeof value !== 'object' || depth >= MAX_DEPTH) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const siblingNames = named || value.some(item => typeof item === 'string' && NAMES_INVITATION.test(item));
    value.forEach((item, i) => {
      value[i] = redactInvitationRefsDeep(item, depth + 1, seen, siblingNames);
    });
    return value;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    record[key] = redactInvitationRefsDeep(record[key], depth + 1, seen, named || NAMES_INVITATION.test(key));
  }
  return value;
}
