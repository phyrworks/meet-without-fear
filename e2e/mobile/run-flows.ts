/**
 * Native E2E runner (work-4aso): database prep -> API -> device -> install -> Maestro flows.
 *
 *   npm run test:e2e:mobile -- --platform ios|android [--device <udid|serial>] [--flow <file|dir>]
 *
 * Same setup as the browser suite (playwright.config.ts): e2e/.env.test, global-setup.ts on the shared _e2e database,
 * the API with the auth bypass and mocked AI fixtures (default user-a-full-journey; a flow's API calls choose their
 * own with x-e2e-fixture-id). The API listens on 3600, which the E2E build is baked against (E2E_API_PORT must be
 * unset or 3600).
 *
 * Runs every flow in e2e/mobile/flows/ (or the one --flow names) and exits non-zero when any fails. Uses a booted
 * simulator / online emulator, or boots one (iOS: E2E_IOS_DEVICE, default iPhone 17, on the newest iOS runtime or
 * the one E2E_IOS_RUNTIME names, e.g. 26.5; Android: the AVD E2E_AVD, default mwf-e2e, headless) and stops only
 * what it started. Installs the app that
 * `npm run build:e2e:mobile -- --platform <p>` left in e2e/mobile/build/. Needs the Maestro CLI on PATH.
 * Output (JUnit report, API log, Maestro logs, screenshots): e2e/mobile/output/<platform>-<time>/.
 */
import { spawn, spawnSync, ChildProcess } from 'child_process';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { DEFAULT_API_PORT, FLOWS_DIR, HARNESS_DIR, REPO_ROOT, argValue, artifactPath, parsePlatform } from './lib/config';
import { Device, acquireAndroidEmulator, acquireIosSimulator, installAndroid, installIos, reverseAndroidPort } from './lib/devices';

const platform = parsePlatform(process.argv);
const requestedDevice = argValue(process.argv, 'device');
const flowArg = argValue(process.argv, 'flow');
const flowPath = flowArg ? path.resolve(HARNESS_DIR, flowArg) : FLOWS_DIR;
const outDir = path.join(HARNESS_DIR, 'output', `${platform}-${new Date().toISOString().replace(/[:.]/g, '-')}`);

dotenv.config({ path: path.resolve(HARNESS_DIR, '../.env.test') });
process.env.E2E_API_PORT = process.env.E2E_API_PORT || String(DEFAULT_API_PORT);
if (process.env.E2E_API_PORT !== String(DEFAULT_API_PORT)) {
  // The app calls the API URL it was built with; another port would leave it talking to nothing.
  console.error(`E2E_API_PORT must be ${DEFAULT_API_PORT}: the E2E build (build-app.ts) is baked against it.`);
  process.exit(2);
}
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
  const artifact = artifactPath(platform);
  if (!fs.existsSync(artifact)) {
    throw new Error(`no E2E build at ${artifact}: run npm run build:e2e:mobile -- --platform ${platform}`);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const t0 = Date.now();
  const lap = (what: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${what}`);

  let api: ChildProcess | undefined;
  let device: Device | undefined;
  const cleanUp = () => {
    if (api?.pid) {
      try {
        process.kill(-api.pid, 'SIGTERM'); // its own process group: tsx watch and node go down together
      } catch {
        // already gone
      }
    }
    device?.release();
  };
  process.on('SIGINT', () => {
    cleanUp();
    process.exit(130);
  });

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const globalSetup = require('../global-setup').default as (c: unknown) => Promise<void>;
    await globalSetup({});
    lap('database prepared');

    const apiLog = fs.openSync(path.join(outDir, 'api.log'), 'w');
    api = spawn('npm', ['run', 'dev:api'], {
      cwd: REPO_ROOT,
      detached: true,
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

    device =
      platform === 'ios'
        ? await acquireIosSimulator(requestedDevice)
        : await acquireAndroidEmulator(requestedDevice, path.join(outDir, 'emulator.log'));
    lap(`device ${device.id}`);
    if (platform === 'ios') installIos(device.id, artifact);
    else installAndroid(device.id, artifact);
    lap('app installed');

    await waitForHealth(`${ports.E2E_API_URL_IP}/health`, 180_000, api);
    lap(`API healthy on ${ports.E2E_API_URL_IP}`);
    if (platform === 'android') reverseAndroidPort(device.id, ports.E2E_API_PORT);

    const maestro = spawnSync(
      'maestro',
      [
        '--device', device.id,
        'test', flowPath,
        '-e', `API_URL=${ports.E2E_API_URL_IP}`,
        '--test-output-dir', outDir,
        '--format', 'junit',
        '--output', path.join(outDir, 'report.xml'),
      ],
      {
        stdio: 'inherit',
        env: { ...process.env, MAESTRO_CLI_NO_ANALYTICS: '1', MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED: 'true' },
      },
    );
    lap(`maestro exited ${maestro.status}; output in ${path.relative(REPO_ROOT, outDir)}`);
    return maestro.status ?? 1;
  } finally {
    cleanUp();
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
