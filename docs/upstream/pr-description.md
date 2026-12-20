---
title: Pull-request description for upstream
sidebar_position: 2
description: The body of the pull request that brings the rebuilt data layer upstream. The full guide is alpha-guide.md beside it.
created: 2026-12-14
updated: 2026-12-19
status: living
---
# Rebuilt data layer: private until shared, enforced by the database

This pull request brings our fork's rebuild of the data layer upstream. It is long because the branch is large; every
section opens with a short summary, so you can read only those. Each section ends with a link to the full
[alpha guide](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md), which has the detail, the scenarios and the code links.

**Sections 2 to 4 are what we need from you. Everything after them is reference.**

## Contents

1. [Start here](#1-start-here)
2. [Predeployment checklist](#2-predeployment-checklist): what to do, in order
3. [Decisions we need from you](#3-decisions-we-need-from-you): what we need you to decide
4. [How to review this](#4-how-to-review-this)
5. [How to try it](#5-how-to-try-it)
6. [What changed for people using the app, and why](#6-what-changed-for-people-using-the-app-and-why)
7. [What changed for client developers](#7-what-changed-for-client-developers)
8. [How the data layer works now](#8-how-the-data-layer-works-now)
9. [Tests](#9-tests)
10. [Known gaps](#10-known-gaps)

---

## 1. Start here

> This branch rebuilds the database so that everything a person writes is private until they share it, and the
> database itself enforces that. Every feature was rewritten against the new schema, and the app's flows changed
> wherever one partner used to see something the other had not chosen to share.

> [!WARNING]
> **Do not merge this into `main`.** A push to `main` deploys the API, the web app and website, and an
> over-the-air mobile update. Production still has the old database, which this code cannot run on.
>
> This pull request targets `main` only so that it could be opened without waiting. Please create an `alpha` branch
> from `main` and change this pull request's base branch to it ([the checklist in section 2](#2-predeployment-checklist)).

| | `main` | This branch |
|---|---|---|
| Commits ahead of `main` (0 behind) | | 1,024 |
| Files changed | | 1,128 (+280,288 / −72,065 lines) |
| Tables | 68 Prisma models | 50 tables in hand-written SQL |
| Migrations | 74 | 1 generated baseline |
| Row-level security | none (six early policies were dropped as unenforced) | enabled and forced on all 50 tables, 238 policies |
| Runtime database logins | 1 | 5 |
| HTTP routes | 220 | 217 (208 identical) |

**What state it is in**

<!-- Update the numbers in this table only. -->
| Check | Result |
|---|---|
| Backend `fast` | 1,632 passed |
| Backend `db` (real Postgres, as the runtime logins) | 711 passed, 24 skipped |
| Backend `golden` (recorded scenarios) | 206 passed |
| Shared / mobile unit suites | 359 passed / 1,253 passed |
| Type check and lint | clean (0 errors) |
| Browser suite | 22 passed (default), 19 passed (two-browser) |
| Native app flows (Maestro) | 5 of 5 passed on an iOS 27.0 simulator and on an Android 15 emulator |
| Measured on | 2026-12-19, Node 26, Postgres 18, on the tree of `83b027eb`; later commits change documentation only |

- Automated suites pass under Node 26.
- **No person has used this branch with real Clerk, Ably and AI keys.** Every flow was exercised by tests with mocked
  AI and the test sign-in bypass.
- The browser tests run without Ably, so realtime changes are covered by unit tests only.
- **The native app is tested on simulators only** (five flows on iOS 27.0 and 26.5 simulators and an Android emulator,
  including the two-person journey), never on a real device.
- **Expo SDK 58 and React Native 0.88** (from SDK 54 and 0.81): iOS 27 requires the UIScene lifecycle, and an
  Xcode 27 build of 0.81 crashed at launch. Store builds are new binaries; `runtimeVersion` is now `2.0.0`.
- CI is written and has never run: Actions is disabled on our fork. `ci.yml` triggers on `main`, `alpha` and
  `phoenix/target-shape`.

Full section: [Start here](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#1-start-here)

## 2. Predeployment checklist

> Do this in order. Nothing here touches production until the last step. Tick each box as you go: the setup list
> matters most, because one wrong key or database login stops the API at start-up or leaves content unreadable.

**A. Now, before any testing**

- [ ] Create an `alpha` branch from `main` and change this pull request's base branch to it.
- [ ] Do not merge into `main`. That deploys onto the old production database.
- [ ] Approve the workflow run for this pull request and get a green CI run. `ci.yml` in this branch already lists
      `alpha`. CI has never run on this code.

**B. Stand up an alpha environment, separate from production**

- [ ] **Runtime:** Node 26 ([`.node-version`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/.node-version)) and an **empty Postgres 18** database. Not the
      production database.
- [ ] **Database logins:** create the roles from [`infra/aws/roles.sql`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/infra/aws/roles.sql) with new passwords.
      Roles are cluster-level, so the migration does not create them.
- [ ] **Schema:** deploy the baseline with `DATABASE_URL`, which is now the migration URL only.
- [ ] **One URL per login:** set `APP_DATABASE_URL`, `AI_DATABASE_URL`, `WORKER_DATABASE_URL`, `AUTH_DATABASE_URL`
      and `OPS_DATABASE_URL`, and `DB_IDENTITY_BINDING=on`. None of these logins may be a superuser, have
      `BYPASSRLS`, or own objects: the API refuses to start.
- [ ] **Sign-in:** `CLERK_SECRET_KEY` on the API, and the matching publishable key in the app build and the website
      (`EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`). All three must be the same Clerk
      instance.
- [ ] **Realtime:** `ABLY_API_KEY`.
- [ ] **AI:** `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, with Bedrock access to the models in that
      region.
- [ ] **Voice and email:** `OPENAI_API_KEY` (text to speech answers 500 without it), `ASSEMBLYAI_API_KEY` (voice
      input), `RESEND_API_KEY` and `FROM_EMAIL` (invitation email).
- [ ] **Addresses:** `APP_URL`, `WEBSITE_URL`, and `TRUST_PROXY` set to the exact address of the reverse proxy.
- [ ] **Encryption key: decide before the first write.** With `FIELD_ENCRYPTION_KEY` unset, content is stored as
      plaintext, as on `main`. If you set it: it is one global key with no rotation support, so store it in your
      secret manager and do not change it. With a different key the API cannot read rows written under the old
      one; with the key removed, it returns their stored ciphertext as text.
- [ ] **Dashboard:** `OPS_DATABASE_URL` plus `DASHBOARD_ALLOWED_USER_IDS` or `DASHBOARD_ALLOWED_EMAILS`. Without an
      allow-list every dashboard request answers 403.
- [ ] **Error reports:** decide whether the alpha sets `SENTRY_DSN`, and turn off or strip access logs on the host
      ([decisions 11 and 12](#3-decisions-we-need-from-you)).
- [ ] **Scheduled job:** run
      [`open-due-tending-entries`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/backend/src/scripts/open-due-tending-entries.ts)
      every 5 minutes as `mwf_worker`. Do not schedule retention yet ([known gaps](#10-known-gaps)).

**C. Build the app for the alpha**

- [ ] **New native builds on both platforms.** This branch is on Expo SDK 58 with `runtimeVersion` `2.0.0`, so the
      store builds cannot take it as an over-the-air update. iOS needs Xcode 27 on the build image; the minimum is
      iOS 16.4.
- [ ] Point the build at the alpha API (`EXPO_PUBLIC_API_URL`) and give it its own bundle id
      (`EXPO_PUBLIC_BUNDLE_ID`), so it installs beside the store app.
- [ ] Ship the app and the API together: an app built from `main` does not send fields this backend requires in
      Stage 4, and misses the events addressed to one person.

**D. Check that it is up**

- [ ] The API starts with no `FATAL: database role check failed` and no `DB_IDENTITY_BINDING` error
      ([what fails on first start](#5-how-to-try-it)).
- [ ] Two people run one session end to end on real phones: invitation by link, each stage, sharing, sign-out on a
      shared device. Nobody has done this with real keys yet.

**E. Before beta, then cutover**

- [ ] Before beta: real encryption keys with key management, the retention job after its rules are fixed, and a
      cutover rehearsal on a restored copy of production.
- [ ] Cutover: freeze `main`, back up, stop the API, drop the old schema, deploy the baseline, merge to `main`
      (which deploys), smoke test, then new store builds
      ([migration plan](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/data-model/schema-migration-plan-2026-10.md)).
      Production data is not carried over.

Every variable, with defaults: [environment-variables.md](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/deployment/environment-variables.md).
Full section: [production path](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#8-getting-from-here-to-production)

## 3. Decisions we need from you

> Open product and operations questions we did not want to decide for you. Decisions 11 and 12 affect how the alpha
> is set up; the others can wait until beta planning.

| # | Question | We recommend |
|---|---|---|
| 1 | The online dot ignores "activity status: off". Should it? | yes: grant only `subscribe` on presence when off |
| 2 | Partner stage start and finish times are returned when activity is hidden | null them |
| 3 | Native crash reports skip our JavaScript scrubbing and may carry URLs in network breadcrumbs | turn native network breadcrumbs off |
| 4 | `refinement/finalize` shares the text the client sends. Only text the server has seen? | yes, before beta |
| 5 | Two simultaneous accepts: one gets 400 | answer 409 |
| 6 | Quote the topic frame to the AI as the inviter's text? | yes |
| 7 | Push tokens are used for 90 days after registration | keep 90 |
| 8 | Add a Clerk `session.ended` webhook? | yes, before beta |
| 9 | Remove the `/realtime` voice WebSocket? It has no client | remove |
| 10 | Stance visibility is per session, not per proposal | per proposal |
| 11 | Does the alpha set a Sentry DSN? | yes, with Sentry's server-side scrubbing on |
| 12 | Does the alpha host or proxy write access logs (text-to-speech words are in the URL)? | off, or strip queries |

Full section: [Decisions](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#10-decisions-we-need-from-you)

## 4. How to review this

> Do not read the diff. Read five files, run one refusal test, then follow the link behind any claim you doubt.

1. [`CLAUDE.md`](https://github.com/phyrworks/meet-without-fear/blob/46692185/CLAUDE.md): the rules in one page.
2. [rls-policies.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/security/rls-policies.md): every policy, by table.
3. [`prisma-identity.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma-identity.ts): how identity reaches the database.
4. [`trailer.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql): the functions and policies.
5. [`controllers/stage4.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/stage4.ts): a typical handler on top of it all.

Refusal test: `cd backend && npm run test:db -- needs-share.target -t "holds none of Bob"`
([test](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/__tests__/needs-share.target.test.ts#L144-L153)).

Full section: [How to review this](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#9-how-to-review-this)

## 5. How to try it

> The quickest path is the local replica: one command runs the production stack on a Mac with mocked AI and no
> sign-in. The path we most want you to try is the development stack with your own Clerk, Ably and AI keys, which
> nobody has done yet.

- **Needs:** Node 26 and Postgres 18 (ids default to `uuidv7()`, new in 18). pgvector is no longer needed.
- **Replica:** `infra/local/up.sh`, then open `http://127.0.0.1:18180`. Needs podman with Compose spec 2.24+.
  Realtime only with `MWF_LOCAL_ABLY_API_KEY`. ([local-replica.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/deployment/local-replica.md))
- **Development:** create the roles from [`infra/aws/roles.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/infra/aws/roles.sql), `npm ci`,
  `npm run prisma -- generate`, `backend/scripts/target-shape/run-baseline.sh --dev`, then fill `backend/.env`
  ([local-setup.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/development/local-setup.md)).
- **New variables:** `APP_`, `AI_`, `WORKER_`, `AUTH_` and `OPS_DATABASE_URL` (one per login),
  `DB_IDENTITY_BINDING=on`, and `DASHBOARD_ALLOWED_USER_IDS` / `_EMAILS`. `DATABASE_URL` is now the migration URL
  only.

<details><summary>Detail: what fails on first start</summary>

| Symptom | Cause |
|---|---|
| `FATAL: database role check failed` | a runtime URL is a superuser, has `BYPASSRLS`, owns objects, or `AI_` / `WORKER_DATABASE_URL` is unset ([`prisma.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma.ts#L238-L249)) |
| `DB_IDENTITY_BINDING=on is required` | the request path would run unbound |
| Migration: roles `do not exist` | roles are cluster-level, created outside the migration |
| Migration: `still at the old shape` | the baseline builds only on an empty database ([`preamble.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/preamble.sql#L20-L40)) |
| Nothing compiles | the Prisma client was not generated |
| `db` tests fail | the golden template databases were not built |

</details>

Full section: [How to try it](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#2-how-to-try-it)

## 6. What changed for people using the app, and why

> Every change here has one reason: on `main`, one partner could see, or the AI could publish, something the other
> had not chosen to share. The flows now ask first. In the examples, Ada and Bob are partners in one session.

### Stage 4: proposals are private until shared

> A proposal is a private draft until its creator taps Share. Chat no longer creates, changes or removes anything the
> partner can see, and no longer closes the session.

| | |
|---|---|
| **Before (main)** | Every proposal was readable by both partners when written; a regex on chat turned "we should…" into a shared proposal ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/stage4-capture.service.ts#L458-L483)); a stop phrase resolved the session for both. |
| **Now** | Proposals are born unshared; Share on each card; only the creator removes or restores; a stop phrase only suggests closing. |
| **Why** | Ada tells the AI in private "we should stop talking to your mother about us". On `main` it appeared on Bob's screen as a shared proposal. |
| **Where** | [policy](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L4164-L4166), [`app.proposal_share`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L2107-L2137), [routes](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/routes/stage4.ts#L75-L102) |

Also: you see the partner's stances only after sharing your own; a choice carries the tapped card's version (409 if
it changed). No screen on `main` reached the retired `POST /strategies`, `/strategies/suggest` or
`/stage4/proposals/suggest` routes: the hooks existed, but no button called them.

More: [Stage 4](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#stage-4-proposals-are-private-until-shared)

### Empathy sharing and consent

> Consent is enforced by the database at the moment of reveal, and a revoked consent holds the reveal back. The gap
> analysis reaches no one, and a reworded share suggestion is not sent until its author accepts it.

| | |
|---|---|
| **Before (main)** | `consent: false` was stored and the flow continued; the reveal never checked consent ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/state.ts#L393-L426)); the reconciler returned its analysis of both attempts; a reworded suggestion was delivered at once ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/sharing.ts#L875-L895)). |
| **Now** | `consent` must be `true`; [`app.empathy_set_status`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1331-L1342) refuses a reveal without a granted, unrevoked consent; reconciler routes return flags only; a rewrite is stored and sent only on accept, with an optional `shownSuggestionSha256` (409 if it changed). |
| **Why** | Ada declines or revokes; on `main` Bob still got her statement. Bob read wording Ada never saw. |
| **Where** | [`stage2.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/stage2.ts#L547-L583), [`sharing.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/reconciler/sharing.ts#L693-L734) |

More: [Empathy sharing and consent](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#empathy-sharing-and-consent)

### Needs sharing

> You see exactly how your partner will read each need before you send it, and you see your partner's needs only
> after sharing yours, on every screen and in the AI context.

| | |
|---|---|
| **Before (main)** | The comparison returned the partner's private need labels ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/stage3.ts#L1410-L1416)). |
| **Now** | "Send my needs" first shows "Bob will read:" with the AI rewrite; confirming shares exactly that. `POST /needs/share-preview` is new (5 per minute per user); `sharedTexts` is required on `POST /needs/consent`. |
| **Why** | Ada never saw the wording Bob would read, and `GET /stage4` showed Bob's needs to Ada before she shared hers. |
| **Where** | [`need_share` policy](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L4117-L4119), [`app.has_shared_needs`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1449-L1456), [confirmation](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/utils/needsShareConfirmation.ts#L8-L18) |

More: [Needs sharing](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#needs-sharing)

### Invitations

> An invitation is accepted with no tap only when it arrives by the verified https link; every other route asks with
> Accept and Decline. The id is out of Mixpanel, the request log and Sentry.

| | |
|---|---|
| **Before (main)** | Anyone signed in but the inviter could accept or decline; the invitee's private nickname went to anyone; `?returning=1` skipped the website's sign-out step; the id went to Mixpanel. |
| **Now** | The first person to open the link claims it (others get 403); the nickname goes to the inviter only. A custom-scheme link, a stored invitation of unknown origin and the web build show Accept/Decline. A refused accept stops. `?returning=1` is ignored. |
| **Why** | A leaked link let a stranger join Ada's session; a stranger's page could open `meetwithoutfear://invitation/<id>` and make Bob's app accept. |
| **Where** | [`invitationLinkOrigin.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/utils/invitationLinkOrigin.ts#L16-L53), [screen](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/app/%28public%29/invitation/%5Bid%5D.tsx#L490-L500), [`invitations.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/invitations.ts#L556-L584), [definition of "verified"](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/api/invitations.md) |

More: [Invitations](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#invitations)

### Sign-out and devices

> Sign-out clears the phone at once without waiting for the server. A push token belongs to one account and is used
> only while the sign-in that registered it is active.

| | |
|---|---|
| **Before (main)** | One token per user, any string, never unregistered; a forced sign-out skipped clearing the cache. |
| **Now** | One sign-out routine: fire-and-forget unregister, clears cache, realtime, the pending invitation, delivered notifications and the badge. Server: one holder per token, bound to the Clerk session, 90 days, checked before each push with a 2-second Clerk timeout ([`push-session-gate.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/push-session-gate.ts#L1-L36)); no request waits on a push. The app re-registers on foreground at most every 12 hours. |
| **Why** | Ada signs out of the family tablet and her sister Cleo signs in; on `main` Cleo got Ada's notifications, which name Bob. |
| **Where** | [`signOut.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/services/signOut.ts#L43-L72), [`app.claim_push_token`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1665-L1689) |

There is no Clerk webhook; a `session.ended` webhook would clear a token at sign-out
([decision 8](#3-decisions-we-need-from-you)).

More: [Sign-out and devices](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#sign-out-and-devices)

### Activity status and live updates

> Events for one person go only to that person's channel, and "Show activity status: off" stops the partner learning
> when you open the session. Ship the backend and the app together.

- Addressed events go to `meetwithoutfear:user:<id>` ([routing](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/realtime.ts#L196-L258)).
- Activity off: opening a session sends nothing; `context.updated` goes only to the monitoring stream; the topic
  draft event has no text and goes to its author.
- **Why:** Bob's phone received events about Ada's private progress, and opened-session events even with activity off.
- An app built from `main` misses addressed events and falls back to a 2.5-second refetch after sending.

More: [Activity status](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#activity-status-and-live-updates)

### Safety check and error reports

> The crisis check now runs on streamed chat and in Inner Thoughts and logs nothing about a match. Sentry events from
> the backend and the app are rebuilt from allow-lists: no headers, bodies, query strings or user text.

- On `main` the check ran only on the invitation-message path, never on typed chat, and logged the first 100
  characters of the message ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/crisis-detector.ts#L145-L165)).
- **On `main` the backend sends the `Authorization` header, cookies and up to 10 KB of request body with every Sentry
  error event** (the SDK's defaults, read from its source, not observed). **This is worth fixing on `main`
  independently of this branch.** With tracing at 100%, spans also carry each URL's query string, and the app's
  text-to-speech request puts the words to speak there.
- Here: the backend rebuilds every event and transaction from allow-lists
  ([`sentry-scrub.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/sentry-scrub.ts#L1-L20)); the app scrubs query strings, client addresses,
  name keys, invitation ids and topic tags, with console breadcrumbs off
  ([`sentryScrub.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/lib/sentryScrub.ts#L1-L10)); app console lines print ids and lengths, and a lint
  rule enforces it.
- Backend logs and error messages no longer quote model replies, user text or `JSON.parse` input (lengths only; a
  backstop replaces V8's quoted snippet). The model's dispatch tag is never logged.
- Topic tags are redacted to the end of the path segment; request-log invitation redaction ignores case.

More: [Safety check and error reports](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#safety-check-and-error-reports)

### Tending, Inner Thoughts, dashboard

> Free text in a shared check-in stays the writer's private notes. Semantic search is off. The dashboard is closed
> without an allow-list and shows no content.

- **Tending:** notes become the writer's own private notes; a check-in is final; the fallback sends no need id
  ([`tending.service.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/tending.service.ts#L1605-L1680)). Why: Bob's note on a shared
  agreement belongs to Bob.
- **Search (deferred):** the vector columns are gone; every search returns empty; the "Started a session with…" card
  renders again. Why: embeddings sit outside encryption and are largely invertible.
- **Dashboard:** 403 without an allow-list; reads through `mwf_ops`, which has no grant on content. Why: on `main`
  any signed-in user could read everyone's emails and conversation content
  ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/routes/brain.ts#L60-L80)).

More: [Tending](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#tending), [Inner Thoughts](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#inner-thoughts-and-search-deferred),
[dashboard](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#monitoring-dashboard), [smaller differences](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#smaller-differences)

## 7. What changed for client developers

> 12 routes removed (two renamed), 9 added, several shapes and status codes changed. The three changes most likely to
> break a client are below.

1. **Every id is a UUID** (v7 for new rows); a malformed id answers 404. Message ids are `<conversationId>:<seq>`.
2. **New required fields:** Stage 4 selections need `expectedVersion`; `POST /needs/consent` needs `sharedTexts`;
   `POST /empathy/consent` needs `consent: true`.
3. **Realtime:** addressed events arrive on the user channel; no event carries content (refetch on the event); the
   session channel is subscribe-only, and typing has its own channel.

<details><summary>Detail: removed and added routes</summary>

| Removed | Instead |
|---|---|
| `POST /strategies`, `/strategies/suggest`, `/stage4/proposals/suggest` | chat or sub-chat; drafts start private |
| `POST /strategies/rank`, `/strategies/ready`, `GET /strategies/overlap` | per-proposal willingness, `GET /stage4` coverage |
| `POST /agreements`, `/agreements/:agreementId/confirm` | an agreement forms at `POST /stage4/close` |
| `POST /stage4/unshare-selections` | choosing again replaces a stance |
| `PATCH /relationships/:relationshipId/nickname` | renamed `PATCH /contacts/:userId/nickname` |
| `POST /share-tab-viewed` | renamed `POST /shared-context-viewed` |
| `POST /consent/decide` | none (every consent is written already decided) |

Added: `POST /stage4/proposals/:proposalId/share` (alias under `/commitments`), `/remove`, `/restore`,
`POST /needs/share-preview`, `DELETE /empathy/draft`, `POST /empathy/draft/edit-first`.

</details>

Full tables: [client developers](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#4-what-changed-for-client-developers)

## 8. How the data layer works now

> Postgres enforces "private until shared" with forced row-level security, five per-party logins and definer functions
> that authorize from the bound identity. A refusal cannot be bypassed by using a broader login, because none has more
> than its job.

| Login | Does |
|---|---|
| `mwf_app` | the request path; own rows; cross-party changes only through `app.*` functions |
| `mwf_ai` | the AI pipeline, scoped to one session |
| `mwf_worker` | jobs and pushes, scoped to one session |
| `mwf_auth` | resolves a Clerk subject to a user id |
| `mwf_ops` | the dashboard, non-content columns only |

Each statement runs after `set_config('app.current_user_id', $1, true)` in its transaction
([`prisma-identity.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma-identity.ts#L68-L92)); policies call `app.current_user_id()`.
The schema is hand-written SQL in `backend/scripts/target-shape/` with one generated migration. **Never run
`prisma migrate dev` or `prisma db push`.**

<details><summary>Detail: the authorization lines of one definer function</summary>

```sql
v_me uuid := app.current_user_id();
…
IF v_session IS NULL OR v_me IS NULL OR NOT pg_catalog.pg_has_role(session_user, 'app_access', 'USAGE')
   OR v_creator IS DISTINCT FROM v_me OR NOT app.is_current_member(v_session) THEN
  RAISE EXCEPTION 'proposal not found' USING ERRCODE = 'P0002';
END IF;
```

[`app.proposal_share`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L2107-L2137): Ada's login cannot write
`shared_at`; this function can, and only for a proposal she created.

</details>

Full section: [data layer](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#5-how-the-data-layer-works-now)

## 9. Tests

> Unit tests with no database, database tests as the real logins, recorded scenarios that prove what each party can
> read, and browser tests. All pass under Node 26; CI has never run upstream.

| Kind | Run | Time |
|---|---|---|
| `fast` (backend, shared, mobile) | `npm run test` | about 20 s |
| `db` (`*.target.test.ts`) | `npm run test:db --workspace=backend` | about 90 s |
| `golden` (recorded scenarios) | `npm run test:golden --workspace=backend` | about 4.5 min |
| Browser, no Ably | `npm run test:e2e`, `npm run test:e2e:full` | 1.7 min; about 24 min |

Current counts: [section 1](#1-start-here). Full section: [Tests](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#6-tests)

## 10. Known gaps

> None of these block an alpha on a separate, empty database; several block a beta with real users.

**Before beta** (the most important; [the full table](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#7-known-gaps) has the rest)

- Encryption at rest with real keys.
- Scheduled jobs: Tending every 5 minutes; retention only after its rules are fixed.
- A green CI run.
- The AI login is scoped by session, not by person.
- Some milestone and status rules live in application code only.
- Text to speech sends the words to speak in the URL query.
- A signed-out phone can get pushes for 5 minutes (60 if Clerk is down).
- The app ignores a revoked consent.

**Before production**

- The empty-database cutover, rehearsed on a restored copy.
- A design for incremental migrations.
- Connection pool sizes and per-role connection limits.
- A deploy preflight that checks what start-up checks.
- Whether the alpha sets a Sentry DSN, and access logs on its host.
- Backup encryption and a separate bucket.

**Deferred**

- Semantic search.
- Signed database identity.
- Clinician access.
- Re-issuing an expired or declined invitation.

Full tables: [Known gaps](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#7-known-gaps)

🤖 Generated with [Claude Code](https://claude.com/claude-code)
