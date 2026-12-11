/**
 * work-k5fk.39: the stance rules over an append-only choice history (stage4-store), and the edit rule's app side.
 *
 *   - a co-participant's status, and the closure's "submitted", read SHARED rows only: REVISING while a stance they
 *     shared no longer stands with nothing shared in its place; a private choice changes nothing;
 *   - the viewer's own status also counts their unshared current choices and the proposals an edit cleared;
 *   - substanceEdit writes only the substance columns whose text changes (the trigger compares ciphertext).
 */

import {
  needsChoosingAgainIds,
  ownStanceStatus,
  revisingProposalIds,
  sharedStanceStatus,
  stanceScopeOf,
  substanceEdit,
  type ChoiceFacts,
  type StanceScope,
} from '../stage4-store';

const T = (n: number) => new Date(Date.UTC(2026, 10, 28, 12, 0, n));
const BOB = 'bob';
const live = new Set(['p1', 'p2']);
/**
 * p1, p2: proposals shared before any stance was shared (t=0). Their birth for the partner is shared_at (H3). p1 is a
 * SHARED_PROPOSAL, which the share gate asks a stance on; p2 a shared commitment, which it does not (review R2-3: a
 * participant who shared holds a shared stance on every gated proposal, so these rows never lack one on p1).
 */
const scope: StanceScope = {
  liveIds: live,
  sharedProposals: [{ id: 'p1', sharedAt: T(0) }],
};
const row = (proposalId: string, shared: number | null, replaced: number | null, userId = BOB): ChoiceFacts => ({
  proposalId,
  userId,
  sharedAt: shared === null ? null : T(shared),
  replacedAt: replaced === null ? null : T(replaced),
});

describe('stance status over the choice history (work-k5fk.39)', () => {
  it('NOT_STARTED until the first share, whatever the rows', () => {
    expect(sharedStanceStatus(false, [row('p1', 1, null)], BOB, scope)).toBe('NOT_STARTED');
    expect(ownStanceStatus(false, [row('p1', null, null)], BOB, scope)).toBe('NOT_STARTED');
  });

  it('a revision after sharing reads REVISING, to the partner too, until the new stance is shared', () => {
    const revising = [row('p1', 1, 5), row('p1', null, null)];
    expect(sharedStanceStatus(true, revising, BOB, scope)).toBe('REVISING');
    expect(ownStanceStatus(true, revising, BOB, scope)).toBe('REVISING');
    expect([...revisingProposalIds(revising, BOB, live)]).toEqual(['p1']);
    const reshared = [row('p1', 1, 5), row('p1', 6, null)];
    expect(sharedStanceStatus(true, reshared, BOB, scope)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, reshared, BOB, scope)).toBe('SUBMITTED');
  });

  it("a private choice on a new proposal is the participant's to share: their own REVISING, never the partner's view", () => {
    const rows = [row('p1', 1, null), row('p2', null, null)];
    expect(ownStanceStatus(true, rows, BOB, scope)).toBe('REVISING');
    // the partner reads shared rows only: p2's private row is not among them
    expect(
      sharedStanceStatus(
        true,
        rows.filter(r => r.sharedAt),
        BOB,
        scope,
      ),
    ).toBe('SUBMITTED');
    expect(sharedStanceStatus(true, rows, BOB, scope)).toBe('SUBMITTED');
  });

  it('an edit that cleared the stance (no current row) is REVISING and "needs choosing again" until chosen and shared', () => {
    const cleared = [row('p1', 1, 5)];
    expect(sharedStanceStatus(true, cleared, BOB, scope)).toBe('REVISING');
    expect(ownStanceStatus(true, cleared, BOB, scope)).toBe('REVISING');
    expect([...needsChoosingAgainIds(cleared, BOB, live)]).toEqual(['p1']);
    const chosen = [...cleared, row('p1', null, null)];
    expect([...needsChoosingAgainIds(chosen, BOB, live)]).toEqual([]);
    expect(sharedStanceStatus(true, chosen, BOB, scope)).toBe('REVISING');
  });

  it('a private revision that never was shared is not revising to anyone once the current stance is shared', () => {
    const rows = [row('p1', 1, 5), row('p1', null, 7), row('p1', 8, null)];
    expect(sharedStanceStatus(true, rows, BOB, scope)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, rows, BOB, scope)).toBe('SUBMITTED');
  });

  it('a proposal no longer live (removed, converted) never holds anyone in REVISING', () => {
    const rows = [row('p1', 1, null), row('gone', 1, 5)];
    expect(sharedStanceStatus(true, rows, BOB, scope)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, rows, BOB, scope)).toBe('SUBMITTED');
  });

  it("another participant's rows never move this one's status", () => {
    expect(sharedStanceStatus(true, [row('p1', 1, 5, 'ada'), row('p1', 1, null), row('p2', 1, null)], BOB, scope)).toBe(
      'SUBMITTED',
    );
  });

  // F3: a shared proposal made after the participant's last share, with no shared current choice of theirs, is not
  // submitted — to the partner (from shared facts alone: the proposal's birth and their share times) and the closure.
  it('a shared proposal added after the last share holds the participant in REVISING until they share a stance on it', () => {
    const withNew: StanceScope = {
      liveIds: new Set(['p1', 'p3']),
      sharedProposals: [
        { id: 'p1', sharedAt: T(0) },
        { id: 'p3', sharedAt: T(5) },
      ],
    };
    const sharedBefore = [row('p1', 2, null)];
    expect(sharedStanceStatus(true, sharedBefore, BOB, withNew)).toBe('REVISING');
    expect(ownStanceStatus(true, sharedBefore, BOB, withNew)).toBe('REVISING');
    // a private choice on it does not count for the partner (it is not shared) …
    expect(sharedStanceStatus(true, [...sharedBefore, row('p3', null, null)], BOB, withNew)).toBe('REVISING');
    // … a shared one does
    expect(sharedStanceStatus(true, [...sharedBefore, row('p3', 6, null)], BOB, withNew)).toBe('SUBMITTED');
  });

  // Review R2-3: "submitted" is the share gate's own rule — a current shared stance on every live shared
  // SHARED_PROPOSAL, whenever it was shared. A proposal shared before the participant's last share but removed at the
  // time (so the gate did not ask), then restored, holds them too. (Was: "made before the last share — not new", which
  // read a participant with no stance on a restored proposal as SUBMITTED.)
  it('a restored proposal shared before the last share holds the participant in REVISING until they share a stance on it', () => {
    const restored: StanceScope = {
      liveIds: new Set(['p1', 'p3']),
      sharedProposals: [
        { id: 'p1', sharedAt: T(0) },
        { id: 'p3', sharedAt: T(1) },
      ],
    };
    // Bob shared at 9 while p3 was removed: no stance on it.
    const rows = [row('p1', 9, null)];
    expect(sharedStanceStatus(true, rows, BOB, restored)).toBe('REVISING');
    expect(ownStanceStatus(true, rows, BOB, restored)).toBe('REVISING');
    expect(sharedStanceStatus(true, [...rows, row('p3', null, null)], BOB, restored)).toBe('REVISING');
    expect(ownStanceStatus(true, [...rows, row('p3', null, null)], BOB, restored)).toBe('REVISING');
    expect(sharedStanceStatus(true, [...rows, row('p3', 12, null)], BOB, restored)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, [...rows, row('p3', 12, null)], BOB, restored)).toBe('SUBMITTED');
    // A viewer who reads none of Bob's rows (they have not shared a stance yet) reads him as he was: submitted.
    expect(sharedStanceStatus(true, [], BOB, restored)).toBe('SUBMITTED');
  });

  it('the scope asks what the share gate asks: ACTIVE shared SHARED_PROPOSALs, never a REVISED or removed one', () => {
    const s = stanceScopeOf([
      { id: 'a', kind: 'SHARED_PROPOSAL' as const, status: 'ACTIVE' as const, sharedAt: T(0) },
      { id: 'r', kind: 'SHARED_PROPOSAL' as const, status: 'REVISED' as const, sharedAt: T(0) },
      { id: 'x', kind: 'SHARED_PROPOSAL' as const, status: 'REMOVED' as const, sharedAt: T(0) },
      { id: 'c', kind: 'INDIVIDUAL_COMMITMENT' as const, status: 'ACTIVE' as const, sharedAt: T(0) },
    ]);
    expect(s.sharedProposals.map(p => p.id)).toEqual(['a']);
  });

  // F5: the partner's status is decided over the proposals both see (shared by their creator, H3), never the viewer's
  // own private commitment or draft.
  it("the scope is what both see: a private commitment's stances never move anyone's status", () => {
    const proposals = [
      { id: 'shared', kind: 'SHARED_PROPOSAL' as const, status: 'ACTIVE' as const, sharedAt: T(0), createdAt: T(0) },
      {
        id: 'mine',
        kind: 'INDIVIDUAL_COMMITMENT' as const,
        status: 'ACTIVE' as const,
        sharedAt: null,
        createdAt: T(0),
      },
      { id: 'out', kind: 'INDIVIDUAL_COMMITMENT' as const, status: 'ACTIVE' as const, sharedAt: T(1), createdAt: T(0) },
      { id: 'gone', kind: 'SHARED_PROPOSAL' as const, status: 'REMOVED' as const, sharedAt: null, createdAt: T(0) },
    ];
    const s = stanceScopeOf(proposals);
    expect([...s.liveIds].sort()).toEqual(['out', 'shared']);
    expect(s.sharedProposals.map(p => p.id)).toEqual(['shared']);
    // Bob's shared stance on what became the viewer's private commitment was replaced by that edit: not revising
    expect(sharedStanceStatus(true, [row('shared', 1, null), row('mine', 1, 3)], BOB, s)).toBe('SUBMITTED');
  });
});

describe('substanceEdit: only the text that changes is written (work-k5fk.39)', () => {
  const current = { description: 'Try a Sunday check-in', duration: 'Two weeks', measureOfSuccess: null };

  it('writes nothing for an unchanged or omitted field', () => {
    expect(substanceEdit(current, {})).toEqual({});
    expect(substanceEdit(current, { description: 'Try a Sunday check-in', duration: 'Two weeks' })).toEqual({});
  });

  it('writes each changed field, null included', () => {
    expect(
      substanceEdit(current, {
        description: 'Try a Sunday check-in, after dinner',
        duration: null,
        measureOfSuccess: 'x',
      }),
    ).toEqual({ description: 'Try a Sunday check-in, after dinner', duration: null, measureOfSuccess: 'x' });
  });
});
