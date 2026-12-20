---
title: Alpha guide for upstream
sidebar_position: 1
description: What this branch changes for people and for client code, how to run and test it, what is not done, and how to get it to production. Written for the upstream team.
created: 2026-12-14
updated: 2026-12-19
status: living
---
# Alpha guide: the rebuilt data layer, for the upstream team

This guide is for you if you know `main` well and have never seen this branch. Read section 1 for the gist; every
section opens with a one-to-three-sentence summary, and the detail sits in folded blocks below it. Code links point
at this branch; links marked **main** point at upstream `main` at `321365d3`.

> **This branch is pre-alpha. It has passed automated tests only.** Nobody has used this code the way a person uses
> the app: not with real sign-in, realtime or AI keys, and not on a physical phone. The changes are extensive and
> reach every user flow. Before any real user depends on this code, the branch needs validation from everyone
> involved in the project: hands-on testing of both sides of a session, a product review of the changed flows, and
> an independent review of the security model.

## Contents

1. [Summary and status](#1-summary-and-status)
2. [Running the branch](#2-running-the-branch)
   - [Path A: the local replica (fastest)](#path-a-the-local-replica-fastest)
   - [Path B: the development stack with real keys](#path-b-the-development-stack-with-real-keys)
3. [User-facing changes and reasons](#3-user-facing-changes-and-reasons)
   - [Stage 4: proposals are private until shared](#stage-4-proposals-are-private-until-shared)
   - [Empathy sharing and consent](#empathy-sharing-and-consent)
   - [Needs sharing](#needs-sharing)
   - [Invitations](#invitations)
   - [Sign-out and devices](#sign-out-and-devices)
   - [Activity status and live updates](#activity-status-and-live-updates)
   - [Safety check and error reports](#safety-check-and-error-reports)
   - [Tending](#tending)
   - [Inner Thoughts and search (deferred)](#inner-thoughts-and-search-deferred)
   - [Monitoring dashboard](#monitoring-dashboard)
   - [Smaller differences](#smaller-differences)
4. [API changes for client developers](#4-api-changes-for-client-developers)
5. [Data layer design](#5-data-layer-design)
   - [One cross-party write, end to end](#one-cross-party-write-end-to-end)
   - [Changing the schema](#changing-the-schema)
6. [Test suites](#6-test-suites)
7. [Known gaps](#7-known-gaps)
8. [Path to production](#8-path-to-production)
9. [Review recommendations](#9-review-recommendations)
10. [Decisions needed](#10-decisions-needed)

---

## 1. Summary and status

> This branch rebuilds the database so that everything a person writes is private until they share it, and the
> database itself enforces that. On top of it, every feature was rewritten against the new schema, and the app's flows
> changed where a flow used to show one partner something the other had not chosen to share.

> [!WARNING]
> **Do not merge this into `main` yet.** A push to `main` deploys the API
> ([`aws-deploy.yml`](../../.github/workflows/aws-deploy.yml#L1-L17)), the web app and website (the
> `vercel-deploy-*.yml` workflows) and an over-the-air mobile update ([`ota-update.yml`](../../.github/workflows/ota-update.yml#L18-L28)).
> Production still has the old database, which this code cannot run on. See [section 8](#8-path-to-production).

**How big it is**

| | `main` | This branch |
|---|---|---|
| Commits ahead of `main` (0 behind) | | 1,029 |
| Files changed | | 1,128 (+280,288 / −72,065 lines; backend is 683 files) |
| Database tables | 68 Prisma models | 50 tables in hand-written SQL |
| Migrations | 74 | 1 generated baseline |
| Row-level security | none (six early policies were dropped as unenforced) | enabled and forced on all 50 tables, 238 policies |
| `SECURITY DEFINER` functions | none | 68, all owned by one login-less role |
| Runtime database logins | 1 | 5 |
| HTTP routes | 220 | 217 (208 identical, 12 removed, 9 added) |

**What state it is in**

<!-- Update the numbers in this table only (section 6 links here). -->
| Check | Result |
|---|---|
| Backend `fast` suite (no database) | 1,632 passed |
| Backend `db` suite (real Postgres, as the runtime logins) | 711 passed, 24 skipped |
| Backend recorded scenarios (`golden`) | 206 passed |
| Shared unit suite | 359 passed |
| Mobile unit suite | 1,253 passed |
| Type check and lint | clean (0 errors) |
| Browser suite | 22 passed (default) and 19 passed (two-browser) |
| Native app flows (Maestro) | 5 of 5 passed on an iOS 27.0 simulator and on an Android 15 emulator |
| Measured on | 2026-12-19, Node 26, Postgres 18, on the tree of `83b027eb`; later commits change documentation only |

- **Automated suites pass** under Node 26 (numbers above).
- **No person has used this branch with real Clerk, Ably and AI keys.** Every flow below was exercised by tests,
  with mocked AI and the test sign-in bypass.
- **The browser tests run without Ably**, so every realtime change is covered by unit tests only.
- **The native app is tested on simulators only, never on a real device.** Five Maestro flows pass on iOS 27.0 and
  26.5 simulators and an Android 15 emulator: both single-user journeys and the two-person journey through Stage 4,
  with the partner driven through the API: [`e2e/mobile/`](../../e2e/mobile/run-flows.ts). Push, biometrics and real
  sign-in are not covered.
- **The app is on Expo SDK 58 and React Native 0.88** (from SDK 54 and 0.81), because iOS 27 requires the UIScene
  app lifecycle and React Native 0.81 does not adopt it: an Xcode 27 build crashed at launch. A store build from
  this branch is a new binary, and `runtimeVersion` is now `2.0.0`, so the SDK 54 builds in the stores get no more
  OTA updates ([deployment](../deployment/index.md)).
- **CI is written and has never run.** [`ci.yml`](../../.github/workflows/ci.yml#L1-L16) exists, but Actions is
  disabled on our fork. It triggers on `main`, `alpha` and `phoenix/target-shape`, so it runs on an upstream `alpha`
  branch as soon as Actions is enabled.

<details><summary>Detail: what "private until shared, enforced by the database" means in one paragraph</summary>

- Two partners, any third account, the AI pipeline and the background jobs are parties that do not trust each other.
  Each reaches Postgres through its own login.
- Every table has row-level security (RLS) that is enabled and forced, so even the table owner's queries are filtered.
- The server binds the request's user id to every statement, and the policies read it from there.
- Where one person's action must change another person's rows (sharing a proposal, revealing an empathy statement,
  claiming an invitation), the write goes through a definer function: a `SECURITY DEFINER` function in the `app`
  schema, which runs with its owner's rights and checks the caller from the bound identity, never from an argument.

</details>

## 2. Running the branch

> Two paths. Path A runs the production stack on one Mac with mocked AI and no sign-in, in one command; it is the
> quickest way to click through the app. Path B is the development stack with your own Clerk, Ably and AI keys,
> which is what nobody has done yet and what we most want you to do.

**Both paths need:** Node 26 (`.node-version`; use `fnm`), and Postgres 18 (ids default to `uuidv7()`, which is new in
18). pgvector is not needed.

### Path A: the local replica (fastest)

```bash
infra/local/up.sh        # builds the API image and the web export, starts Postgres 18, migrates, starts the API
infra/local/status.sh    # exit 0 = healthy
open http://127.0.0.1:18180
```

- Needs podman with a Compose provider of spec 2.24 or newer. Verified on one Mac only.
- AI is mocked and sign-in is the test bypass. Realtime does not work unless you set `MWF_LOCAL_ABLY_API_KEY`
  before `up.sh`.
- Full description: [local-replica.md](../deployment/local-replica.md).

### Path B: the development stack with real keys

1. Start Postgres 18 and create the cluster roles from [`infra/aws/roles.sql`](../../infra/aws/roles.sql) with the
   development passwords ([local-setup.md](../development/local-setup.md), "Database roles").
2. `npm ci`, then `npm run prisma -- generate` (Prisma 7 generates into `backend/src/generated/`, which is not
   committed; nothing compiles without it).
3. `backend/scripts/target-shape/run-baseline.sh --dev` creates `mwf_target_dev`, `_test`, `_e2e` and `_shadow`,
   owned by `mwf_migrator`, and deploys the one baseline migration into them.
4. Fill in `backend/.env` from [`backend/.env.example`](../../backend/.env.example#L6-L21): the five database URLs
   and `DB_IDENTITY_BINDING=on`, plus your Clerk, Ably and Bedrock keys.
5. `npm run dev` (API, website and Expo).

**New environment variables**

| Variable | Login | Required | If missing |
|---|---|---|---|
| `APP_DATABASE_URL` | `mwf_app`, the request path | falls back to `DATABASE_URL` | the fallback is refused at start if it is a superuser or owner |
| `AI_DATABASE_URL` | `mwf_ai`, the AI pipeline | **yes** | the API exits at start |
| `WORKER_DATABASE_URL` | `mwf_worker`, jobs and pushes | **yes** | the API exits at start |
| `AUTH_DATABASE_URL` | `mwf_auth`, sign-in lookup only | in practice yes | the API exits at start (its fallback is the admin URL) |
| `OPS_DATABASE_URL` | `mwf_ops`, monitoring dashboard | only for `/api/brain/*` | the dashboard's first query fails |
| `DB_IDENTITY_BINDING` | | **must be `on`** | the API refuses to start |
| `DASHBOARD_ALLOWED_USER_IDS` / `_EMAILS` | | for the dashboard | every dashboard request gets 403 |

`DATABASE_URL` is now the migration (owner) URL only. `JOB_DATABASE_URL` is retired.

<details><summary>Detail: what fails on first start, and why</summary>

| Symptom | Cause | Where |
|---|---|---|
| `FATAL: database role check failed; not starting` | a runtime URL is a superuser, has `BYPASSRLS`, owns objects, or is unset (`AI_`, `WORKER_`) | [`server.ts`](../../backend/src/server.ts#L69-L77), [`prisma.ts`](../../backend/src/lib/prisma.ts#L238-L249) |
| `DB_IDENTITY_BINDING=on is required` | the request path would run unbound | [`prisma-identity.ts`](../../backend/src/lib/prisma-identity.ts#L59-L66) |
| `FATAL: E2E_AUTH_BYPASS=true is set with NODE_ENV=…` | the test bypass is honored only with `NODE_ENV` `test`, `development` or `e2e` | [`server.ts`](../../backend/src/server.ts#L29-L37), [`e2e-bypass.ts`](../../backend/src/lib/e2e-bypass.ts#L13) |
| Migration: `database role(s) … do not exist` | roles are cluster-level and created outside the migration | [`preamble.sql`](../../backend/scripts/target-shape/preamble.sql#L20-L36) |
| Migration: `still at the old shape (table "Session" exists)` | the baseline only builds on an empty database | [`preamble.sql`](../../backend/scripts/target-shape/preamble.sql#L38-L40) |
| Nothing compiles | the Prisma client was not generated | step 2 above |
| A message is sent and immediately deleted, "Failed to send message" | `MOCK_LLM=true` without `E2E_FIXTURE_ID` | [local-setup.md](../development/local-setup.md), section 6 |
| `db` test suites fail or test the wrong schema | the golden template databases were not built (`cd backend && npx tsx src/testing/golden/cli.ts build <STAGE>`, once per stage) | [golden README](../../backend/src/testing/golden/README.md) |

The local setup doc has the full list, including a no-credentials mode with seeded two-person sessions at any stage
(`POST /api/v1/e2e/seed-session`): [local-setup.md](../development/local-setup.md).

</details>

## 3. User-facing changes and reasons

> Every change in this section has the same reason: on `main`, one partner could see, or the AI could publish,
> something the other partner had not chosen to share. The flows now ask first. Each entry gives what `main` did,
> what happens now, the concrete case that made us change it, and where to look.

The people in the examples are Ada and Bob, partners in one session.

### Stage 4: proposals are private until shared

> A proposal, whether the AI drafted it from chat or the person wrote it, is now a private draft until its creator
> taps Share. Chat no longer creates, edits or removes proposals the partner can see, and no longer closes the session.

| | |
|---|---|
| **Before (main)** | Every proposal in the session was readable by both partners from the moment it was written ([main `stage4-state.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/stage4-state.ts#L625-L628)). A regex over the user's chat message turned "we should…" or "let's…" into a shared proposal ([main `stage4-capture.service.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/stage4-capture.service.ts#L458-L483)). A stop phrase in chat set the session to resolved for both ([main `stage4-auto-closure.service.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/stage4-auto-closure.service.ts#L177-L180)). |
| **Now** | A proposal is born unshared. Each card has Share; the partner sees it only after that tap, and sharing is never undone. Only the creator can Remove or Restore it. Chat writes only the speaker's own unshared drafts, and a stop phrase only *suggests* closing, which the person confirms. |
| **Why** | Ada types to the AI in private, "we should stop talking to your mother about us". On `main` those words appeared on Bob's screen as a shared proposal, with no step where Ada chose to send them. Likewise "I want to stop here" ended the session for Bob too, with Ada's sentence as the closing summary. |
| **Where** | Routes: [`routes/stage4.ts`](../../backend/src/routes/stage4.ts#L75-L102). Share handler: [`controllers/stage4.ts`](../../backend/src/controllers/stage4.ts#L471-L501). The database rule: [`proposal` select policy](../../backend/scripts/target-shape/trailer.sql#L4164-L4166) and [`app.proposal_share`](../../backend/scripts/target-shape/trailer.sql#L2107-L2137). Capture: [`stage4-capture.service.ts`](../../backend/src/services/stage4-capture.service.ts#L1-L19). Card: [`Stage4RedesignPanel.tsx`](../../mobile/src/components/Stage4RedesignPanel.tsx#L499-L507). |

**Also in Stage 4**

- **Coverage is two facts, not one.** Each need shows whether it "has options" (a proposal you can see covers it) and
  who is willing, as separate signals ([`v_need_coverage`](../../backend/scripts/target-shape/trailer.sql#L3719-L3723)).
  On `main` one status mixed the two and revealed the partner's leaning.
- **You see your partner's stances only after sharing your own**
  ([`proposal_choice` policy](../../backend/scripts/target-shape/trailer.sql#L4185-L4188)).
- **A choice names the version of the card you tapped.** If the proposal changed in between, the server answers 409
  and the app refetches instead of recording a choice on text you never saw.
- **Retired routes.** Ranking, the overlap reveal, agreement writes outside the close, "unshare", and the three routes
  that wrote proposals (`POST /strategies`, `POST /strategies/suggest`, `POST /stage4/proposals/suggest`) now answer
  404 ([`routes/stage4.ts`](../../backend/src/routes/stage4.ts#L11-L17)).

<details><summary>Detail: did any screen on main use the retired propose and suggest routes? No.</summary>

We traced every caller on `main` (`321365d3`):

- `POST /sessions/:id/strategies` and `POST /stage4/proposals/suggest` were called by the hooks `useProposeStrategy`
  and `useRequestStrategySuggestions`.
  - `useUnifiedSession` wrapped them as `handleAddStrategy` and `handleRequestMoreStrategies`
    ([main `useUnifiedSession.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/mobile/src/hooks/useUnifiedSession.ts#L1133-L1147)),
    but its one consumer, `UnifiedSessionScreen`, never destructured those handlers
    ([main `UnifiedSessionScreen.tsx`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/mobile/src/screens/UnifiedSessionScreen.tsx#L640-L688)).
  - `UnifiedSessionScreen` did call `useRequestStrategySuggestions` directly and passed the result as
    `onSuggestOptions` to `Stage4RedesignPanel`
    ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/mobile/src/screens/UnifiedSessionScreen.tsx#L1860-L1877)).
    The panel declared the prop and destructured it, and never called it: no button rendered it
    ([main `Stage4RedesignPanel.tsx`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/mobile/src/components/Stage4RedesignPanel.tsx#L690-L700)).
- `POST /strategies/suggest` had no client caller at all.
- Only browser test specs posted to `POST /strategies` directly, through the API.

So no screen on `main` reached these three routes. On `main`, proposals reached the partner through the chat paths
described above, which is where the change matters.

</details>

<details><summary>Detail: the removed regex paths and the closure suggestion</summary>

- `main` had three ways to put one partner's private words in front of the other with no confirmation: the regex
  above, the model's own tool call writing a shared proposal, and the "suggest" route writing the caller's private
  need label into proposal text. All three now write a private draft of the speaker, or nothing.
- The capture header lists what each model operation may do now
  ([`stage4-capture.service.ts`](../../backend/src/services/stage4-capture.service.ts#L1-L19)). A shared proposal
  changes only through an explicit action: the sub-chat, Remove or Restore.
- A stop phrase sets `closureSuggested` on the stream ([`stream-turn-actions.ts`](../../backend/src/services/stream-turn-actions.ts#L313));
  the app offers "Close without a shared agreement?" and the person confirms with `POST /stage4/close`.
- Removal reasons are fixed strings, never the person's text; a partner who dislikes a shared proposal answers
  "Not willing" rather than removing it ([`controllers/stage4.ts`](../../backend/src/controllers/stage4.ts#L502-L535)).
- Finding ids, for cross-reference with our notes: H3, AI-12, PARD-1, APIB-3, M12, M43, M44.

</details>

### Empathy sharing and consent

> Consent to share an empathy statement is now enforced by the database at the moment of reveal, and a revoked
> consent holds the reveal back. The analysis of a partner's attempt no longer reaches anyone, and a reworded share
> suggestion is never sent before its author reads it.

| | |
|---|---|
| **Before (main)** | `consent: false` was stored as a denied consent and the flow carried on ([main `stage2.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/stage2.ts#L674-L686)). The reveal checked only that both attempts were ready, never the consent ([main `reconciler/state.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/state.ts#L393-L426)). |
| **Now** | `consent` must be the literal `true` ([`contracts/stages.ts`](../../shared/src/contracts/stages.ts#L163-L169)). `app.empathy_set_status` refuses the reveal unless the author holds a granted, unrevoked consent ([`trailer.sql`](../../backend/scripts/target-shape/trailer.sql#L1331-L1342)). Revoking before the reveal holds it back; the revoke response says whether the partner already had it (`alreadyDelivered`). |
| **Why** | Ada taps "don't share", or revokes after submitting. On `main` Bob still received Ada's empathy statement. |
| **Where** | [`controllers/stage2.ts`](../../backend/src/controllers/stage2.ts#L547-L583), [`controllers/consent.ts`](../../backend/src/controllers/consent.ts#L140-L166) |

**Also here**

- **The gap analysis is not returned to anyone.** On `main`, `POST /reconciler/run` and `GET /reconciler/status`
  returned the analysis of both attempts ([main `reconciler.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/reconciler.ts#L122-L142)),
  which paraphrases what Bob got right and wrong about Ada before Ada has seen Bob's attempt. Now they return flags
  only ([`reconciler.ts`](../../backend/src/controllers/reconciler.ts#L140-L169)), and `mwf_app` has no grant on the
  analysis columns ([`tables.sql`](../../backend/scripts/target-shape/tables.sql#L1677-L1679)).
- **Unrevealed attempts are no longer broadcast.** On `main`, opening a session published both partners' empathy
  statuses, attempt content included, on the shared channel
  ([main `sessions.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/sessions.ts#L1118-L1126)).
  Bob's phone held Ada's unrevealed text. Events are now content-free pings and each app refetches its own status.
- **A reworded share suggestion is stored, not sent.** When Ada asks the AI to reword what it suggests she share with
  Bob, the new wording becomes her suggestion and nothing is delivered until she accepts it. On `main` the rewrite was
  delivered in the same call ([main `sharing.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/sharing.ts#L875-L895)),
  so Bob read words Ada never saw. Now: [`sharing.ts`](../../backend/src/services/reconciler/sharing.ts#L693-L726).
  The respond endpoints accept an optional `shownSuggestionSha256`; if the suggestion changed since it was shown
  (another device reworded it), accept answers 409 and shares nothing
  ([`sharing.ts`](../../backend/src/services/reconciler/sharing.ts#L729-L734)). The app itself shares through
  `POST /reconciler/refinement/finalize` with the exact text on the tapped card
  ([`useRefinementChat.ts`](../../mobile/src/hooks/useRefinementChat.ts#L136-L142)). That route takes `offerId` (a
  UUID) and `content` (trimmed, 1 to 2,000 characters) and answers 400, sharing nothing, otherwise
  ([`reconciler.ts`](../../shared/src/dto/reconciler.ts#L202-L213)).
- **Consent before the partner joined** answers 400; the draft is kept and reviewed after the join
  ([`stage2.ts`](../../backend/src/controllers/stage2.ts#L583)).

<details><summary>Detail: the reveal gate inside the database</summary>

The reveal is one definer function, `app.empathy_set_status`
([`trailer.sql`](../../backend/scripts/target-shape/trailer.sql#L1201-L1363)). It locks the session and the attempt,
allows READY → REVEALED only for the AI login inside this session's scope, checks that both people are present and
every direction is ready, then checks the consent:

```sql
IF NOT EXISTS (SELECT 1 FROM public.consent c JOIN public.empathy_attempt e ON e.id = c.empathy_attempt_id
               WHERE e.session_id = a.session_id AND e.author_user_id = a.author_user_id
                 AND e.subject_user_id = a.subject_user_id
                 AND c.user_id = a.author_user_id AND c.decision = 'GRANTED' AND c.revoked_at IS NULL) THEN
  RAISE EXCEPTION 'reveal refused: the author holds no GRANTED consent to share this statement'
    USING ERRCODE = 'check_violation';
END IF;
```

([`trailer.sql` L1336–L1342](../../backend/scripts/target-shape/trailer.sql#L1336-L1342); a refusal rolls back the
whole transaction, so neither direction is revealed alone.)
It then writes the statement into the subject's own conversation, a row neither partner's login could insert
directly. Delivery of shared context through `app.deliver_message` has the same consent rule.

Still open: the app does not yet react to a `partner.consent_revoked` event or show the re-consent path (the server
sends the event). Finding ids: H1, H2, M5, AI-5, APIB-1.

</details>

### Needs sharing

> You now see exactly how your partner will read each of your needs before you send them, and you see your partner's
> needs only after you have shared your own, on every screen and in the AI's context.

| | |
|---|---|
| **Before (main)** | The needs comparison returned the partner's private need labels, read straight from their private store ([main `stage3.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/stage3.ts#L1410-L1416)). |
| **Now** | The partner reads an AI rewrite of each need (heat removed, at most about 12 words), never the label or evidence. Tapping "Send my needs" first shows "Bob will read:" with that exact wording; confirming shares exactly that text. The partner's needs appear only once you have shared yours. |
| **Why** | Ada's need labels and evidence are her private words. Once we replaced them with a rewrite, a new problem appeared: Ada never saw the rewrite Bob would read. And `GET /stage4` and the AI context showed Bob's shared needs to Ada before she had shared any, although the comparison screen did not. |
| **Where** | The rule: [`need_share` select policy](../../backend/scripts/target-shape/trailer.sql#L4117-L4119) and [`app.has_shared_needs`](../../backend/scripts/target-shape/trailer.sql#L1449-L1456). Preview route: [`routes/stage3.ts`](../../backend/src/routes/stage3.ts#L42-L52). Confirmation: [`needsShareConfirmation.ts`](../../mobile/src/utils/needsShareConfirmation.ts#L8-L18). |

<details><summary>Detail: the preview and the share, as a client sees them</summary>

- `POST /sessions/:id/needs/share-preview` returns `{ needs: [{ needId, sharedText }] }` and writes nothing. It asks
  the model once per live need, so it has its own limit: 5 per minute per user
  ([`rate-limit.ts`](../../backend/src/middleware/rate-limit.ts#L66-L88)).
- `POST /sessions/:id/needs/consent` now **requires** `sharedTexts`: the previewed text of every need, as shown.
  Without it, or if a text still contains the need's private wording, the answer is 400 and nothing is shared
  ([`controllers/stage3.ts`](../../backend/src/controllers/stage3.ts#L376-L410),
  [`shared/src/dto/needs.ts`](../../shared/src/dto/needs.ts#L88-L110)).
- Because the server accepts the text the client sends back, `need_share.shared_text` holds what the sharer
  confirmed. With an API client, a person could share any text of their own; they cannot share anyone else's.
- Every reader of a partner's needs goes through the one policy: the comparison, `GET /stage4`, the coverage views
  and the AI context. Revoking every share hides the partner's needs again.
- Both mobile entry points use the same confirmation
  ([`NeedMappingScreen.tsx`](../../mobile/src/screens/NeedMappingScreen.tsx#L183-L188),
  [`UnifiedSessionScreen.tsx`](../../mobile/src/screens/UnifiedSessionScreen.tsx#L2232)).
- Finding ids: M1, M7, APIB-2, PARB-3.

</details>

### Invitations

> An invitation link is a secret until someone claims it, so we treat it like one. It is accepted with no tap only when
> it arrives by the verified https link; every other route asks first. The id no longer goes to analytics, logs or
> Sentry.

| | |
|---|---|
| **Before (main)** | Anyone signed in other than the inviter could accept or decline ([main `invitations.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/invitations.ts#L650-L653)), and `GET /invitations/:id` returned the inviter's private nickname for the invitee to anyone ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/invitations.ts#L600-L606)). The website skipped its sign-out step when the URL carried `?returning=1` ([main `page.tsx`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/website/app/invitation/%5Bid%5D/page.tsx#L53)). The website sent the invitation id to Mixpanel ([main `mixpanel.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/website/lib/mixpanel.ts#L184-L200)). |
| **Now** | The first signed-in person other than the inviter to open the link claims it; everyone else gets 403. The nickname goes only to the inviter. The app accepts on open only for the verified link; a custom-scheme link, a stored invitation of unknown origin and the web build show Accept and Decline and tell the inviter nothing until the tap. A refused accept stops and shows the reason. The website ignores `?returning=1`. |
| **Why** | Ada sends Bob a link; it leaks, or a stranger's page opens `meetwithoutfear://invitation/<id>` on Bob's phone. On `main` the stranger could join Ada's session, or Bob's app could accept an invitation he never chose. The id itself sat in Mixpanel and request logs, where anyone with access could use it. |
| **Where** | [`controllers/invitations.ts`](../../backend/src/controllers/invitations.ts#L556-L584), [`app.invitation_claim`](../../backend/scripts/target-shape/trailer.sql#L397), [`invitationLinkOrigin.ts`](../../mobile/src/utils/invitationLinkOrigin.ts#L16-L53), [invitation screen](../../mobile/app/%28public%29/invitation/%5Bid%5D.tsx#L490-L500), [home screen](../../mobile/app/%28auth%29/%28tabs%29/index.tsx#L73-L122), [website page](../../website/app/invitation/%5Bid%5D/page.tsx#L82-L130) |

<details><summary>Detail: what "verified link" means exactly</summary>

From [`docs/backend/api/invitations.md`](../backend/api/invitations.md):

- **Verified link:** `https://meetwithoutfear.com/invitation/<id>` that the operating system routed to the app as a
  universal link (iOS) or App Link (Android), for the host the app is verified for. "Verified" is about the routing,
  not about where the user came from: any page or app can link to that URL, and on Android a page's `intent://` URI or
  another app can hand it to the app (opening it takes a tap). That is the same risk as a link shared by hand, which
  is accepted by design.
- **Anything else:** the custom scheme `meetwithoutfear://invitation/<id>` (any page or app can open it), another
  host, or no link (the web build, an in-app navigation). The screen asks with Accept and Decline and does not call
  `acknowledge` on open, so opening does not claim it and the inviter learns nothing until the user answers.
- **Signed out:** the invitation is kept for after sign-in with its origin (`{ id, origin }` in AsyncStorage). After
  sign-in the home screen accepts it with no tap only if the origin is the verified link. An entry stored by an older
  app version has no origin and counts as unverified.
- **Website:** a signed-in visitor is signed out first. The page keeps a session only when it comes back from the
  sign-in it offered for this invitation, recorded in a `localStorage` marker bound to the id for 30 minutes
  ([`invitation-sign-in-marker.ts`](../../website/lib/invitation-sign-in-marker.ts)).
- **The id is redacted** from Mixpanel (page URL, referrer, events) on the website and the app, from the backend
  request log ([`app.ts`](../../backend/src/app.ts#L89-L94)) and from Sentry events
  ([`redact-invitation.ts`](../../shared/src/utils/redact-invitation.ts#L24-L62)).
- Finding ids: M19, M20, CLI-4, CLI-8, API-9.

</details>

### Sign-out and devices

> Signing out now ends the session and clears the phone at once, without waiting for the server. On the server a push
> token belongs to one account and is used only while the sign-in that registered it is still active, so the next
> person on the phone does not get the previous person's notifications.

| | |
|---|---|
| **Before (main)** | One push token per user, any string ([main `contracts/auth.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/shared/src/contracts/auth.ts#L56)), never unregistered on sign-out. A forced sign-out (a 401) skipped clearing the cache and the realtime connection, and a pending invitation survived sign-out. |
| **Now** | One sign-out routine for every way a session ends. It starts the push-token unregister without waiting (fire-and-forget), clears the query cache, realtime, the pending invitation, delivered notifications and the badge, and ends the Clerk session. On the server a token has one holder, is bound to the Clerk sign-in session that registered it, and is used only if registered within 90 days and that session is still active. The app re-registers on returning to the foreground, at most every 12 hours. |
| **Why** | Ada signs out of the family tablet and her sister Cleo signs in. On `main` the tablet kept receiving Ada's notifications, which name Bob, under Cleo's account, and the tray still held Ada's. If Ada's sign-out request never reached the server (offline, app killed), nothing ever cleared her token. |
| **Where** | [`signOut.ts`](../../mobile/src/services/signOut.ts#L43-L72), [`push-session-gate.ts`](../../backend/src/services/push-session-gate.ts#L1-L36), [`app.claim_push_token`](../../backend/scripts/target-shape/trailer.sql#L1665-L1689), [re-register interval](../../mobile/src/services/notifications.ts#L44-L60) |

<details><summary>Detail: how the server decides whether a token is still good, and what a Clerk webhook would add</summary>

- `POST /auth/push-token` calls `app.claim_push_token`, which clears the token from any other account and records
  the Clerk session id (`sid`) of the verified token, never one from the request body
  ([`middleware/auth.ts`](../../backend/src/middleware/auth.ts#L395-L397)). `mwf_app` cannot write the token columns
  directly; clearing goes through `app.release_push_tokens`.
- Before each push, the worker keeps only tokens registered within 90 days whose Clerk session Clerk reports as
  active (`clerkClient.sessions.getSession`, cached 5 minutes, 2-second timeout)
  ([`deliverableTokens`](../../backend/src/services/push-session-gate.ts#L95-L121)).
- An ended session's token is cleared only while the device row still holds that token with that session, so a
  person who signed in again on the same phone keeps the new registration
  ([`user-settings.ts`](../../backend/src/services/user-settings.ts#L183-L198)).
- If Clerk cannot be asked, a cached answer up to 60 minutes old is used; with none, no push is sent (fail closed).
- So a sign-out that never reached our server still stops pushes within about 5 minutes, or up to 60 if Clerk is
  unreachable. Until then the phone can show a notification whose title names the partner
  ([section 7](#7-known-gaps)).
- No request waits on a push: the partner notifications and the invitation push start without being awaited.
- On the phone, sign-out drops a registration still in flight, so the next account registers its own token
  ([`notifications.ts`](../../mobile/src/services/notifications.ts#L72-L78)).
- **There is no Clerk webhook.** A `session.ended` webhook would clear the token at the moment of sign-out. It needs:
  an endpoint that verifies Clerk's Svix signature with a signing secret (a new `CLERK_WEBHOOK_SIGNING_SECRET` per
  environment), rejects unsigned or replayed deliveries, and clears tokens through `mwf_worker`'s clear-only grant;
  plus the endpoint registered in the Clerk dashboard. See [integrations.md](../architecture/integrations.md),
  "Webhooks & Callbacks". This is a decision for you ([section 10](#10-decisions-needed)).
- `DELETE /auth/push-token` with no body clears every device of the caller.
- Finding ids: M17, M18, AR-11, AR-13 (our labels).

</details>

### Activity status and live updates

> Events meant for one person now go only to that person's channel, and "Show activity status: off" now actually stops
> the partner from learning when you open the session. The backend and the app must ship together.

| | |
|---|---|
| **Before (main)** | Every event, including ones addressed to one partner, went out on the shared session channel; the other partner's app dropped it, but it had received it. Opening a session published a "viewed" event even with activity status off (only the timestamps were blanked). The Stage 0 topic draft went out with its text. |
| **Now** | An event addressed to one person goes to `meetwithoutfear:user:<id>`, which only that person can subscribe to. With activity status off, opening a session sends nothing. `context.updated` goes only to the monitoring stream. The topic-frame draft event carries no text and goes to its author only. |
| **Why** | Bob's phone received events about Ada's private Stage 2 progress; anyone inspecting the traffic (or the Ably tooling) could read them. With activity status off, Ada still could not open the session without Bob's app learning when. |
| **Where** | [`addresseeOf` and routing](../../backend/src/services/realtime.ts#L196-L258), [channel names](../../shared/src/dto/realtime.ts#L155-L165), [session viewed](../../backend/src/controllers/sessions.ts#L783-L805), [topic frame](../../backend/src/services/realtime.ts#L150-L188) |

**Ship backend and app together.** An app built from `main` listens only on the session channel. Against this backend
it misses the AI's reply event and falls back to its 2.5-second refetch after a sent message
([`UnifiedSessionScreen.tsx`](../../mobile/src/screens/UnifiedSessionScreen.tsx#L796-L813)), and other addressed
updates arrive only on the next refetch.

<details><summary>Detail: what activity-off does and does not cover</summary>

- Opening a session with activity off: no event at all ([`sessions.ts`](../../backend/src/controllers/sessions.ts#L783-L805)).
- Opening the shared tab with activity off: no presence event, but the partner still gets a content-free ping when
  the view changed a read receipt, because their "Seen" line depends on it
  ([`sessions.ts`](../../backend/src/controllers/sessions.ts#L881-L900)). The ping's arrival time tells them roughly
  when.
- **Not covered, and a decision for you:** Ably presence (the online dot) still enters the presence channel whatever
  the setting ([`useRealtime.ts`](../../mobile/src/hooks/useRealtime.ts#L565-L570),
  [token capability](../../backend/src/controllers/auth.ts#L207-L217)); and `GET /sessions/:id/state` still returns
  the partner's stage start and finish times. See [section 10](#10-decisions-needed).
- Realtime events carry no private content anywhere: a handler refetches the affected query.
- Finding ids: M3, API-4, CLI-6.

</details>

### Safety check and error reports

> The crisis check now runs on the chat people actually use and in Inner Thoughts, and logs nothing about a match.
> Sentry events from the backend and the app are rebuilt from allow-lists: no headers, bodies, query strings or user
> text. On `main` the backend sends the `Authorization` header and part of the request body with every error.

| | |
|---|---|
| **Before (main)** | The crisis check ran only on the non-streaming path, which only the invitation-message confirmation used ([main `sessions.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/sessions.ts#L1022), [main `ai-orchestrator.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/ai-orchestrator.ts#L174)); a typed chat message never got it. When it ran, it logged the severity, the categories and the first 100 characters of the message, at error level for an emergency ([main `crisis-detector.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/crisis-detector.ts#L145-L165)). |
| **Now** | The check runs on every streamed chat turn and in both Inner Thoughts calls, adding the crisis resources to the prompt when it matches. It writes no log line or Sentry event about a match, and logged context sizes are measured before the resources are added, so a match does not show as a jump. The token counts and cost kept per AI call still rise ([section 7](#7-known-gaps)). |
| **Why** | A person who writes about self-harm in the chat should get the resources; and which identified user disclosed self-harm or abuse, and when, must not sit in CloudWatch or with Sentry. |
| **Where** | [`crisis-detector.ts`](../../backend/src/services/crisis-detector.ts#L155-L183), [`stream-turn-context.ts`](../../backend/src/services/stream-turn-context.ts#L602), [`inner-work.ts`](../../backend/src/controllers/inner-work.ts#L782) |

**Sentry, and something to fix on `main` now.**

- On `main`, the backend runs `@sentry/node` 10.48 with a `beforeSend` that strips some `extra` keys and leaves
  `event.request` alone ([main `server.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/server.ts#L12-L47)).
- In that SDK version, every error event carries every request header (the `Authorization` bearer token included),
  cookies, the query string and up to 10 KB of the request body. The default `sendDefaultPii: false` removes only the
  IP headers. With tracing at 100%, every request's spans also carry its URL with the query string, the client
  address and the user agent; the app's text-to-speech request puts the words to speak in that query string.
- **If production has `SENTRY_DSN` set, this is happening today. It is worth fixing on `main` independently of this
  branch.**

**Here**

| Where | What reaches Sentry |
|---|---|
| Backend | each error event and transaction is rebuilt from allow-lists of fields, span attributes and breadcrumb data; the request keeps its method and URL only; every URL loses its query and fragment; no `user`, addresses, user agents, headers or cookies; invitation ids and knowledge-base topic tags are redacted ([`sentry-scrub.ts`](../../backend/src/lib/sentry-scrub.ts#L1-L20)) |
| App | query strings and fragments, client addresses, console breadcrumbs, name keys, invitation ids and topic tags are scrubbed from events, transactions and breadcrumbs; console breadcrumbs are off ([`sentryScrub.ts`](../../mobile/src/lib/sentryScrub.ts#L1-L10), [`_layout.tsx`](../../mobile/app/_layout.tsx#L23-L39)) |
| App console | the console lines that printed drafts, AI messages, meditation scripts, whole responses, an OAuth result, an email and an invitation URL now print ids, lengths and flags; a lint rule fails a console call that logs content-named values ([`.eslintrc.js`](../../mobile/.eslintrc.js#L1-L55)) |
| Backend logs and error messages | no model replies, user text or `JSON.parse` input: lengths and error classes only; a backstop replaces the quoted snippet in V8's parse errors in every log line and kept Sentry string ([`log-redact.ts`](../../backend/src/lib/log-redact.ts#L32-L48)); the model's dispatch tag (its own classification of what the user wrote) is never logged; Expo's error message, which quotes the push token, is replaced by its code |
| Paths | topic tags are redacted to the end of the path segment; invitation ids in request-log paths are redacted whatever their case |

The invitation and topic-tag rules are shared by backend and app
([`redact-invitation.ts`](../../shared/src/utils/redact-invitation.ts#L24-L62),
[`redact-topic-tag.ts`](../../shared/src/utils/redact-topic-tag.ts#L1-L19)). Touch breadcrumbs were not audited
for user text ([section 7](#7-known-gaps)).

<details><summary>Detail: how we established the Sentry behavior</summary>

By reading the installed SDK (the lockfile resolves `@sentry/node`, `@sentry/node-core` and `@sentry/core` 10.48.0 on
both `main` and this branch), not by sending a test event:

- `@sentry/core` `integrations/requestdata.js`: `DEFAULT_INCLUDE` has `cookies`, `data`, `headers`, `query_string`
  and `url` all `true`; only `ip` follows `sendDefaultPii`. With these defaults only the IP headers are removed; the
  `Cookie` header stays.
- `@sentry/core` `utils/request.js` `httpRequestToRequestData` copies every string header (`headersToDict`).
- `@sentry/node-core` `utils/captureRequestBody.js`: the default `maxRequestBodySize` `'medium'` keeps 10,000 bytes.
- `requestDataIntegration` and `httpIntegration` are default integrations in `@sentry/node` 10.

A forced error against a test DSN would confirm it; we have not done that, on `main` or here. The app's hooks also
scrub the native SDK's network breadcrumbs, which are merged into an event before `beforeSend`; a native crash report
is a separate path, see [section 10](#10-decisions-needed). Finding ids: M23, AR-1, AR-2, AR-3, AR-9,
AR-10.

</details>

### Tending

> Free text typed in a shared check-in stays the writer's private notes; the shared row keeps only the structured
> answers. A check-in is final once submitted.

| | |
|---|---|
| **Before (main)** | A check-in was upserted, so it could be rewritten after the fact. With no row-level security, nothing at the database kept one partner's notes from the other; only the screens did. |
| **Now** | "What happened", "did it help", reflections, the override note and need-outcome notes become the writer's own private notes; the shared row keeps the statuses and categories. "You have already checked in…" refuses a second check-in. Cadence is one of four values. |
| **Why** | Bob types a private note under a need in a check-in on a shared agreement. It belongs to Bob; Ada's login must not be able to read it, even if no screen shows it today. |
| **Where** | [`tending.service.ts`](../../backend/src/services/tending.service.ts#L1605-L1680), [final check-in](../../backend/src/services/tending.service.ts#L847), [check-in fallback](../../mobile/src/screens/TendingCheckinScreen.tsx#L168-L173) |

<details><summary>Detail: smaller Tending changes</summary>

- Each need outcome must name a shared need; the app's fallback (when the Stage 4 data is not loaded) now sends no
  need id rather than an agreement id, which the server refused with 400.
- Private notes are labeled "Entry note (Tending entry `<uuid>`)…", raw id included, and show up in the writer's
  next check-in. Functional, not pretty.
- "Start a new process" creates a session for the caller plus an invitation addressed to the partner.
- Tending events carry no content. Cadence: `ONCE`, `WEEKLY`, `MONTHLY`, `EVERY_COUPLE_MONTHS`.
- The job that opens due entries exists and is **not scheduled** ([section 7](#7-known-gaps)).
- Finding ids: M6, M34, PARC-1, PARC-2.

</details>

### Inner Thoughts and search (deferred)

> Semantic search is off: the three vector columns were dropped, so every search returns empty. The "Started a session
> with…" card renders again.

| What | Now |
|---|---|
| `GET /knowledge-base/search` | always `results: []` |
| Theme summaries | empty string; themes come from a count view |
| Related takeaways and automatic links in Inner Thoughts | none; manual links still work |
| Inner Thoughts summaries in partner-session prompts | none (cross-session search was already off on `main`) |
| Insights endpoints | a constant empty list |
| "Started a session with…" card | renders again, placed by `linkedAt` ([`innerThoughtsBranch.ts`](../../mobile/src/utils/innerThoughtsBranch.ts#L1-L10)) |

**Why:** embeddings are largely invertible, and they would have sat outside field encryption, against
"private until shared". The writers store nothing and the readers find nothing
([`embedding.ts`](../../backend/src/services/embedding.ts#L1-L20)). A rebuild (an encrypted per-row embedding compared
in the application) is deferred until the key design exists.

<details><summary>Detail: what this costs</summary>

The per-turn retrieval work in Inner Thoughts still runs and finds nothing; it should be removed or rebuilt. The
knowledge-base screens that call `/inner-thoughts/knowledge-base/*` hit routes that exist on neither `main` nor here
(not a regression). Finding ids: M32, M35, PAR-1, PAR-2, PAR-3.

</details>

### Monitoring dashboard

> The dashboard is closed unless an allow-list is set, and it shows structure, timing and cost, never prompts or
> transcripts.

| | |
|---|---|
| **Before (main)** | With no allow-list set, any valid Clerk token passed ([main `brain.ts`](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/routes/brain.ts#L60-L80)); the prompt view returned the system prompt and messages ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/routes/brain.ts#L718-L752)). |
| **Now** | No allow-list: 403 for everyone ([`brain.ts`](../../backend/src/routes/brain.ts#L49-L106)). The routes read through `mwf_ops`, which has no grant on any content column ([`brain.ts`](../../backend/src/routes/brain.ts#L28)). The prompt view returns tokens, cost and timing ([`brain.ts`](../../backend/src/routes/brain.ts#L857)). |
| **Why** | On `main`, any signed-in user could read every user's email, session graph and mood timing, and the content of other people's conversations. |
| **Where** | [`routes/brain.ts`](../../backend/src/routes/brain.ts) |

### Smaller differences

> Behavior changes you may notice while testing, each with its reason in a few words.

| Area | `main` | Now | Why | Where |
|---|---|---|---|---|
| Stage 4 choice | no version sent | the version of the card the person tapped; 409 if the proposal changed since | a choice must be on the text the person saw | [`useStages.ts`](../../mobile/src/hooks/useStages.ts#L2187) |
| Inner Thoughts "Started a session with…" card | rendered | rendered again (it never rendered earlier on this branch) | placed by `linkedAt`; no branching message is stored | [`inner-work.ts`](../../backend/src/controllers/inner-work.ts#L106-L107) |
| Stage 2 refinement prompt | got the partner's "not quite" feedback | gets it again, labeled as partner text | the AI needs it; it is the partner's words, so it is quoted | [`stream-turn-context.ts`](../../backend/src/services/stream-turn-context.ts#L502-L521) |
| `POST /sessions` with `forceCreate` | made a second live session | ends the pair's live session first | one live session per pair | [`invitations.ts`](../../backend/src/controllers/invitations.ts#L411-L424) |
| `PATCH /auth/me/mood` | stored the mood | validates and echoes; readings go through `POST /sessions/:id/emotions` | one place for mood readings | [`auth.ts`](../../backend/src/controllers/auth.ts#L473-L497) |
| Unread badge | session `updatedAt` after last view | a message in your own conversation after last view | "partner joined" no longer badges | |
| `analyzing` in `GET /empathy/status` | true while analyzing | always `false` | the status no longer exists | [`empathy-status.ts`](../../backend/src/services/empathy-status.ts#L182) |
| Partner text in prompts | raw, as assistant-role turns | labeled and quoted, never the assistant role | a partner's message could instruct the other's AI | [`input-sanitizer.ts`](../../backend/src/services/input-sanitizer.ts#L67) |
| Voice WebSocket `/realtime` | 100 MiB frames before auth | 64 KiB | one request could exhaust memory | [`realtime-transcription.ts`](../../backend/src/services/realtime-transcription.ts#L50) |
| Ids | CUID | UUID (v7 for new rows); message id `<conversationId>:<seq>` | database-minted, ordered ids | [section 4](#4-api-changes-for-client-developers) |
| `prisma migrate dev` | used | removed from scripts and docs | the schema is hand-written SQL | [section 5](#changing-the-schema) |
| A failed Decline on the home screen | showed the accept error ("Could not accept…") | "Could not decline…" | the message named the wrong action | [`useInvitation.ts`](../../mobile/src/hooks/useInvitation.ts#L69-L85) |

## 4. API changes for client developers

> 12 routes were removed (two of them renamed), 9 added, and several shapes and status codes changed. The three changes
> most likely to break a client: ids are UUIDs, several requests gained required fields, and addressed realtime events
> moved to the user channel.

**The three most breaking**

1. **Every id is a UUID** (v7 for new rows). A stored or fixture CUID fails validation or answers 404; a malformed id
   answers 404 `Resource not found`, not 500. Message ids are `<conversationId>:<seq>`: treat them as opaque
   ([`message-id.ts`](../../shared/src/utils/message-id.ts#L18-L29)).
2. **New required fields.** Stage 4 selections need `expectedVersion` (the card's `version`; 409 when it changed).
   `POST /needs/consent` needs `sharedTexts` from `POST /needs/share-preview`. `POST /empathy/consent` needs
   `consent: true`; `false` is a 400.
3. **Realtime.** Addressed events (`forUserId`) arrive on `meetwithoutfear:user:<id>`, not the session channel, and no
   event carries private content: refetch on the event. The session channel is subscribe-only; publish typing on the
   new `meetwithoutfear:typing:<sessionId>` channel.

<details><summary>Detail: routes removed, added and renamed</summary>

Counted from every `router.<verb>(` in `backend/src/routes/*.ts` on both refs: 220 on `main`, 217 here, 208 identical.
A removed route now answers 404.

| Removed | Instead |
|---|---|
| `POST /sessions/:id/strategies` | Stage 4 chat or sub-chat; proposals start as private drafts |
| `POST /sessions/:id/strategies/suggest` | none (no client used it) |
| `POST /sessions/:id/stage4/proposals/suggest` | none (no screen used it) |
| `POST /sessions/:id/strategies/rank`, `/strategies/ready` | per-proposal willingness |
| `GET /sessions/:id/strategies/overlap` | `GET /sessions/:id/stage4` coverage |
| `POST /sessions/:id/agreements`, `/agreements/:agreementId/confirm` | an agreement forms only at `POST /stage4/close` |
| `POST /sessions/:id/stage4/unshare-selections` | choosing again replaces a stance; a shared stance is never pulled back |
| `PATCH /relationships/:relationshipId/nickname` | renamed: `PATCH /contacts/:userId/nickname` (the other user's id; 404 unless you share a session) |
| `POST /sessions/:id/share-tab-viewed` | renamed: `POST /sessions/:id/shared-context-viewed`, body `{ messageId }` |
| `POST /sessions/:id/consent/decide` | none: every consent row is written already decided, so it had nothing to decide; needs are shared only through `POST /needs/consent` |

| Added | What it does |
|---|---|
| `POST /sessions/:id/stage4/proposals/:proposalId/share` (alias `/stage4/commitments/:proposalId/share`) | the creator shares one draft; never undone |
| `POST /sessions/:id/stage4/proposals/:proposalId/remove`, `/restore` | creator only (403 otherwise); 400 once converted to an agreement |
| `POST /sessions/:id/needs/share-preview` | the text each need would be shared as; writes nothing; 5 per minute per user |
| `DELETE /sessions/:id/empathy/draft` | sets the Stage 2 draft aside; 409 after a submitted round |
| `POST /sessions/:id/empathy/draft/edit-first` | "Edit first" on a draft written before the partner joined; 202 while the AI opener is generated |

</details>

<details><summary>Detail: changed shapes and status codes</summary>

| Route or area | `main` | Now |
|---|---|---|
| Error statuses | — | 413 / 415 from the body parser; constraint violations 400 (check, not null) or 409 (unique, foreign key) with `details.constraint` ([`errors.ts`](../../backend/src/middleware/errors.ts#L132-L133)) |
| First sign-in | — | 403 `EMAIL_NOT_VERIFIED`, 403 `EMAIL_NOT_ACCEPTED`, 409 `ACCOUNT_LINK_CONFLICT` ([`errors.ts`](../../backend/src/middleware/errors.ts#L44-L66)) |
| `GET /invitations/:id` | `name` for anyone | `name` only for the inviter; new `addressed`, `claimedByYou`; 403 once someone else claimed it |
| Invitation accept, decline, acknowledge | any non-inviter | 403 for anyone but the claimer; 409 if the pair already has a live session or the session is full |
| Reconciler routes | 404 for non-members | 404 if the session does not exist, 403 if you are not in it |
| `POST /reconciler/run`, `GET /reconciler/status` | both directions' analysis | flags only |
| `GET /empathy/status` | `analyzing`, `myReconcilerResult` | `analyzing` always `false`; `myReconcilerResult` always `null` |
| `POST /consent/revoke` | `{ revoked, revokedAt }` | adds `alreadyDelivered` |
| `POST /reconciler/refinement/finalize` | `offerId`, `content` required | `offerId` a UUID, `content` trimmed and 1 to 2,000 characters; 400 otherwise |
| Share suggestion respond endpoints | — | optional `shownSuggestionSha256` (64 lowercase hex); 409 when the suggestion changed |
| Stage 4 selections | `{ decision, note? }` | `expectedVersion` required ([`strategy.ts`](../../shared/src/dto/strategy.ts#L706-L725)) |
| `GET /sessions/:id/stage4` | everyone's proposals and selections | cards add `isShared`, `canShare`, `canRemove`, `origin`, `version`; coverage rows split into `hasProposal`, `onlyMyDrafts`, `iAmWilling`, `partnerWilling` ([`strategy.ts`](../../shared/src/dto/strategy.ts#L200-L243)) |
| `POST /stage4/close` | client could send `summary` | server writes the summary; double close 409 |
| Stage 4 stream `captureSummary` | `selectionCaptured`, `closureSignalCaptured`, `autoClosed` | `closureSuggested` only ([`stream.ts`](../../shared/src/contracts/stream.ts#L73-L81)) |
| `GET /sessions/:id/strategies` | the pool | the caller's own proposals; ranking flags constant `false` |
| `GET /sessions/:id/messages` | `before`, `after` timestamps | `beforeSeq`, `afterSeq` integers ([`messages.ts`](../../shared/src/validation/messages.ts#L31-L32)); old keys are ignored, not refused |
| `POST /sessions/:id/viewed` | `lastSeenChatItemId` | `lastSeenSeq` |
| Progress and state | `gatesSatisfied`, top-level milestones | `myProgress.milestones` (key to time), `partnerProgress.milestones` (reduced set); blocked advance returns `unreachedMilestones` |
| Session DTOs | `relationshipId`, `relationship` | removed: key by session id and partner user id |
| `GET /sessions` | `{ items, cursor, hasMore }` | adds `pendingInvitations[]` on the first page |
| `POST /sessions` `personId` | any user id | 404 unless you share a session with them; `forceCreate` ends the live session and returns `endedSessionId` |
| `POST /auth/push-token` | any string, one per user | an Expo token only, one holder, per device |
| `DELETE /auth/push-token` | clears the one token | body `{ pushToken }` clears that device; no body clears every device |
| `PATCH /auth/me/mood` | stored | validates and echoes only |
| Names (`PATCH /auth/me`, nickname, `inviteName`) | any string | one line; a newline is 400 |
| `POST /tending/checkin` | free-text cadence, any ids | cadence one of four; ids UUIDv7; a second check-in on an entry is refused |
| `GET /knowledge-base/search`, `/themes` | vector search; summaries | `results: []`; `summary: ''` |
| `GET /auth/ably-token` | session channel subscribe and publish | session subscribe only; typing channel subscribe and publish ([`auth.ts`](../../backend/src/controllers/auth.ts#L207-L217)) |

</details>

<details><summary>Detail: realtime events</summary>

| Event | `main` | Now |
|---|---|---|
| Any event with `forUserId` | session channel | the addressee's user channel only |
| `agreement.proposed`, `agreement.confirmed` | sent | removed |
| `session.strategies_updated` | carried operation counts and flags | `stage`, `submittedBy`, `updatedBy`, `change` only |
| `message.ai_response` | carried the full message and a proposed empathy statement | `messageId` and flags; refetch the conversation |
| `partner.session_viewed`, `partner.share_tab_viewed` | carried both partners' empathy statuses | presence fields only; not sent with activity status off |
| `context.updated` | session channel | monitoring stream only |
| `session.topic_frame_updated` | draft text on the session channel | no text, author's channel only |
| Typing | session channel | `meetwithoutfear:typing:<sessionId>`, the only channel a client may publish on |

</details>

## 5. Data layer design

> One rule: everything a person writes is private until they share it, and Postgres enforces it with forced row-level
> security, per-party logins and definer functions. The application cannot get around a refusal by using a broader
> login, because each login can do only its own job.

**The runtime logins** (created by [`infra/aws/roles.sql`](../../infra/aws/roles.sql); clients in
[`prisma.ts`](../../backend/src/lib/prisma.ts#L120-L181))

| Login | Client | Does |
|---|---|---|
| `mwf_app` | `prisma` | the request path; reads and writes the caller's own rows; cross-party changes only through `app.*` definer functions |
| `mwf_ai` | `getAiPrisma()` | the AI pipeline and reconciler, scoped to one session |
| `mwf_worker` | `getWorkerPrisma()` | background jobs, pushes, the Stage 4 closure, scoped to one session |
| `mwf_auth` | `getAuthPrisma()` | resolves a Clerk subject to a user id, nothing else |
| `mwf_ops` | `getOpsPrisma()` | the monitoring dashboard, `SELECT` on non-content columns only |

Plus `mwf_migrator` (owns the schema, runs migrations, never a runtime client) and `mwf_definer` (cannot log in; owns
every definer function). The API refuses to start on a login that is a superuser, has `BYPASSRLS` or owns objects.

**How identity reaches the database**

1. `requireAuth` verifies the Clerk token and resolves the user id through `mwf_auth`
   ([`auth.ts`](../../backend/src/middleware/auth.ts#L116)), then stores it in the request context
   ([`auth.ts`](../../backend/src/middleware/auth.ts#L395)).
2. Every statement runs in a transaction whose first statement is
   `set_config('app.current_user_id', $1, true)`, which is transaction-local, so a pooled connection never carries one
   request's identity into another's ([`prisma-identity.ts`](../../backend/src/lib/prisma-identity.ts#L68-L92)).
3. Policies call `app.current_user_id()`, which returns NULL when nothing is bound, so every policy then matches
   nothing ([`preamble.sql`](../../backend/scripts/target-shape/preamble.sql#L66-L68)). AI and worker code runs inside
   `withSessionScope(sessionId, fn)` ([`request-context.ts`](../../backend/src/lib/request-context.ts#L159)).

<details><summary>Detail: the policy that keeps a partner's needs hidden</summary>

```sql
CREATE POLICY app_select ON need_share FOR SELECT TO app_access
  USING (user_id = (SELECT app.current_user_id())
         OR (revoked_at IS NULL AND app.is_member(session_id) AND app.has_shared_needs(session_id)));
```

[`trailer.sql` L4117–L4119](../../backend/scripts/target-shape/trailer.sql#L4117-L4119). Your own shares, live or
revoked; a co-participant's live shares only while you have a live share of your own in that session. Every reader
(the comparison, `GET /stage4`, the coverage views, the AI context) goes through it, so they cannot disagree.

**Known limit.** The identity is set by the same login the policies constrain. A SQL injection on `mwf_app` could
bind another user's id. Closing that needs a signed identity the database verifies; it is deferred
([section 7](#7-known-gaps)).

</details>

### One cross-party write, end to end

> Ada shares one of her Stage 4 drafts with Bob. Ada's login cannot write the `shared_at` column; only the definer
> function can, and it checks that Ada is the creator.

1. The app calls `POST /sessions/:id/stage4/proposals/:proposalId/share`
   ([`routes/stage4.ts`](../../backend/src/routes/stage4.ts#L77-L82)).
2. The handler answers 404 or 400 early for a proposal that is not Ada's or was removed, then calls the store
   ([`controllers/stage4.ts`](../../backend/src/controllers/stage4.ts#L483-L494)).
3. The store runs one statement as `mwf_app`, with Ada's id bound
   ([`stage4-store.ts`](../../backend/src/services/stage4-store.ts#L649-L653)):
   `SELECT app.proposal_share($1::uuid)`.
4. The definer function authorizes from the bound identity, never from an argument
   ([`trailer.sql`](../../backend/scripts/target-shape/trailer.sql#L2107-L2137)):

```sql
v_me uuid := app.current_user_id();
…
SELECT p.session_id, p.created_by_user_id, p.kind, p.status INTO v_session, v_creator, v_kind, v_status
FROM public.proposal p WHERE p.id = proposal_share.proposal FOR NO KEY UPDATE;
IF v_session IS NULL OR v_me IS NULL OR NOT pg_catalog.pg_has_role(session_user, 'app_access', 'USAGE')
   OR v_creator IS DISTINCT FROM v_me OR NOT app.is_current_member(v_session) THEN
  RAISE EXCEPTION 'proposal not found' USING ERRCODE = 'P0002';
END IF;
…
UPDATE public.proposal p SET shared_at = clock_timestamp()
WHERE p.id = proposal_share.proposal AND p.shared_at IS NULL;
```

5. Bob's next read of `GET /stage4` returns the proposal because the `proposal` select policy allows "own, or
   `shared_at IS NOT NULL`" ([`trailer.sql`](../../backend/scripts/target-shape/trailer.sql#L4164-L4166)). Bob gets a
   content-free `session.strategies_updated` event and refetches.

The same shape covers `app.need_share`, `app.empathy_set_status`, `app.deliver_message`, `app.invitation_claim` and
`app.claim_push_token`. Each is owned by `mwf_definer`, has its `search_path` pinned, and is executable only by the
logins that need it.

### Changing the schema

> The schema is hand-written SQL in `backend/scripts/target-shape/`, and the one migration is generated from it.
> Never run `prisma migrate dev` or `prisma db push`.

1. Edit `tables.sql` (types, tables, column grants) or `trailer.sql` (functions, triggers, roles, policies), and
   mirror tables in `backend/prisma/schema.prisma` by hand.
2. From `backend/`: `npx tsx scripts/gen-target-migration.ts`, then the same with `--check`.
3. `bash scripts/target-shape/rebuild-shared-dbs.sh <repo-root> <outdir>` rebuilds the dev, test, e2e and shadow
   databases and the golden templates. **It destroys their data.**
4. Commit the regenerated migration and fixtures; explain any golden diff beyond ids and timestamps.
5. `bash scripts/target-shape/run-baseline.sh <name>` proves the baseline builds and passes its SQL caller tests.

There are no incremental migrations yet: a schema change regenerates the baseline, which works only because every
database starts empty. That must change before production holds data ([section 7](#7-known-gaps)).

<details><summary>Detail: checklist for a new table</summary>

- `ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY` (an assertion in `trailer.sql` refuses a table without it).
- A policy per login and command that needs it; nothing for the others.
- Column-level grants per login, least privilege, next to the table in `tables.sql`.
- `COMMENT ON` the table and every column.
- One test of each refusal, in a `*.target.test.ts` that runs as the real login
  (see [`rls-cross-user.target.test.ts`](../../backend/src/services/__tests__/rls-cross-user.target.test.ts)).
- A cross-party write goes through a definer function that authorizes from `app.current_user_id()`.
- Encrypted columns use the `ciphertext` / `ciphertext_list` types; do not compare them in SQL.
- The policy catalog: [rls-policies.md](../backend/security/rls-policies.md). Style: idiomatic Postgres, unquoted
  snake_case, inline keys, strong types (repo `CLAUDE.md`).

</details>

## 6. Test suites

> Four kinds of tests: unit tests with no database, database tests that run as the real logins, recorded scenario
> tests that prove what each party can read, and browser tests. All pass under Node 26; CI that runs them is written
> and has never run upstream.

| Kind | Proves | Run | Time (this Mac) |
|---|---|---|---|
| `fast` (backend, plus `shared` and `mobile` suites) | logic, with no database | `npm run test` | about 20 s |
| `db`: `*.target.test.ts`, `*.pg.test.ts` | policies, grants and definer functions refuse what they should, as `mwf_app` / `mwf_ai` / `mwf_worker` / `mwf_auth` | `npm run test:db --workspace=backend` | about 90 s on 2 workers |
| `golden`: `*.golden.test.ts` | a whole scenario's reads, recorded from the statement log, show each party only what they may see | `npm run test:golden --workspace=backend` | about 4.5 min, serial |
| Browser (Playwright) | the web build end to end, mocked AI, test sign-in, **no Ably** | `npm run test:e2e` (smoke), `npm run test:e2e:full` | 1.7 min smoke; about 24 min full |

Current numbers: see the table in [section 1](#1-summary-and-status). Before a merge we run
`npm run test:premerge --workspace=backend` (fast, db and the seven privacy goldens). The `db`, `golden` and browser
suites are heavy: run one at a time.

**CI.** [`ci.yml`](../../.github/workflows/ci.yml#L1-L16) runs type checks, shared and mobile tests, then builds a
Postgres 18 container, creates the roles, proves the baseline, builds the golden templates and runs the whole backend
suite. It has **never run**, because Actions is disabled on our fork. It runs no browser test and no lint. Its branch
lists already include `alpha`.

<details><summary>Detail: what the tests do not cover</summary>

- Realtime delivery with a real Ably key: unit tests only.
- The native mobile app on a real device. Push registration, biometrics and
  Clerk sign-in are not reachable on a simulator in test mode.
- A person with real Clerk, Ably and AI keys walking both sides of a session.
- A contract test between backend responses and the mobile app: none. The shared response schemas are not parsed in
  the HTTP-level tests.
- The invitee's accept and decline journey through the real invitation page in a browser: no spec; the website has no
  tests.
- Rate limiting: every HTTP-level test runs with the limiter skipped.
- Timings come from [testing.md](../architecture/testing.md) (measured 2026-11-17); details of each project are there.

</details>

## 7. Known gaps

> What is not done, in three groups: before a beta with real users, before production, and features we deferred on
> purpose. None of these block an alpha on a separate, empty database.

**Before a beta**

| What | Risk | Needs |
|---|---|---|
| Encryption at rest with real keys | without `FIELD_ENCRYPTION_KEY`, content is stored as plaintext, as on `main`; the `ciphertext` type also accepts plaintext; deleting an account cannot "shred" a key under one global key | key management (KMS) and the per-user and per-session key design |
| Scheduled jobs | Tending entries never open, reminders never fire, retention never runs | a timer for `open-due-tending-entries` every 5 minutes as `mwf_worker`; retention daily, **but only after the next row is fixed** |
| Retention and deletion rules | the sweep handles only active sessions, one refused transition aborts the whole run, it now also ends paused sessions; one participant can archive a finished session and the purge then deletes both parties' content; anonymizing an account leaves some of the leaver's unshared rows | per-candidate error handling, per-participant archive, a walk that deletes those rows, and a test that seeds every table |
| A green CI run | nothing has run in GitHub Actions | Actions enabled upstream (`ci.yml` already lists `alpha`) |
| The AI login is scoped by session, not by person | acting for Ada, AI code could read Bob's messages; the separation inside the AI path is application code | per-person policies and a narrow reconciler reader |
| Milestones and status changes checked in code only | a participant can assert some session-wide milestones for the partner, rewrite a delivered share offer, or resolve a session without an agreement, through direct SQL | checks inside the definer functions and a transition trigger |
| Notification preferences | stored and never read when sending | read them on the send path |
| Content in logs | swept: no model replies, user text, topic text, `JSON.parse` input or dispatch tags in backend logs or error messages, and app console lines are linted; the backend has no lint rule, so a new log line can regress | a backend lint rule like the app's; review new log lines |
| Rate limiting | the global limit runs before sign-in, so it is per address; about a dozen AI-backed routes have no limiter of their own | mount after authentication; set `trust proxy` in source |
| Dependency advisories | `npm audit` reports no critical findings; 37 high remain, nearly all in build, test and docs-site tooling. The backend is on zod 3, and a memory-exhaustion advisory ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)) is fixed only in zod 4; request bodies are capped at 100 kB, which bounds it. The root `package.json` overrides `tinypool`, `websocket-driver` and `tar` for the docs site, because their parent packages have no fixed release | move the backend to zod 4; remove each override when Docusaurus and the Vercel CLI release fixes |
| Mobile handling of a revoked consent | the server sends `partner.consent_revoked`; the app ignores it | a handler and the re-consent path |
| Sign-in token checks | Clerk tokens are verified without `authorizedParties`; the dashboard's email allow-list trusts an `email` claim in the token | pass `authorizedParties`; allow the dashboard by user id |
| Stage 4 sub-chat | its routes skip the stage and closure check that the other Stage 4 routes make | the same check as the rest of Stage 4 |
| AI telemetry attribution | a prompt that quotes the partner is recorded as the caller's own, so it survives the partner's account deletion | record whose content a prompt holds |
| Text to speech in the URL | the app sends the words to speak in the query string of `GET /tts`, on native and web ([`useSpeech.ts`](../../mobile/src/hooks/useSpeech.ts#L189-L198), [`useSpeech.web.ts`](../../mobile/src/hooks/useSpeech.web.ts#L100-L116)); proxies and access logs can keep it | POST the text, get a short-lived id, then GET the audio by id (the native download call cannot send a body) |
| Touch breadcrumbs | the app's touch breadcrumbs were not audited for user text | audit, or turn them off |
| Signed-out phone | after a sign-out that never reached the server, the phone can get pushes for up to 5 minutes (60 if Clerk is unreachable), and the lock-screen title names the partner | the Clerk webhook ([decision 8](#10-decisions-needed)); generic titles |
| Activity status off | Ably presence and the partner's stage times ignore it | [decisions 1 and 2](#10-decisions-needed) |
| Tending privacy | which check-in text stays private is decided in application code; the database does not check it | a check in the check-in function |
| Crisis check coverage | it runs on the session chat and Inner Thoughts only, not on the other free-text AI chats (for example the Stage 2 refinement chat and the Stage 4 sub-chat) | a product decision on where it belongs |
| AI call telemetry | `brain_activity` cost and token counts rise on a crisis match, and its metadata stores the dispatch kind (for example a safety concern); both are readable by the dashboard login | record them without the crisis block; drop or coarsen the kind |
| Sentry `extra` and `tags` | the scrubbers remove listed keys from these maps but do not keep only listed keys; nothing puts user text there today | an allow-list for them too |
| App hangs | iOS app hangs and Android ANRs, like native crashes, are reported by the native SDK and skip the JavaScript scrubber | Sentry's server-side scrubbing and IP settings, which upstream controls |
| Prisma errors outside production | with `NODE_ENV` other than `production`, Prisma validation errors print the query arguments | keep logs of non-production hosts private, or set the error format |
| Topic tags in app free text | in the app's scrubber, a raw, unencoded topic tag with spaces inside a free-text message keeps the words after the first space | end the tag only at `/`, `?` or `#`, as the shared helper does |
| Small leftovers | the respond routes' `refinedContent` has no maximum length; `useConsentDecide` in [`useConsent.ts`](../../mobile/src/hooks/useConsent.ts#L128-L131) calls the removed `POST /consent/decide` and is unused | a length bound; delete the hook |

**Before production**

| What | Risk | Needs |
|---|---|---|
| The cutover | production runs the old schema; this code refuses it | the empty-database cutover ([section 8](#8-path-to-production)), rehearsed on a restored copy |
| Incremental migrations | a second migration cannot ship today; the generator's check forbids it | a design for schema changes once production holds data |
| Connection pools | the role pools can open 44–54 connections against 32 usable; no login has a connection limit | size pools; per-role limits |
| Deploy preflight | `deploy.sh` can pass a configuration the API then refuses at start, so a deploy can migrate and crash-loop | make the preflight check what start-up checks |
| Retried stream turn | a turn that fails after the model answered is reported retryable; a retry duplicates the message and reply | an idempotency key per turn |
| Backups | plain dumps, in the same bucket as the server configuration and the operator key | client-side encryption, a separate bucket |
| Workflow pinning | Actions pinned by tag; three deploy jobs install `vercel@latest` with the token in scope | pin by commit and version |
| Sentry and access logs on the alpha host | whether the alpha sets a Sentry DSN, and whether the host or proxy writes access logs, which would hold the text-to-speech words from the URL | [decisions 11 and 12](#10-decisions-needed) |
| Tests | stale golden templates are used silently; no backend-to-mobile contract test; no browser test of the invitee journey; seven definer functions without a direct test; rate limiting untested; some handler-level suites were deleted | see [section 6](#6-test-suites) |

**Deferred features**

| What | State |
|---|---|
| Semantic search | off; see [Inner Thoughts and search](#inner-thoughts-and-search-deferred) |
| Signed database identity | deferred; today the request login sets its own identity |
| Clinician access | a reserved login with no grants; the consent model is undecided |
| Re-issuing an expired or declined invitation | no route |

<details><summary>Detail: finding ids for these rows</summary>

For cross-reference with our audit notes.

- **Still open:** M4 (AI login scope), M8–M10 (milestones, share offers, session status), M11 (identity set by the
  constrained login), M13–M15 (anonymization and retention), M16 (encryption fails open), M21 (notification
  preferences), M22 (content in logs, partly fixed), M24 (rate limiting), M25 (pools), M26 (preflight), M27
  (migrations), M28 (retry idempotency), M29 (backups), M31 (workflow pinning), M35 (semantic search losses), M36–M41
  (tests), M42 (CI).
- The rows after "Mobile handling of a revoked consent" come from later audits, not from the medium list.
- **Fixed on this branch:** M1–M3, M5–M7, M12, M17–M20, M23, M30, M32–M34, M43, M44, and the eight high findings
  H1–H8.

</details>

## 8. Path to production

> Do not merge to `main` until the cutover. We propose: an `alpha` branch upstream, the pull request retargeted from
> `main` to it, testing against a separate empty database, then the empty-database cutover already written down in the
> migration plan. Production data is not carried over.

| Step | What | Who |
|---|---|---|
| 1 | Create `alpha` from `main` upstream; enable Actions (`ci.yml` already lists `alpha`) | upstream maintainers |
| 2 | Change the pull request's base from `main` to `alpha` (it was opened against `main` so it did not have to wait); get a green CI run | upstream maintainers, with our help |
| 3 | Stand up a separate database (Postgres 18, the roles from `roles.sql`, the baseline) and an API pointed at it, with real Clerk, Ably and Bedrock keys; build the app against it | upstream (AWS and keys); we can pair |
| 4 | Test with people: both sides of a session, invitations, sign-out on shared devices | everyone |
| 5 | Before beta: real encryption keys, the scheduled jobs (retention only after its fixes), a green CI run, a cutover rehearsal on a restored copy of production | upstream operators, us for the code |
| 6 | Cutover: freeze `main`, back up, stop the API, drop the old schema, deploy the baseline, merge to `main` (which deploys), smoke test, then the mobile over-the-air update | upstream operators |

<details><summary>Detail: the cutover sequence and what production needs first</summary>

- The sequence and its rollback are in
  [schema-migration-plan-2026-10.md, section 6](../backend/data-model/schema-migration-plan-2026-10.md). The baseline
  refuses a database with the old tables, so `drop-old-objects.sql` runs first; it refuses unless the database is on
  its allow-list and still has the old shape.
- Production today has `mwf_app` owning the database. This branch's `deploy.sh` preflight refuses that by design, so the
  ownership, TLS and per-role access steps in [`infra/aws/README.md`](../../infra/aws/README.md#L61-L95) are part of
  the cutover.
- Rehearsal locally: `run-baseline.sh --cutover <name>` runs the drop and the baseline on a database built from the
  old history. A rehearsal on a restored copy of production needs operator AWS access, which we do not have.
- The mobile app and backend must ship together: Stage 4 selections require `expectedVersion`, and addressed events
  moved channels (an old app degrades to refetching).
- Upstream has only test accounts, so dropping the data loses nothing a user needs. If that is not true any more,
  stop and tell us.

</details>

## 9. Review recommendations

> Do not read the diff. Read five files to understand the model, run one refusal test to see it hold, then check
> any claim in this guide by following its link.

**Five files, in order**

1. [repo `CLAUDE.md`](../../CLAUDE.md): the rules in one page.
2. [rls-policies.md](../backend/security/rls-policies.md): every policy, explained by table.
3. [`prisma-identity.ts`](../../backend/src/lib/prisma-identity.ts) and [`prisma.ts`](../../backend/src/lib/prisma.ts):
   how identity is bound and which login does what.
4. [`trailer.sql`](../../backend/scripts/target-shape/trailer.sql): read `app.proposal_share` (line 2107) and the
   policies of one table you know, such as `message` (line 4075).
5. [`controllers/stage4.ts`](../../backend/src/controllers/stage4.ts) with
   [`stage4-store.ts`](../../backend/src/services/stage4-store.ts): a typical handler on top of all this.

**Tests that show the privacy rules**

- The seven recorded scenarios in `test:golden:premerge`, for example
  [`needs-hidden-until-shared.golden.test.ts`](../../backend/src/testing/golden/__tests__/needs-hidden-until-shared.golden.test.ts).
- [`rls-cross-user.target.test.ts`](../../backend/src/services/__tests__/rls-cross-user.target.test.ts) and
  [`app-grants.target.test.ts`](../../backend/src/services/__tests__/app-grants.target.test.ts) (a snapshot of every
  grant).
- [`consent-arc.target.test.ts`](../../backend/src/services/__tests__/consent-arc.target.test.ts),
  [`needs-share.target.test.ts`](../../backend/src/services/__tests__/needs-share.target.test.ts),
  [`stage4-private-drafts.target.test.ts`](../../backend/src/services/__tests__/stage4-private-drafts.target.test.ts).

**Worked example: check that Ada cannot read Bob's needs before sharing hers**

With Postgres running, the roles created and the golden templates built ([section 2](#2-running-the-branch)):

```bash
cd backend
npm run test:db -- needs-share.target -t "holds none of Bob"
```

- The test reads `v_need_shared` as `mwf_app` with Ada's identity bound, after Bob has shared, and expects nothing
  ([`needs-share.target.test.ts`](../../backend/src/services/__tests__/needs-share.target.test.ts#L144-L153)).
- To see it fail: delete `AND app.has_shared_needs(session_id)` from the `need_share` policy in `trailer.sql`,
  regenerate (`npx tsx scripts/gen-target-migration.ts`), rebuild (`rebuild-shared-dbs.sh`), and run it again.
- Put the policy back, regenerate, and rebuild once more.

## 10. Decisions needed

> Open product and operations questions that we did not want to decide for you. Each has the options and what we
> would pick.

| # | Question | Options | We recommend |
|---|---|---|---|
| 1 | The online dot (Ably presence) ignores "Show activity status: off". Should it? | (a) leave it; (b) grant only `subscribe` on the presence channel when the setting is off, and skip `presence.enter` in the app | (b): the server is the enforcing layer; a token minted before the change keeps the old grant until refreshed |
| 2 | The server returns the partner's stage start and finish times when their activity is hidden | (a) leave; (b) null them when hidden | (b) |
| 3 | A native crash report is sent by the native SDK, outside our JavaScript hooks, and may carry URLs (invitation links, text-to-speech queries) in its network breadcrumbs | (a) accept; (b) turn native network breadcrumbs off; (c) a native-side scrubber | (b) |
| 4 | `refinement/finalize` shares the text the client sends. Accept only text the server has seen? | (a) leave (the sharer's own words); (b) require a server-issued fingerprint of the text shown | (b) before beta |
| 5 | Two invitation accepts at the same moment: one gets 400 "not ready" | (a) leave; (b) answer 409 | (b): it is a conflict |
| 6 | Quote the topic frame to the AI as the inviter's text? | (a) leave it unlabeled; (b) quote it as partner text for the invitee's AI | (b): it is the inviter's words |
| 7 | Push tokens are used for 90 days after the last registration | 30, 90 or 180 days | 90 |
| 8 | Add a Clerk `session.ended` webhook? | (a) no, rely on the 5-minute check (60 minutes when Clerk is unreachable); (b) yes ([what it needs](#sign-out-and-devices)) | (b) before beta |
| 9 | Remove the `/realtime` voice WebSocket? It has no client (the app talks to AssemblyAI directly) | (a) keep; (b) remove | (b) |
| 10 | Stance visibility in Stage 4 is per session: after your first shared stance you see the partner's stance on every proposal they share later, before you choose on it | (a) per session (now); (b) per proposal | (b) |
| 11 | Does the alpha set a Sentry DSN? | (a) yes, with the scrubbers above and Sentry's server-side scrubbing on; (b) no, until a beta | (a), with server-side scrubbing and IP storage off |
| 12 | Does the alpha host or its proxy write access logs? The text-to-speech words are in the URL until the fix in [section 7](#7-known-gaps). Our Caddyfile has no `log` directive, so Caddy writes none, and the API's request log drops queries; a different proxy may not | (a) turn access logs off or strip queries; (b) fix text to speech first | (a) now, (b) before beta |

<details><summary>Detail: where each question lives in the code</summary>

1. [`useRealtime.ts`](../../mobile/src/hooks/useRealtime.ts#L565-L570), [`auth.ts`](../../backend/src/controllers/auth.ts#L213).
2. [`session-state.ts`](../../backend/src/controllers/session-state.ts#L243), [`invitations.ts`](../../backend/src/controllers/invitations.ts#L234-L235).
3. [`_layout.tsx`](../../mobile/app/_layout.tsx#L23-L39).
4. [`useRefinementChat.ts`](../../mobile/src/hooks/useRefinementChat.ts#L136-L142).
5. [`invitations.ts`](../../backend/src/controllers/invitations.ts#L647-L648).
6. [`context-formatters.ts`](../../backend/src/services/context-formatters.ts#L182), [`stage-prompts.ts`](../../backend/src/services/stage-prompts.ts#L1336).
7. [`push-session-gate.ts`](../../backend/src/services/push-session-gate.ts#L27).
8. [integrations.md](../architecture/integrations.md).
9. [`realtime-transcription.ts`](../../backend/src/services/realtime-transcription.ts#L75-L80).
10. [`app.has_shared_choices`](../../backend/scripts/target-shape/trailer.sql#L2085) and the
    [`proposal_choice` policy](../../backend/scripts/target-shape/trailer.sql#L4185-L4188).
11. [`server.ts`](../../backend/src/server.ts#L1-L15), [`_layout.tsx`](../../mobile/app/_layout.tsx#L23-L39).
12. [`useSpeech.ts`](../../mobile/src/hooks/useSpeech.ts#L189-L198), [`infra/aws/Caddyfile`](../../infra/aws/Caddyfile).

</details>
