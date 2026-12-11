# Golden-query harness

A differential oracle for the Prisma → hand-written SQL migration (`work-a39h`).
Capture how the system behaves now; assert the replacement behaves identically.

It exists because there is otherwise no safety net: 39 of 81 backend suites mock
Prisma, and before this harness **no test in the repo executed SQL against a real
database**. Only one suite went through Express, and it mocked Prisma too.

## Running it

```bash
# 1. local Postgres must be up (see docs/development/local-setup.md)
# 2. build a fixture template database, once per stage
npx tsx src/testing/golden/cli.ts build FEEL_HEARD_B
npx tsx src/testing/golden/cli.ts list

# 3. verify against recorded baselines
npm run test --workspace=backend -- golden

# 4. re-record (never in bulk — see below)
GOLDEN_UPDATE=session-read npm run test --workspace=backend -- session-read.golden
```

## How it is put together

| File | Role |
|---|---|
| `db.ts` | Schema-derived introspection, database clone/drop. Uses `pg`, never Prisma. |
| `fixtures.ts` | Seeds a `TargetStage` into a template database; clones per scenario. |
| `snapshot.ts` | Scoped, PK-ordered table snapshots and a row-level diff. |
| `driver.ts` | supertest against the real `app`, with before/after snapshots. |
| `normalize.ts` | Structural id labels; fresh/carried timestamp normalization. |
| `trace.ts` | Parses Postgres's own statement log into a per-step SQL trace. |
| `runner.ts` | Record/verify against `__golden__/*.json` and `*.concept.json`. |
| `concept-views/` | `old_concept_*` views (harness-owned SQL) projecting the schema into the target's vocabulary. |
| `allow-lists/` | Per-scenario rules for what the re-shaped run may change in a normalised baseline; `compare.ts` is the comparator. |

Six decisions carry the design:

**The oracle never queries through Prisma.** If snapshots went through the
implementation under test, a Prisma bug would be invisible — both the recording
and the replay would share it.

**Fixtures are template databases.** `CREATE DATABASE x TEMPLATE y` is
milliseconds and byte-identical. It also sidesteps a real constraint:
`pg_dump --data-only` cannot be restored here, because `InnerWorkSession` and
`InnerWorkMessage` reference each other and no row-insert order satisfies both.

**Fixtures are states the app can reach** (work-2km7). Before the invitation
is accepted only the inviter is a participant (the app writes the invitee's
participant, MAIN conversation and read state at accept); a scenario that breaks
that, or any other rule in `fixture-scenarios/reachability.ts`, makes the writer
throw. No golden starts from a pre-accept stage (CREATED, INVITATION_READY);
EMPATHY_SHARED_A is post-accept.

**Fixtures are rebased on restore.** `state-factory` writes
`Invitation.expiresAt = now + 7d` and `auth.ts` gates on `expiresAt > now()`, so
a week-old fixture silently changes meaning. Every restore shifts all timestamps
so the fixture presents at a constant age.

**Timestamps split into fresh and carried.** A stamp written during the run
normalizes to `<ts:fresh>`; a stamp that came from the fixture keeps a full
value-rank. Ranking everything by value tied each rank to how many *distinct*
instants a step contained, and on a write path that count is not stable — see
the third hazard below. The split also states the migration's central risk
outright: a column that should have been written but was not reads as a carried
rank where `<ts:fresh>` was expected.

**Identifiers become structural labels, not placeholders.** `<user:ada>`,
`<message:3>` — derived from each row's natural key. Numbering ids by order of
first appearance would make a swapped-user defect byte-identical, which is a
false pass on exactly the privacy-routing bug this product cannot afford. Any
cuid-shaped token that does not resolve fails the run.

**A fixture rebuild must not move a golden**, and it is worth stating as a
property because it was almost lost. `User.clerkId` exists in two formats: the
E2E bypass writes `e2e_${userId}`, which carries a cuid and normalizes, while
`state-factory` seeds `e2e_${Date.now()}_${random}`, which carries none and rode
into the goldens raw. Rebuilding `FEEL_HEARD_B` therefore produced a red suite
unrelated to the code — measured at exactly four changed values, all of them this
field, with every cuid, timestamp rank and trace field byte-identical. Seeded
clerkIds are now captured at restore, before the bypass overwrites them, and
labelled from their owner as `<clerkId:ada>`; an unlabelled one fails the run.
Verified by rebuilding the fixture twice and watching the goldens stay green.

**Each step also records what it asked of Postgres.** HTTP diffing is
structurally blind to cost and to atomicity — two mutations were measured
escaping it entirely (below). A step's trace comes from Postgres's own statement
log, so it needs no code in the application under test and will survive Prisma
being deleted.

## Changing the fixture factory without moving a golden

`state-factory.ts` is two layers: shape-independent scenarios
(`../fixture-scenarios/scenarios.ts`) and a writer. On phoenix/base the writer is
the current-shape one (`../fixture-scenarios/current-shape.ts`), which must write
exactly the rows the goldens were recorded against; on phoenix/target-shape it was
removed at TS-13 (ruling R42) and the writer is `../fixture-scenarios/target-shape.ts`
(its shape-independent helpers are in `../fixture-scenarios/scenario-helpers.ts`).
The recorded current-shape baselines stay the oracle (R39). On phoenix/base, any
change to either layer is checked with:

```bash
npx tsx src/testing/golden/tools/fidelity.ts run --old-ref phoenix/base
```

It seeds all 13 `TargetStage`s, with and without a partner account, once with
the factory at `--old-ref` and once with the working tree's, into throwaway
`mwf_fid_*` databases (the `mwf_fx_*` templates are never touched), and prints
one line per stage: `IDENTICAL`, or the `table.column xN` values that differ.
Exit code 1 on any difference.

It can demand exact equality because the seeding child runs with a **pinned
clock** (`Date.now()`/`new Date()` advance 1ms per call, `Math.random`
seeded): every stamp, Prisma's `@default(now())` included, becomes a function
of the order of clock reads, so identical writes in identical order dump
byte-identically. A real-clock rebuild cannot be compared that way —
default-stamp columns jitter between any two builds, old vs old included.
`tools/normdump.ts` describes the normalization; `seed` and `compare`
subcommands run the halves separately. It compares factories against one
schema, not across a migration.

## Scenarios

| Scenario | Fixture | Covers |
|---|---|---|
| `session-read` | `FEEL_HEARD_B` | The privacy boundary on reads. `Message.forUserId` is the entire mechanism separating what each partner sees, and the two users see different, overlapping row sets. Scoped to three tables. |
| `empathy-reveal` | `FEEL_HEARD_B` | The write path: Bob drafts and consents, which makes both directions submittable, and the reconciler reveals both attempts from a Serializable transaction *after* the response returns. Whole-database scope. |

### Privacy scenarios (TS-5, plan §4 "New golden scenarios" R1–R7)

Recorded on the current shape through the concept views, to be re-recorded on the target.
Each is one test file, a byte-level golden, a `.concept` golden and an allow-list.

| Scenario | Fixture | Pins |
|---|---|---|
| `reflection-never-crosses` (R1) | `INNER_WORK_LINKED_A` | none of Ada's reflection reaches Bob's reads, his turn's prompt, or a session-scoped `brain_activity.input` |
| `unrevealed-attempt-hidden` (R2) | `RECONCILER_SHOWN_B` | an attempt in AWAITING_SHARING / REFINING / READY is absent from its subject's reads, its status present; readable after the reveal |
| `reveal-all-ready-ada-first`, `-bob-first` (R3) | `FEEL_HEARD_B`, `RECONCILER_SHOWN_B` | either order of READY reveals exactly once; the delivered copies are the target's named additions |
| `needs-hidden-until-shared` (R4) | `NEEDS_CONFIRMED` | a partner's need label/evidence never reach the other (known leak today) |
| `choices-hidden-until-shared` (R4) | `STAGE4_REDESIGN_PARTNER_INACTIVE` | a partner's Stage 4 choices stay hidden until shared |
| `tombstone` (R5) | `TOMBSTONE_READY` | what account deletion keeps, removes and tombstones (ten known deviations today) |
| `author-sees-status-only` (R6) | `RECONCILER_SHOWN_B` | the author reads status, never the gap analysis, the offer or unsent feedback (known leaks today) |
| `declined-offer-no-trace` (R7) | `RECONCILER_SHOWN_B` | the author's reads are unchanged by the subject's decline except the direction's status (one known trace) |

How they work (`privacy.ts`, `scenario-checks.ts`, `reveal-checks.ts`):

- **Full read.** `fullRead` issues every session and user GET a client can make (`SESSION_READS`,
  `USER_READS`) as harness steps; scenarios that read at many phases use a named subset.
- **Probes.** Distinctive strings from the content that must not reach a reader; `findLeaks`
  scans bodies and SSE events, `findMissing` the content that must stay readable.
- **Prompt capture.** Under MOCK_LLM no prompt is persisted, so `capturePrompts` wraps
  `lib/bedrock`'s prompt-taking exports and records their arguments while calling through.
- **Known leaks are findings, not fixes.** A violation by today's code is listed in the
  scenario's allow-list module (`KnownLeak`: the exact step ⊃ probe, a bead-style finding, the
  evidence). The test passes only if the observed set equals the list: a new leak fails, and so
  does a listed one that stops happening — delete its entry when the target (or a fix) closes it.
- **Behaviour that does not exist yet** (rounds; closure items over shared needs) is never faked:
  the allow-list's `targetOnly` names the assertion the target re-record must add.
- **Unrepresentable states.** Today's account deletion leaves rows the migration mapping cannot
  direct; with `conceptUnrepresentable: 'record'` the concept baseline records the reason in place
  of a step's changes, and the allow-list (`mayBeAbsent`, `addedKeys`) lets the target supply them.

- **Allow-list rules are pinned, never wildcard where it matters** (TS-5 fix round 1): delivered
  copies are admitted only at the reveal step's index; `mayDiffer` names the exact keys a target fix
  changes and is always paired with a probe; `addedKeys … each` pins what a step the baseline could
  not record may contain; `replacedEntry` declares a row the target represents differently (R2: the
  pre-reveal resubmit is a new round on the target — round 1 superseded, round 2 inserted and
  revealed).
- **Concept labels come from a row's first appearance**, so today's in-place resubmit keeps the
  label the target's round-1 row will carry. Byte-level labels for rows a run deleted come from the
  fixture template; a label that would collide with a survivor's fails the run.
- **Two R4 checks are vacuous on the current shape**: "proposal_need / need_disposition name only
  need_share ids" can only hold here (the views join need_share, which is empty). The scenarios pin
  the emptiness; the bite is a `targetOnly` assertion (non-empty on the target).
- **The TS-5 fixtures are rebuild-stable by construction** (fix round 2). Their scenarios set
  `currentShape.explicitStamps`: the writer takes ONE clock read and makes every stamp a fixed
  offset of it — the scenario clocks, and every column the old factory left to `@default(now())` /
  `@updatedAt` (users, relationship and members, session, vessels, drafts, consents, share offers,
  proposals, reflections). Co-written rows never share a millisecond, so neither timestamp ranks
  nor a createdAt-ordered read (consent history) can move between builds — verified by building
  each TS-5 fixture twice. A need's concept rank breaks createdAt ties on its UUIDv7 id (creation
  order); with distinct stamps the tie no longer occurs. The 13 pre-TS-5 stages leave the flag off
  and stay byte-identical (fidelity tool).
- **Rows tied on an endpoint's only sort key compare as a multiset** (fix round 3, rule kind
  `tiedOrder`, applied to both the byte-level and the normalised comparison). Consent history sorts
  by `createdAt` alone and one needs share writes every consent with one `now`; conversations sort by
  `timestamp` alone and one request can write several messages. Such rows came back in heap order —
  measured flipping in an independent run. A tie is the same RAW key — the same millisecond — not
  the same normalised `<ts:…>` (fix round 4: keying on the normalised value merged every run-written
  row, all `<ts:fresh>`, and stopped asserting their order). Each step records its tie ranges from
  the raw payload (`tiedRanges`); before comparing, ranges recorded by either side are put into
  canonical order on both, and everything else — order across keys, values, counts — is positional.
  Never re-record a golden to the order a run happened to produce.
- **Bare calendar dates are normalised** to their day offset from the run's start
  (`<date:today+10d>`): Stage 4's `defaultCheckInDate` is today (UTC) + 10, and goldens recorded
  one day went red after UTC midnight.

GET `/sessions/:id/strategies` shuffles its list on every call (`controllers/stage4.ts`
`shuffleArray`); with more than one proposal it cannot be part of a baseline, so the scenarios on
such fixtures leave it out.

A scenario is worth adding when it exercises machinery no existing one does.
`empathy-reveal` was chosen over an easier write because it is the hardest write
in the product to reproduce in SQL by hand — a read-check-write under
Serializable isolation, an `updateMany` with an `increment`, a mutual-reveal
invariant spanning both partners, and fire-and-forget execution.

## Normalised baselines: the oracle that survives the rebuild

The byte-level goldens are shaped like today's tables, so the data-layer rebuild
(docs/backend/data-model/schema-migration-plan-2026-10.md §4) reddens them wholesale on
the first rename. Each scenario therefore records a second, **normalised** baseline,
`__golden__/<scenario>.concept.json`, in the same run:

- **What it holds.** Every step's HTTP body, plus the step's row changes read through the
  `old_concept_*` views, plus the full state of those views as restored (`initial`). No
  trace and no response-time state — both are shape-bound and stay in the byte-level file.
- **The views** (`concept-views/current-shape.sql`) project the old tables into the target
  schema's participant-centred vocabulary — `participant`, `conversation`,
  `participant_milestone` (the step-7 gate-key table), `message` with its role/kind split,
  `consent` as an arc, and so on; the file's per-view comments give each mapping. They are
  **owned by the harness**: applied to each run database after `restoreFixture` and before
  the first snapshot, never a Prisma migration. After the rebuild a target-shape file with
  the same view names and column sets replaces it. `CONCEPT_VIEWS` (`concept-views/index.ts`)
  declares each view's row identity and natural `ORDER BY`, since a view has no primary key;
  `concept_check_*` views list old-shape states the mapping cannot represent (an unmapped
  gate key) and fail the snapshot.
- **Labels.** The rename map in `normalize.ts` labels concept ids from the view rows alone
  (`<participant:ada@main>`, `<conversation:ada@main/MAIN>`, `<message:ada@main#3>`,
  `<milestone:ada@main/feel_heard>` as a row key), so the same code labels a run against
  the target views. Participants and conversations have no id in today's shape; the views
  derive one from the natural key (`md5(pair)::uuid`), and an unlabelled one fails the run
  like any other id. A message's label carries its audience, so a message routed to the
  wrong conversation reads as a different message.
- **Comparison.** Never byte-for-byte: `compareWithAllowList` asserts *baseline ⊆ run, plus
  only the changes the scenario's allow-list names* (`allow-lists/<scenario>.ts`) — keys
  that must become absent, keys that may be added, enum values that may narrow, rows the
  target may insert. An inserted row is admitted once, and only by a rule that pins it
  completely — structural key, audience, lineage, sender: a first version that matched on
  `kind` alone accepted a statement copied into its author's own conversation (review
  probe, TS-4 fix round 1). On the current shape nothing changes, so every rule holds trivially;
  any change outside the list fails. A rule marked `mustMatch` also fails if its path stops
  existing, so it cannot go vacuous.
- **Recording** names the normalised file explicitly and can never rewrite a byte-level one:
  `GOLDEN_UPDATE=session-read.concept npx jest session-read.golden`.

The concept snapshots run on muted harness connections outside every trace window, so the
byte-level goldens did not move. They set `jit = off`: the nested view plans cost enough to
trigger JIT compilation, measured at ~950 ms per view per snapshot against 2 ms without it.

## On the target shape (TS-9)

The harness runs against whichever schema the branch carries (`shape.ts` reads
`prisma/schema.prisma`; `GOLDEN_SHAPE` overrides). On the target shape:

| Piece | Target behaviour |
|---|---|
| Templates and runs | `mwf_tfx_<stage>` / `mwf_trun_<id>`, manifests in `__fixtures__/target/` — never the current shape's `mwf_fx_`/`mwf_run_`. |
| A session's own templates (work-9309) | `MWF_TARGET_FIXTURE_PREFIX=mwf_tfx_<tag>_` (strictly `^mwf_tfx_[a-z0-9]+_$`; anything else is refused) builds and clones `mwf_tfx_<tag>_<stage>` / `mwf_trun_<tag>_<id>`, manifests in `__fixtures__/target/override-<tag>/` (gitignored). For a branch whose schema differs from the shared `mwf_tfx_*` templates: build every stage with the variable set (`npx tsx src/testing/golden/cli.ts build <STAGE>`), run target tests and goldens with it set, drop the databases when done. Unset or empty: the default names exactly (`targetPrefixes`, `fixtures.ts`). |
| Schema | `target-baseline.ts`: the TS-7c baseline migration in the tree, applied verbatim; no fallback (it fails loudly). Never `db push`. |
| Job and identity | The harness sets `AI_DATABASE_URL` / `WORKER_DATABASE_URL` to `mwf_ai` / `mwf_worker` on the run database (`aiUrlFor` / `workerUrlFor` in `driver.ts`), and `DB_IDENTITY_BINDING=on`: AI and worker writes run under their real grants, identity-bound reads under the caller's identity. |
| Fixtures | `fixture-scenarios/target-shape.ts` writes the same scenario model through `pg`. Its contract is the **concept image of the current-shape fixture** (what `current-shape.sql` shows), so a concept baseline recorded on the current shape stays comparable; every place it writes a decoded rather than a "truer" value is marked FIDELITY. Repair-stage scenarios are refused. |
| Restore | Timestamps are `timestamptz`; the rebase runs with triggers off (`touch_updated_at` would stamp every row). Snapshots render `timestamptz` `AT TIME ZONE 'UTC'`, the same text as the old naive columns. |
| Concept views | `concept-views/target-shape.sql`: same names, same column sets, near-identity projections. |
| Byte-level goldens | Never re-recorded on the target (the runner refuses). Compared under the scenario's target allow-list instead of byte-for-byte. The trace goes through `traceMapped`: complete; every data statement `extended` (transaction control from the identity wrapper may be `simple`); isolation unchanged; relations within the rename map's image plus named additions; the paged message read's row count unchanged. Labels: `labelTargetRows` in `normalize.ts`. |
| `fixtureMask` rule | A fixture fact the target cannot hold as the current-shape fixture did, where a different value would also renumber every later `<ts:N>`: the runner checks the run's raw value (`expect`) and substitutes the baseline's before normalising. Always paired with a scenario assertion of the real value. A mask whose paths all start with `initial.` (`initial.<concept>.*.<column>`, `expect: 'sqlTimestamp'`) applies to the normalised baseline's restored state instead (`maskConceptInitial`; work-9klf). |
| Topic frame (work-9klf) | Every sent session carries `TOPIC_FRAME`, confirmed at the invitation's `message_confirmed_at` (the app cannot send or accept an invitation without it; `confirmTopicFrame` stamps both with one instant). The baselines hold none: `TARGET_TOPIC_FRAME_RULES` (bodies) and `TARGET_TOPIC_FRAME_INITIAL_RULES` (restored session row) in every allow-list, paired with `targetTopicFrameChecks`. |

`session-read` verifies on the target under `SESSION_READ_ALLOW` plus four pinned
fixture-representation deltas (`allow-lists/session-read.ts`: the compact `signedAt` instant,
a message's DTO stage, the user's split names, Ada's `empathy_submitted` milestone).

### TS-10 additions (Stage 2 / reconciler scenarios)

The six Stage 2 scenarios (`empathy-reveal`, R2, both R3 orders, R6, R7) verify on the target.
What it took, beyond TS-9's pieces:

| Piece | What it does |
|---|---|
| `changesMapped` rule (ruling R32) | Byte-level row `changes` are physical tables; compared through a table map (`TARGET_TABLE_MAP`, spec Absorbs). Every (table, kind) the run writes is an image of a baseline write at that step or a named addition with its count at that exact step; 1:1 tables keep their row count. Values are the concept comparison's. |
| ~~`pendingCluster` rule~~ (rulings R31, R37; removed in TS-12) | A full read of a TS-11 / TS-12 endpoint answered 500 on this branch until its cluster landed; listed reads could differ only as a 500 + error envelope (rank shifts pinned). TS-11 deleted its entries, TS-12 the last six (emotions, inner thoughts, inner thoughts list, inner work list, knowledge base recent/themes); with no cluster pending, the rule kind, `PENDING_CLUSTER_READS` and the comparator branch are deleted. |
| `changesMapped.droppedTables` (TS-11) | A baseline (table, kind) the run does not write at that exact step, with its reason — the mirror of `addedTables`, for a structural move (a StageProgress gate update that is a participant_milestone INSERT now; a milestone reached at a later step, R33). The run must write no image of it there, and an entry naming a write the baseline step lacks fails (stale). |
| `removedEntry` rule (TS-11) | ONE baseline array entry (pinned by `where`) may be missing from the run — the mirror of `addedEntries`: a row the target writes at another step (pair it with an `addedEntries` there) or hides by a ruling (a partner's unshared individual commitment). An equal run entry keeps it. |
| `refusedStep` rule (TS-10 fix round 1, m1) | A step the target refuses by a ruled fix where the baseline recorded it succeeding (R6's feedback draft about an unrevealed round → 404). The run must answer the named status and error code; the named baseline writes must be absent; every other change of the step is compared as recorded. Pair it with a scenario assertion. |
| Roles (work-k5fk.10.1) | Every target database is owned by `mwf_migrator` (templates are built logged in as it); the app logs in as `mwf_app` on the run database (APP_DATABASE_URL), the AI and worker as `mwf_ai` / `mwf_worker` (AI_/WORKER_DATABASE_URL), with identity binding on: all run on their grants alone. DATABASE_URL is the superuser's run URL, used only by tooling (E2E routes, the state factory). |
| `shapeTables()` (privacy.ts) | A scenario's snapshot tables in the shape in use. |
| Pair checks (scenario-checks.ts) | `targetMessageStageChecks`, `targetFixtureDeltaChecks` (compact signedAt, consent targetId), `authorClosureChecks` (R6/R7 closed values), `roundAndNotificationChecks`, `mockIndexChecks` — each pinned rule's real value. |
| Fixture names (FIDELITY) | The target writer puts the whole name in `first_name` so `name` and the display name equal the old fixture's; a split name renamed "Bob Ross" to "Bob" in every message a run writes. |

### TS-12 additions (R1 reflection-never-crosses, R5 tombstone)

Both verify on the target against their current-shape baselines (never re-recorded, R39); the
other nine stay green. What it took:

| Piece | What it does |
|---|---|
| `byteFixtureLabels` (goldenScenarioChecks → recordOrVerify `fixtureLabelsFirst`) | For a scenario that DELETES ranked rows (R5's walk deletes the leaver's conversation): every row the fixture template holds is labelled by the TEMPLATE's label, only rows new in the run by the run's. The survivors would otherwise re-rank (`<message:N>` is a global rank) and collide with the deleted rows' labels; the baseline was recorded with the fixture's ranks. A collision still fails. |
| `byteExtraLabels` (→ `extraLabels`) | Labels for rows the scenario wrote itself and the run deleted (R5 seeds the leaver's private rows right before the deletion so every absence rule of the walk has a row to find gone); each label must be unused. |
| `targetByteRules({ steps })` | The physical-table map for only these steps — R5's deletion step is the walk, pinned (`mayDiffer` on its `changes`) and asserted row by row against the database by the scenario. |
| `targetFixtureDeltaChecks({ partnerLeftFromStep })` | From that step on the partner has left: their compact instant is not shown (null). |
| `authorClosureChecks({ email })` | The author whose reads the closure pair checks (R5: Bob). |
| `GOLDEN_DUMP_DIR=<dir>` | A verify run also writes the run's normalised result (`<scenario>.json`, `<scenario>.concept.json`) there — to read a mismatch (e.g. which instant moved a rank); never compared or committed. |
| `pendingCluster` removed | With TS-12 no cluster is pending: the last six reads answer 200 and are compared; the rule kind, `PENDING_CLUSTER_READS` and the comparator branch are gone. |

Found by running R5: TOMBSTONE_READY is a LEGACY completion (StageProgress stage 4 COMPLETED,
rankings, no session closure). The stage shim completes Stage 4 at `closed`, so on the target
the journey's Stage 4 is IN_PROGRESS with the migrated selection gate, and the migrated shares
and choices fill the needs comparison and the Stage 4 state that today returned empty — pinned
in `allow-lists/tombstone.ts` with their pairs. Found by running R1: Stage 4's
`defaultCheckInDate` added ten days in LOCAL time and formatted in UTC, so within ten days before
a DST change it was a day late (fixed: UTC arithmetic; stage4-state.check-in-date.test.ts).

Hazard found: a test module that imports `lib/prisma` at load (here, through `stage-shim`)
creates the app's client BEFORE the harness repoints `DATABASE_URL` — the app then reads the
developer's database while the job writes the run database. Import such modules inside the test.

Hazard found: the trace classifies a statement by its first line; a `$queryRaw` template that
opens with a newline is traced as `other`. Start raw SQL on the template's first line.

### work-k5fk.1: the sign-in subject is `user_identity`

`user.clerk_id` moved to `user_identity (provider, subject)`, and the baseline seeds one AI
`user` row (`kind = 'ai'`). No baseline was re-recorded; the harness carries the move:

| Piece | What it does |
|---|---|
| `old_concept_user` (concept-views/target-shape.sql) | `clerk_id` is the user's identity subject (a scalar subquery with no LIMIT: a user with two identities fails the snapshot); only `kind = 'human'` rows (the old shape had no AI or persona row). The concept baselines — the seeded `<clerkId:ada>`, the bypass's `e2e_<user:ada>`, NULL on the tombstone — compare unchanged. |
| Fixtures (fixture-scenarios/target-shape.ts, fixtures.ts) | The writer seeds an `e2e` identity with the state factory's `e2e_<ms>_<random>` subject; `seededClerkIds` reads `user_identity`. Manifests gain `user` +1 (the AI row), `user_identity` 2, tables `persona`, `user_identity`. |
| Diff key (driver.ts) | `user_identity` rows are keyed by `(user_id, provider)`, not the PK: the bypass rewrites the seeded subject in place, which is a *change*, like the baseline's `User.clerkId` update — by PK it would read as a removed plus an added row. |
| `User → [user, user_identity]` (`TARGET_RELATION_MAP`, `TARGET_TABLE_MAP`, session-read's own relation map) | The bypass reads the caller's identity on every request and binds it on the first: both are images of the old `User` read/update. With two images `User` is not 1:1, so `changesMapped` takes `primaryImage` (`TARGET_PRIMARY_IMAGE`: `User → user`) and still compares the per-step row count on `user`. |
| tombstone walk rule | "user row is tombstoned" no longer checks `clerk_id`; a new rule asserts the tombstone's `user_identity` rows are gone (the snapshot gains `user_identity`). |

### work-k5fk.2: no relationship

`relationship` and `relationship_member` are dropped: nicknames are `user_contact` rows (the reader's own),
"one live session" is `live_session_pair`'s key, and `participant.added_by_user_id` names the initiator. No
baseline was re-recorded (the runner refuses on the target); `allow-lists/relationship-dropped.ts` carries the
change with one paragraph per baseline:

| Piece | What it does |
|---|---|
| `relationshipIdDropped(scenario)` (`absentKeys`, `mustMatch`) | Every session DTO (GET /sessions/:id, /state, the list) and person DTO (GET /people) loses `relationshipId`; each baseline's paragraph names the reads it moves. empathy-reveal reads no DTO and gets no rule (its paragraph says so). |
| `old_concept_session.relationship_id` (concept-views/target-shape.sql) | Dropped from the view (review round 1, F5: a synthesised id compared equal whatever its value, so it asserted nothing). `RELATIONSHIP_ID_CONCEPT_RULE` compares the restored session row's `relationship_id` as absent in every concept allow-list; concept-views.target.test lists it in `DROPPED_COLUMNS`. |
| Relation map | `RelationshipMember → user_contact` (the nickname read), `Relationship → (none)` — common.ts and session-read's own map. |
| Fixtures (fixture-scenarios/target-shape.ts) | The old members' nicknames are written as each user's `user_contact` entry for the other at the member instant; the relationship row's clock reads stay, so no instant moves. The inviter's participant has no adder, the others are added by the inviter. Manifests lose `seeded.relationshipId` and the `relationship`/`relationship_member` counts and tables; they gain `user_contact` (2 with a partner) and the tables `user_contact`, `live_session_pair` (`live_session_pair` rows only where two humans share a live session). |
| Nicknames | Resolved at read time from the reader's own rows (their user_contact entry — authoritative even when cleared — else their own accepted invitation's invitee_name); nothing is written into another user's row (review round 1, Q1). |
| tombstone walk rules | "the leaver's own user_contact entries are gone" (the old cascade removed her member row) and "the partner's own entry for the leaver stays"; `user_contact` joins the after-snapshot and the leaver census. |

### work-k5fk.3, step 6a: every child carries its participant's seat

Every child of `participant` gained `session_id` and the user id of each participant it names (`*_user_id`),
pinned by composite foreign keys; `participant.id` and the old FKs stay (design note §7 row 6a). No baseline was
re-recorded and no rule was added: the concept views project none of the new columns, changesMapped compares
concept values, and the writers' new reads (`participant`, `conversation`, `empathy_attempt`) are already in the
trace image. `allow-lists/participant-key.ts` holds the one-paragraph reason per baseline. The two scenarios that
seed rows by raw SQL (tombstone, choices-hidden-until-shared) name the new NOT NULL columns in their seeds.

### work-k5fk.3, step 6b: participant is (session_id, user_id)

`participant.id` and every `*_participant_id` column are gone; a row names its participants by `session_id` and a
user column. The harness carries the change without re-recording:

| Piece | What it does |
|---|---|
| Concept views (`concept-views/target-shape.sql`) | The concept vocabulary keeps its participant ids: each view derives one as `md5('participant:' \|\| session_id \|\| ':' \|\| user_id)::uuid`, current-shape.sql's own formula for its keyless participant rows, so the concept rows, their order and their labels (`<participant:ada@main>`) are what they were. |
| Byte-level labels (`normalize.ts` `labelTargetRows`) | A participant has no id to label; conversations, drafts, attempts, needs, offers, reviews and consents take their owner from the row's user column (`<user:ada>`), the same owner label they took through the participant before. |
| Scenario and reveal checks | Read the user columns directly (no join through `participant.id`). |

`allow-lists/participant-key.ts` gives the per-baseline reason for both steps.

### work-k5fk.4, step 7: a message is (conversation_id, seq)

`message.id` is gone: a line is keyed by its conversation and `seq`, numbered by `t_message_seq` from
`conversation.next_seq`. The API keeps `MessageDTO.id` as the derived `"<conversationId>:<seq>"` and adds `seq`.
No baseline was re-recorded; `allow-lists/message-key.ts` carries the change, one paragraph per baseline:

| Piece | What it does |
|---|---|
| `messageSeqAdded(scenario)` (`addedKeys`, `mustMatch`) | Every MessageDTO (`data.messages.*`, `data.messages.messages.*`) gains `seq` — the one added key; message-seq.target.test asserts it is the number in the id. |
| `MESSAGE_ID_RE` (`normalize.ts`) | The API id is matched as ONE token before the uuid pattern and takes the message's label; an unlabelled one falls through to the uuid pattern, whose `<conversation:…>:N` never equals a baseline label. |
| Byte-level labels (`labelTargetRows`) | `<message:N>` is the global rank by `(created_at, xmin, ctid)`, keyed by the API id. The uuidv7 id broke a same-millisecond tie by creation order; with no id, creation order is the inserting transaction then the heap position (messages are append-only, so neither moves in a run). No key of the row reproduces it — `(conversation_id, seq)` and `(seq, conversation_id)` each swapped recorded ties (measured on TOMBSTONE_READY and FEEL_HEARD_B). |
| Concept views (`concept-views/target-shape.sql`) | `old_concept_message.id` is minted from the key: 20 hex digits of `md5('message:' \|\| conversation_id)` then seq as 12 hex digits, so the labeller's id tie-break orders a conversation's lines by seq; the labeller reads seq back from the last 12 digits to label the API id too. `old_concept_conversation_read_state.last_seen_message_id` is minted from the read state's pair the same way. |
| Snapshots (`snapshot.ts` `UNSNAPSHOTTED_COLUMNS`) | `conversation.next_seq` is never read: it moves on every message insert, and would read as a conversation UPDATE no baseline recorded. `touch_updated_at` skips the counter's UPDATE, and the trace never sees it (it runs inside the trigger). |
| Fixtures (`fixture-scenarios/target-shape.ts`) | The writer queues every message and inserts them ordered by instant (ties keep the scenario order), so a fixture's seq order is its created_at order, as the app writes it; the scenario model lists messages by participant and phase. |

### work-keq6: progress is the milestones map

The progress DTOs dropped `gatesSatisfied` and the hand-built `milestones`
object (owner decision 2026-11-03, single source of truth). The baselines stay
as recorded; the allow-lists carry the change:

| Piece | What it does |
|---|---|
| `MILESTONE_DTO_RULES` (common.ts, in `READ_DTO_RULES`; session-read `mustMatch`) | `gatesSatisfied` absent and `milestones` added at every `myProgress`/`partnerProgress`; the old `data[.progress].milestones` absent and `witnessStartedAt` added there. |
| `NEEDS_SHARED_AT_RULE` | GET /needs gains `sharedAt` (the caller's own share; `needs_shared` is session-scoped, R33). |
| `RECONCILER_ANALYSIS_DROPPED_RULE` (common.ts, in `READ_DTO_RULES`; `mustMatch` at the author's reads via `authorAnalysisClosed`) | reconciler/run and reconciler/status lose `aUnderstandingB` / `bUnderstandingA`: flags only (APIB-1, RLS-1, work-8xg3). |
| `milestoneMapMask` / `DEFAULT_MILESTONE_MASK` | The maps' instants masked to null before normalisation: a map holds instants the old body never held, and a new instant renumbers every later `<ts:N>` of the step. A scenario whose old body DID hold some of them (its gate JSON's instant, `milestones.needsIdentifiedAt` on GET /progress) keeps those keys ranked — needs-hidden (`needs_confirmed` in stage 3), choices-hidden and tombstone (`choices_shared`, …). A mask can only mask, never protect: a key ranked at some steps is left out of the general rule and masked at the others by a step-pinned `only` rule. |
| `targetMilestoneChecks` (scenario-checks.ts, inside `targetFixtureDeltaChecks`) | The pair: every raw `myProgress.milestones` is exactly the reader's participant_milestone rows reached by the step's end; every `partnerProgress.milestones` exactly the partner's ∩ `PARTNER_VISIBLE_BY_STAGE` — a LITERAL copy of the old partner-gate table, never imported from production (stage-shim.test pins the production constant to it) — of the partner's stage, with `invitation_sent` as `true` (never wider than the old partner gates); `witnessStartedAt` the reader's stage-0 completion; GET /needs `sharedAt` the reader's earliest live share (null on the empty answer). |

`concept-views/current-shape.sql` keeps its `gatesSatisfied` mapping: it projects the OLD tables, where
`StageProgress.gatesSatisfied` is the stored column.

## Four hazards found by running it, not by reading

**`node-postgres` and naive timestamps.** All 144 timestamp columns are
`timestamp without time zone`. `pg` parses OID 1114 using the *process* timezone
while Prisma writes UTC. Computing the fixture rebase in JavaScript produced an
error exactly equal to the local UTC offset — 7 hours on a PDT machine, and
**zero in CI if CI runs UTC**, which is what makes it dangerous. Fixed by doing
the arithmetic in SQL against `now() AT TIME ZONE 'UTC'` and selecting timestamps
as `::text`. Verified identical under `TZ=UTC` and `TZ=Pacific/Chatham` (+12:45).

**Hand-maintained table lists rot.** `backend/snapshots/create-snapshot.ts`
enumerates 41 tables against a 68-model schema — every `Stage4*` and `Tending*`
table is missing. Fixtures cut that way would restore cleanly and silently lack
their defining state. Every list here comes from `information_schema`.

**Two timestamps a millisecond apart have no reliable order.** The first write
scenario failed 3 runs in 5 with a thirteen-line diff describing no behavioural
change. Cause: `ConsentRecord.decidedAt` (app code calling `new Date()`) and
`ConsentRecord.createdAt` (Prisma resolving `@default(now())` client-side) are
two independent JavaScript millisecond stamps about 1ms apart. When they landed
in the same millisecond, two ranks became one and every later rank shifted.
Keying ranks by occurrence site removed the cascade but not the cause — the
*order* of two stamps a millisecond apart is itself random, and the same
exposure exists between any two rows written back-to-back, such as the two
reveal messages 1ms apart. Hence the fresh/carried split: this run's own writes
are unorderable noise, the fixture's lattice is exact. What that gives up is
equality between any two fields — `revealedAt == deliveredAt` is meaningful and
`decidedAt == createdAt` is a coincidence, and at millisecond resolution they
are indistinguishable. "These columns were written by one statement" belongs to
the SQL trace instead, which now exists and sees the transaction envelope
directly.

**`changesAtResponse` is a race whenever writes outlive the response.**
`consentToShare` fires the reconciler without awaiting it, and the same endpoint
was measured returning with its empathy attempt on `READY` in one run and
`REVEALED` in the next. A step now declares `asyncBoundary: true` and the golden
records that the response-time state is a race rather than freezing one sample
of it as a baseline. The field still means what it always did for synchronous
steps.

## Discrimination results

A harness that cannot fail is worthless, so the acceptance criterion is mutation,
not green tests. Each mutation was applied to the **current Prisma code** and the
harness required to go red.

| Mutation | Result | |
|---|---|---|
| Strip the `forUserId` privacy filter | **caught** | diff named both message-read steps |
| Route reads to the partner (`forUserId: { not: user.id }`) | **caught** | 13 → 10 rows, plus content |
| Reverse result ordering | **caught** | `<message:1>` mismatch at position 0 |
| `orderBy: timestamp` → `orderBy: id` | passed | **true pass** — verified 0 of 23 rows change order, because cuid v1 is k-sortable and messages were created in timestamp order |
| Remove the `take` limit | passed | **real blind spot** — see below |

And against the write path (`empathy-reveal`, the Stage 2 mutual reveal):

| Mutation | Result | |
|---|---|---|
| Remove `statusVersion: { increment: 1 }` from the reveal | **caught** | 3 → 2 at four sites, including both HTTP bodies |
| Remove `revealedAt` from the reveal update | **caught** | `<ts:fresh>` → `null`, and `changedFields` shrank 5 → 4 |
| Route the reveal commentary to the guesser instead of the subject | **caught** | `<user:ada>` where `<user:bob>` was expected — and the scenario's own routing assertion *passed*, because each partner still received exactly one message. Only the golden's content-to-recipient pairing saw it. |
| Move the reveal write outside its Serializable transaction | passed | **real blind spot** — same class as the dropped `take` |

The normalised baseline (below) was put through the routing mutation as well (TS-4,
2026-10-19): routing the reveal commentary to the guesser turned
`empathy-reveal.concept.json` red on the swapped message content in both conversations and in
both partners' message reads, alongside the byte-level golden.

Both blind spots are now covered by the SQL trace (below), confirmed by a
separate mutation-gate pass: all five mutations above go red against it, and two
further ones written for that gate — removing a redundant `session.findFirst`,
and turning a `findMany({ id: { in: … } })` into a per-id loop — produced diffs
confined entirely to `trace.*`, with no HTTP body and no row movement at all.

Both escaped mutations changed no row and no response byte. Removing
`take: limit + 1` fetches every row and the controller slices to the same page,
so `hasMore` computes identically; moving the `updateMany` out of its
transaction writes the same rows in the same order. What changes in the first is
how many rows Postgres read, and in the second the transaction envelope and the
TOCTOU race it exists to prevent. That is the whole class of query-efficiency
and atomicity regression — an N+1, a lost `LIMIT`, a join replaced by a loop, a
silently downgraded isolation level — and **HTTP-level diffing cannot see any of
it**.

Repeatability: 5 consecutive runs across 3 timezones, all byte-identical, plus 7
consecutive green runs of both scenarios after the fresh/carried change. The
trace added 48 recorded runs for the variance measurement below, then 5
consecutive verify runs plus `TZ=UTC` and `TZ=Pacific/Chatham`.

## The SQL trace (`trace.ts`)

Every step records what it asked of Postgres, read back from Postgres's own log.
No application code is involved, which is the point: it has to keep working
after Prisma is gone.

**How the capture works.** `ALTER DATABASE <runDb> SET log_statement='all'`, plus
auto_explain loaded through `session_preload_libraries` for `Actual Rows` per
plan node. Both are per-database, need no server restart, apply only to
connections opened afterwards, and die with `DROP DATABASE`. The log is read
back with `podman logs`. One setting cannot be per-database — `log_line_prefix`
is `PGC_SIGHUP` — so it is set once server-wide and left; see
`docs/development/local-setup.md`.

`pg_stat_statements` was ruled out and should not be revisited.
`shared_preload_libraries` is empty on this container and the setting is
postmaster-context, so it needs a restart of an always-on service; `LOAD` and
`CREATE EXTENSION` both *succeed* and then every function errors, which is a
trap that looks like it works. It is also structurally weaker: an aggregate keyed
by normalized query text has no ordering, no backend identity and no transaction
grouping, so it cannot answer "did these two statements run in one transaction".

**What a step records.** Statement and transaction counts, kinds, relations
touched, rows read per relation, plan node types, and — grouped by virtual
transaction id — the transaction envelope with its isolation level. Identical
transactions are grouped with an occurrence count, so a redundant query removed
reads as `occurrences: 13 -> 12` rather than shifting a hundred array positions.

**What it never records: SQL text, bind values, durations, costs, pids, vxids.**
The privacy half is not theoretical. `log_parameter_max_length=0` suppresses
`DETAIL: parameters:` and `auto_explain.log_parameter_max_length=0` suppresses
`Query Parameters:` — the second was found only by capturing and reading the
output, because setting the first alone still emitted
`Query Parameters: $1 = 'nope'`. And even with both at 0, Postgres inlines bind
values into plan quals: a real capture produced
`Filter: ("forUserId" = 'u1'::text)`. So the rule is not "filter the text", it is
that a traced statement has no text-shaped field at all — kind, protocol,
relations, counts and node types, with nowhere for a value to land. The parser
also discards `DETAIL: parameters:` records outright, as a second layer.

### What it makes visible

| | recorded |
|---|---|
| dropped `take: limit + 1` | `messages page of 5` reads `Message: 6`; unpaginated reads 13. `topRows` moves with it, and the `Limit` node disappears — three independent signals for one mutation. |
| reveal moved out of its `$transaction` | `consent as bob` records exactly one shape with `isolation: SERIALIZABLE`, `statementCount: 5`, `BEGIN / SET_TX / SELECT EmpathyAttempt / UPDATE EmpathyAttempt / COMMIT`. Moving the write out splits it into two vxid groups and drops the isolation level. |

"Has a `BEGIN`" is **not** a discriminator — Prisma wraps a bare `updateMany` in
its own implicit BEGIN/COMMIT, so the mutated code still has one. Grouping is
always by vxid.

### Reading a trace diff during the migration

The predictable way this oracle fails is not a missed regression. It is the first
hand-written-SQL PR turning every `trace.*` field red at once, and someone
re-recording the lot under deadline. Some of what a trace pins is a behaviour
contract the migration must preserve; some of it is Prisma-shaped bookkeeping the
migration will legitimately change. Know which before you touch a golden.

| Field | | What a change means |
|---|---|---|
| transaction grouping (`transactions`, `statementCount`, which statements share a shape) | **contract** | Work moved into or out of a transaction. This is the atomicity guarantee; a change here is a defect until argued otherwise. |
| `isolation` | **contract** | A Serializable block was lost or downgraded. Never expected churn — the parser understands every spelling, so a faithful reimplementation records the same level however it opens the transaction. |
| `rowsRead`, `topRows` | **contract** | The query reads a different number of rows. This is the whole cost channel. |
| `relations` | **contract** | Different tables touched — a join dropped, a lookup added. |
| `planNodes` | **mostly contract** | A vanished `Limit` is the dropped-`take` signal. But an equivalent query can legitimately plan differently (`Bitmap Heap Scan` vs `Index Scan`) at identical row counts; check `rowsRead` alongside it before calling it a regression. |
| `byKind`, `statements` | **incidental** | Inflated by Prisma's own bookkeeping: it wraps single writes in `BEGIN`/`COMMIT` and emits a standalone `SET TRANSACTION`. A hand-written equivalent that opens `BEGIN ISOLATION LEVEL SERIALIZABLE` legitimately records two fewer statements for the same behaviour. |
| `connections` | **incidental** | Pool shape. Unasserted on every step since Prisma 7 (see below). |
| `protocol` | **security tripwire** | See below. |

**On `protocol`: keep it.** The case for dropping it is real — which wire protocol
a driver chose is invisible to a user and irrelevant to correctness, and it will
churn, because `node-postgres` uses the simple protocol for a query with no bind
parameters where Prisma always used a named prepared statement.

It stays because that churn *is* the signal. `protocol: 'extended'` means the
client sent bind parameters; `'simple'` means it did not. On a data query
carrying user content, "no bind parameters" means the values were interpolated
into the SQL string — and this is a product whose entire thesis is a privacy
boundary, being migrated to hand-written SQL by people under deadline. Nothing
else in this artefact can see that, and no HTTP assertion ever will.

So `protocol` moving is not noise to absorb, it is one question to answer: was a
constant inlined (fine, re-record and say so), or was a *value* inlined (stop).
It is the cheapest SQL-injection tripwire available here, and it costs one enum
per statement.

### Postgres 16 vs 18: the capture layer is version-sensitive

PG18 renders `EXPLAIN ANALYZE` row counts to two decimal places —
`actual rows=6.00 loops=1` where PG16 writes `actual rows=6 loops=1`. The parser
originally required a bare integer, so on PG18 **no plan node matched at all**
and every `topRows` and `rowsRead` silently became 0: the entire cost channel,
the thing that catches a dropped `LIMIT`, stopped existing. Verify mode would
have been loud about it; record mode would have baked an empty channel into a
baseline and left a green suite attesting to it. Found by a PG18 upgrade
rehearsal, not by this harness. Both renderings are now covered by table-driven
tests built from real output captured side by side on both containers.

The dev container (`mwf-postgres`) has been PostgreSQL 18 since 2026-10-12; 16 cannot run the
schema at all since `uuidv7()` ids. The 16 renderings stay covered because they are what any
pre-upgrade capture contains. Two consequences of the version change:

**PG16 and PG18 disagree on nested-loop row counts, and PG18 is right.** `rows`
is a per-loop average. On identical data, PG16 renders `rows=6 loops=2` and PG18
renders `rows=6.50 loops=2` for a scan whose true total is 13 — PG16 rounds the
average to an integer and loses a row. The parser multiplies and rounds, so it
reports 12 on PG16 and 13 on PG18. No parser can reconcile that; against
a PG16 capture, PG18 `rowsRead` on nested-loop inner scans may shift slightly and **that is a
fidelity improvement, not a regression**. Nodes with `loops=1` — nearly all of
them — are unaffected and compare exactly across versions.

**A rendering change now fails at capture, not at diff.** `auto_explain.log_analyze`
is on, so every executed plan node must report `(actual rows=… loops=…)`. A node
carrying `(cost=` but no readable counts, and not `(never executed)`, sets
`complete: false` with reason `plan-rows-unparsed`. Note this is deliberately
narrower than the obvious guard of "the plan parsed to zero recognised nodes",
which would **not** have caught PG18: node lines still matched, because `(cost=`
did not change. Only the counts moved, so the assertion sits on the counts.

### Four things measurement forced

**The harness must mute its own connections.** `empathy-reveal` snapshots the
whole database (~68 SELECTs) and `settle()` polls up to 50 times per step, so an
unmuted harness emits thousands of statements. Measured with capture on:
journald rate-limited (`Suppressed 35097 messages`), 3000 statements arrived as
1562, and the end marker was lost. Filtering by `application_name` afterwards
does not help — the journald budget is spent before anything is filtered. So
`withClient` self-mutes immediately after connect.

**Plan shape had to be pinned with `plan_cache_mode='force_custom_plan'`.**
Prisma issues *named* prepared statements, and Postgres switches a named
statement from a custom to a generic plan on its sixth execution. Prisma's
`findMany` emits `… WHERE "id" IN ($1) OFFSET $2` with `$2 = 0`; a custom plan
knows the offset is zero and elides the `Limit` node, a generic plan cannot.
Which pooled connection serves a request decides which side of the sixth
execution it lands on, so the same query recorded `["Limit","Index Scan"]` in one
run and `["Index Scan"]` in the next — six runs produced four distinct traces for
one step, with identical rows read either way. Forcing custom plans removes the
coin flip at its source instead of banding the artefact away, which is what keeps
"the `Limit` node disappeared" usable as a real signal.

**Connection attribution had to be dropped, and it was the plan.** `<conn:N>` by
order of first appearance was measured unstable on every step where the pool
opened more than one connection (4 distinct results in 6 runs on `session state`,
6 in 6 on `consent as bob`); the identical data with the label removed was stable
6/6 everywhere. Which pool slot served a transaction is scheduling, not
behaviour. The *count* of distinct connections is still recorded. The vxid
grouping — the part that answers "did these run together" — is kept in full.

**A quantity is asserted exactly, or refused outright. Never fitted to a range.**
48 recorded runs of both scenarios say what moves, and it is two things, both on
`consent as bob`, where the request and the fire-and-forget reveal overlap:

| | distribution over 48 runs |
|---|---|
| `connections` | 4 ×45, 3 ×3 — **and 5 once, off-sample** |
| `rowsRead.Message` (rollup) | 34 ×46, 35 ×2 |
| one `Message`-only `Index Scan` | 0 rows ×46, 1 row ×2 |

Everything else was identical 48/48: statement count (139), transaction count
(129), kinds, isolation, every plan node type, and every other relation on that
step — `EmpathyAttempt` 23, `RelationshipMember` 35, `Relationship` 21, `Session`
21, `User` 19, `StageProgress` 8, `UserVessel` 6, `EmpathyDraft` 2, and three
zeroes. All 6 steps of `session-read` and the other 7 of `empathy-reveal` were
stable 48/48 with nothing declared at all.

Both moving quantities are **refused**, not ranged, and the history is the
argument. An interim version declared `connections: [3, 4]` from the first 18
runs. The mutation gate then produced `5` on a clean, unmutated tree — a value 48
runs never showed — and `connections` also moved under two unrelated mutations,
so it cannot separate "the pool scheduled differently" from "a regression added a
query". A range that fails on a clean tree trains a reader to dismiss exactly the
failures this harness exists to raise, and a reader who dismisses them eventually
re-records the golden to make the red go away.

`rowsRead.Message` looked far tighter — 46 of 48 at one value, moving by a single
row — but it is the same kind of claim. The raced statement is a `findMany` with
no `LIMIT`, so nothing bounds it at one row, and the reveal inserts *two* Message
rows in separate autocommit transactions. `34-35` was a property of the sample
exactly as `3-4` was, so it went too.

`EmpathyAttempt` is the control that shows the line is real and not superstition:
the reveal writes it too, and its read counts stayed at 23 across all 48 runs.

The reason is narrower than it first looks, and an earlier version of this
section got it wrong. It said "INSERT/DELETE moves row counts; UPDATE cannot",
which is false: a read predicated on a mutated column moves with it, and
`WHERE status = 'READY'` raced against this very reveal's `READY → REVEALED` flip
returns 2 rows before and 0 after without a single row being inserted or deleted.
This app is full of status-filtered reads, so that rule would have been misapplied.

**The real condition: a read count is assertable under background work only if
the read's predicate closure is invariant under those writes** — the set of rows
it matches cannot change, whether by rows appearing, disappearing, or starting or
stopping matching. That is a per-query argument, not a per-statement-kind one.
Here the `EmpathyAttempt` reads predicate on immutable identifiers, so the
reveal's `UPDATE` cannot move them; the `Message` reads predicate on a session and
stage the reveal `INSERT`s into, so they can.

So the scenario declares `traceUnasserted` for `connections` and `Message` on that
one step, and nothing else anywhere is coarsened. `connections` stayed exact on
every synchronous step, where it never moved under Prisma 6's engine pool. Under
Prisma 7 the client goes through the pg driver adapter, and `pg.Pool` opens a
connection whenever every open one is busy; `session state` fires its queries
through `Promise.all` and was measured at 3, 5 and 6 on a clean tree. So
`driver.ts` now refuses `connections` on every step — the same refusal, not a
range — and `Message` on `consent as bob` remains the only per-step declaration.
`topRows` is suppressed only
where the unasserted scan *is* the plan root — validated against 30 captures, the
statement that flips is a bare `Index Scan`, while five `Limit -> Index Scan
Backward` statements over the same relation are stable at 0 and keep their exact
`topRows`, so a `Limit` that stopped limiting is visible even on the relation this
step cannot count.

Two earlier versions are recorded here because the corrections are the point. The
first discarded the whole `rowsRead` map on any `asyncBoundary` step — far coarser
than the evidence, on the only step carrying a write path. The second replaced
that with fitted ranges, which failed on a clean tree. What survives both is the
narrowing, not the fitting.

**An empty or truncated window fails loudly.** Same lesson as `settled`, one
layer down: a smaller trace is indistinguishable from the code having got
cheaper. Each step is delimited by sentinel statements on a dedicated unmuted
connection rather than by wall clock, because the container's clock is the podman
VM's and drifts against the host's.

**Truncation is detected by marker loss and by nothing else** — state that
plainly, because an earlier version implied more. It also checked for journald's
`Suppressed N messages` notice, and that check was dead code: journald emits the
notice into the VM journal attributed to `user@501.service`, never into the
container stream, so `podman logs` cannot contain it, and its
`systemd-journald[…]:` line shape would be rejected by the record prefix anyway.
Worse, the check copied matched text into `incompleteReason`, which is embedded
in the artefact and written to a golden in record mode — a probe drove real
user-shaped content into a golden through it. Both the check and its fabricated
unit-test sample are gone, and `incompleteReason` is now a closed enum plus
counts with a test pinning that it can never contain window content.

What remains: a missing sentinel, a duplicated one, markers out of order, or zero
statements from the app all set `complete: false`, and both scenarios assert on
it. Rate limiting severe enough to drop statements will normally drop the end
marker too, which *is* caught; a drop that spares both markers would pass. The
mitigation that actually works is not detection, it is `withClient` self-muting so
the budget is never approached. Every wait is bounded (10 reads, 400ms apart).

**Nothing may fall outside every window.** `settle()` watches rows, so a trailing
read that touches none can outlive it and either contaminate the next step's
window or land between two and be seen by neither. Both scenarios assert that
zero app-under-test statements fall outside all windows. Measured at zero today —
this is prevention, and it is how an undeclared fire-and-forget path added later
announces itself.

## Known gaps — read this before trusting a green run

An adversarial review found eleven attack paths. Five were fixed (see the commit
"close five false-pass paths"). These remain open, and a green run does **not**
mean they are covered:

- **Negative authorization cannot currently fail.** `handleE2EAuthBypass`
  *creates* an unknown `x-e2e-user-id` rather than rejecting it, so a scenario
  asserting "an outsider gets 403" would mint that outsider and record whatever
  they can see as the expected result. Any such scenario needs a strict bypass
  mode first. (Related: `requireSessionAccess`'s invitation fallback grants
  access to any authenticated non-inviter on a session with an ACCEPTED
  invitation — tracked separately as `work-kpkq.2`.)
- **One write scenario, not a covered write path.** `empathy-reveal` closes the
  "no writes at all" gap — it exercises `describeChange`, `timestampFacts`, the
  settle machinery and the async boundary, and it passes a four-mutation gate.
  But it is one path. The 23 client-written `@updatedAt` columns are covered
  only where this scenario happens to touch them (`User`, `EmpathyDraft`), and
  every other write in the product — Stage 3 needs, Stage 4 proposals, inner
  work, tending — has none.
- **Out-of-scope writes are invisible *except* in `empathy-reveal`,** which
  declares whole-database scope derived from `information_schema`. That is the
  pattern the scoped scenario should move to; it immediately showed that the E2E
  auth bypass writes `User.clerkId` and `User.updatedAt` on every request,
  including GETs, which the scoped read scenario could not see.
- ~~**jsonb timestamps are not rebased.**~~ Closed by `rebaseJsonTimestamps` —
  ISO-8601 values inside the 17 `Json` columns now shift with the 144 timestamp
  columns. Parsing *these* in JavaScript is safe, unlike the naive columns,
  because they carry an explicit `Z`.
- **The fixture drift check compares table names only.** An added column, a
  changed default, or a new enum value passes it.
- **SSE `data:` is parsed one line per event.** Multi-line `data:` is legal and
  would be silently dropped at both record and verify.
- **Response headers and external side effects are never compared.** A migration
  that drops an Ably publish or a push notification while writing the same rows
  passes everything here.
- **The SQL trace is podman-shaped and local-only.** `LogReader` is an interface
  so CI can swap the source, but only `podmanLogReader` exists, and capture needs
  a superuser. A scenario that does not opt in records no trace at all, and
  nothing fails if a future scenario forgets to.
- **A trace cannot attribute a statement to a call site.** It has no SQL text by
  design, so `SELECT on Message reading 6 rows` is as specific as it gets. When
  two call sites issue structurally identical queries, the trace cannot tell you
  which one regressed — only that one more or one fewer happened.
- **No step asserts its connection count**, so a change in pooling (or a query
  added to a `Promise.all`) is visible only through `statements` and shapes.
- **The one step with background writes cannot assert `Message` row counts.** A cost regression confined to reads of `Message` during the
  reveal would pass. `consent as bob` is the only such step today, and it is also
  the one carrying the Serializable envelope this oracle most wants to watch. Its
  other eleven relations are still asserted exactly.

## Conventions

- **Never bulk-regenerate goldens.** Every accepted change needs a written
  reason. A harness whose baselines are refreshed on failure always passes.
- **A mutation that escapes gets explained, not waved away.** Two escaped here;
  one was a genuine no-op and one was a real gap. Both are recorded above.
- Scenarios declare their table scope, keeping unrelated background writes out of
  the diff.
