/**
 * Build the native E2E app for one platform (work-4aso.2):
 *
 *   npm run build:e2e:mobile -- --platform ios|android [--force]
 *
 * A Release build with the JS bundle embedded, made in E2E mode (Clerk mocked, x-e2e-* headers) against the local
 * test API on 127.0.0.1:3600, with no Sentry DSN, Mixpanel token or Clerk key, OTA updates off, and the app id
 * com.meetwithoutfear.app.e2e. The result lands in e2e/mobile/build/<platform>/ for run-flows.ts.
 *
 * The build is skipped when nothing it depends on changed since the last one (mobile/, shared/, the lockfile and
 * this harness's build settings, committed or not); --force builds anyway.
 *
 * iOS: needs Xcode (27.2 verified) and CocoaPods. The app crashes at launch on iOS 27 (UIScene, work-4aso.1), so
 * run it on an iOS 26.x simulator. Android: needs the SDK at $ANDROID_HOME (default ~/Library/Android/sdk) with
 * platform 36, build-tools 36 and NDK 27.1, and JDK 17 (E2E_JAVA_HOME). Builds arm64 only (Apple silicon hosts).
 */
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
  ANDROID_HOME,
  BUILD_DIR,
  DEFAULT_API_PORT,
  APP_ID,
  HARNESS_DIR,
  JAVA_17_HOME,
  MOBILE_DIR,
  Platform,
  REPO_ROOT,
  artifactPath,
  parsePlatform,
} from './lib/config';

/** Everything the E2E bundle and native project are made with. Part of the cache key. */
export function e2eBuildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    EXPO_PUBLIC_E2E_MODE: 'true',
    EXPO_PUBLIC_API_URL: `http://127.0.0.1:${DEFAULT_API_PORT}`,
    EXPO_PUBLIC_BUNDLE_ID: APP_ID,
    // Telemetry off: empty values win over any mobile/.env*, and dotenv loading is off as well.
    EXPO_PUBLIC_SENTRY_DSN: '',
    EXPO_PUBLIC_MIXPANEL_TOKEN: '',
    EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: '',
    EXPO_NO_DOTENV: '1',
    EXPO_NO_TELEMETRY: '1',
    SENTRY_DISABLE_AUTO_UPLOAD: 'true',
    SENTRY_AUTH_TOKEN: '',
    CI: '1',
    // Metro falls back to its node crawler when watchman fails; watchman in a git worktree resolves the outer
    // checkout and serves a broken bundle (docs/e2e-testing/architecture.md, "Native tests").
    PATH: `${path.join(HARNESS_DIR, 'bin')}:${base.PATH ?? ''}`,
  };
}

const KEY_ENV = [
  'EXPO_PUBLIC_E2E_MODE',
  'EXPO_PUBLIC_API_URL',
  'EXPO_PUBLIC_BUNDLE_ID',
  'EXPO_PUBLIC_SENTRY_DSN',
  'EXPO_PUBLIC_MIXPANEL_TOKEN',
  'EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY',
];

function git(args: string[]): string {
  return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/** A hash of the build's inputs: tracked blobs, uncommitted edits and untracked files under the inputs. */
function inputKey(platform: Platform, env: NodeJS.ProcessEnv): string {
  const inputs = ['mobile', 'shared', 'package-lock.json', 'e2e/mobile/build-app.ts', 'e2e/mobile/lib/config.ts'];
  const h = createHash('sha256');
  h.update(platform);
  h.update(git(['ls-files', '-s', '--', ...inputs]));
  h.update(git(['diff', '--no-ext-diff', '--binary', 'HEAD', '--', ...inputs]));
  for (const file of git(['ls-files', '--others', '--exclude-standard', '--', ...inputs]).split('\n').filter(Boolean)) {
    h.update(file);
    h.update(fs.readFileSync(path.join(REPO_ROOT, file)));
  }
  for (const k of KEY_ENV) h.update(`${k}=${env[k] ?? ''}\n`);
  return h.digest('hex');
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, logFile: string): void {
  const started = Date.now();
  console.log(`$ ${cmd} ${args.join(' ')}   (log: ${path.relative(REPO_ROOT, logFile)})`);
  const log = fs.openSync(logFile, 'w');
  const r = spawnSync(cmd, args, { cwd, env, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  const secs = ((Date.now() - started) / 1000).toFixed(0);
  if (r.status !== 0) {
    const tail = fs.readFileSync(logFile, 'utf8').split('\n').slice(-30).join('\n');
    throw new Error(`${cmd} failed after ${secs}s (exit ${r.status ?? r.signal}):\n${tail}`);
  }
  console.log(`  ok in ${secs}s`);
}

function copyArtifact(from: string, to: string): void {
  fs.rmSync(to, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

function build(platform: Platform, env: NodeJS.ProcessEnv, logDir: string): void {
  // --clean regenerates ios/ or android/ from app.config.js; Xcode's derived data lives outside ios/ so it stays warm.
  run('npx', ['expo', 'prebuild', '--platform', platform, '--clean'], MOBILE_DIR, env, path.join(logDir, 'prebuild.log'));

  if (platform === 'ios') {
    const derived = path.join(BUILD_DIR, 'ios-derived-data');
    run(
      'xcodebuild',
      [
        '-workspace', 'MeetWithoutFear.xcworkspace',
        '-scheme', 'MeetWithoutFear',
        '-configuration', 'Release',
        '-sdk', 'iphonesimulator',
        '-destination', 'generic/platform=iOS Simulator',
        '-derivedDataPath', derived,
        'ARCHS=arm64',
        'ONLY_ACTIVE_ARCH=YES',
        'CODE_SIGNING_ALLOWED=NO',
        'build',
      ],
      path.join(MOBILE_DIR, 'ios'),
      env,
      path.join(logDir, 'xcodebuild.log'),
    );
    copyArtifact(path.join(derived, 'Build/Products/Release-iphonesimulator/MeetWithoutFear.app'), artifactPath('ios'));
  } else {
    run(
      './gradlew',
      [
        'assembleRelease',
        '-PreactNativeArchitectures=arm64-v8a',
        '--no-daemon',
        // lint is not a test of the app and costs minutes; the Gradle heap comes from app.config.js (E2E builds)
        '-x', 'lintVitalAnalyzeRelease',
        '-x', 'lintVitalReportRelease',
        '-x', 'lintVitalRelease',
      ],
      path.join(MOBILE_DIR, 'android'),
      { ...env, JAVA_HOME: JAVA_17_HOME, ANDROID_HOME },
      path.join(logDir, 'gradle.log'),
    );
    copyArtifact(path.join(MOBILE_DIR, 'android/app/build/outputs/apk/release/app-release.apk'), artifactPath('android'));
  }
}

function main(): void {
  const platform = parsePlatform(process.argv);
  const force = process.argv.includes('--force');
  const env = e2eBuildEnv(process.env);
  const key = inputKey(platform, env);
  const stampFile = path.join(BUILD_DIR, `${platform}.stamp.json`);
  const artifact = artifactPath(platform);

  if (!force && fs.existsSync(artifact) && fs.existsSync(stampFile)) {
    const stamp = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as { key: string; builtAt: string };
    if (stamp.key === key) {
      console.log(`${platform}: up to date (built ${stamp.builtAt}); --force to rebuild`);
      return;
    }
  }

  const logDir = path.join(BUILD_DIR, 'logs', platform);
  fs.mkdirSync(logDir, { recursive: true });
  fs.rmSync(stampFile, { force: true });
  const started = Date.now();
  build(platform, env, logDir);
  const builtAt = new Date().toISOString();
  fs.writeFileSync(stampFile, JSON.stringify({ key, builtAt, commit: git(['rev-parse', 'HEAD']).trim() }, null, 2));
  console.log(`${platform}: built ${path.relative(REPO_ROOT, artifact)} in ${((Date.now() - started) / 1000).toFixed(0)}s`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
