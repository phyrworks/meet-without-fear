import { isUuidV7 } from '@meet-without-fear/shared';
import { DEFAULT_E2E_USER_INFO, parseE2EUserFromLink } from '../e2eUserLink';

// Native E2E runs choose their user with the launch link (Maestro `openLink`), since a
// native app has no window.location: meetwithoutfear://session/<id>?e2e-user-id=…&e2e-user-email=…
describe('parseE2EUserFromLink', () => {
  const id = '0193b8e2-1111-7222-8333-444455556666';
  const email = 'native-a@e2e.test';
  const link = `meetwithoutfear://session/abc?e2e-user-id=${id}&e2e-user-email=${encodeURIComponent(email)}`;

  it('reads the user from a launch link in E2E mode', () => {
    expect(parseE2EUserFromLink(link, true)).toEqual({ id, email });
  });

  it('reads the user from a link to the home route', () => {
    expect(parseE2EUserFromLink(`meetwithoutfear://?e2e-user-email=${email}&e2e-user-id=${id}`, true)).toEqual({
      id,
      email,
    });
  });

  // The web suite picks a test's mocked-AI fixture with an X-E2E-Fixture-ID header; native passes it in the link.
  it('reads an optional mocked-AI fixture id', () => {
    expect(parseE2EUserFromLink(`${link}&e2e-fixture-id=user-a-edit-first-journey`, true)).toEqual({
      id,
      email,
      fixtureId: 'user-a-edit-first-journey',
    });
  });

  it('never activates outside E2E mode', () => {
    expect(parseE2EUserFromLink(link, false)).toBeNull();
  });

  it('needs both the id and the email', () => {
    expect(parseE2EUserFromLink(`meetwithoutfear://?e2e-user-id=${id}`, true)).toBeNull();
    expect(parseE2EUserFromLink(`meetwithoutfear://?e2e-user-email=${email}`, true)).toBeNull();
    expect(parseE2EUserFromLink(`meetwithoutfear://?e2e-user-id=&e2e-user-email=${email}`, true)).toBeNull();
  });

  it('ignores links without a query and no link at all', () => {
    expect(parseE2EUserFromLink('meetwithoutfear://session/abc', true)).toBeNull();
    expect(parseE2EUserFromLink(null, true)).toBeNull();
    expect(parseE2EUserFromLink(undefined, true)).toBeNull();
  });

  it('ignores a fragment and a malformed escape', () => {
    expect(parseE2EUserFromLink(`${link}#top`, true)).toEqual({ id, email });
    expect(parseE2EUserFromLink(`meetwithoutfear://?e2e-user-id=%E0%A4%A&e2e-user-email=${email}`, true)).toBeNull();
  });
});

// An app opened without a launch link signs in as this user. Its id must pass the API's UUIDv7 check
// (backend/src/middleware/auth.ts), or every request is refused and the app retries in a tight loop.
describe('DEFAULT_E2E_USER_INFO', () => {
  it('is a UUIDv7 with an @e2e.test address', () => {
    expect(isUuidV7(DEFAULT_E2E_USER_INFO.id)).toBe(true);
    expect(DEFAULT_E2E_USER_INFO.email.endsWith('@e2e.test')).toBe(true);
  });
});
