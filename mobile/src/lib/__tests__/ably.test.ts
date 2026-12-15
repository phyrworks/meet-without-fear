import { tokenFromAblyTokenResponse } from '../ably';

jest.mock('ably', () => ({}));
jest.mock('../api', () => ({ get: jest.fn(), getAuthToken: jest.fn(), isE2EAuthMode: jest.fn() }));

describe('tokenFromAblyTokenResponse', () => {
  it('refuses when the server says realtime is off, so the client never dials Ably (work-4aso.4)', () => {
    expect(() => tokenFromAblyTokenResponse({ realtimeDisabled: true })).toThrow(/realtime is off/i);
  });

  it('prefers the token, then the token request', () => {
    const token = { token: 't', issued: 1, expires: 2, capability: '{}', clientId: 'u' };
    const tokenRequest = { keyName: 'k', ttl: 1, timestamp: 1, capability: '{}', clientId: 'u', nonce: 'n', mac: 'm' };
    expect(tokenFromAblyTokenResponse({ token, tokenRequest })).toBe(token);
    expect(tokenFromAblyTokenResponse({ tokenRequest })).toBe(tokenRequest);
  });

  it('refuses a response with neither', () => {
    expect(() => tokenFromAblyTokenResponse({})).toThrow(/neither token nor tokenRequest/);
  });
});
