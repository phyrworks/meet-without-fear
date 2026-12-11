/**
 * The chat surface's Stage 4 prompt (H3, work-3q76): drafts are the viewer's alone, so the prompt never counts them as
 * "on the table" and asks stances on shared proposals only.
 */
import {
  GetStage4StateResponse,
  ProposalCardDTO,
  Stage4Phase,
  Stage4ProposalKind,
  Stage4ProposalStatus,
  Stage4SelectionDecision,
} from '@meet-without-fear/shared';
import { stage4ReviewPrompt } from '../reviewPrompt';

const card = (over: Partial<ProposalCardDTO>): ProposalCardDTO => ({
  id: 'p',
  kind: Stage4ProposalKind.SHARED_PROPOSAL,
  description: 'x',
  sourceLabel: 'YOU',
  isShared: true,
  needsAddressed: [],
  duration: null,
  measureOfSuccess: null,
  status: Stage4ProposalStatus.ACTIVE,
  ...over,
});

const state = (shared: ProposalCardDTO[], over: Partial<GetStage4StateResponse> = {}): GetStage4StateResponse =>
  ({
    phase: Stage4Phase.SELECTION,
    inventory: { sharedProposals: shared, individualCommitments: [], unaddressedNeeds: [], removedProposalCount: 0, updatedAt: '' },
    coverageAudit: { covered: [], partial: [], open: [], updatedAt: null },
    mySelections: [],
    partnerSelections: [],
    mySelectionStatus: 'NOT_STARTED',
    partnerSelectionStatus: 'NOT_STARTED',
    outcome: null,
    tendingPreview: null,
    ...over,
  }) as GetStage4StateResponse;

describe('stage4ReviewPrompt', () => {
  it('calls drafts drafts only you can see, never proposals on the table', () => {
    const prompt = stage4ReviewPrompt(state([card({ id: 'a', isShared: false }), card({ id: 'b', isShared: false })]), 'Eve');
    expect(prompt).toEqual({
      title: '2 drafts only you can see',
      subtitle: 'Share one with Eve when it is ready.',
      label: 'Review',
    });
  });

  it('asks a stance on shared proposals only: a draft without one does not hold back sharing', () => {
    const prompt = stage4ReviewPrompt(
      state([card({ id: 'a', myDecision: Stage4SelectionDecision.WILLING }), card({ id: 'b', isShared: false })]),
      'Eve'
    );
    expect(prompt.title).toBe('Ready to share your stances');
  });

  it('counts what is left to choose on without saying it is on the table', () => {
    const prompt = stage4ReviewPrompt(state([card({ id: 'a' }), card({ id: 'b', isShared: false })]), 'Eve');
    expect(prompt.title).toBe('1 shared proposal to review');
    expect(prompt.subtitle).toBe('Take a stance on each shared proposal when you’re ready.');
    expect(JSON.stringify(prompt)).not.toMatch(/on the table/);
  });
});
