/**
 * The chat surface's prompt to open the Stage 4 drawer once proposals exist (H3, work-3q76). Drafts are the viewer's
 * alone: they are never "on the table", and stances are asked on shared proposals only.
 */
import { GetStage4StateResponse, Stage4SelectionDecision } from '@meet-without-fear/shared';
import { allMyDecisionsMade, hasOnlyDrafts, isOwnProposal, isSharedWithPartner, proposalsToChooseOn } from './proposalPanel';

export interface Stage4ReviewPrompt {
  title: string;
  subtitle: string;
  label: string;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Null once the session has an outcome: the chat surface needs no prompt then. */
export function stage4ReviewPrompt(state: GetStage4StateResponse, partnerName: string | null | undefined): Stage4ReviewPrompt | null {
  if (state.outcome) return null;
  const who = partnerName || 'them';
  const mineSubmitted = state.mySelectionStatus === 'SUBMITTED';
  const partnerSubmitted = state.partnerSelectionStatus === 'SUBMITTED';

  if (!mineSubmitted && hasOnlyDrafts(state)) {
    const drafts = [...state.inventory.sharedProposals, ...state.inventory.individualCommitments].filter(
      (p) => isOwnProposal(p) && !isSharedWithPartner(p)
    ).length;
    return {
      title: `${plural(drafts, 'draft', 'drafts')} only you can see`,
      subtitle: `Share one with ${who} when it is ready.`,
      label: 'Review',
    };
  }
  if (!mineSubmitted && !allMyDecisionsMade(state)) {
    return {
      title: `${plural(proposalsToChooseOn(state).length, 'shared proposal', 'shared proposals')} to review`,
      subtitle: 'Take a stance on each shared proposal when you’re ready.',
      label: 'Review',
    };
  }
  if (!mineSubmitted) {
    return { title: 'Ready to share your stances', subtitle: `Open this to share them with ${who}.`, label: 'Review & share' };
  }
  if (!partnerSubmitted) {
    return { title: `Waiting for ${who}`, subtitle: `You'll know as soon as ${who} shares.`, label: 'Review' };
  }
  const hasMutualWilling = state.inventory.sharedProposals.some(
    (p) =>
      p.myDecision === Stage4SelectionDecision.WILLING && p.partnerDecisionVisible === Stage4SelectionDecision.WILLING
  );
  if (hasMutualWilling) {
    return {
      title: `You and ${who} agree on at least one proposal`,
      subtitle: 'Open this to close with a shared agreement.',
      label: 'Review & close',
    };
  }
  return {
    title: `${who} has shared too`,
    subtitle: 'No mutual “willing” yet — open this to see your options.',
    label: 'Review',
  };
}
