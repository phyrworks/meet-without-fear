/**
 * work-k5fk.39 F8: what the Stage 4 state tells the viewer about the PARTNER's choice rows — their decision, whether
 * a stance was replaced and why (changed / the proposal changed), and when they shared it. Never the rows' created_at,
 * replaced_at or note: from those a viewer could infer a private revision in between, and its timing.
 */

import { buildStage4StateFromView, type Stage4View } from '../stage4-state';
import type { ChoiceRow, ProposalRow } from '../stage4-store';

const T = (s: number) => new Date(Date.UTC(2026, 10, 28, 12, 0, s));
const ADA = 'ada';
const BOB = 'bob';

const proposal = (id: string): ProposalRow => ({
  id,
  sessionId: 's',
  createdByUserId: ADA,
  source: 'USER_SUBMITTED',
  kind: 'SHARED_PROPOSAL',
  status: 'ACTIVE',
  description: `Proposal ${id}`,
  duration: null,
  measureOfSuccess: null,
  unresolvedNeedLabels: [],
  removedAt: null,
  removedByUserId: null,
  // Shared by its creator at t=0 (H3: a proposal both see is one its creator shared).
  sharedAt: T(0),
  substanceVersion: 1,
  createdAt: T(0),
  updatedAt: T(0),
  needIds: [],
});

const choice = (over: Partial<ChoiceRow> & Pick<ChoiceRow, 'id' | 'proposalId' | 'userId'>): ChoiceRow => ({
  decision: 'WILLING',
  note: null,
  sharedAt: null,
  replacedAt: null,
  replacedReason: null,
  createdAt: T(1),
  updatedAt: T(1),
  ...over,
});

/** Ada's view: both shared once; Bob has a current shared stance on p1 and an earlier shared one on p2 he replaced. */
function view(): Stage4View {
  const history: ChoiceRow[] = [
    choice({ id: 'a1', proposalId: 'p1', userId: ADA, sharedAt: T(2), note: 'ADA_OWN_NOTE' }),
    choice({ id: 'a2', proposalId: 'p2', userId: ADA, sharedAt: T(2) }),
    choice({
      id: 'b1',
      proposalId: 'p1',
      userId: BOB,
      note: 'BOB_SHARED_NOTE',
      sharedAt: T(3),
      createdAt: T(11),
      updatedAt: T(13),
    }),
    choice({
      id: 'b2',
      proposalId: 'p2',
      userId: BOB,
      note: 'BOB_EARLIER_NOTE',
      sharedAt: T(3),
      createdAt: T(12),
      updatedAt: T(14),
      replacedAt: T(37),
      replacedReason: 'REVISED',
    }),
  ];
  const choices = history.filter(c => c.replacedAt === null);
  return {
    me: ADA,
    partner: BOB,
    proposals: [proposal('p1'), proposal('p2')],
    choices,
    history,
    needs: [],
    rows: [],
    dispositions: [],
    closure: null,
    items: { agreementIds: [], individualCommitmentIds: [], openNeedIds: [] },
    agreements: [],
    followUps: [],
    myShared: true,
    partnerShared: true,
    myStatus: 'SUBMITTED',
    partnerStatus: 'REVISING',
    myCleared: new Set(),
    partnerRevising: new Set(['p2']),
  };
}

describe("the partner's choice rows in the Stage 4 state (work-k5fk.39 F8)", () => {
  const state = buildStage4StateFromView(view());
  const json = JSON.stringify(state);

  it('partnerSelections carry decision and share time only', () => {
    expect(state.partnerSelections).toEqual([{ proposalId: 'p1', decision: 'WILLING', sharedAt: T(3).toISOString() }]);
  });

  it('an earlier partner stance says what it was, that it changed, and when it was shared — not when it was replaced', () => {
    const card = state.inventory.sharedProposals.find(p => p.id === 'p2')!;
    expect(card.partnerEarlierDecision).toEqual({
      decision: 'WILLING',
      reason: 'REVISED',
      sharedAt: T(3).toISOString(),
    });
  });

  it("no partner row's created_at, updated_at, replaced_at or note reaches the viewer", () => {
    for (const s of [11, 12, 13, 14, 37]) expect(json).not.toContain(T(s).toISOString());
    expect(json).not.toContain('BOB_SHARED_NOTE');
    expect(json).not.toContain('BOB_EARLIER_NOTE');
    // the viewer's own rows keep their full selection DTO
    expect(state.mySelections.find(s => s.proposalId === 'p1')).toMatchObject({ note: 'ADA_OWN_NOTE' });
  });
});
