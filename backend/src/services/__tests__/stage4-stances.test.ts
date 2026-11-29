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
  substanceEdit,
  type ChoiceFacts,
} from '../stage4-store';

const T = (n: number) => new Date(Date.UTC(2026, 10, 28, 12, 0, n));
const BOB = 'bob';
const live = new Set(['p1', 'p2']);
const row = (proposalId: string, shared: number | null, replaced: number | null, userId = BOB): ChoiceFacts => ({
  proposalId,
  userId,
  sharedAt: shared === null ? null : T(shared),
  replacedAt: replaced === null ? null : T(replaced),
});

describe('stance status over the choice history (work-k5fk.39)', () => {
  it('NOT_STARTED until the first share, whatever the rows', () => {
    expect(sharedStanceStatus(false, [row('p1', 1, null)], BOB, live)).toBe('NOT_STARTED');
    expect(ownStanceStatus(false, [row('p1', null, null)], BOB, live)).toBe('NOT_STARTED');
  });

  it('a revision after sharing reads REVISING, to the partner too, until the new stance is shared', () => {
    const revising = [row('p1', 1, 5), row('p1', null, null)];
    expect(sharedStanceStatus(true, revising, BOB, live)).toBe('REVISING');
    expect(ownStanceStatus(true, revising, BOB, live)).toBe('REVISING');
    expect([...revisingProposalIds(revising, BOB, live)]).toEqual(['p1']);
    const reshared = [row('p1', 1, 5), row('p1', 6, null)];
    expect(sharedStanceStatus(true, reshared, BOB, live)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, reshared, BOB, live)).toBe('SUBMITTED');
  });

  it("a private choice on a new proposal is the participant's to share: their own REVISING, never the partner's view", () => {
    const rows = [row('p1', 1, null), row('p2', null, null)];
    expect(ownStanceStatus(true, rows, BOB, live)).toBe('REVISING');
    // the partner reads shared rows only: p2's private row is not among them
    expect(sharedStanceStatus(true, rows.filter(r => r.sharedAt), BOB, live)).toBe('SUBMITTED');
    expect(sharedStanceStatus(true, rows, BOB, live)).toBe('SUBMITTED');
  });

  it('an edit that cleared the stance (no current row) is REVISING and "needs choosing again" until chosen and shared', () => {
    const cleared = [row('p1', 1, 5)];
    expect(sharedStanceStatus(true, cleared, BOB, live)).toBe('REVISING');
    expect(ownStanceStatus(true, cleared, BOB, live)).toBe('REVISING');
    expect([...needsChoosingAgainIds(cleared, BOB, live)]).toEqual(['p1']);
    const chosen = [...cleared, row('p1', null, null)];
    expect([...needsChoosingAgainIds(chosen, BOB, live)]).toEqual([]);
    expect(sharedStanceStatus(true, chosen, BOB, live)).toBe('REVISING');
  });

  it('a private revision that never was shared is not revising to anyone once the current stance is shared', () => {
    const rows = [row('p1', 1, 5), row('p1', null, 7), row('p1', 8, null)];
    expect(sharedStanceStatus(true, rows, BOB, live)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, rows, BOB, live)).toBe('SUBMITTED');
  });

  it('a proposal no longer live (removed, converted) never holds anyone in REVISING', () => {
    expect(sharedStanceStatus(true, [row('gone', 1, 5)], BOB, live)).toBe('SUBMITTED');
    expect(ownStanceStatus(true, [row('gone', 1, 5)], BOB, live)).toBe('SUBMITTED');
  });

  it("another participant's rows never move this one's status", () => {
    expect(sharedStanceStatus(true, [row('p1', 1, 5, 'ada')], BOB, live)).toBe('SUBMITTED');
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
      substanceEdit(current, { description: 'Try a Sunday check-in, after dinner', duration: null, measureOfSuccess: 'x' }),
    ).toEqual({ description: 'Try a Sunday check-in, after dinner', duration: null, measureOfSuccess: 'x' });
  });
});
