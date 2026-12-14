import { useMemo, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, StyleSheet } from 'react-native';
import { Lock, MinusCircle, Send, RotateCcw, Share2, Trash2, XCircle } from 'lucide-react-native';
import {
  GetStage4StateResponse,
  ProposalCardDTO,
  Stage4ClosureKind,
  Stage4ClosureReason,
  Stage4CoverageStatus,
  Stage4Phase,
  Stage4ProposalKind,
  Stage4EarlierDecisionDTO,
  Stage4SelectionDecision,
} from '@meet-without-fear/shared';
import { useAppAppearance } from '@/theme';
import {
  allMyDecisionsMade as allMyDecisionsMadeOf,
  allNeedsAddressedOrDeclined,
  coverageChips,
  hasOnlyDrafts,
  isOwnProposal,
  isSharedWithPartner,
} from '../lib/stage4/proposalPanel';

interface Stage4RedesignPanelProps {
  state: GetStage4StateResponse;
  partnerName?: string | null;
  isSelecting?: boolean;
  isClosing?: boolean;
  isSharing?: boolean;
  /** Hide the inline footer — caller renders <Stage4RedesignFooter /> separately (e.g. sticky to the drawer). */
  hideFooter?: boolean;
  /** `expectedVersion`: the version of the card that was tapped, captured at the tap (work-k5fk.39 F4, M12). */
  onSelectProposal: (proposalId: string, decision: Stage4SelectionDecision, expectedVersion: number) => void;
  onShareSelections?: () => void;
  /** Share one of the viewer's own proposals, of either kind, with the partner (H3, work-3q76). */
  onShareProposal?: (proposalId: string) => void;
  /** The proposal whose share is in flight, if any. */
  sharingProposalId?: string | null;
  /** Remove one of the viewer's own proposals (its creator only, owner decision Q2). */
  onRemoveProposal?: (proposalId: string) => void;
  /** Restore one of the viewer's own removed proposals (`inventory.removedProposals`; its creator only, Q2). */
  onRestoreProposal?: (proposalId: string) => void;
  onBrainstormNeed?: (needLabel: string, needId: string) => void;
  onRefineProposal?: (proposalId: string, description: string) => void;
  onKeepRefiningNoOverlap?: () => void;
  onDeclineNeed?: (needId: string) => void;
  onUndeclineNeed?: (needId: string) => void;
  onMarkNeedCovered?: (needId: string) => void;
  onSkipNeed?: (needId: string) => void;
  onResetNeed?: (needId: string) => void;
  onBackToChat?: () => void;
  onCloseStage4: (kind: Stage4ClosureKind, reason: Stage4ClosureReason, checkInDate: string) => void;
  /** The latest chat turn suggested closing (AI-12): offer the confirm. Nothing closes without the tap. */
  closureSuggested?: boolean;
  /** Drop the suggestion: the participant keeps going. */
  onDismissClosureSuggestion?: () => void;
}

interface Stage4RedesignFooterProps {
  state: GetStage4StateResponse;
  partnerName?: string | null;
  isClosing?: boolean;
  isSharing?: boolean;
  onShareSelections?: () => void;
  onKeepRefiningNoOverlap?: () => void;
  onBackToChat?: () => void;
  onCloseStage4: (kind: Stage4ClosureKind, reason: Stage4ClosureReason, checkInDate: string) => void;
  closureSuggested?: boolean;
  onDismissClosureSuggestion?: () => void;
}

const decisionLabels: Record<Stage4SelectionDecision, string> = {
  [Stage4SelectionDecision.WILLING]: 'Willing',
  [Stage4SelectionDecision.NOT_WILLING]: 'Not willing',
};

const coverageLabels: Record<Stage4CoverageStatus, string> = {
  COVERED: 'Covered',
  PARTIAL: 'Partly covered',
  OPEN: 'Open',
};

function outcomeReasonLabel(reason: Stage4ClosureReason): string {
  switch (reason) {
    case Stage4ClosureReason.MUTUAL_SELECTION:
      return 'Mutual selection';
    case Stage4ClosureReason.NO_OVERLAP:
      return 'No mutual overlap';
    case Stage4ClosureReason.BOUNDARY_HONORED:
      return 'Boundary honored';
    case Stage4ClosureReason.USER_STOPPED:
      return 'Stopped here';
    default:
      return reason;
  }
}

function proposalKindLabel(kind: Stage4ProposalKind): string {
  return kind === Stage4ProposalKind.INDIVIDUAL_COMMITMENT
    ? 'Individual commitment'
    : 'Shared proposal';
}

function defaultCheckInDate(): string {
  const date = new Date();
  date.setDate(date.getDate() + 10);
  return date.toISOString().slice(0, 10);
}

function withStage4Defaults(state: GetStage4StateResponse): GetStage4StateResponse {
  const partial = state as Partial<GetStage4StateResponse>;
  const inventory = partial.inventory ?? {
    sharedProposals: [],
    individualCommitments: [],
    unaddressedNeeds: [],
    removedProposalCount: 0,
    updatedAt: new Date().toISOString(),
  };
  const coverageAudit = partial.coverageAudit ?? {
    covered: [],
    partial: [],
    open: [],
    updatedAt: null,
  };
  const walkthrough = partial.walkthrough ?? {
    phase: 'SUMMARY' as const,
    currentNeed: null,
    currentIndex: 0,
    totalInPhase: 0,
    ownNeeds: [],
    partnerNeeds: [],
    proposalGroups: [],
    qualityWarnings: [],
    defaultCheckInDate: defaultCheckInDate(),
  };

  return {
    ...state,
    phase: partial.phase ?? Stage4Phase.INVENTORY_BUILDING,
    inventory: {
      ...inventory,
      sharedProposals: inventory.sharedProposals ?? [],
      individualCommitments: inventory.individualCommitments ?? [],
      unaddressedNeeds: inventory.unaddressedNeeds ?? [],
      removedProposalCount: inventory.removedProposalCount ?? 0,
      removedProposals: inventory.removedProposals ?? [],
      updatedAt: inventory.updatedAt ?? new Date().toISOString(),
    },
    coverageAudit: {
      ...coverageAudit,
      covered: coverageAudit.covered ?? [],
      partial: coverageAudit.partial ?? [],
      open: coverageAudit.open ?? [],
      updatedAt: coverageAudit.updatedAt ?? null,
    },
    mySelections: partial.mySelections ?? [],
    partnerSelections: partial.partnerSelections ?? [],
    mySelectionStatus: partial.mySelectionStatus ?? 'NOT_STARTED',
    partnerSelectionStatus: partial.partnerSelectionStatus ?? 'NOT_STARTED',
    outcome: partial.outcome ?? null,
    tendingPreview: partial.tendingPreview ?? null,
    walkthrough: {
      ...walkthrough,
      currentNeed: walkthrough.currentNeed ?? null,
      currentIndex: walkthrough.currentIndex ?? 0,
      totalInPhase: walkthrough.totalInPhase ?? 0,
      ownNeeds: walkthrough.ownNeeds ?? [],
      partnerNeeds: walkthrough.partnerNeeds ?? [],
      proposalGroups: walkthrough.proposalGroups ?? [],
      qualityWarnings: walkthrough.qualityWarnings ?? [],
      defaultCheckInDate: walkthrough.defaultCheckInDate ?? defaultCheckInDate(),
    },
  };
}

const DATE_INPUT_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function CloseControls({
  canCloseShared,
  showNoSharedClose,
  canCloseNoShared,
  isClosing,
  partnerName,
  onCloseStage4,
  onKeepRefiningNoOverlap,
  initialPending = null,
  onCancel,
}: {
  canCloseShared: boolean;
  showNoSharedClose: boolean;
  canCloseNoShared: boolean;
  isClosing: boolean;
  partnerName: string;
  onCloseStage4: (
    kind: Stage4ClosureKind,
    reason: Stage4ClosureReason,
    checkInDate: string,
  ) => void;
  onKeepRefiningNoOverlap?: () => void;
  /** Open straight on this close's confirm (the chat's closure suggestion). */
  initialPending?: { kind: Stage4ClosureKind; reason: Stage4ClosureReason } | null;
  /** Back from the confirm: instead of returning to the close buttons. */
  onCancel?: () => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const [pending, setPending] = useState<
    | { kind: Stage4ClosureKind; reason: Stage4ClosureReason }
    | null
  >(initialPending);
  const [checkInDate, setCheckInDate] = useState<string>(defaultCheckInDate);
  const noSharedCloseDisabled = !canCloseNoShared || isClosing;
  const dateValid = DATE_INPUT_PATTERN.test(checkInDate.trim());

  if (pending) {
    const isShared = pending.kind === Stage4ClosureKind.SHARED_AGREEMENT;
    return (
      <View style={styles.actions}>
        <Text style={styles.closeConfirmTitle}>
          {isShared ? 'Close with shared agreement' : 'Close without a shared agreement'}
        </Text>
        <Text style={styles.closeConfirmCopy}>
          {isShared
            ? `Pick a check-in date. You'll both see this on the shared experiment.`
            : `That's a valid place to land. Whatever you've named here stays on record.`}
        </Text>
        <Text style={styles.dateLabel}>Check-in date (YYYY-MM-DD)</Text>
        <TextInput
          style={styles.dateInput}
          value={checkInDate}
          onChangeText={setCheckInDate}
          placeholder="YYYY-MM-DD"
          placeholderTextColor={palette.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
          testID="stage4-close-check-in-date"
          accessibilityLabel="Check-in date"
        />
        {!dateValid && (
          <Text style={styles.actionHint}>Enter a date like 2026-06-09.</Text>
        )}
        <TouchableOpacity
          style={[
            styles.primaryButton,
            (!dateValid || isClosing) && styles.primaryButtonDisabled,
          ]}
          onPress={() => {
            if (!dateValid || isClosing) return;
            onCloseStage4(pending.kind, pending.reason, checkInDate.trim());
          }}
          disabled={!dateValid || isClosing}
          accessibilityRole="button"
          accessibilityLabel="Confirm close"
          accessibilityState={{ disabled: !dateValid || isClosing }}
          testID="stage4-close-confirm"
        >
          <Send color={dateValid ? palette.bg : palette.textFaint} size={17} />
          <Text
            style={[
              styles.primaryButtonText,
              (!dateValid || isClosing) && styles.disabledButtonText,
            ]}
          >
            {isClosing ? 'Closing…' : 'Confirm close'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.secondaryButton}
          onPress={() => (onCancel ? onCancel() : setPending(null))}
          accessibilityRole="button"
          accessibilityLabel="Cancel close"
        >
          <Text style={styles.secondaryButtonText}>Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={styles.actions}>
      <TouchableOpacity
        style={[styles.primaryButton, !canCloseShared && styles.primaryButtonDisabled]}
        onPress={() =>
          setPending({
            kind: Stage4ClosureKind.SHARED_AGREEMENT,
            reason: Stage4ClosureReason.MUTUAL_SELECTION,
          })
        }
        disabled={!canCloseShared || isClosing}
        accessibilityRole="button"
        accessibilityState={{ disabled: !canCloseShared || isClosing }}
      >
        <Send color={canCloseShared ? palette.bg : palette.textFaint} size={17} />
        <Text style={[styles.primaryButtonText, !canCloseShared && styles.disabledButtonText]}>
          Close with shared agreement
        </Text>
      </TouchableOpacity>
      {showNoSharedClose && canCloseNoShared && !canCloseShared && onKeepRefiningNoOverlap && (
        <TouchableOpacity
          style={[styles.primaryButton]}
          onPress={() => onKeepRefiningNoOverlap()}
          accessibilityRole="button"
          accessibilityLabel="Keep refining in chat"
          testID="stage4-keep-refining-mwf"
        >
          <Send color={palette.bg} size={17} />
          <Text style={styles.primaryButtonText}>Keep refining in chat</Text>
        </TouchableOpacity>
      )}
      {showNoSharedClose && (
        <TouchableOpacity
          style={[styles.secondaryButton, noSharedCloseDisabled && styles.secondaryButtonDisabled]}
          onPress={() =>
            setPending({
              kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
              reason: Stage4ClosureReason.NO_OVERLAP,
            })
          }
          disabled={noSharedCloseDisabled}
          accessibilityRole="button"
          accessibilityState={{ disabled: noSharedCloseDisabled }}
          testID="stage4-close-without-shared"
        >
          <MinusCircle color={canCloseNoShared ? palette.text : palette.textFaint} size={17} />
          <Text
            style={[
              styles.secondaryButtonText,
              noSharedCloseDisabled && styles.disabledButtonText,
            ]}
          >
            Close without a shared agreement
          </Text>
        </TouchableOpacity>
      )}
      {!canCloseShared && (
        <Text style={styles.actionHint}>
          A shared agreement is available once you and {partnerName} both say &ldquo;willing&rdquo; to the same proposal.
        </Text>
      )}
    </View>
  );
}

const SUGGESTED_CLOSE = {
  kind: Stage4ClosureKind.NO_SHARED_AGREEMENT,
  reason: Stage4ClosureReason.USER_STOPPED,
};

/**
 * The chat suggested closing (AI-12, owner decision Q4): the "Close without a shared agreement" confirm, opened. The
 * session closes only on "Confirm close"; Back drops the suggestion.
 */
function ClosureSuggestion({
  isClosing,
  partnerName,
  onCloseStage4,
  onDismiss,
}: {
  isClosing: boolean;
  partnerName: string;
  onCloseStage4: (kind: Stage4ClosureKind, reason: Stage4ClosureReason, checkInDate: string) => void;
  onDismiss?: () => void;
}) {
  return (
    <View testID="stage4-closure-suggested">
      <CloseControls
        canCloseShared={false}
        showNoSharedClose
        canCloseNoShared
        isClosing={isClosing}
        partnerName={partnerName}
        onCloseStage4={onCloseStage4}
        initialPending={SUGGESTED_CLOSE}
        onCancel={onDismiss ?? (() => undefined)}
      />
    </View>
  );
}

function partnerStateLabel(
  partnerName: string | null,
  decision?: Stage4SelectionDecision,
  earlier?: Stage4EarlierDecisionDTO,
): string {
  const who = partnerName || 'They';
  if (earlier) return earlier.reason === 'REVISED' ? `${who} is revising this stance` : `${who} needs to choose again`;
  if (!decision) return `${who} hasn't shared their stance yet`;
  return `${who}: ${decisionLabels[decision].toLowerCase()}`;
}

/**
 * A stance that no longer stands (work-k5fk.39: choices are append-only): the partner's shared one they are revising,
 * or one an edit of the proposal cleared. It stays shown, marked as earlier — sharing is never undone.
 */
function earlierStanceLabel(earlier: Stage4EarlierDecisionDTO): string {
  const why = earlier.reason === 'REVISED' ? 'changed' : 'the proposal changed';
  return `Earlier: ${decisionLabels[earlier.decision].toLowerCase()} — ${why}`;
}

/** The viewer's own stance an edit of the proposal cleared: it needs choosing again. */
function needsChoosingAgainLabel(earlier: Stage4EarlierDecisionDTO): string {
  return `This proposal changed — you said ${decisionLabels[earlier.decision].toLowerCase()} before. Choose again.`;
}

/** The share CTA's text: sharing again after a revision shares the new stances; the earlier ones stay shown. */
function shareSelectionsLabel(isSharing: boolean, revising: boolean, who: string): string {
  if (isSharing) return 'Sharing…';
  return revising ? `Share my updated stances with ${who}` : `Share my stances with ${who}`;
}

/**
 * The share-stances call to action, with what still blocks it. Stances are asked on shared proposals only (H3); a
 * need passes with any proposal the viewer can see, their own draft included (owner decision Q3), or once set aside.
 */
function ShareStancesCta({
  state,
  who,
  isSharing,
  onShareSelections,
  hintTestID,
}: {
  state: GetStage4StateResponse;
  who: string;
  isSharing: boolean;
  onShareSelections?: () => void;
  hintTestID: string;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const decided = allMyDecisionsMadeOf(state);
  const needsGated = allNeedsAddressedOrDeclined(state);
  const onlyDrafts = hasOnlyDrafts(state);
  const canShare = decided && needsGated && !isSharing;
  return (
    <View style={styles.actions}>
      <TouchableOpacity
        style={[styles.primaryButton, !canShare && styles.primaryButtonDisabled]}
        onPress={() => {
          if (canShare && onShareSelections) onShareSelections();
        }}
        disabled={!canShare}
        accessibilityRole="button"
        accessibilityLabel="Share my stances"
        accessibilityState={{ disabled: !canShare }}
        testID="stage4-share-selections"
      >
        <Share2 color={canShare ? palette.bg : palette.textFaint} size={17} />
        <Text style={[styles.primaryButtonText, !canShare && styles.disabledButtonText]}>
          {shareSelectionsLabel(isSharing, state.mySelectionStatus === 'REVISING', who)}
        </Text>
      </TouchableOpacity>
      {onlyDrafts && (
        <Text style={styles.actionHint} testID="stage4-drafts-only-hint">
          Your drafts are private. Share one with {who} to choose together.
        </Text>
      )}
      {!onlyDrafts && !decided && (
        <Text style={styles.actionHint}>Take a stance on every shared proposal first.</Text>
      )}
      {decided && !needsGated && (
        <Text style={styles.actionHint} testID={hintTestID}>
          Some needs have no options yet. Brainstorm or set them aside first.
        </Text>
      )}
    </View>
  );
}

/**
 * Who can read one of the viewer's own proposals, of either kind, and the action that shares it (H3, work-3q76): a
 * draft only its creator sees until its own "Share with {partner}" — sharing stances shares none — and never unshared.
 * The partner then reads its current text only. Nothing on the partner's proposals. `canShare` is the server's.
 */
function ProposalVisibility({
  proposal,
  partnerName,
  readOnly,
  isSharing,
  onShareProposal,
}: {
  proposal: ProposalCardDTO;
  partnerName: string;
  readOnly?: boolean;
  isSharing?: boolean;
  onShareProposal?: (proposalId: string) => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  if (!isOwnProposal(proposal)) return null;
  if (isSharedWithPartner(proposal)) {
    return (
      <View style={styles.proposalVisibility} testID={`stage4-proposal-shared-${proposal.id}`}>
        <Share2 size={13} color={palette.textMuted} />
        <Text style={styles.proposalVisibilityText}>Shared with {partnerName}</Text>
      </View>
    );
  }
  const canShare = proposal.canShare === true && Boolean(onShareProposal) && !readOnly;
  return (
    <View style={styles.proposalVisibility} testID={`stage4-proposal-draft-${proposal.id}`}>
      <Lock size={13} color={palette.textMuted} />
      <Text style={styles.proposalVisibilityText}>Draft: only you can see this</Text>
      {canShare && (
        <TouchableOpacity
          onPress={() => {
            if (!isSharing) onShareProposal?.(proposal.id);
          }}
          disabled={isSharing}
          accessibilityRole="button"
          accessibilityLabel={`Share this proposal with ${partnerName}`}
          accessibilityState={{ disabled: Boolean(isSharing) }}
          testID={`stage4-proposal-share-${proposal.id}`}
          style={styles.refineButton}
          hitSlop={8}
        >
          <Share2 size={14} color={palette.accent} />
          <Text style={styles.refineButtonText}>{isSharing ? 'Sharing…' : `Share with ${partnerName}`}</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}

/**
 * Remove one of the viewer's own proposals (owner decision Q2: its creator only; `canRemove` is the server's). One tap
 * asks, a second removes; the proposal then shows under Removed, with Restore.
 */
function RemoveProposal({
  proposal,
  partnerName,
  onRemoveProposal,
}: {
  proposal: ProposalCardDTO;
  partnerName: string;
  onRemoveProposal: (proposalId: string) => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const [confirming, setConfirming] = useState(false);
  if (!confirming) {
    return (
      <TouchableOpacity
        onPress={() => setConfirming(true)}
        accessibilityRole="button"
        accessibilityLabel="Remove this proposal"
        testID={`stage4-proposal-remove-${proposal.id}`}
        style={styles.removeButton}
        hitSlop={8}
      >
        <Trash2 size={14} color={palette.textMuted} />
        <Text style={styles.removeButtonText}>Remove</Text>
      </TouchableOpacity>
    );
  }
  return (
    <View style={styles.removeConfirm}>
      <Text style={styles.removeConfirmText}>
        {isSharedWithPartner(proposal) ? 'Remove this proposal?' : 'Remove this draft?'}
      </Text>
      {isSharedWithPartner(proposal) && (
        <Text style={styles.removeConfirmText}>{partnerName} will no longer see this proposal.</Text>
      )}
      <View style={styles.needActions}>
        <TouchableOpacity
          onPress={() => onRemoveProposal(proposal.id)}
          accessibilityRole="button"
          accessibilityLabel="Confirm remove"
          testID={`stage4-proposal-remove-confirm-${proposal.id}`}
          style={styles.needActionButton}
        >
          <Text style={styles.needActionButtonText}>Remove</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setConfirming(false)}
          accessibilityRole="button"
          accessibilityLabel="Keep this proposal"
          testID={`stage4-proposal-remove-cancel-${proposal.id}`}
          style={styles.needActionButton}
        >
          <Text style={styles.needActionButtonText}>Keep</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/**
 * The viewer's own removed proposals (item 9; owner decision Q2: its creator removes or restores it). The server sends
 * only the viewer's own; a partner's removed proposal is theirs to restore. Restore is one tap: nothing is lost by it.
 */
function RemovedProposals({
  proposals,
  onRestoreProposal,
}: {
  proposals: ProposalCardDTO[];
  onRestoreProposal: (proposalId: string) => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  if (proposals.length === 0) return null;
  return (
    <View style={styles.card} testID="stage4-removed-proposals">
      <Text style={styles.sectionTitle}>Removed</Text>
      <Text style={styles.emptyText}>Only you can restore these.</Text>
      {proposals.map((proposal) => (
        <View key={proposal.id} style={styles.removedRow} testID={`stage4-removed-proposal-${proposal.id}`}>
          <Text style={styles.removedText}>{proposal.description}</Text>
          <TouchableOpacity
            onPress={() => onRestoreProposal(proposal.id)}
            accessibilityRole="button"
            accessibilityLabel="Restore this proposal"
            testID={`stage4-proposal-restore-${proposal.id}`}
            style={styles.secondaryButton}
          >
            <RotateCcw color={palette.text} size={17} />
            <Text style={styles.secondaryButtonText}>Restore</Text>
          </TouchableOpacity>
        </View>
      ))}
    </View>
  );
}

function ProposalCard({
  proposal,
  partnerName,
  isSelecting,
  readOnly,
  showStance = true,
  sharingProposalId,
  onSelectProposal,
  onRefineProposal,
  onShareProposal,
  onRemoveProposal,
}: {
  proposal: ProposalCardDTO;
  partnerName: string;
  isSelecting?: boolean;
  readOnly?: boolean;
  showStance?: boolean;
  sharingProposalId?: string | null;
  onSelectProposal: (proposalId: string, decision: Stage4SelectionDecision, expectedVersion: number) => void;
  onRefineProposal?: (proposalId: string, description: string) => void;
  onShareProposal?: (proposalId: string) => void;
  onRemoveProposal?: (proposalId: string) => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);

  const metaLines: string[] = [];
  if (proposal.needsAddressed.length > 0) {
    metaLines.push(
      'Addresses: ' +
        proposal.needsAddressed
          .map((n) => `${n.label} (${coverageLabels[n.coverage].toLowerCase()})`)
          .join(', '),
    );
  }
  if (proposal.duration) metaLines.push(`Timing: ${proposal.duration}`);
  if (proposal.measureOfSuccess) metaLines.push(`Success: ${proposal.measureOfSuccess}`);
  // Both choose on a shared proposal once its creator shares it (H3): a draft of that kind asks no stance yet. An
  // individual commitment keeps its stance — its creator's own, which schedules their check-in.
  const awaitsShare =
    proposal.kind === Stage4ProposalKind.SHARED_PROPOSAL && !isSharedWithPartner(proposal);
  const canRemove = proposal.canRemove === true && Boolean(onRemoveProposal) && !readOnly;

  return (
    <View style={styles.proposalCard}>
      <View style={styles.proposalHeader}>
        <Text style={styles.proposalKind}>{proposalKindLabel(proposal.kind)}</Text>
        {proposal.ownerLabel && (
          <Text style={styles.ownerLabel}>{proposal.ownerLabel}</Text>
        )}
        {onRefineProposal && !readOnly && (
          <TouchableOpacity
            onPress={() => onRefineProposal(proposal.id, proposal.description)}
            accessibilityRole="button"
            accessibilityLabel={`Refine this proposal in chat`}
            testID={`stage4-proposal-refine-${proposal.id}`}
            style={styles.refineButton}
            hitSlop={8}
          >
            <RotateCcw size={14} color={palette.accent} />
            <Text style={styles.refineButtonText}>Refine this</Text>
          </TouchableOpacity>
        )}
      </View>
      <Text style={styles.proposalDescription}>{proposal.description}</Text>

      <ProposalVisibility
        proposal={proposal}
        partnerName={partnerName}
        readOnly={readOnly}
        isSharing={sharingProposalId === proposal.id}
        onShareProposal={onShareProposal}
      />

      {metaLines.map((line) => (
        <Text key={line} style={styles.proposalMeta}>
          {line}
        </Text>
      ))}

      {showStance && awaitsShare && (
        <Text style={styles.partnerState} testID={`stage4-proposal-awaits-share-${proposal.id}`}>
          Share this with {partnerName} to choose it together.
        </Text>
      )}

      {showStance && !awaitsShare && (
        <>
          <Text style={styles.stanceLabel}>Your stance</Text>
          {proposal.myEarlierDecision && (
            <Text
              style={styles.stanceNotice}
              testID={`stage4-needs-choosing-again-${proposal.id}`}
            >
              {needsChoosingAgainLabel(proposal.myEarlierDecision)}
            </Text>
          )}
          <View style={styles.segmentedControl}>
            {[
              Stage4SelectionDecision.WILLING,
              Stage4SelectionDecision.NOT_WILLING,
            ].map((decision) => {
              const selected = proposal.myDecision === decision;
              const disabled = Boolean(isSelecting || readOnly);
              return (
                <TouchableOpacity
                  key={decision}
                  style={[
                    styles.segment,
                    selected && styles.segmentSelected,
                    disabled && !selected && styles.segmentDisabled,
                  ]}
                  onPress={() => onSelectProposal(proposal.id, decision, proposal.version)}
                  disabled={disabled}
                  accessibilityRole="button"
                  accessibilityLabel={`${decisionLabels[decision]} for proposal`}
                  accessibilityState={{ selected, disabled }}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      selected && styles.segmentTextSelected,
                    ]}
                  >
                    {decisionLabels[decision]}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {proposal.partnerEarlierDecision && (
            <Text
              style={styles.partnerEarlier}
              testID={`stage4-partner-earlier-${proposal.id}`}
            >
              {earlierStanceLabel(proposal.partnerEarlierDecision)}
            </Text>
          )}
          <Text style={styles.partnerState}>
            {partnerStateLabel(partnerName, proposal.partnerDecisionVisible, proposal.partnerEarlierDecision)}
          </Text>
        </>
      )}

      {canRemove && onRemoveProposal && (
        <RemoveProposal proposal={proposal} partnerName={partnerName} onRemoveProposal={onRemoveProposal} />
      )}
    </View>
  );
}

/**
 * One coverage section (PARD-1): "Has options" (a proposal the viewer can see covers the need) with who is willing as
 * separate chips, or "Not yet addressed" with the actions that address a need.
 */
function NeedRows({
  title,
  rows,
  tone,
  partnerName = 'Partner',
  onBrainstormNeed,
  onDeclineNeed,
  onUndeclineNeed,
}: {
  title: string;
  rows: GetStage4StateResponse['coverageAudit']['covered'];
  tone: 'covered' | 'open';
  partnerName?: string;
  onBrainstormNeed?: (needLabel: string, needId: string) => void;
  onDeclineNeed?: (needId: string) => void;
  onUndeclineNeed?: (needId: string) => void;
}) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);

  if (rows.length === 0) return null;

  const showActions = tone === 'open';

  return (
    <View style={styles.coverageGroup}>
      <Text style={styles.coverageTitle}>{title}</Text>
      {rows.map((row, index) => {
        const declined = Boolean(row.userDeclinedToAddress);
        const key = row.id || `${row.label}-${index}`;
        return (
          <View key={key} style={styles.needRow}>
            <View style={[styles.needDot, styles[`${tone}Dot`]]} />
            <View style={styles.needTextWrap}>
              <Text style={[styles.needLabel, declined && styles.needLabelMuted]}>
                {row.label}
              </Text>
              {tone === 'covered' && row.id && (
                <View style={styles.chipRow}>
                  {coverageChips(row, partnerName).map((chip) => (
                    <Text key={chip.key} style={styles.chip} testID={`stage4-need-chip-${chip.key}-${row.id}`}>
                      {chip.label}
                    </Text>
                  ))}
                </View>
              )}
              {showActions && row.id && (
                declined ? (
                  <TouchableOpacity
                    onPress={() => onUndeclineNeed?.(row.id!)}
                    accessibilityRole="button"
                    accessibilityLabel={`Bring back ${row.label}`}
                    testID={`stage4-need-undecline-${row.id}`}
                  >
                    <Text style={styles.needSetAside}>
                      Set aside — tap to bring back
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <View style={styles.needActions}>
                    <TouchableOpacity
                      onPress={() => onBrainstormNeed?.(row.label, row.id!)}
                      accessibilityRole="button"
                      accessibilityLabel={`Brainstorm about ${row.label}`}
                      testID={`stage4-need-brainstorm-${row.id}`}
                      style={styles.needActionButton}
                    >
                      <Text style={styles.needActionButtonText}>Brainstorm in chat</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={() => onDeclineNeed?.(row.id!)}
                      accessibilityRole="button"
                      accessibilityLabel={`Leave ${row.label} for now`}
                      testID={`stage4-need-decline-${row.id}`}
                      style={styles.needActionButton}
                    >
                      <Text style={styles.needActionButtonText}>Leave for now</Text>
                    </TouchableOpacity>
                  </View>
                )
              )}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Waiting on the partner: their first share, or — once they shared — their choosing again (work-k5fk.39). */
function PartnerWaitingHint({ who, revising }: { who: string; revising: boolean }) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  return (
    <View style={styles.statusBlock} testID={revising ? 'stage4-partner-revising' : undefined}>
      <Text style={styles.statusText}>
        {revising
          ? `${who} is choosing again — you'll see their updated stances once they share them.`
          : `Hidden until ${who} shares too — then you'll both see at once.`}
      </Text>
    </View>
  );
}

export function Stage4RedesignFooter({
  state: rawState,
  partnerName,
  isClosing = false,
  isSharing = false,
  onShareSelections,
  onCloseStage4,
  onKeepRefiningNoOverlap,
  onBackToChat,
  closureSuggested = false,
  onDismissClosureSuggestion,
}: Stage4RedesignFooterProps) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const state = withStage4Defaults(rawState);
  const allProposals = [
    ...state.inventory.sharedProposals,
    ...state.inventory.individualCommitments,
  ];
  const mutualShared = state.inventory.sharedProposals.filter(
    (proposal) =>
      proposal.myDecision === Stage4SelectionDecision.WILLING &&
      proposal.partnerDecisionVisible === Stage4SelectionDecision.WILLING,
  );
  const canCloseShared =
    mutualShared.length > 0 && state.partnerSelectionStatus === 'SUBMITTED';
  const canCloseNoShared =
    (state.phase === Stage4Phase.OUTCOME_REVIEW ||
      state.phase === Stage4Phase.SELECTION ||
      state.phase === Stage4Phase.COVERAGE_REVIEW) &&
    state.partnerSelectionStatus === 'SUBMITTED';
  const showNoSharedClose =
    state.phase === Stage4Phase.OUTCOME_REVIEW ||
    state.phase === Stage4Phase.SELECTION ||
    state.phase === Stage4Phase.COVERAGE_REVIEW;
  const mySelectionSubmitted = state.mySelectionStatus === 'SUBMITTED';
  const partnerReady = state.partnerSelectionStatus === 'SUBMITTED';
  const who = partnerName || 'They';
  const isWalkingNeeds =
    state.walkthrough.phase === 'MY_NEEDS' ||
    state.walkthrough.phase === 'PARTNER_NEEDS';

  if (state.outcome) return null;
  if (closureSuggested) {
    return (
      <View style={styles.footerContainer}>
        <ClosureSuggestion
          isClosing={isClosing}
          partnerName={who}
          onCloseStage4={onCloseStage4}
          onDismiss={onDismissClosureSuggestion}
        />
      </View>
    );
  }
  if (isWalkingNeeds) return null;

  if (allProposals.length === 0) {
    return (
      <View style={styles.footerContainer}>
        <View style={styles.actions}>
          <View style={styles.statusBlock}>
            <Text style={styles.statusText}>
              Close this and keep brainstorming in the chat. Proposals will appear here once they are captured.
            </Text>
          </View>
          {onBackToChat && (
            <TouchableOpacity
              style={styles.secondaryButton}
              onPress={onBackToChat}
              accessibilityRole="button"
              testID="stage4-back-to-chat"
            >
              <Text style={styles.secondaryButtonText}>Back to chat</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    );
  }

  if (!mySelectionSubmitted) {
    return (
      <View style={styles.footerContainer}>
        <ShareStancesCta
          state={state}
          who={who}
          isSharing={isSharing}
          onShareSelections={onShareSelections}
          hintTestID="stage4-needs-gate-hint"
        />
      </View>
    );
  }

  // Shared stances stay shared (work-k5fk.39): to revise, choose again above; there is no pulling back.
  if (!partnerReady) {
    return (
      <View style={styles.footerContainer}>
        <View style={styles.actions}>
          <PartnerWaitingHint who={who} revising={state.partnerSelectionStatus === 'REVISING'} />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.footerContainer}>
      <CloseControls
        canCloseShared={canCloseShared}
        showNoSharedClose={showNoSharedClose}
        canCloseNoShared={canCloseNoShared}
        isClosing={isClosing}
        partnerName={who}
        onCloseStage4={onCloseStage4}
        onKeepRefiningNoOverlap={onKeepRefiningNoOverlap}
      />
    </View>
  );
}

export function Stage4RedesignPanel({
  state: rawState,
  partnerName,
  isSelecting = false,
  isClosing = false,
  isSharing = false,
  hideFooter = false,
  onSelectProposal,
  onShareSelections,
  onShareProposal,
  sharingProposalId = null,
  onRemoveProposal,
  onRestoreProposal,
  onBrainstormNeed,
  onRefineProposal,
  onKeepRefiningNoOverlap,
  onDeclineNeed,
  onUndeclineNeed,
  onMarkNeedCovered,
  onSkipNeed,
  onResetNeed,
  onBackToChat,
  onCloseStage4,
  closureSuggested = false,
  onDismissClosureSuggestion,
}: Stage4RedesignPanelProps) {
  const { palette } = useAppAppearance();
  const styles = useMemo(() => makeStyles(palette), [palette]);
  const state = withStage4Defaults(rawState);
  const partnerLabel = partnerName || 'Partner';
  const allProposals = [
    ...state.inventory.sharedProposals,
    ...state.inventory.individualCommitments,
  ];
  const mutualShared = state.inventory.sharedProposals.filter(
    (proposal) =>
      proposal.myDecision === Stage4SelectionDecision.WILLING &&
      proposal.partnerDecisionVisible === Stage4SelectionDecision.WILLING
  );
  const canCloseShared =
    mutualShared.length > 0 &&
    state.partnerSelectionStatus === 'SUBMITTED';
  const canCloseNoShared =
    (state.phase === Stage4Phase.OUTCOME_REVIEW ||
      state.phase === Stage4Phase.SELECTION ||
      state.phase === Stage4Phase.COVERAGE_REVIEW) &&
    state.partnerSelectionStatus === 'SUBMITTED';
  const showNoSharedClose =
    state.phase === Stage4Phase.OUTCOME_REVIEW ||
    state.phase === Stage4Phase.SELECTION ||
    state.phase === Stage4Phase.COVERAGE_REVIEW;
  const mySelectionSubmitted = state.mySelectionStatus === 'SUBMITTED';
  // Stances stay editable after sharing: choosing again replaces a stance (work-k5fk.39) — the shared one stays the
  // partner's to read, marked earlier, and the new one is private until shared again. Only a finalized outcome locks
  // them.
  const proposalSelectionsReadOnly = Boolean(state.outcome);

  const coverageHasRows =
    state.coverageAudit.covered.length > 0 ||
    state.coverageAudit.partial.length > 0 ||
    state.coverageAudit.open.length > 0;

  const walkthrough = state.walkthrough;
  const currentNeed = walkthrough.currentNeed;
  // Item 9: the viewer's own removed proposals, restorable wherever Remove is offered, until the session closes.
  const removedSection =
    !state.outcome && onRestoreProposal ? (
      <RemovedProposals proposals={state.inventory.removedProposals ?? []} onRestoreProposal={onRestoreProposal} />
    ) : null;

  if (!state.outcome && (walkthrough.phase === 'MY_NEEDS' || walkthrough.phase === 'PARTNER_NEEDS') && currentNeed) {
    const phaseLabel =
      walkthrough.phase === 'MY_NEEDS'
        ? `Your needs: ${walkthrough.currentIndex + 1} of ${Math.max(1, walkthrough.totalInPhase)}`
        : `Their needs: ${walkthrough.currentIndex + 1} of ${Math.max(1, walkthrough.totalInPhase)}`;
    const hasProposal = walkthrough.proposalGroups.some((group) => group.proposals.length > 0);
    const phaseNeeds = walkthrough.phase === 'MY_NEEDS' ? walkthrough.ownNeeds : walkthrough.partnerNeeds;
    const previousNeeds = phaseNeeds.filter(
      (need) => need.id !== currentNeed.id && (need.status === 'covered' || need.status === 'skipped')
    );

    return (
      <View style={styles.container} testID="stage4-redesign-panel">
        <View style={styles.walkthroughHeader}>
          <View>
            <Text style={styles.walkthroughTitle}>Working toward agreements</Text>
            <Text style={styles.walkthroughProgress}>{phaseLabel}</Text>
          </View>
        </View>

        <View style={styles.card}>
          <Text style={styles.sectionTitle}>
            {walkthrough.phase === 'MY_NEEDS' ? 'Need' : `${partnerLabel}'s need`}
          </Text>
          <Text style={styles.focusNeedText}>{currentNeed.label}</Text>
          <Text style={styles.emptyText}>
            {walkthrough.phase === 'MY_NEEDS'
              ? "Let's look at options for this need."
              : "Here's what might be relevant for you."}
          </Text>
        </View>

        {walkthrough.proposalGroups.map((group) => (
          <View key={group.key} style={styles.card}>
            <Text style={styles.sectionTitle}>{group.title}</Text>
            {group.proposals.length === 0 ? (
              <Text style={styles.emptyText}>No options in this group yet.</Text>
            ) : (
              group.proposals.map((proposal) => (
                <ProposalCard
                  key={proposal.id}
                  proposal={proposal}
                  partnerName={partnerLabel}
                  isSelecting={isSelecting}
                  readOnly={proposalSelectionsReadOnly || Boolean(group.readOnly)}
                  showStance={false}
                  sharingProposalId={sharingProposalId}
                  onSelectProposal={onSelectProposal}
                  onRefineProposal={group.readOnly ? undefined : onRefineProposal}
                  onShareProposal={onShareProposal}
                  onRemoveProposal={group.readOnly ? undefined : onRemoveProposal}
                />
              ))
            )}
          </View>
        ))}

        {removedSection}

        <View style={styles.actions}>
          {!hasProposal ? (
            <View style={styles.statusBlock} testID="stage4-current-need-chat-guidance">
              <Text style={styles.statusText}>
                Keep brainstorming in the chat. When something feels workable, it will appear here.
              </Text>
            </View>
          ) : (
            <TouchableOpacity
              style={styles.primaryButton}
              onPress={() => onMarkNeedCovered?.(currentNeed.id)}
              accessibilityRole="button"
              testID="stage4-current-need-covered"
            >
              <Text style={styles.primaryButtonText}>
                {walkthrough.phase === 'MY_NEEDS' ? 'This need feels covered' : 'Continue'}
              </Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={styles.tertiaryButton}
            onPress={() => onSkipNeed?.(currentNeed.id)}
            accessibilityRole="button"
            testID="stage4-current-need-skip"
          >
            <Text style={styles.tertiaryButtonText}>Skip this need for now</Text>
          </TouchableOpacity>
        </View>

        {previousNeeds.length > 0 && (
          <View style={styles.referenceBlock} testID="stage4-previous-needs">
            <Text style={styles.referenceTitle}>Already reviewed</Text>
            {previousNeeds.map((need) => (
              <View key={need.id} style={styles.referenceRow}>
                <Text style={styles.referenceText}>{need.label}</Text>
                <Text style={styles.referenceStatus}>
                  {need.status === 'covered' ? 'Covered' : 'Skipped'}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>
    );
  }

  if (!state.outcome && walkthrough.phase === 'QUALITY_REVIEW') {
    if (allProposals.length === 0) {
      const reviewedNeeds = [...walkthrough.ownNeeds, ...walkthrough.partnerNeeds].filter(
        (need) => need.status === 'covered' || need.status === 'skipped'
      );

      return (
        <View style={styles.container} testID="stage4-redesign-panel">
          <View style={styles.walkthroughHeader}>
            <View>
              <Text style={styles.walkthroughTitle}>Keep brainstorming</Text>
              <Text style={styles.walkthroughProgress}>No options have been captured yet.</Text>
            </View>
          </View>
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>Next step</Text>
            <Text style={styles.emptyText}>
              Close this and keep talking in the chat. When something feels workable, it will appear here for review.
            </Text>
          </View>
          {removedSection}
          {reviewedNeeds.length > 0 && onResetNeed && (
            <View style={styles.card} testID="stage4-empty-review-needs">
              <Text style={styles.sectionTitle}>Go back to a need</Text>
              {reviewedNeeds.map((need) => (
                <TouchableOpacity
                  key={need.id}
                  style={styles.secondaryButton}
                  onPress={() => onResetNeed(need.id)}
                  accessibilityRole="button"
                  testID={`stage4-reset-need-${need.id}`}
                >
                  <RotateCcw color={palette.text} size={17} />
                  <Text style={styles.secondaryButtonText}>{need.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
          {!hideFooter && (
            <Stage4RedesignFooter
              state={state}
              partnerName={partnerName}
              isClosing={isClosing}
              isSharing={isSharing}
              onShareSelections={onShareSelections}
              onKeepRefiningNoOverlap={onKeepRefiningNoOverlap}
              onBackToChat={onBackToChat}
              onCloseStage4={onCloseStage4}
              closureSuggested={closureSuggested}
              onDismissClosureSuggestion={onDismissClosureSuggestion}
            />
          )}
        </View>
      );
    }

    return (
      <View style={styles.container} testID="stage4-redesign-panel">
        <View style={styles.walkthroughHeader}>
          <View>
            <Text style={styles.walkthroughTitle}>Review agreements</Text>
            <Text style={styles.walkthroughProgress}>Check whether these are concrete enough to try.</Text>
          </View>
        </View>
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Options to consider</Text>
          {allProposals.length === 0 ? (
            <Text style={styles.emptyText}>No proposals captured yet.</Text>
          ) : (
            allProposals.map((proposal) => {
              const warning = walkthrough.qualityWarnings.find((item) => item.proposalId === proposal.id);
              return (
                <View key={proposal.id}>
                  <ProposalCard
                    proposal={proposal}
                    partnerName={partnerLabel}
                    isSelecting={isSelecting}
                    readOnly={proposalSelectionsReadOnly}
                    sharingProposalId={sharingProposalId}
                    onSelectProposal={onSelectProposal}
                    onRefineProposal={onRefineProposal}
                    onShareProposal={onShareProposal}
                    onRemoveProposal={onRemoveProposal}
                  />
                  {warning && (
                    <Text style={styles.actionHint}>{warning.warning} {warning.suggestedRevision}</Text>
                  )}
                </View>
              );
            })
          )}
        </View>
        {removedSection}
        {!hideFooter && (
          <Stage4RedesignFooter
            state={state}
            partnerName={partnerName}
            isClosing={isClosing}
            isSharing={isSharing}
            onShareSelections={onShareSelections}
            onCloseStage4={onCloseStage4}
            onKeepRefiningNoOverlap={onKeepRefiningNoOverlap}
            closureSuggested={closureSuggested}
            onDismissClosureSuggestion={onDismissClosureSuggestion}
          />
        )}
      </View>
    );
  }

  return (
    <View style={styles.container} testID="stage4-redesign-panel">
      <Text style={styles.intro}>
        Proposals from your conversation start as drafts only you can see. Share each one when it is ready.
      </Text>

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>Proposals</Text>
        {allProposals.length === 0 ? (
          <Text style={styles.emptyText}>No proposals captured yet.</Text>
        ) : (
          allProposals.map((proposal) => (
            <ProposalCard
              key={proposal.id}
              proposal={proposal}
              partnerName={partnerLabel}
              isSelecting={isSelecting}
              readOnly={proposalSelectionsReadOnly}
              sharingProposalId={sharingProposalId}
              onSelectProposal={onSelectProposal}
              onRefineProposal={onRefineProposal}
              onShareProposal={onShareProposal}
              onRemoveProposal={onRemoveProposal}
            />
          ))
        )}
      </View>

      {removedSection}

      <View style={styles.card}>
        <Text style={styles.sectionTitle}>How your needs are addressed</Text>
        {coverageHasRows ? (
          <>
            <NeedRows
              title="Has options"
              rows={[...state.coverageAudit.covered, ...state.coverageAudit.partial]}
              tone="covered"
              partnerName={partnerLabel}
            />
            <NeedRows
              title="Not yet addressed"
              rows={state.coverageAudit.open}
              tone="open"
              onBrainstormNeed={onBrainstormNeed}
              onDeclineNeed={onDeclineNeed}
              onUndeclineNeed={onUndeclineNeed}
            />
          </>
        ) : (
          <Text style={styles.emptyText}>
            This will appear once your needs are mapped.
          </Text>
        )}
      </View>

      {state.outcome && (
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>
            {state.outcome.kind === Stage4ClosureKind.SHARED_AGREEMENT
              ? 'Shared agreement outcome'
              : 'No shared agreement outcome'}
          </Text>
          <Text style={styles.outcomeReason}>{outcomeReasonLabel(state.outcome.reason)}</Text>
          <Text style={styles.outcomeSummary}>{state.outcome.summary}</Text>
          {state.outcome.agreements.map((agreement) => (
            <View key={agreement.id} style={styles.outcomeItem}>
              <Text style={styles.outcomeItemText}>{agreement.description}</Text>
            </View>
          ))}
          {state.outcome.openNeeds.length > 0 && (
            <Text style={styles.outcomeMeta}>
              Open needs carried forward: {state.outcome.openNeeds.map((need) => need.label).join(', ')}
            </Text>
          )}
        </View>
      )}

      {!hideFooter && !state.outcome && (() => {
        const partnerReady = state.partnerSelectionStatus === 'SUBMITTED';
        const who = partnerName || 'They';

        // The chat suggested closing (AI-12): the confirm comes first; nothing closes without the tap.
        if (closureSuggested) {
          return (
            <ClosureSuggestion
              isClosing={isClosing}
              partnerName={who}
              onCloseStage4={onCloseStage4}
              onDismiss={onDismissClosureSuggestion}
            />
          );
        }

        // (a) No proposals yet.
        if (allProposals.length === 0) {
          return (
            <View style={styles.statusBlock}>
              <Text style={styles.statusText}>
                Proposals will appear here as your conversation develops them.
              </Text>
            </View>
          );
        }

        // (b) I haven't shared yet → the Share CTA, disabled until every shared proposal has a stance and every need
        // has an option or is set aside, with a hint about what's missing.
        if (!mySelectionSubmitted) {
          return (
            <ShareStancesCta
              state={state}
              who={who}
              isSharing={isSharing}
              onShareSelections={onShareSelections}
              hintTestID="stage4-needs-gate-hint-inline"
            />
          );
        }

        // (c) I've shared but partner hasn't, or is choosing again → waiting state. Shared stances stay shared
        // (work-k5fk.39): to revise, choose again above; there is no pulling back.
        if (!partnerReady) {
          return (
            <View style={styles.actions}>
              <PartnerWaitingHint who={who} revising={state.partnerSelectionStatus === 'REVISING'} />
            </View>
          );
        }

        // (d) Both shared → close buttons.
        return (
          <CloseControls
            canCloseShared={canCloseShared}
            showNoSharedClose={showNoSharedClose}
            canCloseNoShared={canCloseNoShared}
            isClosing={isClosing}
            partnerName={who}
            onCloseStage4={onCloseStage4}
            onKeepRefiningNoOverlap={onKeepRefiningNoOverlap}
          />
        );
      })()}

      {state.phase === Stage4Phase.CLOSED_NO_SHARED_AGREEMENT && (
        <View style={styles.closedNote}>
          <XCircle color={palette.warning} size={18} />
          <Text style={styles.closedNoteText}>
            This is a valid close. Passive Tending re-entry remains available.
          </Text>
        </View>
      )}
    </View>
  );
}

type Palette = ReturnType<typeof useAppAppearance>['palette'];

const makeStyles = (palette: Palette) => StyleSheet.create({
  container: {
    paddingHorizontal: 16,
    paddingTop: 8,
    paddingBottom: 16,
    gap: 16,
  },
  intro: {
    color: palette.textMuted,
    fontSize: 14,
    lineHeight: 20,
    paddingHorizontal: 4,
  },
  walkthroughHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 4,
  },
  walkthroughTitle: {
    color: palette.text,
    fontSize: 18,
    fontWeight: '700',
  },
  walkthroughProgress: {
    color: palette.textMuted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 2,
  },
  focusNeedText: {
    color: palette.text,
    fontSize: 17,
    lineHeight: 24,
    fontWeight: '600',
    marginBottom: 8,
  },
  card: {
    backgroundColor: palette.bgElev,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: palette.border,
    padding: 14,
  },
  sectionTitle: {
    color: palette.text,
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 12,
  },
  emptyText: {
    color: palette.textMuted,
    fontSize: 14,
    lineHeight: 20,
  },
  proposalCard: {
    backgroundColor: palette.bgPane,
    borderRadius: 10,
    padding: 12,
    marginBottom: 10,
  },
  proposalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    gap: 8,
    marginBottom: 6,
  },
  proposalKind: {
    color: palette.accentText,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  ownerLabel: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '600',
  },
  proposalVisibility: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 6,
  },
  proposalVisibilityText: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '600',
    flexShrink: 1,
  },
  proposalDescription: {
    color: palette.text,
    fontSize: 15,
    lineHeight: 21,
  },
  proposalMeta: {
    color: palette.textMuted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 6,
  },
  stanceLabel: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '600',
    marginTop: 14,
    marginBottom: 6,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  segmentedControl: {
    flexDirection: 'row',
    backgroundColor: palette.bgElev,
    borderRadius: 10,
    padding: 3,
  },
  segment: {
    flex: 1,
    paddingVertical: 9,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  segmentSelected: {
    backgroundColor: palette.accent,
  },
  segmentDisabled: {
    opacity: 0.5,
  },
  segmentText: {
    color: palette.text,
    fontSize: 13,
    fontWeight: '600',
  },
  segmentTextSelected: {
    color: palette.bg,
    fontWeight: '700',
  },
  partnerState: {
    color: palette.textMuted,
    fontSize: 12,
    marginTop: 8,
    fontStyle: 'italic',
  },
  partnerEarlier: {
    color: palette.textMuted,
    fontSize: 12,
    marginTop: 8,
    textDecorationLine: 'line-through',
  },
  stanceNotice: {
    color: palette.text,
    fontSize: 13,
    lineHeight: 18,
    marginBottom: 8,
  },
  coverageGroup: {
    marginBottom: 12,
  },
  coverageTitle: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '700',
    marginBottom: 8,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  needRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginBottom: 8,
  },
  needDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginTop: 6,
  },
  coveredDot: {
    backgroundColor: palette.success,
  },
  openDot: {
    backgroundColor: palette.danger,
  },
  needTextWrap: {
    flex: 1,
  },
  needLabel: {
    color: palette.text,
    fontSize: 14,
    lineHeight: 19,
  },
  needLabelMuted: {
    color: palette.textMuted,
    textDecorationLine: 'line-through',
  },
  needActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 6,
  },
  needActionButton: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: palette.border,
    backgroundColor: palette.bgElev,
  },
  needActionButtonText: {
    color: palette.text,
    fontSize: 12,
    fontWeight: '600',
  },
  refineButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: palette.accent,
    marginLeft: 'auto',
  },
  refineButtonText: {
    color: palette.accent,
    fontSize: 11,
    fontWeight: '600',
  },
  removeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 4,
    marginTop: 10,
    paddingVertical: 4,
  },
  removeButtonText: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '600',
  },
  removeConfirm: {
    marginTop: 10,
    gap: 4,
  },
  removeConfirmText: {
    color: palette.text,
    fontSize: 13,
    lineHeight: 18,
  },
  removedRow: {
    gap: 8,
    paddingVertical: 8,
  },
  removedText: {
    color: palette.textMuted,
    fontSize: 14,
    lineHeight: 20,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  chip: {
    color: palette.textMuted,
    fontSize: 11,
    fontWeight: '600',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: 'hidden',
    backgroundColor: palette.chipBg,
  },
  needSetAside: {
    color: palette.textMuted,
    fontSize: 12,
    fontStyle: 'italic',
    marginTop: 4,
  },
  outcomeReason: {
    color: palette.accentText,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 6,
  },
  outcomeSummary: {
    color: palette.text,
    fontSize: 14,
    lineHeight: 20,
  },
  outcomeItem: {
    backgroundColor: palette.bgPane,
    borderRadius: 8,
    padding: 10,
    marginTop: 10,
  },
  outcomeItemText: {
    color: palette.text,
    fontSize: 14,
    lineHeight: 19,
  },
  outcomeMeta: {
    color: palette.textMuted,
    fontSize: 13,
    lineHeight: 18,
    marginTop: 10,
  },
  footerContainer: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    borderTopWidth: 1,
    borderTopColor: palette.border,
    backgroundColor: palette.bgPane,
  },
  actions: {
    gap: 10,
  },
  statusBlock: {
    backgroundColor: palette.bgElev,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: palette.border,
    padding: 14,
  },
  statusText: {
    color: palette.text,
    fontSize: 14,
    lineHeight: 20,
  },
  primaryButton: {
    minHeight: 48,
    borderRadius: 12,
    backgroundColor: palette.accent,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 14,
  },
  primaryButtonDisabled: {
    backgroundColor: palette.chipBg,
  },
  primaryButtonText: {
    color: palette.bg,
    fontSize: 15,
    fontWeight: '700',
  },
  secondaryButton: {
    minHeight: 48,
    borderRadius: 12,
    backgroundColor: palette.bgElev,
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 14,
  },
  secondaryButtonDisabled: {
    opacity: 0.6,
  },
  secondaryButtonText: {
    color: palette.text,
    fontSize: 15,
    fontWeight: '600',
  },
  tertiaryButton: {
    minHeight: 40,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
  },
  tertiaryButtonText: {
    color: palette.textMuted,
    fontSize: 14,
    fontWeight: '600',
  },
  referenceBlock: {
    paddingHorizontal: 4,
    paddingTop: 4,
    gap: 8,
  },
  referenceTitle: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  referenceRow: {
    borderTopWidth: 1,
    borderTopColor: palette.border,
    paddingTop: 8,
    gap: 3,
  },
  referenceText: {
    color: palette.textMuted,
    fontSize: 13,
    lineHeight: 18,
  },
  referenceStatus: {
    color: palette.textFaint,
    fontSize: 12,
    fontWeight: '600',
  },
  disabledButtonText: {
    color: palette.textFaint,
  },
  actionHint: {
    color: palette.textMuted,
    fontSize: 12,
    lineHeight: 17,
    textAlign: 'center',
  },
  closeConfirmTitle: {
    color: palette.text,
    fontSize: 15,
    fontWeight: '700',
  },
  closeConfirmCopy: {
    color: palette.textMuted,
    fontSize: 13,
    lineHeight: 19,
  },
  dateLabel: {
    color: palette.textMuted,
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  dateInput: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: palette.border,
    paddingHorizontal: 12,
    color: palette.text,
    fontSize: 15,
    backgroundColor: palette.bgPane,
  },
  closedNote: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: palette.warning,
    padding: 12,
  },
  closedNoteText: {
    flex: 1,
    color: palette.text,
    fontSize: 13,
    lineHeight: 18,
  },
});

export default Stage4RedesignPanel;
