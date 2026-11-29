/**
 * work-k5fk.39 F9: a partner's revision after sharing never pulls their stances back — the earlier shared ones stay
 * visible, marked changed — so the notice says they are revising, not that they pulled their stances back.
 */
import { stage4StrategiesUpdatedNotice } from '../realtimeNotices';

describe('stage4StrategiesUpdatedNotice', () => {
  it("says the partner is revising their stances when they revise after sharing", () => {
    expect(stage4StrategiesUpdatedNotice({ change: 'stage4_selection_revised', submittedBy: 'bob' }, 'ada', 'Bob')).toEqual({
      title: 'Bob is revising their stances',
      message: "Their earlier stances stay shown, marked changed, until they share the new ones.",
    });
  });

  it('says nothing for the viewer’s own revision, or any other change', () => {
    expect(stage4StrategiesUpdatedNotice({ change: 'stage4_selection_revised', submittedBy: 'ada' }, 'ada', 'Bob')).toBeNull();
    expect(stage4StrategiesUpdatedNotice({ change: 'stage4_proposal_edited', submittedBy: 'bob' }, 'ada', 'Bob')).toBeNull();
    expect(stage4StrategiesUpdatedNotice({}, 'ada', 'Bob')).toBeNull();
  });

  it('names the partner generically when their name is not known', () => {
    expect(
      stage4StrategiesUpdatedNotice({ change: 'stage4_selection_revised', submittedBy: 'bob' }, 'ada', null)?.title,
    ).toBe('Your partner is revising their stances');
  });
});
