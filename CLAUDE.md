# Meet Without Fear Development

## What this is

Two people in conflict each talk privately to an AI and share only what they choose. Workspaces: `backend/` (Express, Prisma 7, Postgres 18), `mobile/` (Expo), `website/` (Next.js), `shared/` (DTOs and contracts), `e2e/` (Playwright).

## Privacy and security rules

The two partners, any third account, the AI pipeline and the background jobs are mutually distrusting parties. **All user content is private until its owner explicitly shares it**, and the database enforces that, not application code.

- **Five runtime database logins**, one Prisma client each (`backend/src/lib/prisma.ts`): `prisma` (`mwf_app`, the request path), `getAiPrisma()` (`mwf_ai`), `getWorkerPrisma()` (`mwf_worker`), `getAuthPrisma()` (`mwf_auth`, identity binding only), `getOpsPrisma()` (`mwf_ops`, `OPS_DATABASE_URL`: SELECT only, on the tables the monitoring dashboard reads). Never reach for a broader client to get past a refusal: a refusal means the policy is doing its job or is missing a case.
- **Row-level security is enabled and forced on every table.** Policies read the request identity from session settings that `backend/src/lib/request-context.ts` binds. Run session-scoped work inside `withSessionScope`.
- **One party never writes another party's rows directly.** Cross-party writes and state transitions go through `SECURITY DEFINER` functions in the `app` schema, which authorize from the session identity, never from an argument.
- **A new table needs**: RLS enabled and forced, policies, grants per role (least privilege), `COMMENT ON` the table and every column, and one test of each refusal.
- App-encrypted columns have the SQL type `ciphertext` / `ciphertext_list`. Do not read or compare them in raw SQL.
- Never log message content, prompts, emails or tokens.

## Database

The schema is hand-written SQL, not Prisma-managed. **Never run `prisma migrate dev` or `prisma db push`.**

- Source: `backend/scripts/target-shape/` — `tables.sql` (types, tables), `trailer.sql` (functions, triggers, roles, policies, grants), `sql-only.sql` (what Prisma cannot express). `backend/prisma/schema.prisma` mirrors the tables by hand.
- The single migration `backend/prisma/migrations/20261026120000_target_shape_baseline/` is generated. Do not edit it. There are no incremental migrations yet: the database starts empty, so a schema change regenerates the baseline.
- To change the schema (run from `backend/`):
  1. Edit the SQL source and mirror it in `schema.prisma`.
  2. `npx tsx scripts/gen-target-migration.ts`, then the same with `--check`.
  3. `bash scripts/target-shape/rebuild-shared-dbs.sh <repo-root> <outdir>` rebuilds the dev, test, e2e and shadow databases and the golden templates. It destroys their data.
  4. Commit the regenerated migration and fixtures. Explain any golden diff beyond ids and timestamps.
  5. `bash scripts/target-shape/run-baseline.sh <ts7_name>` proves the baseline builds and passes its SQL caller tests.
- Style: idiomatic Postgres. Unquoted snake_case identifiers, inline keys, default constraint names, strong types (domains, enums, `timestamptz`), a comment on everything.
- Local Postgres setup: `docs/development/local-setup.md`.

## Development practices

- Write the test first. Test behavior the app depends on, not the shape of the code. Scale tests to the change.
- Shared types live in `shared/`. Keep functions small. Mobile: logic in hooks and services, not in components.
- Small, focused commits on a branch. Merge with `--no-ff`; never squash, never commit straight to `phoenix/base` or `main`.
- Backend tests are silent by default; pass `--verbose` to see console output.

### Which tests to run

| When | Command |
|---|---|
| Every edit | `npm test --workspace=backend -- --findRelatedTests <files>`, plus the one `*.target.test.ts` for the area |
| Before a commit | `npm run check`, `npm run test`, `npm run lint` (all from the root) |
| Before a merge | `npm run test:premerge --workspace=backend`; `run-baseline.sh` if the schema changed; `npm run test:e2e` if the change reaches the UI |
| Full | `npm run test:all --workspace=backend`, `npm run test:e2e:full` |

Backend jest projects are chosen by file name: `*.target.test.ts` and `*.pg.test.ts` run against real Postgres as the runtime roles (`db`); `*.golden.test.ts` are the recorded scenario suites (`golden`); everything else has no database (`fast`). The `db`, `golden` and e2e suites are heavy: run one at a time. Details: `docs/architecture/testing.md`.

## Documentation

### Doc Routing Table

All routes below point at living docs under `docs/` (topical layout). When working on a task, consult the relevant doc first, then cross-reference with the code.

| Task Area | Primary Doc | Secondary |
|-----------|-------------|-----------|
| **Product concept / philosophy** | `docs/product/concept.md` | `docs/product/product-philosophy.md`, `docs/product/user-journey.md` |
| **Conversation stages (0–4)** | `docs/product/stages/index.md` | `docs/product/stages/stage-<n>-*.md` |
| **Product mechanisms** | `docs/product/mechanisms/index.md` | `docs/product/mechanisms/<mechanism>.md` |
| **Inner-work features** | `docs/product/inner-work/index.md` | `docs/product/inner-work/<feature>.md` |
| **Privacy / Vessel model** | `docs/product/privacy/index.md` | `docs/product/privacy/vessel-model.md` |
| **Backend architecture** | `docs/architecture/backend-overview.md` | `docs/architecture/structure.md`, `docs/backend/overview/architecture.md` |
| **Backend API (by stage / feature)** | `docs/backend/api/index.md` | `docs/backend/api/stage-<n>.md`, etc. |
| **Backend prompting / AI** | `docs/backend/prompting-architecture.md` | `docs/backend/prompts/index.md`, `docs/backend/prompt-caching.md` |
| **Reconciler / empathy** | `docs/backend/reconciler-flow.md` | `docs/diagrams/reconciler-paths.md` |
| **Database schema** | `backend/scripts/target-shape/tables.sql` | `docs/backend/data-model/prisma-schema.md`, `docs/backend/data-model/schema-target-2026-10.md` |
| **Backend security / RLS** | `docs/backend/data-model/phase3-security-model.md` | `backend/scripts/target-shape/trailer.sql`, `docs/backend/security/rls-policies.md` |
| **Backend state machine** | `docs/backend/state-machine/index.md` | `docs/backend/state-machine/retrieval-contracts.md` |
| **Mobile architecture** | `docs/architecture/structure.md` | |
| **Mobile wireframes** | `docs/mobile/wireframes/index.md` | `docs/mobile/wireframes/<screen>.md` |
| **Testing** | `docs/architecture/testing.md` | `docs/e2e-testing/architecture.md` |
| **Integrations (Ably, Clerk, Bedrock)** | `docs/architecture/integrations.md` | |
| **Code conventions** | `docs/architecture/conventions.md` | |
| **Tech stack** | `docs/architecture/stack.md` | |
| **Deployment** | `docs/deployment/index.md` | `infra/aws/README.md`, `docs/deployment/environment-variables.md`, `docs/deployment/local-replica.md` |
| **Infrastructure (slam-bot, EC2, Vercel)** | `docs/infrastructure/index.md` | |
| **Known concerns / tech debt** | `docs/architecture/concerns.md` | |
| **Historical plans/specs** | `docs/archive/index.md` | |

**Fallback**: If no route matches, check `docs/index.md` or search the codebase.

**Cross-doc consistency**: `docs/canonical-facts.json` lists values that appear across multiple docs (service IDs, model IDs, stage names, etc.). When changing any of those, update the JSON and all referencing docs together.

**Doc-code mapping**: `docs/code-to-docs-mapping.json` maps code path globs to the docs that describe them. The `docs-impact` GitHub Action uses this to flag PRs that change mapped code without updating the doc.

### Documentation Rules

- **Living docs** (`docs/` except `archive/`): Always reflect current state. Update when code changes.
- **Archive docs** (`docs/archive/`): Read-only. Never update.
- **Planning docs** (`.planning/`): Working / aspirational documents. May be stale; not authoritative for current code state. Do not list as primary docs here — promote to `docs/` when the work lands.

## State Management Architecture

The mobile app uses **Cache-First** (Single Source of Truth) via React Query.

### Rules

1. **If it's on screen, it's in cache** — Never use `useState`/`useRef` to bridge user actions to server responses. Derive UI state from cache.
2. **Optimistic updates via `onMutate`** — Write expected results to cache immediately, rollback in `onError`.
3. **Indicators are data** — Timeline indicators derived from timestamps in cache via `deriveIndicators()` in `chatListSelector.ts`.
4. **Typing indicator derived from last message role** — `role === USER` means waiting for AI, not a boolean flag.
5. **Query keys centralized** in `mobile/src/hooks/queryKeys.ts`. All hooks import from there.
6. **Never `invalidateQueries` on a key with optimistic updates in-flight** — Use `setQueryData` instead.
7. **Realtime events carry no private content.** A handler refetches the affected query; it does not merge an event payload into the cache. Rule 6 still applies: not while a mutation on that key is pending.
