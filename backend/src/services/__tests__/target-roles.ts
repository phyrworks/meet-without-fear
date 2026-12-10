/**
 * TS-11 real-role test support: a clone of a target fixture where the APP
 * connection logs in as `mwf_app`, the AI connection as `mwf_ai` and the WORKER
 * connection as `mwf_worker` (work-k5fk.10.5: mwf_job retired), with identity
 * binding on — the roles and the identity production runs with.
 * Services must be imported AFTER `openTargetRun` (lib/prisma reads the URLs
 * when it is first loaded).
 */

import { Client } from 'pg';
import { uuidv7 } from '@meet-without-fear/shared';
import { withClient } from '../../testing/golden/db';
import { aiUrlFor, workerUrlFor } from '../../testing/golden/driver';
import { restoreFixture, type RestoredFixture } from '../../testing/golden/fixtures';

export const BASE_URL =
  process.env.GOLDEN_DATABASE_URL || 'postgresql://mwf_user:mwf_password@localhost:5432/meet_without_fear';

/**
 * A fresh RFC 9562 version-7 UUID (48-bit ms timestamp, version 7, variant
 * 10). Every uuid column of the target is the uuid7 domain, which refuses
 * crypto.randomUUID()'s v4 — use this for ids a test makes up (e.g. the
 * x-e2e-user-id of a new user, which the auth bypass inserts as user.id).
 */
export function randomUuidV7(): string {
  return uuidv7();
}

/** The request role on a run database (dev password, docs/development/local-setup.md). */
export function appUrlFor(t: { host: string; port: number }, database: string): string {
  const pw = encodeURIComponent(process.env.GOLDEN_APP_PASSWORD ?? 'mwf_app_dev');
  return `postgresql://mwf_app:${pw}@${t.host}:${t.port}/${database}`;
}

/** The pre-identity bootstrap role on a run database (dev password; GOLDEN_AUTH_PASSWORD overrides). work-k5fk.1. */
export function authUrlFor(t: { host: string; port: number }, database: string): string {
  const pw = encodeURIComponent(process.env.GOLDEN_AUTH_PASSWORD ?? 'mwf_auth_dev');
  return `postgresql://mwf_auth:${pw}@${t.host}:${t.port}/${database}`;
}

/** The dashboard role on a run database (dev password; GOLDEN_OPS_PASSWORD overrides). work-k5fk.10.6. */
export function opsUrlFor(t: { host: string; port: number }, database: string): string {
  const pw = encodeURIComponent(process.env.GOLDEN_OPS_PASSWORD ?? 'mwf_ops_dev');
  return `postgresql://mwf_ops:${pw}@${t.host}:${t.port}/${database}`;
}

/** The owner (migrations only) on a run database (dev password, as target-baseline.ts migratorTarget). */
export function migratorUrlFor(t: { host: string; port: number }, database: string): string {
  const pw = encodeURIComponent(
    process.env.GOLDEN_MIGRATOR_PASSWORD ?? process.env.MIGRATOR_PASSWORD ?? 'mwf_migrator_dev',
  );
  return `postgresql://mwf_migrator:${pw}@${t.host}:${t.port}/${database}`;
}

/** The logins a target test connects as (mwf_ops and the owner mwf_migrator: work-k5fk.10.6's RLS cases). */
export type RunRole = 'mwf_app' | 'mwf_auth' | 'mwf_ai' | 'mwf_worker' | 'mwf_ops' | 'mwf_migrator';

export interface TargetRun {
  fx: RestoredFixture;
  /** Superuser SQL on the run database (setup and assertions only). */
  sql<T extends Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  /**
   * One statement as `role`, with the identity bound the way prisma-identity binds it, and — for
   * mwf_ai / mwf_worker (work-k5fk.10.5) — `scope` as the transaction's app.session_scope.
   */
  as<T extends Record<string, unknown>>(
    role: RunRole,
    userId: string | null,
    text: string,
    params?: unknown[],
    scope?: string | null,
  ): Promise<T[]>;
  drop(): Promise<void>;
}

export async function openTargetRun(stage: string, runId: string): Promise<TargetRun> {
  const fx = await restoreFixture({ baseUrl: BASE_URL, stage, runId });
  process.env.DATABASE_URL = fx.url;
  process.env.APP_DATABASE_URL = appUrlFor(fx.target, fx.database);
  process.env.AI_DATABASE_URL = aiUrlFor(fx.target, fx.database);
  process.env.WORKER_DATABASE_URL = workerUrlFor(fx.target, fx.database);
  process.env.AUTH_DATABASE_URL = authUrlFor(fx.target, fx.database);
  process.env.DB_IDENTITY_BINDING = 'on';
  process.env.MOCK_LLM = 'true';
  const sql = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> =>
    withClient(fx.target, async c => (await c.query<T>(text, params)).rows, fx.database);
  // No stand-in grant (work-k5fk.10.1): the run database is mwf_migrator's, so
  // mwf_app, mwf_ai and mwf_worker hold exactly the baseline's grants.
  const as = async <T extends Record<string, unknown>>(
    role: RunRole,
    userId: string | null,
    text: string,
    params: unknown[] = [],
    scope: string | null = null,
  ): Promise<T[]> => {
    const url =
      role === 'mwf_app'
        ? appUrlFor(fx.target, fx.database)
        : role === 'mwf_auth'
          ? authUrlFor(fx.target, fx.database)
          : role === 'mwf_ai'
            ? aiUrlFor(fx.target, fx.database)
            : role === 'mwf_ops'
              ? opsUrlFor(fx.target, fx.database)
              : role === 'mwf_migrator'
                ? migratorUrlFor(fx.target, fx.database)
                : workerUrlFor(fx.target, fx.database);
    const c = new Client({ connectionString: url });
    await c.connect();
    try {
      await c.query('BEGIN');
      if (userId) await c.query("SELECT set_config('app.current_user_id', $1, true)", [userId]);
      if (scope) await c.query("SELECT set_config('app.session_scope', $1, true)", [scope]);
      const r = await c.query<T>(text, params);
      await c.query('COMMIT');
      return r.rows;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await c.end();
    }
  };
  return {
    fx,
    sql,
    as,
    drop: async () => {
      const { prisma, disconnectRolePrismas } = await import('../../lib/prisma');
      await prisma.$disconnect().catch(() => undefined);
      await disconnectRolePrismas().catch(() => undefined);
      await fx.drop();
    },
  };
}

/**
 * The app over HTTP as a user (E2E auth bypass, MOCK_LLM), on the run the
 * env points at — import AFTER `openTargetRun`.
 */
export async function httpAs(): Promise<
  (
    user: { id: string; email: string },
    method: 'get' | 'post' | 'patch' | 'put' | 'delete',
    path: string,
    body?: object,
  ) => Promise<{ status: number; body: any }>
> {
  process.env.E2E_AUTH_BYPASS = 'true';
  const request = (await import('supertest')).default;
  const appModule = await import('../../app');
  const app = (appModule as { default?: unknown }).default ?? appModule;
  return async (user, method, path, body) => {
    let r = request(app as never)
      [method](`/api/v1${path}`)
      .set('x-e2e-user-id', user.id)
      .set('x-e2e-user-email', user.email);
    if (body) r = r.send(body);
    const res = await r;
    return { status: res.status, body: res.body };
  };
}

/**
 * Ada's participant and both user ids, for a pre-accept fixture (CREATED,
 * INVITATION_READY): Bob has not joined, so he is a user and a relationship
 * member but no participant (work-2km7, fixture-scenarios/reachability.ts).
 */
export async function adaAndInvitee(run: TargetRun): Promise<{
  session: string;
  adaUser: string;
  bobUser: string;
  invitation: string;
}> {
  const [p] = await run.sql<{ session: string; ada_user: string; bob_user: string; invitation: string }>(
    `SELECT pa.session_id AS session, pa.user_id AS ada_user, ub.id AS bob_user, i.id AS invitation
     FROM participant pa JOIN "user" ua ON ua.id = pa.user_id AND ua.email = 'ada@e2e.test'
     JOIN invitation i ON i.session_id = pa.session_id
     JOIN "user" ub ON ub.email = 'bob@e2e.test'`,
  );
  if (!p) throw new Error('adaAndInvitee: no session of Ada with an invitation, or no user bob@e2e.test');
  return { session: p.session, adaUser: p.ada_user, bobUser: p.bob_user, invitation: p.invitation };
}

/**
 * The session and the user ids of Ada and Bob in the run's session — a fixture
 * at or after Bob's accept (pre-accept fixtures: `adaAndInvitee`). A
 * participant is (session, user) since work-k5fk.3: `ada` / `bob` are their seats.
 */
export async function adaAndBob(run: TargetRun): Promise<{
  session: string;
  ada: { sessionId: string; userId: string };
  bob: { sessionId: string; userId: string };
  adaUser: string;
  bobUser: string;
}> {
  const [p] = await run.sql<{ session: string; ada_user: string; bob_user: string }>(
    `SELECT pa.session_id AS session, pa.user_id AS ada_user, pb.user_id AS bob_user
     FROM participant pa JOIN "user" ua ON ua.id = pa.user_id AND ua.email = 'ada@e2e.test'
     JOIN participant pb ON pb.session_id = pa.session_id AND pb.user_id <> pa.user_id`,
  );
  if (!p) throw new Error('adaAndBob: Bob is not a participant — a pre-accept fixture? Use adaAndInvitee (work-2km7)');
  return {
    session: p.session,
    ada: { sessionId: p.session, userId: p.ada_user },
    bob: { sessionId: p.session, userId: p.bob_user },
    adaUser: p.ada_user,
    bobUser: p.bob_user,
  };
}

/**
 * Run `fn` as a request acting for `userId` would (work-k5fk.10.7): inside a request context whose identity
 * lib/prisma-identity binds to every statement — the only way a service reads anything under the app's
 * row-level security (no identity: no row). For the service calls a test makes directly, outside HTTP.
 */
export async function actingAs<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const { runWithContext } = await import('../../lib/request-context');
  return runWithContext({ turnId: `t-${userId}`, requestId: `r-${userId}`, startTime: Date.now(), userId }, fn);
}

/**
 * A proposal's substance_version (work-k5fk.39 F4): what a selection names as the version of the text its chooser
 * saw (`expectedVersion`) — a test choosing on a proposal reads it as a client reads the card's `version`.
 */
export async function versionOf(run: TargetRun, proposalId: string): Promise<number> {
  const [row] = await run.sql<{ v: number }>(`SELECT substance_version AS v FROM proposal WHERE id = $1`, [proposalId]);
  if (!row) throw new Error(`versionOf: no proposal ${proposalId}`);
  return row.v;
}
