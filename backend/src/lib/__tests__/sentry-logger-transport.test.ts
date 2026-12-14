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
