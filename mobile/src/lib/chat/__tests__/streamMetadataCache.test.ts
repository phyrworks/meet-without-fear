import type { StreamMetadata } from '@meet-without-fear/shared';
import { sessionKeys, stageKeys } from '../../../hooks/queryKeys';
import {
  metadataInvalidationKeys,
  streamMetadataCacheWrites,
  withProposedEmpathyDraft,
} from '../streamMetadataCache';

const SESSION = 'session-1';
const serialize = (keys: readonly unknown[]) => keys.map((k) => JSON.stringify(k));

describe('withProposedEmpathyDraft', () => {
  it('writes the proposed content and enables consent', () => {
    const result = withProposedEmpathyDraft(undefined, 'I hear that you felt dismissed.');

    expect(result).toMatchObject({
      draft: { content: 'I hear that you felt dismissed.', readyToShare: false },
      canConsent: true,
      alreadyConsented: false,
    });
  });

  it('never inherits a stale readyToShare from the previous draft', () => {
    // Consent must not carry over to text the user has not seen.
    const result = withProposedEmpathyDraft(
      { draft: { content: 'old text', readyToShare: true }, alreadyConsented: true },
      'new text'
    ) as Record<string, any>;

    expect(result.draft.content).toBe('new text');
    expect(result.draft.readyToShare).toBe(false);
    expect(result.alreadyConsented).toBe(false);
  });

  it('never enables consent while the partner has not joined (work-99k2)', () => {
    const result = withProposedEmpathyDraft({ awaitingPartner: true, canConsent: false, draft: null }, 'new') as Record<
      string,
      any
    >;

    expect(result.draft.content).toBe('new');
    expect(result.canConsent).toBe(false);
    expect(result.awaitingPartner).toBe(true);
  });

  it('leaves a pre-join draft awaiting its review untouched (work-99k2)', () => {
    const old = {
      draft: { content: 'written before the join', readyToShare: true },
      canConsent: true,
      alreadyConsented: false,
      preJoinReview: { writtenAt: '2026-11-03T09:00:00.000Z', partnerJoinedAt: '2026-11-04T09:00:00.000Z' },
    };

    expect(withProposedEmpathyDraft(old, 'a newer AI proposal')).toBe(old);
  });

  it('ends a reopen’s wait: the AI has proposed (work-9309)', () => {
    const old = {
      draft: { content: 'written before the join', readyToShare: false },
      preJoinReview: null,
      awaitingRevision: true,
    };
    expect(withProposedEmpathyDraft(old, 'the revision')).toMatchObject({
      draft: { content: 'the revision' },
      awaitingRevision: false,
    });
  });

  it('preserves unrelated fields on the existing draft', () => {
    const result = withProposedEmpathyDraft(
      { draft: { content: 'old', draftId: 'd1' }, otherField: 42 },
      'new'
    ) as Record<string, any>;

    expect(result.draft.draftId).toBe('d1');
    expect(result.otherField).toBe(42);
  });
});

describe('streamMetadataCacheWrites', () => {
  it('writes nothing for metadata that carries no cacheable state', () => {
    expect(streamMetadataCacheWrites(SESSION, {} as StreamMetadata)).toEqual([]);
  });

  it('marks the feel-heard offer on the cached progress: session state and progress (work-k5fk.34)', () => {
    const writes = streamMetadataCacheWrites(SESSION, { offerFeelHeardCheck: true } as StreamMetadata);
    expect(serialize(writes.map((w) => w.queryKey))).toEqual(
      serialize([sessionKeys.state(SESSION), stageKeys.progress(SESSION)])
    );
    const state = { session: { id: SESSION }, progress: { myProgress: { stage: 1, milestones: {} } } };
    expect(writes[0].update(state)).toEqual({
      session: { id: SESSION },
      progress: { myProgress: { stage: 1, milestones: {}, feelHeardCheckOffered: true } },
    });
    expect(writes[1].update({ myProgress: { stage: 1 } })).toEqual({
      myProgress: { stage: 1, feelHeardCheckOffered: true },
    });
    // Nothing cached yet: left alone (the refetch brings the persisted offer).
    expect(writes[0].update(undefined)).toBeUndefined();
  });

  it('targets the empathy draft key that useEmpathyDraft reads', () => {
    const writes = streamMetadataCacheWrites(SESSION, {
      proposedEmpathyStatement: 'text',
    } as StreamMetadata);

    expect(writes).toHaveLength(1);
    expect(writes[0].queryKey).toEqual(stageKeys.empathyDraft(SESSION));
    expect(writes[0].update(undefined)).toMatchObject({
      draft: { content: 'text' },
    });
  });

  it('emits the feel-heard writes and the empathy draft write when the metadata carries both', () => {
    const writes = streamMetadataCacheWrites(SESSION, {
      offerFeelHeardCheck: true,
      proposedEmpathyStatement: 'text',
    } as StreamMetadata);

    expect(serialize(writes.map((w) => w.queryKey))).toEqual(
      serialize([sessionKeys.state(SESSION), stageKeys.progress(SESSION), stageKeys.empathyDraft(SESSION)])
    );
  });

  it('ignores an empty proposed statement', () => {
    expect(
      streamMetadataCacheWrites(SESSION, { proposedEmpathyStatement: '' } as StreamMetadata)
    ).toEqual([]);
  });
});

// AI-12, owner decision Q4: a chat turn never closes the session; it may suggest closing, content-free, and the
// panel offers the confirm. The latest Stage 4 turn decides whether the suggestion stands.
describe('the Stage 4 closure suggestion', () => {
  const write = (stage4Capture: Record<string, unknown>) =>
    streamMetadataCacheWrites(SESSION, { stage4Capture } as unknown as StreamMetadata).find(
      (w) => JSON.stringify(w.queryKey) === JSON.stringify(stageKeys.stage4ClosureSuggestion(SESSION))
    );

  it('records a suggestion the turn made, and only the flag', () => {
    const w = write({ appliedOperationCount: 1, closureSuggested: true });
    expect(w?.update(undefined)).toEqual({ suggested: true });
  });

  it('clears an earlier suggestion when the latest turn makes none', () => {
    expect(write({ appliedOperationCount: 0, closureSuggested: false })?.update({ suggested: true })).toEqual({
      suggested: false,
    });
    expect(write({ appliedOperationCount: 0 })?.update({ suggested: true })).toEqual({ suggested: false });
  });

  it('writes nothing for a turn with no Stage 4 capture', () => {
    expect(
      streamMetadataCacheWrites(SESSION, {} as StreamMetadata).some(
        (w) => JSON.stringify(w.queryKey) === JSON.stringify(stageKeys.stage4ClosureSuggestion(SESSION))
      )
    ).toBe(false);
  });
});

describe('metadataInvalidationKeys', () => {
  it('invalidates nothing for metadata with no server-owned state', () => {
    expect(metadataInvalidationKeys(SESSION, {} as StreamMetadata)).toEqual([]);
  });

  it('does not invalidate for the directly-written fields', () => {
    // These are applied via setQueryData; invalidating during an active stream
    // races the optimistic writes and makes panels flicker.
    const keys = metadataInvalidationKeys(SESSION, {
      offerFeelHeardCheck: true,
      proposedEmpathyStatement: 'text',
    } as StreamMetadata);

    expect(keys).toEqual([]);
  });

  it('refetches progress and session state for proposed needs', () => {
    const keys = metadataInvalidationKeys(SESSION, {
      proposedNeeds: [{ category: 'CONNECTION' }],
    } as unknown as StreamMetadata);

    expect(serialize(keys)).toEqual(
      serialize([stageKeys.progress(SESSION), sessionKeys.state(SESSION)])
    );
  });

  it('ignores an empty proposed-needs array', () => {
    expect(
      metadataInvalidationKeys(SESSION, { proposedNeeds: [] } as unknown as StreamMetadata)
    ).toEqual([]);
  });

  it('refetches the four structured keys for any Stage 4 signal', () => {
    const expected = serialize([
      stageKeys.stage4(SESSION),
      stageKeys.strategies(SESSION),
      stageKeys.agreements(SESSION),
      stageKeys.progress(SESSION),
    ]);

    for (const metadata of [
      { stage4Proposals: [{}] },
      { stage4WalkthroughAction: {} },
      { stage4Capture: {} },
    ]) {
      expect(serialize(metadataInvalidationKeys(SESSION, metadata as StreamMetadata))).toEqual(
        expected
      );
    }
  });

  it('combines the needs and Stage 4 key sets when both are present', () => {
    const keys = metadataInvalidationKeys(SESSION, {
      proposedNeeds: [{ category: 'CONNECTION' }],
      stage4Capture: {},
    } as unknown as StreamMetadata);

    expect(serialize(keys)).toEqual(
      serialize([
        stageKeys.progress(SESSION),
        sessionKeys.state(SESSION),
        stageKeys.stage4(SESSION),
        stageKeys.strategies(SESSION),
        stageKeys.agreements(SESSION),
        stageKeys.progress(SESSION),
      ])
    );
  });
});
