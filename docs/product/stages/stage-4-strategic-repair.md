---
title: "Stage 4: Strategic Repair"
sidebar_position: 7
description: ":::tip See it in action <a href=\"/demo/features/follow-up.html\" onClick=\"window.location.href='/demo/features/follow-up.html'; return false;\">Try the Follow-..."
---
# Stage 4: Strategic Repair

:::tip See it in action
<a href="/demo/features/follow-up.html" onClick="window.location.href='/demo/features/follow-up.html'; return false;">Try the Follow-up Check-in demo</a> - Experience the post-agreement check-in that ensures accountability.
:::

## Purpose

Move from understanding to action by designing small, reversible experiments that address identified needs.

## AI Goal

- Walk each user through one need at a time, starting with their own needs and then the partner's needs
- Show options in context with explicit source labels: current user, partner, or AI
- Help refine proposals to be small, reversible, time-bounded, and observable
- Let users mark willingness proposal by proposal without treating chat text as a stage-advancing command
- Ask whether each need feels sufficiently addressed, with covered/skipped state persisted per user
- Help each user draft options for needs that have no useful proposals, in their own private chat or a sub-chat; every draft stays private until its author shares it
- End with a quality review of candidate agreements and a default check-in about 10 days later

## Key Design: Focused Need Walkthrough

Stage 4 is a guided walkthrough, not a giant strategy dashboard. The app starts with the current user's first need, shows options for that need, records willingness, then asks whether that need feels covered.

Default order:
1. Current user's own needs
2. Partner needs relevant to the current user
3. Quality review
4. Close and summary

Each option carries quiet source metadata:
- **You suggested**: originated from the current user's side
- **Partner suggested**: originated from the partner's side
- **AI suggested**: an older AI-generated option with no author (the suggestion endpoint is retired)

### Private until shared

Every proposal, of either kind, starts as a private draft of the user whose chat or sub-chat produced it. The partner cannot see a draft, and nothing the user writes in chat publishes one. The user shares a draft with **Share with partner**; from then on both see it, and both may refine its text. Only its author removes or restores it. A need covered only by the user's own unshared draft counts as addressed on that user's screen, never on the partner's. The AI may suggest closing without a shared agreement, but only the user's own confirmation closes the session.

## Flow

```mermaid
flowchart TD
    Enter[Enter Stage 4] --> OwnNeed[Own needs: one need at a time]
    OwnNeed --> Options[Review options grouped by source]
    Options --> Willing[Mark willing or not for me]
    Options --> Draft[Draft an option in chat: private]
    Willing --> Covered{Need feels covered?}
    Draft --> Share[Share with partner]
    Share --> Options
    Covered -->|Covered| NextOwn{More own needs?}
    Covered -->|Leave for later| NextOwn
    NextOwn -->|Yes| OwnNeed
    NextOwn -->|No| PartnerNeed[Partner needs: one need at a time]
    PartnerNeed --> Buckets[Review partner-only, shared, and prior suggestions]
    Buckets --> Continue{More partner needs?}
    Continue -->|Yes| PartnerNeed
    Continue -->|No| Quality[Review candidate agreements]
    Quality --> Close[Finish Stage 4]
    Close --> Summary[Agreements and 10-day check-in]
```

## Micro-Experiment Design

The AI helps users design experiments that are:

```mermaid
flowchart TB
    subgraph Good[Good Micro-Experiment]
        G1[Specific: One 15-min check-in per day]
        G2[Time-bounded: For the next week]
        G3[Reversible: Can adjust or stop]
        G4[Measurable: Did we do it? How did it feel?]
    end

    subgraph Bad[Too Big - Not a Micro-Experiment]
        B1[Vague: Communicate better]
        B2[Permanent: Always do X]
        B3[High stakes: Major life change]
        B4[Unmeasurable: Be more supportive]
    end
```

## Example Micro-Experiments

| Need Addressed | Micro-Experiment |
|----------------|------------------|
| Connection | "We will have a 10-minute phone-free conversation at dinner for 5 days" |
| Recognition | "I will say one specific thing I appreciate each morning for a week" |
| Safety | "We will use a pause signal when conversations get heated and take 5 minutes" |
| Fairness | "We will alternate who chooses weekend activities for the next month" |

## When No Shared Agreement Exists

If there is no mutually willing shared proposal, Stage 4 can still close honestly. Individual commitments and named open needs are valid outcomes. The close record preserves individual commitments, open needs, and the 10-day check-in date where applicable.

## Wireframe: Strategic Repair Interface

### Focused Need View

```mermaid
flowchart TB
    subgraph Screen[Strategic Repair Screen]
        subgraph Header[Header]
            Logo[Meet Without Fear]
            Stage[Stage 4: Strategic Repair]
            Status[Building your path forward]
        end

        subgraph Progress[Progress]
            Title1[Working toward agreements]
            Position[Your needs: 1 of 3]
        end

        subgraph Need[Current Need]
            NeedText[I need reliability around shared chores]
        end

        subgraph Options[Options]
            Mine[Options you suggested]
            Partner[Options Sam suggested]
            AI[AI-suggested options]
        end

        subgraph Actions[Actions]
            More[Try one more option]
            Later[Leave for later]
            Covered[This need feels covered]
        end
    end
```

### Quality Review View

```mermaid
flowchart TB
    subgraph Screen[Review Agreements]
        Agreement[Candidate agreement card]
        Warning[Warning if vague or hard to check]
        CheckIn[Default check-in: 10 days]
        Finish[Finish Stage 4]
    end
```

**Key visual elements:**
- The main surface shows one need at a time
- A compact "View all" review list shows own and partner needs with statuses
- Source labels are visible but quiet
- Weak agreement warnings are visible and non-blocking
- The follow-up/check-in date defaults to about 10 days

## Success Criteria

Users leave with one or more mutually willing micro-experiments, individual commitments, or a clearly named no-shared-agreement outcome. The result includes a checkable summary and a 10-day follow-up date.

## Agreement Documentation

When users agree, the AI documents:

```
MICRO-EXPERIMENT AGREEMENT
--------------------------
Participants: [User A], [User B]
Date agreed: [Date]

Experiment: [Specific description]
Duration: [Time period]
Success measure: [How to know if it worked]

Check-in scheduled: [Date/time if applicable]
```

## Failure Paths

| Scenario | AI Response |
|----------|-------------|
| No proposals generated | AI helps the user draft options for their needs in their own chat; each stays private until they share it |
| Repeated rejection | Explore what would work; may need to return to what matters |
| Proposals too ambitious | Help scope down; emphasize "small and reversible" |
| One party uncooperative | Acknowledge difficulty; explore barriers |

## Follow-Up Support

If users schedule a check-in:

```mermaid
flowchart TD
    Experiment[Experiment period] --> CheckIn[Scheduled check-in]

    CheckIn --> Review[Review how it went]
    Review --> Result{Outcome}

    Result -->|Worked well| Celebrate[Celebrate progress]
    Celebrate --> Expand{Expand or continue?}
    Expand -->|Expand| NewExperiment[Design new experiment]
    Expand -->|Continue| Maintain[Keep current experiment]

    Result -->|Partially worked| Adjust[Discuss adjustments]
    Adjust --> Modify[Modify experiment]
    Modify --> TryAgain[Try again]

    Result -->|Did not work| Learn[Learn from it]
    Learn --> Understand[Understand barriers]
    Understand --> NewApproach[Try different approach]
    NewApproach --> NewExperiment
```

## Data Captured

- Proposals made
- Negotiation history
- Agreed experiments
- Follow-up schedules
- Check-in outcomes (if applicable)

---

## Related Documents

- [Previous: Stage 3 - What Matters](./stage-3-what-matters.md)
- [User Journey](../overview/user-journey.md)
- [System Guardrails](../mechanisms/guardrails.md)

### Backend Implementation

- [Stage 4 API](../backend/api/stage-4.md) - Strategy and agreement endpoints
- [Stage 4 Prompt](../backend/prompts/stage-4-repair.md) - Strategic repair prompt template
- [Retrieval Contracts](../backend/state-machine/retrieval-contracts.md#stage-4-strategic-repair)
- [Global Library Schema](../backend/data-model/prisma-schema.md#global-library-stage-4-suggestions)

---

[Back to Stages](./index.md) | [Back to Plans](../index.md)
