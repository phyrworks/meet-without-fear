/**
 * Applying stream metadata to the query cache.
 *
 * When the model's tool call arrives mid-stream, some of it must reach the UI
 * immediately (so panels open while text is still streaming) and some of it
 * must be refetched from the server (because the authoritative record is
 * written server-side).
 *
 * The split matters: broad invalidation during an active stream races the
 * optimistic writes and makes indicators flicker, so the direct-write path is
 * kept deliberately narrow and the invalidation path is kept explicit.
 *
 * The nested cache transforms are exported separately because they are pure and
 * the nesting is where mistakes hide — writing to the wrong depth silently
 * no-ops rather than throwing.
 */

import type { QueryKey } from '@tanstack/react-query';
import type { StreamMetadata } from '@meet-without-fear/shared';
import { sessionKeys, stageKeys } from '../../hooks/queryKeys';

type UnknownRecord = Record<string, unknown>;

/**
 * Seed the empathy draft the model just proposed.
 *
 * `readyToShare` is forced false: a freshly proposed draft has not been
 * consented to, and inheriting a stale `true` here would let the previous
 * draft's consent carry over to new text the user has not seen.
 */
export function withProposedEmpathyDraft(
  old: UnknownRecord | undefined,
  proposedEmpathyStatement: string
): UnknownRecord {
  // work-99k2: a pre-join draft awaiting its author's review is replaced only
  // by their explicit choice — the server skips this autosave too.
  if (old?.preJoinReview) return old;
  return {
    ...old,
    draft: {
      ...(old?.draft as UnknownRecord | undefined),
      content: proposedEmpathyStatement,
      readyToShare: false,
    },
    // work-99k2: no consent before the partner has joined.
    canConsent: !old?.awaitingPartner,
    alreadyConsented: false,
    // work-9309: the AI's proposal ends a reopen's wait (the server's autosave
    // moves the draft's last write past the opener).
    awaitingRevision: false,
  };
}

/**
 * Mark the AI's "Do you feel heard?" offer on the caller's progress — the session state
 * (`progress.myProgress`) or the progress query (`myProgress`), whichever `old` is. The server
 * persists the same fact (conversation_read_state.feel_heard_offered_at, work-k5fk.34), so a
 * reload or another device reads it back from GET /sessions/:id/state; this write shows the card
 * before that refetch. A cache with no progress yet is left alone.
 */
export function withFeelHeardCheckOffered(old: UnknownRecord | undefined): UnknownRecord | undefined {
  if (!old) return old;
  const progress = old.progress as UnknownRecord | undefined;
  if (progress?.myProgress) {
    return {
      ...old,
      progress: { ...progress, myProgress: { ...(progress.myProgress as UnknownRecord), feelHeardCheckOffered: true } },
    };
  }
  if (old.myProgress) {
    return { ...old, myProgress: { ...(old.myProgress as UnknownRecord), feelHeardCheckOffered: true } };
  }
  return old;
}

/**
 * Keys to refetch because the metadata references state the server owns.
 *
 * Intentionally narrow. Anything that can be written directly is written
 * directly (see `streamMetadataCacheWrites`) — invalidating during an active
 * stream overwrites in-flight optimistic updates and makes panels flicker.
 */
export function metadataInvalidationKeys(
  sessionId: string,
  metadata: StreamMetadata
): QueryKey[] {
  const keys: QueryKey[] = [];

  // Stage 3 needs are persisted server-side as a structured card, so the
  // cache cannot be updated from the metadata alone.
  if (metadata.proposedNeeds && metadata.proposedNeeds.length > 0) {
    keys.push(stageKeys.progress(sessionId), sessionKeys.state(sessionId));
  }

  if (
    metadata.stage4Proposals ||
    metadata.stage4WalkthroughAction ||
    metadata.stage4Capture
  ) {
    keys.push(
      stageKeys.stage4(sessionId),
      stageKeys.strategies(sessionId),
      stageKeys.agreements(sessionId),
      stageKeys.progress(sessionId)
    );
  }

  return keys;
}

/** A direct cache write: apply `update` to whatever is at `queryKey`. */
export interface StreamMetadataCacheWrite {
  queryKey: QueryKey;
  update: (old: UnknownRecord | undefined) => UnknownRecord | undefined;
}

/**
 * The direct cache writes implied by this metadata, in application order.
 *
 * Returned rather than applied so the policy can be tested without a query
 * client, and so the caller keeps a single place where cache mutation happens.
 */
export function streamMetadataCacheWrites(
  sessionId: string,
  metadata: StreamMetadata
): StreamMetadataCacheWrite[] {
  const writes: StreamMetadataCacheWrite[] = [];

  // The AI's feel-heard offer: the server persists it (owner decision 2026-11-25,
  // work-k5fk.34), and the card is derived from the cached progress
  // (feelHeardCheckOffered) — written here so it shows mid-stream.
  if (metadata.offerFeelHeardCheck === true) {
    writes.push(
      { queryKey: sessionKeys.state(sessionId), update: withFeelHeardCheckOffered },
      { queryKey: stageKeys.progress(sessionId), update: withFeelHeardCheckOffered }
    );
  }

  if (metadata.proposedEmpathyStatement) {
    const statement = metadata.proposedEmpathyStatement;
    writes.push({
      // Must be stageKeys.empathyDraft — this is the key useEmpathyDraft reads.
      queryKey: stageKeys.empathyDraft(sessionId),
      update: (old) => withProposedEmpathyDraft(old, statement),
    });
  }

  // A Stage 4 turn's closure suggestion (AI-12, owner decision Q4): content-free, and the latest turn decides. The
  // panel offers the confirm; the session closes only on the participant's tap (POST /stage4/close).
  if (metadata.stage4Capture) {
    const suggested = metadata.stage4Capture.closureSuggested === true;
    writes.push({
      queryKey: stageKeys.stage4ClosureSuggestion(sessionId),
      update: () => ({ suggested }),
    });
  }

  return writes;
}
