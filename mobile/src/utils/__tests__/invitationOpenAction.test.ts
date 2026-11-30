import { invitationOpenAction } from '../invitationOpenAction';

const pending = { status: 'PENDING' as const, addressed: false };

describe('invitationOpenAction: what opening an invitation does', () => {
  it('an addressed invitation (a follow-up, work-k5fk.38) is never accepted on open: it asks', () => {
    expect(invitationOpenAction({ ...pending, addressed: true }, true)).toBe('ask');
  });

  it('a hand-shared link, signed in: accepted on open, as before', () => {
    expect(invitationOpenAction(pending, true)).toBe('accept');
  });

  it('signed out: sign in first, whichever kind', () => {
    expect(invitationOpenAction(pending, false)).toBe('sign-in');
    expect(invitationOpenAction({ ...pending, addressed: true }, false)).toBe('sign-in');
  });

  it('nothing to do for an answered invitation or none', () => {
    expect(invitationOpenAction({ status: 'ACCEPTED', addressed: true }, true)).toBe('none');
    expect(invitationOpenAction({ status: 'DECLINED', addressed: false }, true)).toBe('none');
    expect(invitationOpenAction(null, true)).toBe('none');
  });
});
