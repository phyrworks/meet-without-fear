/**
 * Simulator and emulator handling for run-flows.ts: use a running device when there is one, otherwise start one,
 * and stop only what was started here. Headless only: Simulator.app is never opened and the emulator runs with
 * -no-window (a windowed emulator asks for macOS Input Monitoring on each launch).
 */
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import { ADB, DEFAULT_AVD, DEFAULT_IOS_DEVICE, EMULATOR } from './config';

export interface Device {
  /** simctl udid or adb serial, as `maestro --device` takes it */
  id: string;
  /** Stops the device if this run started it; a no-op otherwise. */
  release(): void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- iOS

interface SimDevice {
  udid: string;
  name: string;
  state: string;
  isAvailable: boolean;
}

function simDevices(): { runtime: string; devices: SimDevice[] }[] {
  const json = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', '-j'], { encoding: 'utf8' })) as {
    devices: Record<string, SimDevice[]>;
  };
  return Object.entries(json.devices).map(([runtime, devices]) => ({ runtime, devices }));
}

/** iOS version of a runtime id such as com.apple.CoreSimulator.SimRuntime.iOS-26-5, as "26.5". */
function iosVersion(runtime: string): string | null {
  const m = /SimRuntime\.iOS-(\d+)-(\d+)/.exec(runtime);
  return m ? `${m[1]}.${m[2]}` : null;
}

/** Newest first: 27.0 before 26.5 before 26.3. */
function compareVersionsDesc(a: string, b: string): number {
  const [aMaj, aMin] = a.split('.').map(Number);
  const [bMaj, bMin] = b.split('.').map(Number);
  return bMaj - aMaj || bMin - aMin;
}

/**
 * The newest iOS runtime that has an available DEFAULT_IOS_DEVICE, or the one E2E_IOS_RUNTIME names (e.g. "26.5").
 * Since the Expo SDK 58 upgrade (work-4aso.1) the app adopts the UIScene lifecycle and runs on iOS 27.
 */
const IOS_RUNTIME = process.env.E2E_IOS_RUNTIME || null;

export async function acquireIosSimulator(requested?: string): Promise<Device> {
  const runtimes = simDevices()
    .map((r) => ({ ...r, version: iosVersion(r.runtime) }))
    .filter((r): r is typeof r & { version: string } => r.version !== null)
    .sort((a, b) => compareVersionsDesc(a.version, b.version));

  let pick: { d: SimDevice; runtime: string } | null = null;
  if (requested) {
    for (const r of runtimes) {
      const d = r.devices.find((x) => x.isAvailable && x.udid === requested);
      if (d) pick = { d, runtime: r.runtime };
    }
    if (!pick) throw new Error(`no available simulator ${requested}`);
  } else {
    const target = runtimes.find(
      (r) =>
        (!IOS_RUNTIME || r.version === IOS_RUNTIME) &&
        r.devices.some((d) => d.isAvailable && d.name === DEFAULT_IOS_DEVICE),
    );
    if (!target) {
      throw new Error(
        `no ${DEFAULT_IOS_DEVICE} simulator on ${IOS_RUNTIME ? `iOS ${IOS_RUNTIME}` : 'any iOS runtime'}` +
          ' (set E2E_IOS_DEVICE / E2E_IOS_RUNTIME or pass --device)',
      );
    }
    const usable = target.devices.filter((d) => d.isAvailable);
    const d =
      usable.find((x) => x.state === 'Booted' && x.name.startsWith('iPhone')) ??
      usable.find((x) => x.name === DEFAULT_IOS_DEVICE)!;
    pick = { d, runtime: target.runtime };
  }

  const { udid } = pick.d;
  let started = false;
  if (pick.d.state !== 'Booted') {
    console.log(`booting ${pick.d.name} (${pick.runtime.replace(/.*SimRuntime\./, '')}) ${udid}`);
    execFileSync('xcrun', ['simctl', 'boot', udid]);
    started = true;
  }
  execFileSync('xcrun', ['simctl', 'bootstatus', udid, '-b'], { stdio: 'ignore' });
  return {
    id: udid,
    release: () => {
      if (started) spawnSync('xcrun', ['simctl', 'shutdown', udid], { stdio: 'ignore' });
    },
  };
}

export function installIos(udid: string, appPath: string): void {
  execFileSync('xcrun', ['simctl', 'install', udid, appPath], { stdio: 'inherit' });
}

// ---------------------------------------------------------------- Android

function adb(args: string[], serial?: string): string {
  return execFileSync(ADB, [...(serial ? ['-s', serial] : []), ...args], { encoding: 'utf8' }).trim();
}

function onlineEmulators(): string[] {
  return adb(['devices'])
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter(([serial, state]) => serial?.startsWith('emulator-') && state === 'device')
    .map(([serial]) => serial);
}

async function waitForBoot(serial: string, timeoutMs: number, emulatorExited: () => boolean): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (emulatorExited()) throw new Error('the emulator exited while booting (see emulator.log in the output dir)');
    try {
      if (adb(['shell', 'getprop', 'sys.boot_completed'], serial) === '1') return;
    } catch {
      // not attached yet
    }
    await sleep(2000);
  }
  throw new Error(`emulator ${serial} did not boot within ${timeoutMs / 1000}s`);
}

export async function acquireAndroidEmulator(requested: string | undefined, logFile: string): Promise<Device> {
  const online = onlineEmulators();
  if (requested && online.includes(requested)) return { id: requested, release: () => {} };
  if (!requested && online.length > 0) return { id: online[0], release: () => {} };
  if (requested) throw new Error(`device ${requested} is not online (adb devices)`);

  console.log(`starting emulator ${DEFAULT_AVD} (headless)`);
  const log = fs.openSync(logFile, 'w');
  const emu = spawn(EMULATOR, ['-avd', DEFAULT_AVD, '-no-window', '-no-snapshot-save', '-no-audio', '-no-boot-anim'], {
    detached: true,
    stdio: ['ignore', log, log],
  });
  emu.unref();
  let exited = false;
  emu.on('exit', () => {
    exited = true;
  });

  // The new emulator is the one that was not online before.
  const deadline = Date.now() + 120_000;
  let serial: string | undefined;
  while (!serial && Date.now() < deadline) {
    if (exited) throw new Error(`the emulator exited at start (see ${logFile})`);
    await sleep(1000);
    serial = adb(['devices'])
      .split('\n')
      .slice(1)
      .map((l) => l.trim().split(/\s+/)[0])
      .find((s) => s?.startsWith('emulator-') && !online.includes(s));
  }
  if (!serial) throw new Error('the emulator did not attach to adb within 120s');
  const id = serial;
  await waitForBoot(id, 300_000, () => exited);
  return {
    id,
    release: () => {
      spawnSync(ADB, ['-s', id, 'emu', 'kill'], { stdio: 'ignore' });
    },
  };
}

export function installAndroid(serial: string, apkPath: string): void {
  adb(['install', '-r', apkPath], serial);
}

/** The emulator's 127.0.0.1:<port> is its own; forward it to the host's API. */
export function reverseAndroidPort(serial: string, port: number): void {
  adb(['reverse', `tcp:${port}`, `tcp:${port}`], serial);
}

