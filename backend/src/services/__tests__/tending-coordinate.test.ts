/**
 * work-k5fk.38: what a shared follow-up's coordination cycle comes to once every present human has checked in
 * (coordinateSharedCheckins). A shared outcome needs everyone's choice; without agreement nothing new is shared.
 */

jest.mock('../../lib/prisma', () => ({ prisma: {} }));

import {
  ContinueChoice,
  PartialClosureResolution,
  TendingFollowThroughStatus,
  TendingNeedResolutionStatus,
  emptyFollowUpCheckinPayload,
  type FollowUpCheckinPayload,
} from '@meet-without-fear/shared';
import { coordinateSharedCheckins } from '../tending.service';

const F = 'fu-1';
const checkin = (continueChoice: ContinueChoice, extra: Partial<FollowUpCheckinPayload> = {}) => ({
  continueChoice,
  payload: { ...emptyFollowUpCheckinPayload(), ...extra },
});
const failed = {
  entryOutcomes: [
    {
      followUpId: F,
      followThroughStatus: TendingFollowThroughStatus.DID_NOT_HAPPEN,
      helpfulnessStatus: null,
      blockerCategories: [],
      whatHappened: null,
      helpedNeed: null,
      blockerNote: null,
      stillWorthTrying: null,
    },
  ],
} as Partial<FollowUpCheckinPayload>;
const stillOpen = {
  needOutcomes: [{ needId: 'n', needLabel: 'Rest', resolutionStatus: TendingNeedResolutionStatus.STILL_OPEN }],
} as unknown as Partial<FollowUpCheckinPayload>;
const closed = (resolution: PartialClosureResolution) =>
  ({ partialClosures: [{ followUpId: F, resolution }] }) as Partial<FollowUpCheckinPayload>;

describe('coordinateSharedCheckins', () => {
  it('everyone extends: the next round; unless a follow-through failed and a need is still open', () => {
    expect(coordinateSharedCheckins(F, [checkin(ContinueChoice.EXTEND), checkin(ContinueChoice.EXTEND)])).toBe(
      'NEXT_ROUND',
    );
    expect(
      coordinateSharedCheckins(F, [checkin(ContinueChoice.EXTEND, failed), checkin(ContinueChoice.EXTEND, stillOpen)]),
    ).toBe('COMPLETED');
  });

  it('everyone chooses full closure: closed, unless a need is still open', () => {
    const both = [checkin(ContinueChoice.FULL_CLOSURE), checkin(ContinueChoice.FULL_CLOSURE)];
    expect(coordinateSharedCheckins(F, both)).toBe('FULL_CLOSURE');
    expect(
      coordinateSharedCheckins(F, [
        checkin(ContinueChoice.FULL_CLOSURE, stillOpen),
        checkin(ContinueChoice.FULL_CLOSURE),
      ]),
    ).toBe('COMPLETED');
  });

  it('partial closure: closed only when everyone resolved this entry, else it continues', () => {
    const resolved = closed(PartialClosureResolution.RESOLVED);
    expect(
      coordinateSharedCheckins(F, [
        checkin(ContinueChoice.PARTIAL_CLOSURE, resolved),
        checkin(ContinueChoice.PARTIAL_CLOSURE, resolved),
      ]),
    ).toBe('COMPLETED');
    expect(
      coordinateSharedCheckins(F, [checkin(ContinueChoice.PARTIAL_CLOSURE, resolved), checkin(ContinueChoice.EXTEND)]),
    ).toBe('NEXT_ROUND');
    expect(
      coordinateSharedCheckins(F, [
        checkin(ContinueChoice.PARTIAL_CLOSURE, resolved),
        checkin(ContinueChoice.PARTIAL_CLOSURE, closed(PartialClosureResolution.CONTINUING)),
      ]),
    ).toBe('NEXT_ROUND');
  });

  it('a new process only when everyone chooses it; anything mixed adds no shared obligation', () => {
    expect(
      coordinateSharedCheckins(F, [checkin(ContinueChoice.NEW_PROCESS), checkin(ContinueChoice.NEW_PROCESS)]),
    ).toBe('NEW_PROCESS');
    for (const pair of [
      [ContinueChoice.NEW_PROCESS, ContinueChoice.EXTEND],
      [ContinueChoice.FULL_CLOSURE, ContinueChoice.EXTEND],
      [ContinueChoice.ANOTHER_ROUND, ContinueChoice.ANOTHER_ROUND],
    ]) {
      expect(
        coordinateSharedCheckins(
          F,
          pair.map(c => checkin(c)),
        ),
      ).toBe('COMPLETED');
    }
  });
});
