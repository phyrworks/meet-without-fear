/**
 * A user's own settings on the target shape (TS-12, spec §1.7):
 *
 *   user_preferences.doc   the three preference documents under `memory`,
 *                          `notifications`, `privacy` (the CHECK requires all
 *                          three keys; shapes from shared/src/dto/auth.ts)
 *   user_device            push tokens and biometric enrolment, one row per
 *                          device (UNIQUE (user_id, push_token))
 *   mood                   `User.lastMoodIntensity` is gone; the latest
 *                          `mood_reading` across the user's participants
 *                          replaces it (v_participant.last_mood, per participant)
 *
 * Everything here reads and writes the caller's own rows on the app
 * connection (RLS shape: user_id = me). Sending a push to ANOTHER user reads
 * that user's devices, which is the worker's (see `pushTokensAsWorker`).
 */

import {
  DEFAULT_MEMORY_PREFERENCES,
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_PRIVACY_PREFERENCES,
  type MemoryPreferencesDTO,
  type NotificationPreferencesDTO,
  type PrivacyPreferencesDTO,
} from '@meet-without-fear/shared';
import { getWorkerPrisma, prisma } from '../lib/prisma';
import { getRequestContext } from '../lib/request-context';
import type { PushDevice } from './push-session-gate';
import type { Prisma } from '../generated/prisma/client';

// ============================================================================
// Preferences (user_preferences.doc)
// ============================================================================

export interface PreferencesDoc {
  memory: MemoryPreferencesDTO;
  notifications: NotificationPreferencesDTO;
  privacy: PrivacyPreferencesDTO;
}

const DEFAULT_DOC: PreferencesDoc = {
  memory: DEFAULT_MEMORY_PREFERENCES,
  notifications: DEFAULT_NOTIFICATION_PREFERENCES,
  privacy: DEFAULT_PRIVACY_PREFERENCES,
};

/** Stored keys over the defaults, key by key (an older document missing a field reads its default). */
function withDefaults(raw: unknown): PreferencesDoc {
  const doc = (raw && typeof raw === 'object' ? raw : {}) as Partial<Record<keyof PreferencesDoc, object>>;
  return {
    memory: { ...DEFAULT_DOC.memory, ...(doc.memory ?? {}) },
    notifications: { ...DEFAULT_DOC.notifications, ...(doc.notifications ?? {}) },
    privacy: { ...DEFAULT_DOC.privacy, ...(doc.privacy ?? {}) },
  };
}

/** The caller's preferences (defaults when there is no row; a read writes nothing). */
export async function readPreferences(userId: string): Promise<PreferencesDoc> {
  const row = await prisma.userPreferences.findUnique({ where: { userId }, select: { doc: true } });
  return withDefaults(row?.doc);
}

/**
 * Merge a patch into one preference document under a row lock (two devices
 * changing different settings at once both keep theirs). Returns that
 * document after the merge.
 */
export async function updatePreferences<K extends keyof PreferencesDoc>(
  userId: string,
  key: K,
  patch: Partial<PreferencesDoc[K]>,
): Promise<PreferencesDoc[K]> {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`INSERT INTO user_preferences (user_id, doc) VALUES (${userId}::uuid, ${JSON.stringify(DEFAULT_DOC)}::jsonb) ON CONFLICT (user_id) DO NOTHING`;
    await tx.$queryRaw`SELECT 1 FROM user_preferences WHERE user_id = ${userId}::uuid FOR UPDATE`;
    const row = await tx.userPreferences.findUniqueOrThrow({ where: { userId }, select: { doc: true } });
    const doc = withDefaults(row.doc);
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    doc[key] = { ...doc[key], ...defined } as PreferencesDoc[K];
    await tx.userPreferences.update({ where: { userId }, data: { doc: doc as unknown as Prisma.InputJsonObject } });
    return doc[key];
  });
}

// ============================================================================
// Devices (user_device)
// ============================================================================

export interface DeviceSummary {
  pushNotificationsEnabled: boolean;
  biometricEnabled: boolean;
  biometricEnrolledAt: Date | null;
}

/** What the user's devices add up to: any push token; biometric if any device enrolled. */
export async function deviceSummary(userId: string): Promise<DeviceSummary> {
  const devices = await prisma.userDevice.findMany({
    where: { userId },
    select: { pushToken: true, biometricEnabled: true, biometricEnrolledAt: true },
  });
  const enrolled = devices.filter(d => d.biometricEnabled);
  return {
    pushNotificationsEnabled: devices.some(d => d.pushToken !== null),
    biometricEnabled: enrolled.length > 0,
    biometricEnrolledAt:
      enrolled
        .map(d => d.biometricEnrolledAt)
        .filter((t): t is Date => t !== null)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null,
  };
}

/**
 * Register this install's push token for the signed-in user (idempotent; seen now). A token names one install, so it
 * has one holder: app.claim_push_token takes it from any other account first (M17) — the account last signed in on
 * a phone gets its pushes. The holder is the request's bound identity, never an argument. The token is bound to the
 * request's sign-in session (the verified token's sid, from the request context — never the body; none under the
 * e2e auth bypass), so the job stops sending to it once that session ends (owner decision 2026-12-14).
 */
export async function registerPushToken(pushToken: string, platform?: 'ios' | 'android' | 'web'): Promise<void> {
  const authSessionId = getRequestContext()?.authSessionId ?? null;
  // Every token the app registers is an Expo push token (push_provider, work-k5fk.9 V1).
  await prisma.$executeRaw`SELECT app.claim_push_token(${pushToken}::push_token, 'expo'::push_provider,
    ${platform ?? null}::device_platform, ${authSessionId}::auth_session_ref)`;
}

/**
 * Unregister push (DELETE /auth/push-token): the named token, or (no token given — the old single-token logout)
 * every token of the caller. Only the caller's own rows: a token another account has claimed since is theirs.
 * Through app.release_push_tokens (AR1-13): mwf_app writes no token column itself.
 */
export async function clearPushTokens(pushToken?: string): Promise<void> {
  // A named value no token could be (the push_token domain's bounds) names none of the caller's: nothing to clear.
  if (pushToken !== undefined && !/^[^\s\p{Cc}]{1,512}$/u.test(pushToken)) return;
  await prisma.$executeRaw`SELECT app.release_push_tokens(${pushToken ?? null}::push_token)`;
}

/**
 * Biometric enrolment. The API names no device, so it applies to every device
 * of the user (one row is created when the user has none).
 */
export async function setBiometric(userId: string, enabled: boolean): Promise<DeviceSummary> {
  const at = enabled ? new Date() : null;
  const updated = await prisma.userDevice.updateMany({
    where: { userId },
    data: { biometricEnabled: enabled, biometricEnrolledAt: at },
  });
  if (updated.count === 0) {
    await prisma.userDevice.create({ data: { userId, biometricEnabled: enabled, biometricEnrolledAt: at } });
  }
  return deviceSummary(userId);
}

/**
 * THE WORKER reads another user's push tokens to deliver a notification the
 * caller's action triggered (R35: notification delivery is mwf_worker's since
 * work-k5fk.10.5 — user_device is `user_id = me` for the request role).
 */
export async function pushTokensAsWorker(userId: string): Promise<string[]> {
  return (await pushDevicesAsWorker(userId)).map(d => d.pushToken);
}

/**
 * The recipient's Expo devices, as the worker reads them, newest first: each token with the sign-in session it is
 * bound to and when it was last registered (push-session-gate.ts decides which may be used).
 */
export async function pushDevicesAsWorker(userId: string): Promise<PushDevice[]> {
  const rows = await getWorkerPrisma().$queryRaw<
    Array<{ push_token: string; auth_session_id: string | null; last_seen_at: Date | null }>
  >`SELECT push_token, auth_session_id, last_seen_at FROM user_device
    WHERE user_id = ${userId}::uuid AND push_token IS NOT NULL AND push_provider = 'expo'
    ORDER BY last_seen_at DESC NULLS LAST, push_token`;
  return rows.map(r => ({ pushToken: r.push_token, authSessionId: r.auth_session_id, lastSeenAt: r.last_seen_at }));
}

/** THE WORKER clears a token Expo reports as unregistered (the install itself is gone), with its session. */
export async function clearPushTokenAsWorker(userId: string, pushToken: string): Promise<void> {
  await getWorkerPrisma().$executeRaw`UPDATE user_device SET push_token = NULL, push_provider = NULL,
      auth_session_id = NULL
      WHERE user_id = ${userId}::uuid AND push_token = ${pushToken}`;
}

/**
 * THE WORKER clears a token whose sign-in session it judged ended (push-session-gate.ts) — compare-and-clear
 * (AR2-6): only while the row still holds that token AND that session. The owner may have signed in again on the
 * same phone since the job read the row, re-registering the same token under a new session; that row is skipped.
 * One statement, so nothing can land between the check and the clear. True when a row was cleared.
 */
export async function clearEndedSessionTokenAsWorker(
  userId: string,
  pushToken: string,
  authSessionId: string,
): Promise<boolean> {
  const cleared = await getWorkerPrisma().$executeRaw`UPDATE user_device SET push_token = NULL, push_provider = NULL,
      auth_session_id = NULL
      WHERE user_id = ${userId}::uuid AND push_token = ${pushToken} AND auth_session_id = ${authSessionId}`;
  return cleared > 0;
}

// ============================================================================
// Mood (mood_reading)
// ============================================================================

/** The user's latest mood reading across their participants (null when none). */
export async function lastMoodIntensity(userId: string): Promise<number | null> {
  const row = await prisma.moodReading.findFirst({
    where: { participant: { userId } },
    orderBy: [{ recordedAt: 'desc' }, { id: 'desc' }],
    select: { intensity: true },
  });
  return row?.intensity ?? null;
}

// No account-level mood writer (review services LC-2 / IW-2, work-k5fk.34): a reading belongs to a participant
// (spec §1.1 mood_reading), and the session-entry mood check records it for the session being entered (POST
// /sessions/:id/emotions, the barometer). PATCH /auth/me/mood used to add a second reading into the user's most
// recently active live session — another session, whose AI then read it as current intensity.
