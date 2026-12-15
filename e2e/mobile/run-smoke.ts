/**
 * Native smoke runner (work-4aso): database prep -> API -> Maestro flow.
 *
 * Same setup as the browser suite (playwright.config.ts): e2e/.env.test, global-setup.ts on the
 * shared _e2e database, the API on E2E_API_PORT with the auth bypass and mocked AI fixtures.
 * Default port 3600, so it does not collide with a Playwright run on 3000.
 *
 * Needs: a booted iOS simulator (iOS 26.x: an Xcode 27 build crashes on iOS 27, see the spike report)
 * or a headless Android emulator (`emulator -avd <name> -no-window`) with the E2E build installed,
 * and the Maestro CLI on PATH. The E2E build is a Release build whose bundle was made with
 *   EXPO_PUBLIC_E2E_MODE=true EXPO_PUBLIC_API_URL=http://127.0.0.1:3600
 *   EXPO_PUBLIC_BUNDLE_ID=com.meetwithoutfear.app.e2e SENTRY_DISABLE_AUTO_UPLOAD=true
 * and no Sentry DSN, Mixpanel token or Clerk key in the environment (spike report, work-4aso).
 *
 *   npm run test:e2e:mobile -- --platform ios|android [--device <udid|serial>] [--flow <file>]
 */
import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const platform = arg('platform');
if (platform !== 'ios' && platform !== 'android') {
  console.error('usage: run-smoke.ts --platform ios|android [--device <id>] [--flow <file>]');
  process.exit(2);
}
const device = arg('device');
const flow = path.resolve(__dirname, arg('flow', 'flows/single-user-smoke.yaml')!);
const repoRoot = path.resolve(__dirname, '../..');
const outDir = path.resolve(__dirname, 'output', `${platform}-${new Date().toISOString().replace(/[:.]/g, '-')}`);

dotenv.config({ path: path.resolve(__dirname, '../.env.test') });
process.env.E2E_API_PORT = process.env.E2E_API_PORT || '3600';
// e2e-ports reads E2E_API_PORT when it is loaded, so load it after setting the default.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ports = require('../e2e-ports') as typeof import('../e2e-ports');
ports.applyE2EPortEnv();

async function waitForHealth(url: string, timeoutMs: number, api: ChildProcess): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (api.exitCode !== null) throw new Error(`the API exited (${api.exitCode}) before it was healthy`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`the API was not healthy within ${timeoutMs / 1000}s: ${url}`);
}

async function main(): Promise<number> {
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  const lap = (what: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${what}`);

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const globalSetup = require('../global-setup').default as (c: unknown) => Promise<void>;
  await globalSetup({});
  lap('database prepared');

  const apiLog = fs.openSync(path.join(outDir, 'api.log'), 'w');
  const api = spawn('npm', ['run', 'dev:api'], {
    cwd: repoRoot,
    detached: true, // its own process group, so tsx watch and node go down together
    stdio: ['ignore', apiLog, apiLog],
    env: {
      ...process.env,
      E2E_AUTH_BYPASS: 'true',
      NODE_ENV: 'development',
      MOCK_LLM: 'true',
      PORT: String(ports.E2E_API_PORT),
      E2E_FIXTURE_ID: process.env.E2E_FIXTURE_ID || 'user-a-full-journey',
    },
  });
  const stopApi = () => {
    try {
      process.kill(-api.pid!, 'SIGTERM');
    } catch {
      // already gone
    }
  };
  process.on('SIGINT', () => {
    stopApi();
    process.exit(130);
  });

  try {
    await waitForHealth(`${ports.E2E_API_URL_IP}/health`, 180_000, api);
    lap(`API healthy on ${ports.E2E_API_URL_IP}`);

    if (platform === 'android') {
      // The emulator's 127.0.0.1 is its own; forward the API port to the host's.
      const adbArgs = [...(device ? ['-s', device] : []), 'reverse', `tcp:${ports.E2E_API_PORT}`, `tcp:${ports.E2E_API_PORT}`];
      const r = spawnSync('adb', adbArgs, { stdio: 'inherit' });
      if (r.status !== 0) throw new Error('adb reverse failed');
    }

    const maestroArgs = [
      ...(device ? ['--device', device] : []),
      'test',
      flow,
      '-e', `API_URL=${ports.E2E_API_URL_IP}`,
      '--test-output-dir', outDir,
      '--format', 'junit',
      '--output', path.join(outDir, 'report.xml'),
    ];
    const maestro = spawnSync('maestro', maestroArgs, {
      stdio: 'inherit',
      env: { ...process.env, MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true' },
    });
    lap(`maestro exited ${maestro.status}; output in ${outDir}`);
    return maestro.status ?? 1;
  } finally {
    stopApi();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
