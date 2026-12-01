import { addressedInvitationLabel, pendingInvitationsOf } from '../addressedInvitation';

describe('addressed invitations in the session list (work-k5fk.38 G8)', () => {
  it('names the inviter', () => {
    expect(addressedInvitationLabel({ inviterName: 'Ada' })).toBe('Ada invited you to a follow-up');
    expect(addressedInvitationLabel({ inviterName: null })).toBe('You were invited to a follow-up');
  });

  it('reads them off the list response; none when absent', () => {
    const inv = { id: 'i', sessionId: 's', inviterName: 'Ada', createdAt: 'c', expiresAt: 'e' };
    expect(pendingInvitationsOf({ items: [], hasMore: false, pendingInvitations: [inv] })).toEqual([inv]);
    expect(pendingInvitationsOf({ items: [], hasMore: false })).toEqual([]);
    expect(pendingInvitationsOf(undefined)).toEqual([]);
  });
});
