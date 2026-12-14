/**
 * AR2-1 / AR2-2 / AR2-12: what the app hands to Sentry. Private words reach a URL's query string in the TTS request
 * (`/tts?text=<the text spoken>`) and in a search (`?q=<the words searched>`); the SDK copies URLs into breadcrumbs,
 * spans, the request, contexts, tags, extra and the transaction name. These place both in every one of those places
 * and assert they are gone, that invitation ids stay redacted, and that the path stays for debugging.
 */
import { scrubSentryBreadcrumb, scrubSentryEvent, scrubSentryTransaction } from '../sentryScrub';

const TTS_WORDS = 'I am scared of losing you';
const SEARCH_WORDS = 'why does he never listen';
const INVITATION_ID = '0193f6d2-7c1a-7b4e-9a2b-3c4d5e6f7a8b';

const ttsQuery = new URLSearchParams({ text: TTS_WORDS, voice: 'alloy', speed: '1' }).toString();
const searchQuery = new URLSearchParams({ q: SEARCH_WORDS }).toString();
const TTS_URL = `https://api.example.test/api/tts?${ttsQuery}`;
const SEARCH_URL = `https://api.example.test/api/inner-thoughts/knowledge-base/search?${searchQuery}#results`;
const INVITATION_URL = `https://api.example.test/api/invitations/${INVITATION_ID}?ref=mail`;

/** Every spelling the private words can take once they are in a URL. */
const FORBIDDEN = [
  'scared',
  'losing',
  'never listen',
  'never+listen',
  'never%20listen',
  'ref=mail',
  '#results',
  INVITATION_ID,
  '203.0.113.7',
];

function expectClean(value: unknown) {
  const json = JSON.stringify(value);
  for (const word of FORBIDDEN) {
    expect(json).not.toContain(word);
  }
}

/** URLs as the SDK writes them: bare in data, after a method in a message or span description. */
function urlFields(url: string) {
  return {
    url,
    'http.url': url,
    'url.full': url,
    'http.target': url.replace('https://api.example.test', ''),
    'http.query': url.split('?')[1],
    'url.query': url.split('?')[1],
    'http.client_ip': '203.0.113.7',
    'client.address': '203.0.113.7',
    'net.peer.ip': '203.0.113.7',
  };
}

describe('scrubSentryBreadcrumb', () => {
  it('strips the query and fragment from fetch/xhr breadcrumb URLs and messages, keeping the path', () => {
    for (const url of [TTS_URL, SEARCH_URL, INVITATION_URL]) {
      const out = scrubSentryBreadcrumb({
        category: 'fetch',
        type: 'http',
        message: `GET ${url} [200]`,
        data: { method: 'GET', status_code: 200, ...urlFields(url) },
      });
      expect(out).not.toBeNull();
      expectClean(out);
    }
    const tts = scrubSentryBreadcrumb({ category: 'xhr', data: { url: TTS_URL } });
    expect(tts?.data?.url).toBe('https://api.example.test/api/tts');
  });

  it('strips an unencoded query to the end of a URL field', () => {
    const out = scrubSentryBreadcrumb({
      category: 'navigation',
      data: { from: `/search?q=${SEARCH_WORDS}`, to: `/tts?text=${TTS_WORDS}` },
    });
    expectClean(out);
    expect(out?.data).toEqual({ from: '/search', to: '/tts' });
  });

  it('drops console breadcrumbs whole', () => {
    expect(
      scrubSentryBreadcrumb({
        category: 'console',
        level: 'log',
        message: `[useGenerateShareDraft] Draft generated: ${TTS_WORDS}`,
        data: { arguments: ['[useGenerateShareDraft] Draft generated:', TTS_WORDS], logger: 'console' },
      })
    ).toBeNull();
  });

  it('redacts an invitation id that stands alone under an invitation-named key (AR2-12)', () => {
    const out = scrubSentryBreadcrumb({
      category: 'invitation',
      message: 'accept tapped',
      data: {
        invitationId: INVITATION_ID,
        invitation_ids: [INVITATION_ID],
        pendingInvitation: { id: INVITATION_ID },
        sessionId: '0193f6d2-0000-7000-8000-000000000001',
      },
    });
    expectClean(out);
    expect(out?.data?.invitationId).toBe(':id');
    // A session id is not a secret and stays for debugging.
    expect(out?.data?.sessionId).toBe('0193f6d2-0000-7000-8000-000000000001');
  });

  it('strips partner and user names from breadcrumb data', () => {
    const out = scrubSentryBreadcrumb({ category: 'ui', data: { partnerName: 'Bob', screen: 'home' } });
    expect(out?.data).toEqual({ screen: 'home' });
  });

  it('does not mutate its input', () => {
    const input = { category: 'fetch', data: { url: TTS_URL } };
    scrubSentryBreadcrumb(input);
    expect(input.data.url).toBe(TTS_URL);
  });
});

describe('scrubSentryEvent', () => {
  it('removes TTS text, search words, IPs and invitation ids from every place an error event carries a URL', () => {
    const event = {
      message: `Request failed: GET ${TTS_URL}`,
      exception: { values: [{ type: 'AxiosError', value: `Network Error at ${SEARCH_URL}` }] },
      request: { url: SEARCH_URL, query_string: searchQuery, method: 'GET' },
      breadcrumbs: [
        { category: 'xhr', message: `GET ${TTS_URL}`, data: urlFields(TTS_URL) },
        { category: 'fetch', data: urlFields(INVITATION_URL) },
        { category: 'console', message: TTS_WORDS, data: { arguments: [TTS_WORDS] } },
        { category: 'ui', data: { partnerName: 'Bob' } },
      ],
      contexts: {
        trace: { data: urlFields(TTS_URL), op: 'http.client', description: `GET ${SEARCH_URL}` },
        app: { last_url: INVITATION_URL },
      },
      tags: { url: SEARCH_URL, 'http.url': TTS_URL },
      extra: { lastRequest: TTS_URL, invitationId: INVITATION_ID, partnerName: 'Bob', nested: { search: SEARCH_URL } },
    };

    const out = scrubSentryEvent(event);

    expectClean(out);
    expect(JSON.stringify(out)).not.toContain('Bob');
    expect(out?.breadcrumbs?.map((b) => b.category)).toEqual(['xhr', 'fetch', 'ui']);
    expect(out?.request?.url).toBe('https://api.example.test/api/inner-thoughts/knowledge-base/search');
    expect(out?.request).not.toHaveProperty('query_string');
    expect(out?.contexts?.app?.last_url).toBe('https://api.example.test/api/invitations/:id');
    expect(out?.message).toBe('Request failed: GET https://api.example.test/api/tts');
  });
});

describe('scrubSentryTransaction', () => {
  it('removes TTS text, search words, IPs and invitation ids from the name, trace context and every span', () => {
    const transaction = {
      type: 'transaction',
      transaction: `GET /api/tts?${ttsQuery}`,
      request: { url: TTS_URL, query_string: ttsQuery },
      contexts: { trace: { op: 'http.client', data: urlFields(SEARCH_URL) } },
      spans: [
        { op: 'http.client', description: `GET ${TTS_URL}`, data: urlFields(TTS_URL) },
        { op: 'http.client', description: `GET ${SEARCH_URL}`, data: urlFields(SEARCH_URL) },
        { op: 'http.client', description: `GET ${INVITATION_URL}`, data: urlFields(INVITATION_URL) },
      ],
      tags: { url: TTS_URL },
      extra: { search: SEARCH_URL },
      breadcrumbs: [{ category: 'console', message: TTS_WORDS }],
    };

    const out = scrubSentryTransaction(transaction);

    expectClean(out);
    expect(out.transaction).toBe('GET /api/tts');
    expect(out.spans?.[0]?.description).toBe('GET https://api.example.test/api/tts');
    expect(out.spans?.[2]?.data?.['url.full']).toBe('https://api.example.test/api/invitations/:id');
    expect(out.breadcrumbs).toEqual([]);
  });
});

/**
 * A knowledge-base topic tag is the AI-derived theme of a private reflection, and it travels in a path: the API's
 * `/inner-thoughts/knowledge-base/topics/<tag>` and the screen route `/inner-thoughts/knowledge-base/<tag>` (where a
 * person's or theme's name can stand in the same place).
 */
describe('knowledge-base topic tags in paths', () => {
  const TAG = 'fear of abandonment';
  const encoded = encodeURIComponent(TAG); // fear%20of%20abandonment
  const plus = TAG.replace(/ /g, '+');
  const API = 'https://api.example.test/api/inner-thoughts/knowledge-base/topics';
  const ROUTE = '/inner-thoughts/knowledge-base';
  const PERSON_ID = '0193f6d2-0000-7000-8000-0000000000aa';

  const expectNoTag = (value: unknown) => {
    const json = JSON.stringify(value);
    for (const spelling of ['abandonment', encoded, plus]) expect(json).not.toContain(spelling);
  };

  it('replaces the tag after /knowledge-base/topics/ in URL fields and free text, encoded or not', () => {
    const out = scrubSentryBreadcrumb({
      category: 'xhr',
      message: `GET ${API}/${plus} [200]`,
      data: { url: `${API}/${encoded}`, 'url.full': `${API}/${TAG}`, 'http.target': `/api/inner-thoughts/knowledge-base/topics/${encoded}?x=1` },
    });
    expectNoTag(out);
    expect(out?.data?.url).toBe(`${API}/:tag`);
    expect(out?.data?.['url.full']).toBe(`${API}/:tag`);
    expect(out?.message).toBe(`GET ${API}/:tag [200]`);
  });

  it('replaces the tag in the screen route, in navigation breadcrumbs and a transaction name', () => {
    const crumb = scrubSentryBreadcrumb({
      category: 'navigation',
      message: `Navigation to ${ROUTE}/${encoded}`,
      data: { from: ROUTE, to: `${ROUTE}/${TAG}?type=topic` },
    });
    expectNoTag(crumb);
    expect(crumb?.data?.to).toBe(`${ROUTE}/:tag`);

    const tx = scrubSentryTransaction({
      transaction: `${ROUTE}/${encoded}`,
      spans: [{ description: `GET ${API}/${encoded}`, data: { 'http.url': `${API}/${plus}` } }],
      contexts: { trace: { data: { 'route.name': `${ROUTE}/${plus}` } } },
    });
    expectNoTag(tx);
    expect(tx.transaction).toBe(`${ROUTE}/:tag`);
  });

  // AR3-2 (review round 3): an apostrophe or a quote does not end the tag. URL parsing and encodeURIComponent both
  // leave `'` raw, so "partner's lies about money" arrives with it, in a URL field and in free text.
  it("does not end the tag at an apostrophe: partner's lies about money, encoded and raw", () => {
    const theme = "partner's lies about money";
    const enc = encodeURIComponent(theme); // partner's%20lies%20about%20money
    const crumb = scrubSentryBreadcrumb({
      category: 'xhr',
      message: `GET ${API}/${enc} [200]`,
      data: { url: `${API}/${enc}`, 'url.full': `${API}/${theme}` },
    });
    const tx = scrubSentryTransaction({
      transaction: `${ROUTE}/${enc}`,
      spans: [{ description: `GET ${API}/${enc}`, data: { 'http.url': `${API}/${theme}` } }],
    });
    for (const out of [crumb, tx]) {
      const json = JSON.stringify(out);
      for (const word of ['partner', 'lies', 'money']) expect(json).not.toContain(word);
    }
    expect(crumb?.message).toBe(`GET ${API}/:tag [200]`);
    expect(crumb?.data?.url).toBe(`${API}/:tag`);
    expect(crumb?.data?.['url.full']).toBe(`${API}/:tag`);
    expect(tx.transaction).toBe(`${ROUTE}/:tag`);
  });

  it('keeps the list routes, the route pattern and person and theme ids', () => {
    const out = scrubSentryBreadcrumb({
      category: 'xhr',
      data: {
        list: `${API}`,
        people: `https://api.example.test/api/inner-thoughts/knowledge-base/people/${PERSON_ID}`,
        themes: '/inner-thoughts/knowledge-base/themes',
        route: 'inner-thoughts/knowledge-base/[topic]',
      },
    });
    expect(out?.data).toEqual({
      list: API,
      people: `https://api.example.test/api/inner-thoughts/knowledge-base/people/${PERSON_ID}`,
      themes: '/inner-thoughts/knowledge-base/themes',
      route: 'inner-thoughts/knowledge-base/[topic]',
    });
  });
});
