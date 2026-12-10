/**
 * work-k5fk.38: what a shared follow-up's coordination cycle comes to once every present human has checked in
 * (coordinateSharedCheckins), over each check-in's coordination facts. A shared outcome needs everyone's choice;
 * without agreement nothing new is shared.
 */

jest.mock('../../lib/prisma', () => ({ prisma: {} }));

import { ContinueChoice } from '@meet-without-fear/shared';
import { coordinateSharedCheckins, type CoordinationFacts } from '../tending.service';

const checkin = (continueChoice: ContinueChoice, facts: Partial<CoordinationFacts> = {}): CoordinationFacts => ({
  continueChoice,
  reportsOpenNeed: false,
  reportsFailedFollowThrough: false,
  closesFollowUp: false,
  ...facts,
});

describe('coordinateSharedCheckins', () => {
  it('everyone extends: the next round; unless a follow-through failed and a need is still open', () => {
    expect(coordinateSharedCheckins([checkin(ContinueChoice.EXTEND), checkin(ContinueChoice.EXTEND)])).toBe(
      'NEXT_ROUND',
    );
    expect(
      coordinateSharedCheckins([
        checkin(ContinueChoice.EXTEND, { reportsFailedFollowThrough: true }),
        checkin(ContinueChoice.EXTEND, { reportsOpenNeed: true }),
      ]),
    ).toBe('COMPLETED');
  });

  it('everyone chooses full closure: closed, unless a need is still open', () => {
    expect(coordinateSharedCheckins([checkin(ContinueChoice.FULL_CLOSURE), checkin(ContinueChoice.FULL_CLOSURE)])).toBe(
      'FULL_CLOSURE',
    );
    expect(
      coordinateSharedCheckins([
        checkin(ContinueChoice.FULL_CLOSURE, { reportsOpenNeed: true }),
        checkin(ContinueChoice.FULL_CLOSURE),
      ]),
    ).toBe('COMPLETED');
  });

  it('partial closure: closed only when everyone resolved this entry, else it continues', () => {
    const closes = { closesFollowUp: true };
    expect(
      coordinateSharedCheckins([
        checkin(ContinueChoice.PARTIAL_CLOSURE, closes),
        checkin(ContinueChoice.PARTIAL_CLOSURE, closes),
      ]),
    ).toBe('COMPLETED');
    expect(
      coordinateSharedCheckins([checkin(ContinueChoice.PARTIAL_CLOSURE, closes), checkin(ContinueChoice.EXTEND)]),
    ).toBe('NEXT_ROUND');
    expect(
      coordinateSharedCheckins([
        checkin(ContinueChoice.PARTIAL_CLOSURE, closes),
        checkin(ContinueChoice.PARTIAL_CLOSURE),
      ]),
    ).toBe('NEXT_ROUND');
  });

  it('a new process only when everyone chooses it; anything mixed adds no shared obligation', () => {
    expect(coordinateSharedCheckins([checkin(ContinueChoice.NEW_PROCESS), checkin(ContinueChoice.NEW_PROCESS)])).toBe(
      'NEW_PROCESS',
    );
    for (const pair of [
      [ContinueChoice.NEW_PROCESS, ContinueChoice.EXTEND],
      [ContinueChoice.FULL_CLOSURE, ContinueChoice.EXTEND],
      [ContinueChoice.ANOTHER_ROUND, ContinueChoice.ANOTHER_ROUND],
    ]) {
      expect(coordinateSharedCheckins(pair.map(c => checkin(c)))).toBe('COMPLETED');
    }
  });
});
