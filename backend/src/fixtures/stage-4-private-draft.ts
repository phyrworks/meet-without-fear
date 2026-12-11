import { E2EFixture } from './types';

/**
 * The text Ada's mocked Stage 4 turn drafts. The e2e spec reads it to find the draft in the panels; it appears in no
 * other fixture.
 */
export const STAGE4_PRIVATE_DRAFT_TEXT = 'Take a ten-minute walk together after dinner on weekdays';

/** One Stage 4 turn whose typed block ADDs a shared-kind proposal: a private draft of the speaker (H3, work-3q76). */
const draftTurn = `<thinking>
Mode: REPAIR
Strategy: Capture the idea as the speaker's draft
</thinking>
<stage4_proposals>[{"action":"ADD","classification":"PROPOSAL","kind":"SHARED_PROPOSAL","description":"${STAGE4_PRIVATE_DRAFT_TEXT}","needsAddressed":[]}]</stage4_proposals>
That sounds like a small, concrete thing to try. I saved it as a draft in your panel.`;

/**
 * Stage 4 private drafts (two-browser-stage-4-private-draft.spec.ts). The mocked response is chosen by the speaker's
 * turn count, which depends on the seeded scenario's messages, so every index answers with the same draft turn.
 */
export const stage4PrivateDraft: E2EFixture = {
  name: 'Stage 4 Private Draft',
  description: 'A Stage 4 chat turn whose typed block drafts one shared-kind proposal, private to the speaker.',
  responses: Array.from({ length: 200 }, () => ({ ai: draftTurn })),
};
