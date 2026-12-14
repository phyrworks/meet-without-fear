---
title: Meet Without Fear Documentation
sidebar_position: 1
description: Start here to find what you need.
created: 2026-03-11
updated: 2026-12-14
status: living
---
# Meet Without Fear Documentation

Start here to find what you need.

## Quick Navigation

### For understanding the product
- [Product](product/concept.md) -- Concept, philosophy, information architecture, user journey
- [Product: Stages](product/stages/index.md) -- The 5 conversation stages
- [Product: Mechanisms](product/mechanisms/index.md) -- Emotional barometer, guardrails, mirror intervention, consensual bridge
- [Product: Inner Work](product/inner-work/index.md) -- Gratitude, meditation, needs assessment, people tracking
- [Product: Privacy](product/privacy/index.md) -- Vessel model and privacy principles

### For understanding the codebase
- [Architecture](architecture/index.md) -- System architecture, tech stack, conventions, integrations, testing patterns
- [Backend](backend/index.md) -- Prompting architecture, caching strategy, reconciler flow
- [Backend: API](backend/api/index.md) -- Endpoint specs by stage and feature
- [Backend: Prompts](backend/prompts/index.md) -- AI prompt templates per stage
- [Mobile: Wireframes](mobile/wireframes/index.md) -- UI specs for each screen
- [Diagrams](diagrams/index.md) -- State diagrams, user flow diagrams

### For working on the codebase
- [Upstream: alpha guide](upstream/alpha-guide.md) -- What the rebuilt data layer changes for users and clients, how to run and review it, what is not done; plus the [pull-request description](upstream/pr-description.md)
- [E2E Testing](e2e-testing/index.md) -- Test architecture and audit results
- [Deployment](deployment/index.md) -- Deployment strategies and distribution options
- [Infrastructure](infrastructure/index.md) -- Slam bot, EC2, Render, Vercel setup
- [Processes](processes/multi-agent-workflow.md) -- Multi-agent issue execution and handoff workflow

### For planning work
- `.planning/` -- Active planning directory (not in docs/). Documents have varying ages and may be stale; check file dates and cross-reference with current code before relying on them.
  - `.planning/codebase/` -- Codebase reference docs (architecture, stack, conventions)
  - `.planning/research/` -- Research and analysis documents
  - `.planning/designs/` -- Active design work
  - `.planning/phases/` -- Completed phase execution records

### For historical reference
- [Archive](archive/index.md) -- Completed plans, old specs, implementation records, one-time reports

## Key Entry Points by Task

| Task | Start here |
|------|------------|
| Understand the product | [Product: Concept](product/concept.md) then [Stages](product/stages/index.md) |
| Backend changes | [Backend](backend/index.md) then [Architecture](architecture/backend-overview.md) |
| Mobile changes | [Architecture](architecture/structure.md) then `CLAUDE.md` State Management section |
| Database changes | [Architecture](architecture/backend-overview.md) then `backend/prisma/schema.prisma` |
| AI/Prompt changes | [Backend: Prompting](backend/prompting-architecture.md) then [Prompt Caching](backend/prompt-caching.md) |
| Reconciler changes | [Backend: Reconciler](backend/reconciler-flow.md) then [Diagrams](diagrams/reconciler-paths.md) |
| Write tests | [Architecture: Testing](architecture/testing.md) then [E2E Testing](e2e-testing/architecture.md) |
| Add integrations | [Architecture: Integrations](architecture/integrations.md) |
| Deploy/release | [Deployment](deployment/index.md) |
| Stage 2B / Redesign | `.planning/BACKEND_ARCHITECTURE_PROPOSAL.md` and `.planning/designs/SHARE-REDESIGN.md` |
| Stage 3 work | `.planning/STAGE3_INTEGRATION_PLAN.md` |
