/**
 * What may reach Sentry from the backend (AR1-10, AR2-1; review 2026-12-10). Read from the installed @sentry/node
 * 10.48 source:
 *
 * - node-core httpServerIntegration stores the incoming request (absolute URL, every header, cookies, query string,
 *   the body up to 10 KB, the client ip) and names the transaction `<METHOD> <path>`; core requestDataIntegration
 *   copies it into `event.request` of every event.
 * - node-core httpServerSpansIntegration gives the server span `http.url` (with the query), `http.target` (path and
 *   query), `http.client_ip` (from X-Forwarded-For, whatever sendDefaultPii says), `http.user_agent`, `http.host`,
 *   `net.peer.ip`, and one `http.request.header.<name>` attribute per header. Outgoing spans carry `url.full`,
 *   `url.query`, `http.query`, `http.fragment`, `server.address`, `network.peer.address`.
 *
 * The TTS route reads the text to speak from `?text=`, the knowledge-base search the user's words from `?q=`, and the
 * topic timeline names a theme in its path. Each test below plants those, an ip, a user agent, a bearer token and an
 * invitation id in every place an event can carry them, and checks that none comes out.
 */
import type { ErrorEvent } from '@sentry/node';
import {
  scrubSentryErrorEvent,
  scrubSentryText,
  scrubSentryTransaction,
  type SentryTransactionEvent,
} from '../sentry-scrub';

const ID = '01938c5e-7f2a-7b3c-9d4e-5f6a7b8c9d0e';
const TTS = 'I%20am%20scared%20of%20him';
const URL_TTS = `https://api.example.com/api/tts?text=${TTS}#x`;
const URL_SEARCH = 'https://api.example.com/api/knowledge-base/search?q=divorce';
const URL_TOPIC = 'https://api.example.com/api/knowledge-base/topics/infidelity';
const URL_INVITE = `https://api.example.com/api/v1/invitations/${ID}/accept?ref=mail`;
// The app calls the topic route under /inner-thoughts; a theme with spaces, percent-encoded or raw.
const TOPIC_ENCODED = 'https://api.example.com/api/v1/inner-thoughts/knowledge-base/topics/fear%20of%20being%20left';
const TOPIC_RAW = '/api/v1/inner-thoughts/knowledge-base/topics/fear of being left';
const ID_NESTED = '01938c5e-7f2a-7b3c-9d4e-000000000002';
const IP = '203.0.113.7';
const UA = 'MWF/1.0 (iPhone; iOS 18.2)';
const SECRETS = [
  'scared',
  'divorce',
  'infidelity',
  'being',
  ID,
  ID_NESTED,
  'ref=mail',
  IP,
  'iPhone',
  'Bearer',
  'session-cookie',
  '10.0.0.4',
];

/** Span or trace data as the SDK writes it, with every planted value. */
function spanData(): Record<string, unknown> {
  return {
    'sentry.op': 'http.server',
    'sentry.origin': 'auto.http.otel.http',
    'http.method': 'GET',
    'http.status_code': 200,
    'http.route': '/api/tts',
    'http.url': URL_TTS,
    'http.target': `/api/tts?text=${TTS}`,
    'url.full': URL_SEARCH,
    'url.path': '/api/knowledge-base/topics/infidelity',
    'url.query': 'q=divorce',
    'http.query': '?q=divorce',
    'http.fragment': '#x',
    'http.host': 'api.example.com',
    'http.client_ip': IP,
    'client.address': IP,
    'net.peer.ip': '10.0.0.4',
    'network.peer.address': '10.0.0.4',
    'http.user_agent': UA,
    'user_agent.original': UA,
    'http.request.header.user_agent': UA,
    'http.request.header.x_forwarded_for': IP,
    'http.request.header.authorization': 'Bearer eyJ.secret',
    'http.request.header.cookie.__session': 'session-cookie',
    'db.system': 'postgresql',
  };
}

function plantedEvent(): Record<string, unknown> {
  return {
    event_id: 'e1',
    level: 'error',
    environment: 'production',
    transaction: `GET /api/tts?text=${TTS}`,
    message: `Upstream failed for ${URL_TTS} from ${IP}`,
    exception: {
      values: [
        {
          type: 'Error',
          value: `fetch ${URL_SEARCH} failed`,
          stacktrace: {
            frames: [{ filename: '/app/dist/controllers/tts.js', function: 'speak', lineno: 39, vars: { text: TTS } }],
          },
        },
      ],
    },
    request: {
      method: 'GET',
      url: URL_TTS,
      query_string: `text=${TTS}`,
      headers: { authorization: 'Bearer eyJ.secret', 'user-agent': UA, 'x-forwarded-for': IP },
      cookies: { __session: 'session-cookie' },
      data: '{"content":"I am scared of him"}',
    },
    user: { ip_address: IP, id: 'u1' },
    contexts: {
      trace: { trace_id: 't', span_id: 's', op: 'http.server', data: spanData() },
      runtime: { name: 'node', version: 'v26.0.0' },
      user: { ip_address: IP },
      request: { url: URL_TOPIC, ip: IP },
      client: { address: IP, user_agent: UA },
    },
    tags: { url: URL_TOPIC, client_ip: IP, user_agent: UA, route: '/api/tts' },
    extra: {
      url: URL_INVITE,
      ip: IP,
      userAgent: UA,
      invitationId: ID,
      sessionId: 's1',
      partnerName: 'Bob',
      // A UUID anywhere under a key naming an invitation (the coordinator's round-2 rule, shared with mobile).
      pendingInvitation: { claim: { id: ID_NESTED } },
    },
    breadcrumbs: [
      {
        category: 'http',
        message: `GET ${URL_TTS}`,
        data: { url: URL_SEARCH, method: 'GET', status_code: 200, 'http.query': 'q=divorce' },
      },
      { category: 'console', message: '[Invitation] opened', data: { arguments: ['[Invitation] opened', ID] } },
      { category: 'console', message: `Fetch ${TOPIC_RAW} failed` },
      { category: 'http', data: { url: TOPIC_ENCODED, method: 'GET', status_code: 200 } },
    ],
    spans: [
      {
        span_id: 'a',
        trace_id: 't',
        op: 'http.client',
        start_timestamp: 0,
        description: `GET ${URL_TTS}`,
        data: spanData(),
      },
      {
        span_id: 'b',
        trace_id: 't',
        op: 'http.client',
        start_timestamp: 0,
        description: `GET ${TOPIC_ENCODED}`,
        data: { 'http.url': TOPIC_ENCODED, 'url.path': TOPIC_RAW },
      },
    ],
    sdkProcessingMetadata: {
      normalizedRequest: { url: URL_TTS, headers: { 'user-agent': UA }, data: 'I am scared of him' },
      ipAddress: IP,
      dynamicSamplingContext: { trace_id: 't' },
    },
  };
}

function expectNoSecrets(scrubbed: unknown): void {
  const text = JSON.stringify(scrubbed);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe('scrubSentryErrorEvent (AR1-10, AR2-1)', () => {
  it('no planted text, query, ip, user agent, token, cookie or invitation id survives anywhere', () => {
    expectNoSecrets(scrubSentryErrorEvent(plantedEvent() as unknown as ErrorEvent));
  });

  it('keeps what an error is diagnosed by', () => {
    const event = scrubSentryErrorEvent(plantedEvent() as unknown as ErrorEvent) as unknown as Record<string, any>;
    expect(event.transaction).toBe('GET /api/tts');
    expect(event.request).toEqual({ method: 'GET', url: 'https://api.example.com/api/tts' });
    expect(event.exception.values[0]).toMatchObject({
      type: 'Error',
      value: 'fetch https://api.example.com/api/knowledge-base/search failed',
    });
    expect(event.exception.values[0].stacktrace.frames[0]).toEqual({
      filename: '/app/dist/controllers/tts.js',
      function: 'speak',
      lineno: 39,
    });
    expect(event.contexts.runtime).toEqual({ name: 'node', version: 'v26.0.0' });
    expect(event.contexts.trace.data).toMatchObject({
      'http.method': 'GET',
      'http.status_code': 200,
      'http.route': '/api/tts',
      'http.url': 'https://api.example.com/api/tts',
      'http.target': '/api/tts',
      'url.full': 'https://api.example.com/api/knowledge-base/search',
      'url.path': '/api/knowledge-base/topics/:tag',
      'sentry.op': 'http.server',
    });
    expect(event.extra).toEqual({
      url: 'https://api.example.com/api/v1/invitations/:id/accept',
      invitationId: ':id',
      sessionId: 's1',
      pendingInvitation: { claim: { id: ':id' } },
    });
    expect(event.breadcrumbs[0]).toEqual({
      category: 'http',
      message: 'GET https://api.example.com/api/tts',
      data: { url: 'https://api.example.com/api/knowledge-base/search', method: 'GET', status_code: 200 },
    });
    expect(event.breadcrumbs[2].message).toBe('Fetch /api/v1/inner-thoughts/knowledge-base/topics/:tag');
    expect(event.breadcrumbs[3].data.url).toBe(
      'https://api.example.com/api/v1/inner-thoughts/knowledge-base/topics/:tag',
    );
    expect(event.user).toBeUndefined();
    expect(event.sdkProcessingMetadata).toEqual({ dynamicSamplingContext: { trace_id: 't' } });
  });
});

describe('scrubSentryTransaction (AR1-10, AR2-1)', () => {
  it('no planted text, query, ip, user agent, token, cookie or invitation id survives anywhere', () => {
    const tx = { ...plantedEvent(), type: 'transaction' } as unknown as SentryTransactionEvent;
    expectNoSecrets(scrubSentryTransaction(tx));
  });

  it('keeps the span tree and what a span is read by', () => {
    const tx = scrubSentryTransaction({ ...plantedEvent(), type: 'transaction' } as unknown as SentryTransactionEvent);
    const span = (tx.spans ?? [])[0] as unknown as Record<string, any>;
    expect(span).toMatchObject({
      span_id: 'a',
      trace_id: 't',
      op: 'http.client',
      description: 'GET https://api.example.com/api/tts',
    });
    expect(span.data).toMatchObject({ 'http.method': 'GET', 'http.status_code': 200, 'db.system': 'postgresql' });
    expect(tx.transaction).toBe('GET /api/tts');
  });
});

// AR3-1 (review round 3): an error the SDK captures itself (not through the logger) still has its JSON.parse snippet
// replaced: in the exception value, the message and the logentry.
describe('JSON.parse snippets (AR3-1)', () => {
  it('are replaced in exception values, messages and logentry', () => {
    const quoted = `Unexpected token 'I', "I am scare"... is not valid JSON`;
    const event = scrubSentryErrorEvent({
      message: `tool input: ${quoted}`,
      logentry: { message: `transcript frame: ${quoted}`, params: [] },
      exception: { values: [{ type: 'SyntaxError', value: quoted }] },
    } as unknown as ErrorEvent) as unknown as Record<string, any>;
    expect(JSON.stringify(event)).not.toContain('scare');
    expect(event.exception.values[0].value).toBe('Unexpected token [snippet] is not valid JSON');
    expect(event.logentry.message).toBe('transcript frame: Unexpected token [snippet] is not valid JSON');
  });
});

// AR3-7 (review round 3): the URL pattern rescanned to the end of the string from every word boundary ("a." repeated
// took 61 ms per 16 KB). Its scheme is capped at 32 characters. No timing here: a 64 KB string with no URL comes back
// unchanged, and a long scheme-like run still leaves a real URL found.
describe('long strings (AR3-7)', () => {
  it('a 64 KB string with no URL comes back unchanged', () => {
    const text = 'a.'.repeat(32 * 1024);
    expect(scrubSentryText(text)).toBe(text);
  });

  it('a URL after a long run of scheme characters is still reduced', () => {
    const text = `${'a'.repeat(100)} https://api.example.com/api/tts?text=scared`;
    expect(scrubSentryText(text)).toBe(`${'a'.repeat(100)} https://api.example.com/api/tts`);
  });
});
