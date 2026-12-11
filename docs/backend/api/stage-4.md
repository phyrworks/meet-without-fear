---
title: "Stage 4 API: Strategic Repair"
sidebar_position: 11
description: Endpoints for collaborative strategy proposal, willingness selection, agreement documentation, and Tending check-ins.
slug: /backend/api/stage-4
updated: 2026-05-25
---
# Stage 4 API: Strategic Repair

Endpoints for collaborative strategy proposal, willingness selection, agreement documentation, and Tending check-ins.

## Overview

Stage 4 is **sequential** (unlike stages 1-3 which are parallel). Both users must complete Stage 3 before either can enter Stage 4.

> **Two flows coexist in the codebase.**
>
> The **redesigned flow** (primary) uses a willingness-selection model: proposals are AI-captured, both users indicate willingness (WILLING / NOT_WILLING) per proposal, then stage 4 closes explicitly via `POST /stage4/close`. See [Stage 4 Redesign endpoints](#stage-4-redesign-primary-flow) below.
>
> The **legacy flow** (vestigial) used private ranking followed by overlap reveal. Its endpoints (`/strategies/rank`, `/strategies/overlap`, `/strategies/ready`) remain in the router for backward compatibility but are not the primary resolution path.

### Data persistence
- Proposals → `StrategyProposal` with `kind` (SHARED_PROPOSAL | INDIVIDUAL_COMMITMENT), `source` (USER_SUBMITTED | AI_SUGGESTED | CURATED), and `status` (ACTIVE | REVISED | REMOVED | CONVERTED_TO_AGREEMENT). The redesigned walkthrough exposes a source label (current user, partner, AI, or unknown) so users understand where options came from.
- Willingness selections → `Stage4ProposalSelection` per user per proposal
- Coverage audit → `Stage4NeedCoverage` tracks which confirmed needs are addressed by proposals
- Walkthrough state → `StageProgress.gatesSatisfied.stage4Walkthrough` stores the caller's focused phase, current need, covered needs, and skipped needs
- Closure → `Stage4Closure` records the final outcome kind (SHARED_AGREEMENT | NO_SHARED_AGREEMENT)
- Agreements → `Agreement` rows linked to proposals via `proposalId`
- Follow-up check-ins → `TendingEntry` rows scheduled from `Agreement.followUpDate`
- Legacy rankings → `StrategyRanking` (ordered array of proposal IDs; used by legacy flow only)

---

## Stage 4 Redesign (Primary Flow)

The redesigned endpoints replace the ranking model with a willingness-selection model. They are the canonical path to Stage 4 resolution.

### Get Stage 4 State

Returns the consolidated Stage 4 state: proposal inventory, needs coverage audit, selections, focused walkthrough state, quality warnings, and closure outcome.

```
GET /api/v1/sessions/:id/stage4
```

#### Response

```typescript
interface GetStage4StateResponse {
  phase: Stage4Phase;
  inventory: ProposalInventoryDTO;
  coverageAudit: Stage4CoverageAuditDTO;
  mySelections: Stage4SelectionDTO[];
  partnerSelections: Stage4SelectionDTO[];  // visible after both users share
  mySelectionStatus: 'NOT_STARTED' | 'SUBMITTED';
  partnerSelectionStatus: 'NOT_STARTED' | 'SUBMITTED';
  walkthrough: Stage4WalkthroughDTO;
  outcome: Stage4OutcomeDTO | null;
  tendingPreview: TendingPreviewDTO | null;
}

interface ProposalInventoryDTO {
  sharedProposals: ProposalCardDTO[];
  individualCommitments: ProposalCardDTO[];
  unaddressedNeeds: UnaddressedNeedDTO[];
  removedProposalCount: number;         // REMOVED proposals the caller can see: their own, and the partner's shared ones
  removedProposals?: ProposalCardDTO[]; // the caller's OWN removed proposals, for the Restore list; never the partner's
}

interface ProposalCardDTO {
  id: string;
  kind: Stage4ProposalKind;   // SHARED_PROPOSAL | INDIVIDUAL_COMMITMENT
  description: string;
  ownerLabel: 'You' | string;  // partner display name for partner-owned proposals
  isShared?: boolean;          // either kind: may the partner read it? Your own: false until you share it
                               // (POST /stage4/proposals/:proposalId/share); a partner's: always true (H3)
  canShare?: boolean;          // your own, not shared yet, ACTIVE or REVISED
  canRemove?: boolean;         // your own (only its creator removes or restores it: Q2), not converted
  origin?: 'YOU' | 'AI_CAPTURED' | 'AI_SUBCHAT' | 'AI_SUGGESTED'; // your own only: how it was made
  needsAddressed: ProposalNeedCoverageDTO[];
  duration: string | null;
  measureOfSuccess: string | null;
  status: Stage4ProposalStatus; // ACTIVE | REVISED | REMOVED | CONVERTED_TO_AGREEMENT
  myDecision: Stage4SelectionDecision | null;
  partnerDecisionVisible: Stage4SelectionDecision | null;  // null until partner shares
  sourceLabel: 'YOU' | 'PARTNER' | 'AI' | 'UNKNOWN';
}

interface Stage4WalkthroughDTO {
  phase: 'MY_NEEDS' | 'PARTNER_NEEDS' | 'QUALITY_REVIEW' | 'SUMMARY';
  currentNeed: Stage4WalkthroughNeedDTO | null;
  ownNeeds: Stage4WalkthroughNeedDTO[];
  partnerNeeds: Stage4WalkthroughNeedDTO[];
  proposalGroups: Stage4WalkthroughProposalGroupDTO[];
  qualityWarnings: Stage4QualityWarningDTO[];
  defaultCheckInDate: string; // defaults to 10 days from now
}

interface ProposalNeedCoverageDTO {
  needLabel: string;
  coverageStatus: 'COVERED' | 'PARTIAL' | 'OPEN';
}

interface UnaddressedNeedDTO {
  needId: string;
  needLabel: string;
  sourceUserId: string;
  declinedAt: string | null;  // set when user marks "leave for now"
}

enum Stage4SelectionDecision {
  WILLING     = 'WILLING',
  NOT_WILLING = 'NOT_WILLING',
}

enum Stage4Phase {
  INVENTORY_BUILDING         = 'INVENTORY_BUILDING',
  COVERAGE_REVIEW            = 'COVERAGE_REVIEW',
  SELECTION                  = 'SELECTION',
  OUTCOME_REVIEW             = 'OUTCOME_REVIEW',
  CLOSING                    = 'CLOSING',
  CLOSED_SHARED_AGREEMENT    = 'CLOSED_SHARED_AGREEMENT',
  CLOSED_NO_SHARED_AGREEMENT = 'CLOSED_NO_SHARED_AGREEMENT',
}
```

---

### Submit Single Willingness Decision

```
POST /api/v1/sessions/:id/stage4/proposals/:proposalId/selection
```

#### Request Body

```typescript
interface SubmitStage4ProposalSelectionRequest {
  decision: Stage4SelectionDecision;
  note?: string;    // max 1000 chars
  expectedVersion: number;  // the card's `version` the chooser saw (work-k5fk.39 F4)
}
```

#### Response

```typescript
// Returns the full updated GetStage4StateResponse
type SubmitStage4ProposalSelectionResponse = GetStage4StateResponse;
```

Gate link: sets `selectionSubmitted` on `StageProgress.gatesSatisfied` after the caller submits decisions.

**Choices are append-only (work-k5fk.39).** Each decision goes through `app.choice_set` (the only writer of a
`proposal_choice` row; the app holds no INSERT or UPDATE on the table): the caller's current row on the proposal is
stamped replaced (`replaced_at`, `replaced_reason = REVISED`) and a new current row holds the decision. A choice
equal to the current one (decision and note) writes nothing. The new row is private until the caller shares it.
Revising after sharing never pulls the share back: the earlier shared row stays readable to the partner, marked
replaced, and the partner is told (`session.strategies_updated`, `change: stage4_selection_revised`) and sees the
caller revising (`partnerSelectionStatus: 'REVISING'`, the card's `partnerEarlierDecision`). `T-choice-append-only`
refuses any rewrite of a row's stance, any clearing of its share stamp or replacement, and a share of a replaced row;
`sql_choice_one_current` keeps one current row per proposal and participant. Chat capture records a choice the
same way, with no note (its chat message is the participant's alone; F2).

**A choice names the text it was made on (F4).** Each card carries `version` (`proposal.substance_version`, +1 on
every edit of its substance, written by `T-proposal-substance-version` alone), and each selection sends it as
`expectedVersion`. `app.choice_set` compares it under the proposal's row lock and refuses another with SQLSTATE
`MWC01`; the route answers **409 `CONFLICT` "This proposal changed; review it and choose again"**, and the mobile
hook rolls back its optimistic stance and refetches the state. Capture names the version it read at the start of the
turn, and skips a refused choice with a log (a proposal the same turn removed, converted or edited; a leaver), so the
turn always completes (F6). The stamps (`created_at`, `shared_at`, `replaced_at`) are `clock_timestamp()`, so
concurrent writers never break the ordering CHECKs (F7).

---

### Submit Batch Willingness Decisions

```
POST /api/v1/sessions/:id/stage4/selections
```

#### Request Body

```typescript
interface SubmitStage4SelectionsRequest {
  selections: Array<{
    proposalId: string;
    decision: Stage4SelectionDecision;
    note?: string;    // max 1000 chars
    expectedVersion: number;  // the card's `version` the chooser saw (F4)
  }>;  // min 1 item; one transaction — a stale version writes none
}
```

#### Response

```typescript
interface SubmitStage4SelectionsResponse {
  submitted: boolean;
  submittedAt: string;
  partnerSubmitted: boolean;
  state: GetStage4StateResponse;
}
```

Gate link: sets `selectionSubmitted`.

---

### Update Walkthrough Need Status

Persist the caller's one-need-at-a-time walkthrough progress. The server advances from own needs to partner needs to quality review based on the ordered coverage rows.

```
POST /api/v1/sessions/:id/stage4/walkthrough/needs/:needId
```

#### Request Body

```typescript
interface UpdateStage4WalkthroughNeedRequest {
  action: 'covered' | 'skip';
}
```

#### Response

```typescript
interface UpdateStage4WalkthroughNeedResponse {
  state: GetStage4StateResponse;
}
```

`covered` records that the current need feels sufficiently addressed for the caller. `skip` records that the caller is leaving the need for later. Both actions are per-user state and survive refresh/resume.

---

### Close Stage 4

Closes the stage and resolves the session from the quality review surface. Determines closure kind from selection overlap: if both partners selected WILLING on at least one SHARED_PROPOSAL, the kind is SHARED_AGREEMENT; otherwise NO_SHARED_AGREEMENT. Creates `Agreement` rows for shared proposals both partners accepted. Schedules `TendingEntry` rows for agreements with the single `checkInDate`, which the client defaults to 10 days from the review date.

```
POST /api/v1/sessions/:id/stage4/close
```

#### Request Body

```typescript
interface CloseStage4Request {
  checkInDate: string;               // ISO 8601 date; client defaults to 10 days from defaultCheckInDate in WalkthroughDTO
  kind?: Stage4ClosureKind;          // Overrides computed kind if provided
  reason?: Stage4ClosureReason;
  // No summary (AI-12, H3 work-3q76): the server writes it from facts both partners share — never client or chat
  // text, and no open-need count (open needs depend on the viewer; each reads them from their own outcome).
}

enum Stage4ClosureKind {
  SHARED_AGREEMENT    = 'SHARED_AGREEMENT',
  NO_SHARED_AGREEMENT = 'NO_SHARED_AGREEMENT',
}

enum Stage4ClosureReason {
  MUTUAL_SELECTION  = 'MUTUAL_SELECTION',
  NO_OVERLAP        = 'NO_OVERLAP',
  BOUNDARY_HONORED  = 'BOUNDARY_HONORED',
  USER_STOPPED      = 'USER_STOPPED',
}
```

#### Response

```typescript
interface CloseStage4Response {
  closed: boolean;
  closedAt: string;
  outcome: Stage4OutcomeDTO;
  state: GetStage4StateResponse;
}

interface Stage4OutcomeDTO {
  kind: Stage4ClosureKind;
  reason: Stage4ClosureReason;
  sharedAgreements: AgreementDTO[];
  individualCommitments: ProposalCardDTO[];
  checkInAt: string | null;
}
```

---

### Share Selections

Publishes the caller's willingness decisions to their partner. Before sharing, decisions are private. Once shared, the partner can see your stances on each proposal. Enables symmetric reveal.

```
POST /api/v1/sessions/:id/stage4/share-selections
```

Reaches `choices_shared` (the first share; never un-reached) and calls `app.choices_share(session)`, which stamps
`shared_at` once on each of the caller's current rows not yet shared — never on a replaced row, so a revision made
before sharing stays private, and never again on a row already shared (work-k5fk.39). Sharing is per row: the
`proposal_choice` RLS policy lets a co-participant read exactly the rows with `shared_at` set, current or replaced.
Returns the full `GetStage4StateResponse`; `mySelectionStatus` is `'SUBMITTED'` once every current stance is shared.

**Stance status** (`mySelectionStatus` / `partnerSelectionStatus`): `NOT_STARTED` until the first share; `REVISING`
once a stance the participant shared on a live proposal (not removed or converted, and seen by both) no longer stands
with nothing shared in its place — they revised, or an edit of the proposal sent it back to "needs agreement"; for
the viewer themself also while they hold a choice not shared yet; and while any proposal the share gate asks a stance
on (an ACTIVE shared `SHARED_PROPOSAL`) holds no current shared stance of theirs — shared after their last share, or
removed then and restored since (review R2-3); `SUBMITTED` otherwise: the gate's own rule. The partner's status is read
from their shared rows only, as is the closure's "both partners submitted", so a private choice is never an oracle.
`OUTCOME_REVIEW` needs both `SUBMITTED`. The partner's decisions show once both have reached `choices_shared`:
`partnerDecisionVisible` is their current shared stance, `partnerEarlierDecision` their last shared one when it no
longer stands (`REVISED` or `PROPOSAL_EDITED`), and the viewer's own `myEarlierDecision` marks a proposal whose
stance an edit cleared — it needs choosing again.

**Realtime (F10, H3):** `session.strategies_updated` goes on the session channel, which the partner reads, so it
carries no detail of what changed. A chat turn never publishes it: it writes only the speaker's private drafts
(work-3q76). The partner is told when a proposal is shared, when its creator removes or restores a shared one, when
the sub-chat updates a shared one, and when a shared stance is revised. The participant's own client refreshes from
the stream's `stage4Capture` / `stage4WalkthroughAction` metadata.

**What the viewer learns of the partner's rows (F8):** their decision, whether a stance was replaced and why
(`reason`), and when it was shared (`sharedAt`) — `partnerSelections` is `{ proposalId, decision, sharedAt }`, and
`partnerEarlierDecision` is `{ decision, reason, sharedAt }`. Never a partner row's `created_at`, `updated_at`,
`replaced_at` or note: comparing a replacement time with its successor's birth would reveal a private revision in
between, and when it happened. `coverageAudit.updatedAt` counts the partner's rows by their share time.

Sharing stances shares **no** proposal: each is shared by its own action, [Share a Proposal](#share-a-proposal) (H3, work-3q76; work-k5fk.37 for commitments). `app.choices_share` stamps only stances on shared proposals: a stance on one's own draft stays private, and the partner reads it only after the draft is shared and the stance is shared again. A co-participant reads a shared stance only once they have shared one of their own (`app.has_shared_choices`, APIB-3).

---

### Share a Proposal

Shares one of the caller's own drafts with the partner — either kind (H3, work-3q76; was commitments only, work-k5fk.37). Every proposal is private until its creator shares it this way: a chat turn, the sub-chat's "Use this version" and sharing stances share none.

```
POST /api/v1/sessions/:id/stage4/proposals/:proposalId/share
POST /api/v1/sessions/:id/stage4/commitments/:proposalId/share   (alias, the older name)
```

Calls `app.proposal_share(proposalId)`, the only writer of `proposal.shared_at`: it stamps it once and it is never cleared — there is no unshare. Returns `{ state: GetStage4StateResponse }` (the card's `isShared` is now `true`). Sharing an already-shared proposal is a 200 that changes nothing. The partner is told (`session.strategies_updated`) only when it was stamped.

| Status | When |
|--------|------|
| 404 `NOT_FOUND` | Not a proposal the caller can see, or not the caller's own |
| 400 `VALIDATION_ERROR` | A removed or converted proposal |
| 409 `CONFLICT` | Stage 4 is already closed |

**Only the current text is released.** The partner then reads the proposal's `description`, `duration`, `measureOfSuccess` and need links — never its history before the share. The `proposal_revision` RLS policy shows a co-participant only revisions of a shared `SHARED_PROPOSAL` made strictly after its `shared_at` (an individual commitment's, never; a revision in the share's own millisecond stays the creator's, review R2-2), so its earlier wordings and `capturedQuote` stay its creator's. No route returns revisions to a partner.

A proposal shared after a participant last shared their stances counts as new for them: they read `REVISING` until they take and share a stance on it, and a shared-agreement close is refused meanwhile. So does one restored after their last share that they never took a stance on (review R2-3).

Until shared, a draft is its creator's alone: the `proposal` RLS policy hides it, its need links, revisions and choices from the partner, and GET `/agreements`, GET `/stage4`, the prompt context and the sub-chat prompt do not list it. A commitment never becomes a shared proposal (`t_proposal_app_moves`), and a proposal's kind changes only while it is its creator's unshared draft.

### Remove or Restore a Proposal

```
POST /api/v1/sessions/:id/stage4/proposals/:proposalId/remove
POST /api/v1/sessions/:id/stage4/proposals/:proposalId/restore
```

Only its creator removes or restores a proposal (owner decision Q2; the database refuses anyone else in `t_proposal_app_moves`). The partner's answer to a shared proposal they dislike is "Not willing". No reason text is taken; the revision records a fixed marker. Returns `{ state }`; a proposal already in the asked state is a 200 that changes nothing. The partner is told only when the proposal is shared.

| Status | When |
|--------|------|
| 404 `NOT_FOUND` | Not a proposal the caller can see |
| 403 `FORBIDDEN` | Not the caller's own |
| 400 `VALIDATION_ERROR` | Converted to an agreement |
| 409 `CONFLICT` | Stage 4 is already closed |

---

### Unshare Selections — retired

`POST /api/v1/sessions/:id/stage4/unshare-selections` is retired (work-k5fk.39) and answers 404, with
`app.choices_unshare`. It un-reached `choices_shared` and so pulled every shared stance back out of the partner's view
— an unshare that only pretended, since the partner may already have read them. To revise, choose again: the earlier
shared stance stays visible, marked replaced, and the new one is private until shared.

### Editing a proposal sends it back to "needs agreement"

Before a proposal becomes an agreement, an edit to its agreed substance — `description`, `duration`,
`measure_of_success` or its kind — replaces every participant's current choice on it (`replaced_reason =
PROPOSAL_EDITED`); nothing is deleted, and everyone chooses again (work-k5fk.39). The database enforces it, so no edit
path can forget it: `T-proposal-substance-edit`, a statement-level trigger on `proposal` UPDATE over the transition
tables (set-based, idempotent; a no-op or non-substance update replaces nothing; a converted proposal is never
touched). Its linked needs are not substance: the agreement copies the text alone, and capture re-points needs every
turn. The edit paths — Stage 4 chat capture and the sub-chat resolve — write a substance column only when its text
changes (the trigger compares the stored ciphertext, sealed under a random IV). Both people are told
(`session.strategies_updated`; the sub-chat resolve's `change` is `stage4_proposal_edited` for a proposal both see) and
the state shows it: the editor's and partner's cards carry `myEarlierDecision` / `partnerEarlierDecision` with reason
`PROPOSAL_EDITED`, and both statuses read `REVISING` until each has chosen again and shared.

---

### Decline / Undecline a Need

Mark a need as "leave for now" instead of forcing full coverage before closure.

```
POST /api/v1/sessions/:id/stage4/needs/:needId/decline
DELETE /api/v1/sessions/:id/stage4/needs/:needId/decline
```

Both return the full `GetStage4StateResponse`.

---

### Open Sub-Chat

Open a guided AI sub-chat anchored to a specific context (needs brainstorm, proposal refinement, or no-overlap recovery). The sub-chat uses a persona tuned to the anchor kind.

```
POST /api/v1/sessions/:id/stage4/subchat
```

#### Request Body

```typescript
interface OpenStage4SubChatRequest {
  anchorKind: Stage4SubChatAnchor;
  anchorId?: string;  // proposalId for PROPOSAL_REFINEMENT; needId for NEEDS_BRAINSTORM
}

enum Stage4SubChatAnchor {
  NEEDS_BRAINSTORM    = 'NEEDS_BRAINSTORM',     // Brainstorm proposals for an unaddressed need
  PROPOSAL_REFINEMENT = 'PROPOSAL_REFINEMENT',  // Refine an existing proposal
  NO_OVERLAP          = 'NO_OVERLAP',           // Guided recovery when no mutual willing proposals exist
}
```

#### Response

```typescript
interface OpenStage4SubChatResponse {
  subChat: Stage4SubChatDTO;
}

interface Stage4SubChatDTO {
  id: string;
  anchorKind: Stage4SubChatAnchor;
  anchorId: string | null;
  status: Stage4SubChatStatus;   // ACTIVE | RESOLVED
  messages: Stage4SubChatMessageDTO[];
  createdAt: string;
  resolvedAt: string | null;
}

interface Stage4SubChatMessageDTO {
  id: string;
  role: 'USER' | 'AI';
  content: string;
  proposalDraft?: Stage4ProposalDraft;  // AI-surfaced candidate proposal
  createdAt: string;
}

interface Stage4ProposalDraft {
  description: string;
  kind: Stage4ProposalKind;
  duration: string | null;
  measureOfSuccess: string | null;
}

enum Stage4SubChatStatus {
  ACTIVE   = 'ACTIVE',
  RESOLVED = 'RESOLVED',
}
```

---

### Send Sub-Chat Message

```
POST /api/v1/sessions/:id/stage4/subchat/:subChatId/messages
```

#### Request Body

```typescript
interface SendStage4SubChatMessageRequest {
  content: string;  // max 2000 chars
}
```

Returns the updated `Stage4SubChatDTO`.

---

### Resolve Sub-Chat

Accept a proposal draft from the sub-chat (optionally modified) and apply it to the main proposal inventory.

```
POST /api/v1/sessions/:id/stage4/subchat/:subChatId/resolve
```

#### Request Body

```typescript
interface ResolveStage4SubChatRequest {
  acceptedDraft?: Stage4ProposalDraft;  // omit to resolve without creating a proposal
}
```

Returns `{ subChat: Stage4SubChatDTO; state: GetStage4StateResponse }`.

A new proposal accepted here ("Use this version") is the caller's private draft, `source = AI_SUBCHAT` (owner decision Q1): the card's **Share with {partner}** shares it. An update of a shared proposal (either partner may refine one, Q2) reaches the partner at once and sends it back to "needs agreement"; an update of a draft stays private. The partner is told only of an update to a shared proposal. Only the proposal's creator re-points the needs it addresses, and only while it is an unshared draft (review R1-2, R2-1): a partner's `needsAddressed` is ignored, so is the creator's on a shared proposal (what it addresses is frozen at the share), and an empty `needsAddressed` keeps the current links. Whether the proposal is shared is read inside the resolve's transaction (R2-5), so a draft shared from another device meanwhile is treated as shared: the partner is told of the edit and it is not relinked. A removed proposal can be refined only by its creator (R1-9c); a partner's refinement of a proposal its creator removed after the resolve read it is skipped (R2-4).

---

### Get Agreements

```
GET /api/v1/sessions/:id/agreements
```

Returns the session's agreements: those formed at the closure (`POST /stage4/close`), each with both parties. The
legacy pending entries (a proposal proposed as an agreement, its id as the handle) are gone with the retired writes
(work-k5fk.39).

#### Response

```typescript
interface GetAgreementsResponse {
  agreements: AgreementDTO[];
}
```

---

---

## Proposal Capture: Typed Structured Input

The model calls `update_session_state` with `stage4Proposals` when the user's turn holds proposal material. That typed block is the only thing a chat turn writes (owner decision Q4, H3 work-3q76): no regex reads the user's message for a proposal, a removal, a restore, a revision, a kind change or a stance, and `ProposedStrategy` lines create nothing.

### Stage4StructuredProposalInput shape

```typescript
interface Stage4StructuredProposalInput {
  action:          'ADD' | 'REVISE' | 'REMOVE' | 'IGNORE';
  classification:  'PROPOSAL' | 'REFLECTION' | 'SUCCESS_MARKER' | 'PROCESS';
  kind?:           Stage4ProposalKind;
  description:     string;
  ownerUserId?:    string;               // explicit ownership (INDIVIDUAL_COMMITMENT only)
  targetProposalId?: string;             // required for REVISE / REMOVE actions
}
```

- **ADD** makes the speaker's private draft (`shared_at` NULL, `source = AI_CAPTURED`), either kind. Its `CREATED` revision carries `capturedQuote` (the block's text): a revision made before the share is the creator's alone. A near-copy of one of the speaker's own drafts revises that draft; a near-copy of anything else is a new draft beside it.
- **REVISE** and **REMOVE** apply only to the speaker's own unshared draft. A shared proposal — theirs or the partner's — is skipped: it changes only through Refine (the sub-chat) or Remove on its card. A `REVISE` of an individual commitment keeps it one. The write is conditional on the draft still being the speaker's and unshared, so a draft shared between the turn's read and its write is skipped, not edited (review R1-3).
- A need the block names is linked only when it resolves to one of the session's confirmed needs; an unmatched label is dropped, not stored (review R1-7).
- A capture revision's reason is a fixed marker, never model or user text. `proposal.removal_reason` no longer exists.
- The turn publishes nothing on the session channel. The stream's `stage4Capture` metadata is `{ appliedOperationCount, skippedOperationCount, confidence, closureSuggested }` (`confidence` is 0.92 when the block had operations, else 0).

## Closure suggestion (was Auto-Closure)

A chat message never closes a session, and no chat text becomes a closure summary (AI-12, owner decision Q4). Explicit stop language in the user's own message ("stop here", "no shared agreement", …) sets `stage4Capture.closureSuggested = true` on the speaker's own stream, and nothing else: the client may offer "Close without a shared agreement?", and the user confirms through `POST /stage4/close` with `kind: NO_SHARED_AGREEMENT`. `stage4-auto-closure.service.ts` is deleted.

The closure summary is generated by the server from facts both partners share (the count of shared agreements and of shared individual commitments). It carries no open-need count: which needs are open depends on the viewer (a draft addresses a need for its creator only), so each viewer reads that from their own `outcome.openNeeds`.

> **Share gate (POST /stage4/share-selections)**: a current stance on every active shared proposal (a draft asks none), and every shared need covered by a proposal the caller may see — their own drafts count, for their own gate (Q3) — or set aside. Who is willing gates nothing (PARD-1). Message: "Every need needs at least one option or to be set aside".

---

## Legacy Strategy Endpoints

> These endpoints are not the primary resolution path in the redesigned Stage 4. `readyToRank` and `rankingSubmitted` gates are still set by these endpoints but are not checked by the redesign's closure flow.

### Get Strategy Pool

Get the strategies currently visible to the caller.

```
GET /api/v1/sessions/:id/strategies
```

During `COLLECTING`, the response only includes strategies created by the caller. Partner-origin strategies remain hidden so one side cannot be asked to rank a partner-only pool. After both users mark ready and the caller has contributed at least one strategy, the endpoint returns the full shared pool as unlabeled options.

### Response

```typescript
interface GetStrategiesResponse {
  strategies: StrategyDTO[];
  aiSuggestionsAvailable: boolean;
  phase: StrategyPhase;
  myReadyToRank?: boolean;
  partnerReadyToRank?: boolean;
  canMarkReadyToRank?: boolean;
  canRank?: boolean;
  rankableStrategyCount?: number;
}

interface StrategyDTO {
  id: string;
  description: string;
  needsAddressed: string[];      // Which confirmed Stage 3 needs
  duration: string | null;       // e.g., "1 week"
  measureOfSuccess: string | null;
  // Note: NO source attribution
}

// Legacy StrategyPhase (used by getStrategies response in the legacy flow):
enum StrategyPhase {
  COLLECTING = 'COLLECTING',     // Users still adding strategies
  RANKING    = 'RANKING',        // Both have marked ready; ranking in progress
  REVEALING  = 'REVEALING',      // Both rankings submitted; overlap revealed
}
// The redesigned flow uses Stage4Phase (see Stage 4 Redesign section above) instead.
```

### Example Response

```json
{
  "success": true,
  "data": {
    "strategies": [
      {
        "id": "strat_001",
        "description": "Have a 10-minute phone-free conversation at dinner for 5 days",
        "needsAddressed": ["Connection"],
        "duration": "5 days",
        "measureOfSuccess": "Did we do it? How did it feel?"
      },
      {
        "id": "strat_002",
        "description": "Say one specific thing I appreciate each morning for a week",
        "needsAddressed": ["Recognition"],
        "duration": "1 week",
        "measureOfSuccess": "Did we remember? Did it feel genuine?"
      },
      {
        "id": "strat_003",
        "description": "Use a pause signal when conversations get heated",
        "needsAddressed": ["Safety"],
        "duration": "Ongoing",
        "measureOfSuccess": "Did we use it? Did it help?"
      }
    ],
    "aiSuggestionsAvailable": false,
    "phase": "COLLECTING",
    "myReadyToRank": false,
    "partnerReadyToRank": false,
    "canMarkReadyToRank": true,
    "canRank": false,
    "rankableStrategyCount": 3
  }
}
```

**Privacy note**: Strategies are never attributed to their source. During collection, partner-created strategies are not returned to the caller. Once ranking opens for the caller, both parties see the same unlabeled shared list.

Validation: description required (1-800 chars), needsAddressed max 3 entries, duration/measureOfSuccess optional. Allow duplicates; UI may dedupe.

---

## Propose Strategy and Request AI Suggestions — retired

`POST /api/v1/sessions/:id/strategies`, `POST /api/v1/sessions/:id/strategies/suggest` and `POST /api/v1/sessions/:id/stage4/proposals/suggest` are retired (owner decision Q5, H3 work-3q76) and answer 404. No screen reached them, and each wrote a proposal the partner could see before its creator chose to share it (the suggest route also wrote a need label as the caller named it). A proposal now comes only from the user's chat (the typed block), the sub-chat, and is shared by its own action.

---

## Mark Ready to Rank

Indicate that the caller is done adding ideas and ready to move toward ranking.

```
POST /api/v1/sessions/:id/strategies/ready
```

### Response

```typescript
interface MarkReadyResponse {
  ready: boolean;
  readyAt?: string;
  partnerReady: boolean;
  canStartRanking: boolean;
}
```

### Preconditions

- Session must be active.
- Caller must be in Stage 4.
- Caller must have contributed at least one `StrategyProposal` in this session.

If the caller has no strategies, the endpoint returns `VALIDATION_ERROR` (400) and does not set `readyToRank`.

### Side Effects

When both ready:
- Phase changes to `RANKING`
- Strategy pool is locked (no new additions)
- Partner notified

Gate link: sets `readyToRank` on the caller's `StageProgress.gatesSatisfied`.

---

## Submit Ranking

Submit private ranking of strategies.

```
POST /api/v1/sessions/:id/strategies/rank
```

### Request Body

```typescript
interface SubmitRankingRequest {
  rankedIds: string[]; // Ordered strategy IDs (unique, length >= 1)
}
```

### Response

```typescript
interface SubmitRankingResponse {
  submitted: boolean;
  submittedAt: string;
  partnerSubmitted: boolean;
  awaitingReveal: boolean;
}
```

### Privacy

Rankings are **completely private** until both submit. Neither party can see the other's choices during ranking.

### Preconditions and Validation

- Session must be active.
- Caller must be in Stage 4.
- Both users must have `readyToRank`.
- Caller must have contributed at least one strategy.
- `rankedIds` must be unique.
- Every ranked ID must belong to the session's rankable strategy pool.

Overwrite is allowed (last write wins). Gate link: sets `rankingSubmitted` on the caller's `StageProgress.gatesSatisfied`.

---

## Reveal Overlap

Reveal overlapping rankings once both users have submitted.

```
GET /api/v1/sessions/:id/strategies/overlap
```

### Response

```typescript
interface RevealOverlapResponse {
  overlap: Array<Pick<StrategyDTO, 'id' | 'description' | 'needsAddressed' | 'duration'>> | null;
  waitingForPartner: boolean;
  agreementCandidates: Array<Pick<StrategyDTO, 'id' | 'description' | 'duration'>> | null;
}
```

### Behavior

- Until both users have ranked, the response is `{ overlap: null, waitingForPartner: true, agreementCandidates: null }`.
- Once both users have ranked, `overlap` contains strategies that appear in both users' top three.
- If no top-three overlap exists, `overlap` is `[]` and `agreementCandidates` falls back to each user's top-ranked strategy so the UI can keep the conversation moving.
- Non-active sessions return empty data with `waitingForPartner: false`.

---

## Retired agreement writes

`POST /sessions/:id/agreements` (create) and `POST /sessions/:id/agreements/:agreementId/confirm` are retired
(work-k5fk.39) and answer 404. No screen created legacy agreements, and their only way out was a private stance
switch that leaked a stance not yet shared. An agreement now forms in one place only: `POST /stage4/close`, from the
proposals every present participant has a current, shared `WILLING` choice on (at most two per session,
`MAX_AGREEMENTS`). A formed agreement never changes. The realtime events `agreement.proposed` and
`agreement.confirmed`, the `CreateAgreement*` / `ConfirmAgreement*` DTOs, `confirmAgreementRequestSchema`, the mobile
`useConfirmAgreement` hook and its confirm screens, and the `LEGACY_PROPOSED` / `LEGACY_CONFIRMED` /
`EVERY_PARTY_CONFIRMED` revision reasons went with them. `GET /sessions/:id/agreements` stays.

Session resolution is a side effect of the closure: `POST /stage4/close` writes the `session_closure` row and sets
the session `RESOLVED` in the same worker transaction. There is no dedicated `POST /sessions/:id/resolve` for Stage 4.

---

## Stage 4 Gate Requirements

Stage 4 uses these caller-side gate markers on `StageProgress.gatesSatisfied`:

| Gate | Flow | Requirement |
|------|------|-------------|
| `selectionSubmitted` | Redesign (primary) | Caller posted `/stage4/proposals/:id/selection` or `/stage4/selections` |
| `shareSelectionSubmitted` | Redesign (primary) | Caller posted `/stage4/share-selections` |
| `readyToRank` | Legacy | Caller posted `/strategies/ready` after contributing at least one strategy |
| `rankingSubmitted` | Legacy | Caller posted `/strategies/rank` after both users were ready |

In the redesigned flow, session resolution is driven by `POST /stage4/close`. The caller must have submitted AND shared their selections (`shareSelectionSubmitted`) before closure is allowed. `readyToRank` and `rankingSubmitted` are set but not consulted by `closeStage4`.

In the legacy flow, session resolves when every `Agreement` row is fully confirmed by both partners.

---

## Stage 4 Flow (Redesigned — Primary)

```mermaid
flowchart TD
    Enter[Enter Stage 4] --> Inventory[AI captures proposals from conversation]
    Inventory --> Coverage[Coverage audit: which needs are addressed?]
    Coverage --> Select[Each user submits willingness per proposal]
    Select --> Share[POST /stage4/share-selections]
    Share --> BothShared{Both shared selections?}
    BothShared -->|No| Wait[Wait for partner]
    BothShared -->|Yes| Review[Outcome review: symmetric reveal of willing proposals]
    Review --> Close[POST /stage4/close]
    Close --> SharedAgree{Mutual WILLING overlap?}
    SharedAgree -->|Yes| CLOSED_SHARED[CLOSED_SHARED_AGREEMENT: Agreements created, Tending scheduled]
    SharedAgree -->|No| CLOSED_NO[CLOSED_NO_SHARED_AGREEMENT: Individual paths honored]
```

## Stage 4 Flow (Legacy — Vestigial)

```mermaid
flowchart TD
    Enter[Enter Stage 4] --> Collect[Both propose strategies]
    Collect --> Ready{Both ready and each contributed?}
    Ready -->|No| WaitReady[Wait for partner]
    Ready -->|Yes| Rank[Private ranking]
    Rank --> BothRanked{Both ranked?}
    BothRanked -->|No| Wait[Wait for partner]
    BothRanked -->|Yes| Reveal[Reveal overlap]
    Reveal --> Agree[Create agreement]
    Agree --> Confirm{Partner confirms?}
    Confirm -->|Yes| Resolve[Resolve session]
    Confirm -->|No| Modify[Modify and re-propose]
    Modify --> Agree
```

---

## Retrieval Contract

In Stage 4, the API enforces these retrieval rules:

| Allowed | Forbidden |
|---------|-----------|
| All Shared Vessel content | User Vessel raw content |
| Confirmed Stage 3 needs | Vector search on user memory |
| Past agreements | Any retrieval for decision-making |
| Global Library (vector) | - |

See [Retrieval Contracts: Stage 4](../state-machine/retrieval-contracts.md#stage-4-strategic-repair).

---

## Related Documentation

- [Stage 4: Strategic Repair](../../stages/stage-4-strategic-repair.md)
- [Stage 4 Prompt](../prompts/stage-4-repair.md)
- [Global Library](../data-model/prisma-schema.md#global-library-stage-4-suggestions)
- [Tending API](./tending.md) — Post-resolution check-in and re-entry

---

[Back to API Index](./index.md) | [Back to Backend](../index.md)
