/**
 * Stage 4 proposals are private until their creator shares them (H3, work-3q76).
 *
 * Alice's chat turn, answered by the mocked AI fixture `stage-4-private-draft`, drafts a shared-kind proposal. Bob's
 * panel does not change. Alice taps "Share with Bob" on the draft's card; Bob then sees it.
 *
 * The chat turn goes through the streaming endpoint with Alice's fixture header: in the review phase the app hides the
 * chat input, and the walkthrough panel shows only the current need's options. Each user skips their own needs
 * walkthrough first (a private, per-user state) so the drawer lists every proposal. The hermetic servers run without
 * Ably, so Bob reads his state again by reloading.
 */

import { test, expect, APIRequestContext, Page } from '@playwright/test';
import {
  cleanupE2EData,
  createUserContext,
  getE2EHeaders,
  handleMoodCheck,
  navigateToSession,
  SessionBuilder,
} from '../helpers';

const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000';
const APP_BASE_URL = process.env.APP_BASE_URL || 'http://localhost:8082';
const FIXTURE_ID = 'stage-4-private-draft';
// The fixture's draft text (backend/src/fixtures/stage-4-private-draft.ts, STAGE4_PRIVATE_DRAFT_TEXT).
const DRAFT_TEXT = 'Take a ten-minute walk together after dinner on weekdays';

const users = {
  a: { email: 'stage4-draft-a@e2e.test', name: 'Alice' },
  b: { email: 'stage4-draft-b@e2e.test', name: 'Bob' },
};

function apiFor(request: APIRequestContext, email: string, userId: string, fixtureId?: string) {
  const headers = getE2EHeaders(email, userId, fixtureId);
  return {
    get: (path: string) => request.get(`${API_BASE_URL}/api${path}`, { headers }),
    post: (path: string, data?: object) => request.post(`${API_BASE_URL}/api${path}`, { headers, data }),
  };
}

type Api = ReturnType<typeof apiFor>;

async function stage4(api: Api, sessionId: string): Promise<any> {
  const response = await api.get(`/sessions/${sessionId}/stage4`);
  expect(response.ok(), `GET stage4: ${response.status()}`).toBe(true);
  return ((await response.json()) as any).data;
}

/** Skip each need of the user's own walkthrough until the review phase: the drawer then lists every proposal. */
async function skipWalkthrough(api: Api, sessionId: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const { walkthrough } = await stage4(api, sessionId);
    if (!walkthrough?.currentNeed || !['MY_NEEDS', 'PARTNER_NEEDS'].includes(walkthrough.phase)) return;
    const response = await api.post(`/sessions/${sessionId}/stage4/walkthrough/needs/${walkthrough.currentNeed.id}`, {
      action: 'skip',
    });
    expect(response.ok(), `skip need: ${response.status()}`).toBe(true);
  }
  throw new Error('the needs walkthrough did not reach review');
}

/** Open the Stage 4 drawer from the chat surface and return its panel. */
async function openStage4Drawer(page: Page) {
  await handleMoodCheck(page, 3000);
  const open = page.getByTestId('stage4-review-button').or(page.getByTestId('stage4-open-button'));
  await expect(open.first()).toBeVisible({ timeout: 30000 });
  await open.first().click();
  const panel = page.getByTestId('stage4-redesign-panel');
  await expect(panel).toBeVisible({ timeout: 15000 });
  return panel;
}

test.describe('Stage 4: a proposal is private until its creator shares it (H3)', () => {
  test.beforeEach(async () => {
    await cleanupE2EData().catch(() => {});
  });

  test('Alice drafts through the AI, Bob sees nothing, Alice shares, Bob sees it', async ({ browser, request }) => {
    const setup = await new SessionBuilder(API_BASE_URL)
      .userA(users.a.email, users.a.name)
      .userB(users.b.email, users.b.name)
      .startingAt('STAGE4_REDESIGN_INVENTORY')
      .setup(request);
    const sessionId = setup.session.id;
    const aliceId = setup.userA.id;
    const bobId = setup.userB!.id;
    const alice = apiFor(request, users.a.email, aliceId, FIXTURE_ID);
    const bob = apiFor(request, users.b.email, bobId);

    await skipWalkthrough(alice, sessionId);
    await skipWalkthrough(bob, sessionId);

    const { page: pageA, context: contextA } = await createUserContext(browser, users.a.email, aliceId, FIXTURE_ID);
    const { page: pageB, context: contextB } = await createUserContext(browser, users.b.email, bobId);
    try {
      // Bob's panel before Alice's turn.
      await navigateToSession(pageB, APP_BASE_URL, sessionId, bobId, users.b.email);
      const bobPanelBefore = await openStage4Drawer(pageB);
      await expect(bobPanelBefore.getByText('Use a pause phrase when either person starts to shut down')).toBeVisible();
      const bobTextBefore = await bobPanelBefore.innerText();
      const bobStateBefore = await stage4(bob, sessionId);

      // Alice's chat turn: the mocked AI's typed block drafts the proposal.
      const turn = await alice.post(`/sessions/${sessionId}/messages/stream`, {
        content: 'Maybe we could walk together after dinner on weekdays.',
      });
      expect(turn.ok(), `chat turn: ${turn.status()}`).toBe(true);
      await turn.body();
      const aliceState = await stage4(alice, sessionId);
      const draft = aliceState.inventory.sharedProposals.find((p: any) => p.description === DRAFT_TEXT);
      expect(draft, 'the turn drafted the proposal for Alice').toMatchObject({
        isShared: false,
        canShare: true,
        canRemove: true,
        origin: 'AI_CAPTURED',
      });

      // Bob: nothing changed, in his state or on his screen.
      expect(await stage4(bob, sessionId)).toEqual(bobStateBefore);
      await pageB.reload();
      await pageB.waitForLoadState('domcontentloaded');
      const bobPanelAfterDraft = await openStage4Drawer(pageB);
      await expect(bobPanelAfterDraft.getByText('Use a pause phrase when either person starts to shut down')).toBeVisible();
      expect(await bobPanelAfterDraft.innerText()).toEqual(bobTextBefore);
      await expect(pageB.getByText(DRAFT_TEXT)).toHaveCount(0);

      // Alice sees her draft, marked as hers only, and shares it.
      await navigateToSession(pageA, APP_BASE_URL, sessionId, aliceId, users.a.email);
      const alicePanel = await openStage4Drawer(pageA);
      await expect(alicePanel.getByText(DRAFT_TEXT)).toBeVisible();
      await expect(pageA.getByTestId(`stage4-proposal-draft-${draft.id}`)).toContainText('Draft: only you can see this');
      const share = pageA.getByTestId(`stage4-proposal-share-${draft.id}`);
      await expect(share).toContainText('Share with Bob');
      await share.click();
      await expect(pageA.getByTestId(`stage4-proposal-shared-${draft.id}`)).toContainText('Shared with Bob');
      await expect(pageA.getByTestId(`stage4-proposal-share-${draft.id}`)).toHaveCount(0);

      // Bob now reads it: in his state, and on his screen.
      await expect
        .poll(async () =>
          (await stage4(bob, sessionId)).inventory.sharedProposals.find((p: any) => p.id === draft.id) ?? null
        )
        .toMatchObject({ description: DRAFT_TEXT, isShared: true, canShare: false, canRemove: false });
      const bobCard = (await stage4(bob, sessionId)).inventory.sharedProposals.find((p: any) => p.id === draft.id);
      expect(bobCard.origin).toBeUndefined();
      await pageB.reload();
      await pageB.waitForLoadState('domcontentloaded');
      const bobPanelAfterShare = await openStage4Drawer(pageB);
      await expect(bobPanelAfterShare.getByText(DRAFT_TEXT)).toBeVisible();
      await expect(pageB.getByTestId(`stage4-proposal-remove-${draft.id}`)).toHaveCount(0);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
