import { notificationRoute } from '../notificationRoute';

describe('notificationRoute: where a tapped push notification opens', () => {
  it('an addressed invitation opens the invitation, not the session the invitee is not in yet (work-k5fk.38)', () => {
    expect(
      notificationRoute({
        screen: 'invitation',
        invitationId: 'inv-1',
        sessionId: 'sess-new',
        kind: 'invitation_received',
      }),
    ).toEqual({ path: '/invitation/inv-1', mode: 'push' });
  });

  it('any other session notification opens its session', () => {
    expect(notificationRoute({ screen: 'session', sessionId: 'sess-1' })).toEqual({
      path: '/session/sess-1',
      mode: 'replace',
    });
  });

  it('a home notification opens the tabs; nothing usable opens nothing', () => {
    expect(notificationRoute({ screen: 'home' })).toEqual({ path: '/(auth)/(tabs)', mode: 'push' });
    expect(notificationRoute(undefined)).toBeNull();
    expect(notificationRoute({ screen: 'invitation' })).toBeNull();
  });
});
