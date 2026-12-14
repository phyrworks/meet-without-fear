/**
 * `/knowledge-base/topics/:tag` is the one route whose path carries free text: the tag is the AI-derived theme of a
 * private reflection (backend routes/knowledge-base.ts; the app calls `/inner-thoughts/knowledge-base/topics/<tag>`).
 * Stripping query strings does not cover it, so telemetry and request logs replace the segment itself, on the
 * backend and on mobile alike.
 */

/**
 * The tag: everything after `/knowledge-base/topics/` up to the next `/`, `?`, `#` or line end. Neither a space nor
 * a quote ends it: a client may put the raw theme in a URL (`fear of loss`), and URL parsing and encodeURIComponent
 * both leave an apostrophe raw (`partner's lies about money`; AR3-2). Over-strips the rest of a free-text line after
 * such a path, by design.
 */
const TOPIC_TAG = /(\/knowledge-base\/topics\/)[^/?#\r\n]+/gi;

/** The text with each knowledge-base topic tag in a URL or path replaced by `:tag`. Idempotent. */
export function redactTopicTags(text: string): string {
  return text.replace(TOPIC_TAG, '$1:tag');
}
