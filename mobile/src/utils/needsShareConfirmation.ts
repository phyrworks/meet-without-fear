/**
 * The Send confirmation of the Stage 3 needs list (M7): the owner reads the exact text their partner
 * will read for each need (an AI rewrite of the need, from the share preview) before they send it.
 */
import type { SharedNeedTextDTO } from '@meet-without-fear/shared';
import { ApiClientError } from '../lib/api';

export function needsShareConfirmation(
  partnerName: string | undefined,
  needs: SharedNeedTextDTO[]
): { title: string; message: string } {
  const reader = partnerName || 'Your partner';
  const lines = needs.map((need) => `• ${need.sharedText}`).join('\n');
  return {
    title: 'Send these needs?',
    message: `${reader} will read:\n\n${lines}\n\nYou will not be able to edit these needs after sending.`,
  };
}

/**
 * Why a share did not go through. A 400 carries the server's reason, such as needs that changed
 * since the preview: tapping Send again previews them again.
 */
export function needsShareErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError && error.status === 400) return error.message;
  return 'Your needs were not sent. Please try again.';
}
