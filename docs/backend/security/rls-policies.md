---
title: Database Row-Level Security
sidebar_position: 2
description: Current database RLS status and requirements for future enforcement.
slug: /backend/security/rls-policies
---
# Database Row-Level Security

PostgreSQL Row-Level Security (RLS) is not part of the active runtime security
model today. Data isolation is enforced in application code with authenticated
request context, explicit Prisma filters, relationship/session membership
checks, consent checks, and stage retrieval contracts.

## On the target shape (`phoenix/target-shape`, work-k5fk.10.6, work-k5fk.10.7)

The target baseline (`backend/scripts/target-shape/trailer.sql` T7) turns RLS on for real — what
the "Future RLS Requirements" below asked for. Until it reaches `main`, the sections after this one
describe production.

- **Every table** in `public` / `app` has `ENABLE` + `FORCE ROW LEVEL SECURITY`, except Prisma's
  `_prisma_migrations` (granted to nobody). The owner `mwf_migrator` is held to the policies too
  and has none, so by default it reads no row — a default, not a control: as owner it can lift FORCE
  or `SET ROLE mwf_definer`. What holds it is `pg_hba.conf` (deploy step only) and pgaudit (every
  statement logged). Superusers bypass RLS (break-glass only). A migration that must read or change
  rows opens a `migration_*` policy for itself inside its own transaction and drops it again
  ([Data migrations after the baseline](../data-model/data-migrations.md), work-k5fk.10.31).
- `diag_access` (the bot, `slam_bot_readonly`) — `diag_read`: every row, but SELECT only on id,
  status, kind, stage, count, flag and timestamp columns (T7c). No content, names, emails, keys or
  push tokens (work-k5fk.10.30).
- **Policies target capability roles** (`app_access`, `ai_access`, `worker_access`, `ops_access`,
  `mwf_definer`), never logins. Step 20 refuses a baseline where a capability holds a command on a
  table without a policy covering it, or a policy names PUBLIC / a login.
- `app_access` — the design note §6 predicates on every table (rows 9d–9g, work-k5fk.10.7), written
  `(SELECT app.current_user_id())` (an initplan): own rows (`app_own`), membership through the definer
  `app.is_member`, a partner's rows only as §6 lets a member see them (an attempt once revealed, a
  shared need while unrevoked, a choice row once its chooser shared it (`shared_at`, per row — current or
  replaced, never one they did not share; work-k5fk.39), a check-in once its shared follow-up
  completes, a review once its feedback is sent). No identity bound: no row. The goldens are the proof
  that no request moved. Where the app needs a fact of a row its caller may not see, a content-free
  definer answers (trailer.sql T4): `app.invitation_peek` / `app.invitation_claim` / `app.invitation_answer` (the invitee
  before joining; once claimed — first opener, work-k5fk.10.8, or the partner a follow-up session's invitation is
  addressed to, `app.invitation_address_partner`, work-k5fk.38 — only the claimer and the inviter see past the
  claim notice, and only the claimer answers; the invitee name goes to the inviter alone), `app.invitations_addressed_to_me`
  (the addressee's list: ids, the inviter's display name, dates), `app.addressee_accepts_invites` (one boolean for the
  inviter of an addressed invitation), `app.live_follow_up_of` (the live follow-up of a session, ids only), `app.attempt_meta` (an unrevealed attempt's author and status, for its subject's share
  offer), `app.result_facts` (the author's current guidance), `app.participant_presence` /
  `app.co_participant_presence` (a co-participant's shared-frame seen instant, and activity only as
  their privacy preference allows — never their mood or read state), `app.session_parties` (the
  parties of the caller's sessions: the name the app calls each by, a tombstone flag, the MAIN
  conversation id — `"user"` and `conversation` are own-row, so no partner's email, last name,
  deletion instant or `next_seq`), `app.actor_name_for` (a push names its actor),
  `app.shares_delivered_to_me`, `app.validated_at`. No definer reads a partner's need label: each
  participant's Stage 4 transition line is written from their own request
  (`services/stage4-transition.ts`). A participant who left keeps reading but writes nothing: every
  session-scoped table carries `app_active_*` RESTRICTIVE policies on `app.is_current_member`
  (review r1 F4), and the identity-bound write definers refuse a leaver too (r2 N1). Own-row tables
  whose session link is optional (reflection, ai_memory, user_memory) stay their owner's: only a new
  link needs present membership (`t_session_link_moves`, r2 N2). `t_proposal_app_moves` holds what a proposal UPDATE may not do (change its
  creator, change its kind once shared or when not its creator, turn an INDIVIDUAL_COMMITMENT into a
  SHARED_PROPOSAL, convert it to an agreement, change its status in any way when not its creator (review R1-6),
  change its `unresolved_need_labels` when not its creator or once it is shared (R1-2, R2-1), attribute a removal to
  someone else, or move `removed_at` other than with a removal or a restore (R2-4) — work-k5fk.37, H3 work-3q76). Deviations from §6,
  each in its policy's COMMENT: `empathy_review` also shows the author a review once sent (and is
  written only once the attempt is revealed); `follow_up` shows a partner's INDIVIDUAL entry only once
  it is opted in to sharing. Private until shared, for proposals of either kind (H3, work-3q76; was commitments only,
  work-k5fk.32 / .37): `proposal` shows a co-participant's proposal only once its creator shared it (`shared_at`,
  written by `app.proposal_share` alone, per proposal, from POST `/stage4/proposals/:proposalId/share` — a chat turn,
  the sub-chat and sharing stances share none). `proposal app_update` and the `proposal_revision` INSERT policy
  admit the creator, or either member on a SHARED_PROPOSAL its creator shared (owner decision Q2: both
  refine a shared proposal's wording through the sub-chat; only the creator removes or restores it, in
  `t_proposal_app_moves`). A removed proposal is its creator's alone to write (R2-4): `proposal app_update` matches
  a co-participant's write to it nowhere, so it never comes back at a restore in words its creator did not write.
  The `proposal_revision` INSERT policy holds the same line, and holds a co-participant to what the sub-chat refine
  writes (review round 2 follow-up; R1-9c): `action = 'SUBCHAT_REFINED'`, no `before`, no `reason`, on an ACTIVE or
  REVISED shared SHARED_PROPOSAL — never a removed or converted one, and never a CREATED, REVISED, REMOVED, RESTORED or
  CONVERTED entry in its creator's history. Known limit: `after` is an app-encrypted envelope, so the policy cannot
  check its keys or its text; a co-participant writing SQL as `mwf_app` can put any wording in the `after` of their
  own SUBCHAT_REFINED revision. It names them as the actor and changes no proposal row. The creator's own revisions
  are not restricted by action or content (any action, any `before` / `after`, also on a converted proposal), and
  revisions made before the share stay theirs alone (`app_select`).
  The `proposal_need` write policies admit the creator only, and only while the proposal is unshared (review R1-2,
  R2-1): what a shared proposal addresses is frozen at the share, for its creator too — links are not substance, so a
  relink would re-point it while the other's stance stood. The sub-chat relinks only the caller's own unshared draft. A revision's `created_at` is the database's clock: the app has no INSERT grant on it and
  `t_proposal_revision_stamp` stamps `clock_timestamp()` (R1-4), so a creator cannot date a pre-share revision after
  `shared_at` to release it. `proposal_choice` is append-only and the app writes it only through definers
  (work-k5fk.39): `app.choice_set` (the caller's new row, replacing their current one; refused on a proposal the caller
  cannot see), `app.choices_share` (the once-only share stamp, only on stances on shared proposals) and
  `T-proposal-substance-edit` (an edit of a proposal's substance replaces every participant's current choice on
  it); `T-choice-append-only` refuses any other change, for every writer. A co-participant reads a shared stance only
  once they have shared one of their own (`app.has_shared_choices`, keyed on rows, not on the self-assertable
  `choices_shared` milestone: APIB-3). Sharing releases only a proposal's CURRENT text: `proposal_revision` shows a
  co-participant only the revisions of a shared SHARED_PROPOSAL made strictly after its `shared_at` (both instants are
  rounded to the millisecond, so the tie stays the creator's, R2-2), so the earlier
  wordings (`before` / `after`) and `capturedQuote` (the typed block's text the draft was captured from, in its
  CREATED revision) stay its creator's. What sharing does reveal, by design (review R1-5): the proposal row's
  `substance_version` (the card's `version`, so the number of substance edits made before the share), its `source`
  (typed, captured from chat, or a sub-chat version), its `created_at` and its need links' `created_at`, and the creation time encoded in
  its uuid7 `id` — so a partner learns how long the creator held the draft and how often they reworded it, not the
  earlier wordings. Known limits (review round 2, accepted and not fixed): **Re-sharing a need in place (R2-6).**
  `app.need_share` re-shares a revoked share in place, with new text, on the same `need_id` the `proposal_need` links
  hang off, and `app.need_revoke_share` leaves those links. So a need re-shared with different words re-attaches
  every shared proposal linked to it, and the stances on them stand. No API route re-shares a need at Stage 4 (POST
  `/needs/share` is gated to Stage 3, and Stage 4 creates no NEED consent row); it is reachable only with SQL as
  `mwf_app`, by a participant who also holds a valid envelope of the session. **Leftovers (R2-7).** (a) The closure
  summary counts a shared commitment by its creator's current shared WILLING, so it tells a partner who never shared
  a stance how many there are; it is read only after the closure, so it anchors nothing. The re-entry summary
  (`tending.service.ts`) counts under the owner's own RLS, so an opted-in entry can carry a stance the owner never
  shared: the owner's explicit opt-in. (b) Capture's revision JSON still keeps the model's raw need labels
  (`after.needsAddressed` of CREATED and REVISED revisions), which can name the speaker's private needs; they are made
  before the share, so they stay the creator's (and R2-2 closed the one boundary that could release them). (c)
  `stage4_selection_revised` still reaches a partner who has shared no stance yet and so cannot read the revised row;
  it says only that a shared stance was revised. Agreement parties require a shared proposal (`agreement_parties_ok`).
  `mwf_ai` has no grant on any proposal table. `v_need_coverage` and `v_session_closure_items` are
  `security_invoker`: their facts (`has_covering_proposal`, `willing_user_ids`, open needs) are per viewer.
  `user_device` is the caller's own (`app_own`); a push token is on at most one row of one user
  (`sql_user_device_token`, UNIQUE on the token), and `app.claim_push_token` registers it for the bound identity,
  clearing it first from any other account's row — the one cross-user write on the table (M17, work-vvcv).
  `mwf_app` writes no token column of `user_device` directly (AR1-13): its grants cover only the biometric columns.
  It registers through `app.claim_push_token`, which also records the verified sign-in id (`auth_session_id`, passed
  by the server from the verified token) and stamps `last_seen_at`, and it clears only through
  `app.release_push_tokens`, which nulls the token, provider and sign-in id on the bound identity's own rows. Both
  are SECURITY DEFINER, owned by `mwf_definer`, and refuse a caller without an identity or without `app_access`.
  `mwf_worker` (push sending) reads the token, sign-in id and `last_seen_at`, and may only set the token columns to
  NULL (`worker_clear_token`), when Clerk reports the sign-in ended or Expo reports the token invalid.
  `need_share` shows a co-participant's unrevoked shares only while the caller has a live share of their own in the
  session (`app.has_shared_needs`, M1 / APIB-2, work-vvcv): nobody reads the partner's needs before sharing theirs,
  through any reader — `v_need_shared`, `v_need_coverage`, `v_session_closure_items`, the needs comparison,
  `GET /sessions/:id/stage4` and the AI context all agree. A caller who revokes every share of theirs reads none of
  the partner's again; their own shares, live or revoked, stay theirs to read.
  `follow_up_checkin` shows a partner's
  check-in on a SHARED follow-up only once the caller has checked in too (`app.checked_in`), and takes a
  check-in only while its follow-up is OPEN or PARTIAL and its response window has not passed — so a partner
  who missed a timed-out cycle can never check in late and read the one submission made (work-k5fk.38).
  `worker_access` reads `follow_up_checkin` on SHARED follow-ups only (`worker_read`), and through its column
  grant only who checked in and the coordination facts (`continue_choice`, `reports_*`, `closes_follow_up`) — the
  Tending job decides and expires cycles from those, never from the answers (work-k5fk.38).
  `invitation.invitee_name` (the inviter's own name for the invitee, possibly a private nickname) is the one
  invitation column `app_access` cannot SELECT: RLS admits the accepted invitee to the row, the column grant keeps the
  name from them; the inviter reads it through `app.invitee_names_i_sent` (work-k5fk.38 H1). `worker_access` reads
  invitation `session_id`, `status` and `expires_at` only, and only of follow-up sessions (`worker_read`, J6), to
  close follow-ups whose invitation is dead (H8).
- `ai_access` — `ai_session`: rows of the session in `app.session_scope` only, and only while the acting
  user (`app.current_user_id()`, bound on the AI connection too) is a present participant of it, not one who
  left (`app.scope_actor_is_member`, work-k5fk.32); with no scope or no such actor, none. `"user"`: that session's
  participants; `brain_activity`: also the acting user's own reflection's sessionless rows
  (`ai_reflection`), and their own calls of neither a session nor a reflection — gratitude, meditation,
  memory formatting/validation, people extraction — by `brain_activity.user_id` (`ai_own_call`,
  work-k5fk.10.35; a CHECK sets `user_id` on exactly those rows, so an AI transaction with no acting user
  can neither write nor read one, and account deletion removes them).
- `worker_access` — `worker_session` (scoped) on the Stage 4 closure's tables and on the follow-ups it
  schedules; `worker_all` elsewhere (retention, due follow-ups / reminders, push tokens cross sessions).
- `ops_access` — `ops_read`: SELECT on every row of its tables, but only on column lists: exactly the columns the
  Neural Monitor's routes read, and never a ciphertext or jsonb-envelope column (work-k5fk.9, least privilege;
  `app-grants.target.test.ts` pins the lists). So never a conversation line: its grants on
  `message` and `reflection_message` leave out `content` (owner decision OD-1, work-k5fk.9), so the Neural
  Monitor counts turns and shows telemetry, with no transcript panel. `brain_activity.input` and `.output` (a
  call's input, such as a retrieval's search queries, and the model's text) are jsonb envelopes sealed by the AI's
  writer, and `ops_access` holds no grant on either; the telemetry (timings, tokens, cost, status, call type) and
  the metadata stay readable in plain columns. So `metadata` holds telemetry only (review r1, work-k5fk.9): the
  turn trace is sanitized at its writer (`types/turn-trace.ts` `sanitizeTurnTrace`: known step names, template
  results, a dispatch tag's kind, no crisis classification), and an error is stored as its class or code, never its
  message. The database holds the same line: `metadata` is the `activity_metadata_json_schema` domain, which refuses any key
  outside the `turn-trace.ts` whitelist and any value of another type (typed domains, 2026-11-23;
  `jsonb-shapes-2026-11.md` §2). The `/brain/*` responses carry
  telemetry and structure only, never text a user or the AI wrote ("close all", work-k5fk.9): an activity has no
  input or output, the prompt inspector gives tokens, cost, timing and the context window, a
  reflection's title is neither returned nor searched, and the context endpoint (`/brain/sessions/:id/context`)
  returns a `MonitorContext` per participant — stage, milestones, turn count, latest mood intensity and the memory
  intent — read on `mwf_ops` from its granted columns; it never runs the app's decrypting client or the context
  assembler (review r1 F3; `routes/__tests__/brain-auth.test.ts` pins the imports). No memory at all: `ops_access`
  has no grant or policy on `ai_memory` (the owner's follow-up, work-k5fk.9). The live audit stream
  (Ably, `ENABLE_AUDIT_STREAM`) is outside the database and carries telemetry only: `brainService.broadcastUpdate`
  drops input, output and metadata, and `broadcastMessage` drops the message text. `mwf_definer` —
  `definer_all`.
- The database's ACL: PUBLIC has no CONNECT / TEMPORARY; the active capabilities have CONNECT.
- Tests: `retire-mwf-job.target.test.ts` ("row-level security (9c)") and `job-path.target.test.ts`
  pin the scoped reads, the owner reading nothing and the dashboard's reach;
  `rls-cross-user.target.test.ts` holds one cross-user test per table (a wrong user's read or write
  fails in the database); `app-grants.target.test.ts` snapshots every policy.

## Current Status

Migration `20260430000000_remove_unenforced_rls` disables the previously created
RLS policies for:

- `InnerWorkSession`
- `InnerWorkMessage`
- `UserVessel`
- `UserMemory`
- `StageProgress`
- `EmpathyDraft`

The removed policies were created by
`20260311000000_add_row_level_security`, but they were not enforced at runtime:

- Prisma connects using the database owner role, which bypasses RLS unless every
  protected table has `FORCE ROW LEVEL SECURITY`.
- Production code did not set `app.current_user_id` before querying protected
  tables.
- No non-owner application database role was provisioned for normal runtime
  traffic.
- Several sensitive tables were never covered by the original policy set.

Keeping those policies in place gave a false impression that the database was
providing defense in depth. Removing them makes the security boundary explicit.

## Active Isolation Model

The backend relies on application-layer authorization:

- Auth middleware resolves the caller before protected routes run.
- Controllers and services scope Prisma queries with `userId`, `sessionId`, and
  relationship membership checks.
- Consent-sensitive data is read through consent records and shared-content
  state, including `consentActive` and revocation fields.
- Stage-specific access is governed by retrieval contracts and `StageProgress`
  gates before context is assembled for AI prompts.
- Admin and background jobs must keep explicit filters when reading user,
  session, relationship, vessel, message, consent, empathy, and strategy data.

Because this is the sole runtime access-control layer, missing filters in
controllers or services are security defects.

## Future RLS Requirements

RLS should only be reintroduced as an end-to-end project. A partial migration is
not sufficient. A future implementation must include:

- A non-owner application database role for normal runtime traffic.
- `FORCE ROW LEVEL SECURITY` on every protected table, with a separate owner or
  migration role for schema changes.
- Request-scoped transaction helpers that set PostgreSQL locals before every
  protected Prisma query path.
- Policies for all sensitive tables, including message, consent, empathy,
  strategy, memory, vessel, and inner-work data.
- Tests that prove cross-user reads and writes fail at the database layer, not
  only in route handlers.
- Deployment documentation for database roles, grants, connection strings, and
  admin bypass procedures.

Until all of those pieces exist, current documentation should treat RLS as
future hardening rather than an active guarantee.

## Related Documentation

- [Retrieval Contracts](../state-machine/retrieval-contracts.md) - App-layer access rules
- [Prisma Schema](../data-model/prisma-schema.md) - Data model
- [Security Architecture](./index.md) - Current security model

---

[Back to Security](./index.md) | [Back to Backend](../index.md)
