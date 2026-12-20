---
title: Pull-request description for upstream
sidebar_position: 2
description: The body of the pull request that brings the rebuilt data layer upstream. The full guide is alpha-guide.md beside it.
created: 2026-12-14
updated: 2026-12-19
status: living
---
# Rebuilt data layer: private until shared, enforced by the database

This pull request brings our fork's rebuild of the data layer upstream. The branch is large, so every section opens
with a short summary and ends with a link to the matching section of the
[alpha guide](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md), which has the detail, the scenarios and the code links.

> [!IMPORTANT]
> **This branch is pre-alpha. It has passed automated tests only.** Nobody has used this code the way a person uses
> the app: not with real sign-in, realtime or AI keys, and not on a physical phone. The changes are extensive and
> reach every user flow. Before any real user depends on this code, the branch needs validation from everyone
> involved in the project: hands-on testing of both sides of a session, a product review of the changed flows, and
> an independent review of the security model.

**Sections 2 to 4 need action from the maintainers. Sections 5 to 10 are reference.**

## Contents

1. [Summary and status](#1-summary-and-status)
2. [Predeployment checklist](#2-predeployment-checklist)
3. [Decisions needed](#3-decisions-needed)
4. [Review recommendations](#4-review-recommendations)
5. [Running the branch](#5-running-the-branch)
6. [User-facing changes and reasons](#6-user-facing-changes-and-reasons)
7. [API changes for client developers](#7-api-changes-for-client-developers)
8. [Data layer design](#8-data-layer-design)
9. [Test suites](#9-test-suites)
10. [Known gaps](#10-known-gaps)

---

## 1. Summary and status

> This branch rebuilds the database so that everything a person writes stays private until that person shares it.
> The database enforces the rule, not application code. Every feature was rewritten against the new schema, and app
> flows changed wherever one partner could see something the other had not chosen to share.

> [!WARNING]
> **Do not merge this pull request into `main`.** A push to `main` deploys the API, the web app, the website and an
> over-the-air mobile update. Production still has the old database, and this code cannot run on that database.
>
> This pull request targets `main` only so that we could open it without waiting. Please create an `alpha` branch
> from `main` and change the base branch of this pull request to `alpha`
> ([checklist, section 2](#2-predeployment-checklist)).

| | `main` | This branch |
|---|---|---|
| Commits ahead of `main` (0 behind) | | 1,029 |
| Files changed | | 1,128 (+280,288 / −72,065 lines) |
| Tables | 68 Prisma models | 50 tables in hand-written SQL |
| Migrations | 74 | 1 generated baseline |
| Row-level security | none (six early policies were dropped as unenforced) | enabled and forced on all 50 tables, 238 policies |
| Runtime database logins | 1 | 5 |
| HTTP routes | 220 | 217 (208 identical) |

**Verification status**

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

All automated suites pass under Node 26. These results show that the code passes its own tests. They do not show
that the app works for people.

**What the automated tests do not cover**

- **Real services.** Nobody has run this branch with real Clerk, Ably or AI keys. Tests exercised every flow with
  mocked AI and the test sign-in bypass.
- **Realtime.** The browser tests run without Ably, so only unit tests cover the realtime changes.
- **Physical devices.** The native app has run on simulators only: five flows on iOS 27.0 and 26.5 simulators and
  an Android emulator, including the two-person journey. Push notifications, biometrics, speech playback and voice
  input are untested on a phone.
- **The new app platform.** The app is now on Expo SDK 58 and React Native 0.88 (from SDK 54 and 0.81). iOS 27
  requires the UIScene lifecycle, and a React Native 0.81 app built with Xcode 27 crashed at launch. Store builds
  are new binaries, and `runtimeVersion` is now `2.0.0`.
- **CI.** CI has never run. Actions is disabled on our fork. `ci.yml` triggers on `main`, `alpha` and
  `phoenix/target-shape`.

**Validation needed from the team**

- **User testing:** two people complete real sessions on physical phones with real keys, through every stage,
  including invitations and sign-out on a shared device.
- **Product review:** the flows in [section 6](#6-user-facing-changes-and-reasons) change what a person sees and
  when the app asks for consent. The people who own the product need to confirm each change and answer the
  questions in [section 3](#3-decisions-needed).
- **Security review:** only the authors have reviewed the database privacy rules
  ([section 8](#8-data-layer-design)). The rules need an independent review, starting from
  [section 4](#4-review-recommendations).
- **Operations review:** the setup, keys and deployment steps in [section 2](#2-predeployment-checklist) have
  never been carried out on real infrastructure.

Detail: [alpha guide, section 1](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#1-summary-and-status)

## 2. Predeployment checklist

> Complete the steps in order. No step touches production until the cutover in group E. Group B needs the most care:
> one wrong key or database login stops the API at start-up or leaves stored content unreadable.

**A. Before testing starts**

- [ ] Create an `alpha` branch from `main` and change the base branch of this pull request to `alpha`.
- [ ] Do not merge into `main`. A merge deploys this code onto the old production database.
- [ ] Approve the workflow run for this pull request and confirm that CI passes. `ci.yml` on this branch already
      lists `alpha`. CI has never run on this code.

**B. Set up an alpha environment, separate from production**

- [ ] **Runtime:** Node 26 ([`.node-version`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/.node-version)) and an **empty Postgres 18 database** that is not
      the production database.
- [ ] **Database logins:** create the roles from [`infra/aws/roles.sql`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/infra/aws/roles.sql) with new
      passwords. Roles are cluster-level, so the migration does not create them.
- [ ] **Schema:** deploy the baseline migration with `DATABASE_URL`. `DATABASE_URL` is now the migration URL only.
- [ ] **One URL per login:** set `APP_DATABASE_URL`, `AI_DATABASE_URL`, `WORKER_DATABASE_URL`, `AUTH_DATABASE_URL`
      and `OPS_DATABASE_URL`. Set `DB_IDENTITY_BINDING=on`. The API refuses to start if any of these logins is a
      superuser, has `BYPASSRLS` or owns objects.
- [ ] **Sign-in:** set `CLERK_SECRET_KEY` on the API and the matching publishable key in the app build
      (`EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`) and the website (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`). All three keys
      must come from the same Clerk instance.
- [ ] **Realtime:** set `ABLY_API_KEY`.
- [ ] **AI:** set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION`, and confirm Bedrock model access in
      that region.
- [ ] **Voice and email:** set `OPENAI_API_KEY` for text to speech (the route answers 500 without the key),
      `ASSEMBLYAI_API_KEY` for voice input, and `RESEND_API_KEY` with `FROM_EMAIL` for invitation email.
- [ ] **Addresses:** set `APP_URL` and `WEBSITE_URL`, and set `TRUST_PROXY` to the exact address of the reverse
      proxy.
- [ ] **Encryption key: decide before the first write.** With `FIELD_ENCRYPTION_KEY` unset, content is stored as
      plaintext, as on `main`. A key, once set, is one global key with no rotation support: store the key in your
      secret manager and never change it. After a key change, the API cannot read rows written under the old key.
      After a key removal, the API returns the stored ciphertext as text.
- [ ] **Dashboard:** set `OPS_DATABASE_URL` and one of `DASHBOARD_ALLOWED_USER_IDS` or `DASHBOARD_ALLOWED_EMAILS`.
      Without an allow-list, every dashboard request answers 403.
- [ ] **Error reports:** decide whether the alpha sets `SENTRY_DSN`, and turn off access logs on the host or strip
      query strings from them ([decisions 11 and 12](#3-decisions-needed)).
- [ ] **Scheduled job:** run
      [`open-due-tending-entries`](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/backend/src/scripts/open-due-tending-entries.ts)
      every 5 minutes as `mwf_worker`. Do not schedule the retention job yet ([known gaps](#10-known-gaps)).

**C. Build the app for the alpha**

- [ ] **Make new native builds for both platforms.** This branch is on Expo SDK 58 with `runtimeVersion` `2.0.0`,
      so the current store builds cannot receive this code as an over-the-air update. The iOS build needs Xcode 27
      on the build image, and the minimum iOS version is now 16.4.
- [ ] Point the build at the alpha API with `EXPO_PUBLIC_API_URL`, and set a separate bundle id with
      `EXPO_PUBLIC_BUNDLE_ID` so the alpha app installs beside the store app.
- [ ] Release the app and the API together. An app built from `main` omits fields that this backend requires in
      Stage 4 and misses events addressed to one person.

**D. Confirm the alpha works**

- [ ] The API starts without `FATAL: database role check failed` and without a `DB_IDENTITY_BINDING` error
      ([start-up failures](#5-running-the-branch)).
- [ ] Two people complete one session on physical phones: invitation by link, every stage, sharing, and sign-out on
      a shared device. Nobody has done this with real keys.

**E. Before beta, and the cutover**

- [ ] Before beta: set up encryption keys with key management, schedule the retention job once its rules are fixed,
      and rehearse the cutover on a restored copy of production.
- [ ] Cutover: freeze `main`, back up, stop the API, drop the old schema, deploy the baseline, merge to `main` (the
      merge deploys), run a smoke test, then release new store builds
      ([migration plan](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/data-model/schema-migration-plan-2026-10.md)).
      Production data is not carried over.

All variables and defaults: [environment-variables.md](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/deployment/environment-variables.md).
Detail: [alpha guide, section 8](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#8-path-to-production)

## 3. Decisions needed

> Twelve open product and operations questions that belong to the maintainers. Decisions 11 and 12 affect the alpha
> setup. The other ten can wait until beta planning.

| # | Question | Recommendation |
|---|---|---|
| 1 | Should the online dot respect "Show activity status: off"? The dot ignores the setting today. | yes: grant only `subscribe` on presence when the setting is off |
| 2 | Should the API return a partner's stage start and finish times when the partner hides activity? The API returns them today. | no: return null |
| 3 | Native crash reports bypass the JavaScript scrubber and may carry URLs in network breadcrumbs. Keep those breadcrumbs? | no: turn native network breadcrumbs off |
| 4 | `refinement/finalize` shares whatever text the client sends. Restrict the route to text the server has already seen? | yes, before beta |
| 5 | When two accepts arrive at once, the losing request gets 400. Change the status? | yes: answer 409 |
| 6 | Quote the topic frame to the AI as the inviter's text? | yes |
| 7 | A push token stays valid for 90 days after registration. Keep 90 days? | yes |
| 8 | Add a Clerk `session.ended` webhook? | yes, before beta |
| 9 | Remove the `/realtime` voice WebSocket? No client uses the endpoint. | yes |
| 10 | Stance visibility is decided per session today. Decide per proposal instead? | yes |
| 11 | Should the alpha set a Sentry DSN? | yes, with Sentry's server-side scrubbing on |
| 12 | Should the alpha host or proxy write access logs? Text-to-speech requests carry the spoken words in the URL. | no: turn access logs off, or strip query strings |

Detail: [alpha guide, section 10](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#10-decisions-needed)

## 4. Review recommendations

> The diff is too large to read. Read five files, run one refusal test, then follow the link behind any claim that
> needs checking.

1. [`CLAUDE.md`](https://github.com/phyrworks/meet-without-fear/blob/46692185/CLAUDE.md): the project rules on one page.
2. [rls-policies.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/security/rls-policies.md): every policy, by table.
3. [`prisma-identity.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma-identity.ts): how the request identity reaches the database.
4. [`trailer.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql): the functions and policies.
5. [`controllers/stage4.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/stage4.ts): a typical request handler built on those pieces.

Refusal test: `cd backend && npm run test:db -- needs-share.target -t "holds none of Bob"`
([test](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/__tests__/needs-share.target.test.ts#L144-L153)).

Detail: [alpha guide, section 9](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#9-review-recommendations)

## 5. Running the branch

> The local replica is the fastest option: one command runs the production stack on a Mac with mocked AI and no
> sign-in. The most valuable option is the development stack with real Clerk, Ably and AI keys, because nobody has
> run that configuration.

- **Requirements:** Node 26 and Postgres 18. Ids default to `uuidv7()`, which is new in Postgres 18. pgvector is no
  longer required.
- **Replica:** run `infra/local/up.sh`, then open `http://127.0.0.1:18180`. The replica needs podman with Compose
  spec 2.24 or later. Realtime works only with `MWF_LOCAL_ABLY_API_KEY` set.
  ([local-replica.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/deployment/local-replica.md))
- **Development stack:** create the roles from [`infra/aws/roles.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/infra/aws/roles.sql), then run `npm ci`,
  `npm run prisma -- generate` and `backend/scripts/target-shape/run-baseline.sh --dev`, then fill in `backend/.env`
  ([local-setup.md](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/development/local-setup.md)).
- **New variables:** one database URL per login (`APP_`, `AI_`, `WORKER_`, `AUTH_` and `OPS_DATABASE_URL`),
  `DB_IDENTITY_BINDING=on`, and `DASHBOARD_ALLOWED_USER_IDS` or `DASHBOARD_ALLOWED_EMAILS`. `DATABASE_URL` is now the
  migration URL only.

<details><summary>Detail: start-up failures and their causes</summary>

| Symptom | Cause |
|---|---|
| `FATAL: database role check failed` | a runtime URL is a superuser, has `BYPASSRLS`, owns objects, or `AI_` / `WORKER_DATABASE_URL` is unset ([`prisma.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma.ts#L238-L249)) |
| `DB_IDENTITY_BINDING=on is required` | the request path would run unbound |
| Migration: roles `do not exist` | roles are cluster-level, created outside the migration |
| Migration: `still at the old shape` | the baseline builds only on an empty database ([`preamble.sql`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/preamble.sql#L20-L40)) |
| The backend does not compile | the Prisma client was not generated |
| `db` tests fail | the golden template databases were not built |

</details>

Detail: [alpha guide, section 2](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#2-running-the-branch)

## 6. User-facing changes and reasons

> Every change in this section has the same reason: on `main`, a partner could see, or the AI could publish,
> something the other partner had not chosen to share. The flows now ask before sharing. In the examples, Ada and Bob
> are the two partners in one session.

### Stage 4: proposals are private until shared

> A proposal is a private draft until its creator taps Share. Chat no longer creates, changes or removes anything the
> partner can see, and chat no longer closes the session.

| | |
|---|---|
| **Before (main)** | Both partners could read every proposal as soon as it was written. A regex on chat text turned "we should…" into a shared proposal ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/stage4-capture.service.ts#L458-L483)). A stop phrase resolved the session for both partners. |
| **Now** | A proposal starts unshared, and each card has a Share button. Only the creator can remove or restore a proposal. A stop phrase only suggests closing the session. |
| **Why** | Ada tells the AI in private "we should stop talking to your mother about us". On `main` that sentence appeared on Bob's screen as a shared proposal. |
| **Where** | [policy](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L4164-L4166), [`app.proposal_share`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L2107-L2137), [routes](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/routes/stage4.ts#L75-L102) |

Also: a person sees the partner's stances only after sharing their own. A choice carries the version of the tapped
card, and the API answers 409 if the card changed. No screen on `main` used the retired `POST /strategies`,
`/strategies/suggest` or `/stage4/proposals/suggest` routes: the hooks existed, but no button called them.

Detail: [alpha guide, Stage 4](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#stage-4-proposals-are-private-until-shared)

### Empathy sharing and consent

> The database enforces consent at the moment of reveal, and a revoked consent blocks the reveal. Neither partner
> receives the gap analysis, and a reworded share suggestion is sent only after its author accepts the new wording.

| | |
|---|---|
| **Before (main)** | The API stored `consent: false` and the flow continued. The reveal never checked consent ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/state.ts#L393-L426)). The reconciler returned its analysis of both attempts. A reworded suggestion was delivered immediately ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/reconciler/sharing.ts#L875-L895)). |
| **Now** | `consent` must be `true`. [`app.empathy_set_status`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1331-L1342) refuses a reveal without a granted, unrevoked consent. Reconciler routes return flags only. A rewrite is stored and sent only when the author accepts; an optional `shownSuggestionSha256` makes the API answer 409 if the suggestion changed. |
| **Why** | Ada declines or revokes, and on `main` Bob still received her statement. Bob also read wording that Ada never saw. |
| **Where** | [`stage2.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/stage2.ts#L547-L583), [`sharing.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/reconciler/sharing.ts#L693-L734) |

Detail: [alpha guide, empathy sharing and consent](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#empathy-sharing-and-consent)

### Needs sharing

> A person sees the exact wording the partner will read before sending each need. A person sees the partner's needs
> only after sharing their own, on every screen and in the AI context.

| | |
|---|---|
| **Before (main)** | The comparison returned the partner's private need labels ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/controllers/stage3.ts#L1410-L1416)). |
| **Now** | "Send my needs" first shows "Bob will read:" with the AI rewrite, and confirming shares exactly that text. `POST /needs/share-preview` is new, limited to 5 requests per minute per user. `POST /needs/consent` now requires `sharedTexts`. |
| **Why** | Ada never saw the wording Bob would read, and `GET /stage4` showed Bob's needs to Ada before she shared hers. |
| **Where** | [`need_share` policy](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L4117-L4119), [`app.has_shared_needs`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1449-L1456), [confirmation](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/utils/needsShareConfirmation.ts#L8-L18) |

Detail: [alpha guide, needs sharing](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#needs-sharing)

### Invitations

> The app accepts an invitation without a tap only when the invitation arrives through the verified https link. Every
> other route shows Accept and Decline. The invitation id no longer reaches Mixpanel, the request log or Sentry.

| | |
|---|---|
| **Before (main)** | Any signed-in user except the inviter could accept or decline. The API returned the invitee's private nickname to any caller. `?returning=1` skipped the website's sign-out step. The invitation id went to Mixpanel. |
| **Now** | The first person to open the link claims the invitation, and everyone else gets 403. The nickname goes to the inviter only. A custom-scheme link, a stored invitation of unknown origin and the web build all show Accept and Decline. A refused accept ends the flow. `?returning=1` is ignored. |
| **Why** | A leaked link let a stranger join Ada's session. A stranger's web page could open `meetwithoutfear://invitation/<id>` and make Bob's app accept. |
| **Where** | [`invitationLinkOrigin.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/utils/invitationLinkOrigin.ts#L16-L53), [screen](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/app/%28public%29/invitation/%5Bid%5D.tsx#L490-L500), [`invitations.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/controllers/invitations.ts#L556-L584), [definition of "verified"](https://github.com/phyrworks/meet-without-fear/blob/46692185/docs/backend/api/invitations.md) |

Detail: [alpha guide, invitations](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#invitations)

### Sign-out and devices

> Sign-out clears the phone immediately and does not wait for the server. A push token belongs to one account, and
> the server uses the token only while the sign-in that registered the token is active.

| | |
|---|---|
| **Before (main)** | Each user had one token, the API accepted any string as a token, and tokens were never unregistered. A forced sign-out skipped clearing the cache. |
| **Now** | One sign-out routine sends the unregister request without waiting for the reply, then clears the cache, realtime, the pending invitation, delivered notifications and the badge. On the server, each token has one holder, is bound to the Clerk session and expires after 90 days. The server checks the session before each push, with a 2-second Clerk timeout ([`push-session-gate.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/push-session-gate.ts#L1-L36)), and no request waits on a push. The app re-registers on foreground at most once every 12 hours. |
| **Why** | Ada signs out of the family tablet and her sister Cleo signs in. On `main` Cleo received Ada's notifications, which name Bob. |
| **Where** | [`signOut.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/services/signOut.ts#L43-L72), [`app.claim_push_token`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/scripts/target-shape/trailer.sql#L1665-L1689) |

No Clerk webhook exists yet. A `session.ended` webhook would clear the token at sign-out
([decision 8](#3-decisions-needed)).

Detail: [alpha guide, sign-out and devices](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#sign-out-and-devices)

### Activity status and live updates

> Events meant for one person go only to that person's channel. "Show activity status: off" now stops the partner
> from learning when the person opens the session. Release the backend and the app together.

- Addressed events go to `meetwithoutfear:user:<id>` ([routing](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/realtime.ts#L196-L258)).
- With activity off, opening a session sends no event. `context.updated` goes only to the monitoring stream. The
  topic draft event carries no text and goes only to its author.
- **Why:** Bob's phone received events about Ada's private progress, and received opened-session events even with
  activity off.
- An app built from `main` misses addressed events and falls back to a 2.5-second refetch after sending.

Detail: [alpha guide, activity status](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#activity-status-and-live-updates)

### Safety check and error reports

> The crisis check now runs on streamed chat and in Inner Thoughts, and logs nothing about a match. The backend and
> the app rebuild every Sentry event from allow-lists, so events carry no headers, bodies, query strings or user text.

- On `main` the check ran only on the invitation-message path, never on typed chat, and logged the first 100
  characters of the message ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/services/crisis-detector.ts#L145-L165)).
- **On `main` the backend sends the `Authorization` header, cookies and up to 10 KB of request body with every Sentry
  error event.** We read these SDK defaults in the SDK source and did not observe an event. **This exposure is worth
  fixing on `main` independently of this branch.** With tracing at 100%, spans also carry each URL's query string,
  and the app's text-to-speech request puts the spoken words in the query string.
- On this branch, the backend rebuilds every event and transaction from allow-lists
  ([`sentry-scrub.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/sentry-scrub.ts#L1-L20)). The app scrubs query strings, client addresses,
  name keys, invitation ids and topic tags, and turns console breadcrumbs off
  ([`sentryScrub.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/mobile/src/lib/sentryScrub.ts#L1-L10)). App console lines print ids and lengths only, and
  a lint rule enforces that.
- Backend logs and error messages no longer quote model replies, user text or `JSON.parse` input. They record
  lengths only, and a backstop replaces the snippet that V8 quotes in parse errors. The model's dispatch tag is never
  logged.
- Topic tags are redacted through the end of the path segment. Invitation redaction in the request log ignores case.

Detail: [alpha guide, safety check and error reports](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#safety-check-and-error-reports)

### Tending, Inner Thoughts, dashboard

> Free text in a shared check-in stays in the writer's private notes. Semantic search is turned off. The dashboard
> stays closed without an allow-list and shows no content.

- **Tending:** notes become the writer's own private notes. A check-in is final. The fallback sends no need id
  ([`tending.service.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/services/tending.service.ts#L1605-L1680)). Why: Bob's note on a shared
  agreement belongs to Bob.
- **Search (deferred):** the vector columns are removed, and every search returns an empty result. The "Started a
  session with…" card renders again. Why: embeddings sit outside encryption, and the source text can largely be
  recovered from them.
- **Dashboard:** every request answers 403 without an allow-list. The dashboard reads through `mwf_ops`, which has
  no grant on content. Why: on `main` any signed-in user could read every user's email and conversation content
  ([main](https://github.com/shantamg/meet-without-fear/blob/321365d344d21ac1f312e24dd4c12cadd6770ff3/backend/src/routes/brain.ts#L60-L80)).

Detail in the alpha guide: [Tending](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#tending), [Inner Thoughts](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#inner-thoughts-and-search-deferred),
[dashboard](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#monitoring-dashboard), [smaller differences](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#smaller-differences)

## 7. API changes for client developers

> 12 routes are removed (two of them renamed), 9 are added, and several response shapes and status codes changed. The
> three changes most likely to break a client come first.

1. **Every id is a UUID**, version 7 for new rows. A malformed id answers 404. Message ids have the form
   `<conversationId>:<seq>`.
2. **New required fields:** Stage 4 selections require `expectedVersion`, `POST /needs/consent` requires
   `sharedTexts`, and `POST /empathy/consent` requires `consent: true`.
3. **Realtime:** addressed events arrive on the user channel. No event carries content, so clients refetch when an
   event arrives. The session channel is subscribe-only, and typing has a separate channel.

<details><summary>Detail: removed and added routes</summary>

| Removed | Replacement |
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

Detail: [alpha guide, section 4](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#4-api-changes-for-client-developers)

## 8. Data layer design

> Postgres enforces "private until shared" with forced row-level security, five database logins (one per party) and
> definer functions that authorize from the bound identity. No broader login exists to bypass a refusal: each login
> has only the access its job needs.

| Login | Purpose |
|---|---|
| `mwf_app` | the request path: reads and writes the caller's own rows, and changes another party's rows only through `app.*` functions |
| `mwf_ai` | the AI pipeline, scoped to one session |
| `mwf_worker` | scheduled jobs and push delivery, scoped to one session |
| `mwf_auth` | resolves a Clerk subject to a user id |
| `mwf_ops` | the dashboard, non-content columns only |

Each statement runs after `set_config('app.current_user_id', $1, true)` in the same transaction
([`prisma-identity.ts`](https://github.com/phyrworks/meet-without-fear/blob/46692185/backend/src/lib/prisma-identity.ts#L68-L92)), and the policies read the identity through
`app.current_user_id()`. The schema is hand-written SQL in `backend/scripts/target-shape/`, with one generated
migration. **Never run `prisma migrate dev` or `prisma db push`.**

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
`shared_at`. This function can, and only for a proposal that Ada created.

</details>

Detail: [alpha guide, section 5](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#5-data-layer-design)

## 9. Test suites

> Five kinds of test: unit tests without a database, database tests that connect as the real logins, recorded
> scenarios that prove what each party can read, browser tests, and native app flows. All five pass under Node 26.
> CI has never run.

| Suite | Command | Duration |
|---|---|---|
| `fast` (backend, shared, mobile) | `npm run test` | about 20 s |
| `db` (`*.target.test.ts`) | `npm run test:db --workspace=backend` | about 90 s |
| `golden` (recorded scenarios) | `npm run test:golden --workspace=backend` | about 4.5 min |
| Browser (without Ably) | `npm run test:e2e`, `npm run test:e2e:full` | 1.7 min; about 24 min |
| Native app flows (Maestro) | `npm run test:e2e:mobile -- --platform ios` (or `android`) | about 8 min per platform, after a build |

Current counts: [section 1](#1-summary-and-status). Detail: [alpha guide, section 6](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#6-test-suites)

## 10. Known gaps

> No gap blocks an alpha on a separate, empty database. Several gaps block a beta with real users.

**Before beta** (the most important gaps; the [full table](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#7-known-gaps) lists the rest)

- Encryption at rest with real keys.
- Scheduled jobs: the Tending job every 5 minutes, and the retention job only after its rules are fixed.
- A passing CI run.
- The AI login is scoped by session, not by person.
- Some milestone and status rules are enforced only in application code.
- Text to speech sends the spoken words in the URL query string.
- A signed-out phone can receive pushes for 5 minutes, or 60 minutes if Clerk is down.
- The app ignores the event for a revoked consent.
- Dependency advisories: no critical finding remains, and the backend needs zod 4 to close one high finding.

**Before production**

- The empty-database cutover, rehearsed on a restored copy of production.
- A design for incremental migrations.
- Connection pool sizes and per-role connection limits.
- A deploy preflight that runs the same checks as API start-up.
- The Sentry DSN and access-log decisions for the alpha host.
- Encrypted backups in a separate bucket.

**Deferred**

- Semantic search.
- Signed database identity.
- Clinician access.
- Re-issuing an expired or declined invitation.

Detail: [alpha guide, section 7](https://github.com/phyrworks/meet-without-fear/blob/phoenix/base/docs/upstream/alpha-guide.md#7-known-gaps)

🤖 Generated with [Claude Code](https://claude.com/claude-code)
