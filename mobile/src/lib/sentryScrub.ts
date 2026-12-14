/**
 * What the app hands to Sentry (AR2-1, AR2-2). Private words reach URLs: the text to speak is the TTS request's query
 * string (`useSpeech.ts`), and the SDK copies request URLs into network breadcrumbs, span descriptions and data, the
 * trace context and the transaction name. The native SDK's own network breadcrumbs are merged into the event before
 * `beforeSend`. So every hook strips the query string and fragment from every URL-like string anywhere in what it is
 * given, drops query and client-address attributes, drops console breadcrumbs, strips name keys, and then redacts
 * invitation ids (M20, AR1-10).
 *
 * Pure: each function returns a scrubbed copy and leaves its input alone.
 */
import { redactInvitationRefsDeep } from '@meet-without-fear/shared';

/** Keys that may contain user names, stripped from `extra` and breadcrumb `data`. */
const PII_KEYS = new Set([
  'name', 'firstName', 'guesser', 'subject',
  'guesserName', 'subjectName', 'partnerName',
  'userName', 'userAName', 'userBName',
]);

/** Keys holding a query string, a fragment or the user's address: dropped wherever they appear. */
const DROPPED_KEYS = new Set([
  'query_string',
  'http.query',
  'url.query',
  'url.fragment',
  'http.client_ip',
  'client.address',
  'net.peer.ip',
  'http.user_agent',
  'user_agent.original',
]);

/**
 * Keys whose whole value is a URL or a path (`url`, `http.url`, `url.full`, `http.target`, a navigation breadcrumb's
 * `from`/`to`, `last_url`): everything from the first `?` or `#` goes, so an unencoded query with spaces goes too.
 */
const URL_KEY = /(^|[._])(url|uri|href|target|from|to)$|^url\.full$/i;

/** A query or fragment after an absolute URL in free text: `GET https://host/api/tts?text=… [200]`. */
// The scheme is capped at 32 characters (AR3-7): unbounded, a failed match rescans from every word boundary.
const ABSOLUTE_URL_QUERY = /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>?#]*)[?#][^\s"'<>]*/gi;
/** A query or fragment after a path in free text: `GET /api/tts?text=…`. */
const PATH_QUERY = /(^|[\s"'(=,[])(\/[^\s"'<>?#]*)[?#][^\s"'<>]*/g;

/**
 * A key naming an invitation (`invitationId`, `invitation_ids`, `pendingInvitation`). The shared redactor replaces a
 * bare UUID only when its own string says "invitation"; an id alone under such a key would pass (AR2-12). Every UUID
 * under one, at any depth, is replaced.
 */
const INVITATION_KEY = /invitation/i;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * A knowledge-base topic tag is the AI-derived theme of a private reflection, and it travels in a path segment: the
 * API's `/knowledge-base/topics/<tag>` and the screen route `/inner-thoughts/knowledge-base/<tag>`, where a person's
 * or theme's name can stand too. Both become `:tag`. The API's list routes and its `people/<id>` and `themes/<id>`
 * (ids, not names) and `search` stay, and so does the route pattern `[topic]`. A segment ends at `/`, `?` or `#`; in free text
 * also at whitespace, while in a URL field an unencoded tag with spaces runs to the next `/`. A quote or an apostrophe
 * never ends it (AR3-2). The backend's rule is the shared `redactTopicTags`, which also runs past whitespace; this
 * one keeps a breadcrumb's ` [200]` after an encoded tag, so a raw tag with spaces in free text keeps its later words.
 */
function knowledgeBaseTag(segmentEnd: string): [RegExp, RegExp] {
  const segment = `[^${segmentEnd}]+`;
  const kept = `(?:topics|people|themes|search|\\[topic\\])(?:[${segmentEnd}]|$)`;
  return [
    new RegExp(`(/knowledge-base/topics/)${segment}`, 'gi'),
    new RegExp(`(/knowledge-base/)(?!${kept})${segment}`, 'gi'),
  ];
}
// No quote or apostrophe ends a tag (AR3-2): URL parsing and encodeURIComponent leave `'` raw.
const TAG_IN_TEXT = knowledgeBaseTag('/?#\\s');
const TAG_IN_URL_FIELD = knowledgeBaseTag('/?#');

const MAX_DEPTH = 16;

function stripQueries(text: string): string {
  return text.replace(ABSOLUTE_URL_QUERY, '$1').replace(PATH_QUERY, '$1$2');
}

function scrubString(text: string, key: string, underInvitationKey: boolean): string {
  const urlField = URL_KEY.test(key);
  const stripped = urlField ? text.replace(/[?#][\s\S]*$/, '') : stripQueries(text);
  const [topicPath, routePath] = urlField ? TAG_IN_URL_FIELD : TAG_IN_TEXT;
  const untagged = stripped.replace(topicPath, '$1:tag').replace(routePath, '$1:tag');
  return underInvitationKey ? untagged.replace(UUID, ':id') : untagged;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function scrubValue(
  value: unknown,
  key: string,
  underInvitationKey: boolean,
  depth: number,
  seen: WeakSet<object>
): unknown {
  if (typeof value === 'string') return scrubString(value, key, underInvitationKey);
  if (Array.isArray(value) || isPlainObject(value)) {
    // Past the depth limit, or a cycle: nothing below is inspected, so nothing below is sent.
    if (depth >= MAX_DEPTH || seen.has(value)) return '[scrubbed]';
    seen.add(value);
    if (Array.isArray(value)) {
      return value.map((item) => scrubValue(item, key, underInvitationKey, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      if (DROPPED_KEYS.has(childKey)) continue;
      const childUnderInvitationKey = underInvitationKey || INVITATION_KEY.test(childKey);
      out[childKey] = scrubValue(child, childKey, childUnderInvitationKey, depth + 1, seen);
    }
    return out;
  }
  return value;
}

function scrubDeep<T>(value: T): T {
  return scrubValue(value, '', false, 0, new WeakSet()) as T;
}

function withoutPii<R extends Record<string, unknown>>(record: R): R {
  const out = { ...record };
  for (const key of Object.keys(out)) {
    if (PII_KEYS.has(key)) delete out[key];
  }
  return out;
}

interface ScrubbableBreadcrumb {
  category?: string;
  data?: Record<string, unknown>;
}

interface ScrubbableEvent {
  breadcrumbs?: ScrubbableBreadcrumb[];
  extra?: Record<string, unknown>;
}

function isConsoleBreadcrumb(breadcrumb: ScrubbableBreadcrumb): boolean {
  // Console capture is off in the SDK (AR2-2); this also drops any that arrive another way.
  return breadcrumb.category === 'console';
}

function scrubBreadcrumbBody<B extends ScrubbableBreadcrumb>(breadcrumb: B): B {
  const out = scrubDeep(breadcrumb);
  return out.data ? { ...out, data: withoutPii(out.data) } : out;
}

/** `beforeBreadcrumb`: a scrubbed copy, or `null` to drop a console breadcrumb. */
export function scrubSentryBreadcrumb<B extends ScrubbableBreadcrumb>(breadcrumb: B): B | null {
  if (isConsoleBreadcrumb(breadcrumb)) return null;
  return redactInvitationRefsDeep(scrubBreadcrumbBody(breadcrumb));
}

/** `beforeSend` and `beforeSendTransaction`: a scrubbed copy of the event. */
export function scrubSentryEvent<E extends ScrubbableEvent>(event: E): E {
  const out = scrubDeep(event);
  if (out.breadcrumbs) {
    out.breadcrumbs = out.breadcrumbs
      .filter((breadcrumb) => !isConsoleBreadcrumb(breadcrumb))
      .map((breadcrumb) => (breadcrumb.data ? { ...breadcrumb, data: withoutPii(breadcrumb.data) } : breadcrumb));
  }
  if (out.extra) {
    out.extra = withoutPii(out.extra);
  }
  return redactInvitationRefsDeep(out);
}

/** A transaction carries its URLs in the name, `contexts.trace.data` and every span; the same scrub covers them. */
export const scrubSentryTransaction = scrubSentryEvent;
