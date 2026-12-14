/**
 * What may reach Sentry from the backend (AR1-10, review 2026-12-10).
 *
 * @sentry/node 10 (node-core's httpServerIntegration, core's requestDataIntegration) attaches the incoming request to
 * every error event — the absolute URL, every header (Authorization included), cookies, the query string and the
 * body up to 10 KB — and names each transaction `<METHOD> <raw path>`; with tracing on, every span of the request
 * carries the URL too. The URL can hold an invitation id (a bearer secret until claimed, M20) and the body a user's
 * message. So an event keeps only the request's method and its redacted path, every string has invitation ids
 * redacted, and the name / user-context rules that were here before still apply.
 */
import type { ErrorEvent, NodeOptions } from '@sentry/node';
import { redactInvitationRefsDeep } from '@meet-without-fear/shared';

/** The transaction event a `beforeSendTransaction` hook receives (its type is not re-exported by @sentry/node). */
export type SentryTransactionEvent = Parameters<NonNullable<NodeOptions['beforeSendTransaction']>>[0];

/** Keys that may contain user names / PII — stripped from Sentry context. */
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

function stripPiiKeys(record: Record<string, unknown> | undefined): void {
  if (!record) return;
  for (const key of Object.keys(record)) {
    if (PII_KEYS.has(key)) delete record[key];
  }
}

/** The request as Sentry may keep it: the method and the URL without its query string. */
function trimRequest<E extends ErrorEvent | SentryTransactionEvent>(event: E): void {
  if (!event.request) return;
  const { method, url } = event.request;
  event.request = { method, url: url?.split(/[?#]/)[0] };
}

export function scrubSentryErrorEvent(event: ErrorEvent): ErrorEvent {
  trimRequest(event);
  stripPiiKeys(event.extra);
  for (const breadcrumb of event.breadcrumbs ?? []) stripPiiKeys(breadcrumb.data);
  // Sentry's automatic user context can carry an email, an id and an ip.
  if (event.contexts?.user) delete event.contexts.user;
  return redactInvitationRefsDeep(event);
}

export function scrubSentryTransaction(event: SentryTransactionEvent): SentryTransactionEvent {
  trimRequest(event);
  if (event.contexts?.user) delete event.contexts.user;
  return redactInvitationRefsDeep(event);
}
