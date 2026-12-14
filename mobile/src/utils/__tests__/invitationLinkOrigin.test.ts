import {
  invitationLinkOrigin,
  recordInvitationLinkOrigin,
  resetInvitationLinkOrigins,
} from '../invitationLinkOrigin';
import { redirectSystemPath } from '../../../app/+native-intent';

/**
 * M19 (CLI-4): only the verified web link — the domain the app's universal links and App Links are bound to — can
 * accept an invitation on open. The custom scheme can be opened by any page or app, so it never counts as verified.
 */
describe('invitationLinkOrigin', () => {
  beforeEach(() => resetInvitationLinkOrigins());

  it('a universal link on the verified domain is the verified link', () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-1');
    expect(invitationLinkOrigin('inv-1')).toBe('verified-link');
  });

  it('extra query parameters on the verified link change nothing', () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-1?returning=1');
    expect(invitationLinkOrigin('inv-1')).toBe('verified-link');
  });

  it('the custom scheme is never verified, in either form', () => {
    recordInvitationLinkOrigin('meetwithoutfear://invitation/inv-2');
    recordInvitationLinkOrigin('meetwithoutfear:///invitation/inv-3');
    expect(invitationLinkOrigin('inv-2')).toBe('unverified-link');
    expect(invitationLinkOrigin('inv-3')).toBe('unverified-link');
  });

  it('another host, or plain http, is not the verified link', () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com.evil.example/invitation/inv-4');
    recordInvitationLinkOrigin('http://meetwithoutfear.com/invitation/inv-5');
    recordInvitationLinkOrigin('https://user@meetwithoutfear.com:8443/invitation/inv-9');
    expect(invitationLinkOrigin('inv-4')).toBe('unverified-link');
    expect(invitationLinkOrigin('inv-5')).toBe('unverified-link');
    expect(invitationLinkOrigin('inv-9')).toBe('unverified-link');
  });

  it('a link that is not an invitation records nothing', () => {
    recordInvitationLinkOrigin('meetwithoutfear://session/inv-10');
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/');
    expect(invitationLinkOrigin('inv-10')).toBeUndefined();
  });

  it('the latest arrival wins: a custom-scheme open after a verified one is not verified', () => {
    recordInvitationLinkOrigin('https://meetwithoutfear.com/invitation/inv-6');
    recordInvitationLinkOrigin('meetwithoutfear://invitation/inv-6');
    expect(invitationLinkOrigin('inv-6')).toBe('unverified-link');
  });

  it('an invitation opened from inside the app has no link origin', () => {
    expect(invitationLinkOrigin('inv-7')).toBeUndefined();
  });

  it('every link the system hands the app is recorded and passed on unchanged', () => {
    const url = 'meetwithoutfear://invitation/inv-8';
    expect(redirectSystemPath({ path: url, initial: true })).toBe(url);
    expect(invitationLinkOrigin('inv-8')).toBe('unverified-link');
    expect(redirectSystemPath({ path: 'not a url', initial: false })).toBe('not a url');
  });
});
