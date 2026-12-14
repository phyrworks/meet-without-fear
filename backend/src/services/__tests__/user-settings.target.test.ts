/**
 * TS-12, real roles on a clone of the INNER_WORK_LINKED_A target fixture (built
 * from this branch's baseline, so the TS-12 job grants are in it): memory and
 * preferences on `user_preferences`, `user_device`, `user_memory`, `ai_memory`
 * and `mood_reading`, over HTTP as `mwf_app` with identity binding on; the
 * job's push-device reads as `mwf_job`.
 *
 * Replaces the Prisma-mock suites routes/__tests__/auth.test.ts (profile,
 * push token, preferences), services/__tests__/push.test.ts (token lookup and
 * invalid-token clearing) and routes/__tests__/emotions.test.ts.
 *
 * Requires: npx tsx src/testing/golden/cli.ts build INNER_WORK_LINKED_A
 */

import { isTargetShape } from '../../testing/golden/shape';
import { adaAndBob, httpAs, openTargetRun, type TargetRun } from './target-roles';

const describeTarget = isTargetShape() ? describe : describe.skip;
jest.setTimeout(180_000);

type Http = Awaited<ReturnType<typeof httpAs>>;
const TOKEN_A = 'ExponentPushToken[ts12-ada-phone-aaaaaaaaaaaa]';
const TOKEN_B = 'ExponentPushToken[ts12-ada-tablet-bbbbbbbbbbb]';

describeTarget('memory and preferences on the target, as mwf_app (and notification delivery as mwf_worker)', () => {
  let run: TargetRun;
  let http: Http;
  let ids: Awaited<ReturnType<typeof adaAndBob>>;
  let ada: { id: string; email: string };
  let bob: { id: string; email: string };

  beforeAll(async () => {
    run = await openTargetRun('INNER_WORK_LINKED_A', `ts12_settings_${process.pid}`);
    ids = await adaAndBob(run);
    ada = { id: ids.adaUser, email: 'ada@e2e.test' };
    bob = { id: ids.bobUser, email: 'bob@e2e.test' };
    http = await httpAs();
  });
  afterAll(async () => {
    if (run) await run.drop();
  });

  it('preferences: defaults on read (nothing written), a locked merge into user_preferences.doc with all three keys', async () => {
    expect((await http(ada, 'get', '/auth/me/privacy-preferences')).body.data.preferences).toEqual({
      showActivityStatus: true,
      allowSessionInvites: true,
      analyticsOptOut: false,
    });
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_preferences WHERE user_id = $1`, [ada.id])).toEqual([
      { n: 0 },
    ]);

    // Two devices change different settings at once: both survive
    const [a, b] = await Promise.all([
      http(ada, 'patch', '/auth/me/privacy-preferences', { showActivityStatus: false }),
      http(ada, 'patch', '/auth/me/notification-preferences', { emailEnabled: true }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect((await http(ada, 'put', '/auth/me/memory-preferences', { patternInsights: false })).status).toBe(200);
    const [row] = await run.sql<{ doc: Record<string, Record<string, unknown>> }>(
      `SELECT doc FROM user_preferences WHERE user_id = $1`,
      [ada.id],
    );
    expect(Object.keys(row.doc).sort()).toEqual(['memory', 'notifications', 'privacy']);
    expect(row.doc.privacy.showActivityStatus).toBe(false);
    expect(row.doc.notifications.emailEnabled).toBe(true);
    expect(row.doc.memory.patternInsights).toBe(false);
    // Bob's are his own defaults
    expect((await http(bob, 'get', '/auth/me/privacy-preferences')).body.data.preferences.showActivityStatus).toBe(
      true,
    );
  });

  it('devices: one user_device row per push token, idempotent; biometric on the devices; GET /auth/me reflects them', async () => {
    for (const token of [TOKEN_A, TOKEN_A, TOKEN_B]) {
      expect((await http(ada, 'post', '/auth/push-token', { pushToken: token, platform: 'ios' })).status).toBe(200);
    }
    expect(
      await run.sql(
        `SELECT push_token, platform::text AS platform FROM user_device WHERE user_id = $1 ORDER BY push_token`,
        [ada.id],
      ),
    ).toEqual([
      { push_token: TOKEN_A, platform: 'ios' },
      { push_token: TOKEN_B, platform: 'ios' },
    ]);
    const bio = await http(ada, 'patch', '/auth/biometric', { enabled: true });
    expect(bio.body.data.biometricEnabled).toBe(true);
    const me = (await http(ada, 'get', '/auth/me')).body.data;
    expect(me).toMatchObject({ pushNotificationsEnabled: true, user: { biometricEnabled: true } });
    expect((await http(bob, 'get', '/auth/me')).body.data).toMatchObject({
      pushNotificationsEnabled: false,
      user: { biometricEnabled: false },
    });

    // Logging out one device clears its token only
    expect((await http(ada, 'delete', '/auth/push-token', { pushToken: TOKEN_A })).status).toBe(200);
    expect(
      await run.sql(`SELECT push_token FROM user_device WHERE user_id = $1 AND push_token IS NOT NULL`, [ada.id]),
    ).toEqual([{ push_token: TOKEN_B }]);
  });

  it("push: the worker (mwf_worker) reads another user's tokens and clears an unregistered one", async () => {
    const settings = await import('../user-settings');
    expect(await settings.pushTokensAsWorker(ada.id)).toEqual([TOKEN_B]);
    await settings.clearPushTokenAsWorker(ada.id, TOKEN_B);
    expect(await settings.pushTokensAsWorker(ada.id)).toEqual([]);
    // …and the job still holds no read of anything else on user_device
    await expect(run.as('mwf_worker', null, `SELECT biometric_enabled FROM user_device`)).rejects.toThrow(
      /permission denied/,
    );
  });

  it('M17: a push token names one install — registering it takes it from any other account; it is never on two', async () => {
    const settings = await import('../user-settings');
    const shared = 'ExponentPushToken[m17-shared-phone-ccccccccc]';
    expect((await http(ada, 'post', '/auth/push-token', { pushToken: shared, platform: 'ios' })).status).toBe(200);
    expect(await settings.pushTokensAsWorker(ada.id)).toEqual([shared]);
    // Ada signed out without unregistering; Bob signs in on the same phone.
    expect((await http(bob, 'post', '/auth/push-token', { pushToken: shared, platform: 'ios' })).status).toBe(200);
    expect(await settings.pushTokensAsWorker(ada.id)).toEqual([]);
    expect(await settings.pushTokensAsWorker(bob.id)).toEqual([shared]);
    // Idempotent for its holder: still one row with the token.
    expect((await http(bob, 'post', '/auth/push-token', { pushToken: shared, platform: 'ios' })).status).toBe(200);
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_device WHERE push_token = $1`, [shared])).toEqual([
      { n: 1 },
    ]);
    // Ada's unregister of the token (DELETE /auth/push-token, contract unchanged) names only her rows: Bob keeps it.
    const del = await http(ada, 'delete', '/auth/push-token', { pushToken: shared });
    expect(del.status).toBe(200);
    expect(del.body.data).toEqual({ registered: false });
    expect(await settings.pushTokensAsWorker(bob.id)).toEqual([shared]);
    // The database holds the rule: Ada cannot write the token onto a row of hers directly (AR1-13: mwf_app writes no
    // token column at all now — before, the unique index refused it with 23505).
    expect(
      await run
        .as('mwf_app', ada.id, `INSERT INTO user_device (user_id, push_token, push_provider) VALUES ($1, $2, 'expo')`, [
          ada.id,
          shared,
        ])
        .then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        ),
    ).toBe('42501');
    // app.claim_push_token claims for the bound identity only: none bound, or another login, is refused.
    const claim = `SELECT app.claim_push_token($1::push_token, 'expo'::push_provider, NULL)`;
    for (const role of ['mwf_app', 'mwf_worker', 'mwf_ai'] as const) {
      expect(
        await run.as(role, role === 'mwf_app' ? null : ada.id, claim, [shared]).then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        ),
      ).toBe('42501');
    }
    expect(await settings.pushTokensAsWorker(bob.id)).toEqual([shared]);
    // Bob's sign-out unregisters it: no account holds it.
    expect((await http(bob, 'delete', '/auth/push-token', { pushToken: shared })).status).toBe(200);
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_device WHERE push_token = $1`, [shared])).toEqual([
      { n: 0 },
    ]);
  });

  it('AR1-13: mwf_app writes no token column; registering is app.claim_push_token, clearing app.release_push_tokens', async () => {
    const mine = 'ExponentPushToken[ar113-ada-phone-ddddddddd]';
    expect((await http(ada, 'post', '/auth/push-token', { pushToken: mine, platform: 'ios' })).status).toBe(200);
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { code?: string }) => e.code,
      );
    for (const sql of [
      `INSERT INTO user_device (user_id, push_token, push_provider) VALUES ($1, 'ExponentPushToken[ar113-x]', 'expo')`,
      `UPDATE user_device SET push_token = 'ExponentPushToken[ar113-y]', push_provider = 'expo' WHERE user_id = $1`,
      // Not even to clear one: only through app.release_push_tokens.
      `UPDATE user_device SET push_token = NULL, push_provider = NULL WHERE user_id = $1`,
      `UPDATE user_device SET auth_session_id = 'sess_forged' WHERE user_id = $1`,
      `UPDATE user_device SET last_seen_at = now() WHERE user_id = $1`,
    ]) {
      expect([sql, await code(run.as('mwf_app', ada.id, sql, [ada.id]))]).toEqual([sql, '42501']);
    }
    // The biometric setting is still the app's own write.
    expect((await http(ada, 'patch', '/auth/biometric', { enabled: false })).status).toBe(200);
    // The release function: the bound identity's own rows only; no identity, or another login, is refused.
    const release = `SELECT app.release_push_tokens($1::push_token)`;
    for (const [role, who] of [
      ['mwf_app', null],
      ['mwf_worker', ada.id],
      ['mwf_ai', ada.id],
    ] as const) {
      expect([role, await code(run.as(role, who, release, [mine]))]).toEqual([role, '42501']);
    }
    // Bob's release of Ada's token clears nothing of hers.
    await run.as('mwf_app', bob.id, release, [mine]);
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_device WHERE push_token = $1`, [mine])).toEqual([
      { n: 1 },
    ]);
    // DELETE /auth/push-token goes through it (contract unchanged); a value no token could be clears nothing, 200.
    expect((await http(ada, 'delete', '/auth/push-token', { pushToken: 'not a token' })).status).toBe(200);
    expect((await http(ada, 'delete', '/auth/push-token', { pushToken: mine })).body.data).toEqual({
      registered: false,
    });
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_device WHERE push_token = $1`, [mine])).toEqual([
      { n: 0 },
    ]);
  });

  it('a token records the sign-in session of the request that registered it — from the verified token, never the body', async () => {
    const settings = await import('../user-settings');
    const ctx = await import('../../lib/request-context');
    const phone = 'ExponentPushToken[sess-ada-phone-eeeeeeeeee]';
    // Under the e2e auth bypass there is no Clerk session; a body cannot supply one.
    expect(
      (
        await http(ada, 'post', '/auth/push-token', {
          pushToken: phone,
          platform: 'ios',
          authSessionId: 'sess_from_body',
        })
      ).status,
    ).toBe(200);
    const row = () =>
      run.sql<{ auth_session_id: string | null; fresh: boolean }>(
        `SELECT auth_session_id, last_seen_at > now() - interval '1 minute' AS fresh FROM user_device
         WHERE push_token = $1`,
        [phone],
      );
    expect(await row()).toEqual([{ auth_session_id: null, fresh: true }]);
    // A Clerk-authenticated request carries the verified sid in its context (middleware/auth.ts).
    await ctx.runWithContext(
      { turnId: 't', requestId: 'r', startTime: Date.now(), userId: ada.id, authSessionId: 'sess_ada_verified' },
      () => settings.registerPushToken(phone, 'ios'),
    );
    expect(await row()).toEqual([{ auth_session_id: 'sess_ada_verified', fresh: true }]);
    // The worker reads it to ask Clerk, and clears the token with its session.
    expect(await settings.pushDevicesAsWorker(ada.id)).toEqual([
      expect.objectContaining({ pushToken: phone, authSessionId: 'sess_ada_verified' }),
    ]);
    await settings.clearPushTokenAsWorker(ada.id, phone);
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_device WHERE auth_session_id IS NOT NULL`)).toEqual([
      { n: 0 },
    ]);
    // The worker can still never set one.
    expect(
      await run
        .as('mwf_worker', null, `UPDATE user_device SET auth_session_id = 'sess_x' WHERE user_id = $1`, [ada.id])
        .then(
          () => 'ok',
          (e: { code?: string }) => e.code,
        ),
    ).not.toBe('ok');
  });

  it('AR2-6: an ended session clears its token only while the row still holds that token with that session', async () => {
    const settings = await import('../user-settings');
    const ctx = await import('../../lib/request-context');
    const phone = 'ExponentPushToken[ar26-ada-phone-ffffffffff]';
    const registerIn = (authSessionId: string) =>
      ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId: ada.id, authSessionId }, () =>
        settings.registerPushToken(phone, 'ios'),
      );
    const row = () =>
      run.sql<{ push_token: string | null; auth_session_id: string | null }>(
        `SELECT push_token, auth_session_id FROM user_device WHERE user_id = $1 AND push_token = $2`,
        [ada.id, phone],
      );
    // The job reads the token under S1 and judges S1 ended; meanwhile Ada signs in again and re-registers it under S2.
    await registerIn('sess_ar26_old');
    await registerIn('sess_ar26_new');
    // The job's clear for S1 finds no row with that token and that session: skipped, the new registration kept.
    expect(await settings.clearEndedSessionTokenAsWorker(ada.id, phone, 'sess_ar26_old')).toBe(false);
    expect(await row()).toEqual([{ push_token: phone, auth_session_id: 'sess_ar26_new' }]);
    // Once S2 has ended too, its clear removes the token with its session.
    expect(await settings.clearEndedSessionTokenAsWorker(ada.id, phone, 'sess_ar26_new')).toBe(true);
    expect(await row()).toEqual([]);
    // Another user's id with the same token and session clears nothing.
    await registerIn('sess_ar26_third');
    expect(await settings.clearEndedSessionTokenAsWorker(bob.id, phone, 'sess_ar26_third')).toBe(false);
    expect(await row()).toEqual([{ push_token: phone, auth_session_id: 'sess_ar26_third' }]);
  });

  it('mood: PATCH /auth/me/mood stores no reading in any session; lastMoodIntensity is the latest session reading', async () => {
    // Review services LC-2 (work-k5fk.34): it used to add a reading to the user's most recently active live session —
    // a different session than the one being entered, whose AI then read it as current intensity.
    const count = () =>
      run.sql<{ n: number }>(`SELECT count(*)::int AS n FROM mood_reading WHERE user_id = $1`, [ids.adaUser]);
    const before = await count();
    expect((await http(ada, 'patch', '/auth/me/mood', { intensity: 7 })).body.data).toEqual({ lastMoodIntensity: 7 });
    expect(await count()).toEqual(before);
    expect((await http(ada, 'patch', '/auth/me/mood', { intensity: 11 })).status).toBe(400);
    // The session-entry check's reading is the session's own (the barometer), and the last mood follows it.
    expect((await http(ada, 'post', `/sessions/${ids.session}/emotions`, { intensity: 7 })).status).toBe(200);
    expect((await http(ada, 'get', '/auth/me')).body.data.user.lastMoodIntensity).toBe(7);
    await new Promise(r => setTimeout(r, 5));
    expect((await http(ada, 'post', `/sessions/${ids.session}/emotions`, { intensity: 4 })).status).toBe(200);
    expect((await http(ada, 'get', '/auth/me')).body.data.user.lastMoodIntensity).toBe(4);

    // The session endpoint: own readings only, with a derived stage
    const recorded = await http(bob, 'post', `/sessions/${ids.session}/emotions`, {
      intensity: 3,
      context: 'PROBE_TS12_MOOD tired',
    });
    expect(recorded.status).toBe(200);
    const bobReadings = (await http(bob, 'get', `/sessions/${ids.session}/emotions`)).body.data.readings;
    expect(bobReadings[0]).toMatchObject({ intensity: 3, context: 'PROBE_TS12_MOOD tired' });
    expect(typeof bobReadings[0].stage).toBe('number');
    const adaReadings = (await http(ada, 'get', `/sessions/${ids.session}/emotions`)).body.data.readings;
    expect(JSON.stringify(adaReadings)).not.toContain('PROBE_TS12_MOOD');
    const exercise = await http(bob, 'post', `/sessions/${ids.session}/exercises/complete`, {
      type: 'GROUNDING',
      intensityBefore: 8,
      intensityAfter: 5,
    });
    expect(exercise.body.data.completion).toMatchObject({ type: 'GROUNDING', intensityDelta: 3 });
    expect(
      await run.sql(`SELECT type::text AS type FROM regulation_event WHERE session_id = $1 AND user_id = $2`, [
        ids.session,
        ids.bobUser,
      ]),
    ).toEqual([{ type: 'GROUNDING' }]);
  });

  it('memories: user_memory rows are the owner’s; global facts are the user’s GLOBAL_FACTS ai_memory document', async () => {
    // The validator asks the model (fail-secure under MOCK_LLM): the LLM boundary is stubbed, not Prisma
    const bedrock = await import('../../lib/bedrock');
    const spy = jest.spyOn(bedrock, 'getHaikuJson').mockResolvedValue({ valid: true } as never);
    const created = await http(ada, 'post', '/memories', {
      content: 'Call me Ada, never Adeline',
      category: 'PERSONAL_INFO',
    });
    spy.mockRestore();
    expect(created.status).toBe(201);
    expect((await http(ada, 'get', '/memories')).status).toBe(200);
    expect((await http(bob, 'delete', `/memories/${created.body.data.memory.id}`)).status).toBeGreaterThanOrEqual(400);
    expect(await run.sql(`SELECT count(*)::int AS n FROM user_memory WHERE user_id = $1`, [ada.id])).toEqual([
      { n: 1 },
    ]);

    await run.sql(
      `INSERT INTO ai_memory (session_id, user_id, kind, doc) VALUES ($1, $2, 'NOTABLE_FACTS', $3)
       ON CONFLICT (user_id, session_id, kind) WHERE session_id IS NOT NULL DO UPDATE SET doc = EXCLUDED.doc`,
      [
        ids.session,
        ids.adaUser,
        JSON.stringify({ facts: [{ category: 'People', fact: 'PROBE_TS12_FACT has a sister' }] }),
      ],
    );
    const { consolidateGlobalFacts, loadGlobalFacts } = await import('../global-memory');
    const ctx = await import('../../lib/request-context');
    await ctx.runWithContext({ turnId: 't', requestId: 'r', startTime: Date.now(), userId: ada.id }, async () => {
      await consolidateGlobalFacts(ada.id, ids.session, 'turn-ts12');
      expect(await loadGlobalFacts(ada.id)).toEqual([{ category: 'People', fact: 'PROBE_TS12_FACT has a sister' }]);
    });
    expect(
      await run.sql(
        `SELECT kind::text AS kind, user_id IS NOT NULL AS user_scoped FROM ai_memory WHERE kind = 'GLOBAL_FACTS'`,
      ),
    ).toEqual([{ kind: 'GLOBAL_FACTS', user_scoped: true }]);
  });

  // work-k5fk.9 (D1): the names are the person_name domain (1-100 characters, never blank). The profile contract
  // lets lastName be "": that clears the last name to NULL rather than failing on the domain.
  it('profile: PATCH /auth/me with lastName "" stores NULL, and the name reads back as the first name alone', async () => {
    const res = await http(bob, 'patch', '/auth/me', { firstName: '  Bob ', lastName: '' });
    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ firstName: 'Bob', lastName: null, name: 'Bob' });
    expect(await run.sql(`SELECT first_name, last_name, name FROM "user" WHERE id = $1`, [bob.id])).toEqual([
      { first_name: 'Bob', last_name: null, name: 'Bob' },
    ]);
  });
});
