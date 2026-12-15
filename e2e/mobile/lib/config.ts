/**
 * Shared settings of the native E2E harness (build-app.ts, run-flows.ts).
 */
import * as path from 'path';

export type Platform = 'ios' | 'android';

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const MOBILE_DIR = path.join(REPO_ROOT, 'mobile');
export const HARNESS_DIR = path.resolve(__dirname, '..');
export const BUILD_DIR = path.join(HARNESS_DIR, 'build');
export const FLOWS_DIR = path.join(HARNESS_DIR, 'flows');

/** The E2E build's id on both platforms: no google-services.json, never the store app's id. */
export const APP_ID = 'com.meetwithoutfear.app.e2e';

/** The API port the E2E build is baked against (iOS shares the host network; Android gets `adb reverse`). */
export const DEFAULT_API_PORT = 3600;

/** The installable artifact build-app.ts leaves for run-flows.ts. */
export function artifactPath(platform: Platform): string {
  return platform === 'ios'
    ? path.join(BUILD_DIR, 'ios', 'MeetWithoutFear.app')
    : path.join(BUILD_DIR, 'android', 'app-release.apk');
}

export function parsePlatform(argv: string[]): Platform {
  const i = argv.indexOf('--platform');
  const value = i >= 0 ? argv[i + 1] : undefined;
  if (value !== 'ios' && value !== 'android') {
    throw new Error('--platform ios|android is required');
  }
  return value;
}

export function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export const ANDROID_HOME = process.env.ANDROID_HOME || path.join(process.env.HOME || '', 'Library/Android/sdk');
export const ADB = path.join(ANDROID_HOME, 'platform-tools', 'adb');
export const EMULATOR = path.join(ANDROID_HOME, 'emulator', 'emulator');
/** Gradle needs JDK 17; the machine default (JDK 27) is too new for AGP. */
export const JAVA_17_HOME = process.env.E2E_JAVA_HOME || '/Library/Java/JavaVirtualMachines/zulu-17.jdk/Contents/Home';
export const DEFAULT_AVD = process.env.E2E_AVD || 'mwf-e2e';
export const DEFAULT_IOS_DEVICE = process.env.E2E_IOS_DEVICE || 'iPhone 17';
