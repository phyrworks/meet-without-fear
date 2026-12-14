---
title: Authentication API
sidebar_position: 13
description: Authentication via Clerk with backend user provisioning and Ably token management.
slug: /backend/api/auth
created: 2026-03-11
updated: 2026-05-18
status: living
---
# Authentication API

Authentication via Clerk with backend user provisioning and Ably token management.

## Overview

Meet Without Fear uses **Clerk** for authentication and token issuance. Expo app integrates Clerk for signup/login/social; backend uses Clerk middleware to validate tokens. No custom password or refresh-token handling in the backend.

### Clerk-based flow (MVP)
1) **Mobile (Expo)**: Wrap the app root with `<ClerkProvider publishableKey={...}>`. Use Clerk hooks (`useAuth`, `useUser`) to sign in/up and obtain session tokens:
```tsx
const { getToken } = useAuth();
const token = await getToken({ template: 'backend' }); // send as Bearer token
```
2) **Backend (Express)**: Add `clerkMiddleware()` at the top-level router to validate incoming `Authorization: Bearer <Clerk JWT>`:
```ts
import { clerkMiddleware, requireAuth } from '@clerk/express';
app.use(clerkMiddleware());
app.use('/api/v1', requireAuth(), apiRouter);
```
3) **User provisioning**: A sign-in is a row of `user_identity (provider, subject)` (work-k5fk.1; provider `clerk`, subject = the Clerk user id), pointing at exactly one human `user`. The request role `mwf_app` holds no privilege on that table; the auth middleware (`backend/src/middleware/auth.ts`) resolves the subject on every authenticated request through `mwf_auth`'s `app.resolve_user('clerk', sub)` (`AUTH_DATABASE_URL`; fast path, no Clerk API call) and then reads the `user` row by id as the app. On the first request for an unseen subject it fetches the Clerk user and creates the row and its identity in one call to `app.create_user` (also `mwf_auth`). Controllers downstream of the middleware (including `GET /auth/me`) assume the row already exists and only read from it. First-login rules (work-jv9y, ported by work-bp5m), enforced regardless of Clerk dashboard settings:
   - The row's email is the Clerk user's **primary** address (`primaryEmailAddressId`), and only if its `verification.status` is exactly `verified`, stored in canonical form (`canonicalEmail`; `user.email` is the canonical `email` domain and UNIQUE, so a case or whitespace variant is the same value). Otherwise the request is refused with **403 `EMAIL_NOT_VERIFIED`** and no row is created (there is no placeholder email).
   - `app.create_user` resolves a unique violation in exactly one way: the **same identity** was created by a concurrent first login, so it returns that user. If the email instead belongs to another account (with another identity, or none), it raises SQLSTATE **`MWF01`** (the holder's id as its DETAIL, for the log only; never the email) and the middleware answers **409 `ACCOUNT_LINK_CONFLICT`**; nothing is touched and a `warn` log `auth.identity_conflict` records `existingUserId` and `incomingClerkUserId` (no email or name). If the holder vanished in between (a tombstone frees its address), the insert is retried once; a second collision with no holder (for example the subject's identity kept on a hand-scrubbed tombstone, `user_identity_pkey`) is not that case: the unique violation is rethrown and answered as a plain **409 `CONFLICT`** with `details.constraint` (work-k5fk.13; `auth.target.test.ts`), never `ACCOUNT_LINK_CONFLICT`.
   - A verified email the database's `email` domain refuses (its length, format or shape CHECKs: `23514`, or `23502`) is **403 `EMAIL_NOT_ACCEPTED`**; no row is created and a `warn` log `auth.email_not_accepted` records `incomingClerkUserId`, the SQLSTATE and the constraint's name (no email). Mobile shows its account-problem screen (work-k5fk.34, platform L3). Re-linking such an account (e.g. a returning user who recreated their Clerk account) is a manual support action (runbook: work-e6z9). Owner decisions: the 409 revealing that the address has an account is acceptable (the caller has proven ownership of it), and `auth.identity_conflict` stays at `warn` (not Sentry).
   - No request can write an email or attach an identity: `mwf_app` has no INSERT on `user` and UPDATE only on its names (`first_name`, `last_name`, `updated_at`). Account deletion deletes the user's identities with the tombstone (`app.anonymize_user_account`), so a later sign-in with the same subject is a new first login.
4) **Token characteristics**: Tokens are Clerk session JWTs; no backend refresh endpoint is needed. Expiration/rotation is managed by Clerk.

The only backend-issued tokens are for Ably (`/auth/ably-token`) which require a valid Clerk session token on the request.

## Register / Login

Handled entirely by Clerk in the mobile app. The backend does **not** implement `/auth/register` or `/auth/login`. Use Clerk’s SDK UI/components or custom flows in Expo; send Clerk session tokens to the backend.

For invitation acceptance, the app should pass `invitationId` to Clerk’s sign-up flow, then call `/sessions/:id/compact/sign` after auth.

## Logout

Handled by Clerk SDK on the client (ends session + clears tokens). No backend endpoint required.

## Get Current User

Get the authenticated user's profile.

```
GET /api/v1/auth/me
```

### Response

```typescript
interface GetMeResponse {
  user: UserDTO;
  activeSessions: number;
  pushNotificationsEnabled: boolean;
}
```

`GET /auth/me`:
- Trusts the Clerk middleware for auth context and the middleware-provisioned local user row.
- Returns the current user profile plus `activeSessions` (count of sessions in `ACTIVE`, `WAITING`, or `PAUSED` state) and `pushNotificationsEnabled` (true iff a non-null `pushToken` is stored).

---

## Update Profile

Update user profile information.

```
PATCH /api/v1/auth/me
```

### Request Body

```typescript
interface UpdateProfileRequest {
  name?: string;       // deprecated single-field form
  firstName?: string;
  lastName?: string;
}
```

### Response

```typescript
interface UpdateProfileResponse {
  user: UserDTO;
}
```

---

## Update Push Token

Register device for push notifications.

```
POST /api/v1/auth/push-token
```

### Request Body

```typescript
interface UpdatePushTokenRequest {
  pushToken: string;  // Expo push token
  platform: 'ios' | 'android';
}
```

### Response

```typescript
interface UpdatePushTokenResponse {
  registered: boolean;
}
```

A push token names one install, so it belongs to one account: registering it takes it from any other account that
held it (`app.claim_push_token`; M17, work-vvcv). The account last signed in on a phone gets that phone's pushes.
Registering the same token again keeps its holder and records the new sign-in and `last_seen_at`.

**Bound to the sign-in (owner decision 2026-12-14, work-vvcv).** Registration records the Clerk session id (`sid`)
of the verified token that made the request, from the server's request context, never from the body, and stamps
`last_seen_at`. Before each push the server uses a token only if:

- `last_seen_at` is within 90 days (`PUSH_TOKEN_MAX_AGE_DAYS`, `backend/src/services/push-session-gate.ts`), and
- Clerk still reports that sign-in as `active` (`clerkClient.sessions.getSession`, answer cached 5 minutes). A
  lookup that has not answered within 2 seconds (`CLERK_LOOKUP_TIMEOUT_MS`) is a failed lookup (next paragraph).

A sign-in Clerk reports as ended (ended, expired, removed, revoked, replaced, abandoned, or not found) gets no push,
and its token is cleared, in one statement that matches the token and that sign-in id (AR2-6): if the owner signed in
again on the phone and re-registered the token meanwhile, the row now holds the new sign-in and is left alone. A `pending` sign-in gets no push and keeps its token. If Clerk cannot be reached, an answer
up to 1 hour old is used; with none, nothing is sent, and the server logs only a count. A token registered without a
sign-in id (before this change, or by the e2e bypass) is used only under the e2e bypass. The app re-registers its
token on each sign-in, which refreshes both.

A push never holds the response of the request that caused it (AR2-7): `notifyPartner`,
`notifyPartnerWithFallback` (`backend/src/services/realtime.ts`) and `deliverAddressedInvitation`
(`invitation-delivery.ts`) publish their realtime event, then start the push without awaiting it. The one exception
is the internal test push (`POST /auth/test-push-notification`, one allow-listed account), which waits 10 seconds by
design and answers with the send's result.

## Unregister Push Token

```
DELETE /api/v1/auth/push-token
```

Body (optional): `{ pushToken: string }` — this install's token. With it, that token is cleared from the caller's
devices; without it, every token of the caller is cleared (the older single-token sign-out). Only the caller's own
rows: a token another account has registered since is theirs and stays. Response: `{ registered: false }` (always).
Clearing goes through `app.release_push_tokens`; `mwf_app` has no write grant on the token columns (AR1-13). A body
value that is not a well-formed token clears nothing.
Call it before signing out, so the signed-out account stops receiving pushes on this phone.

---

## Ably Token

Get an Ably token for real-time connections.

```
GET /api/v1/auth/ably-token
```

### Response

```typescript
interface AblyTokenResponse {
  tokenRequest: {
    keyName: string;
    ttl: number;
    timestamp: number;
    capability: string;
    clientId: string;
    nonce: string;
    mac: string;
  };
}
```

### Capability Scoping

Token capability always includes a private notification channel for the user. Session channels are added for each session the user participates in with status `CREATED`, `INVITED`, `ACTIVE`, `WAITING`, or `PAUSED` (so partners can subscribe before the session is accepted):

```json
{
  "meetwithoutfear:user:<userId>": ["subscribe"],
  "meetwithoutfear:session:sess_abc123": ["subscribe"],
  "meetwithoutfear:presence:sess_abc123": ["subscribe", "presence"],
  "meetwithoutfear:typing:sess_abc123": ["subscribe", "publish"]
}
```

Users with no relevant sessions still receive a valid token scoped to just the user notification channel.

---

## Other `/auth` endpoints

Not fully documented above; see `backend/src/routes/auth.ts` for the complete list:

- `PATCH /api/v1/auth/biometric` — update biometric preference (iOS Touch ID / Face ID opt-in stored server-side for cross-device consistency). When enabling, the server stamps `biometricEnrolledAt = new Date()`; when disabling, it clears it to `null`.
- `PATCH /api/v1/auth/me/mood` — set the user's default mood intensity.
- `GET` / `PUT /api/v1/auth/me/memory-preferences` — read / replace the memory-detection preferences (retention and surfacing toggles).
- `GET` / `PATCH /api/v1/auth/me/notification-preferences` — read / partially update push-notification categories.
- `GET` / `PATCH /api/v1/auth/me/privacy-preferences` — read / partially update privacy preferences. The response shape is `PrivacyPreferencesDTO`:

  ```typescript
  interface PrivacyPreferencesDTO {
    showActivityStatus: boolean;     // show online/activity status to partner
    allowSessionInvites: boolean;    // allow others to start invited sessions
    analyticsOptOut: boolean;        // opt out of anonymous Mixpanel analytics
  }
  ```

  `PATCH` accepts any subset of these fields; unset fields are merged from the current value. `analyticsOptOut: true` causes the mobile `MixpanelInitializer` to immediately suppress all analytics calls (track, identify, alias, setUserProperties) for that session.

- `DELETE /api/v1/auth/me` — account deletion. Abandons active sessions, anonymizes historical messages/empathy records, and queues Clerk account deletion.

---

## Security Considerations

### Rate Limiting

Rate limiting for authentication endpoints (login, register, password reset) is handled by **Clerk**. The backend only rate-limits its own endpoints:

| Endpoint | Limit |
|----------|-------|
| `/auth/ably-token` | 10 per minute per user |
| `/auth/me` | 30 per minute per user |
| `/auth/push-token` | 5 per minute per user |

### Token Storage (Mobile)

Clerk manages session tokens automatically. For best security:

- Use Clerk's secure token storage (handles platform-specific secure storage)
- Access tokens are managed in memory by Clerk SDK
- Never manually store tokens in AsyncStorage
- Ably tokens can be stored in memory (short-lived, ~60 min TTL)

---

## Related Documentation

- [Realtime Integration](./realtime.md) - Ably token usage
- [Sessions API](./sessions.md) - Authenticated session access

---

[Back to API Index](./index.md) | [Back to Backend](../index.md)
