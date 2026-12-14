---
title: Security Architecture
sidebar_position: 1
description: Security implementation for Meet Without Fear, focusing on privacy isolation and consent enforcement.
slug: /backend/security
---
# Security Architecture

Security implementation for Meet Without Fear, focusing on privacy isolation and consent enforcement.

## Documentation

### [Database Row-Level Security](./rls-policies.md)
Current PostgreSQL RLS status and requirements for future enforcement. RLS is not active runtime protection today.

### Access Control
API-level authorization and role-based access (user vs admin vs AI acting-on-behalf)

### Encryption
AWS Lightsail disks and S3 backups use encryption at rest. Public API traffic uses HTTPS; operator and bot database traffic uses SSH tunnels. API-to-PostgreSQL traffic stays on a private Docker network on the same host, without database TLS. Field-level AES-256-GCM encryption (one `FIELD_ENCRYPTION_KEY`) for every column the target schema marks encrypted — message content, drafts, needs and their shared text, empathy statements, reconciler output, proposals and agreements, follow-ups, reflections, AI memory, wellbeing documents — via a Prisma client extension (model operations, nested writes and included relations) and a raw-SQL helper (`encryptColumnValue` / `decryptRawRows`) that reads the same map. The map records each column's key class under the writer-principal rule (participant / session / user / per-row), the prerequisite for Phase 3's per-key envelopes (W13); see `backend/src/lib/prisma-encryption-middleware.ts` and the share-moment hook in `backend/src/lib/share-moments.ts`. A random-IV cipher cannot be filtered in SQL, and no digest of a plaintext is stored to work around that (work-fdc1 dropped `message.content_hash`, an unsalted SHA-256 of every message that let anyone with SELECT or a backup confirm a guessed message, and that outlived a crypto-shred): the two once-only facilitator lines dedupe on a closed enum key (`message.dedupe_key`, unique per conversation, refused on human rows by a CHECK), the memory duplicate check compares plaintext in the app, and the ops dashboard does not search reflection titles while a key is set.

### Audit Logging
Consent decisions and retrieval attempts recorded for review

## Core Security Principles

| Principle | Implementation |
|-----------|----------------|
| Privacy by default | UserVessel data isolated by app-layer user/session filters |
| Consent at query time | Every SharedVessel query checks `consentActive` |
| Defense in depth | Auth middleware + app-layer authorization + consent/retrieval contracts |
| Audit everything | All consent decisions logged |
| Minimal privilege | AI receives only stage-appropriate context |

## MVP Decisions

- **Stage enforcement source of truth**: App-layer retrieval contracts + StageProgress gates.
- **Consent scope**: All consent records are tied to a session + targetId + targetType; revocation must cascade to SharedVessel content (set `consentActive=false`) and mark dependent outputs stale.
- **Admin access**: Only for global library curation; no access to user vessels. Admin queries must keep explicit user/session/relationship filters.
- **Encryption**: HTTPS at the API edge, SSH for remote database access, and AWS disk/S3 encryption at rest. Local API-to-database traffic stays on the host Docker network without TLS. Hash push tokens and avoid storing secrets in user rows. Application-level field encryption (AES-256-GCM) auto-encrypts sensitive fields on write and auto-decrypts on read. `FIELD_ENCRYPTION_KEY` is optional during the pre-launch test phase — when unset, sensitive fields are stored as plaintext and the server logs a warning. Set `REQUIRE_FIELD_ENCRYPTION=true` (alongside the key) to re-enable fail-fast enforcement before public launch. In dev/test the key is always optional and values pass through unchanged.
- **Audit log**: Log every share route's consent, every `/consent/revoke`, and every retrieval contract rejection.

---

[Back to Backend](../index.md)
