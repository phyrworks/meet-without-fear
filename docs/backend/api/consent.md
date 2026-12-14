---
title: Consent API
sidebar_position: 9
description: Endpoints for the Consensual Bridge mechanism - controlling what data is shared with partner.
slug: /backend/api/consent
---
# Consent API

Endpoints for the Consensual Bridge mechanism - controlling what data is shared with partner.

## Core Principle

> Nothing moves from UserVessel to SharedVessel without explicit consent.

See [Consensual Bridge Mechanism](../../mechanisms/consensual-bridge.md) for the full design.

---

## How consent is recorded

There is no route that decides a pending consent request (`POST /consent/decide` was removed, AR2-9, work-vvcv).
Each consent row is written already decided, in the same request as the share it covers, by the route that shares:

| What is shared | Route | Writer |
|---|---|---|
| A need (Stage 3) | `POST /sessions/:id/needs/consent` | `services/needs-share.ts` `shareNeeds`, then `app.need_share` |
| An empathy statement (Stage 2) | the empathy share routes | `services/empathy-store.ts` |
| Context for the partner (share offer) | `POST /sessions/:id/reconciler/refinement/finalize`, the share-offer routes | `services/reconciler/sharing.ts` |
| A review of the partner's empathy | the Stage 2 validation route | `controllers/stage2.ts` |

The consent routes below read the caller's own rows and revoke a grant.

---

## Get Pending Consent Requests

Get the caller's undecided consent requests. Nothing in the server creates one today, so the list is empty.

```
GET /api/v1/sessions/:id/consent/pending
```

### Response

```typescript
interface GetPendingConsentsResponse {
  pendingRequests: ConsentRequestDTO[];
}

interface ConsentRequestDTO {
  id: string;
  contentType: ConsentContentType;  // mapped from the DB column `targetType`
  contentDescription: string;

  // Preview of what partner would see
  transformedPreview: string;

  // Reference to original content
  originalContentId: string;
  originalContentSummary: string;
}

enum ConsentContentType {
  IDENTIFIED_NEED = 'IDENTIFIED_NEED',
  EVENT_SUMMARY = 'EVENT_SUMMARY',
  EMOTIONAL_PATTERN = 'EMOTIONAL_PATTERN',
  BOUNDARY = 'BOUNDARY',
  EMPATHY_DRAFT = 'EMPATHY_DRAFT',
  EMPATHY_ATTEMPT = 'EMPATHY_ATTEMPT',
  STRATEGY_PROPOSAL = 'STRATEGY_PROPOSAL'
}
```

### Example Response

```json
{
  "success": true,
  "data": {
    "pendingRequests": [
      {
        "id": "consent_req_001",
        "contentType": "IDENTIFIED_NEED",
        "contentDescription": "Your need for recognition in household tasks",
        "transformedPreview": "Partner has identified a need to feel recognized for their contributions at home.",
        "originalContentId": "need_123",
        "originalContentSummary": "I need to feel like my efforts at home are seen and appreciated..."
      }
    ]
  }
}
```

---

## Revoke Consent

Revoke previously granted consent.

```
POST /api/v1/sessions/:id/consent/revoke
```

### Request Body

```typescript
interface RevokeConsentRequest {
  consentRecordId: string;
}
```

### Response

```typescript
interface RevokeConsentResponse {
  revoked: boolean;
  revokedAt: string;
  alreadyDelivered: boolean; // the target had already reached the partner; the revocation does not take it back
}
```

What a revocation stops depends on what has crossed already (APIB-4, FN-1):

- **Need**: the share is withdrawn (`app.need_revoke_share`); `alreadyDelivered: false`.
- **Empathy statement, before the reveal**: the database refuses the reveal (`app.empathy_set_status` needs the
  author's GRANTED consent on the direction). Both rounds stay READY; the reconciler's reveal check answers "not
  now". The partner gets `partner.consent_revoked` and keeps waiting. Consenting again
  (`POST /empathy/consent`) writes a new GRANTED row and the reveal proceeds.
- **Empathy statement, after the reveal**: recorded only; `alreadyDelivered: true`.
- **Share offer, accepted but not yet delivered**: `app.deliver_message` refuses the delivery. After delivery:
  `alreadyDelivered: true`.
- **Review feedback**: sent with its consent; `alreadyDelivered: true`.

### Side Effects

All database writes run inside a single `prisma.$transaction` — they either all succeed or all roll back:

1. `ConsentRecord.revokedAt` set to current timestamp
2. `ConsentedContent.consentActive` set to false
3. Partner is notified via `partner.consent_revoked` on the Ably session channel
4. Partner can no longer access this content
5. Content is **not deleted** - just marked inactive
6. Derived objects become stale (see Stale Data Handling below)

### Important Notes

- Revocation is **immediate** - partner loses access on next request
- Content already seen by partner cannot be "unseen"
- Revocation is recorded in audit trail

---

## Stale Data Handling

When consent is revoked, derived objects (CommonGround, Agreements) may reference now-inaccessible content. Meet Without Fear uses a **check-on-read** pattern, not background recomputation.

### Why Check-on-Read (Not Background Jobs)

| Approach | Pros | Cons |
|----------|------|------|
| **Background recomputation** | Data always fresh | Complex job infrastructure, race conditions, delayed consistency |
| **Check-on-read** | Simple, immediate, deterministic | Slight read-time overhead |

For Meet Without Fear, **deterministic retrieval** is critical (per [Retrieval Contracts](../state-machine/retrieval-contracts.md)). Check-on-read guarantees:
- Every read reflects current consent state
- No stale data window between revocation and job completion
- Simpler debugging and audit

### Implementation Pattern

**CommonGround Retrieval:**

```typescript
async function getCommonGround(sessionId: string): Promise<CommonGroundItem[]> {
  // Fetch all common ground candidates
  const candidates = await db.commonGround.findMany({
    where: { sessionId },
    include: {
      sourceNeedA: { include: { consentRecord: true } },
      sourceNeedB: { include: { consentRecord: true } },
    },
  });

  // Filter out items where underlying consent was revoked
  return candidates.filter(cg => {
    const aActive = cg.sourceNeedA?.consentRecord?.revokedAt === null;
    const bActive = cg.sourceNeedB?.consentRecord?.revokedAt === null;
    return aActive && bActive;
  });
}
```

**Agreement Stale Flag:**

Agreements are not filtered out (they represent historical decisions) but are flagged:

```typescript
interface AgreementDTO {
  id: string;
  description: string;
  agreedAt: string;
  status: 'ACTIVE' | 'COMPLETED' | 'ABANDONED';

  // Stale flag - computed on read
  hasStaleInputs: boolean;
  staleReason?: string;  // "Source strategy consent revoked"
}

async function getAgreement(agreementId: string): Promise<AgreementDTO> {
  const agreement = await db.agreement.findUnique({
    where: { id: agreementId },
    include: { sourceProposal: { include: { consentRecord: true } } },
  });

  const hasStaleInputs = agreement.sourceProposal?.consentRecord?.revokedAt !== null;

  return {
    ...agreement,
    hasStaleInputs,
    staleReason: hasStaleInputs ? 'Source strategy consent revoked' : undefined,
  };
}
```

### UI Treatment of Stale Data

| Object Type | Stale Behavior |
|-------------|----------------|
| **CommonGround** | Hidden from partner; excluded from Stage 4 inputs |
| **Agreement** | Shown with visual indicator; "(based on content no longer shared)" |
| **EmpathyAttempt** | Hidden from partner immediately |
| **StrategyProposal** | Hidden from pool; existing rankings preserved but flagged |

### Performance Consideration

The check-on-read pattern adds a JOIN per query. This is acceptable because:
- Session queries are low-volume (not high-traffic API)
- Consent tables are small (dozens of rows per session, not millions)
- Database indexes on `consentRecordId` and `revokedAt` make checks efficient

```sql
-- Ensure efficient consent checks
CREATE INDEX idx_consent_record_revoked ON "ConsentRecord" ("id", "revokedAt");
CREATE INDEX idx_consented_content_active ON "ConsentedContent" ("consentRecordId", "consentActive");
```

---

## Get Consent History

Get all consent decisions for a session.

```
GET /api/v1/sessions/:id/consent/history
```

### Response

```typescript
interface GetConsentHistoryResponse {
  records: ConsentRecordDTO[];
}
```

---

## Retrieval with Consent

When retrieving partner content, consent is verified:

```sql
SELECT cc."transformedContent"
FROM "ConsentedContent" cc
JOIN "ConsentRecord" cr ON cc."consentRecordId" = cr.id
WHERE cc."sharedVesselId" = $sharedVesselId
  AND cc."sourceUserId" = $partnerId
  AND cr.decision = 'GRANTED'
  AND cr."revokedAt" IS NULL
  AND cc."consentActive" = true;
```

See [Retrieval Contracts](../state-machine/retrieval-contracts.md#consent-verification).

---

## Related Documentation

- [Consensual Bridge Mechanism](../../mechanisms/consensual-bridge.md)
- [Stage 2 API](./stage-2.md) - Empathy exchange consent
- [Retrieval Contracts](../state-machine/retrieval-contracts.md)
- [Privacy Model](../../privacy/vessel-model.md)

---

[Back to API Index](./index.md) | [Back to Backend](../index.md)
