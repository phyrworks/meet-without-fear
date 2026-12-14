import { invitationOpenAction } from '../invitationOpenAction';

const pending = { status: 'PENDING' as const, addressed: false };

describe('invitationOpenAction: what opening an invitation does', () => {
  it('an addressed invitation (a follow-up, work-k5fk.38) is never accepted on open: it asks', () => {
    expect(invitationOpenAction({ ...pending, addressed: true }, true, 'verified-link')).toBe('ask');
  });

  it('a hand-shared link opened through the verified web link, signed in: accepted on open, as before', () => {
    expect(invitationOpenAction(pending, true, 'verified-link')).toBe('accept');
  });

  // M19 (CLI-4): any page or app can open the custom scheme; the user taps Accept.
  it('a hand-shared invitation that arrived by the custom scheme asks first', () => {
    expect(invitationOpenAction(pending, true, 'unverified-link')).toBe('ask');
  });

  it('a hand-shared invitation opened with no link (inside the app, or the web build) asks first', () => {
    expect(invitationOpenAction(pending, true, undefined)).toBe('ask');
  });

  it('signed out: sign in first, whichever kind and origin', () => {
    expect(invitationOpenAction(pending, false, 'verified-link')).toBe('sign-in');
    expect(invitationOpenAction(pending, false, 'unverified-link')).toBe('sign-in');
    expect(invitationOpenAction({ ...pending, addressed: true }, false, undefined)).toBe('sign-in');
  });

  it('nothing to do for an answered invitation or none', () => {
    expect(invitationOpenAction({ status: 'ACCEPTED', addressed: true }, true, 'verified-link')).toBe('none');
    expect(invitationOpenAction({ status: 'DECLINED', addressed: false }, true, 'verified-link')).toBe('none');
    expect(invitationOpenAction(null, true, 'verified-link')).toBe('none');
  });
});
