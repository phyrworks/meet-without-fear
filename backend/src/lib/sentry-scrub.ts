/**
 * What may reach Sentry from the backend (AR1-10, AR2-1; review 2026-12-10).
 *
 * @sentry/node 10 attaches the incoming request to every error event (the absolute URL, every header, cookies, the
 * query string, the body up to 10 KB, the client ip; node-core httpServerIntegration, core requestDataIntegration).
 * With tracing on, every request is a transaction whose spans carry the URL with its query, the client ip, the user
 * agent and one attribute per header (node-core httpServerSpansIntegration). A query can hold the user's words (TTS
 * `?text=`, knowledge-base `?q=`), a path an invitation id or a topic tag, a header the bearer token.
 *
 * So an event is rebuilt from an allow-list, the same for error events and transactions:
 * - top-level fields, contexts, trace and span fields, span attributes, breadcrumb fields and breadcrumb data are
 *   kept only when listed below; `user` is never kept;
 * - `request` keeps its method and URL only;
 * - free-form maps (`extra`, `tags`, the kept contexts) lose every key that names an ip, an address, a user agent, a
 *   header, a cookie, a token or a query, and the name keys;
 * - every kept string has each URL or path in it reduced by `logPath` (no query or fragment, no invitation id, no
 *   topic tag), and ip addresses replaced;
 * - invitation ids are redacted everywhere, by text, by key and by sibling (shared redactInvitationRefsDeep).
 * Stack frames keep their location only: no local variables.
 */
import type { ErrorEvent, NodeOptions } from '@sentry/node';
import { redactInvitationRefsDeep, redactTopicTags } from '@meet-without-fear/shared';
import { logPath, scrubJsonParseSnippet } from './log-redact';

/** The transaction event a `beforeSendTransaction` hook receives (its type is not re-exported by @sentry/node). */
export type SentryTransactionEvent = Parameters<NonNullable<NodeOptions['beforeSendTransaction']>>[0];

type Json = Record<string, unknown>;

const EVENT_KEYS = new Set([
  'event_id',
  'type',
  'timestamp',
  'start_timestamp',
  'level',
  'platform',
  'logger',
  'server_name',
  'release',
  'dist',
  'environment',
  'sdk',
  'message',
  'logentry',
  'transaction',
  'transaction_info',
  'exception',
  'breadcrumbs',
  'contexts',
  'tags',
  'extra',
  'fingerprint',
  'spans',
  'measurements',
  'debug_meta',
  'modules',
  'request',
  'sdkProcessingMetadata',
]);
const CONTEXT_KEYS = new Set(['trace', 'runtime', 'os', 'app', 'device', 'culture', 'cloud_resource', 'response']);
const TRACE_KEYS = new Set(['trace_id', 'span_id', 'parent_span_id', 'op', 'status', 'origin', 'data']);
const SPAN_KEYS = new Set([
  'span_id',
  'trace_id',
  'parent_span_id',
  'segment_id',
  'is_segment',
  'start_timestamp',
  'timestamp',
  'exclusive_time',
  'op',
  'description',
  'status',
  'origin',
  'data',
  'measurements',
]);
/** Span attributes a span is read by. URLs here are reduced by logPath; ip, agent, header and query keys are absent. */
const SPAN_DATA_KEYS = new Set([
  'http.method',
  'http.request.method',
  'http.status_code',
  'http.response.status_code',
  'http.status_text',
  'http.route',
  'http.flavor',
  'http.scheme',
  'http.url',
  'http.target',
  'http.host',
  'url.full',
  'url.path',
  'url.scheme',
  'url.template',
  'server.address',
  'server.port',
  'net.host.name',
  'net.host.port',
  'net.transport',
  'network.protocol.name',
  'network.protocol.version',
  'http.request_content_length_uncompressed',
  'http.response_content_length',
  'http.response_content_length_uncompressed',
  'http.request.body.size',
  'http.response.body.size',
  'otel.kind',
]);
const SPAN_DATA_PREFIXES = ['sentry.', 'express.', 'db.', 'code.'];
const BREADCRUMB_KEYS = new Set(['type', 'category', 'level', 'timestamp', 'message', 'data', 'event_id']);
const BREADCRUMB_DATA_KEYS = new Set([
  'method',
  'url',
  'status_code',
  'http.method',
  'http.response.status_code',
  'reason',
  'from',
  'to',
  'logger',
]);
const FRAME_KEYS = new Set([
  'filename',
  'abs_path',
  'function',
  'module',
  'lineno',
  'colno',
  'in_app',
  'context_line',
  'pre_context',
  'post_context',
  'platform',
]);

/** Keys that may contain user names / PII — stripped from `extra` and `tags`. */
const PII_KEYS = new Set([
  'name',
  'firstName',
  'guesser',
  'subject',
  'guesserName',
  'subjectName',
  'partnerName',
  'userName',
  'userAName',
  'userBName',
  'email',
  'clerkId',
  'content',
  'conversationSummary',
]);
/** A key in a free-form map that names an ip, an address, a user agent, a header, a cookie, a token or a query. */
const DENIED_KEY =
  /(^|[._\-\s])(ips?|address|addr|cookies?|headers?|authorization|token|query|fragment|referr?er)$|ip_?address|client_?ip|user_?agent|forwarded|peer/i;

// The scheme is capped at 32 characters (AR3-7): unbounded, a failed match rescanned to the end of the string from
// every word boundary, quadratic in a long run like "a.a.a.…" (the Host header reaches kept span attributes).
const URL_OR_PATH = /(?:\b[a-z][a-z0-9+.-]{0,31}:\/\/|(?<![\w.:/])\/)[^\s"'<>]*/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6 = /\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b|(?:\b[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?\b/gi;

/** A kept string: each URL or path reduced by logPath, each ip address replaced. */
export function scrubSentryText(text: string): string {
  // The topic tag first, over the whole text: a raw theme has spaces, which end a URL_OR_PATH match.
  // And a JSON.parse error's quoted input (AR3-1): exception values, messages and logentry are kept strings.
  return scrubJsonParseSnippet(redactTopicTags(text))
    .replace(URL_OR_PATH, logPath)
    .replace(IPV4, '[ip]')
    .replace(IPV6, '[ip]');
}

function isObject(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * A free-form value: strings scrubbed, denied keys dropped at any depth; with `names`, the name keys too (`extra` and
 * `tags`, where our own log fields land — not the SDK's contexts, whose `name` is the runtime's or the OS's).
 */
function cleanFree(value: unknown, names = false, depth = 0): unknown {
  if (typeof value === 'string') return scrubSentryText(value);
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => cleanFree(v, names, depth + 1));
  const out: Json = {};
  for (const [key, v] of Object.entries(value)) {
    if (DENIED_KEY.test(key) || (names && PII_KEYS.has(key))) continue;
    out[key] = cleanFree(v, names, depth + 1);
  }
  return out;
}

/** The listed keys of `value`, each cleaned. */
function pick(
  value: unknown,
  keys: Set<string>,
  clean: (key: string, v: unknown) => unknown = (_k, v) => cleanFree(v),
): Json | undefined {
  if (!isObject(value)) return undefined;
  const out: Json = {};
  for (const [key, v] of Object.entries(value)) {
    if (keys.has(key)) out[key] = clean(key, v);
  }
  return out;
}

function cleanSpanData(data: unknown): Json | undefined {
  if (!isObject(data)) return undefined;
  const out: Json = {};
  for (const [key, v] of Object.entries(data)) {
    if (SPAN_DATA_KEYS.has(key) || SPAN_DATA_PREFIXES.some(prefix => key.startsWith(prefix))) out[key] = cleanFree(v);
  }
  return out;
}

const cleanTraceOrSpan = (key: string, v: unknown) => (key === 'data' ? cleanSpanData(v) : cleanFree(v));

function cleanContexts(contexts: unknown): Json | undefined {
  return pick(contexts, CONTEXT_KEYS, (key, v) =>
    key === 'trace' ? pick(v, TRACE_KEYS, cleanTraceOrSpan) : cleanFree(v),
  );
}

function cleanBreadcrumb(crumb: unknown): Json | undefined {
  return pick(crumb, BREADCRUMB_KEYS, (key, v) => (key === 'data' ? pick(v, BREADCRUMB_DATA_KEYS) : cleanFree(v)));
}

function cleanException(exception: unknown): Json | undefined {
  if (!isObject(exception) || !Array.isArray(exception.values)) return undefined;
  return {
    values: exception.values.map(value =>
      pick(value, new Set(['type', 'value', 'module', 'thread_id', 'mechanism', 'stacktrace']), (key, v) => {
        if (key === 'mechanism') return pick(v, new Set(['type', 'handled', 'synthetic']));
        if (key === 'stacktrace') {
          const frames = isObject(v) && Array.isArray(v.frames) ? v.frames : [];
          // Code and its location, as written: no local variables (`vars`), nothing rewritten.
          return { frames: frames.map(frame => pick(frame, FRAME_KEYS, (_k, f) => f)) };
        }
        return cleanFree(v);
      }),
    ),
  };
}

function cleanRequest(request: unknown): Json | undefined {
  if (!isObject(request)) return undefined;
  const out: Json = {};
  if (typeof request.method === 'string') out.method = request.method;
  if (typeof request.url === 'string') out.url = scrubSentryText(request.url);
  return out;
}

function cleanProcessingMetadata(metadata: unknown): unknown {
  if (!isObject(metadata)) return metadata;
  // The SDK drops this before sending; the request copy and the ip go now regardless.
  const { normalizedRequest: _request, ipAddress: _ip, ...rest } = metadata;
  return rest;
}

function cleanEvent(event: Json): Json {
  const out: Json = {};
  for (const [key, value] of Object.entries(event)) {
    if (!EVENT_KEYS.has(key) || value === undefined) continue;
    switch (key) {
      case 'request':
        out.request = cleanRequest(value);
        break;
      case 'contexts':
        out.contexts = cleanContexts(value);
        break;
      case 'breadcrumbs':
        out.breadcrumbs = Array.isArray(value) ? value.map(cleanBreadcrumb) : undefined;
        break;
      case 'spans':
        out.spans = Array.isArray(value) ? value.map(span => pick(span, SPAN_KEYS, cleanTraceOrSpan)) : undefined;
        break;
      case 'exception':
        out.exception = cleanException(value);
        break;
      case 'sdk':
      case 'modules':
      case 'debug_meta':
      case 'measurements':
        out[key] = value;
        break;
      case 'sdkProcessingMetadata':
        out.sdkProcessingMetadata = cleanProcessingMetadata(value);
        break;
      case 'extra':
      case 'tags':
        out[key] = cleanFree(value, true);
        break;
      default:
        out[key] = cleanFree(value);
    }
  }
  return redactInvitationRefsDeep(out);
}

export function scrubSentryErrorEvent(event: ErrorEvent): ErrorEvent {
  return cleanEvent(event as unknown as Json) as unknown as ErrorEvent;
}

export function scrubSentryTransaction(event: SentryTransactionEvent): SentryTransactionEvent {
  return cleanEvent(event as unknown as Json) as unknown as SentryTransactionEvent;
}

/**
 * The hooks every Sentry client in the backend uses (server.ts). Error events from the logger's Sentry transport
 * (lib/logger.ts, captureException / captureMessage) pass through the same client, so through `beforeSend`.
 */
export const sentryScrubHooks = {
  beforeSend(event: ErrorEvent): ErrorEvent | null {
    // Drop development environment events to prevent local dev noise in Sentry
    if (event.environment === 'development') return null;
    return scrubSentryErrorEvent(event);
  },
  beforeSendTransaction(event: SentryTransactionEvent): SentryTransactionEvent | null {
    if (event.environment === 'development') return null;
    return scrubSentryTransaction(event);
  },
};
