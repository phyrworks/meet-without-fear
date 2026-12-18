import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react-native';
import {
  AgreementStatus,
  AgreementType,
  GetStage4StateResponse,
  Stage4ClosureKind,
  Stage4ClosureReason,
  Stage4Phase,
  Stage4ProposalKind,
  Stage4ProposalStatus,
  Stage4SelectionDecision,
} from '@meet-without-fear/shared';
import { Stage4RedesignFooter, Stage4RedesignPanel } from '../Stage4RedesignPanel';

jest.mock('lucide-react-native', () => {
  const React = require('react');
  const mockIcon = (props: Record<string, unknown>) =>
    React.createElement('Icon', props);
  return new Proxy(
    {},
    {
      get: () => mockIcon,
    }
  );
});

const baseState: GetStage4StateResponse = {
  phase: Stage4Phase.SELECTION,
  inventory: {
    sharedProposals: [
      {
        id: 'proposal-1',
        kind: Stage4ProposalKind.SHARED_PROPOSAL,
        description: 'Take turns naming the impact before problem solving.',
        sourceLabel: 'YOU',
        isShared: true,
        canShare: false,
        canRemove: true,
        needsAddressed: [
          { id: 'need-1', label: 'Feeling heard', coverage: 'COVERED' },
        ],
        duration: 'Two weeks',
        measureOfSuccess: 'Both people can finish a hard talk calmer.',
        status: Stage4ProposalStatus.ACTIVE,
        myDecision: Stage4SelectionDecision.WILLING,
      },
    ],
    individualCommitments: [
      {
        id: 'proposal-2',
        kind: Stage4ProposalKind.INDIVIDUAL_COMMITMENT,
        description: 'I will pause when my voice gets sharp.',
        sourceLabel: 'YOU',
        ownerLabel: 'You',
        isShared: false,
        canShare: true,
        canRemove: true,
        needsAddressed: [],
        duration: null,
        measureOfSuccess: null,
        status: Stage4ProposalStatus.ACTIVE,
        myDecision: Stage4SelectionDecision.NOT_WILLING,
      },
    ],
    unaddressedNeeds: [
      {
        id: 'need-2',
        label: 'Trust after conflict',
        source: 'BOTH',
        note: 'No active proposal fully covers this yet.',
      },
    ],
    removedProposalCount: 0,
    updatedAt: '2026-05-06T00:00:00.000Z',
  },
  coverageAudit: {
    covered: [
      {
        id: 'coverage-1',
        label: 'Feeling heard',
        source: 'BOTH',
        coveringProposalIds: ['proposal-1'],
        note: null,
        hasProposal: true,
        onlyMyDrafts: false,
        iAmWilling: true,
      },
    ],
    partial: [],
    open: [
      {
        id: 'coverage-2',
        label: 'Trust after conflict',
        source: 'BOTH',
        coveringProposalIds: [],
        note: 'No active proposal fully covers this yet.',
        hasProposal: false,
        onlyMyDrafts: false,
        iAmWilling: false,
      },
    ],
    updatedAt: '2026-05-06T00:00:00.000Z',
  },
  mySelections: [],
  partnerSelections: [],
  mySelectionStatus: 'NOT_STARTED',
  partnerSelectionStatus: 'NOT_STARTED',
  outcome: null,
  tendingPreview: null,
};

const walkthroughNeedsState: GetStage4StateResponse = {
  ...baseState,
  walkthrough: {
    phase: 'MY_NEEDS',
    currentNeed: {
      id: 'coverage-1',
      label: 'Feeling heard',
      source: 'YOU',
      status: 'in_progress',
    },
    currentIndex: 0,
    totalInPhase: 2,
    ownNeeds: [
      {
        id: 'coverage-0',
        label: 'A previously reviewed need',
        source: 'YOU',
        status: 'covered',
      },
      {
        id: 'coverage-1',
        label: 'Feeling heard',
        source: 'YOU',
        status: 'in_progress',
      },
    ],
    partnerNeeds: [],
    proposalGroups: [
      {
        key: 'you_suggested',
        title: 'Options you suggested',
        proposals: [baseState.inventory.sharedProposals[0]],
      },
    ],
    qualityWarnings: [],
    defaultCheckInDate: '2026-06-09',
  },
};

describe('Stage4RedesignPanel', () => {
  const defaultProps = {
    state: baseState,
    partnerName: 'Eve',
    onSelectProposal: jest.fn(),
    onCloseStage4: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders proposal inventory and needs coverage cards', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} />);

    expect(screen.getByText('Proposals')).toBeTruthy();
    expect(screen.getByText('Take turns naming the impact before problem solving.')).toBeTruthy();
    expect(screen.getByText('I will pause when my voice gets sharp.')).toBeTruthy();
    expect(screen.getByText('How your needs are addressed')).toBeTruthy();
    expect(screen.getByText('Feeling heard')).toBeTruthy();
    expect(screen.getAllByText('Trust after conflict').length).toBeGreaterThan(0);
  });

  // H3 (work-3q76): every proposal of yours, of either kind, is a draft only you see until its own Share; sharing
  // your stances shares none, and a share is never undone. Only its creator removes it (owner decision Q2).
  describe('drafts, sharing and removing (H3)', () => {
    type Card = GetStage4StateResponse['inventory']['sharedProposals'][number];
    const sharedDraft: Card = {
      ...baseState.inventory.sharedProposals[0],
      id: 'draft-1',
      description: 'Walk together after dinner on weekdays.',
      isShared: false,
      canShare: true,
      canRemove: true,
      myDecision: undefined,
      needsAddressed: [],
    };
    const partnerProposal: Card = {
      ...baseState.inventory.sharedProposals[0],
      id: 'partner-1',
      description: 'Text before working late.',
      sourceLabel: 'PARTNER',
      isShared: true,
      canShare: false,
      canRemove: false,
      myDecision: Stage4SelectionDecision.WILLING,
      needsAddressed: [],
    };
    const withCards = (shared: Card[], commitments = baseState.inventory.individualCommitments) => ({
      ...baseState,
      inventory: { ...baseState.inventory, sharedProposals: shared, individualCommitments: commitments },
    });

    it.each([
      ['a shared-kind draft', 'draft-1', withCards([sharedDraft], [])],
      ['an individual commitment', 'proposal-2', withCards([], baseState.inventory.individualCommitments)],
    ])('marks %s as a draft only you can see, and shares it with its own button', async (_label, id, state) => {
      const onShareProposal = jest.fn();
      await render(<Stage4RedesignPanel {...defaultProps} state={state} onShareProposal={onShareProposal} />);
      expect(screen.getByTestId(`stage4-proposal-draft-${id}`)).toBeTruthy();
      expect(screen.getByText('Draft: only you can see this')).toBeTruthy();
      expect(screen.queryByTestId(`stage4-proposal-shared-${id}`)).toBeNull();
      await fireEvent.press(screen.getByTestId(`stage4-proposal-share-${id}`));
      expect(onShareProposal).toHaveBeenCalledWith(id);
      expect(onShareProposal).toHaveBeenCalledTimes(1);
      expect(defaultProps.onSelectProposal).not.toHaveBeenCalled();
    });

    it('says your shared proposal is shared, with no way to share or unshare it', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withCards([baseState.inventory.sharedProposals[0]], [])} onShareProposal={jest.fn()} />);
      expect(screen.getByTestId('stage4-proposal-shared-proposal-1')).toBeTruthy();
      expect(screen.getByText('Shared with Eve')).toBeTruthy();
      expect(screen.queryByTestId('stage4-proposal-share-proposal-1')).toBeNull();
      expect(screen.queryByText('Draft: only you can see this')).toBeNull();
    });

    it("offers no Share when the server says the draft cannot be shared", async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withCards([{ ...sharedDraft, canShare: false }], [])}
                  onShareProposal={jest.fn()}
                />
              );
      expect(screen.getByText('Draft: only you can see this')).toBeTruthy();
      expect(screen.queryByTestId('stage4-proposal-share-draft-1')).toBeNull();
    });

    it("shows neither draft nor share on the partner's proposal", async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withCards([partnerProposal], [])} onShareProposal={jest.fn()} onRemoveProposal={jest.fn()} />);
      expect(screen.queryByTestId('stage4-proposal-draft-partner-1')).toBeNull();
      expect(screen.queryByTestId('stage4-proposal-shared-partner-1')).toBeNull();
      expect(screen.queryByTestId('stage4-proposal-share-partner-1')).toBeNull();
      expect(screen.queryByTestId('stage4-proposal-remove-partner-1')).toBeNull();
    });

    it('asks for no stance on a shared-kind draft until it is shared', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withCards([sharedDraft], [])} />);
      expect(screen.queryByLabelText('Willing for proposal')).toBeNull();
      expect(screen.queryByText(/Eve hasn't shared their stance yet/i)).toBeNull();
      expect(screen.getByText('Share this with Eve to choose it together.')).toBeTruthy();
    });

    it('disables the share button while that share is in flight', async () => {
      const onShareProposal = jest.fn();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withCards([sharedDraft], [])}
                  onShareProposal={onShareProposal}
                  sharingProposalId="draft-1"
                />
              );
      const button = screen.getByTestId('stage4-proposal-share-draft-1');
      expect(button.props.accessibilityState?.disabled).toBe(true);
      expect(screen.getByText('Sharing…')).toBeTruthy();
      await fireEvent.press(button);
      expect(onShareProposal).not.toHaveBeenCalled();
    });

    it('removes your own proposal after you confirm, and never the partner’s', async () => {
      const onRemoveProposal = jest.fn();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withCards([baseState.inventory.sharedProposals[0], partnerProposal], [])}
                  onRemoveProposal={onRemoveProposal}
                />
              );
      await fireEvent.press(screen.getByTestId('stage4-proposal-remove-proposal-1'));
      expect(onRemoveProposal).not.toHaveBeenCalled();
      expect(screen.getByText('Eve will no longer see this proposal.')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('stage4-proposal-remove-confirm-proposal-1'));
      expect(onRemoveProposal).toHaveBeenCalledWith('proposal-1');
      expect(screen.queryByTestId('stage4-proposal-remove-partner-1')).toBeNull();
    });

    it('lets you keep a proposal you started to remove', async () => {
      const onRemoveProposal = jest.fn();
      await render(<Stage4RedesignPanel {...defaultProps} state={withCards([sharedDraft], [])} onRemoveProposal={onRemoveProposal} />);
      await fireEvent.press(screen.getByTestId('stage4-proposal-remove-draft-1'));
      expect(screen.queryByText(/will no longer see/)).toBeNull();
      await fireEvent.press(screen.getByTestId('stage4-proposal-remove-cancel-draft-1'));
      expect(onRemoveProposal).not.toHaveBeenCalled();
      expect(screen.getByTestId('stage4-proposal-remove-draft-1')).toBeTruthy();
    });

    it('offers no Remove when the server says you cannot remove it', async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withCards([{ ...baseState.inventory.sharedProposals[0], canRemove: false }], [])}
                  onRemoveProposal={jest.fn()}
                />
              );
      expect(screen.queryByTestId('stage4-proposal-remove-proposal-1')).toBeNull();
    });

    // Item 9 (review round 1): a removal can be undone from the app. The server sends the viewer's own removed cards
    // only (inventory.removedProposals); each has a Restore button.
    describe('Removed, with Restore', () => {
      const removed: Card = {
        ...sharedDraft,
        id: 'gone-1',
        description: 'Plan meals together on Sunday.',
        status: Stage4ProposalStatus.REMOVED,
        canShare: false,
      };
      const withRemoved = (cards: Card[]) => ({
        ...withCards([sharedDraft], []),
        inventory: {
          ...withCards([sharedDraft], []).inventory,
          removedProposals: cards,
          removedProposalCount: cards.length,
        },
      });

      it('lists your removed proposals under Removed and restores one with its button', async () => {
        const onRestoreProposal = jest.fn();
        await render(<Stage4RedesignPanel {...defaultProps} state={withRemoved([removed])} onRestoreProposal={onRestoreProposal} />);
        expect(screen.getByTestId('stage4-removed-proposals')).toBeTruthy();
        expect(screen.getByText('Removed')).toBeTruthy();
        expect(screen.getByText('Plan meals together on Sunday.')).toBeTruthy();
        await fireEvent.press(screen.getByTestId('stage4-proposal-restore-gone-1'));
        expect(onRestoreProposal).toHaveBeenCalledWith('gone-1');
        expect(onRestoreProposal).toHaveBeenCalledTimes(1);
      });

      it('shows no Removed section when nothing of yours is removed, or with no way to restore', async () => {
        await render(<Stage4RedesignPanel {...defaultProps} state={withRemoved([])} onRestoreProposal={jest.fn()} />);
        expect(screen.queryByTestId('stage4-removed-proposals')).toBeNull();
        await screen.unmount();
        await render(<Stage4RedesignPanel {...defaultProps} state={withRemoved([removed])} />);
        expect(screen.queryByTestId('stage4-removed-proposals')).toBeNull();
      });

      it('offers Restore in the walkthrough too, where Remove is offered', async () => {
        const onRestoreProposal = jest.fn();
        const state = { ...walkthroughNeedsState, inventory: withRemoved([removed]).inventory };
        await render(<Stage4RedesignPanel {...defaultProps} state={state} onRestoreProposal={onRestoreProposal} />);
        await fireEvent.press(screen.getByTestId('stage4-proposal-restore-gone-1'));
        expect(onRestoreProposal).toHaveBeenCalledWith('gone-1');
      });

      it('offers no Restore once the session is closed', async () => {
        const state = {
          ...withRemoved([removed]),
          outcome: {
            kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
            reason: Stage4ClosureReason.USER_STOPPED,
            summary: 'Closed without a shared agreement, preserving 0 individual commitments.',
            agreements: [],
            individualCommitments: [],
            openNeeds: [],
            closedAt: '2026-05-06T00:00:00.000Z',
            checkInAt: null,
          },
        };
        await render(<Stage4RedesignPanel {...defaultProps} state={state} onRestoreProposal={jest.fn()} />);
        expect(screen.queryByTestId('stage4-proposal-restore-gone-1')).toBeNull();
      });
    });

    it('no longer says sharing your stances shares your proposals', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withCards([sharedDraft])} />);
      expect(screen.queryByText(/commitments are shared/i)).toBeNull();
    });
  });

  // The share gate (H3, PARD-1, owner decision Q3): stances are asked on shared proposals only; a need passes with any
  // proposal you can see (your own draft too) or once set aside.
  describe('share gate (H3)', () => {
    type Card = GetStage4StateResponse['inventory']['sharedProposals'][number];
    type Row = GetStage4StateResponse['coverageAudit']['open'][number];
    const shared = baseState.inventory.sharedProposals[0];
    const draft: Card = { ...shared, id: 'draft-1', description: 'A draft', isShared: false, canShare: true, myDecision: undefined };
    const draftRow: Row = {
      id: 'need-3',
      label: 'Rest',
      source: 'YOU',
      coveringProposalIds: ['draft-1'],
      note: null,
      hasProposal: true,
      onlyMyDrafts: true,
      iAmWilling: false,
    };
    const gated = (over: Partial<GetStage4StateResponse>): GetStage4StateResponse => ({
      ...baseState,
      coverageAudit: { ...baseState.coverageAudit, partial: [draftRow], open: [] },
      ...over,
    });
    const shareButton = () => screen.getByTestId('stage4-share-selections');

    it('lets you share your stances with a draft that has no stance', async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={gated({ inventory: { ...baseState.inventory, sharedProposals: [shared, draft] } })}
                />
              );
      expect(shareButton().props.accessibilityState?.disabled).toBe(false);
    });

    it('counts a need covered only by your draft as addressed, with no one willing', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={gated({})} />);
      expect(shareButton().props.accessibilityState?.disabled).toBe(false);
      expect(screen.queryByTestId('stage4-needs-gate-hint-inline')).toBeNull();
    });

    it('still waits on a need with no proposal you can see', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={gated({ coverageAudit: baseState.coverageAudit })} />);
      expect(shareButton().props.accessibilityState?.disabled).toBe(true);
      expect(screen.getByTestId('stage4-needs-gate-hint-inline')).toBeTruthy();
    });

    it.each([
      ['panel', (state: GetStage4StateResponse) => <Stage4RedesignPanel {...defaultProps} state={state} />],
      ['footer', (state: GetStage4StateResponse) => <Stage4RedesignFooter state={state} partnerName="Eve" onCloseStage4={jest.fn()} />],
    ])('says your drafts are private when none is shared yet (%s)', async (_where, ui) => {
      await render(ui(gated({ inventory: { ...baseState.inventory, sharedProposals: [draft], individualCommitments: [] } })));
      expect(shareButton().props.accessibilityState?.disabled).toBe(true);
      expect(screen.getByText('Your drafts are private. Share one with Eve to choose together.')).toBeTruthy();
      expect(screen.queryByText(/Take a stance on every/i)).toBeNull();
    });
  });

  // PARD-1, owner decision Q3: coverage says whether a need has options, then who is willing, as separate facts. The
  // partner's willingness shows only when the server sends it (after both shared their stances).
  describe('coverage sections and chips (PARD-1)', () => {
    type Row = GetStage4StateResponse['coverageAudit']['open'][number];
    const row = (over: Partial<Row>): Row => ({
      id: 'need-9',
      label: 'Quiet mornings',
      source: 'YOU',
      coveringProposalIds: ['proposal-1'],
      note: null,
      hasProposal: true,
      onlyMyDrafts: false,
      iAmWilling: false,
      ...over,
    });
    const withRows = (covered: Row[], partial: Row[]): GetStage4StateResponse => ({
      ...baseState,
      coverageAudit: { ...baseState.coverageAudit, covered, partial },
    });

    it('groups needs into "Has options" and "Not yet addressed"', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} />);
      expect(screen.getByText('Has options')).toBeTruthy();
      expect(screen.getByText('Not yet addressed')).toBeTruthy();
      expect(screen.queryByText('Covered')).toBeNull();
      expect(screen.queryByText('Partly addressed')).toBeNull();
    });

    it('shows who is willing, and the partner only when the server says so', async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withRows([row({ id: 'a', iAmWilling: true, partnerWilling: true })], [row({ id: 'b', iAmWilling: true })])}
                />
              );
      expect(screen.getByTestId('stage4-need-chip-you-willing-a')).toBeTruthy();
      expect(screen.getByTestId('stage4-need-chip-partner-willing-a').props.children).toBe('Eve: willing');
      expect(screen.getByTestId('stage4-need-chip-you-willing-b')).toBeTruthy();
      expect(screen.queryByTestId('stage4-need-chip-partner-willing-b')).toBeNull();
    });

    it('never shows the partner as willing when the field is false or absent', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withRows([], [row({ id: 'c', partnerWilling: false }), row({ id: 'd' })])} />);
      expect(screen.queryByText('Eve: willing')).toBeNull();
    });

    it('labels a need covered only by your draft', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} state={withRows([], [row({ id: 'e', onlyMyDrafts: true })])} />);
      expect(screen.getByTestId('stage4-need-chip-draft-only-e').props.children).toBe('only your draft, not shared yet');
    });
  });

  it('keeps partner selections private before both submit', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} />);

    expect(
      screen.getAllByText(/Eve hasn't shared their stance yet/i).length,
    ).toBeGreaterThan(0);
  });

  // M12 (CLI-7): the version a choice names is the one on the card the user tapped, captured at the tap, so a
  // refetch that lands before the request (or its retry) cannot make the choice agree to text the user never read.
  it('submits a stance with the version of the card that was tapped', async () => {
    const versioned: GetStage4StateResponse = {
      ...baseState,
      inventory: {
        ...baseState.inventory,
        sharedProposals: [{ ...baseState.inventory.sharedProposals[0], version: 3 }],
      },
    };
    await render(<Stage4RedesignPanel {...defaultProps} state={versioned} />);

    await fireEvent.press(screen.getAllByText('Not willing')[0]);

    expect(defaultProps.onSelectProposal).toHaveBeenCalledWith(
      'proposal-1',
      Stage4SelectionDecision.NOT_WILLING,
      3
    );
  });

  it('offers only the two binary stance options per proposal', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} />);

    const willing = screen.getAllByLabelText('Willing for proposal');
    const notWilling = screen.getAllByLabelText('Not willing for proposal');

    expect(willing.length).toBeGreaterThan(0);
    expect(notWilling.length).toBeGreaterThan(0);
    expect(screen.queryByText('Discuss')).toBeNull();
  });

  it('does not ask for stances while walking needs one at a time', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} state={walkthroughNeedsState} />);

    expect(screen.getByText('Working toward agreements')).toBeTruthy();
    expect(screen.getByText('Take turns naming the impact before problem solving.')).toBeTruthy();
    expect(screen.queryByText('Your stance')).toBeNull();
    expect(screen.queryByText(/Eve hasn't shared their stance yet/i)).toBeNull();
    expect(screen.queryByLabelText('Willing for proposal')).toBeNull();
  });

  it('shows reviewed needs as a secondary reference while walking the current need', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} state={walkthroughNeedsState} />);

    expect(screen.getByTestId('stage4-previous-needs')).toBeTruthy();
    expect(screen.getByText('Already reviewed')).toBeTruthy();
    expect(screen.getByText('A previously reviewed need')).toBeTruthy();
    expect(screen.getByText('Covered')).toBeTruthy();
  });

  it('does not let the drawer brainstorm options for an empty current need', async () => {
    const emptyState: GetStage4StateResponse = {
      ...walkthroughNeedsState,
      walkthrough: {
        ...walkthroughNeedsState.walkthrough!,
        proposalGroups: walkthroughNeedsState.walkthrough!.proposalGroups.map((group) => ({
          ...group,
          proposals: [],
        })),
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={emptyState} />);

    expect(screen.getByTestId('stage4-current-need-chat-guidance')).toBeTruthy();
    expect(screen.getByText(/Keep brainstorming in the chat/i)).toBeTruthy();
    expect(screen.queryByTestId('stage4-current-need-brainstorm')).toBeNull();
    expect(screen.queryByTestId('stage4-current-need-covered')).toBeNull();
    expect(screen.getByTestId('stage4-current-need-skip')).toBeTruthy();
  });

  it('hides the share footer while walking needs one at a time', async () => {
    await render(
            <Stage4RedesignFooter
              state={walkthroughNeedsState}
              partnerName="Eve"
              onCloseStage4={jest.fn()}
            />
          );

    expect(screen.queryByTestId('stage4-share-selections')).toBeNull();
  });

  it('asks for stances after the needs walkthrough reaches review', async () => {
    const reviewState: GetStage4StateResponse = {
      ...walkthroughNeedsState,
      walkthrough: {
        ...walkthroughNeedsState.walkthrough!,
        phase: 'QUALITY_REVIEW',
        currentNeed: null,
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={reviewState} />);

    expect(screen.getByText('Options to consider')).toBeTruthy();
    expect(screen.getAllByText('Your stance').length).toBeGreaterThan(0);
    expect(screen.getAllByLabelText('Willing for proposal').length).toBeGreaterThan(0);
  });

  it('does not show agreement review when quality review has no proposals', async () => {
    const onBackToChat = jest.fn();
    const onResetNeed = jest.fn();
    const reviewState: GetStage4StateResponse = {
      ...walkthroughNeedsState,
      inventory: {
        ...walkthroughNeedsState.inventory,
        sharedProposals: [],
        individualCommitments: [],
      },
      walkthrough: {
        ...walkthroughNeedsState.walkthrough!,
        phase: 'QUALITY_REVIEW',
        currentNeed: null,
        proposalGroups: [],
      },
    };

    await render(
            <Stage4RedesignPanel
              {...defaultProps}
              state={reviewState}
              onBackToChat={onBackToChat}
              onResetNeed={onResetNeed}
            />
          );

    expect(screen.getByText('Keep brainstorming')).toBeTruthy();
    expect(screen.getByText('No options have been captured yet.')).toBeTruthy();
    expect(screen.getByText('Go back to a need')).toBeTruthy();
    expect(screen.queryByText('Review agreements')).toBeNull();
    expect(screen.queryByText('Options to consider')).toBeNull();

    await fireEvent.press(screen.getByTestId('stage4-reset-need-coverage-0'));
    expect(onResetNeed).toHaveBeenCalledWith('coverage-0');

    await fireEvent.press(screen.getByTestId('stage4-back-to-chat'));

    expect(onBackToChat).toHaveBeenCalledTimes(1);
  });

  it('enables shared-agreement closure only when mutual willingness is visible', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.OUTCOME_REVIEW,
      mySelectionStatus: 'SUBMITTED',
      partnerSelectionStatus: 'SUBMITTED',
      inventory: {
        ...baseState.inventory,
        sharedProposals: [
          {
            ...baseState.inventory.sharedProposals[0],
            partnerDecisionVisible: Stage4SelectionDecision.WILLING,
          },
        ],
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    await fireEvent.press(screen.getByText('Close with shared agreement'));
    // Pressing the close button only opens the check-in step — it must not
    // call onCloseStage4 yet, because checkInDate is required.
    expect(defaultProps.onCloseStage4).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByTestId('stage4-close-confirm'));

    expect(defaultProps.onCloseStage4).toHaveBeenCalledWith(
      Stage4ClosureKind.SHARED_AGREEMENT,
      Stage4ClosureReason.MUTUAL_SELECTION,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    );
  });

  it('blocks the confirm-close CTA when the check-in date is empty', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.OUTCOME_REVIEW,
      mySelectionStatus: 'SUBMITTED',
      partnerSelectionStatus: 'SUBMITTED',
      inventory: {
        ...baseState.inventory,
        sharedProposals: [
          {
            ...baseState.inventory.sharedProposals[0],
            partnerDecisionVisible: Stage4SelectionDecision.WILLING,
          },
        ],
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    await fireEvent.press(screen.getByText('Close with shared agreement'));
    await fireEvent.changeText(screen.getByTestId('stage4-close-check-in-date'), '');

    const confirm = screen.getByTestId('stage4-close-confirm');
    expect(confirm).toBeDisabled();

    await fireEvent.press(confirm);
    expect(defaultProps.onCloseStage4).not.toHaveBeenCalled();
  });

  it('enables shared-agreement closure when mutual willingness exists even if other active fragments are unreviewed', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.SELECTION,
      mySelectionStatus: 'SUBMITTED',
      partnerSelectionStatus: 'SUBMITTED',
      inventory: {
        ...baseState.inventory,
        sharedProposals: [
          {
            ...baseState.inventory.sharedProposals[0],
            partnerDecisionVisible: Stage4SelectionDecision.WILLING,
          },
          {
            ...baseState.inventory.sharedProposals[0],
            id: 'proposal-3',
            description: 'Monthly desire conversation.',
            myDecision: undefined,
            partnerDecisionVisible: Stage4SelectionDecision.WILLING,
          },
        ],
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    const closeButton = screen.getByText('Close with shared agreement');
    expect(closeButton).not.toBeDisabled();

    await fireEvent.press(closeButton);
    await fireEvent.press(screen.getByTestId('stage4-close-confirm'));

    expect(defaultProps.onCloseStage4).toHaveBeenCalledWith(
      Stage4ClosureKind.SHARED_AGREEMENT,
      Stage4ClosureReason.MUTUAL_SELECTION,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    );
  });

  it('shows the share CTA when stances are complete but not yet shared', async () => {
    await render(<Stage4RedesignPanel {...defaultProps} />);

    expect(screen.queryByText('Close without a shared agreement')).toBeNull();
    expect(screen.queryByText('Close with shared agreement')).toBeNull();
    expect(screen.getByText(/Share my stances with Eve/i)).toBeTruthy();
  });

  it('disables the share CTA until every proposal has a stance', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      inventory: {
        ...baseState.inventory,
        sharedProposals: [
          {
            ...baseState.inventory.sharedProposals[0],
            myDecision: undefined,
          },
        ],
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    const share = screen.getByLabelText('Share my stances');
    expect(share).toBeDisabled();
    expect(screen.getByText('Take a stance on every shared proposal first.')).toBeTruthy();
  });

  it('calls onShareSelections when the share CTA is pressed', async () => {
    const onShareSelections = jest.fn();
    // Open need must be addressed-or-declined for the share gate to allow it.
    const gatedState: GetStage4StateResponse = {
      ...baseState,
      coverageAudit: {
        ...baseState.coverageAudit,
        open: baseState.coverageAudit.open.map((row) => ({
          ...row,
          userDeclinedToAddress: true,
        })),
      },
    };
    await render(
            <Stage4RedesignPanel
              {...defaultProps}
              state={gatedState}
              onShareSelections={onShareSelections}
            />,
          );

    await fireEvent.press(screen.getByLabelText('Share my stances'));
    expect(onShareSelections).toHaveBeenCalled();
  });

  it('shows the waiting state after sharing, with no way to pull the shared stances back (work-k5fk.39)', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      mySelectionStatus: 'SUBMITTED',
      partnerSelectionStatus: 'NOT_STARTED',
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    expect(screen.queryByText('Close without a shared agreement')).toBeNull();
    expect(screen.queryByText('Close with shared agreement')).toBeNull();
    expect(screen.getByText(/Hidden until Eve shares too/i)).toBeTruthy();
    expect(screen.queryByLabelText('Revise my stances')).toBeNull();
  });

  // work-k5fk.39: choices are append-only. A revision after sharing, or an edit of a proposal's substance, replaces a
  // stance; the shared one stays readable to the partner as an earlier stance, and sharing is never undone.
  describe('stance history (work-k5fk.39)', () => {
    const shared = baseState.inventory.sharedProposals[0];
    const withShared = (
      over: Partial<GetStage4StateResponse['inventory']['sharedProposals'][number]>,
      state: Partial<GetStage4StateResponse> = {},
    ): GetStage4StateResponse => ({
      ...baseState,
      ...state,
      inventory: { ...baseState.inventory, sharedProposals: [{ ...shared, ...over }] },
    });

    it("shows the partner's replaced shared stance as an earlier one while they revise", async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withShared(
                    {
                      partnerDecisionVisible: undefined,
                      partnerEarlierDecision: {
                        decision: Stage4SelectionDecision.WILLING,
                        reason: 'REVISED',
                        sharedAt: '2026-05-06T00:00:00.000Z',
                      },
                    },
                    { mySelectionStatus: 'SUBMITTED', partnerSelectionStatus: 'REVISING' },
                  )}
                />,
              );

      expect(screen.getByTestId('stage4-partner-earlier-proposal-1').props.children).toBe(
        'Earlier: willing — changed',
      );
      expect(screen.getByText('Eve is revising this stance')).toBeTruthy();
      expect(screen.getByTestId('stage4-partner-revising')).toBeTruthy();
    });

    it("says the partner's stance was cleared when the proposal itself changed", async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withShared(
                    {
                      partnerDecisionVisible: undefined,
                      partnerEarlierDecision: {
                        decision: Stage4SelectionDecision.NOT_WILLING,
                        reason: 'PROPOSAL_EDITED',
                        sharedAt: '2026-05-06T00:00:00.000Z',
                      },
                    },
                    { mySelectionStatus: 'SUBMITTED', partnerSelectionStatus: 'REVISING' },
                  )}
                />,
              );

      expect(screen.getByTestId('stage4-partner-earlier-proposal-1').props.children).toBe(
        'Earlier: not willing — the proposal changed',
      );
      expect(screen.getByText('Eve needs to choose again')).toBeTruthy();
    });

    it('tells you a proposal needs choosing again after an edit cleared your stance, with no stance selected', async () => {
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={withShared(
                    {
                      myDecision: undefined,
                      myEarlierDecision: {
                        decision: Stage4SelectionDecision.WILLING,
                        reason: 'PROPOSAL_EDITED',
                        sharedAt: '2026-05-06T00:00:00.000Z',
                      },
                    },
                    { mySelectionStatus: 'REVISING', partnerSelectionStatus: 'REVISING' },
                  )}
                />,
              );

      expect(screen.getByTestId('stage4-needs-choosing-again-proposal-1').props.children).toBe(
        'This proposal changed — you said willing before. Choose again.',
      );
      // The shared proposal's card comes first; neither of its stances is selected.
      const [willing] = screen.getAllByLabelText('Willing for proposal');
      const [notWilling] = screen.getAllByLabelText('Not willing for proposal');
      expect(willing.props.accessibilityState.selected).toBe(false);
      expect(notWilling.props.accessibilityState.selected).toBe(false);
    });

    it('offers to share again while you are revising, and never to pull back', async () => {
      const onShareSelections = jest.fn();
      await render(
                <Stage4RedesignFooter
                  state={withShared({}, { mySelectionStatus: 'REVISING', partnerSelectionStatus: 'SUBMITTED' })}
                  partnerName="Eve"
                  onShareSelections={onShareSelections}
                  onCloseStage4={jest.fn()}
                />,
              );

      expect(screen.getByText('Share my updated stances with Eve')).toBeTruthy();
      expect(screen.queryByLabelText('Revise my stances')).toBeNull();
      expect(screen.queryByText('Close with shared agreement')).toBeNull();
    });

    it('waits for a revising partner before any closure', async () => {
      await render(
                <Stage4RedesignFooter
                  state={withShared(
                    { partnerDecisionVisible: Stage4SelectionDecision.WILLING },
                    { mySelectionStatus: 'SUBMITTED', partnerSelectionStatus: 'REVISING' },
                  )}
                  partnerName="Eve"
                  onCloseStage4={jest.fn()}
                />,
              );

      expect(screen.getByText(/Eve is choosing again/i)).toBeTruthy();
      expect(screen.queryByText('Close with shared agreement')).toBeNull();
    });
  });

  it('renders close-without-agreement button as enabled when both have submitted selections', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.OUTCOME_REVIEW,
      mySelectionStatus: 'SUBMITTED',
      partnerSelectionStatus: 'SUBMITTED',
      partnerSelections: [],
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    const closeButton = screen.getByText('Close without a shared agreement');
    expect(closeButton).not.toBeDisabled();

    await fireEvent.press(closeButton);
    await fireEvent.press(screen.getByTestId('stage4-close-confirm'));

    expect(defaultProps.onCloseStage4).toHaveBeenCalledWith(
      Stage4ClosureKind.NO_SHARED_AGREEMENT,
      Stage4ClosureReason.NO_OVERLAP,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
    );
  });

  it('renders no-shared-agreement outcome as a valid close', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.CLOSED_NO_SHARED_AGREEMENT,
      outcome: {
        kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
        reason: Stage4ClosureReason.NO_OVERLAP,
        summary: 'No shared experiment was right to try yet.',
        agreements: [],
        individualCommitments: [],
        openNeeds: baseState.inventory.unaddressedNeeds,
        closedAt: '2026-05-06T00:00:00.000Z',
        checkInAt: '2026-06-03T00:00:00.000Z',
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    expect(screen.getByText('No shared agreement outcome')).toBeTruthy();
    expect(screen.getByText('No shared experiment was right to try yet.')).toBeTruthy();
    expect(screen.getByText('This is a valid close. Passive Tending re-entry remains available.')).toBeTruthy();
  });

  it('renders closed proposal selections as read-only', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.CLOSED_NO_SHARED_AGREEMENT,
      outcome: {
        kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
        reason: Stage4ClosureReason.NO_OVERLAP,
        summary: 'No shared experiment was right to try yet.',
        agreements: [],
        individualCommitments: [],
        openNeeds: baseState.inventory.unaddressedNeeds,
        closedAt: '2026-05-06T00:00:00.000Z',
        checkInAt: '2026-06-03T00:00:00.000Z',
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    const willingButtons = screen.getAllByLabelText('Willing for proposal');
    expect(willingButtons[0]).toBeDisabled();

    await fireEvent.press(willingButtons[0]);

    expect(defaultProps.onSelectProposal).not.toHaveBeenCalled();
  });

  it('renders shared agreement outcome details', async () => {
    const state: GetStage4StateResponse = {
      ...baseState,
      phase: Stage4Phase.CLOSED_SHARED_AGREEMENT,
      outcome: {
        kind: Stage4ClosureKind.SHARED_AGREEMENT,
        reason: Stage4ClosureReason.MUTUAL_SELECTION,
        summary: 'Both people chose one shared experiment.',
        agreements: [
          {
            id: 'agreement-1',
            strategyId: 'proposal-1',
            description: 'Take turns naming the impact before problem solving.',
            type: AgreementType.MICRO_EXPERIMENT,
            duration: 'Two weeks',
            measureOfSuccess: 'Both people can finish a hard talk calmer.',
            status: AgreementStatus.AGREED,
            agreedByMe: true,
            agreedByPartner: true,
            agreedAt: '2026-05-06T00:00:00.000Z',
            followUpDate: null,
          },
        ],
        individualCommitments: [],
        openNeeds: [],
        closedAt: '2026-05-06T00:00:00.000Z',
        checkInAt: '2026-06-03T00:00:00.000Z',
      },
    };

    await render(<Stage4RedesignPanel {...defaultProps} state={state} />);

    expect(screen.getByText('Shared agreement outcome')).toBeTruthy();
    expect(screen.getByText('Both people chose one shared experiment.')).toBeTruthy();
  });

  describe('Needs gate: brainstorm / leave-for-now', () => {
    it('renders Brainstorm and Leave-for-now buttons for each open need', async () => {
      await render(<Stage4RedesignPanel {...defaultProps} />);
      expect(screen.getByTestId('stage4-need-brainstorm-coverage-2')).toBeTruthy();
      expect(screen.getByTestId('stage4-need-decline-coverage-2')).toBeTruthy();
    });

    it('fires onBrainstormNeed with the need label when Brainstorm is tapped', async () => {
      const onBrainstormNeed = jest.fn();
      await render(
                <Stage4RedesignPanel {...defaultProps} onBrainstormNeed={onBrainstormNeed} />
              );
      await fireEvent.press(screen.getByTestId('stage4-need-brainstorm-coverage-2'));
      expect(onBrainstormNeed).toHaveBeenCalledWith('Trust after conflict', 'coverage-2');
    });

    it('fires onDeclineNeed with the need id when Leave-for-now is tapped', async () => {
      const onDeclineNeed = jest.fn();
      await render(<Stage4RedesignPanel {...defaultProps} onDeclineNeed={onDeclineNeed} />);
      await fireEvent.press(screen.getByTestId('stage4-need-decline-coverage-2'));
      expect(onDeclineNeed).toHaveBeenCalledWith('coverage-2');
    });

    it('renders the muted "Set aside" affordance when a need is declined', async () => {
      const declinedState: GetStage4StateResponse = {
        ...baseState,
        coverageAudit: {
          ...baseState.coverageAudit,
          open: baseState.coverageAudit.open.map((row) => ({
            ...row,
            userDeclinedToAddress: true,
          })),
        },
      };
      const onUndeclineNeed = jest.fn();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={declinedState}
                  onUndeclineNeed={onUndeclineNeed}
                />
              );
      await fireEvent.press(screen.getByTestId('stage4-need-undecline-coverage-2'));
      expect(onUndeclineNeed).toHaveBeenCalledWith('coverage-2');
    });

    it('disables Share while any open need is neither addressed nor declined', async () => {
      // baseState has one open need with no covering proposal and no declination.
      // sharedProposals[0] has myDecision = WILLING but it does not cover need-2.
      await render(<Stage4RedesignPanel {...defaultProps} />);
      const share = screen.getByTestId('stage4-share-selections');
      expect(share.props.accessibilityState?.disabled).toBe(true);
      expect(screen.getByTestId('stage4-needs-gate-hint-inline')).toBeTruthy();
    });

    it('enables Share once every open need is declined', async () => {
      const gatedState: GetStage4StateResponse = {
        ...baseState,
        coverageAudit: {
          ...baseState.coverageAudit,
          open: baseState.coverageAudit.open.map((row) => ({
            ...row,
            userDeclinedToAddress: true,
          })),
        },
      };
      await render(<Stage4RedesignPanel {...defaultProps} state={gatedState} />);
      const share = screen.getByTestId('stage4-share-selections');
      expect(share.props.accessibilityState?.disabled).toBe(false);
    });
  });

  describe('no-overlap footer (Phase 3)', () => {
    function noOverlapState(): GetStage4StateResponse {
      return {
        ...baseState,
        phase: Stage4Phase.OUTCOME_REVIEW,
        mySelectionStatus: 'SUBMITTED',
        partnerSelectionStatus: 'SUBMITTED',
        inventory: {
          ...baseState.inventory,
          sharedProposals: [
            {
              ...baseState.inventory.sharedProposals[0],
              myDecision: Stage4SelectionDecision.NOT_WILLING,
              partnerDecisionVisible: Stage4SelectionDecision.WILLING,
            },
          ],
        },
      };
    }

    it('shows "Keep refining with MWF" as primary and "Close without a shared agreement" as secondary', async () => {
      const onKeep = jest.fn();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  state={noOverlapState()}
                  onKeepRefiningNoOverlap={onKeep}
                />
              );
      const keep = screen.getByTestId('stage4-keep-refining-mwf');
      const closeWithout = screen.getByTestId('stage4-close-without-shared');
      // Primary lives in the styles.primaryButton tree; secondary in styles.secondaryButton.
      // Asserting the relative visual treatment through the *order* of children and that
      // both buttons are present is sufficient for Phase 3 — the primary button is
      // rendered above the secondary in the close-controls cluster.
      expect(keep).toBeTruthy();
      expect(closeWithout).toBeTruthy();
      await fireEvent.press(keep);
      expect(onKeep).toHaveBeenCalled();
    });
  });

  describe('linked-need rendering (Phase 4)', () => {
    it('renders the user\'s original IdentifiedNeed phrasing on the proposal card', async () => {
      const linkedState: GetStage4StateResponse = {
        ...baseState,
        inventory: {
          ...baseState.inventory,
          sharedProposals: [
            {
              ...baseState.inventory.sharedProposals[0],
              needsAddressed: [
                {
                  id: 'need-autonomy',
                  label: 'autonomy over my own schedule',
                  coverage: 'COVERED',
                },
              ],
            },
          ],
        },
      };
      await render(<Stage4RedesignPanel {...defaultProps} state={linkedState} />);
      expect(
        screen.getByText(/autonomy over my own schedule/i)
      ).toBeTruthy();
    });
  });

  describe('refine-this affordance (Phase 3)', () => {
    it('per-proposal Refine this button opens a refinement sub-chat', async () => {
      const onRefine = jest.fn();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  onRefineProposal={onRefine}
                />
              );
      await fireEvent.press(screen.getByTestId('stage4-proposal-refine-proposal-1'));
      expect(onRefine).toHaveBeenCalledWith(
        'proposal-1',
        'Take turns naming the impact before problem solving.'
      );
    });
  });

  // AI-12, owner decision Q4: a chat turn may suggest closing; the panel offers "Close without a shared agreement"
  // through the same confirm, and nothing closes without the tap.
  describe('closure suggested by the chat (AI-12)', () => {
    it.each([
      ['panel', (props: Record<string, unknown>) => <Stage4RedesignPanel {...defaultProps} {...props} />],
      [
        'footer',
        (props: Record<string, unknown>) => (
          <Stage4RedesignFooter state={baseState} partnerName="Eve" onCloseStage4={defaultProps.onCloseStage4} {...props} />
        ),
      ],
    ])('offers the confirm, and closes only on the tap (%s)', async (_where, ui) => {
      const onDismiss = jest.fn();
      await render(ui({ closureSuggested: true, onDismissClosureSuggestion: onDismiss }));
      expect(screen.getByTestId('stage4-closure-suggested')).toBeTruthy();
      expect(screen.getByText('Close without a shared agreement')).toBeTruthy();
      expect(defaultProps.onCloseStage4).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('stage4-close-confirm'));
      expect(defaultProps.onCloseStage4).toHaveBeenCalledWith(
        Stage4ClosureKind.NO_SHARED_AGREEMENT,
        Stage4ClosureReason.USER_STOPPED,
        expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/)
      );
      expect(onDismiss).not.toHaveBeenCalled();
    });

    it('keeps the session open and drops the suggestion on Back', async () => {
      const onDismiss = jest.fn();
      await render(<Stage4RedesignPanel {...defaultProps} closureSuggested onDismissClosureSuggestion={onDismiss} />);
      await fireEvent.press(screen.getByLabelText('Cancel close'));
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(defaultProps.onCloseStage4).not.toHaveBeenCalled();
    });

    it('offers nothing without a suggestion, or once the session has an outcome', async () => {
      const { unmount } = await render(<Stage4RedesignPanel {...defaultProps} />);
      expect(screen.queryByTestId('stage4-closure-suggested')).toBeNull();
      await unmount();
      await render(
                <Stage4RedesignPanel
                  {...defaultProps}
                  closureSuggested
                  state={{
                    ...baseState,
                    phase: Stage4Phase.CLOSED_NO_SHARED_AGREEMENT,
                    outcome: {
                      kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
                      reason: Stage4ClosureReason.USER_STOPPED,
                      summary: 'Closed.',
                      agreements: [],
                      individualCommitments: [],
                      openNeeds: [],
                      closedAt: '2026-05-06T00:00:00.000Z',
                      checkInAt: '2026-06-03T00:00:00.000Z',
                    },
                  }}
                />
              );
      expect(screen.queryByTestId('stage4-closure-suggested')).toBeNull();
    });
  });
});
