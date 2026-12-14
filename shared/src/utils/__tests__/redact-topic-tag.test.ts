/**
 * The one route parameter that is free text: `/knowledge-base/topics/:tag` (the app calls
 * `/inner-thoughts/knowledge-base/topics/<tag>`). The tag is the AI-derived theme of a private reflection, so a
 * query strip does not cover it: the segment itself is replaced, in any text a URL or path appears in.
 */
import { redactTopicTags } from '../redact-topic-tag';

describe('redactTopicTags', () => {
  it.each([
    [
      '/api/v1/inner-thoughts/knowledge-base/topics/fear%20of%20being%20left',
      '/api/v1/inner-thoughts/knowledge-base/topics/:tag',
    ],
    ['/knowledge-base/topics/fear+of+loss?x=1#y', '/knowledge-base/topics/:tag?x=1#y'],
    [
      'https://api.example.test/api/knowledge-base/topics/trust%20issues/',
      'https://api.example.test/api/knowledge-base/topics/:tag/',
    ],
    // An unencoded tag (a client that put the raw theme in the URL): the words after a space go too.
    ['/api/inner-thoughts/knowledge-base/topics/fear of being left', '/api/inner-thoughts/knowledge-base/topics/:tag'],
    ['GET /api/knowledge-base/topics/fear%20of%20loss failed: 500', 'GET /api/knowledge-base/topics/:tag'],
    [
      // A quote does not end the tag either (AR3-2): the rest of a serialized line goes with it, by design.
      '{"url":"/knowledge-base/topics/fear%20of%20loss","status":200}',
      '{"url":"/knowledge-base/topics/:tag',
    ],
  ])('%s', (input, expected) => {
    expect(redactTopicTags(input)).toBe(expected);
  });

  // AR3-2 (review round 3): an apostrophe or a quote does not end the tag. WHATWG URL parsing leaves `'` raw in a
  // path, and encodeURIComponent does too, so "partner's lies about money" arrives with it.
  it.each([
    [
      "/api/inner-thoughts/knowledge-base/topics/partner's%20lies%20about%20money",
      '/api/inner-thoughts/knowledge-base/topics/:tag',
    ],
    [
      "/api/inner-thoughts/knowledge-base/topics/partner's lies about money",
      '/api/inner-thoughts/knowledge-base/topics/:tag',
    ],
    [
      "GET https://api.example.test/api/knowledge-base/topics/partner's%20lies -> 200",
      'GET https://api.example.test/api/knowledge-base/topics/:tag',
    ],
    ['/knowledge-base/topics/the "real" story/x', '/knowledge-base/topics/:tag/x'],
  ])('%s', (input, expected) => {
    expect(redactTopicTags(input)).toBe(expected);
  });

  it('keeps the topic list route and every other path', () => {
    for (const text of ['/api/knowledge-base/topics', '/api/knowledge-base/topics?x=1', '/api/sessions/abc/messages']) {
      expect(redactTopicTags(text)).toBe(text);
    }
  });

  it('is idempotent', () => {
    const once = redactTopicTags('/knowledge-base/topics/fear%20of%20loss');
    expect(redactTopicTags(once)).toBe(once);
  });
});
