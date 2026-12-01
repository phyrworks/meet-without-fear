import { newProcessRoute, NEW_PROCESS_NOT_CHOSEN_BY_BOTH, NEW_PROCESS_WAITING_FOR_PARTNER } from '../newProcessRoute';

describe('newProcessRoute: after a check-in that chose a new process', () => {
  it('a linked session this user started opens it', () => {
    expect(newProcessRoute({ newSessionId: 's2', newProcess: 'started' }, 's1')).toEqual({ path: '/session/s2' });
  });

  it('one the partner started for them opens its invitation (work-k5fk.38)', () => {
    expect(newProcessRoute({ newSessionId: 's2', newSessionInvitationId: 'inv', newProcess: 'started' }, 's1')).toEqual(
      {
        path: '/invitation/inv',
      },
    );
  });

  it('the partner has not checked in yet: says it waits for them — not that it will not start (H7)', () => {
    const r = newProcessRoute({ newProcess: 'waiting_for_partner' }, 's1');
    expect(r).toEqual({ path: '/session/s1', notice: NEW_PROCESS_WAITING_FOR_PARTNER });
    expect(r.notice).toMatch(/partner/);
    expect(r.notice).not.toMatch(/has not started|together later/);
  });

  it('both checked in and did not both choose it: says so plainly', () => {
    expect(newProcessRoute({ newProcess: 'not_chosen_by_both' }, 's1')).toEqual({
      path: '/session/s1',
      notice: NEW_PROCESS_NOT_CHOSEN_BY_BOTH,
    });
    expect(NEW_PROCESS_NOT_CHOSEN_BY_BOTH).toMatch(/both/);
  });
});
