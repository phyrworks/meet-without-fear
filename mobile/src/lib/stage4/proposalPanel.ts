/**
 * What the Stage 4 panel derives from the server's state (H3, PARD-1, work-3q76). Every flag it reads (`isShared`,
 * `canShare`, `canRemove`, `hasProposal`, the willing flags) is the server's; nothing here re-decides who may see or do
 * what.
 */
import type { GetStage4StateResponse, ProposalCardDTO } from '@meet-without-fear/shared';

type CoverageRow = GetStage4StateResponse['coverageAudit']['open'][number];

/** The viewer made it: their own proposal of either kind. */
export function isOwnProposal(proposal: ProposalCardDTO): boolean {
  return proposal.sourceLabel === 'YOU' || proposal.ownerLabel === 'You';
}

/**
 * The partner can read it. False unless the server says so: a card without the flag is never shown as shared.
 */
export function isSharedWithPartner(proposal: ProposalCardDTO): boolean {
  return proposal.isShared === true;
}

/** The proposals both choose on: shared-kind proposals the partner can read. */
export function proposalsToChooseOn(state: GetStage4StateResponse): ProposalCardDTO[] {
  return state.inventory.sharedProposals.filter(isSharedWithPartner);
}

/** The viewer has a stance on every proposal both choose on, and there is at least one. */
export function allMyDecisionsMade(state: GetStage4StateResponse): boolean {
  const proposals = proposalsToChooseOn(state);
  return proposals.length > 0 && proposals.every((p) => Boolean(p.myDecision));
}

/** The viewer has drafts and nothing shared to choose on yet. */
export function hasOnlyDrafts(state: GetStage4StateResponse): boolean {
  const all = [...state.inventory.sharedProposals, ...state.inventory.individualCommitments];
  return proposalsToChooseOn(state).length === 0 && all.some((p) => isOwnProposal(p) && !isSharedWithPartner(p));
}

/** A need has a proposal the viewer can see: their own draft counts on their own screen (owner decision Q3). */
export function needHasProposal(row: CoverageRow): boolean {
  return row.hasProposal ?? row.coveringProposalIds.length > 0;
}

/** The share gate: every need has a proposal the viewer can see, or the viewer set it aside. */
export function allNeedsAddressedOrDeclined(state: GetStage4StateResponse): boolean {
  const { covered, partial, open } = state.coverageAudit;
  return [...covered, ...partial, ...open].every((row) => needHasProposal(row) || Boolean(row.userDeclinedToAddress));
}

export interface CoverageChip {
  key: 'you-willing' | 'partner-willing' | 'draft-only';
  label: string;
}

/** The chips under a need with options. The partner's appears only when the server sends `partnerWilling: true`. */
export function coverageChips(row: CoverageRow, partnerName: string): CoverageChip[] {
  const chips: CoverageChip[] = [];
  if (row.iAmWilling) chips.push({ key: 'you-willing', label: 'you: willing' });
  if (row.partnerWilling === true) chips.push({ key: 'partner-willing', label: `${partnerName}: willing` });
  if (row.onlyMyDrafts) chips.push({ key: 'draft-only', label: 'only your draft, not shared yet' });
  return chips;
}
