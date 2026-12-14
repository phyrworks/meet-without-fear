---
title: Data Model
sidebar_position: 2
description: Database design implementing the Vessel Architecture with PostgreSQL.
slug: /backend/data-model
---
# Data Model

Database design implementing the [Vessel Architecture](../../privacy/vessel-model.md) with PostgreSQL. The schema has no `vector` column and pgvector is not required: semantic search is off until it is rebuilt.

## Documents

### [Product Journey and Data Flow](./database-redesign-user-flow.md)
Two private AI conversations, consented sharing, and asynchronous reconciler results: the product journey and visibility boundaries for database and API redesign.

### [jsonb documents — shapes and validation](./jsonb-shapes-2026-11.md)
Every jsonb column of the target shape: its writer, its actual shape, and the envelope CHECK / JSON-schema trigger / typeof CHECK that validates it.

### [Data migrations after the baseline](./data-migrations.md)
How a migration that reads or rewrites rows gets past FORCE ROW LEVEL SECURITY: a `migration_*` policy for the deploying role, created and dropped inside the migration's one transaction (work-k5fk.10.31).

### [Prisma Schema](./prisma-schema.md)
Complete database schema: stage/session tables, consent semantics, Inner Work subsystem, Fact-Ledger memory architecture, Reconciler models, and Needs / People catalogs.

## Quick Reference: Vessel tables

The Vessel Architecture is realized in two Prisma tables plus a synthesis-state concept:

| Concept | Table(s) | Storage Strategy | Access Pattern |
|---------|----------|-----------------|----------------|
| User Vessel | `UserVessel` (+ `notableFacts`, message/session embeddings) | SQL (no embeddings: semantic search is off) | User + AI only |
| Shared Vessel | `SharedVessel` (linked 1:1 to `Session`) | SQL | Both users + AI |
| AI Synthesis | `StageProgress.isSynthesisDirty` / `synthesisLastUpdated` + regenerated on demand | Ephemeral (no dedicated table) | AI only |

`Session.topicFrame` stores the AI-generated Stage 0 invite topic anchor, and `Session.topicFrameConfirmedAt` marks when the inviter finalized that anchor before sharing the invite.

## Related subsystems

The full Prisma schema also covers subsystems that aren't strictly part of the vessel model but share the same database:

- **Inner Work**: `InnerWorkSession`, `InnerWorkMessage`, `MeditationSession`, `MeditationStats`, `MeditationFavorite`, `GratitudeEntry`.
- **Fact-Ledger / memory**: `User.globalFacts`, `UserVessel.notableFacts`, session-level embeddings, `UserMemory` for cross-session AI context.
- **Reconciler + Stage 2 feedback**: `ReconcilerResult`, `ReconcilerShareOffer` (alignment scores, gap summaries, share-suggestion state), plus `ValidationFeedbackDraft` for Feedback Coach drafts before validation feedback is sent.
- **Privacy preferences**: stored as a JSON field on the `User` model (`privacyPreferences`). Shape is `PrivacyPreferencesDTO` (`showActivityStatus`, `allowSessionInvites`, `analyticsOptOut`). The `analyticsOptOut` field was added in the analytics opt-out fix — existing rows default to `false` (opted-in) via `DEFAULT_PRIVACY_PREFERENCES`.
- **Needs + people catalogs**: `Need` (19 core human needs), `NeedScore`, `Person`, `PersonMention`.

## Dual-Layer Data Strategy

```mermaid
flowchart TB
    subgraph "Binary Decisions - SQL"
        CONSENT[Consent records]
        GATES[Stage gates]
        AGREEMENTS[Agreements]
        STATE[Session state]
    end

    subgraph "Nuanced Decisions - Vectors"
        SIMILAR[Similar past moments]
        EMOTION[Emotional patterns]
        NEED[Need clustering]
    end
```

[Back to Backend](../index.md)
