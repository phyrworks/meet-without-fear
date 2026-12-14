---
title: "Tending API"
sidebar_position: 12
description: Post-resolution check-in and re-entry endpoints for follow-through on Stage 4 agreements.
slug: /backend/api/tending
created: 2026-05-06
updated: 2026-11-30
status: living
---
# Tending API

Post-resolution check-in and re-entry endpoints. Tending surfaces after a session reaches `RESOLVED` status to help both partners follow through on the agreements and commitments made during Stage 4.

## Overview

Three Tending entry types exist:

- **Scheduled shared check-ins** (`SCHEDULED_SHARED_AGREEMENT_CHECKIN`) — created automatically for shared agreements when `Stage4Closure` is recorded. Visible to both session members. The cron script `backend/src/scripts/open-due-tending-entries.ts` opens them when their scheduled time arrives.
- **Scheduled individual check-ins** (`SCHEDULED_INDIVIDUAL_COMMITMENT_CHECKIN`) — created for each user's individual commitments with `scope = INDIVIDUAL`. Only the owning user sees these by default; they can opt in to share with their partner via `POST tending/:entryId/share`. The same cron script opens these when their scheduled time arrives.
- **Passive re-entry** (`USER_INITIATED_REENTRY`) — created on demand when a user returns to a resolved session. Context is assembled from the Stage 4 closure summary, agreements, open needs, and individual commitments.

### Entry status lifecycle

```
SCHEDULED → (cron opens when due) → OPEN → PARTIAL (one partner checked in) → COMPLETED (resolved by the last check-in)
                                     │            │
                                     └────────────┴→ EXPIRED (cron: response window passed) / CANCELLED
```

An **individual** entry completes on its owner's check-in. A **shared** entry is a coordination cycle (`v_follow_up_cycle`):

- **Held privately.** Each partner's check-in is hidden from the other until both have checked in (`follow_up_checkin` RLS: a co-participant's only to someone who checked in on the same follow-up). While someone present has not checked in, the entry is `PARTIAL` and the cycle `WAITING_FOR_PARTNER`. One side's choice changes nothing shared: no next round, no closure, no linked process. The partner hears only that a check-in was submitted, and on which entry (`kind: 'tending_checkin_submitted'`, `tendingEntryId`) — never the choice. A response on an `INDIVIDUAL` entry (its owner's, or a timed-out cycle's continuation) is heard only on the owner's own user channel, and an owner's share toggle reaches the session channel only when the share state actually changed (never for an entry that was never shared).
- **Decided by the last check-in, once** (work-k5fk.38). Check-ins on a shared entry are serialized (a transaction-scoped advisory lock per entry, taken before the check-in is written), so exactly one request finds the set complete. It decides the cycle inside its own transaction from each check-in's **coordination facts** — `continue_choice` and three columns written with the check-in: `reports_open_need` (session-wide: the same on every entry of one submission), `reports_failed_follow_through` and `closes_follow_up` (this entry) — never from the answers themselves (`coordinateSharedCheckins`):

  | Everyone's choices | Result |
  |---|---|
  | all `EXTEND`, unless a follow-through failed **and** a need is still open | `COMPLETED` + the next round `SCHEDULED` in 28 days |
  | all `FULL_CLOSURE`, no submitted need still open | `COMPLETED`, session `RESOLVED` |
  | all `EXTEND` / `PARTIAL_CLOSURE` (some partial) | `COMPLETED`; a next round unless everyone marked this entry `RESOLVED` |
  | all `NEW_PROCESS` | `COMPLETED` + a linked new process (below), started by the last check-in |
  | anything else (mixed, `ANOTHER_ROUND`, a failed extension) | `COMPLETED`, no further round: no new shared obligation without agreement; either partner can start a re-entry |

  The session-level effects commit **with the deciding check-in**: `FULL_CLOSURE` resolves the session, `NEW_PROCESS` starts the linked process (at most one live follow-up per session: `sql_session_one_live_follow_up`; a second start reuses it). After the commit the worker applies the entry's own move — a compare-and-set (`OPEN`/`PARTIAL` → `COMPLETED`, with the next round in the same transaction) — and one content-free `notification.pending_action` (`kind: 'tending_coordination_resolved'`, `coordinationCycleId`, a code-templated `resultSummary`, `nextScheduledFor`) follows. If that move never runs (a crash after the commit), the cron job decides the cycle again from the same facts and applies it, once. A caller whose cycle someone else applied still gets its `nextScheduledFor`.
- **Timed out.** A shared entry gets a response window when it opens (`response_deadline_at`, 14 days). Past it, no check-in is taken (service and RLS: `follow_up_checkin` `app_insert` requires an `OPEN`/`PARTIAL` entry whose window has not passed). The cron job first resolves any cycle everyone did check in on (above), then moves an entry someone present never checked in on to `EXPIRED` (cycle `TIMED_OUT`: the gap is on record, `waiting_on` naming who did not respond) and publishes `kind: 'tending_coordination_timed_out'` with the cycle id only.
  - **The present partner's side continues** (product: "proceed with the present user's side and record the gap"; "present-user continuation without inventing partner feedback"; owner decision 2026-11-30): a partner who checked in choosing `EXTEND` gets their own next check-in on the agreement — an `INDIVIDUAL` follow-up, theirs and not shared, in 28 days, created in the same transaction as the expiry. A lone `ANOTHER_ROUND`, `NEW_PROCESS`, `FULL_CLOSURE` or `PARTIAL_CLOSURE` continues nothing (`ANOTHER_ROUND` and a new process both need the partner).
  - **Lock order.** The expiry takes the same per-entry check-in lock as a check-in before its compare-and-set, so a check-in in flight at the deadline either commits first (the cycle is then resolved, not expired) or is refused after it (`EXPIRED`).
  - **Nothing is shared with the absent partner**: no shared round or obligation, the continuation is visible to its owner only, and the one check-in that was made is never revealed — they can no longer check in, so RLS never shows it to them, and the cycle they see lists no submission.

---

## List Tending Entries

```
GET /api/v1/sessions/:id/tending
```

Returns all Tending entries for the session, enriched with response counts and the caller's own response (if any).

### Response

```typescript
interface ListTendingEntriesResponse {
  entries: TendingEntryDTO[];
}

interface TendingEntryDTO {
  id: string;
  type: TendingEntryType;
  status: TendingEntryStatus;
  scope: TendingEntryScope;       // SHARED | INDIVIDUAL
  ownerUserId: string | null;     // Set for INDIVIDUAL entries; null for SHARED
  optedInShared: boolean;         // INDIVIDUAL entry owner has shared with partner
  scheduledFor: string | null;    // ISO 8601; null for re-entry
  openedAt: string | null;
  completedAt: string | null;
  summary: string | null;         // Context assembled at creation time
  myResponse: TendingResponseDTO | null;
  responseCount: number;          // How many partners have responded
  createdAt: string;
  updatedAt: string;
}

enum TendingEntryScope {
  SHARED     = 'SHARED',
  INDIVIDUAL = 'INDIVIDUAL',
}

interface TendingResponseDTO {
  id: string;
  tendingEntryId: string;
  userId: string;
  status: string;                         // e.g. "WORKED", "PARTLY", "DID_NOT_WORK"
  reflection: string | null;
  continueChoice: ContinueChoice | null;  // Five structured forward paths
  submittedAt: string;
}

enum ContinueChoice {
  ANOTHER_ROUND   = 'ANOTHER_ROUND',   // Reset Stage 4 to inventory building
  EXTEND          = 'EXTEND',          // Keep entries SCHEDULED with new follow-up date (28 days)
  NEW_PROCESS     = 'NEW_PROCESS',     // Create a fresh Session linked via previousSessionId, with the caller's invitation for the partner; both start at Stage 0
  PARTIAL_CLOSURE = 'PARTIAL_CLOSURE', // Resolve some entries, continue others (per-TendingEntry granularity)
  FULL_CLOSURE    = 'FULL_CLOSURE',    // Mark all entries COMPLETED, move session to RESOLVED
}

enum TendingEntryType {
  SCHEDULED_SHARED_AGREEMENT_CHECKIN      = 'SCHEDULED_SHARED_AGREEMENT_CHECKIN',
  SCHEDULED_INDIVIDUAL_COMMITMENT_CHECKIN = 'SCHEDULED_INDIVIDUAL_COMMITMENT_CHECKIN',
  USER_INITIATED_REENTRY                  = 'USER_INITIATED_REENTRY',
}

enum TendingEntryStatus {
  SCHEDULED = 'SCHEDULED',
  OPEN      = 'OPEN',
  PARTIAL   = 'PARTIAL',
  COMPLETED = 'COMPLETED',
  CANCELLED = 'CANCELLED',
  EXPIRED   = 'EXPIRED',
}
```

---

## Submit Tending Response

Record the caller's response to an open Tending entry. One response per entry/user (upsert on repeat submission).

```
POST /api/v1/sessions/:id/tending/:entryId/responses
```

### Request Body

```typescript
interface SubmitTendingResponseRequest {
  status: string;                    // Required; max 80 chars. e.g. "WORKED", "PARTLY", "DID_NOT_WORK"
  reflection?: string;               // Optional; max 2000 chars
  continueChoice?: ContinueChoice;   // Optional; one of the five ContinueChoice enum values
}
```

### Response

```typescript
interface SubmitTendingResponseResponse {
  entry: TendingEntryDTO;     // Updated entry with new response counts + myResponse
}
```

### Side Effects

- An individual entry is `COMPLETED` by its owner's response. A shared entry is a coordination cycle, as for the check-in below: `PARTIAL` until every present partner has responded, then resolved once by the last response (see *Entry status lifecycle*).
- A session event (`tending_response_submitted`) is published to notify the partner.
- Refused once the entry's response window has passed.

### Preconditions

- Entry must be in `OPEN` or `PARTIAL` status (not `SCHEDULED`, `COMPLETED`, `CANCELLED`, or `EXPIRED`).
- Caller must be a member of the session.

---

## Initiate Passive Re-entry

Create a new `USER_INITIATED_REENTRY` entry for a resolved session. Assembles context from the Stage 4 closure record, agreements, open needs, and individual commitments.

```
POST /api/v1/sessions/:id/tending/reentry
```

### Request Body

```typescript
interface CreateTendingReentryRequest {
  intent?: string;    // Optional; max 1000 chars. Caller's stated reason for re-entry
}
```

### Response

Returns `201 Created`.

```typescript
interface CreateTendingReentryResponse {
  entry: TendingEntryDTO;
}
```

### Preconditions

- Session must be `RESOLVED`.
- Caller must be a session member.

---

## Structured Three-Orientation Check-in

The primary unified endpoint for tending responses. Handles all open entries in one atomic transaction with structured three-part input.

```
POST /api/v1/sessions/:id/tending/checkin
```

### Request Body

```typescript
interface SubmitTendingCheckinRequest {
  orientations: {
    whatWorked: {
      reflection: string;                          // max 2000 chars
      perEntryNotes?: Record<string, string>;      // entryId → note
    };
    whereMoreSupport: {
      reflection: string;                          // max 2000 chars
      perEntryNotes?: Record<string, string>;
    };
    whatComesNext: {
      continueChoice: ContinueChoice;
      partialClosure?: Record<string, PartialClosureResolution>;  // entryId → resolution (PARTIAL_CLOSURE path only)
    };
  };
}

enum PartialClosureResolution {
  RESOLVED   = 'RESOLVED',
  CONTINUING = 'CONTINUING',
}
```

**What the partner can read.** A check-in on a `SHARED` follow-up is readable by the partner (once both have
checked in). It carries the structured answers (statuses, blocker categories, choices, which shared need an outcome
names and how it stands) and `SHARED` adjustments. Rule: free text typed in a check-in is its writer's alone unless a
screen explicitly shares it, and no screen shares any of it today. So a `SHARED` check-in never carries:
`perEntryNotes`, `PRIVATE` adjustments, (M6, work-vvcv) the free text of each entry outcome (`whatHappened`,
`helpedNeed`, `blockerNote` / `note`), and (AR1-3) the two orientation `reflection` texts, the resolved-enough override
note (`reflectionSummary` and `responses[].reflection` are null) and each need outcome's `note` ("What changed or
remains open?") and `changedNeedLabel` (null in `needOutcomes`). Each becomes the participant's own between-period note
instead (`follow_up_note`, owner-only): the reflection once ("Check-in reflection: …"), each need note once ("Need note
(<shared text>) - …"); a text the request repeats is kept once. The quick response
(`submitTendingResponse`) does the same with its `reflection` on a `SHARED` follow-up. On an `INDIVIDUAL` follow-up the check-in is the
owner's alone and keeps them. For the owner this means their own history (`GET /sessions/:id/tending/history`) shows these texts as
notes, not on the shared check-in. Not changed: an outcome with no `needId` keeps the `needLabel` the client sends (the
app sends the entry's own label there).

### Response

```typescript
interface SubmitTendingCheckinResponse {
  entries: TendingEntryDTO[];
  newSessionId?: string;            // Populated when continueChoice = NEW_PROCESS
  continueChoice: ContinueChoice;
  nextScheduledFor?: string | null; // ISO 8601; populated when continueChoice = EXTEND
}
```

### Behavior by ContinueChoice

| Choice | Effect |
|--------|--------|
| `ANOTHER_ROUND` | Clears Stage 4 closure, selections, and need coverage — resets to inventory building |
| `EXTEND` | Keeps all entries SCHEDULED with a new follow-up date (28 days from now) |
| `NEW_PROCESS` | Resolves the session and creates a new one linked via `previousSessionId`: the caller's seat, and a PENDING invitation **addressed to the partner** (claimed for them; nobody else can take it) and delivered to them — user-channel event and push, content-free — once the caller confirms the new session's topic (see [Invitations: addressed invitations](./invitations.md#addressed-invitations-a-follow-up-sessions-work-k5fk38)). The partner is seated by accepting it, as for any session (work-k5fk.34, work-k5fk.38). Both begin at Stage 0. With shared entries in the check-in, the linked process starts only when the cycle resolves with every partner choosing it; otherwise the response has no `newSessionId`, and `newProcess` says why: `waiting_for_partner` (the partner has not checked in — nothing of their choice is said) or `not_chosen_by_both` (both have checked in); `started` when one started or was reused. At most one live follow-up continues a session: a NEW_PROCESS that finds one (the partner's) reuses it — `newSessionId` is it, and `newSessionInvitationId` the invitation waiting for the caller when they are its addressee |
| `PARTIAL_CLOSURE` | Resolves entries marked RESOLVED; entries marked CONTINUING stay SCHEDULED |
| `FULL_CLOSURE` | All entries → COMPLETED; session → RESOLVED |

---

## Share / Unshare an Individual Entry

Allows the owner of an `INDIVIDUAL`-scope entry to share or unshare it with their partner.

```
POST /api/v1/sessions/:id/tending/:entryId/share
POST /api/v1/sessions/:id/tending/:entryId/unshare
```

### Preconditions

- Entry must have `scope = INDIVIDUAL`.
- Caller must be the entry owner (`ownerUserId`).

### Response

Returns the updated `TendingEntryDTO`.

---

## Scheduled Entry Opening (Cron)

The script `backend/src/scripts/open-due-tending-entries.ts` is run by cron, as the worker (`mwf_worker`). It:

1. Opens due entries: `SCHEDULED` entries whose `scheduledFor` has passed become `OPEN` (a shared one gets its 14-day response window), with a session event (shared) or a user event (individual).
2. Delivers due reminders (`DELIVERED`, or the next instant of a recurring one).
3. Settles shared cycles (`expireTimedOutTendingCycles`, work-k5fk.38):
   - first `resolveReadyTendingCycles`: a shared entry everyone present checked in on but still `OPEN`/`PARTIAL` (its request died before the worker's move) is decided from the check-ins' coordination facts and applied, once;
   - then entries past `response_deadline_at` with someone who never checked in become `EXPIRED`, each in its own compare-and-set, with the present partner's continuation (above) and a content-free `tending_coordination_timed_out` event.

   The worker reads `follow_up_checkin` through a column grant on who checked in and the coordination facts only (`follow_up_id`, `session_id`, `user_id`, `continue_choice`, `reports_*`, `closes_follow_up`) and a policy limited to shared entries — never the answers. The new round or continuation copies the follow-up's subject: it reads the source row (the summary decrypted, `decryptRawRows`) and writes the new one through `encryptColumnValue`, never copying ciphertext raw. A NEW_PROCESS the job decides starts nothing (no one is acting); its announcement says a linked session has been started only if a live follow-up of the session exists (the deciding check-in started it), and that none was otherwise. The copy says "everyone who checked in", since a set can be complete because a partner left.
4. Closes dead follow-ups (`abandonExpiredFollowUps`, work-k5fk.38 H8, J1, J2): a NEW_PROCESS follow-up session still `CREATED`/`INVITED` with no `ACCEPTED` invitation and no `PENDING` one unexpired — expired unanswered, or already `EXPIRED` by an accept that came too late (410) — moves to `ABANDONED`, its `PENDING` invitations `EXPIRED`. The move is `app.follow_up_abandon_if_dead`: it locks the session's invitations, then the session (the accept's order), re-checks everything under those locks by the database's clock, and only then moves — so an accept committed in between leaves the session `ACTIVE`. The starter sees the follow-up ended, and the one-live-follow-up slot frees. The worker reads only invitation `session_id`, `status` and `expires_at`, of follow-up sessions.

A NEW_PROCESS that finds a follow-up of the session reuses it only while it is live (`ACTIVE`, an `ACCEPTED` invitation, or a `PENDING` one not expired). A dead one it closes in the same transaction (the same definer; a present human of the source session may) and starts a fresh follow-up — it never hands out a dead invitation.

This script has no HTTP endpoint — it is invoked directly by the scheduler.

---

## Data Model

See [Prisma Schema: Tending](../data-model/prisma-schema.md#tending) for the full `TendingEntry` and `TendingResponse` model definitions.

---

## Error Codes

| Code | HTTP | Condition |
|------|------|-----------|
| `NOT_FOUND` | 404 | Session or entry not found |
| `VALIDATION_ERROR` | 400 | Entry is not in a state that accepts responses (e.g. SCHEDULED) |
| `UNAUTHORIZED` | 401 | Missing auth |
| `FORBIDDEN` | 403 | Caller is not a session member; or caller is not the owner of an INDIVIDUAL entry |

---

[Back to API Index](./index.md) | [Back to Stage 4](./stage-4.md)
