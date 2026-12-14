---
title: "Target Schema — October 2026"
sidebar_position: 7
description: The approved target shape for every cluster, at the level an implementer needs to write schema.prisma and the migration SQL — tables, columns, constraints, RLS sketches, views, Prisma mapping, blast radius, invariants.
created: 2026-10-17
status: living
---

# Target Schema — October 2026

> **2026-11 update (work-k5fk.10.5):** `mwf_job` / `job_access` / `JOB_DATABASE_URL` are retired. Its call sites moved to `mwf_ai` (AI, scoped by `app.session_scope`), `mwf_worker` (scheduled jobs, notification delivery, Stage 4 closure) and request-path SECURITY DEFINER functions called by `mwf_app`. Mentions of the job below are historical.

Companion to [`schema-review-2026-10.md`](./schema-review-2026-10.md) (the review and the owner
decisions D1–D4 of 2026-10-13 in its §9) and [`schema-migration-plan-2026-10.md`](./schema-migration-plan-2026-10.md)
(how to get there). Security predicates re-base [`phase3-design-summary.md`](./phase3-design-summary.md)
§2–§6; where a predicate is unchanged in spirit it is marked **(P3 §2)**.

## Assumptions, 2026-10-17

The review's Q3–Q7 are still open. The target is designed under these; each can be vetoed on its own.

| # | Assumption | Cheap to reverse? |
|---|---|---|
| A-Q3 | **One live (non-terminal) session per pair of humans** (work-k5fk.2, owner decision Q3 2026-11-12: was "per relationship"), enforced by the PRIMARY KEY of `live_session_pair` at the second human's join, with an app pre-check at invite time | **yes** — drop the two pair triggers |
| A-Q4 | **Wellbeing features demoted to documents**: meditation, gratitude, needs assessment and people tracking each become one `feature_state(user_id, feature, doc jsonb, updated_at)` row per feature per user (the owner's own suggestion). The 19-row need taxonomy moves to a shared constant in code. `mood_reading` and `regulation_event` stay as session tables because they are part of the journey, not a satellite | **yes** — a feature is promoted back to tables by a migration that unpacks its document; nothing else references the documents |
| A-Q5 | **Empathy attempts are immutable per round**: one row per submission, `round` increments, reveal and review reference a specific row | **no** — reverting to in-place overwrite loses the history the product spec requires ("a later private edit must not silently change what the partner was shown") |
| A-Q6 | **Pre-session chat is dropped** (`PreSessionMessage` is never populated today) | **yes** — a `conversation` with `session_id NULL` and a `participant` whose session is `CREATED` can be added later; D1's status-gated cardinality already allows a one-participant session |
| A-Q7 | **snake_case identifiers now**, with Prisma `@map`/`@@map` on every field and model | **yes** (mechanical), but do it now: every policy, trigger, CHECK and view is hand-written SQL and would otherwise quote `"PascalCase"` forever |
| A-P1/P2 | Parked questions stay parked: the shape supports all-N or pairwise reveal (`v_session_readiness` vs per-attempt status) and gives a modeled participant a `conversation` row like any other; whether a human may read it is a policy, not a column | — |

## Conventions (apply to every table; not repeated below)

| Rule | Detail |
|---|---|
| Ids | `id uuid7 PRIMARY KEY DEFAULT uuidv7()`; every column referencing an id is `uuid7` too (domain, §3; owner decision 2026-11-02, work-a39h.11.40). Junctions use composite PKs |
| Timestamps | all `timestamptz`; `created_at timestamptz NOT NULL DEFAULT now()` on every table; `updated_at timestamptz NOT NULL DEFAULT now()` on tables updated in place, maintained by one `BEFORE UPDATE` trigger `app.touch_updated_at()`; append-only tables have no `updated_at` and `mwf_app` holds no `UPDATE` grant on them |
| Names | snake_case tables and columns; enums `snake_case` types; Prisma models PascalCase via `@@map`, fields camelCase via `@map` |
| FK delete rules | → `user`: **RESTRICT, always** (soft delete, P3 D9). → `session`: CASCADE (retention hard-deletes whole sessions). → `participant`: CASCADE (a participant row is removed only with its session; a leaver's row survives, pointing at the tombstone). → `conversation`, `reflection`, `empathy_attempt`, `follow_up`: CASCADE. → `need` from `need_share`: **RESTRICT** (a shared need is delivered content and survives its owner; N-3). → `consent`: nothing references it (P0-3) — a consent row is never deleted by `mwf_app` (no DELETE policy) and goes only with its target/session. → `proposal`: RESTRICT from `agreement`, CASCADE from its own children. → `milestone`: RESTRICT |
| Participant references (work-k5fk.3) | `participant` is keyed `(session_id, user_id)` (no surrogate id; `kind` is the user's kind, pinned by `FOREIGN KEY (user_id, kind) REFERENCES "user" (id, kind)`). Every child names a participant by `session_id` + a user column (`user_id`, `author_user_id`, `subject_user_id`, `sender_user_id`, `reviewer_user_id`, `requested_by_user_id`, `about_user_id`, `actor_user_id`, `invited_by_user_id`, `created_by_user_id`, `removed_by_user_id`, `closed_by_user_id`, `owner_user_id`, `participant_user_id`) with `FOREIGN KEY (session_id, x_user_id) REFERENCES participant (session_id, user_id) ON DELETE CASCADE`; a child of a child pins its parent on `(parent_id, session_id)`, so every reference on a row is of the row's one session — a key, not a trigger. **Read every `*_participant_id` in the per-table lists below as the matching `*_user_id` with the row's `session_id`**; design note §3 has the per-table keys |
| Every FK | has a supporting index unless it is the leading column of the PK or of a listed unique |
| `jsonb` | every column is typed by a **domain named for its app contract** (typed domains, owner 2026-11-23; §3), never plain `jsonb` (step 20): the seven encrypted envelopes by one domain each whose CHECK is the envelope rule `app.jsonb_envelope_violation` (a domain CHECK, not a table CHECK — a table CHECK refusal echoes the row; it replaced the `t_jsonb_envelope` trigger), `brain_activity.metadata` by `activity_metadata_json_schema` (the telemetry privacy whitelist), the two plaintext app documents (`user_preferences.doc`, `ai_memory.doc`) by `preferences_json_schema` / `ai_memory_json_schema` (the static part) plus a JSON-schema trigger with `doc_schema_version`; kind-dependent key-presence checks stay table CHECKs — details: `jsonb-shapes-2026-11.md` |
| Visibility classes | **P** private-to-participant · **S** shared-vessel (all participants of the session) · **U** user-private (outside any session) · **G** global/reference · **T** telemetry |
| Encryption keys (P3 D5, §8.6) | **user** key (`user_key`) for U-class content; **session** key (`session_key`) for S-class; **participant** key (`participant_key`, the review's refinement of "conversation_key") for P-class; **none** for G/T. **Writer-principal rule (per row, not per table):** anything written for the owner's own eyes is encrypted under that participant's key; anything *delivered to* or *readable by* a co-participant is written (or re-encrypted at the share moment) under the session key by the two-party job. The envelope `enc:v2:<keyId>` names the key per value, so no table needs a key column; the per-column key class below is the rule the writer must follow. Consequence: a conditional co-participant read arm is allowed only on a column that is session-keyed from the moment the arm can be true. **Encryption amendments (TS-13, R46; implemented in the map below):** the §1 "encrypted" marks are a floor — every column holding free text derived from a participant's or user's content is encrypted. Added beyond the marks: `invitation.decline_reason` (session); `reconciler_result.most_important_gap, rationale, suggested_share_focus/content/reason` (participant, subject); `reconciler_guidance.area_hint, prompt_seed` (participant, author); `proposal.duration, measure_of_success, unresolved_need_labels` (session; `removal_reason` was dropped, H3 work-3q76); `proposal_revision.before/after` (session, jsonb envelope); `agreement.duration, measure_of_success` (session); `user_memory.suggested_text`, `reminder.note` (user). Class readings that differ from the table text: `need_disposition.note` and `mood_reading.context` (table class "none … note/context encrypted") take the participant key. Left plain by ruling: `proposal_revision.reason` (R47: a closed set of app markers, `backend/src/services/proposal-revision-reasons.ts`, filtered by value; any user- or model-derived text of a revision — a chat turn, a removal reason, proposal text — is written into the encrypted `after`/`before`, never into `reason`), `guidance_type`/`cadence` (categories), `reflection.theme`/`takeaway.theme` (taxonomy grouped by SQL), names and identity (`display_name`, `nickname`, `user.*`), `push_token`, `user_preferences.doc`; `brain_activity.input` and `output` (T) hold prompt content and are encrypted jsonb envelopes, keyed per row (`participant_user_id` set: participant key; session only: session key; `reflection_id`: user key; owner decision OD-1, work-k5fk.9), while `brain_activity.metadata` stays plaintext under its whitelist domain. The map is `backend/src/lib/prisma-encryption-middleware.ts` |
| RLS shorthand | `me` = `app.current_user_id()` (NULL when unset ⇒ zero rows, fail-closed). `mine(p)` = inline `EXISTS (SELECT 1 FROM participant p WHERE p.id = <col> AND p.user_id = me)` — a *self* check, safe to inline (P3 §2 "inline EXISTS for self-checks"). `member(s)` = `app.is_member(<session>)` and `co(p)` = `app.is_co_participant(<participant>)` — **`SECURITY DEFINER` helpers owned by `mwf_job`, identity-bound to `me`, never inline**: an inline `EXISTS … FROM participant` inside `participant`'s own policy, or inside any policy evaluated while `participant`'s policy is active, raises `infinite recursion detected in policy for relation "participant"` (adversarial P1-1 [V]; P3 §2 "helper functions only where the check is about the partner"). `job` = `current_user IN ('mwf_job','mwf_migrator')`. Four policies per table, `TO mwf_app`, never `ALL` (P3 §2). Columns a read policy trusts are pinned by the write policy and are not in the column `UPDATE` grant (P3 §4). **Column-level narrowing is not available per arm**: grants are per role and the owner reads through the same `mwf_app` role, so a row readable by a co-participant is readable in full — a column the partner must not see lives in a different table (adversarial P0-1; the same failure class as Phase 3's rejected `User_covisible` policy, P3 §2 `User` row) |

---

## 1. Tables by cluster

> **OD7, 2026-10-26 — "Absorbs" lines are history.** The owner decided existing data is demo/test
> and is not preserved: the target is built EMPTY by one baseline migration (plan §3), and nothing
> is copied. Each "Absorbs" line still names the old concepts a table replaces (useful for the
> application rewrite), but the data-move clauses inside them — what "the migration" resolves,
> merges, reports or fills per row — describe TS-7/TS-7b's superseded data move (readable at
> `phoenix/target-shape` 3cf611cb) and are moot.

### 1.1 Core / session (16)

#### `user_contact`
What one user calls another (work-k5fk.2; replaces `relationship_member.nickname`): an attribute of the ordered pair, like a phone's contact list. · core · U · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| user_id | uuid | no | | FK user RESTRICT — the owner, the only reader |
| contact_user_id | uuid | no | | FK user RESTRICT — whom the entry names |
| nickname | text | yes | | at most 100 characters, never blank; NULL clears it (a row with NULL is authoritative: no invite-name fallback) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK (user_id, contact_user_id). CHECK `user_id <> contact_user_id`. Index (contact_user_id). Written only by its owner: createSession (the invite name for a known person) and `PATCH /contacts/:userId/nickname` (someone the caller shares a session with). A link invitee's name is resolved at read time from the inviter's own `invitation.invitee_name` (accepted_by_user_id = the invitee), never written into a row (review round 1). The account walk deletes the user's own entries.
RLS: S/I/U/D `user_id = me`.
Absorbs: `RelationshipMember.nickname`.

#### `live_session_pair`
The rule "one live session per pair of humans" as a key (work-k5fk.2, A-Q3). · core · S · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| user_a | uuid | no | | the lesser human user id |
| user_b | uuid | no | | the greater |
| session_id | uuid | no | | FK session CASCADE; FKs (session_id, user_a) and (session_id, user_b) → participant (session_id, user_id) CASCADE |

Keys: PK (user_a, user_b). CHECK `user_a < user_b`. Indexes (session_id, user_a), (session_id, user_b). Maintained by definer triggers only: **T-live-session-pair** (`AFTER INSERT ON participant` for a present human of a live session, holding the session row `FOR NO KEY UPDATE` so joins and status moves serialise: one row per other present human — the PK refuses a second live session with 23505 at the second human's join) and **T-live-session-pair-end** (`AFTER UPDATE OF status ON session` → RESOLVED/ABANDONED/ARCHIVED: the session's rows go). The AI and personas are not `human` participants and never appear.
RLS: S `user_a = me OR user_b = me` (the app's invite-time pre-check) · I/U/D none (the trigger functions).
Absorbs: the old partial unique `sql_session_one_live (relationship_id)`.

#### `session`
One facilitated process on one topic between the participants. · core · S · session (topic_frame)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| status | session_status | no | 'CREATED' | `CREATED, INVITED, ACTIVE, RESOLVED, ABANDONED, ARCHIVED` |
| topic_frame | text | yes | | 3–5 word neutral topic (encrypted) |
| topic_frame_confirmed_at | timestamptz | yes | | |
| previous_session_id | uuid | yes | | FK session SET NULL — lineage from a NEW_PROCESS follow-up |
| resolved_at | timestamptz | yes | | |
| archived_at | timestamptz | yes | | when it was archived; set exactly when `status = 'ARCHIVED'` (work-k5fk.10.12) |
| archived_by_user_id | uuid | yes | | FK user RESTRICT — who archived it (a current participant then); NULL when the retention job archived it |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. One live session per pair of humans (A-Q3) is `live_session_pair`'s key (work-k5fk.2: no relationship). CHECK `status <> 'RESOLVED' OR resolved_at IS NOT NULL` (one direction only: `RESOLVED → ARCHIVED` keeps `resolved_at`; the product archives resolved sessions, `invitations.ts:1019`). CHECK `(status = 'ARCHIVED') = (archived_at IS NOT NULL)`, CHECK `archived_by_user_id IS NULL OR archived_at IS NOT NULL`. Indexes: (previous_session_id), (archived_by_user_id). Transitions (enforced by `app.session_set_status`): `CREATED→INVITED→ACTIVE`, `CREATED|INVITED|ACTIVE→ABANDONED`, `ACTIVE→RESOLVED`, `RESOLVED|ABANDONED→ARCHIVED` (the job only: retention); a participant archives through `app.session_archive(session)` (work-k5fk.10.12): a **current** participant (`left_at IS NULL`) only, from `CREATED|INVITED|RESOLVED|ABANDONED`, stamping `archived_at` and `archived_by_user_id`; nothing leaves `ARCHIVED`. Trigger **T-cardinality-1**: `BEFORE UPDATE OF status` refuses `→ ACTIVE` unless `≥2 participant` rows exist with `≥1 kind='human' AND left_at IS NULL` (D1).
RLS: S `member(id)` (P3 §2 shape E) · I `job`/invitation path · U `member(id)` for `topic_frame*` only (no `status`: `mwf_app` holds no UPDATE of it, work-k5fk.10.12); status transitions through `app.session_set_status()`, the archive through `app.session_archive()` · D `job` (retention).
Absorbs: `Session` minus `type` (dropped; `INNER_WORK` never written), minus `WAITING`/`PAUSED` (per-participant states → milestones), minus `SharedVessel` (1:1 container with no columns — its children now key on `session_id`).

#### `participant`
One membership of a session: the first-class entity (D1). · core · S (existence) / P (its content) · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| session_id | uuid | no | | FK session CASCADE; with user_id the primary key (work-k5fk.3) |
| user_id | uuid | no | | with kind, FK user (id, kind) RESTRICT |
| kind | user_kind | no | 'human' | `human \| ai \| persona`: the user's kind, pinned by FOREIGN KEY (user_id, kind) REFERENCES user (id, kind) (work-k5fk.3, replacing T-participant-kind and `participant_kind`) |
| added_by_user_id | uuid | yes | | who brought them in (work-k5fk.2): FK (session_id, added_by_user_id) → participant (session_id, user_id), no action; NULL for the initiator (at most one) |
| display_name | text | yes | | snapshot of the name shown to co-participants; the only `user` fact a co-participant may see (P3 §2 `partner_display_name`) |
| joined_at | timestamptz | no | now() | |
| left_at | timestamptz | yes | | set when the user leaves/deletes; row stays |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK (session_id, user_id) — a user is one participant per session; FOREIGN KEY (user_id, kind) REFERENCES user (id, kind). CHECK `kind = 'human' OR added_by_user_id IS NOT NULL`, CHECK `added_by_user_id IS DISTINCT FROM user_id`; `sql_participant_one_initiator` UNIQUE (session_id) WHERE added_by_user_id IS NULL. Indexes: (user_id, kind) — "my sessions" and the kind FK, (session_id, added_by_user_id). Trigger T-participant-added-by (the adder is a human participant; a persona's adder is its owner), definer. Trigger **T-cardinality-2**: `DEFERRABLE INITIALLY DEFERRED` constraint trigger on DELETE / UPDATE OF kind, user_id, **left_at** refusing to leave a non-terminal session with no human participant whose `left_at IS NULL` (D1). `left_at` semantics: it does **not** affect `app.is_member` — a leaver who has not deleted their account keeps reading the shared vessel (today's behaviour); the tombstone path sets `left_at` *and* moves the live session to `ABANDONED`, and the tombstoned `user_id` never equals any `me`, so access ends through identity, not through this column.
RLS: S `user_id = me OR app.is_member(session_id)` (definer helper — an inline `EXISTS` here recurses, P1-1). Co-participants read the whole row: `id, kind, display_name, joined_at, left_at` **and `user_id`** — a column arm cannot hide it (Conventions); `display_name` is the only *user* fact exposed, and `v_participant` masks everything else · I `job` (invitation accept / session create) · U `user_id = me` (display_name only) · D none.
Absorbs: new. Seeded from `StageProgress(sessionId,userId)` ∪ `UserVessel(sessionId,userId)` ∪ `RelationshipMember × Session`; `display_name` from `User.name`/`RelationshipMember.nickname`.

#### `conversation`
A participant's private thread with their AI guide inside a session; also a Stage-4 sub-chat. · core · P · participant
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| kind | conversation_kind | no | 'MAIN' | `MAIN \| SUBCHAT` |
| anchor_kind | subchat_anchor | yes | | `NEEDS_BRAINSTORM \| PROPOSAL_REFINEMENT \| NO_OVERLAP` (SUBCHAT only) |
| anchor_proposal_id | uuid | yes | | FK proposal SET NULL (SUBCHAT only) |
| status | conversation_status | no | 'ACTIVE' | `ACTIVE \| RESOLVED` |
| resolved_at | timestamptz | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. **Partial unique** `UNIQUE (participant_id) WHERE kind = 'MAIN'` — exactly one main thread per participant. CHECK `(kind = 'MAIN') = (anchor_kind IS NULL)`. Indexes: (participant_id, kind, status) — sub-chat lookup; (anchor_proposal_id).
RLS: S `mine(participant_id)` · I `mine(participant_id)` (pins participant_id) · U `mine(participant_id)` (status, resolved_at) · D none.
Absorbs: `UserVessel` (identity and `archivedAt` → `conversation_read_state`), `Stage4SubChat`. The three `UserVessel` children production never creates — `UserEvent`, `Boundary`, `UserDocument` (census §2.2) — are dropped with it; nothing absorbs them.

#### `conversation_read_state`
Hot per-participant view state. · core · P · none (timestamps and an id only)
| column | type | null | default | meaning |
|---|---|---|---|---|
| participant_id | uuid | no | | PK, FK participant CASCADE |
| last_viewed_at | timestamptz | yes | | chat tab |
| last_seen_message_id | uuid | yes | | FK message SET NULL — "new messages" line |
| last_viewed_share_tab_at | timestamptz | yes | | viewed instant for received shared frames ("Seen"); written by `POST /sessions/:id/shared-context-viewed` (work-2doq). Name predates the Share tab removal |
| last_active_at | timestamptz | yes | | presence (subject to privacy prefs) |
| feel_heard_offered_at | timestamptz | yes | | the AI offered the Stage 1 "Do you feel heard?" check and it is not answered yet; cleared by `POST /sessions/:id/feel-heard`. Private to the participant (owner decision 2026-11-25, work-k5fk.34; base `gatesSatisfied.feelHeardCheckOffered`) |
| archived_at | timestamptz | yes | | hidden from this participant's list |
| updated_at | timestamptz | no | now() | |

Keys: PK (participant_id). Index (last_seen_message_id).
**Since work-k5fk.4 (step 7):** the seen message is named by its key — `last_seen_conversation_id uuid7, last_seen_seq integer` (both or neither, CHECK) — with `FOREIGN KEY (last_seen_conversation_id, last_seen_seq, session_id) REFERENCES message (conversation_id, seq, session_id) ON DELETE SET NULL (last_seen_conversation_id, last_seen_seq)`: the seen line is of the reader's session, and deleting it nulls the pointer, never `session_id`. `POST /sessions/:id/viewed` takes `{ lastSeenSeq }` (a seq of the caller's MAIN conversation; anything else reads as NULL); the DTOs' `lastSeenChatItemId` is the derived message id. The physical table is keyed (session_id, user_id) since work-k5fk.3; `backend/scripts/target-shape/tables.sql` is the source of truth.
RLS: S `mine(participant_id)`; `last_active_at` is read for the partner through `v_participant` only when `user_preferences.doc->'privacy'->>'showActivityStatus'` allows — a view, not a policy · I/U `mine(participant_id)` · D none.
Absorbs: `UserVessel.{lastViewedAt, lastSeenChatItemId, lastViewedShareTabAt, lastActiveAt, archivedAt}`.

#### `message`
One line of a conversation: human, AI, system, or a delivered cross-participant item. · core · P · **per row** — the owner's own turns and the AI's replies to them: participant key; rows written for the partner, or by the job for both parties (every delivered `kind`): session key (Conventions writer-principal rule; detail under "Key per row" below)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| conversation_id | uuid | no | | FK conversation CASCADE — the audience |
| sender_participant_id | uuid | yes | | FK participant CASCADE; NULL for AI/SYSTEM |
| role | message_role | no | | `USER \| AI \| SYSTEM` |
| kind | message_kind | no | 'CHAT' | `CHAT, EMPATHY_STATEMENT, EMPATHY_REVEAL_INTRO, SHARED_CONTEXT, VALIDATION_FEEDBACK, SHARE_SUGGESTION, EMPATHY_VALIDATION_PROMPT` |
| content | text | no | | encrypted |
| dedupe_key | message_dedupe_key | yes | | `STAGE2_VALIDATED_WAIT \| STAGE4_HANDOFF_BRIDGE`: set only on an app-generated AI/SYSTEM line written at most once per conversation (unique with conversation_id, `sql_message_once`); NULL on every other row. Replaced `content_hash` (an unsalted SHA-256 of every message's plaintext, a plaintext oracle that outlived a shred; work-fdc1) |
| refining_need_id | uuid | yes | | FK need SET NULL |
| source_attempt_id | uuid | yes | | FK empathy_attempt SET NULL — which attempt row a delivered `EMPATHY_STATEMENT` / `VALIDATION_FEEDBACK` / `SHARED_CONTEXT` came from (lineage). **The reveal job writes the `EMPATHY_STATEMENT` row into the subject's conversation** (today it is written only into the author's own chat, `stage2.ts:737`, `:2114`); the author keeps their own copy too |
| created_at | timestamptz | no | now() | |

Keys: PK. CHECK `role <> 'USER' OR sender_participant_id IS NOT NULL`; CHECK `role NOT IN ('AI','SYSTEM') OR sender_participant_id IS NULL` (P3 §6, "humans can't author as the facilitator"); CHECK `dedupe_key IS NULL OR role IN ('AI','SYSTEM')` (work-fdc1). Indexes: (conversation_id, created_at) — the chat list; `sql_message_once` UNIQUE (conversation_id, dedupe_key) WHERE dedupe_key IS NOT NULL — the once-only lines, whose writers insert and read a conflict as "already written" (`message-store.ts` `createFacilitatorMessageOnce`); (sender_participant_id); (refining_need_id); (source_attempt_id). Append-only: no `updated_at`; trigger **T-message-immutable** `BEFORE UPDATE` refuses changes to `conversation_id, sender_participant_id, role, kind, dedupe_key`, and to `content` when `role IN ('AI','SYSTEM') OR kind <> 'CHAT'` (delivered items are role USER and must be immutable too — adversarial P2); `mwf_job` is exempt only for the W13 re-encryption backfill (P3 §4 exemption arm).
**Since work-k5fk.4 (step 7; design note §5):** `id` is gone. A message is keyed **(conversation_id, seq)**: `seq integer NOT NULL CHECK (seq >= 1)` is its place in its conversation, taken by trigger **t_message_seq** (`BEFORE INSERT … WHEN (NEW.seq IS NULL)`, SECURITY DEFINER) from **`conversation.next_seq`** through `app.next_message_seq(conversation)` — one `UPDATE … RETURNING` under the conversation row's lock, so concurrent inserts into one conversation queue and take consecutive numbers, and a rolled-back insert takes none (a deleted line, or a once-only duplicate absorbed by `ON CONFLICT DO NOTHING`, leaves a hole: seq orders, it does not count). No runtime role may INSERT or UPDATE `seq`, UPDATE `next_seq` (bar `mwf_job`, the helper's owner until §7 row 9a), or EXECUTE the helper; T-message-immutable covers `seq`. `UNIQUE (conversation_id, seq, session_id)` is what the read state pins to. The pins to `need` and `empathy_attempt` are one composite key each, `(refining_need_id, session_id)` / `(source_attempt_id, session_id)`, `ON DELETE SET NULL (refining_need_id)` / `(source_attempt_id)` (Prisma reads these as plain `SetNull`; step 20 pins the column lists). The `(conversation_id, created_at)` index is gone: the key is the chat order. The facilitator's lines stay `role = 'AI', sender_user_id IS NULL` (`CHECK ((role = 'USER') = (sender_user_id IS NOT NULL))`). The API's `MessageDTO.id` is the derived `"<conversationId>:<seq>"` (`shared` `formatMessageId` / `parseMessageId`) and the DTO carries `seq`.
**Key per row:** `role = USER, kind = CHAT` written by the owner's turn → participant key; AI/SYSTEM replies to the owner → participant key; every delivered kind (`EMPATHY_STATEMENT` in the subject's conversation, `SHARED_CONTEXT`, `VALIDATION_FEEDBACK`, `SHARE_SUGGESTION`, `EMPATHY_REVEAL_INTRO`, `EMPATHY_VALIDATION_PROMPT`) is written by `mwf_job` under the **session** key (P3 §8.6 two-party path), so the recipient can decrypt it and the author's shred does not destroy what was delivered (D9).
RLS: S `EXISTS (conversation c JOIN participant p ON p.id = c.participant_id WHERE c.id = conversation_id AND p.user_id = me) OR mine(sender_participant_id)` (P3 §2 bespoke `Message`, re-based) · I same, with `sender_participant_id` pinned to me for role USER; AI/SYSTEM rows and all delivered kinds inserted by `mwf_job` · U none for `mwf_app` · D none.
Absorbs: `Message` (`sessionId`+`forUserId` → `conversation_id`; `senderId` → participant; `role` split; `stage` dropped — derivable from `participant_milestone`; `extractedNeeds/Emotions` dropped), `Stage4SubChatMessage`. **Not** `InnerWorkMessage` (→ `reflection_message`).

#### `draft`
A participant's working text for a sharing point, before any consent. · core · P · participant
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| kind | draft_kind | no | | `EMPATHY \| VALIDATION_FEEDBACK \| SHARE_CONTEXT` |
| about_participant_id | uuid | yes | | FK participant CASCADE — EMPATHY: the subject being imagined |
| attempt_id | uuid | yes | | FK empathy_attempt CASCADE — VALIDATION_FEEDBACK: the attempt reviewed |
| share_offer_id | uuid | yes | | FK context_share_offer CASCADE — SHARE_CONTEXT: the offer being edited |
| invitation_id | uuid | yes | | FK invitation CASCADE — EMPATHY before the subject has joined: the pending invitation that will become them (work-99k2) |
| content | text | no | | encrypted (participant key) |
| ready_to_share | boolean | no | false | |
| version | int | no | 1 | |
| created_at, updated_at | timestamptz | no | now() | |
| reopened_at | timestamptz | yes | | work-9309: set when the author chose "Edit first" on a pre-join draft after the join; cleared by the next draft write. EMPATHY only (CHECK) |

Keys: PK. CHECK `num_nonnulls(about_participant_id, invitation_id, attempt_id, share_offer_id) = 1` and the arm matches `kind` (EMPATHY: `about_participant_id` or `invitation_id`). **Unique** `(participant_id, kind, coalesce(about_participant_id, invitation_id, attempt_id, share_offer_id))` — one draft per sharing point, so N subjects / N attempts do not collide (adversarial P1-5); an invitation is per invitee, so this holds before the join too. Indexes: the four arc columns.
Pre-join drafts (work-99k2, owner rule 2026-11-04): an inviter in Stage 2 whose partner has not accepted keeps their EMPATHY draft against the PENDING invitation. Accepting the invitation re-points it (`about_participant_id` = the new participant, `invitation_id` = NULL) in the transaction that creates the participant — as a move that keeps `id`, `created_at`, `version` and `updated_at`, because `updated_at` is the draft's written-at (an UPDATE would fire `touch_updated_at`). Nothing is sent on the join and consent still needs the partner present: the author reviews the draft first (send as is / edit first / set aside). "Needs review" is derived, not stored: the draft's `updated_at` < the subject's `joined_at`, and no round submitted. It stays true because, while it holds, the one writer (`empathy-draft-save.ts`) skips every write but the author's explicit choice (`resolvePreJoinReview`: send as is / edit first); set aside deletes the row. Concurrency: the accept takes the invitation FOR UPDATE first and the move takes the draft rows FOR UPDATE; a pre-join save reads the invitation FOR SHARE in its own transaction, so it either commits before the move (which then carries its text) or runs after the accept and writes against the new participant — never an invitation-keyed row against an ACCEPTED invitation. The subject before the join is the inviter's newest non-ACCEPTED invitation, so a draft survives the invitation lapsing (no re-issue path exists: work-kgnb). `invitation_id` is CASCADE like the other arcs: a draft about an invitation that no longer exists has no subject.

Reopened drafts (work-9309, owner decisions 2026-11-07 / 2026-11-09): "Edit first" in that review sets `reopened_at` in the same transaction that ends the review (the resolving write: the text as written, `ready_to_share` false). It means "reopened, the AI has not yet proposed": the old draft is not offered for sharing and the AI opens the revision conversation (its opener is the first AI row in the author's MAIN conversation at or after `reopened_at`). The next write through the one writer — `upsertDraft`'s `DO UPDATE`: the chat turn's autosave of the AI's proposal, or the author's own save — sets it back to NULL. The accept's move carries it like every other column. A stored marker, not derived: no combination of the other columns or of message timestamps tells an Edit-first write from an ordinary proposal turn.
RLS: S/I/U `mine(participant_id)` · D `mine(participant_id)`.
Absorbs: `EmpathyDraft` (about = the other participant), `ValidationFeedbackDraft` (attempt = the reviewed attempt), `ReconcilerShareOffer.refinedContent` (the subject's edit of a share suggestion).

#### `milestone`
Lookup of journey milestones; the only place "stage" exists, as data. · core · G · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| key | milestone_key | no | | PK (domain `milestone_key`, a lower-case identifier), e.g. `compact_signed`, `invitation_sent`, `feel_heard`, `empathy_submitted`, `empathy_ready`, `empathy_validated`, `needs_confirmed`, `needs_shared`, `choices_shared`, `closed` |
| ordinal | int | no | | order along the journey |
| stage_label | text | no | | UI label of the stage this milestone belongs to ("Your Story", …); plain text: its closed set is these rows, and a copy edit is an `UPDATE` |
| scope | milestone_scope | no | 'participant' | `participant \| session` — whether all participants must reach it for the session to advance |
| self_assertable | boolean | no | false | may the participant insert it themselves (a CTA), or only `mwf_job` (a system fact) |
| created_at | timestamptz | no | now() | |

Keys: PK (key). UNIQUE (ordinal). Seeded by the baseline migration — the `INSERT` sits in `tables.sql` right after the table, one commented row per milestone (work-k5fk.6) — (13 rows, keys from the fixture vocabulary; OD7, 2026-10-26 — no gate keys are decoded); renumbering is an `UPDATE`.
RLS: no RLS (reference table); `GRANT SELECT` to `mwf_app` (P3 §1.1 pattern, like `Need`).
Absorbs: the key set of `StageProgress.gatesSatisfied` and the `stage` integers (D3).

#### `participant_milestone`
Event: a participant reached a milestone at a time. · core · S (progress is visible to co-participants per the visibility table) · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| participant_id | uuid | no | | FK participant CASCADE |
| milestone_key | milestone_key | no | | FK milestone RESTRICT |
| reached_at | timestamptz | no | now() | |

Keys: PK (participant_id, milestone_key). Index (milestone_key, reached_at) — readiness scans. Append-only (no `updated_at`; un-reaching a milestone is a `DELETE` by `mwf_job` only — "withdraw selections" path). **No payload column**: an S-class `jsonb` would carry private material (the old `finalEmotionalReading` gate) to co-participants; a gate's payload lives on the P-class table it belongs to (`mood_reading`) (adversarial P1-2).
RLS: S `mine(participant_id) OR co(participant_id)` · I `mine(participant_id)` **only for keys with `milestone.self_assertable = true`** (`compact_signed`, `feel_heard`, `needs_confirmed`, `choices_shared`); every key that records a fact the system establishes (`invitation_sent`, `empathy_submitted`, `empathy_ready`, `empathy_validated`, `needs_shared`, `closed`, `paused`) is inserted by `mwf_job` (adversarial P2 — otherwise a participant can self-insert `empathy_validated`) · U none · D `job`.
Absorbs: `StageProgress` rows + the boolean/timestamp pairs in `gatesSatisfied`; `Session.status WAITING/PAUSED`. (History: the key table that decoded them was plan §3 step 7 of the superseded data move — moot under OD7, 2026-10-26.)

#### `ai_memory`
AI working memory: rolling summary, notable facts, consolidated global facts. · core · P (participant scope) / U (user scope) · participant / user
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | yes | | FK participant CASCADE |
| user_id | uuid | yes | | FK user RESTRICT |
| kind | ai_memory_kind | no | | `SUMMARY \| NOTABLE_FACTS \| GLOBAL_FACTS` |
| doc | ai_memory_json_schema | no | | encrypted; the domain refuses a non-object; `SUMMARY` requires keys `text, messageCount, generatedAt`; `*_FACTS` requires `facts` array; trigger `t_doc_schema` against `app.json_schema` `ai_memory.<kind>` |
| doc_schema_version | schema_version (smallint) | no | 1 | the `app.json_schema` version `doc` conforms to (work-k5fk.8) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. CHECK `num_nonnulls(participant_id, user_id) = 1`; CHECK `(kind = 'GLOBAL_FACTS') = (user_id IS NOT NULL)`. UNIQUE (participant_id, kind) WHERE participant_id IS NOT NULL; UNIQUE (user_id, kind) WHERE user_id IS NOT NULL.
RLS: S/I/U `mine(participant_id) OR user_id = me`; in practice written by `mwf_job` (background classifiers) · D `job`.
Absorbs: `UserVessel.conversationSummary` (text JSON → jsonb), `UserVessel.notableFacts`, `User.globalFacts` (comment says array, code writes object — the object shape wins), `InnerWorkSession.conversationSummary` moves to `reflection.summary_doc` instead (never mixed).

#### `mood_reading`
Barometer reading (1–10) by a participant. · core · P · none (integer + short context, encrypted context)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| intensity | intensity | no | | domain `int CHECK 1..10` |
| context | text | yes | | encrypted |
| recorded_at | timestamptz | no | now() | |

Keys: PK. Index (participant_id, recorded_at) — time series. Append-only.
RLS: S/I `mine(participant_id)` · U/D none.
Absorbs: `EmotionalReading` (drops `stage`); `User.lastMoodIntensity` becomes `v_participant.last_mood` (latest reading across the user's participants).

#### `regulation_event`
A completed emotional-regulation exercise. · core · P · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| type | regulation_type | no | | `BREATHING_EXERCISE \| BODY_SCAN \| GROUNDING \| PAUSE_SESSION` |
| intensity_before, intensity_after | intensity | yes | | |
| completed_at | timestamptz | no | now() | |

Keys: PK. Index (participant_id, completed_at). Append-only.
RLS: S/I `mine(participant_id)` · U/D none.
Absorbs: `EmotionalExerciseCompletion`.

#### `invitation`
An invitation to join a session. · core · S · session (name)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id | uuid | no | | FK session CASCADE |
| invited_by_participant_id | uuid | no | | FK participant CASCADE |
| accepted_by_user_id | uuid | yes | | FK user RESTRICT (P3 §6 new column) |
| invitee_name | text | yes | | the name the inviter gave the invitee at session creation (encrypted, session key) — the invitee has no `user` row yet, so this is not a copy of `user.name`; renamed from `name` (work-gevt) |
| status | invitation_status | no | 'PENDING' | `PENDING \| ACCEPTED \| DECLINED \| EXPIRED` |
| message_confirmed_at | timestamptz | yes | | |
| expires_at | timestamptz | no | | |
| accepted_at, declined_at | timestamptz | yes | | |
| decline_reason | text | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. CHECK `status <> 'ACCEPTED' OR (accepted_at IS NOT NULL AND accepted_by_user_id IS NOT NULL)` (P3 §6). Indexes: (session_id), (status, expires_at) — expiry sweep, (accepted_by_user_id).
RLS: S `mine(invited_by_participant_id) OR accepted_by_user_id = me OR member(session_id)` (P3 §2 bespoke `Invitation`) · I `mine(invited_by_participant_id)` · U inviter (message_confirmed) or `mwf_job` (accept/decline/expire) · D none.
Absorbs: `Invitation` (`messageConfirmed` boolean folded into the timestamp; `invitedById` → participant).

#### `session_key`, `participant_key`
Envelope keys (P3 D5). · core · — · (they *are* keys)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id / participant_id | uuid | no | | FK CASCADE; UNIQUE WHERE destroyed_at IS NULL |
| key_id | text | no | | KMS key id |
| wrapped_dek | wrapped_dek | no | | domain: 1–6144 bytes (the AWS KMS ciphertext blob limit); the format is W13's |
| created_at | timestamptz | no | now() | |
| destroyed_at | timestamptz | yes | | the crypto-shred |

RLS: S `member(session_id)` / `mine(participant_id)`; I once by the creating path; U none for `mwf_app` (`destroyed_at` is `mwf_job`'s) (P3 cat §1.2). Absorbs: new. `user_key` is in §1.7.

### 1.2 Empathy and reconciler (5)

#### `empathy_attempt`
A submitted statement by `author` about `subject`, immutable per round (A-Q5). · empathy · P until revealed, then S between author and subject · participant (author) until reveal; **re-encrypted under the session key by the reveal job** (so `content` is updated exactly once, by `mwf_job`, with the same plaintext — the immutability trigger exempts that principal)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| author_participant_id | uuid | no | | FK participant CASCADE |
| subject_participant_id | uuid | no | | FK participant CASCADE |
| round | int | no | 1 | increments per resubmission in the same direction |
| supersedes_attempt_id | uuid | yes | | FK empathy_attempt SET NULL — the previous round |
| content | text | no | | encrypted; plaintext never changes |
| status | empathy_status | no | 'HELD' | `HELD, AWAITING_SHARING, REFINING, READY, REVEALED, VALIDATED, SUPERSEDED` (legacy `ANALYZING`, `NEEDS_WORK` dropped) |
| status_version | int | no | 0 | event ordering |
| submitted_at | timestamptz | no | now() | |
| revealed_at | timestamptz | yes | | **set once, never cleared** — the subject's read right hangs on it, not on `status` |
| delivery_status | delivery_status | no | 'PENDING' | `PENDING \| DELIVERED \| SEEN` |
| delivered_at, seen_at | timestamptz | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. UNIQUE (author_participant_id, subject_participant_id, round). **Partial unique** `UNIQUE (author_participant_id, subject_participant_id) WHERE status NOT IN ('SUPERSEDED','VALIDATED')` — one live attempt per direction; resubmission sets round n to `SUPERSEDED` and inserts n+1 in one `app.empathy_set_status`-mediated transaction. CHECK `author_participant_id <> subject_participant_id` (D1; replaces P3's `guesserId <> subjectId`); CHECK `status IN ('REVEALED','VALIDATED') → revealed_at IS NOT NULL`. Author and subject belong to the same session **by key** (work-k5fk.3, 6a: both participant references are pinned on the row's one `session_id`, `FOREIGN KEY (x_participant_id, session_id, x_user_id) REFERENCES participant (id, session_id, user_id)`; it replaced the trigger T-same-session). The submission consent is the `consent` row whose arc names this attempt (`consent.empathy_attempt_id`); **no back-pointer** — a `consent_id` here with the arc's CASCADE forms an insert cycle that needs an `UPDATE` grant `mwf_app` does not have (adversarial P0-3). Indexes: (subject_participant_id, revealed_at) — "what is revealed to me"; (supersedes_attempt_id).

Transition table (`empathy-state-machine.ts:14–69`, with `SUPERSEDED` added; `app.empathy_set_status` is its only executor and refuses anything else):

| from | to | event / actor |
|---|---|---|
| HELD | AWAITING_SHARING, READY | reconciler (`mwf_job`) |
| AWAITING_SHARING | REFINING (subject shared context), READY (subject declined) | `mwf_job` |
| REFINING | READY, AWAITING_SHARING (re-analysis) | `mwf_job` |
| READY | REVEALED | `mwf_job`, **only when the reveal gate holds** (every direction of the session is READY or later — the all-N gate lives in the function; pairwise is a one-line change there if P1 is decided that way) |
| REVEALED | VALIDATED (subject), REFINING (subject sent feedback) | subject via function |
| any except VALIDATED | SUPERSEDED | author resubmits (function inserts round n+1 in the same transaction) |

RLS: S `mine(author_participant_id) OR (mine(subject_participant_id) AND revealed_at IS NOT NULL)` — status-independent, so a `SUPERSEDED` round the subject already read stays readable (adversarial P0-2; P3 §2 bespoke `EmpathyAttempt`, narrower than "any member") · I `mine(author_participant_id)` pinned · U **none for `mwf_app`**: `status` only through `app.empathy_set_status(id, status)` (P3 §5), `delivery_status`/`seen_at`/re-encrypted `content` through `mwf_job` · D none. **Status visibility for the waiting UI** (`partnerEmpathyHeldStatus`, `empathy-status.ts:264`): the subject may not read an unrevealed row, so the status comes from `v_empathy_direction_status` (§4), a content-free projection served by a definer function to both parties of the direction.
Absorbs: `EmpathyAttempt` (`sourceUserId` → author; subject made explicit; `draftId` dropped; `revisionCount` → rows; `consentRecordId` dropped — never written), `RefinementAttemptCounter` (count of rounds).

#### `empathy_review`
The subject's verdict on a revealed attempt. · empathy · S between the two once sent · **session** key (the row exists to be delivered; the unsent coached text is a `draft(VALIDATION_FEEDBACK)` under the participant key — adversarial P1-3)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| attempt_id | uuid | no | | FK empathy_attempt CASCADE |
| reviewer_participant_id | uuid | no | | FK participant CASCADE (= the attempt's subject, by key since work-k5fk.3 6a: `(attempt_id, session_id, reviewer_user_id) → empathy_attempt (id, session_id, subject_user_id)`) |
| validated | boolean | no | | |
| feedback | text | yes | | encrypted (session key); present only once sent |
| feedback_sent_at | timestamptz | yes | | explicit send (visibility table: "delivered after explicit send") |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. UNIQUE (attempt_id, reviewer_participant_id). CHECK `feedback IS NULL OR feedback_sent_at IS NOT NULL`. Index (reviewer_participant_id). The send consent is the `consent` row with `review_id` (arc); no back-pointer.
RLS: S `mine(reviewer_participant_id) OR (feedback_sent_at IS NOT NULL AND EXISTS (empathy_attempt a WHERE a.id = attempt_id AND mine(a.author_participant_id)))`; before send the author sees nothing (the `validated` flag included) · I/U `mine(reviewer_participant_id)` · D none.
Absorbs: `EmpathyValidation` (`feedbackShared` → timestamp; unsent `feedback` text → `draft`).

#### `reconciler_result`
Gap analysis for one attempt; immutable; one current per attempt. · empathy · P to the **subject** only (P3 D8a) · participant (subject)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| attempt_id | uuid | no | | FK empathy_attempt CASCADE |
| subject_participant_id | uuid | no | | FK participant CASCADE (denormalised for the policy; trigger-checked = attempt.subject) |
| iteration | int | no | 1 | |
| alignment_score | int | no | | CHECK 0..100 |
| alignment_summary, gap_summary | text | no | | encrypted |
| gap_severity | gap_severity | no | | `NONE \| MINOR \| MODERATE \| SIGNIFICANT` (was lowercase free text) |
| correctly_identified, missed_feelings, misattributions | ciphertext_list | no | '{}' | LLM output, encrypted-as-json if the map requires |
| most_important_gap | text | yes | | |
| recommended_action | recommender_action | no | | `PROCEED \| OFFER_OPTIONAL \| OFFER_SHARING` |
| rationale | text | no | | |
| sharing_would_help | boolean | no | | |
| suggested_share_focus, suggested_share_content, suggested_share_reason | text | yes | | the subject's private suggestion |
| circuit_breaker_tripped | boolean | no | false | (kept; was never read — read it in `v_empathy_direction` or drop at implementation) |
| superseded_at | timestamptz | yes | | |
| created_at | timestamptz | no | now() | |

Keys: PK. **Partial unique** `UNIQUE (attempt_id) WHERE superseded_at IS NULL`. UNIQUE (attempt_id, iteration). Index (subject_participant_id). Append-only except `superseded_at` (`mwf_job`). Trigger **T-result-live-attempt**: refuse INSERT when the attempt's `status = 'SUPERSEDED'` and when `subject_participant_id <> attempt.subject_participant_id` — a late result cannot land on a retired round (adversarial P2; was a service rule).
RLS: S `mine(subject_participant_id)` **only** (P3 §2) · I/U `job` · D none.
Absorbs: `ReconcilerResult` minus `guesserName/subjectName`, minus the three guidance columns.

#### `reconciler_guidance`
The abstract hints the **author** may see (P3 D8a split). · empathy · P to author (and subject) · participant (author)
| column | type | null | default | meaning |
|---|---|---|---|---|
| result_id | uuid | no | | PK, FK reconciler_result CASCADE |
| author_participant_id, subject_participant_id | uuid | no | | FK participant CASCADE (policy columns) |
| area_hint, prompt_seed | text | yes | | no partner content by construction (code constants, encrypted by R46) |
| guidance_type | guidance_type | yes | | `challenge_assumptions \| explore_breadth \| explore_deeper_feelings` (enum, work-gevt; was text) |
| created_at | timestamptz | no | now() | |

RLS: S `mine(author_participant_id) OR mine(subject_participant_id)` (P3 §2) · I `job` · U/D none.
Absorbs: `ReconcilerResult.{areaHint, guidanceType, promptSeed}`.

#### `context_share_offer`
The suggestion to the subject to share context, and what happened to it. · empathy · P to subject; the shared text is delivered as a `message` to the author · participant (subject)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| attempt_id | uuid | no | | FK empathy_attempt CASCADE |
| result_id | uuid | no | | FK reconciler_result CASCADE |
| subject_participant_id | uuid | no | | FK participant CASCADE |
| iteration | int | no | 1 | |
| status | share_offer_status | no | 'PENDING' | `PENDING \| OFFERED \| ACCEPTED \| DECLINED \| EXPIRED` (legacy `NOT_OFFERED`, `SKIPPED` dropped) |
| offer_message, suggested_content, suggested_reason | text | yes | | encrypted |
| shared_content | text | yes | | the exact approved text (encrypted); also copied into the author's `message` (kind SHARED_CONTEXT) at delivery |
| shared_at, declined_at, offered_at | timestamptz | yes | | |
| delivery_status | delivery_status | no | 'PENDING' | |
| delivered_at, seen_at | timestamptz | yes | | |
| delivery_notified_at, seen_notified_at | timestamptz | yes | | **written** by the notification path (review F4.2 fix) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. UNIQUE (attempt_id, iteration). CHECK `(status = 'ACCEPTED') = (shared_at IS NOT NULL)`; `(status = 'DECLINED') = (declined_at IS NOT NULL)`. Indexes: (subject_participant_id, status) — pending-actions badge; (result_id). The share decision is the `consent` row with `share_offer_id` (arc); no back-pointer (P0-3). `shared_content` is session-keyed (delivered); `suggested_*`/`offer_message` participant-keyed (subject's private).
RLS: S `mine(subject_participant_id)` · I `job` · U `mine(subject_participant_id)` for the response columns (status via function), `mwf_job` for delivery/notification columns · D none.
Absorbs: `ReconcilerShareOffer` minus `skippedAt`, `refinementChatUsed`; `refinedContent` → `draft(kind SHARE_CONTEXT)`.

### 1.3 Consent (1)

#### `consent`
One explicit decision by a participant to let something cross a boundary. · consent · P to the decider; the *fact* of a GRANTED consent is implied to the recipient by the delivered artefact, never by this row · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE — who decides |
| requested_by_participant_id | uuid | yes | | FK participant CASCADE — who asked (recorded for audit; grants **no** read right) |
| need_id | uuid | yes | | FK need CASCADE |
| empathy_attempt_id | uuid | yes | | FK empathy_attempt CASCADE |
| proposal_id | uuid | yes | | FK proposal CASCADE |
| share_offer_id | uuid | yes | | FK context_share_offer CASCADE |
| review_id | uuid | yes | | FK empathy_review CASCADE (feedback send) |
| target_kind | consent_target | no | *generated* | `GENERATED ALWAYS AS (CASE WHEN need_id IS NOT NULL THEN 'NEED'::consent_target … END) STORED` — Prisma declares the exact `pg_get_expr` text (§5) |
| decision | consent_decision | yes | | `GRANTED \| DENIED \| REVOKED` |
| decided_at, revoked_at | timestamptz | yes | | |
| created_at | timestamptz | no | now() | |

Keys: PK. **Exclusive arc** `CHECK (num_nonnulls(need_id, empathy_attempt_id, proposal_id, share_offer_id, review_id) = 1)`. CHECK `(decision IS NULL) = (decided_at IS NULL)` (P3 §6); `revoked_at IS NULL OR decision = 'REVOKED'`; `requested_by_participant_id IS NULL OR target_kind IN ('NEED','PROPOSAL','EMPATHY_ATTEMPT')` — a share-offer or feedback consent has no requester, so a `DENIED` decision can never be read by the author (adversarial P1-4: "declining does not disclose"). Trigger **T-consent-owner** (BEFORE INSERT/UPDATE, **invoker rights, not `SECURITY DEFINER`**): the decider owns the arc target (NEED → `need.participant_id`; EMPATHY_ATTEMPT → author; PROPOSAL → creator; SHARE_OFFER → subject; REVIEW → reviewer). Run under the caller's RLS the partner's row is invisible, so a foreign target and a nonexistent target both resolve to no owner and are rejected with **one fixed message, `consent target is not yours`, carrying no ids** — the error text is not an existence oracle (adversarial pass 2 N-4; P3 §7 strips only `detail`). Trigger **T-consent-transitions**: `decision` moves only `NULL→GRANTED|DENIED`, `GRANTED→REVOKED`. Indexes: one per arc column; (participant_id, decided_at). **No table carries a `consent_id` back-pointer** (P0-3): the arc is the only link; the arc FKs cascade from the target side, so a consent row goes only with its target or session, and `mwf_app` has no DELETE policy on it.
RLS: S `mine(participant_id)` **only** (P3 §2 bespoke `ConsentRecord` had a requester arm; it is dropped — nothing in the product needs the requester to read the decision row, and the recipient learns of a GRANT from the delivered artefact) · I `mine(participant_id)` · U `mine(participant_id)` (decision columns only, via the trigger) · D none.
Absorbs: `ConsentRecord` (polymorphic `targetType/targetId` → arc; `metadata` dropped — never written), `ConsentedContent.{consentActive, revokedAt}` (the content → `need_share`).

### 1.4 Needs, proposals, agreements, closure (10)

#### `need`
A need identified for a participant — **owner-only, always**. · needs · P · participant
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| label | text | no | | from the universal needs taxonomy (encrypted) |
| category | need_category | no | | `SAFETY, CONNECTION, AUTONOMY, RECOGNITION, MEANING, FAIRNESS` |
| evidence | ciphertext_list | no | '{}' | quotes (encrypted) |
| ai_confidence | real | no | | CHECK 0..1 |
| confirmed_at | timestamptz | yes | | user confirmed |
| locked_at | timestamptz | yes | | |
| superseded_by_need_id | uuid | yes | | FK need SET NULL |
| deleted_at | timestamptz | yes | | soft-delete inside the UI |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Indexes: (participant_id) WHERE deleted_at IS NULL; (superseded_by_need_id).
RLS: S/I/U `mine(participant_id)` · D none. **No co-participant arm.** The first draft merged `ConsentedContent` into this table with a co-participant arm plus a column grant to hide `label`/`evidence`/`ai_confidence`; that cannot work — grants are per role, the owner reads those columns through the same `mwf_app` role, so either the partner reads them off the base table or a `security_invoker` view returns zero rows to the partner and Stage 3 reveal cannot complete (adversarial P0-1 [V]; the same failure class as Phase 3's rejected `User_covisible` policy, P3 §2). The shared version is a separate S-class row:
Absorbs: `IdentifiedNeed`.

#### `need_share`
The transformed, consented version of a need that co-participants may see (the shared-vessel row). Reads of partner needs touch **this table only** — never `need`. · needs · S · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| need_id | uuid | no | | PK, FK need **RESTRICT** — a delivered copy outlives nothing it was delivered from (N-3) |
| participant_id | uuid | no | | FK participant CASCADE — the need's owner, **denormalised so the shared projection needs no join to `need`** (pass 2 N-1); set by the insert function from `need.participant_id`, never by a caller, and pinned to it by key (work-k5fk.3, 6a: `FOREIGN KEY (need_id, session_id, user_id) REFERENCES need (id, session_id, user_id)`, replacing T-need-share-owner) |
| session_id | uuid | no | | FK session CASCADE (denormalised for the membership arm; set by the function from the owner's participant) |
| category | need_category | no | | copy at share time (the partner needs the category; `label` is never copied) |
| shared_text | text | no | | The sentence the partner reads, as its owner confirmed it (encrypted, session key). M7 / AR1-8: the share preview proposes it (an AI "heat removed" rewrite, or the category's fixed line) and the owner's share sends it back (`sharedTexts`, required); the server checks only that it is 1–200 characters and carries neither the need's label nor an evidence quote verbatim (`isShareableText`), so it is the owner's own wording to share, not proof the model wrote it. Every share goes through `app.need_share`. (History: ruling R19, TS-7b, 2026-10-21, let shares *migrated* from a Stage 3 `ConsentRecord` carry the need's `label`; under OD7, 2026-10-26, nothing is migrated, so that exception is dead text and no row ever takes it.) |
| shared_at | timestamptz | no | now() | |
| revoked_at | timestamptz | yes | | |
| created_at | timestamptz | no | now() | |

Keys: PK (need_id) — a need has one share row. **Re-sharing after revocation (owner decision 2026-11-25, review schema S1, work-k5fk.33):** a revoked share is shared again *in place* by `app.need_share` — new `shared_text`, `category`, `shared_at`, `revoked_at` back to NULL — because `need_id` is the key `need_disposition` and `proposal_need` hang off (a row per share would re-key both). It needs a GRANTED consent, which can only be one decided after the revocation (`app.need_revoke_share` REVOKES every GRANTED consent of the need, and T-consent-transitions never makes a REVOKED row GRANTED again): re-sharing is an explicit act, and the consent rows are its history. CHECK `revoked_at IS NULL OR revoked_at >= shared_at`. Indexes: (session_id, revoked_at) — the partner-needs read; (participant_id). The write-side pin for the denormalised owner columns is a key since work-k5fk.3 (6a): `(need_id, session_id, user_id) → need (id, session_id, user_id)` and the seat pin `(participant_id, session_id, user_id) → participant (id, session_id, user_id)` (it replaced the trigger T-need-share-owner). Trigger **T-need-share-terminal**: `participant_id`, `session_id` immutable; a live share's `shared_text`, `category`, `shared_at` immutable and `revoked_at` only NULL→value (P3 §4 `ConsentedContent` trigger, re-homed); a revoked share changes only by a re-share (`revoked_at` → NULL with `shared_at` no earlier than the revocation). The share consent is the `consent` row with `need_id` and `decision = GRANTED` (arc; no back-pointer); revocation writes `revoked_at` here and `REVOKED` there in one transaction via `app.need_revoke_share()`.
RLS: S `mine(participant_id) OR (revoked_at IS NULL AND app.is_member(session_id) AND app.has_shared_needs(session_id))` — a co-participant's shares only while the viewer has a live share of their own (M1 / APIB-2, work-vvcv: nobody reads the partner's needs before sharing theirs); no subquery into `need`, so the co-participant's empty `need` policy cannot empty this read (N-1 [V]); the row contains nothing but the transformed text and category (P3 §2 `ConsentedContent`: "revocation must mean something") · I **`mwf_job` only**, through `app.need_share(need_id)` after the owner's GRANTED consent — the job holds the session key needed to encrypt `shared_text`; `mwf_app` has no INSERT grant (N-7) · U none for `mwf_app` (revocation via function) · D none.
Absorbs: `ConsentedContent` (`transformedContent`, `consentedAt`, `consentActive/revokedAt`; its `originalNeedId` was never written — the migration resolves the need through `consentRecordId → ConsentRecord.targetId`; `participant_id`/`session_id` filled from the resolved need) **and** (TS-7b, 2026-10-21) `ConsentRecord` rows with `targetType = IDENTIFIED_NEED` and decision GRANTED or REVOKED whose need has no `ConsentedContent`. The Stage 3 share-needs handler writes only these and never `ConsentedContent`. `shared_text` = the need label (R19, above). `shared_at` = the grant, and `revoked_at` comes from the record. Duplicate grants of one need merge into one row (R18): earliest grant, and the latest revocation once every record is revoked. (History: this whole paragraph is the TS-7/7b data move — moot under OD7, 2026-10-26.)
**Delete rule, decided once (N-3):** `need_share → need` is **RESTRICT** everywhere (this table, ERD 2.4, Conventions, the anonymisation walk). A shared need is delivered content and cannot be undelivered (D9), so on account deletion the function hard-deletes only `need` rows that have no `need_share`; a shared need keeps both rows, and its private `label`/`evidence` become unreadable when the owner's participant key is destroyed — the partner keeps `shared_text` under the session key.
**Structural consequence:** `proposal_need` references `need_share`, not `need` — a proposal can only address a need that has crossed the boundary, and the coverage and closure views can never name an unshared need id (adversarial P0-1, P1-15).

#### `need_disposition`
How a participant dispositions a need during repair (own or co-participant's). · needs · P · none (enum + note; note encrypted)
| column | type | null | default | meaning |
|---|---|---|---|---|
| participant_id | uuid | no | | FK participant CASCADE — whose walkthrough |
| need_id | uuid | no | | FK need_share CASCADE — dispositions are over shared needs (own or co-participant's) |
| status | need_disposition_status | no | 'OPEN' | `OPEN \| COVERED \| PARTIAL \| SKIPPED` — the walkthrough's |
| is_current | boolean | no | false | the need the walkthrough is on |
| declined_at | timestamptz | yes | | "leave for now" (a fact apart from `status`, so the walkthrough and the decline never overwrite each other; work-k5fk.34) |
| note | text | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK (participant_id, need_id). **Partial unique** `UNIQUE (participant_id) WHERE is_current` — one current need per walkthrough. Index (need_id).
RLS: S/I/U `mine(participant_id)` · D `mine(participant_id)`.
Absorbs: `gatesSatisfied.{currentNeedId, coveredNeedIds, skippedNeedIds}` (walkthrough), `Stage4NeedDeclination` (→ `declined_at`; was the DECLINED status until work-k5fk.34, which made it a separate fact). `Stage4NeedCoverage` is **not** absorbed: it has no dispositioning user (only the need's `sourceUserId`) and its status is computed from proposals and choices — it becomes `v_need_coverage` only (adversarial P2). The walkthrough `phase` becomes `participant_milestone` keys (`repair_walkthrough_started`, `choices_shared`).

#### `proposal`
A repair idea for one or more shared needs. · proposals · P (either kind, until its creator shares it: H3, work-3q76) then S · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id | uuid | no | | FK session CASCADE |
| created_by_participant_id | uuid | yes | | FK participant CASCADE; NULL for AI |
| source | proposal_source | no | 'USER_SUBMITTED' | `USER_SUBMITTED \| AI_SUGGESTED \| CURATED \| AI_CAPTURED \| AI_SUBCHAT` (AI_CAPTURED: the model's typed block in the creator's chat; AI_SUBCHAT: a sub-chat candidate the creator accepted — both private drafts) |
| kind | proposal_kind | no | 'SHARED_PROPOSAL' | `SHARED_PROPOSAL \| INDIVIDUAL_COMMITMENT` |
| status | proposal_status | no | 'ACTIVE' | `ACTIVE \| REVISED \| REMOVED \| CONVERTED_TO_AGREEMENT` |
| description | text | no | | encrypted |
| duration, measure_of_success | text | yes | | |
| unresolved_need_labels | ciphertext_list | no | '{}' | labels from `needsAddressed[]` the migration could not match to a `need_share` (kept as text). **Moot under OD7 (2026-10-26):** nothing is migrated, so the column starts empty everywhere; whether the application ever writes it is for the rewrite to decide |
| removed_at | timestamptz | yes | | |
| removed_by_participant_id | uuid | yes | | FK participant CASCADE |
| shared_at | timestamptz | yes | | when its creator shared it with co-participants (`app.proposal_share`), either kind; set once, never cleared. NULL = a private draft (H3, work-3q76) |
| substance_version | integer | no | 1 | +1 per edit of description / duration / measure_of_success / kind before conversion (T-proposal-substance-version alone); a choice names the version it was made on (work-k5fk.39 F4) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. CHECK `(status = 'REMOVED') = (removed_at IS NOT NULL)` (the CHECK `kind = 'INDIVIDUAL_COMMITMENT' OR shared_at IS NULL` and the column `removal_reason` are gone: H3, work-3q76). Indexes: (session_id, status); (created_by_participant_id). **No FK into `message`**: `captured_from_message_id` pointed an S-class row at a private `message` id (adversarial P2); the capture lineage is recorded in `proposal_revision.before/after` (content), not by id. No `consent_id` back-pointer (P0-3).
RLS: S `app.is_member(session_id) AND (mine(created_by_participant_id) OR shared_at IS NOT NULL)` · I `app.is_member(session_id)` with `created_by_participant_id` pinned · U creator, or either member on a SHARED_PROPOSAL its creator shared (owner decision Q2: refine through the sub-chat); `t_proposal_app_moves`: the creator never changes, the kind changes only on the creator's unshared draft, only the creator removes or restores · `shared_at` only through `app.proposal_share` (creator, ACTIVE or REVISED) · D none. (H3, work-3q76.)
Absorbs: `StrategyProposal` minus `needsAddressed[]` (→ `proposal_need`), `parentProposalId`, `coverageSummary`, `consentRecordId` (never written), `capturedFromMessageId` (written, never read).

#### `proposal_need`
Which needs a proposal addresses. · proposals · S · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| proposal_id | uuid | no | | FK proposal CASCADE |
| need_id | uuid | no | | FK **need_share** CASCADE — only a shared need can be addressed (P0-1) |
| created_at | timestamptz | no | now() | |

Keys: PK (proposal_id, need_id). Index (need_id).
RLS: S via parent proposal (hop) · I/D the proposal's creator, or either member on a shared SHARED_PROPOSAL · U none.
Absorbs: `StrategyProposalNeed` + resolvable entries of `StrategyProposal.needsAddressed[]`, both filtered to needs with a `need_share` row (TS-7b, 2026-10-21: either source — `ConsentedContent` or a Stage 3 `ConsentRecord`) (unshared matches are reported by the migration and kept as `unresolved_need_labels`). (History: the data-move mapping; moot under OD7, 2026-10-26.)

#### `proposal_choice`
A participant's willingness on a proposal, append-only (work-k5fk.39). · proposals · P until the row is shared (`shared_at`), then S · **session** (the row exists to be revealed; an unshared choice is hard-deleted by the tombstone path, not shredded — adversarial P1-3)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | one row of the participant's stance history |
| proposal_id | uuid | no | | FK proposal CASCADE |
| session_id, user_id | uuid | no | | the participant (work-k5fk.3) |
| decision | choice_decision | no | | `WILLING \| NOT_WILLING` |
| note | text | yes | | encrypted |
| shared_at | timestamptz | yes | | when its participant shared the row (`app.choices_share`); set once, never cleared |
| replaced_at | timestamptz | yes | | when it stopped being the current stance; NULL: current |
| replaced_reason | choice_replaced_reason | yes | | `REVISED` (chosen again) \| `PROPOSAL_EDITED` (T-proposal-substance-edit) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK id. Unique partial `sql_choice_one_current` (proposal_id, session_id, user_id) WHERE replaced_at IS NULL. Index (session_id, user_id), (proposal_id). CHECK replaced_at and replaced_reason together.
RLS: S `mine OR (shared_at IS NOT NULL AND co-participant AND app.has_shared_choices(session) AND proposal visible)` — the viewer reads a partner's stance only once they have shared one of their own (APIB-3, keyed on rows, not on the self-assertable milestone); per row, so a replaced shared row stays readable as an earlier stance and a private revision never is (was: every row once the chooser reached `choices_shared`). No I/U/D for the app: `app.choice_set` (replace the current row, add a new one, at the proposal's `substance_version` the chooser read — MWC01 otherwise; stamps `clock_timestamp()`), `app.choices_share` (stamp the current unshared rows on shared proposals only; a stance on a draft stays private) and T-proposal-substance-edit write it, as `mwf_definer`; T-choice-append-only refuses rewriting a stance, clearing or moving a share stamp or a replacement, and sharing a replaced row.
Absorbs: `Stage4ProposalSelection`, `Agreement.agreedByA/agreedByB` (as evidence), `StrategyRanking` is **not** absorbed (dropped, A-Q4-adjacent: ranking is not in the product flow).

#### `proposal_revision`
Append-only audit of proposal changes. · proposals · S · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| proposal_id | uuid | no | | FK proposal CASCADE |
| actor_participant_id | uuid | yes | | FK participant CASCADE; NULL = AI/system |
| action | revision_action | no | | `CREATED, REVISED, REMOVED, RESTORED, CONVERTED, CAPTURE_SKIPPED, COVERED, SUBCHAT_REFINED` |
| before, after | proposal_snapshot_json_schema | yes | | encrypted envelope (domain `proposal_snapshot_json_schema`: object, the envelope rule) |
| reason | proposal_revision_reason | yes | | app markers only (R47): `MUTUAL_CLOSURE` (enum, work-gevt; was text; the legacy agreement markers went with their routes, work-k5fk.39) |
| created_at | timestamptz | no | now() | |

Keys: PK. Index (proposal_id, created_at). Append-only. No FK into `message` (S-class row must not name a private message id — adversarial P2); the triggering text, where needed, is in `before`/`after`.
RLS: S via proposal (hop) · I `member` (actor pinned) or `job` · U/D none.
Absorbs: `Stage4ProposalRevision` (`sessionId` dropped — via proposal; `messageId` dropped; `action` normalised).

#### `agreement`
A proposal all willing parties have accepted (D4). · agreements · S · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id | uuid | no | | FK session CASCADE |
| proposal_id | uuid | no | | FK proposal RESTRICT |
| type | agreement_type | no | | `MICRO_EXPERIMENT \| COMMITMENT \| CHECK_IN \| HYBRID` |
| status | agreement_status | no | 'AGREED' | `AGREED \| IN_PROGRESS \| COMPLETED \| ABANDONED` (`PROPOSED` dropped — a proposal is a proposal) |
| description | text | no | | snapshot at conversion (encrypted) |
| duration, measure_of_success | text | yes | | |
| follow_up_at | timestamptz | yes | | |
| completed_at | timestamptz | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. UNIQUE (proposal_id) — one agreement per proposal. Index (session_id, status). Trigger **T-agreement-parties**: a `DEFERRABLE INITIALLY DEFERRED` constraint trigger on `agreement_party` (and on `agreement` INSERT) checking at commit that (i) the party set equals the set of human participants of the session with `left_at IS NULL` at creation — under N the agreement names everyone, no subset agreements (owner: "what the 2-participant system does, applied across N"); (ii) every party has a current, shared `proposal_choice = WILLING` on the proposal (D4; work-k5fk.39). Deferred because the parties are inserted after the agreement row (adversarial P2).
RLS: S `member(session_id)` · I `job` (the mutual-willingness path, P3 D6) · U `job` (status) · D none.
Absorbs: `Agreement` minus `agreedByA/B/agreedAt` (→ `agreement_party`), minus `sharedVesselId`.

#### `agreement_party`
Who is party to an agreement. · agreements · S · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| agreement_id | uuid | no | | FK agreement CASCADE |
| participant_id | uuid | no | | FK participant CASCADE |
| agreed_at | timestamptz | no | now() | |

Keys: PK (agreement_id, participant_id). Index (participant_id).
RLS: S via agreement (hop) · I `job` · U/D none.
Absorbs: `Agreement.agreedByA/agreedByB/agreedAt`, `CommonGround.confirmedByA/B` (table dropped).

#### `session_closure`
How the repair stage ended. · closure · S · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| session_id | uuid | no | | PK, FK session CASCADE |
| kind | closure_kind | no | | `SHARED_AGREEMENT \| NO_SHARED_AGREEMENT` |
| reason | closure_reason | no | | `MUTUAL_SELECTION \| NO_OVERLAP \| BOUNDARY_HONORED \| USER_STOPPED` |
| summary | text | no | | encrypted |
| closed_by_participant_id | uuid | yes | | FK participant CASCADE; NULL = auto-closure |
| check_in_at | timestamptz | yes | | |
| closed_at | timestamptz | no | now() | |
| created_at | timestamptz | no | now() | |

Keys: PK (session_id). Append-only. The three id arrays are `v_session_closure_items`.
RLS: S `member(session_id)` · I `job` · U/D none.
Absorbs: `Stage4Closure` minus `sharedAgreementIds`, `individualProposalIds`, `openNeedIds`.

### 1.5 Follow-up (was Tending) (4)

#### `follow_up`
A scheduled or user-initiated check-in on an agreement or individual commitment. · follow_up · S (shared scope) / P (individual) · session
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id | uuid | no | | FK session CASCADE |
| agreement_id | uuid | yes | | FK agreement CASCADE |
| proposal_id | uuid | yes | | FK proposal CASCADE — individual commitment without an agreement |
| type | follow_up_type | no | | `SCHEDULED_SHARED_AGREEMENT \| SCHEDULED_INDIVIDUAL_COMMITMENT \| USER_INITIATED_REENTRY` |
| scope | follow_up_scope | no | 'SHARED' | `SHARED \| INDIVIDUAL` |
| owner_participant_id | uuid | yes | | FK participant CASCADE (INDIVIDUAL) |
| opted_in_shared | boolean | no | false | |
| status | follow_up_status | no | 'SCHEDULED' | `SCHEDULED, OPEN, PARTIAL, COMPLETED, EXPIRED, CANCELLED` |
| scheduled_for | timestamptz | yes | | |
| response_deadline_at | timestamptz | yes | | replaces the coordination cycle's deadline |
| opened_at, completed_at | timestamptz | yes | | |
| summary | text | yes | | encrypted |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. CHECK `(scope = 'INDIVIDUAL') = (owner_participant_id IS NOT NULL)`; `num_nonnulls(agreement_id, proposal_id) <= 1`. Indexes: (scheduled_for) WHERE status = 'SCHEDULED' — the open-due job; (session_id, status); (agreement_id); (owner_participant_id).
RLS: S `member(session_id) AND (scope = 'SHARED' OR mine(owner_participant_id) OR opted_in_shared)` · I `member` / `job` (scheduler) · U owner or `job` (status) · D none.
Absorbs: `TendingEntry`; `TendingCoordinationCycle` (→ `response_deadline_at` + `v_follow_up_cycle`).

#### `follow_up_checkin`
One participant's check-in submission, with its structured answers as a document. · follow_up · P for INDIVIDUAL scope, S for SHARED scope · **session** key for both (a SHARED check-in is read by the co-participant and must survive the author's shred — D9; an INDIVIDUAL one is hard-deleted by the tombstone path — adversarial P1-3)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| follow_up_id | uuid | no | | FK follow_up CASCADE |
| participant_id | uuid | no | | FK participant CASCADE |
| next_action | next_action | yes | | `FULL_CLOSURE, EXTEND, ADJUST_COMMITMENT, REOPEN_STRATEGY_WORK, NEW_PROCESS, PARTIAL_CLOSURE` |
| continue_choice | continue_choice | yes | | `ANOTHER_ROUND, EXTEND, NEW_PROCESS, PARTIAL_CLOSURE, FULL_CLOSURE` |
| reflection_summary | text | yes | | encrypted |
| payload | checkin_payload_json_schema | no | '{}' | encrypted envelope (domain `checkin_payload_json_schema`: object, the envelope rule); contract `FollowUpCheckinPayload` in `shared/` — keys `entryOutcomes[]`, `needOutcomes[]`, `adjustments[]`, `partialClosures[]`, `responses[]`, `carriedNotes[]` (the between-period notes the participant chose to share, copied in at submit); validated by zod on write; envelope trigger `t_jsonb_envelope` |
| submitted_at | timestamptz | no | now() | |
| created_at | timestamptz | no | now() | |

Keys: PK. UNIQUE (follow_up_id, participant_id). Index (participant_id, submitted_at). Append-only.
RLS: S `mine(participant_id) OR (follow_up is SHARED scope AND member)` · I `mine(participant_id)` · U/D none.
Absorbs: `TendingCheckin`, `TendingResponse`, `TendingEntryOutcome`, `TendingNeedOutcome`, `TendingAdjustment`, `TendingResponsePartialClosure` (the five become arrays in `payload`; their enums become zod unions in `shared/`).

#### `follow_up_note`
A private between-period note; sharing it means copying it into a check-in. · follow_up · P · participant
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| participant_id | uuid | no | | FK participant CASCADE |
| content | text | no | | encrypted (participant key) |
| carry_forward | boolean | no | false | |
| carried_into_checkin_id | uuid | yes | | FK follow_up_checkin SET NULL — set when the note was copied into `payload.carriedNotes[]` |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Indexes: (participant_id, created_at); (carried_into_checkin_id).
RLS: S/I/U/D `mine(participant_id)` — **no co-participant arm**; the shared copy lives in the session-keyed check-in payload, so the key class never contradicts the read arm (adversarial P1-3).
Absorbs: `TendingBetweenPeriodNote` (`consentToShareWithPartner/shareConsentAt` → the copy into the check-in; `selectedForCheckinId` → `carried_into_checkin_id`).

#### `reminder`
A scheduled nudge for one user. · follow_up · U (delivery is personal) · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| user_id | uuid | no | | FK user RESTRICT |
| follow_up_id | uuid | yes | | FK follow_up CASCADE |
| scope | reminder_scope | no | 'PRIVATE' | `PRIVATE \| SHARED` |
| remind_at | timestamptz | no | | |
| cadence | reminder_cadence | yes | | `ONCE \| WEEKLY \| MONTHLY \| EVERY_COUPLE_MONTHS` — a recurrence choice, not an interval; NULL and ONCE are one-shot (enum, work-gevt; was text) |
| note | text | yes | | |
| status | reminder_status | no | 'SCHEDULED' | `SCHEDULED \| DELIVERED \| CANCELLED` |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Indexes: (remind_at) WHERE status = 'SCHEDULED' — the delivery job; (user_id, remind_at); (follow_up_id).
RLS: S/I/U/D `user_id = me` (P3 shape A); `status → DELIVERED` by `mwf_job`.
Absorbs: `TendingReminder`.

### 1.6 Reflection — Inner Work (4)

Structurally outside the session boundary (D2): nothing in §1.1–1.5 or §1.3 may FK these tables; CI assertion over `pg_constraint`.

#### `reflection`
A private self-reflection thread. · reflection · U · user
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| user_id | uuid | no | | FK user RESTRICT |
| title | text | yes | | encrypted |
| theme | text | yes | | detected theme: free LLM text, not a taxonomy (grouped by exact string in `v_reflection_theme`) |
| status | reflection_status | no | 'ACTIVE' | `ACTIVE \| COMPLETED \| ARCHIVED` |
| summary | text | yes | | encrypted |
| summary_doc | reflection_summary_json_schema | yes | | rolling summary (was JSON-in-text); encrypted envelope (domain `reflection_summary_json_schema`: object, the envelope rule) |
| linked_session_id | uuid | yes | | FK session SET NULL — **context only**; grants no visibility either way |
| linked_at | timestamptz | yes | | when the link was made (replaces `linkedAtStage`) |
| context_snapshot | text | yes | | point-in-time partner-session context (encrypted) |
| distilled_at | timestamptz | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Indexes: (user_id, updated_at) — list; (linked_session_id); (user_id, theme) — `v_reflection_theme`.
RLS: S/I/U/D `user_id = me` (P3 shape A). No session-side policy ever reaches it.
Absorbs: `InnerWorkSession` minus `linkedAtStage`, `linkedTrigger` (stale), `contentEmbedding` (D8), `linkedAtMessageId` (→ `reflection_message.branch_of_message_id` is **not** carried: it pointed at an inner-work message, keep as `linked_at` only).

#### `reflection_message`
· reflection · U · user
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| reflection_id | uuid | no | | FK reflection CASCADE |
| role | message_role | no | | `USER \| AI \| SYSTEM` |
| content | text | no | | encrypted |
| created_at | timestamptz | no | now() | |

Keys: PK. Index (reflection_id, created_at). Append-only. CHECK `role NOT IN ('AI','SYSTEM') OR true` — no sender column here; author is the reflection's user by construction.
RLS: S/I via `reflection.user_id = me` (shape D) · U/D none.
Absorbs: `InnerWorkMessage`.

#### `takeaway`
Distilled insight/action/intention from a reflection. · reflection · U · user
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| reflection_id | uuid | no | | FK reflection CASCADE |
| content | text | no | | encrypted |
| theme | text | yes | | |
| source | takeaway_source | no | 'AI' | `AI \| USER` |
| type | takeaway_type | no | 'INSIGHT' | `INSIGHT \| ACTION_ITEM \| INTENTION` |
| position | int | no | 0 | |
| resolved_at | timestamptz | yes | | |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Index (reflection_id, position). RLS: via reflection (shape D).
Absorbs: `SessionTakeaway` minus `embedding` (D8: encrypted vector blob in the app, or dropped until the knowledge-base search is rebuilt — plan §5).

#### `takeaway_link`
· reflection · U · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| source_id, target_id | uuid | no | | FK takeaway CASCADE |
| link_type | takeaway_link_type | no | | `AI_SEMANTIC \| USER_MANUAL` |
| similarity | real | yes | | |
| created_at | timestamptz | no | now() | |

Keys: PK (source_id, target_id). CHECK `source_id <> target_id`. Index (target_id). RLS: via source takeaway (shape D2).
Absorbs: `TakeawayLink`.

### 1.7 User, preferences, feature state (6)

#### `user`
Identity only. · user · U · none (identity is plaintext; `email` is a lookup key; the sign-in subject is in `user_identity`, work-k5fk.1)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| kind | user_kind | no | 'human' | `human`, `ai` (exactly one row, seeded: `app.ai_user_id()`, `sql_user_one_ai`) or `persona` (a `persona` row names its human owner) — work-k5fk.3 |
| email | email | yes | | set exactly for a human (CHECK); UNIQUE (exact; the value is canonical: trimmed, NFC, lowercase — domain `email`, work-k5fk.5); a plus-address is a different address; length ≤ 254 (the RFC 5321 bound) |
| first_name, last_name | text | yes | | |
| name | text | yes | *generated* | `GENERATED ALWAYS AS (nullif(trim(coalesce(first_name,'') \|\| ' ' \|\| coalesce(last_name,'')), '')) STORED` |
| deleted_at | timestamptz | yes | | the tombstone (P3 D9) |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK; UNIQUE (email), (id, kind) — the target of the kind-carrying FKs (pattern K). CHECK `(kind = 'human') = (email IS NOT NULL)`; CHECK `deleted_at IS NULL OR kind <> 'human' OR email COLLATE "C" LIKE 'deleted+%@invalid'` — a tombstone is scrubbed to `deleted+<id>@invalid` (`.invalid` is reserved, RFC 2606) and its `user_identity` rows are deleted.

`user_identity (provider identity_provider, subject text, user_id, user_kind = 'human', created_at, last_seen_at)` — PK (provider, subject); UNIQUE (user_id, provider); FK (user_id, user_kind) → user (id, kind) RESTRICT; CHECK a `clerk` subject `^user_[A-Za-z0-9]{1,64}$` (Clerk issues `user_` + a 27-character KSUID but does not promise the length), an `e2e` subject `^e2e_[a-z0-9_-]{1,64}$`. Written only by `app.create_user`, read only by `app.resolve_user` (both `mwf_auth`), deleted by the walk; no `mwf_app` privilege.

`persona (user_id, kind = 'persona', owner_user_id, owner_kind = 'human', created_at)` — PK (user_id, kind) (the FK's columns: Prisma models the one-to-one only on a unique FK; `kind` is CHECK-pinned, so it equals a `user_id` key); FK (user_id, kind) and (owner_user_id, owner_kind) → user (id, kind) RESTRICT; index (owner_user_id). The owner's account deletion scrubs the persona's names and soft-deletes it.
RLS: S `id = me`; co-participant display name comes from `participant.display_name`, never from this table (P3 §2 bespoke `User`) · I `mwf_auth` only (P3 §5) · U `id = me` (names) · D none.
Absorbs: `User` identity columns. Drops `pushToken`, `biometric*` (→ `user_device`), the four jsonb (→ `user_preferences`, `ai_memory`), `lastMoodIntensity` (→ view).

#### `user_device`
A registered device: push token, biometric enrolment. · user · U · none
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| user_id | uuid | no | | FK user RESTRICT |
| push_token | push_token | yes | | domain: 1–512 characters, no whitespace or control character; the provider's format is checked by the app |
| platform | device_platform | yes | | `ios \| android \| web` |
| biometric_enabled | boolean | no | false | |
| biometric_enrolled_at | timestamptz | yes | | |
| auth_session_id | auth_session_ref | yes | | the Clerk sign-in (`sid`) that registered the token, from the verified token; set only with a token (CHECK). Push is sent only while that sign-in is active (owner decision 2026-12-14) |
| last_seen_at | timestamptz | yes | | when the token was last registered; push skips tokens older than 90 days |
| created_at, updated_at | timestamptz | no | now() | |

Writes: `mwf_app` writes only the biometric columns; tokens go through `app.claim_push_token` / `app.release_push_tokens` (AR1-13). Keys: PK. UNIQUE (push_token) WHERE push_token IS NOT NULL — Expo tokens are per install, and an install has one holder: `app.claim_push_token` moves the token to the account that registers it (M17, work-vvcv; was UNIQUE (user_id, push_token), adversarial P2, so two accounts on one device both held it and the second received the first's pushes). Index (user_id).
RLS: `user_id = me` for all four (shape A). Tombstone scrub deletes rows.
Absorbs: `User.{pushToken, biometricEnabled, biometricEnrolledAt}` (one row per user at migration — moot under OD7, 2026-10-26: nothing is copied; multi-device later).

#### `user_preferences`
The three preference documents, one row per user. · user · U · none (settings, not content)
| column | type | null | default | meaning |
|---|---|---|---|---|
| user_id | uuid | no | | PK, FK user RESTRICT |
| doc | preferences_json_schema | no | '{}' | domain `preferences_json_schema`: an object with `memory`, `notifications`, `privacy`; shapes are `MemoryPreferencesDTO`, `NotificationPreferencesDTO`, `PrivacyPreferencesDTO` (`shared/src/dto/auth.ts`); trigger `t_doc_schema` against `app.json_schema` `user_preferences` |
| doc_schema_version | schema_version (smallint) | no | 1 | the `app.json_schema` version `doc` conforms to (work-k5fk.8) |
| updated_at | timestamptz | no | now() | |

RLS: `user_id = me`. Absorbs: `User.{memoryPreferences, notificationPreferences, privacyPreferences}`.

#### `user_memory`
"Things to always remember" — user-approved standing instructions. · user · U (optionally session-scoped) · user
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| user_id | uuid | no | | FK user RESTRICT |
| session_id | uuid | yes | | FK session CASCADE; NULL = global |
| content | text | no | | encrypted |
| category | memory_category | no | | `AI_NAME, LANGUAGE, COMMUNICATION, PERSONAL_INFO, RELATIONSHIP, PREFERENCE` |
| status | memory_status | no | 'ACTIVE' | `ACTIVE \| PENDING \| REJECTED` |
| source | memory_source | no | 'USER_APPROVED' | |
| suggested_text | text | yes | | AI's original if edited |
| created_at, updated_at | timestamptz | no | now() | |

Keys: PK. Indexes: (user_id, status); (session_id). RLS: `user_id = me`. Absorbs: `UserMemory`.

#### `feature_state`
One document per wellbeing feature per user (A-Q4). · user · U · user
| column | type | null | default | meaning |
|---|---|---|---|---|
| user_id | uuid | no | | FK user RESTRICT |
| feature | wellbeing_feature | no | | `meditation \| gratitude \| needs_assessment \| people` (enum, work-gevt; was a CHECK IN list) |
| doc | feature_state_json_schema | no | '{}' | encrypted envelope (domain `feature_state_json_schema`: object, the envelope rule); one zod contract per feature in `shared/src/dto/feature-state.ts` (meditation: `sessions[], scripts[], preferences, stats`; gratitude: `entries[], preferences`; needs_assessment: `scores[], state`; people: `persons[]` with `mentions[]`); envelope trigger `t_jsonb_envelope` |
| updated_at | timestamptz | no | now() | |

Keys: PK (user_id, feature). No other index (never filtered inside the document by SQL — that is the criterion). RLS: `user_id = me`.
Absorbs: `MeditationSession`, `MeditationStats`, `MeditationFavorite`, `MeditationPreferences`, `SavedMeditation`, `GratitudeEntry`, `GratitudePreferences`, `NeedScore`, `NeedsAssessmentState`, `Person`, `PersonMention`; the `Need` taxonomy → `shared/src/constants/needs.ts`. `Insight`, `RecurringTheme`, `GlobalLibraryItem`: dropped (never populated / derivable).

#### `user_key`
Per-user envelope key (P3 §8.6). Same columns as `session_key` with `user_id` FK user RESTRICT; `UNIQUE (user_id) WHERE destroyed_at IS NULL`. RLS: `user_id = me` SELECT, INSERT once; `destroyed_at` by `mwf_job` (the shred at account deletion).

### 1.8 Telemetry (1)

#### `brain_activity`
LLM/embedding call log. · telemetry · T · none (short retention instead — P3 §7; `input`/`output` to be added to the field map under the session key where `session_id` is set, else purged within days)
| column | type | null | default | meaning |
|---|---|---|---|---|
| id | uuid | no | uuidv7() | |
| session_id | uuid | yes | | FK session CASCADE |
| reflection_id | uuid | yes | | FK reflection CASCADE — the one permitted FK *into* the reflection cluster, telemetry-only, no `mwf_app` grant |
| participant_id | uuid | yes | | FK participant CASCADE — whose turn (new; enables per-participant prompt audit) |
| turn_id | text | yes | | correlation |
| activity_type | activity_type | no | | `LLM_CALL \| EMBEDDING \| RETRIEVAL \| TOOL_USE` |
| call_type | brain_call_type | yes | | 19 members, unchanged |
| model | text | no | | |
| input, output | llm_call_input_json_schema, llm_call_output_json_schema | yes | | encrypted envelopes (domains: object, the envelope rule) |
| metadata | activity_metadata_json_schema | yes | | ops-readable telemetry; domain: an object of exactly the `types/turn-trace.ts` whitelist (`app.activity_metadata_violation`) |
| token_count_input, token_count_output, duration_ms | int | no | 0 | |
| cost | numeric(10,6) | no | 0 | |
| status | activity_status | no | 'PENDING' | |
| created_at, completed_at | timestamptz | — | | |

Keys: PK. Indexes: (session_id), (reflection_id), (turn_id), (created_at) — retention sweep.
RLS: enabled, **no policies, all `mwf_app` grants revoked** (P3 §1.1); `mwf_job` writes, `mwf_ops` reads.
Absorbs: `BrainActivity` (`innerWorkSessionId` → `reflection_id`).

---

## 2. ERDs per cluster

### 2.1 Core / session
```mermaid
erDiagram
    user ||--o{ user_contact : "RESTRICT (owner, contact)"
    session ||--o{ live_session_pair : "PK: one live session per human pair"
    session |o--o{ session : "previous_session_id"
    session ||--|{ participant : "human | modeled"
    user |o--o{ participant : "NULL for modeled"
    session ||--o{ invitation : ""
    participant ||--o{ invitation : "invited_by"
    participant ||--|| conversation : "MAIN (exactly one)"
    participant ||--o{ conversation : "SUBCHAT (0..n)"
    conversation ||--o{ message : ""
    participant |o--o{ message : "sender (NULL = AI/SYSTEM)"
    participant ||--o| conversation_read_state : ""
    participant ||--o{ draft : "EMPATHY (about participant) | VALIDATION_FEEDBACK (attempt) | SHARE_CONTEXT (offer)"
    milestone ||--o{ participant_milestone : "lookup"
    participant ||--o{ participant_milestone : ""
    participant ||--o{ ai_memory : "SUMMARY | NOTABLE_FACTS"
    user ||--o{ ai_memory : "GLOBAL_FACTS"
    participant ||--o{ mood_reading : ""
    participant ||--o{ regulation_event : ""
    session ||--o| session_key : ""
    participant ||--o| participant_key : ""
```

### 2.2 Empathy and reconciler
```mermaid
erDiagram
    participant ||--o{ empathy_attempt : "author"
    participant ||--o{ empathy_attempt : "subject (CHECK <> author)"
    empathy_attempt |o--o| empathy_attempt : "supersedes (round n-1)"
    empathy_attempt ||--o{ reconciler_result : "one current (partial unique)"
    reconciler_result ||--o| reconciler_guidance : "author-visible hints"
    empathy_attempt ||--o{ context_share_offer : "to subject"
    reconciler_result ||--o{ context_share_offer : ""
    empathy_attempt ||--o| empathy_review : "by subject"
    message }o--o| empathy_attempt : "source_attempt_id (delivered statement / feedback)"
```

### 2.3 Consent
```mermaid
erDiagram
    participant ||--o{ consent : "participant_id (decider; sole read arm)"
    participant |o--o{ consent : "requested_by (audit only; NEED/PROPOSAL/EMPATHY_ATTEMPT only)"
    consent |o--|| need : "arc"
    consent |o--|| empathy_attempt : "arc"
    consent |o--|| proposal : "arc"
    consent |o--|| context_share_offer : "arc"
    consent |o--|| empathy_review : "arc (feedback send)"
```

### 2.4 Needs, proposals, agreements, closure
```mermaid
erDiagram
    participant ||--o{ need : "owner-only, always"
    need |o--o{ need : "superseded_by"
    need ||--o| need_share : "S-class: shared_text + owner participant_id; RESTRICT"
    session ||--o{ need_share : ""
    participant ||--o{ need_disposition : ""
    need_share ||--o{ need_disposition : ""
    session ||--o{ proposal : ""
    participant |o--o{ proposal : "created_by (NULL = AI)"
    proposal ||--o{ proposal_need : ""
    need_share ||--o{ proposal_need : "only shared needs"
    proposal ||--o{ proposal_choice : ""
    participant ||--o{ proposal_choice : "WILLING | NOT_WILLING"
    proposal ||--o{ proposal_revision : "append-only"
    proposal ||--o| agreement : "RESTRICT; one per proposal"
    agreement ||--|{ agreement_party : ""
    participant ||--o{ agreement_party : ""
    session ||--o| session_closure : ""
```

### 2.5 Follow-up
```mermaid
erDiagram
    session ||--o{ follow_up : ""
    agreement |o--o{ follow_up : ""
    proposal |o--o{ follow_up : "individual commitment"
    participant |o--o{ follow_up : "owner (INDIVIDUAL)"
    follow_up ||--o{ follow_up_checkin : "payload jsonb"
    participant ||--o{ follow_up_checkin : ""
    participant ||--o{ follow_up_note : ""
    follow_up_checkin |o--o{ follow_up_note : "selected_for"
    user ||--o{ reminder : ""
    follow_up |o--o{ reminder : ""
```

### 2.6 Reflection (Inner Work)
```mermaid
erDiagram
    user ||--o{ reflection : "user-owned"
    session |o--o{ reflection : "linked_session_id: context only"
    reflection ||--o{ reflection_message : ""
    reflection ||--o{ takeaway : ""
    takeaway ||--o{ takeaway_link : "source"
    takeaway ||--o{ takeaway_link : "target"
    reflection |o--o{ brain_activity : "telemetry only"
```

### 2.7 User, preferences, feature state
```mermaid
erDiagram
    user ||--o{ user_device : ""
    user ||--o| user_preferences : "memory | notifications | privacy"
    user ||--o{ user_memory : ""
    session |o--o{ user_memory : "optional scope"
    user ||--o{ feature_state : "meditation | gratitude | needs_assessment | people"
    user ||--o| user_key : ""
```

### 2.8 Telemetry
```mermaid
erDiagram
    session |o--o{ brain_activity : ""
    participant |o--o{ brain_activity : ""
    reflection |o--o{ brain_activity : ""
```

---

## 3. Enums and lookups

| Enum (Postgres type) | Members | From |
|---|---|---|
| `session_status` | CREATED, INVITED, ACTIVE, RESOLVED, ABANDONED, ARCHIVED | `SessionStatus` minus WAITING, PAUSED |
| `participant_kind` | — | gone (work-k5fk.3): `participant.kind` is `user_kind`, pinned to the user's |
| `conversation_kind` / `conversation_status` / `subchat_anchor` | MAIN, SUBCHAT / ACTIVE, RESOLVED / NEEDS_BRAINSTORM, PROPOSAL_REFINEMENT, NO_OVERLAP | `Stage4SubChat*` |
| `message_role` | USER, AI, SYSTEM | `MessageRole` split |
| `message_kind` | CHAT, EMPATHY_STATEMENT, EMPATHY_REVEAL_INTRO, SHARED_CONTEXT, VALIDATION_FEEDBACK, SHARE_SUGGESTION, EMPATHY_VALIDATION_PROMPT | `MessageRole` split |
| `message_dedupe_key` | STAGE2_VALIDATED_WAIT, STAGE4_HANDOFF_BRIDGE | new (work-fdc1): replaced `message.content_hash` and its domain `sha256_hex` (work-gevt), both dropped |
| `draft_kind` | EMPATHY, VALIDATION_FEEDBACK, SHARE_CONTEXT | new |
| `milestone_scope` | participant, session | new |
| `ai_memory_kind` | SUMMARY, NOTABLE_FACTS, GLOBAL_FACTS | new |
| `regulation_type` | BREATHING_EXERCISE, BODY_SCAN, GROUNDING, PAUSE_SESSION | `ExerciseType` |
| `invitation_status` | PENDING, ACCEPTED, DECLINED, EXPIRED | unchanged |
| `empathy_status` | HELD, AWAITING_SHARING, REFINING, READY, REVEALED, VALIDATED, SUPERSEDED | minus ANALYZING, NEEDS_WORK (never set) |
| `delivery_status` | PENDING, DELIVERED, SEEN | unchanged |
| `share_offer_status` | PENDING, OFFERED, ACCEPTED, DECLINED, EXPIRED | minus NOT_OFFERED, SKIPPED |
| `gap_severity` | NONE, MINOR, MODERATE, SIGNIFICANT | was lowercase text |
| `recommender_action` | PROCEED, OFFER_OPTIONAL, OFFER_SHARING | was text |
| `consent_target` (generated) / `consent_decision` | NEED, EMPATHY_ATTEMPT, PROPOSAL, SHARE_OFFER, REVIEW / GRANTED, DENIED, REVOKED | `ConsentContentType` (7 → 5 real targets) |
| `need_category` | SAFETY, CONNECTION, AUTONOMY, RECOGNITION, MEANING, FAIRNESS | unchanged |
| `need_disposition_status` | OPEN, COVERED, PARTIAL, SKIPPED | `coverageStatus` text (the declination is `need_disposition.declined_at`, work-k5fk.34) |
| `proposal_source` / `proposal_kind` / `proposal_status` / `choice_decision` / `revision_action` | as today; `revision_action` normalised to upper snake (8 members) | `Strategy*`, `Stage4*` |
| `agreement_type` / `agreement_status` | as today / minus PROPOSED | |
| `closure_kind` / `closure_reason` | unchanged | `Stage4Closure*` |
| `follow_up_type` / `follow_up_scope` / `follow_up_status` / `next_action` / `continue_choice` / `reminder_scope` / `reminder_status` | as the `Tending*` enums, renamed; `reminder_status` adds CANCELLED (was text) | |
| `reflection_status` / `takeaway_source` / `takeaway_type` / `takeaway_link_type` | unchanged | `InnerWork*`, `Takeaway*` |
| `memory_category` / `memory_status` / `memory_source` | unchanged | |
| `device_platform` | ios, android, web | new |
| `guidance_type` / `proposal_revision_reason` / `reminder_cadence` / `wellbeing_feature` | see `reconciler_guidance`, `proposal_revision`, `reminder`, `feature_state` | were text / a CHECK (work-gevt, 2026-11-10) |
| `activity_type` / `activity_status` / `brain_call_type` | unchanged | |
| **Domain** `intensity` | `int CHECK (VALUE BETWEEN 1 AND 10)` | new |
| **Domain** `milestone_key` | `text CHECK (char_length(VALUE) <= 64 AND VALUE ~ '^[a-z][a-z0-9_]*$')` — `milestone.key`, `participant_milestone.milestone_key`. A domain, not an enum: the set is the `milestone` rows (FK), and an enum would make each new milestone an `ALTER TYPE … ADD VALUE`, unusable in the transaction that seeds its row. A row comparison against it needs `::milestone_key`, not `::text`. Invisible to Prisma (`String`) | new (2026-11-13, work-k5fk.6) |
| **Domain** `email` | `text` (default deterministic collation) with eight named CHECKs — `email_length` (≤ 254), `email_shape` (one `@`, non-empty local part and domain), `email_canonical` (`VALUE = lower(VALUE COLLATE pg_unicode_fast)`), `email_nfc` (`IS NFC NORMALIZED`), `email_no_final_sigma` (no `ς`: folded to `σ`), `email_assigned`, `email_no_space_control`, `email_no_format` (Cf ∪ default-ignorable code points) — `user.email`. One canonical form, compared exactly: trimmed, lowercased, `ς` → `σ`, then NFC, by `canonicalEmail()` (`shared/src/utils/email.ts`) in every writer and lookup; the database refuses a non-canonical value, never rewrites it. Case is the only equivalence; a plus-address, Gmail's dots, an accent, ß, a fullwidth form, another script's digit and kana stay distinct. NFC, not NFKC (RFC 6532 §3.1). `lower()` is pinned to `pg_unicode_fast` (= JavaScript `toLowerCase`; the libc default maps `İ` to `i`). Invisible to Prisma (`String`). `email-domain.target.test.ts` | new (2026-11-13, work-k5fk.5) |
| **Domain** `uuid7` | `uuid CHECK (VALUE IS NULL OR coalesce(uuid_extract_version(VALUE), 0) = 7)` — every uuid column (33 PKs, 95 FK columns); `gen_random_uuid()` and other non-v7 values are refused. Invisible to Prisma (`String @db.Uuid`). Source: `backend/scripts/target-shape/tables.sql` | new (2026-11-02) |
| **Domain** `ciphertext` | `text CHECK (VALUE IS NULL OR VALUE !~ '^enc:' OR VALUE ~ '^enc:v1:<iv 16>:<tag 22>==:<base64 ct>$')` — every encrypted text column of `SENSITIVE_FIELD_MAP` (44). Plaintext passes (keyless dev/test); anything claiming to be an envelope must be a well-formed v1 one. The 5 encrypted `text[]` columns are `ciphertext_list` (next row); the 6 encrypted `jsonb` columns carry a COMMENT starting `encrypted`. Every encrypted column's COMMENT starts `encrypted (<key class>):`. Invisible to Prisma (`String`). `encryption-at-rest-schema.target.test.ts` ties the catalog to the map both ways | new (2026-11-10, work-gevt) |
| **Domain** `ciphertext_list` | `text[] CHECK (app.all_ciphertext(VALUE))` — every encrypted `text[]` column of `SENSITIVE_FIELD_MAP` (5: `reconciler_result.correctly_identified`, `missed_feelings`, `misattributions`; `need.evidence`; `proposal.unresolved_need_labels`). Every element must pass the `ciphertext` domain (`app.all_ciphertext` casts to `ciphertext[]` inside its body); NULL elements and a NULL array pass. A domain *over* `text[]`, not `ciphertext[]`: drivers see the base type (oid 1009) and node-postgres parses it to `string[]`, where an array of a domain has its own oid and arrives as the string `'{…}'` (step 20 refuses one). Invisible to Prisma (`String[]`). Replaced a per-column `CHECK (app.all_ciphertext(col))` | new (2026-11-23) |
| **Domain** `ts_ms` | `timestamptz(3)` — every timestamp column (143). A JS `Date` holds milliseconds, so a microsecond value would not round-trip (keyset cursors, forward-only instants, exact equality); the domain rounds every write, defaults and triggers included. Invisible to Prisma (`DateTime @db.Timestamptz(3)`); step 20 refuses a plain timestamptz column. Source: `backend/scripts/target-shape/tables.sql` | new (2026-11-10, work-gevt) |
| **Domains** over `jsonb`, one per contract (typed domains, 2026-11-23) | the envelope domains `feature_state_json_schema`, `checkin_payload_json_schema`, `proposal_snapshot_json_schema` (both `proposal_revision` columns), `reflection_summary_json_schema`, `llm_call_input_json_schema`, `llm_call_output_json_schema` — each `jsonb CONSTRAINT jsonb_envelope CHECK (app.jsonb_envelope_violation(VALUE) IS NULL)` (keyless plaintext objects pass; the strict form, work-k5fk.11, changes the one function); `preferences_json_schema` (object with `memory`, `notifications`, `privacy`), `ai_memory_json_schema` (object); `activity_metadata_json_schema` (`app.activity_metadata_violation`: the telemetry whitelist of `types/turn-trace.ts`). Each `COMMENT ON DOMAIN` names its zod schema / TS type. Directly over `jsonb`, not over a shared `jsonb_envelope` domain: Prisma reads a domain over a domain as `Unsupported("<base>")`. A refusal names the domain and the constraint, no DETAIL. The domain CHECKs run with the writer's rights: every role that may INSERT into such a table or UPDATE the column holds EXECUTE on the function (step 20, T8). Prisma: `Json`; a `'{}'::<domain>` default is `@default(dbgenerated("('{}'::jsonb)::<domain>"))` | new (2026-11-23) |
| **Domains** `wrapped_dek`, `push_token`, `model_id`, `turn_id` | `wrapped_dek`: `bytea`, 1–6144 bytes (the KMS ciphertext blob limit; the format is fixed at W13, which tightens it). `push_token`: `text`, 1–512 characters, no whitespace or control character (`user_device.push_token`; the provider pairing stays a table CHECK). `model_id`: `text`, 1–200 of `[a-z0-9._:-]` (`brain_activity.model`; Bedrock ids come from environment config, so no enum). `turn_id`: `text`, 1–256 characters, no whitespace or control character (`brain_activity.turn_id`; formats are ad hoc). Prisma: `Bytes` / `String` | new (2026-11-23) |

**Become lookup tables:** `milestone` (the stage vocabulary, D3). **Become zod unions inside documents, not DB types:** `TendingFollowThroughStatus`, `TendingHelpfulnessStatus`, `TendingBlockerCategory`, `TendingNeedResolutionStatus`, `PartialClosureResolution` (inside `follow_up_checkin.payload`); `MeditationType`, `FavoriteType`, `NeedsCategory`, `MentionSourceType`, `InsightType`, `GlobalLibrarySource`, `TakeawayLinkType`-style enums of dropped tables (inside `feature_state.doc` or gone). **Dropped:** `SessionType`, `StageStatus`, `Attribution`, `MemoryCategory` is kept. Enum members are declared in the migration in the order listed; the five sort-order drifts (census §7) disappear with the rebuild.

---

## 4. Views and functions

All plain views, `security_invoker = true` (PG15+) so RLS of the underlying tables applies; `mwf_app` has SELECT.

| View | Defined as (in words) | Replaces |
|---|---|---|
| `v_participant` | `participant` ⋈ `user` (tombstone-aware name fallback to `display_name`) ⋈ `conversation` (MAIN) ⋈ `conversation_read_state`, plus `last_mood` = latest `mood_reading.intensity` for that participant and `last_active_at` masked to NULL unless the owner's `privacy.showActivityStatus` | 40 partner-lookup sites, `getUserSlot`, `User.lastMoodIntensity` |
| `v_co_participant` | for each participant, every *other* participant of the same session (id, kind, display_name) — one row per pair, N-safe | `app.partner_user_id()` callers (the function stays for `mwf_job`) |
| `v_session_readiness` | for each (session, session-scoped milestone key): `all_reached` = no human participant with `left_at IS NULL` lacks the milestone; `waiting_on` = array of participant ids lacking it. **Milestones only**: the empathy reveal gate is computed from `empathy_attempt(author, subject, status)` inside `app.empathy_set_status`, where all-N vs pairwise (P1, parked) is a one-line choice | every "both ready" check on milestones (needs shared, choices shared, closure) |
| `v_current_stage` | per participant: the max-`ordinal` milestone reached, its `stage_label`, and the next milestone key | `StageProgress` readers, `gatesSatisfied` decoding, `utils/stage-resolver.ts` |
| `v_empathy_direction` | per (author, subject): current attempt (partial-unique row), its round, status, current `reconciler_result`, open `context_share_offer`, `empathy_review` | reconciler `findFirst` chains, `RefinementAttemptCounter` |
| `v_need_shared` | **`need_share` alone** (`need_id, participant_id, session_id, category, shared_text, shared_at`) where `revoked_at IS NULL`; `security_invoker`. It must not join `need`: under the co-participant's identity the `need` side is empty and the join returned 0 rows (pass 2 N-1 [V]) — the owner's id is on `need_share` for exactly this reason | partner-needs reads in Stage 3/4 |
| `v_empathy_direction_status` | `SELECT * FROM app.empathy_direction_status()` — a **`SECURITY DEFINER` table function** (owned by `mwf_job`, identity-bound) returning, for every direction in sessions where `me` is a participant, `author_participant_id, subject_participant_id, round, status, submitted_at, revealed_at` and nothing else; both parties of a direction may read it while neither may read the unrevealed row | `partnerEmpathyHeldStatus` (`empathy-status.ts:264`, `useChatUIState.ts:262`) and every waiting-state read (adversarial P0-2) |
| `v_need_coverage` | per (session, **shared** need via `need_share`): covering proposals = `proposal_need` ⋈ `proposal` with status ACTIVE, REVISED or CONVERTED_TO_AGREEMENT (**ruling R20, TS-7b, 2026-10-21; owner may veto**: an agreed proposal covers at least as much as an active one, and REVISED is a live, in-place revision — `stage4-capture.service.ts:675-684`, `:841-855`) and whether each human participant is WILLING on at least one (`willing_user_ids`), plus `has_covering_proposal`. No single status (PARD-1, H3 work-3q76): "has a proposal" and "who is willing" are separate facts. `security_invoker`: both are per viewer — a viewer's own drafts cover their needs for them only | `Stage4NeedCoverage` (entirely — it is computed) |
| `v_session_closure_items` | per session: agreements (ids), individual commitments (proposals of kind INDIVIDUAL with a WILLING choice by their creator), open needs (**`need_share` rows** with `need_disposition` OPEN or no covering proposal — covering as in `v_need_coverage` (R20) — never an unshared need id) | the three `Stage4Closure` arrays |
| `v_follow_up_cycle` | per follow-up: human participants, who has a check-in, `waiting_on`, `status` ∈ WAITING_FOR_PARTNER / READY_TO_RESOLVE / RESOLVED / TIMED_OUT by `response_deadline_at` | `TendingCoordinationCycle` |
| `v_conversation_unread` | per participant: messages in their MAIN conversation after `last_viewed_at`, latest message time | the session-list unread loop |
| `v_reflection_theme` | per (user, theme): count of reflections, latest `updated_at` | `RecurringTheme` |

Functions (P3 §5, unchanged in purpose; signatures re-based). **Definer helpers** (owned by `mwf_job`, `search_path` pinned, `EXECUTE` revoked from PUBLIC, identity-bound — no free user argument, P3 §5): `app.is_member(session) → bool` (does `me` have a participant row in the session), `app.is_co_participant(participant) → bool` (does `me` share that participant's session), `app.my_participant(session) → uuid`, `app.empathy_direction_status()` (table function behind `v_empathy_direction_status`). These are the **only** places a policy reads `participant` about someone other than `me`; everything else is an inline self-check (P1-1). **Invoker helpers**: `app.current_user_id()`, `app.touch_updated_at()`. **Writers**: `app.empathy_set_status(attempt, status)` (sole writer of `empathy_attempt.status`; enforces the transition table, the reveal gate, and "a non-author never moves a row into a disclosing state"; on resubmit flips round n to SUPERSEDED and inserts n+1; on `→ REVEALED` writes the `EMPATHY_STATEMENT` message into the **subject's** conversation and re-encrypts `content` under the session key), `app.session_set_status(session, status)` (transition set + T-cardinality-1; the job or a **current** participant — `left_at IS NULL`, not `is_member`; `→ ARCHIVED` for the job only), `app.session_archive(session) → timestamptz` (a current participant archives; records who and when; the only archive path for `mwf_app`; job/migrator logins refused; refusals MWA00 no identity, MWA01 not found / not a participant, MWA02 participant left, MWA03 not archivable), `app.need_revoke_share(need)`, `app.partner_user_id(session)` (kept for 2-party job paths; NULL when N≠2), `app.resolve_user(provider, subject)`, `app.create_user(provider, subject, email, first_name, last_name)` (`mwf_auth`; work-k5fk.1, replacing `resolve_user_by_clerk_id` / `create_user_for_clerk`).

**`app.anonymize_user_account(user)` — the complete walk** (adversarial P1-13; runs as `mwf_job`, one transaction):

| Step | What | Why |
|---|---|---|
| 1 | every live session where the user is a participant → `ABANDONED` via `app.session_set_status` | keeps the invite-accept path closed (today's behaviour, P3 §11) and lets T-cardinality-2 accept the leave |
| 2 | for each of the user's `participant` rows: `display_name := NULL`, `left_at := now()` | `display_name` is PII shown to co-participants; the partner's UI falls back to "Former participant" |
| 3 | delete the participant's `conversation` rows (cascade: `message` authored *and* received in that conversation, `conversation_read_state`), `draft` (FKs `participant` — explicit, it does not cascade from `conversation`), `ai_memory` (participant), `mood_reading`, `regulation_event`, `need_disposition`, `follow_up_note`, **`need` rows that have no `need_share`** (shared needs keep both rows — the FK is RESTRICT, N-3 — and their `label`/`evidence` become unreadable after step 7's participant-key shred), unshared `proposal_choice` rows (`shared_at IS NULL`, work-k5fk.39), INDIVIDUAL-scope `follow_up_checkin`, `empathy_attempt` rows never revealed (`revealed_at IS NULL`) with their results/offers | the leaver's private-only material hard-deletes (D9) |
| 4 | delete `brain_activity` where `participant_id` is one of theirs, or `reflection_id` is one of theirs, or `session_id` is one of their sessions and `participant_id IS NULL` (ruling R17) | full prompts in plaintext; today's `innerWorkSessionId` cascade did this and the target must not regress. A session row with `participant_id` NULL cannot be attributed (R17 was written for TS-7's migrated history; OD7, 2026-10-26, builds the target empty, and the rule stands for any such row): deleting the partner's telemetry with it is acceptable, leaking the leaver's prompts is not |
| 5 | delete `reflection` (cascade messages, takeaways, links), `feature_state`, `user_memory`, `user_device`, `user_preferences`, `reminder`, `ai_memory` (user) | U-class material |
| 6 | delete the user's `user_identity` rows; scrub `user`: `email := 'deleted+' \|\| id \|\| '@invalid'`, names NULL, `deleted_at := now()`; scrub the user's personas (names NULL, `deleted_at := now()`) | the tombstone |
| 7 | `user_key.destroyed_at := now()`; every `participant_key.destroyed_at := now()` | the crypto-shred — reaches drafts, memory and unrevealed attempts exactly, which is better than P3 §11's residual ("an unrevealed `EmpathyAttempt` is session-keyed, so shredding does not reach it"); it does not reach delivered content, by design |

What survives, attributed to the tombstone: delivered messages in co-participants' conversations, revealed `empathy_attempt` rows and their reviews, `need_share`, shared `proposal_choice`, `proposal`, `agreement`/`agreement_party`, SHARED `follow_up_checkin`, `participant_milestone`, a co-participant's own `user_contact` entry for the leaver (the leaver's own entries are deleted, work-k5fk.2). `app.anonymize_user_in_session(session, participant)` is steps 1–4 and 7 (participant key) for one session.

---

## 5. Prisma mapping notes

Verified against Prisma **7.10.0** (the repo's version) by the adversarial pass (P1-12 [V]); the first draft's assumptions are corrected here.

| Topic | Rule |
|---|---|
| Names | every model `@@map("snake_name")`, every field `@map("snake_name")`; model names PascalCase singular (`Participant`, `FollowUpCheckin`), relation fields camelCase. A CI script diffs `@map`s against `information_schema` |
| Ids | `String @id @default(dbgenerated("uuidv7()")) @db.Uuid` as today |
| Timestamps | `DateTime @db.Timestamptz(3)` over the SQL domain `ts_ms` (§3); `updated_at` is `@updatedAt` in Prisma **and** trigger-maintained in SQL |
| Enums | Prisma enums with `@@map` to the snake type names; members declared in the order of §3 |
| **Foreign keys** | declared in Prisma as relations with explicit `onDelete` **and `onUpdate: NoAction`** on every relation, so Prisma emits the FK and `migrate diff` agrees with it; **no FK is hand-written** (a hand-written FK without `ON UPDATE CASCADE` drifts against Prisma's default forever) |
| **Partial unique indexes** | **not declared in Prisma** — created in SQL under `sql_`-prefixed names, which `migrate diff` ignores ([V] empty diff); **never give a Prisma index the name of an `sql_` index** (a same-named plain `@@index` over the same columns collides). The alternative — `previewFeatures = ["partialIndexes"]` with `@unique(map: "sql_…", where: raw(…))` — also diffs empty ([V]) but is a preview feature; not adopted. One rule, not two **`db pull` does see them** (verified TS-6, 2026-10-19, PG 18.6 / Prisma 7.10; supersedes the 2026-10-17 [V] reading that they are invisible to Prisma): it renders each as `@unique(map: "sql_…", where: raw(…))` / `@@index(…, where: …)`, adds `"partialIndexes"` to `previewFeatures` on its own, and turns the back-relation of every **single-column** partial unique into a 1:1 (`Participant.conversations Conversation?`, wrong — only MAIN is unique). Expression indexes (`sql_draft_one_per_point`) are not rendered at all. Therefore `db pull` is compared with `schema.prisma` only on a database **without** the `sql_` objects, and **`schema.prisma` is never refreshed from `db pull`** |
| **Generated columns** | **declare exactly what `prisma db pull` emits for the column after the first apply** (pass 2 N-2 [V]): `user.name` → a plain `String? @map("name")` with **no default** (7.10 introspects a generated *text* column that way; declaring the expression emits `ALTER COLUMN name SET DEFAULT …` drift that would also fail on a generated column); `consent.target_kind` → `consent_target @default(dbgenerated("\nCASE\n … END"))` with the `\n`-escaped text exactly as `db pull` renders it (a bare `dbgenerated()` drifts). The app never writes either column. CI runs `prisma db pull` into a scratch file and diffs it against `schema.prisma`, so the texts are never hand-copied. **Superseded in part** (verified TS-6, 2026-10-19, PG 18.6 / Prisma 7.10): the 2026-10-17 [V] text above wrote `consent_target?`; the column is NOT NULL per §1.3 and pulls as required `ConsentTarget`. And `migrate diff --from-empty` turns that `@default(dbgenerated("\nCASE…END"))` into a column `DEFAULT` referencing other columns, which Postgres rejects — so the CREATE DDL is generated from a **copy of `schema.prisma` without the `consent.target_kind` `@default`**, and both generated columns are then replaced in SQL (`DROP COLUMN`, `ADD COLUMN … GENERATED ALWAYS AS (…) STORED`; `user.name` likewise). Both end as their table's last column, where `schema.prisma` declares them. The SQL is `backend/scripts/target-shape/sql-only.sql` §1 |
| `Unsupported` | none remain: the three `vector(1024)` columns go with D8; `wrapped_dek` is `Bytes` |
| Composite PKs | `@@id([a, b])` on `user_contact`, `live_session_pair`, `participant_milestone`, `need_disposition`, `proposal_need`, `agreement_party`, `takeaway_link`, `feature_state` |
| Lives only in migration SQL — the single `*_target_shape_baseline` migration (OD7, 2026-10-26) (Prisma ignores it in `migrate diff`, [V]) | RLS `ENABLE/FORCE` + policies · triggers (T-cardinality-1/2, T-message-immutable, T-consent-owner, T-consent-transitions, T-need-share-terminal, T-result-live-attempt, T-agreement-parties, T-proposal-substance-edit, T-proposal-substance-version, T-choice-append-only, `touch_updated_at`) · every CHECK incl. `jsonb_typeof`, exclusive arcs, ranges, the `intensity` domain · the `sql_`-prefixed partial unique and partial plain indexes (`sql_participant_one_initiator`, `sql_conversation_one_main`, `sql_attempt_one_live_per_direction`, `sql_result_one_current`, `sql_disposition_one_current`, `sql_user_device_token`, `sql_*_key_live`, `sql_follow_up_due`, `sql_reminder_due`, `sql_need_live`, `sql_message_once`, `sql_choice_one_current`) · views (`security_invoker`) · `app.*` functions · roles and grants · `milestone` seed rows |
| The drift check | `prisma migrate diff --from-config-datasource --to-schema prisma/schema.prisma --script` (the `--from-url`/`--to-schema-datamodel` flags no longer exist in 7.10). Expected output: **empty**, because every SQL-only object above is invisible to the differ and every object it *can* see is declared in Prisma. CI fails on any non-empty script. **The CI gate is `backend/scripts/target-shape/check-schema.sh`** (verified TS-6, 2026-10-19, PG 18.6 / Prisma 7.10): (a) `prisma validate`; (b) the empty drift script above; (c) a two-stage pull compare — `db pull` on a scratch database built from the Prisma DDL plus the generated columns but **before** the `sql_` indexes must equal `schema.prisma` after normalisation, and a second pull after the `sql_` indexes may differ only by those indexes and the effects Prisma derives from them (with the `sql_` names checked complete). `db pull` omits an `onDelete` equal to Prisma's default (`Restrict` on required, `SetNull` on optional relations); the normaliser treats that as equal, and the empty drift script independently proves the FK actions. `--db <name>` runs (a), (b) and the post-index pull compare against an existing database the baseline built (`run-baseline.sh`; OD7, 2026-10-26) |
| Views in Prisma | not declared (the `views` preview feature is not used); read through the Phase 4 `pg` layer or `$queryRaw` with a typed row mapper in `backend/src/db/views.ts` |

---

## 6. What the application must change (blast radius)

Sizes are census production call sites (`schema-review-2026-10/models.csv`, R/W) summed per old model touched; "contract" marks a change visible in `shared/src/contracts` or `shared/src/dto` (mobile impact).

| Area | Files | Old models touched (R/W) | Change | Contract? |
|---|---|---|---|---|
| Identity & participant resolution | `middleware/auth.ts` (404), `utils/session.ts` (542), `utils/stage-resolver.ts`, `services/shared-context.ts` | User 38/20, RelationshipMember 11/5, StageProgress 65/38 | `requireSessionAccess` resolves `participant` once per request and puts `participant_id` on the request context; all partner lookups → `v_co_participant`; stage → `v_current_stage` | no (DTO `stage` numbers computed from `stage_label`/ordinal in a shim until mobile moves to milestone keys) |
| Session list & state | `controllers/sessions.ts` (1275), `controllers/session-state.ts`, `controllers/stage0.ts` | Session 90/28, UserVessel 30/14, Invitation 14/8 | unread via `v_conversation_unread`; archive via `conversation_read_state`; compact gates → `participant_milestone` inserts | `SessionSummaryDTO` keeps shape; `gatesSatisfied` fields in `StageProgressDetailDTO` become derived (contract unchanged, values computed) |
| Chat turn pipeline | `services/stream-turn-admission.ts`, `-context.ts` (665), `-persistence.ts`, `-actions.ts`, `-background.ts`, `controllers/messages.ts` (1284), `services/context-assembler.ts` (1010), `context-retriever.ts` (799) | Message 36/34, UserVessel, StageProgress | `message.create` takes `conversation_id` (no `forUserId`); AI/SYSTEM rows written through the job connection; **the per-participant prompt-assembly rule becomes one entry point** `buildContextForParticipant(participantId)` in `context-assembler.ts` — the only code that may read another participant's rows (shared vessel only) | `stream` contract unchanged |
| Empathy & reconciler | `controllers/stage2.ts` (2456), `controllers/reconciler.ts` (1046), `services/reconciler/*` (2,955), `services/empathy-status.ts`, `services/empathy-state-machine.ts` | EmpathyAttempt 28/15, EmpathyDraft 5/3, EmpathyValidation 4/3, ReconcilerResult 13/7, ReconcilerShareOffer 15/12, RefinementAttemptCounter 1/1, ValidationFeedbackDraft 0/1 | attempts immutable per round (new row on resubmit); direction by participant ids; status via `app.empathy_set_status` (which also owns the reveal gate and writes the subject's `EMPATHY_STATEMENT` message); waiting-state status via `v_empathy_direction_status`; share offers write `*_notified_at` | `empathy` DTOs gain `round`/`attemptId` on reveal payloads (additive) |
| Needs & repair | `controllers/stage3.ts` (1470), `controllers/stage4.ts` (2723), `services/stage4-*.ts` (2,340), `services/needs*.ts` | IdentifiedNeed 23/16, ConsentedContent 1/3, StrategyProposal 19/11, Stage4* 29/22, StrategyRanking 4/2, Agreement 6/3 | needs share → `need_share` row via the job after GRANTED consent; partner needs read through `v_need_shared`; walkthrough state → `need_disposition`; coverage → `v_need_coverage`; selections → `proposal_choice`; agreement creation → job path with `agreement_party`; closure arrays → view; ranking endpoints removed | `rankStrategies*` removed; `confirmAgreement` response shape unchanged; `Stage4CoverageStatus` from view |
| Consent | `controllers/consent.ts`, `routes/consent.ts` | ConsentRecord 6/5 | arc columns instead of `targetType/targetId` | `ConsentRecordDTO` keeps `targetType` (generated column) |
| Follow-up (tending) | `services/tending.service.ts` (1814), `controllers/tending.ts`, `src/scripts/open-due-tending-entries.ts` | TendingEntry 7/20, TendingCheckin 2/1, 5 response tables 1/6, CoordinationCycle 5/4, Reminder 1/3, Note 3/3 | check-in writes one `follow_up_checkin` with `payload`; cycle status from `v_follow_up_cycle`; deadline on `follow_up` | `strategy.ts` tending DTOs: payload shape is the same data, nested; renames only |
| Reflection (Inner Work) | `controllers/inner-work.ts` (1366), `controllers/knowledge-base.ts` (680), `controllers/takeaways.ts`, `controllers/distillation.ts`, `services/distillation.ts`, `services/theme-detector.ts`, `routes/inner-thoughts.ts` | InnerWorkSession 31/13, InnerWorkMessage 5/5, SessionTakeaway 12/5, TakeawayLink 5/3, RecurringTheme 1/1 | renames; **remove all 18 `prismaAny`/`(prisma as any)` casts** (review F4.3); themes from `v_reflection_theme`; semantic search over takeaways rebuilt app-side (D8) or disabled until then | `inner-work`/`knowledge-base` DTOs: renames behind the same routes |
| Wellbeing → documents | `controllers/meditation.ts` (1177), `gratitude.ts` (676), `needs-assessment.ts` (537), `people.ts`, `services/people-extractor.ts`, `cross-feature-context.ts` | 11 models, 54/34 | each controller reads/writes one `feature_state` row; the 4 `DISTINCT ON` raw queries become in-memory reductions over the document | routes unchanged; DTOs unchanged (the document mirrors them) |
| Memory & preferences | `controllers/auth.ts` (665), `controllers/memories.ts`, `services/global-memory.ts`, `services/memory-*.ts`, `services/push.ts` | User, UserMemory 11/12 | preferences → `user_preferences.doc`; push tokens → `user_device`; global facts → `ai_memory` | `auth` contract unchanged |
| Deletion & retention | `services/account-deletion.ts`, `session-deletion.ts`, `session-retention.ts`, `data-retention.ts`, `src/scripts/sweep-session-retention.ts` | all | call `app.anonymize_*`; explicit private-row deletes per P3 §7 | — |
| Encryption | `lib/prisma-encryption-middleware.ts`, `utils/field-encryption.ts` | 9 models | field map rewritten for the target columns (§1 "encrypted" marks); key class per table; `enc:v2:<keyId>` | — |
| Realtime & notifications | `services/realtime.ts` (980), `controllers/notifications.ts` | ReconcilerShareOffer, EmpathyAttempt | badge counts use the now-written `*_notified_at`; the event envelope keeps its user-id fields | `realtime` contract fields are `forUserId`, `triggeredByUserId`, `excludeUserId`, `userId`, `messagesByUserId` (`shared/src/contracts/realtime.ts:126–195`, `dto/realtime.ts`) — all **user** ids, which remain the right key for a per-user Ably channel; **no contract change**. `partnerId` named in the first draft is a local parameter in `realtime.ts:659`, not a contract field (adversarial P1-14). Participant ids are added as optional fields where the client needs them (additive) |
| Brain dashboard | `routes/brain.ts` (1475) | all, read-only | repoint to new names; `mwf_ops` role | dashboard only |
| Testing | `src/testing/state-factory.ts`, `src/testing/golden/*`, `routes/e2e.ts`, `lib/e2e-fixtures.ts` | all | fixtures build `participant`-centred state; see plan §4 | — |

---

## 7. Invariants

Enforced by the schema (mechanism named):

| Rule | Mechanism |
|---|---|
| A message has exactly one audience, and it is a participant's private conversation | `message.conversation_id NOT NULL` FK; RLS owner arm; T-message-immutable |
| Humans cannot author as the facilitator; AI/SYSTEM content is immutable | CHECK on `message.role`/`sender_participant_id`; T-message-immutable |
| A user is at most one participant per session; a seat's kind is its user's | `participant` PK (session_id, user_id); FK (user_id, kind) → user (id, kind) |
| A session becomes ACTIVE only with ≥2 participants, ≥1 human; never loses its last human while live | T-cardinality-1, T-cardinality-2 (deferred) |
| One live session per pair of humans (A-Q3) | `live_session_pair` PK, maintained by two definer triggers (work-k5fk.2) |
| Exactly one main conversation per participant | partial unique on `conversation` |
| A milestone is reached once; progress is an event, not a mutable flag | `participant_milestone` PK; append-only grants |
| No stage number exists; the stage vocabulary is data | `milestone` lookup; `v_current_stage`; no `stage` column anywhere (D3) |
| An empathy attempt is immutable once submitted; a later edit is a new round; **what the partner saw stays readable to them**: the revealed row stays in the subject's SELECT arm forever (`revealed_at IS NOT NULL`, status-independent, so superseding it changes nothing), and the delivered `EMPATHY_STATEMENT` message sits in the subject's own conversation pointing at that row | `empathy_attempt` append-only plaintext, `round`, `supersedes_attempt_id`, subject arm on `revealed_at`; `message(kind EMPATHY_STATEMENT, source_attempt_id)` written into the subject's conversation by the reveal function (A-Q5; adversarial P0-2 re-check) |
| You cannot imagine yourself; author and subject share a session | CHECK author ≠ subject; the composite keys on the row's one `session_id` (work-k5fk.3) |
| One live attempt per direction; one current reconciler result per attempt | partial uniques |
| A co-participant sees an attempt only once REVEALED/VALIDATED; the gap analysis only as its subject; the guidance only as author/subject | RLS on `empathy_attempt`, `reconciler_result`, `reconciler_guidance` (P3 §2) |
| Status moves only along the transition table and never into a disclosing state by a non-author | `app.empathy_set_status` is the only writer (P3 §5) |
| Every crossing of the boundary has a dated consent naming exactly one target, decided by the target's owner; a consent row is never deleted by `mwf_app` and goes only with its target/session; revocation is terminal | `consent` exclusive-arc CHECK, `decided_at` CHECK, T-consent-owner, T-consent-transitions, no DELETE policy |
| A shared need is visible to co-participants only while shared and unrevoked, and only its transformed text and category — the private row is never reachable, and the shared row survives its owner's deletion | `need` has no co-participant arm; `need_share` is a separate S-class table carrying the owner id itself (no join to `need` on the read path); FK RESTRICT; the owner pin `(need_id, session_id, user_id) → need` (work-k5fk.3), T-need-share-terminal (P0-1, N-1, N-3) |
| A proposal can address only a shared need; coverage and closure views can never name an unshared need | `proposal_need.need_id` FK `need_share` |
| Declining a share suggestion leaves no author-visible trace | `consent` has no requester read arm; share-offer consents have no requester at all (CHECK); `context_share_offer` is subject-only (P1-4) |
| A late reconciler result cannot land on a retired round; a non-author cannot reveal; the reveal fires only when the gate holds | T-result-live-attempt; `app.empathy_set_status` |
| Partner choices stay hidden until the chooser shares them | `proposal_choice` RLS arm over the row's `shared_at` (work-k5fk.39) |
| An agreement exists only when every named party was WILLING; parties are a set over participants | T-agreement-parties; `agreement_party` (D4) |
| Inner Work can never be referenced by anything that crosses between participants | **no FK from any §1.1–1.5 table to `reflection*`**; CI assertion over `pg_constraint`; `reflection` RLS is `user_id = me` only (D2) |
| Every FK to `user` is RESTRICT; a user row is never hard-deleted | migration + CI structural assertion (P3 D9) |
| Values are in range | the `intensity`, `ordinal_no`, `push_token`, `model_id`, `turn_id`, `wrapped_dek` domains; score/confidence CHECKs; every jsonb column's contract domain and the key-presence CHECKs |
| Jobs find their work by index, not by scanning documents | partial indexes on `follow_up.scheduled_for`, `reminder.remind_at`, `invitation.expires_at` |

Service rules the schema cannot express (each needs a test in the golden harness):

| Rule | Where it lives |
|---|---|
| **A prompt built for participant X contains only X's private material (X's conversation, drafts, needs, `ai_memory`, mood, and X's own reflections) plus the session's shared vessel — never another participant's private rows or reflections** (D2) | single entry point `buildContextForParticipant` in `context-assembler.ts`; golden scenario "reflection never crosses" |
| Which directions must be READY for a reveal (all-N today; pairwise if P1 is decided that way) | one predicate inside `app.empathy_set_status`; the tables express both |
| A late reconciler result must not overwrite a newer *decision* (a share offer already answered) | the job compares `status_version` before writing; the structural half (no result on a SUPERSEDED round) is T-result-live-attempt |
| The UI shows the subject the delivered statement (from their own conversation's `message` row) and the direction's status (from `v_empathy_direction_status`), never the live unrevealed round | `empathy-status.ts` reads the view; the chat renders from `message` |
| The modeled participant's "private conversation" is readable by the human or not (P2 parked) | policy on `conversation` for `participant.kind = 'modeled'`; today: owner arm only, i.e. nobody — the job writes it |
| `display_name` is the only `user` fact a co-participant may see; `last_active_at` only with the owner's privacy preference | `v_participant` masking; no co-member policy on `user` |
| Tombstoned users are excluded from every membership count | `participant.left_at IS NULL` in `v_session_readiness` and `v_follow_up_cycle`; `work-a39h.3.14` |

---

## Adversarial findings, 2026-10-17 — dispositions

Source: `scratchpad/target-schema-adversarial.md` (independent pass on `ab614381`). Table count after this pass: **47** (`need_share` added).

> **OD7, 2026-10-26:** every disposition below that says "fixed in the migration plan §3 step N" (or §3 precheck / §4 content-hash) points at the superseded data-move plan (readable at `phoenix/target-shape` 3cf611cb). Those fixes are **moot** — no data is moved; the baseline (plan §3 now) builds the target empty. Dispositions fixed in this spec (§1–§7) or in the CI gate still stand.

| ID | Disposition |
|---|---|
| P0-1 | **fixed in §1.4** — `need` is owner-only; new S-class `need_share`; `proposal_need`, `need_disposition`, `v_need_coverage`, `v_session_closure_items` re-pointed; Conventions state the per-role-grant limit and cite Phase 3's `User_covisible` |
| P0-2 | **fixed in §1.2, §4, §7** — subject arm on `revealed_at IS NOT NULL`; `v_empathy_direction_status` (definer table function); reveal function writes the subject's `EMPATHY_STATEMENT` message; invariant re-stated and re-checked |
| P0-3 | **fixed in §1.2, §1.3, §1.4** — every `consent_id` back-pointer dropped (`empathy_attempt`, `context_share_offer`, `proposal`, `need`/`need_share`); the arc is the only link |
| P1-1 | **fixed in Conventions, §1.1 `participant`, §4** — `app.is_member` / `app.is_co_participant` / `app.my_participant` are `SECURITY DEFINER` helpers owned by `mwf_job`; inline `EXISTS` only for self-checks |
| P1-2 | **fixed in §1.1** — `participant_milestone.detail` dropped; payloads live on P-class tables |
| P1-3 | **fixed in Conventions, §1.1 `message`, §1.2 `empathy_review`, §1.4 `proposal_choice`, §1.5** — writer-principal rule stated; `empathy_review` session-keyed with `CHECK (feedback IS NULL OR feedback_sent_at IS NOT NULL)`; `proposal_choice` and `follow_up_checkin` session-keyed; `follow_up_note` participant-keyed with no co arm (sharing = copy into the check-in payload); `message` key per row stated |
| P1-4 | **fixed in §1.3** — requester read arm dropped; `requested_by` only for NEED/PROPOSAL/EMPATHY_ATTEMPT (CHECK); T-consent-owner added |
| P1-5 | **fixed in §1.1 `draft`** — arc columns `about_participant_id` / `attempt_id` / `share_offer_id`; unique over `(participant_id, kind, coalesce(...))` |
| P1-6 | **fixed in §1.1 `session`** — one-directional CHECK; transition set written out |
| P1-7 | **fixed in the migration plan §3 step 7** (key table from the grep; `readyToRank`/`rankingSubmitted` dropped with ranking; `feelHeardCheckOffered` dropped as a hint; Stage-4 terminal rule stated); §1.1 `milestone` gains `self_assertable` |
| P1-8 | **fixed in the migration plan §3 step 5** — deterministic tiebreak + RAISE when a tie coincides with `agreedByA <> agreedByB` |
| P1-9 | **fixed in the migration plan §3 step 4a** — tombstone `user` + `participant(left_at)` minted per vanished member; both-NULL messages deleted |
| P1-10 | **fixed in the migration plan §3 precheck + step 13** — assertions and the `PROPOSED` mapping |
| P1-11 | **fixed in the migration plan §3** — one migration file; constraints after the drops in the same transaction |
| P1-12 | **fixed in §5** — FKs declared in Prisma with `onUpdate: NoAction`; partial uniques SQL-only with `sql_` names; generated columns with exact `pg_get_expr` text; `--from-config-datasource --to-schema` |
| P1-13 | **fixed in §4** — the complete anonymisation walk (display_name, brain_activity, draft, ai_memory, reminder, unsent feedback, session → ABANDONED, keys) |
| P1-14 | **fixed in §6 and the migration plan §4** — realtime line rewritten around the actual fields (no contract change); per-scenario allow-list of differing keys instead of "byte-identical" |
| P1-15 | **fixed in the migration plan §4** — R6 author-sees-status-only, R7 declined-offer-leaves-no-trace, R4 extended to the need projection |
| P2 late result on SUPERSEDED / reveal gate / self-inserted milestones | **fixed in §1.2, §1.1** — T-result-live-attempt; gate inside `app.empathy_set_status`; `milestone.self_assertable` gates INSERT |
| P2 T-agreement-parties timing and N rule | **fixed in §1.4** — deferred constraint trigger on `agreement_party`; parties = all live human participants |
| P2 message immutability for delivered USER rows | **fixed in §1.1** — `kind <> 'CHAT'` immutable |
| P2 `source_attempt_id` match key | **fixed in the migration plan §3 step 9** — match on `(session, author)`, the old unique |
| P2 coordination cycle `resultSummary`/orphan responses; `Stage4NeedCoverage` ambiguity | **fixed in the migration plan §3 step 14 and §1.4** — `resultSummary` → `follow_up.summary`; orphan responses get a synthetic check-in; coverage is view-only |
| P2 `user.name` generated vs independent | **fixed in the migration plan §3 step 1** — precheck asserts equality, lists mismatches |
| P2 enum creation file | **moot** — single file (P1-11) |
| P2 `UserEvent`/`Boundary`/`UserDocument` absent from Absorbs | **fixed in §1.1 `conversation`** |
| P2 `participant` co-arm exposes `user_id`/`left_at` | **fixed in §1.1** — claim corrected; `user_id` is already exposed by `relationship_member`, `display_name` remains the only *user* fact |
| P2 S-class FKs into private `message` | **fixed in §1.4** — `proposal.captured_from_message_id` and `proposal_revision.message_id` dropped |
| P2 `user_device` token uniqueness | **fixed in §1.7** — `UNIQUE (user_id, push_token)`; since M17 (work-vvcv) `UNIQUE (push_token)`, claimed through `app.claim_push_token` |
| P2 re-wrap wording | **fixed in §1.2** — the reveal function re-encrypts `content` under the session key; `mwf_job` exempt from the immutability trigger |
| P2 transition table missing | **fixed in §1.2** — table included with `SUPERSEDED` |
| P2 `v_session_readiness` under N | **fixed in §4** — milestones only; the reveal gate reads attempts inside the function |
| P2 modeled participant vs `relationship_member` | **deferred: A-P2** — facilitator mode has a one-member relationship; A-Q3's partial unique still applies to it; "durable pairing" is vacuous there and that is acceptable until P2 is designed |
| P2 `left_at` semantics | **fixed in §1.1 `participant`** — does not affect membership; tombstone path ends access through identity and `ABANDONED` |
| P2 lock footprint / `ALTER TYPE` | **accepted as stated** — no change needed |
| P2 rollback story | **fixed in the migration plan §3/§6** via P1-11 |

### Pass 2 (`target-schema-adversarial-pass2.md`, re-verified on the podman PG18; all eight first-pass fixes held)

| ID | Disposition |
|---|---|
| N-1 (P0) | **fixed in §1.4 `need_share`, §4 `v_need_shared`** — `need_share` carries the owner `participant_id` (set by `app.need_share()` from `need`, pinned to it by key since work-k5fk.3, immutable); the owner arm is `mine(participant_id)`; the view reads `need_share` alone and never joins `need` |
| N-2 (P1) | **fixed in §5** — rule is now "declare what `prisma db pull` emits": `user.name` plain `String?` with no default; `target_kind` with the `\n`-escaped CASE exactly as rendered; CI diffs a `db pull` against `schema.prisma`; partial uniques stay SQL-only under `sql_` names (the `partialIndexes` preview form is noted and not adopted) |
| N-3 (P1) | **fixed in Conventions, §1.4 `need_share`, ERD 2.4, §4 anonymisation step 3, §7** — **RESTRICT** everywhere: a shared need is delivered content and survives its owner's deletion; the function deletes only unshared `need` rows; the shared need's private columns become unreadable through the participant-key shred |
| N-4 (P2) | **fixed in §1.3** — T-consent-owner is an invoker-rights trigger with one fixed message carrying no ids |
| N-5 (P2) | **fixed in Conventions, §1.3, §7** — stale `→ consent: RESTRICT` rule and invariant removed; "never deleted by `mwf_app`, goes with its target/session" |
| N-6 (P2) | **fixed in §1.1 `message` header** — per-row key rule stated in the section itself |
| N-7 (P2) | **fixed in §1.4 `need_share`, §6** — single writer: `mwf_job` through `app.need_share()`; `mwf_app` has no INSERT |
| N-8 (P2) | **fixed in the migration plan §3 step 20** — `migrate diff` moved to the CI gate |
| Pass-2 implementation note (job owner needs `EXECUTE` on `app.current_user_id()` and `SELECT` on `participant`) | **recorded in the migration plan §2 step 2** as a W1 grant |
