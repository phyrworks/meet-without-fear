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

- **Held privately.** Each partner's check-in is hidden from the other until both have checked in (`follow_up_checkin` RLS: a co-participant's only to someone who checked in on the same follow-up). While someone present has not checked in, the entry is `PARTIAL` and the cycle `WAITING_FOR_PARTNER`. One side's choice changes nothing shared: no next round, no closure, no linked process.
- **Resolved by the last check-in, once** (work-k5fk.38). The check-in that completes the set resolves the cycle in the same request — no job. The choices together decide (`coordinateSharedCheckins`):

  | Everyone's choices | Result |
  |---|---|
  | all `EXTEND`, unless a follow-through failed **and** a need is still open | `COMPLETED` + the next round `SCHEDULED` in 28 days |
  | all `FULL_CLOSURE`, no submitted need still open | `COMPLETED`, session `RESOLVED` |
  | all `EXTEND` / `PARTIAL_CLOSURE` (some partial) | `COMPLETED`; a next round unless everyone marked this entry `RESOLVED` |
  | all `NEW_PROCESS` | `COMPLETED` + a linked new process (below), started by the last check-in |
  | anything else (mixed, `ANOTHER_ROUND`, a failed extension) | `COMPLETED`, no further round: no new shared obligation without agreement; either partner can start a re-entry |

  The move is a compare-and-set on the worker connection (`OPEN`/`PARTIAL` → `COMPLETED`, with the next round in the same transaction), so concurrent last check-ins, a retry or the timeout job apply it once. One content-free `notification.pending_action` (`kind: 'tending_coordination_resolved'`, `coordinationCycleId`, a code-templated `resultSummary`, `nextScheduledFor`, `newSessionId`) follows.
- **Timed out.** A shared entry gets a response window when it opens (`response_deadline_at`, 14 days). Past it, no check-in is taken (service and RLS: `follow_up_checkin` `app_insert` requires an `OPEN`/`PARTIAL` entry whose window has not passed), and the cron job moves the entry to `EXPIRED` (cycle `TIMED_OUT`) and publishes `kind: 'tending_coordination_timed_out'` with the cycle id only. Nothing else happens to the shared agreement — no next round, no obligation for the absent partner (product: present-user continuation without inventing partner feedback) — and **the one check-in that was made is not revealed**: the absent partner can no longer check in, so RLS never shows it to them, and the cycle they see lists no submission. The present partner sees the gap (`waiting_on`); their individual entries continued independently at their check-in.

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
| `NEW_PROCESS` | Resolves the session and creates a new one linked via `previousSessionId`: the caller's seat, and a PENDING invitation **addressed to the partner** (claimed for them; nobody else can take it) and delivered to them — user-channel event and push, content-free — once the caller confirms the new session's topic (see [Invitations: addressed invitations](./invitations.md#addressed-invitations-a-follow-up-sessions-work-k5fk38)). The partner is seated by accepting it, as for any session (work-k5fk.34, work-k5fk.38). Both begin at Stage 0. With shared entries in the check-in, the linked process starts only when the cycle resolves with every partner choosing it |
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
3. Closes timed-out shared cycles (`expireTimedOutTendingCycles`, work-k5fk.38): shared entries still `OPEN`/`PARTIAL` past `response_deadline_at` become `EXPIRED`, in one statement (each once), with a content-free `tending_coordination_timed_out` event. The worker needs only its existing grants on `follow_up` (UPDATE `status`); it reads no check-in.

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
