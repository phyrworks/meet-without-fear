import { newProcessRoute, NEW_PROCESS_NEEDS_BOTH } from '../newProcessRoute';

describe('newProcessRoute: after a check-in that chose a new process', () => {
  it('a linked session this user started opens it', () => {
    expect(newProcessRoute({ newSessionId: 's2' }, 's1')).toEqual({ path: '/session/s2' });
  });

  it('one the partner started for them opens its invitation (work-k5fk.38)', () => {
    expect(newProcessRoute({ newSessionId: 's2', newSessionInvitationId: 'inv' }, 's1')).toEqual({
      path: '/invitation/inv',
    });
  });

  it('none started (a shared check-in needs both partners): says so plainly, then back to the session', () => {
    expect(newProcessRoute({}, 's1')).toEqual({ path: '/session/s1', notice: NEW_PROCESS_NEEDS_BOTH });
    expect(NEW_PROCESS_NEEDS_BOTH).toMatch(/both/);
  });
});
