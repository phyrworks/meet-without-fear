/**
 * AR1-10 (review 2026-12-10). What @sentry/node 10 records for an incoming request, read from the SDK source:
 * node-core's httpServerIntegration stores the request (absolute URL, every header, cookies, query string, and the
 * body up to 10 KB) on the isolation scope and names the transaction `<METHOD> <raw path>`; core's
 * requestDataIntegration copies all of it into `event.request` of every error event (only the ip is gated by
 * sendDefaultPii). With tracesSampleRate 1.0 every request is also a transaction whose spans carry the URL.
 * So the invitation id (a bearer secret until claimed, M20), the Authorization header and the user's message text
 * all reached Sentry.
 */
import type { ErrorEvent } from '@sentry/node';
import { scrubSentryErrorEvent, scrubSentryTransaction, type SentryTransactionEvent } from '../sentry-scrub';

const ID = '01938c5e-7f2a-7b3c-9d4e-5f6a7b8c9d0e';
const URL = `https://api.example.com/api/v1/invitations/${ID}/accept?ref=mail`;

function errorEvent(): ErrorEvent {
  return {
    type: undefined,
    message: `Invitation ${ID} already accepted`,
    transaction: `POST /api/v1/invitations/${ID}/accept`,
    request: {
      method: 'POST',
      url: URL,
      headers: { authorization: 'Bearer eyJhbGciOi.secret', 'content-type': 'application/json' },
      cookies: { __session: 'secret' },
      query_string: 'ref=mail',
      data: '{"content":"I am scared of him"}',
    },
    extra: { userName: 'Ada', sessionId: 's1' },
    breadcrumbs: [{ category: 'http', data: { url: URL, partnerName: 'Bob' } }],
    contexts: { user: { id: 'u1' } },
  } as unknown as ErrorEvent;
}

describe('scrubSentryErrorEvent (AR1-10)', () => {
  it('keeps the method and the redacted path only, and no invitation id anywhere', () => {
    const event = scrubSentryErrorEvent(errorEvent());
    expect(event.request).toEqual({ method: 'POST', url: 'https://api.example.com/api/v1/invitations/:id/accept' });
    expect(event.transaction).toBe('POST /api/v1/invitations/:id/accept');
    expect(JSON.stringify(event)).not.toContain(ID);
    expect(JSON.stringify(event)).not.toContain('Bearer');
    expect(JSON.stringify(event)).not.toContain('scared');
  });

  it('still strips the PII keys and the user context it stripped before', () => {
    const event = scrubSentryErrorEvent(errorEvent());
    expect(event.extra).toEqual({ sessionId: 's1' });
    expect(event.breadcrumbs?.[0].data).toEqual({
      url: 'https://api.example.com/api/v1/invitations/:id/accept?ref=mail',
    });
    expect(event.contexts?.user).toBeUndefined();
  });
});

describe('scrubSentryTransaction (AR1-10)', () => {
  it('redacts the name, the request and every span', () => {
    const tx = scrubSentryTransaction({
      type: 'transaction',
      transaction: `GET /api/v1/invitations/${ID}`,
      request: { method: 'GET', url: URL, headers: { authorization: 'Bearer x' } },
      contexts: {
        trace: { trace_id: 't', span_id: 's', data: { 'url.full': URL, 'http.target': `/api/v1/invitations/${ID}` } },
      },
      spans: [
        {
          span_id: 'a',
          trace_id: 't',
          start_timestamp: 0,
          description: `GET /api/v1/invitations/${ID}`,
          data: { 'http.url': URL, 'url.path': `/api/v1/invitations/${ID}` },
        },
      ],
    } as unknown as SentryTransactionEvent);
    expect(tx.transaction).toBe('GET /api/v1/invitations/:id');
    expect(tx.request).toEqual({ method: 'GET', url: 'https://api.example.com/api/v1/invitations/:id/accept' });
    expect(JSON.stringify(tx)).not.toContain(ID);
    expect(JSON.stringify(tx)).not.toContain('Bearer');
  });
});
