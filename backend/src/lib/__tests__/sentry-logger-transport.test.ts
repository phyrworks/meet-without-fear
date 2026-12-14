/**
 * AR2-1 (review 2026-12-10): the logger's own Sentry transport (lib/logger.ts: error level → captureException /
 * captureMessage) goes through the same scrub as every other event. A real Sentry client with the backend's hooks and
 * a transport that keeps the envelopes; a logged error carrying a URL with the user's words, an ip and a user agent.
 */
import * as Sentry from '@sentry/node';
import { sentryScrubHooks } from '../sentry-scrub';

const sent: unknown[] = [];

beforeAll(() => {
  process.env.SENTRY_DSN = 'https://public@o0.ingest.sentry.io/0';
  process.env.MWF_TEST_LOGS = '1';
  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: 'production',
    defaultIntegrations: false,
    skipOpenTelemetrySetup: true,
    transport: () => ({
      send: async envelope => {
        sent.push(envelope);
        return {};
      },
      flush: async () => true,
    }),
    ...sentryScrubHooks,
  });
});

afterAll(async () => {
  await Sentry.close();
  delete process.env.SENTRY_DSN;
  delete process.env.MWF_TEST_LOGS;
});

it('an error logged with a URL, an ip and a user agent reaches Sentry without them', async () => {
  // Imported after the DSN is set: the logger adds its Sentry transport only then.
  const { logger } = await import('../logger');
  logger.error('[TTS] upstream failed for /api/tts?text=I%20am%20scared%20of%20him', {
    url: 'https://api.example.com/api/knowledge-base/search?q=divorce',
    ip: '203.0.113.7',
    userAgent: 'MWF/1.0 (iPhone)',
    status: 502,
  });
  await Sentry.flush(2000);

  expect(sent.length).toBeGreaterThan(0);
  const text = JSON.stringify(sent);
  expect(text).toContain('[TTS] upstream failed for /api/tts');
  for (const secret of ['scared', 'divorce', '203.0.113.7', 'iPhone']) expect(text).not.toContain(secret);
});

// AR3-1 (review round 3): the reviewer's probe. A Haiku reply that is not JSON (cut off at max_tokens) made the real
// extractor throw with 200 characters of it, and bedrock.ts logged that error at error level: the model's summary of
// the user's words reached Sentry as the exception value. Built here by the real extractor and the real logger.
it('an extractor failure logged at error level reaches Sentry without the model text', async () => {
  const { logger } = await import('../logger');
  const { extractJsonFromResponse } = await import('../../utils/json-extractor');
  sent.length = 0;
  let failure: unknown;
  try {
    extractJsonFromResponse(
      '{"summary": "Ada says her husband Tom hit her last week and she is scared to go home; she has not told anyone',
    );
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  logger.error('[Bedrock] Failed to parse Haiku JSON response:', failure);
  await Sentry.flush(2000);

  const text = JSON.stringify(sent);
  expect(text).toContain('Failed to parse Haiku JSON response');
  for (const secret of ['Ada', 'Tom', 'scared', 'husband']) expect(text).not.toContain(secret);
});

it("a JSON.parse error's quoted input is replaced before it reaches Sentry (the backstop)", async () => {
  const { logger } = await import('../logger');
  sent.length = 0;
  let failure: unknown;
  try {
    JSON.parse('I am scared to go home');
  } catch (error) {
    failure = error;
  }
  logger.error('[Bedrock] Failed to parse tool input JSON:', failure);
  await Sentry.flush(2000);

  const text = JSON.stringify(sent);
  expect(text).toContain('is not valid JSON');
  expect(text).not.toContain('scare');
});
