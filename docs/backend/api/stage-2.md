---
title: "Stage 2 API: Perspective Stretch"
sidebar_position: 7
description: Endpoints for building and exchanging empathy attempts.
slug: /backend/api/stage-2
updated: 2026-05-12
status: living
---
# Stage 2 API: Perspective Stretch

Endpoints for building and exchanging empathy attempts.

## Overview

Stage 2 has two phases:

1. **Phase 1: Building** - User works with AI to build their empathy guess about partner
2. **Phase 2: Exchange** - Users exchange empathy attempts and validate each other

### Data persistence
- Drafts → `EmpathyDraft` (one per user/session, mutable)
- Consented share → `EmpathyAttempt` with `ConsentRecord.targetType = 'EMPATHY_DRAFT'`
- Validation → `EmpathyValidation` (one per recipient per attempt)

### Consent semantics (MVP)
- Consent is recorded via `POST /sessions/:id/empathy/consent`. The controller creates a `ConsentRecord` with `targetType = 'EMPATHY_DRAFT'` referencing the draft, and snapshots the content into an `EmpathyAttempt`.
- `EmpathyDraft` is currently **mutable** after sharing — the controller does not block further `saveDraft` calls on a consented draft. Downstream reads (partner view, validation) use the `EmpathyAttempt` snapshot, so edits to the draft do not leak to the partner, but the draft row itself can still move.
- General consent revocation / pending-queue semantics live in the [Consent API](./consent.md), not here.

---

## Phase 1: Building Empathy

### Save Empathy Draft

Save or update the user's empathy attempt draft.

```
POST /api/v1/sessions/:id/empathy/draft
```

### Request Body

```typescript
interface SaveEmpathyDraftRequest {
  content: string;  // The empathy attempt text
  readyToShare?: boolean; // Optional toggle to mark draft as ready (sets gate empathyDraftReady)
  resolvePreJoinReview?: boolean; // work-99k2: the author's review choice; only it ends a pending pre-join review
}
```

### Response

```typescript
interface SaveEmpathyDraftResponse {
  draft: EmpathyDraftDTO;
  readyToShare: boolean;  // AI assessment if draft shows genuine curiosity
}

interface EmpathyDraftDTO {
  id: string;
  content: string;
  version: number;
  readyToShare: boolean;
  updatedAt: string;
}
```

Validation: 1-1200 chars; trims whitespace; idempotent update (same draft row per user/session).

### Example

```bash
curl -X POST /api/v1/sessions/sess_abc123/empathy/draft \
  -H "Authorization: Bearer <token>" \
  -d '{
    "content": "I think they might be feeling overwhelmed and scared that our relationship is falling apart. Maybe they feel like nothing they do is good enough."
  }'
```

```json
{
  "success": true,
  "data": {
    "draft": {
      "id": "draft_001",
      "content": "I think they might be feeling overwhelmed and scared...",
      "updatedAt": "2024-01-16T17:00:00Z",
      "version": 1
    },
    "readyToShare": true
  }
}
```

---

### Get Empathy Draft

Get the current empathy draft.

```
GET /api/v1/sessions/:id/empathy/draft
```

### Response

```typescript
interface GetEmpathyDraftResponse {
  draft: EmpathyDraftDTO | null;
  canConsent: boolean;       // false while the partner has not joined
  alreadyConsented: boolean;
  awaitingPartner?: boolean; // invited, not yet joined: the draft is kept, sharing waits
  preJoinReview?: { writtenAt: string; partnerJoinedAt: string } | null;
  awaitingRevision?: boolean; // work-9309: reopened by Edit first, the AI not yet proposing (below)
}
```

**Before the partner joins (work-99k2).** The inviter can reach Stage 2 while the
invitation is still pending. Saving works: the draft is kept against the pending
invitation (`draft.invitation_id`), from the moment it is written (also the AI's
`ReadyShare` draft from a chat turn). Consent is refused with 400 ("Cannot share an
empathy statement before your partner has joined") until the partner joins.
Accepting the invitation re-points the draft to the new participant in the same
transaction, keeping its written-at; it is **never** sent on the join.

**The review after the join.** `preJoinReview` is set while the draft was last
written before the partner joined and no round has been submitted. Mobile shows
"<Partner> has joined. Here's what you wrote <day>." with three choices: send as
is (save with `resolvePreJoinReview: true`, then consent), edit first
(`POST …/empathy/draft/edit-first`, below: ends the review and the AI opens the
revision), set aside (`DELETE`, below). Only those resolve
it: while it is pending, a save without `resolvePreJoinReview` (the client's or
the chat turn's autosave of the AI's newest proposal) is skipped — the response
carries `preJoinReviewPending: true` and the draft is left as written.

Before the join the draft is kept against the inviter's newest invitation that
has not been accepted, so it survives the invitation lapsing (EXPIRED).

---

### Edit a Pre-Join Draft First

The review's "edit first" (work-9309, owner decision 2026-11-07). Ends the
pending pre-join review — the same resolving write as a save with
`resolvePreJoinReview: true`: the text as written, `readyToShare: false` — and
the AI **speaks first** in the caller's own conversation: "Here's what you wrote
<day>. Reading it now, what feels different?" The author then revises with the
AI and shares through the normal Review/Share flow.

```
POST /api/v1/sessions/:id/empathy/draft/edit-first
```

Request body: `{ timeZone?: string }` — the author's IANA zone, so the opener
names the day as the review did ("earlier today", "yesterday", "on Tuesday",
"on Nov 2"); unknown zones read as UTC.

Response: `{ resolved: boolean; opener: MessageDTO | null; reopenedAt: string | null }`.

- **The reopen marker.** The transaction that ends the review also sets
  `draft.reopened_at` (spec §1.1 draft; `resolvePreJoinReviewForEdit`). It is
  durable before any opener exists, and cleared by the next draft write
  (`upsertDraft`'s `DO UPDATE`): the AI's proposal through the ReadyShare path (a
  revision, or the original unchanged when the author says it still fits), or the
  author's own save. The accept's move keeps it. The opener is "the first AI row at
  or after `reopened_at`".
- **Returns at once.** The call that ends the review answers **202**
  `{ resolved: true, opener: null, reopenedAt }` and the opener is generated in the
  background (as the invitation-confirm opener: the client's request timeout is
  shorter than a slow model call). It reaches the client by Ably
  (`message.ai_response`, id only) or by the client's bounded, cancellable refetch
  of the active conversation queries until the first AI message at or after
  `reopenedAt` is there.
- **At most one opener per Edit first.** The pending draft is locked `FOR
  UPDATE`; only the call that ends the review schedules the opener, and the insert
  claims the draft row `FOR UPDATE` and re-checks for an opener first. A later call
  (retry, second tap, reload, another device) answers 200 while the marker is set —
  `resolved: true` with the opener, or `opener: null` while it is still being
  generated (the client waits as on the 202) — else `{ resolved: false, opener:
  null, reopenedAt: null }` (no partner yet, a draft written after the join, a
  review already ended). It never writes one, except to recover a lost generation:
- **Never silent.** A model failure, an empty reply or a timeout (45 s,
  `PREJOIN_OPENER_TIMEOUT_MS`) writes the fixed template instead ("Here's what you
  wrote <day>: "<draft>" Nothing has been sent. Reading it now, what feels
  different?"). A generation lost outright (the process died) — the marker set, no
  opener, the marker older than the timeout plus 15 s — is recovered by the next
  Edit first or GET `/empathy/draft`: the template, naming the join ("Here's what
  you wrote before <partner> joined") since the day is no longer known, written at
  most once under the same claim.
- **The opener** is a proactive Stage 2 turn on the invitation-confirm opener's
  path (`getOrchestratedResponse` with a bracketed trigger line that is never
  stored), with the `REOPENED DRAFT` prompt section carrying the draft (fenced in
  `<user_message>` tags, once — no `CURRENT EMPATHY DRAFT` section on this turn)
  and its written-at day (`services/prejoin-edit-opener.ts`,
  `buildReopenedPreJoinDraftSection`). Under MOCK_LLM: the fixture's
  `prejoin-edit-first-opener` operation (`{{writtenAt}}` → the day phrase), else
  the template.
- **Awaiting the AI's proposal** (owner decision 2026-11-09). GET
  `/empathy/draft` reports `awaitingRevision` = `reopened_at IS NOT NULL` (and no
  round submitted). Mobile hides the old draft's Review/Share panel while it is
  true (a realtime AI response merges the server's draft state while it is); the
  chat turn's prompt carries `REVISING A REOPENED DRAFT` (the early-stage draft
  guard lifted).
- **Never a statement.** The opener turn is `ReadyShare:N` by prompt and by code;
  it never writes the draft beyond the resolving write.
- **Private.** One AI row in the caller's MAIN conversation; the Ably
  `message.ai_response` notice carries only its id.

Gated like save: Stage 2 only (400 otherwise).

---

### Set Empathy Draft Aside

Discard the caller's empathy draft (the review's "set aside"). Gated like save:
the session must allow Stage 2 and the caller must be in stage 2 (400 otherwise);
409 once the statement has been shared (a submitted round exists).

```
DELETE /api/v1/sessions/:id/empathy/draft
```

Response: `{ deleted: boolean }`.

---

### Consent to Share Empathy

Consent to share the empathy attempt with partner.

```
POST /api/v1/sessions/:id/empathy/consent
```

### Request Body

```typescript
interface ConsentToShareEmpathyRequest {
  consent: true;  // the request submits the statement; `false` is refused (400 VALIDATION_ERROR), nothing is written
}
```

Declining is not a submission: a client that does not want to share simply does not send this request (FN-1).
If the caller's round already exists and they hold no GRANTED consent on its direction (they revoked it), the
request records a new GRANTED consent on the current round and runs the reveal check again.

### Response

```typescript
interface ConsentToShareEmpathyResponse {
  consented: boolean;
  consentedAt: string | null;
  partnerConsented: boolean;
  canReveal: boolean;
  status: 'HELD' | 'ANALYZING';  // HELD = waiting for partner; ANALYZING = both shared
  empathyMessage: {
    id: string;
    content: string;
    timestamp: string;
    stage: number;
  };
  transitionMessage?: {
    id: string;
    content: string;
    timestamp: string;
    stage: number;
  };
}
```

### Side Effects

1. `ConsentRecord` created with `targetType = 'EMPATHY_DRAFT'`
2. `EmpathyAttempt` snapshot is created from the (possibly edited) content; this is what the partner reads
3. The original `EmpathyDraft` row remains mutable — subsequent edits don't affect the shared `EmpathyAttempt`
4. If partner already has an `EmpathyAttempt`, both sides can now read each other's via `GET /empathy/partner` / `/empathy/status`
5. Partner notified via the Ably session channel

---

## Phase 2: Exchange

### Get Partner's Empathy Attempt

Get the partner's empathy attempt (after both have consented).

```
GET /api/v1/sessions/:id/empathy/partner
```

### Response

```typescript
interface GetPartnerEmpathyResponse {
  // Null if partner hasn't consented yet
  attempt: EmpathyAttemptDTO | null;
  waitingForPartner: boolean;

  // If validated, show validation status
  validated: boolean;
  validatedAt: string | null;
  awaitingRevision: boolean;
}

interface EmpathyAttemptDTO {
  id: string;
  sourceUserId: string;
  content: string;  // Partner's attempt to understand you
  sharedAt: string;
  consentRecordId: string;
}
```

> Unlike many API endpoints, this returns **200 OK with `attempt: null` and `waitingForPartner: true`** when the partner hasn't shared yet — there's no dedicated `PARTNER_NOT_READY` error code. The same is true when the caller themselves hasn't consented yet.

---

## Status + refinement + share suggestion endpoints

Besides the Phase-1 / Phase-2 core above, the routes file exposes these controllers:

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `GET`  | `/api/v1/sessions/:id/empathy/status` | Single-call status for the whole Stage 2 exchange — returns draft, attempt, refinement state (`NEEDS_WORK`, `REFINING`, `ANALYZING`, etc.), and gate flags |
| `POST` | `/api/v1/sessions/:id/empathy/refine` | Run AI refinement on the caller's current draft (used by the validation feedback / coach loop) |
| `POST` | `/api/v1/sessions/:id/empathy/resubmit` | After refinement, resubmit an updated `EmpathyAttempt` on top of an existing validation request. **Validation**: returns 400 `VALIDATION_ERROR` if the submitted content is identical to the previous attempt after whitespace normalization and case folding. |
| `POST` | `/api/v1/sessions/:id/empathy/skip-refinement` | Accept or decline the current gap as a "willing-to-accept" difference and advance without further refinement; updates `skippedRefinement`, `willingToAccept`, `skipReason` on the caller's StageProgress |
| `GET`  | `/api/v1/sessions/:id/empathy/share-suggestion` | Asymmetric reconciler: fetch a suggestion to help the caller close an empathy gap for the partner. The mobile client only surfaces this panel after the caller has consented to share their own empathy attempt (`alreadyConsented === true` on the `EmpathyDraftDTO`). |
| `POST` | `/api/v1/sessions/:id/empathy/share-suggestion/respond` | Accept, decline or refine a share suggestion. `refine` (with `refinedContent`, what to change) shares nothing: it returns `status: 'refined'` and the rewritten `suggestedContent`, which becomes the suggestion; a later `accept` shares exactly that text (M5). The same holds for `POST /reconciler/share-offer/respond`. An `accept` may carry `shownSuggestionSha256`: SHA-256, lowercase hex, of the `suggestedContent` the device showed, exactly as the API returned it (UTF-8). If the offer's suggestion is no longer that text (a refine on another device replaced it, even mid-request), the answer is 409 `CONFLICT` and nothing is shared; a malformed value is 400. Optional for now (AR1-12); without it, an accept shares the suggestion current when it is read. |
| `POST` | `/api/v1/sessions/:id/reconciler/refinement/finalize` | Share the context written in the refinement chat: body `{ offerId, content }`, validated by `refinementFinalizeRequestSchema` (shared): `offerId` a UUID, `content` a string, trimmed, 1 to 2000 characters (`REFINEMENT_CONTENT_MAX`, the empathy draft's bound). Anything else is 400 `VALIDATION_ERROR` and nothing is read or shared (AR2-10). The trimmed text is what the partner reads. |
| `POST` | `/api/v1/sessions/:id/empathy/validation-feedback/draft` | Draft feedback via the "Feedback Coach" AI flow |
| `POST` | `/api/v1/sessions/:id/empathy/validation-feedback/refine` | Iterate on feedback-coach output |

---

### Validate Partner's Attempt

Provide feedback on how accurate partner's attempt is.

```
POST /api/v1/sessions/:id/empathy/validate
```

### Request Body

```typescript
interface ValidateEmpathyRequest {
  validated: boolean;  // true = "accurate/partial", false = "not quite"
  feedback?: string;   // Required for validated: false; optional note for validated: true
  consentToShareFeedback?: boolean;  // Legacy client hint; validated: false shares feedback
}
```

### Response

```typescript
interface ValidateEmpathyResponse {
  validated: boolean;
  validatedAt: string | null;

  // If feedback shared, partner can revise
  feedbackShared: boolean;
  awaitingRevision: boolean;

  // Gate status
  canAdvance: boolean;
  partnerValidated: boolean;
}
```

**Precondition**: Returns `409 VALIDATION_ERROR` if the partner's empathy attempt is not in `REVEALED` or `VALIDATED` status. Clients should confirm `empathy/status` before calling this endpoint.

Validation: feedback max 1000 chars; one validation per recipient per attempt (idempotent overwrite allowed).

**Side effect (validated=true, partner pending)**: When `validated: true` but the partner has not yet validated the caller's attempt, the API inserts a single AI chat message for the caller: *"You confirmed this feels right. We'll hold here while your partner reviews what you shared. Once they respond, we'll move you into the next step."* The message is written at most once per conversation: it carries `message.dedupe_key = STAGE2_VALIDATED_WAIT`, and the unique index `sql_message_once` makes a repeat or concurrent validate insert nothing (work-fdc1; no digest of the text is stored).

For the "Not quite" path, mobile first collects rough notes with the `What feels off?`
step, then the Feedback Coach refines those notes into a final message. The final send
uses this validation endpoint with `validated: false` and the coach-approved `feedback`.
The backend stores the validation, generates an AI framing message (via Sonnet) that
introduces the feedback to the guesser, then creates two messages with guaranteed
ordering (100ms apart): the AI framing message (role `AI`) followed by the feedback
card (role `VALIDATION_FEEDBACK`). It updates the partner's empathy attempt to
`REFINING` and emits `empathy.status_updated` for that partner with
`status: 'REFINING'`, `feedbackShared: true`, and `validationFeedback`.

### Gate keys set by Stage 2 endpoints
- `empathyDraftReady`: set when `readyToShare: true` on draft save
- `empathyConsented`: set when the caller consents to share their attempt
- `empathyValidated` / `validatedAt`: set when the caller posts `validated: true` on the partner's attempt
- `skippedRefinement`, `willingToAccept`, `skipReason`: set by `/empathy/skip-refinement` when the caller accepts remaining differences

Stage-2 advancement is computed by comparing the caller's and partner's mutual `empathyValidated` status (either both validated, or at least one side has skipped refinement and both gates are consistent).

### Example: Validation with Feedback

```bash
curl -X POST /api/v1/sessions/sess_abc123/empathy/validate \
  -H "Authorization: Bearer <token>" \
  -d '{
    "validated": false,
    "feedback": "Close, but it is not so much fear as exhaustion. I feel like I have been carrying everything alone.",
    "consentToShareFeedback": true
  }'
```

```json
{
  "success": true,
  "data": {
    "validated": false,
    "validatedAt": "2024-01-16T17:05:00.000Z",
    "feedbackShared": true,
    "awaitingRevision": true,
    "canAdvance": false,
    "partnerValidated": false
  }
}
```

### Revision Loop

If feedback is shared:
1. Partner receives an AI framing message followed by a `VALIDATION_FEEDBACK` card, and their attempt status becomes `REFINING`
2. Partner can revise and resubmit their empathy attempt
3. User receives the revised attempt and can validate again
4. Partner can also accept or decline the remaining difference via `/empathy/skip-refinement`

### Skip Refinement / Acceptance Check

```
POST /api/v1/sessions/:id/empathy/skip-refinement
```

Request:

```typescript
interface SkipRefinementRequest {
  willingToAccept: boolean;
  reason?: string; // Used when willingToAccept is false
}
```

`willingToAccept: true` records that the partner accepts the subject's experience without
editing their statement further. `willingToAccept: false` records that they do not accept
the framing; the optional `reason` captures why. Both paths set `skippedRefinement` and
allow the Stage 2 mutual gate logic to advance without another revision cycle.

---

## Stage 2 Gate Requirements

To advance from Stage 2 to Stage 3, the caller needs:

| Gate | Requirement |
|------|-------------|
| `empathyConsented` | Caller consented to share their attempt (`EmpathyAttempt` exists) |
| `empathyValidated` (or `skippedRefinement = true`) | Caller validated the partner's attempt, or explicitly accepted the remaining differences |

Advancement also requires the partner has reached the matching state — see `empathy-status.ts` for the mutual-state check.

---

## Stage 2 Flow

```mermaid
flowchart TD
    subgraph Phase1[Phase 1: Building]
        Enter[Enter Stage 2] --> Chat[Chat with AI]
        Chat --> Draft[Save empathy draft]
        Draft --> Refine{Ready to share?}
        Refine -->|No| Chat
        Refine -->|Yes| Consent[Consent to share]
    end

    subgraph Phase2[Phase 2: Exchange]
        Consent --> Wait{Partner ready?}
        Wait -->|No| WaitState[Waiting state]
        WaitState --> Wait
        Wait -->|Yes| Receive[Receive partner attempt]
        Receive --> Validate{Accurate?}
        Validate -->|No| Rough[What feels off?]
        Rough --> Coach[Feedback Coach]
        Coach --> Feedback[POST validate false]
        Feedback --> AwaitRevision[Await revision]
        AwaitRevision --> Receive
        AwaitRevision --> Skip[Partner skip-refinement]
        Skip --> PartnerValidated
        Validate -->|Yes| Confirmed[Mark validated]
    end

    Confirmed --> PartnerValidated{Partner validated?}
    PartnerValidated -->|No| WaitValidation[Wait for partner]
    PartnerValidated -->|Yes| Advance[Advance to Stage 3]
```

---

## Retrieval Contract

In Stage 2, the API enforces these retrieval rules:

| Allowed | Forbidden |
|---------|-----------|
| User's own data (all) | Partner's raw venting (User Vessel) |
| Shared Vessel (consented content only) | AI Synthesis Map directly |
| Partner's consented reflections | Non-consented partner data |

See [Retrieval Contracts: Stage 2](../state-machine/retrieval-contracts.md#stage-2-perspective-stretch).

---

## Related Documentation

- [Stage 2: Perspective Stretch](../../stages/stage-2-perspective-stretch.md) - Full stage documentation
- [Consensual Bridge](../../mechanisms/consensual-bridge.md) - Consent mechanism
- [Mirror Intervention](../../mechanisms/mirror-intervention.md) - Handling judgment
- [Consent API](./consent.md) - General consent endpoints

---

[Back to API Index](./index.md) | [Back to Backend](../index.md)
