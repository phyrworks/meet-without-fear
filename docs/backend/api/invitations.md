---
title: Invitations API
sidebar_position: 3
description: Invitation acceptance and management for session partners.
slug: /backend/api/invitations
---
# Invitations API

Invitation acceptance and management for session partners.

## Delivery Model

The backend **does not send invitations itself**. `POST /api/v1/sessions` (see [Sessions API](./sessions.md)) creates the session + invitation records and returns a shareable invitation URL; the inviting user shares that link over their own channels (iMessage, WhatsApp, email, etc.). `createSession` accepts `personId`, `inviteName`, `context`, and an optional `innerThoughtsId` — not `inviteEmail` / `invitePhone`. Resend is used for some transactional emails elsewhere (not outbound invitations), and Twilio is not currently integrated.

Invitations are valid for **7 days** from creation; after that the `GET /invitations/:id` endpoint returns `status: 'EXPIRED'`.

### First opener claims (work-k5fk.10.8)

Until someone opens it, the link is the credential: anyone holding it sees the preview. The **first signed-in person other than the inviter to open it** (the app calls `POST /invitations/:id/acknowledge` when the link opens; an accept or decline of an unclaimed invitation claims it too) becomes its invitee — `invitation.claimed_by_user_id` / `claimed_at`, written atomically by `app.invitation_claim`. From then on only the claimer reads its details, accepts or declines it; anyone else gets **403 `FORBIDDEN`** ("This invitation has already been opened by someone else") from `GET`, `acknowledge`, `accept` and `decline`. The database enforces the same: `app.invitation_peek` returns only the claim notice (`withheld`), `app.invitation_answer` refuses ACCEPTED / DECLINED by anyone but the claimer (SQLSTATE `MWI01`), and `accepted_by_user_id` must equal `claimed_by_user_id` (CHECK). The inviter sees who claimed it as `invitation.claimedBy` (`{ id, name, claimedAt }`) in `GET /sessions/:id/invitation` and `GET /sessions/:id/state`.

### Addressed invitations: a follow-up session's (work-k5fk.38)

One invitation has a known invitee from the start: the one Tending's **New process** creates for its linked follow-up session (`previous_session_id`; see [Tending API](./tending.md)). It is **addressed** (owner decision 2026-11-30: an accepted exception to "first opener claims") to the other human of the session it continues — `app.invitation_address_partner`, in the same transaction as the invitation, claims it for them and sets `invitation.addressed` — so anyone else who opens the link gets the same 403 as for any claimed invitation, and the database refuses them the same way.

- **Delivery.** When the inviter's confirmation moves the new session `CREATED` → `INVITED` (`POST /sessions/:id/topic-frame/confirm`, or `POST /sessions/:id/invitation/confirm` if the move happens there), the call that actually moved it — the status is locked and read in the same transaction — delivers it to the partner, once: a `session.updated` event on their user channel (`kind: 'invitation_received'`, `invitationId`) and a push notification (`notification.pending_action`, `kind: 'invitation_received'`, `screen: 'invitation'`, `invitationId`), which the app opens at `/invitation/:id`. Both carry ids only.
- **Invitations off.** A partner who turned session invitations off (`privacy.allowSessionInvites`) is sent nothing — no event, no push, no list entry (the inviter learns only this one boolean, through `app.addressee_accepts_invites`) — and the accept still refuses it. The starter sees their follow-up as usual, with "Sent to <name>": nothing tells them the partner has invitations off.
- **The invitee's list.** `GET /sessions` carries `pendingInvitations` (first page): the addressed, PENDING, unexpired invitations of `INVITED` sessions claimed for the caller — `{ id, sessionId, inviterName, createdAt, expiresAt }`, through `app.invitations_addressed_to_me` (a definer, so the invitee reads these columns only, never the invitee name or the message). The app lists each as "<inviter> invited you to a follow-up"; its user-channel handler refetches the list on `invitation_received`.
- **Opening it.** `GET /invitations/:id` returns `addressed: true`; the app then never accepts on open but asks, with Accept and Decline (a hand-shared link opened through the verified web link is still accepted on open; see "How a hand-shared link opens"). `POST /invitations/:id/acknowledge` — what the app calls when the invitation opens — records `invitation.opened_at` (`app.invitation_claim`; an answer records it too).
- **The inviter's notice.** `invitation.claimedBy` carries `openedAt`: `null` for an addressed invitation not yet opened, so the inviter reads "Sent to <name>", then "<name> opened your invitation". For a link, the claim is the opening.
- **Names.** `invitation.invitee_name` — the inviter's own name for the person, possibly a private nickname — is the inviter's alone, before and after acceptance (work-k5fk.38 H1). The database enforces it: `app_access` holds SELECT on every invitation column but this one, so even the accepted invitee (whom `app_select` admits) cannot read it; the inviter reads it through `app.invitee_names_i_sent` (only invitations they sent), and `app.invitation_peek` returns it to the inviter only. The app's Prisma client omits the column. `name` in `GET /invitations/:id` and `GET /sessions/:id/invitation` is the inviter's only; anyone else gets `null`.
- **Website.** The invitation page asks too: an addressed invitation shows Accept and Decline; a hand-shared link is still accepted on open (owner decision 2026-11-30).
- **Expiry.** An addressed follow-up whose invitation is dead — expired unanswered, or `EXPIRED` by an accept that came too late — closes: the Tending job moves the session to `ABANDONED` (withdrawing the invitation) through `app.follow_up_abandon_if_dead`, which re-checks under the invitation's and the session's locks by the database's clock, so an accept that commits first wins. The starter sees it ended, and a new linked process can start (work-k5fk.38 H8, J1, J2; [Tending API](./tending.md)).

The inviter can still share the link by hand; it works for the partner alone.

### How a hand-shared link opens (M19, work-vvcv)

- **App, verified link.** `https://meetwithoutfear.com/invitation/<id>` that the operating system routed to the app as a universal link (iOS) or App Link (Android), the host the app is verified for, is accepted on open for a signed-in user (owner decision 2026-11-30). "Verified" is about the routing, not where the user came from: any page or app can link to that URL, and on Android a page's `intent://` URI or another app can hand it to the app (opening it takes a tap). That is the same risk as a link shared by hand, which the owner accepted (AR1-14). `mobile/app/+native-intent.ts` records how each invitation link arrived (`mobile/src/utils/invitationLinkOrigin.ts`).
- **App, any other way.** The custom scheme `meetwithoutfear://invitation/<id>` (any page or app can open it), another host, or no link (the web build, an in-app navigation): the screen asks, with Accept and Decline, and does not call `acknowledge` on open, so opening does not claim it and the inviter learns nothing until the user answers (accept and decline claim an unclaimed invitation).
- **App, signed out (AR1-2).** The invitation screen keeps the invitation for after sign-in, with how its link arrived: AsyncStorage `pending_invitation`, `{ id, origin }` (an entry an older app version stored, the bare id, has no origin and counts as unverified). After sign-in, or after a restart, the home screen accepts it with no tap only when the origin is the verified link; otherwise it shows "Accept <name>'s invitation" with Decline and calls neither `acknowledge` nor `accept` before the tap. The screen's other sign-in button, "This was me — sign in" on an invitation someone already opened, stores it with no origin, so it always waits for the tap. Nothing else stores an incoming link (the root layout's `useInvitationLink`, which stored every one, custom scheme included, is gone).
- **App, a refused accept.** The automatic accept runs once per invitation. A refusal (403, 409, 400, 410) is shown with its reason and no retry; only a network or server failure offers Try Again, on a tap.
- **Website.** A signed-in visitor is signed out first, so joining takes a sign-in on the page. The page keeps a session only when it comes back from the sign-in this page offered for this invitation: a marker the page writes in `localStorage` (`website/lib/invitation-sign-in-marker.ts`; the invitation id, 30 minutes). The `?returning=1` query flag is no longer read: anyone who wrote the link could add it.

### Two humans per session (work-k5fk.10.38)

A session seats **two humans, for now** (owner decision 2026-11-24; the number is `app.session_human_limit()`, the one place to change it). The database refuses, with SQLSTATE `MWS01`: a PENDING invitation once the session's human seats plus its outstanding (PENDING, unexpired) invitations reach the limit — so a full session takes no invitation, and a session with its one pending invitation takes no second; and a human seat beyond the limit by any route (the accept included). Both checks lock the session row, so concurrent invitations or accepts serialise. `POST /sessions` and `POST /invitations/:id/accept` answer such a refusal with **409 `CONFLICT`** ("This session has no room for anyone else").

## Get Invitation Details

Get details about an invitation (can be accessed without auth for preview; auth is optional, and once the invitation is claimed only the claimer and the inviter get past the 403).

```
GET /api/v1/invitations/:id
```

### Response

```typescript
interface InvitationDTO {
  id: string;
  invitedBy: {
    name: string | null;
  };
  name: string | null;
  status: InvitationStatus;  // PENDING, ACCEPTED, DECLINED, EXPIRED
  createdAt: string;
  expiresAt: string;
  session: {
    id: string;
    status: string;
  };
}
```

### Example Response

```json
{
  "success": true,
  "data": {
    "invitation": {
      "id": "inv_def456",
      "invitedBy": {
        "name": "Jordan"
      },
      "name": "Alex",
      "status": "PENDING",
      "createdAt": "2024-01-15T10:30:00Z",
      "expiresAt": "2024-01-22T10:30:00Z",
      "session": {
        "id": "sess_abc123",
        "status": "INVITED"
      }
    }
  }
}
```

### Rate Limit

Rate limited to 10 requests per minute per IP. Returns `RATE_LIMITED` on breach.

### Errors

| Code | When |
|------|------|
| `NOT_FOUND` | Invitation doesn't exist |
| `FORBIDDEN` (403) | Someone else claimed it (first opener claims) |
| `RATE_LIMITED` | More than 10 requests per minute from the same IP |

> Expired invitations return a successful 200 response with `status: 'EXPIRED'` rather than an error code — clients should branch on `data.status`.

---

## Acknowledge Invitation

Mark a pending invitation as viewed, and **claim** it: the first signed-in non-inviter to call this becomes the invitee (`app.invitation_claim`; idempotent for them). Creates a notification so the invitee can see the invitation. Requires authentication.

```
POST /api/v1/invitations/:id/acknowledge
```

### Response

```typescript
interface AcknowledgeInvitationResponse {
  acknowledged: boolean;
  reason?: string;  // 'expired' or status name if not acknowledged
  invitation: {
    id: string;
    status: InvitationStatus;
    invitedBy: {
      id: string;
      name: string | null;
    };
    session?: {
      id: string;
      status: string;
    };
    expiresAt?: string;
  };
}
```

### Errors

| Code | When |
|------|------|
| `VALIDATION_ERROR` (400) | User is the inviter (cannot acknowledge own invitation) |
| `NOT_FOUND` | Invitation doesn't exist |
| `FORBIDDEN` (403) | Someone else claimed it first |

---

## Accept Invitation

Accept an invitation and join the session. Requires authentication.

```
POST /api/v1/invitations/:id/accept
```

### Authentication

- If user is already registered, use existing auth token
- If new user, must complete registration first (invitation ID is preserved)

### Response

```typescript
interface AcceptInvitationResponse {
  session: SessionSummaryDTO;
}
```

### Side Effects

1. Session transitions out of `INVITED` toward `ACTIVE` (sessions are `CREATED` at session creation, move to `INVITED` once the inviter confirms the invitation message, then `ACTIVE` on accept).
2. Inviter receives push notification + Ably realtime event on their user channel.
3. The accepter's `StageProgress` row for Stage 0 is created here. The inviter's `StageProgress` row was already created when the session was originally created.
4. `SharedVessel` was already created at session creation; no new vessel is created on accept.
5. The accepting user's `UserVessel` is created here.
6. The inviter reaches the `invitation_sent` milestone (job connection, at the accept instant; a no-op if `POST /sessions/:id/invitation/confirm` already wrote it). An accepted invitation was necessarily sent, and the app's share modal — the only caller of confirm — is not shown again once the partner accepted, so without this the inviter would stay in stage 0 (`backend/src/services/milestone-writer.ts` `reachInvitationSentOnAccept`; the E2E auto-accept on `GET /sessions/:id/state` does the same). A later confirm is a no-op.

### Example

```bash
curl -X POST /api/v1/invitations/inv_def456/accept \
  -H "Authorization: Bearer <token>"
```

### Response

```json
{
  "success": true,
  "data": {
    "session": {
      "id": "sess_abc123",
      "status": "ACTIVE",
      "partner": {
        "id": "user_123",
        "name": "Jordan"
      },
      "myProgress": {
        "stage": 0,
        "status": "IN_PROGRESS",
        "startedAt": "2024-01-16T14:00:00Z",
        "completedAt": null
      },
      "partnerProgress": {
        "stage": 0,
        "status": "IN_PROGRESS",
        "startedAt": "2024-01-15T10:30:00Z",
        "completedAt": null
      },
      "selfActionNeeded": ["compactSigned"],
      "partnerActionNeeded": ["partnerCompactSigned"]
    }
  }
}
```

### Errors

| Code | When |
|------|------|
| `NOT_FOUND` | Invitation doesn't exist |
| `VALIDATION_ERROR` (400) | Invitation has expired, has already been accepted/declined, or the caller is the inviter trying to accept their own invitation |
| `FORBIDDEN` (403) | Someone else claimed it first (first opener claims) |

---

## Decline Invitation

Decline an invitation.

```
POST /api/v1/invitations/:id/decline
```

### Request Body

```typescript
interface DeclineInvitationRequest {
  reason?: string;  // Optional feedback
}
```

### Response

```typescript
interface DeclineInvitationResponse {
  declined: boolean;
  declinedAt: string;
}
```

### Side Effects

- Session status changes to `ABANDONED`
- Inviter receives notification
- Invitation cannot be re-accepted

---

## Related session/person endpoints

These invitation-adjacent endpoints live in the same route file:

| Method | Endpoint | Purpose |
|--------|----------|---------|
| `POST` | `/api/v1/sessions/:id/archive` | Archive a created, invited, resolved or abandoned session, as a current participant (`app.session_archive`: 404 for a non-participant, 403 for one who left, 400 from any other state) |
| `DELETE` | `/api/v1/sessions/:id` | Remove the caller's private data from a session (marks it `ABANDONED`) |
| `PATCH` | `/api/v1/contacts/:userId/nickname` | Set or clear (`{ "nickname": null }`) what the caller calls another user: the caller's own `user_contact` entry, never shown to that user. A cleared entry is authoritative: the partner then shows by their own names, never by an old invite name. 404 unless the two share a session; 400 for the caller's own id (work-k5fk.2; replaces `PATCH /relationships/:relationshipId/nickname`) |
| `GET` | `/api/v1/people` | List the other humans the user shares a session with, named by the caller's nickname for them |

> **Not implemented:** There is no `POST /invitations/:id/resend` endpoint. Invitations can't be resent — if an invitation expires, the inviter creates a new session.

> **One live session per pair of humans** (work-k5fk.2, owner decision Q3): the database enforces it with `live_session_pair`'s key, at the moment the second human joins — `POST /invitations/:id/accept` answers **409 `CONFLICT`** ("You already have a session in progress with this person…") and changes nothing when the invitee already shares a live session with the inviter. The invite-time pre-check: `POST /api/v1/sessions` with a `personId` the caller already shares a live session with returns that session as `existingActiveSession` (200) instead of creating one, and with `forceCreate: true` (the inviter confirmed "end it and start new", work-k5fk.35) ends that session first — ABANDONED through `app.session_set_status` in the same transaction as the new session, which releases the pair — then creates the new one (201, with `endedSessionId`); the ended session's other side gets `session.abandoned` (`reason: partner_started_new_session`). A link invitation (`inviteName` only) names nobody yet, so only the accept can refuse it.
>
> **Who added whom:** the inviter is the session's initiator (`participant.added_by_user_id` NULL, one per session); the invitee's participant is added by the inviter. What the inviter calls a link invitee is resolved when the inviter reads it — their own nickname for them, else the invite name of the invitation the invitee accepted; nothing is written into the inviter's rows by the invitee's accept.

---

## Related Documentation

- [Sessions API](./sessions.md) - Session creation
- [New Session Flow](../../wireframes/new-session-flow.md) - UI flow for invitations
- [Stage 0: Onboarding](../../stages/stage-0-onboarding.md) - What happens after acceptance

---

[Back to API Index](./index.md) | [Back to Backend](../index.md)
