/**
 * The E2E user a native test run chose with its launch link.
 *
 * A native app has no window.location, so the native E2E harness (Maestro, e2e/mobile/) opens
 *   meetwithoutfear://<route>?e2e-user-id=<uuid>&e2e-user-email=<address>[&e2e-fixture-id=<fixture>]
 * and E2EAuthProvider sends that user's x-e2e-* headers. `e2eMode` must be true: the caller passes
 * isE2EMode(), so a production build never reads a user from a link. (The backend honours the
 * headers only in its own e2e mode too: backend/src/lib/e2e-bypass.ts.)
 *
 * The query is parsed by hand: React Native's URL polyfill does not implement searchParams.
 */
export interface E2EUserInfo {
  id: string;
  email: string;
  /** The mocked-AI fixture for this user's requests (x-e2e-fixture-id), as the web suite's header sets it. */
  fixtureId?: string;
}

/**
 * The user an E2E app signs in as when nothing chose one (no launch link, no URL params). A UUIDv7, because the API
 * refuses any other x-e2e-user-id; the old 'e2e-test-user' was refused on every request and the app retried about
 * 60 times a second (work-4aso.4). The API's bypass creates the user on first use.
 */
export const DEFAULT_E2E_USER_INFO: E2EUserInfo = {
  id: '00000000-0000-7000-8000-0000000e2e00',
  email: 'e2e-test@e2e.test',
};

export function parseE2EUserFromLink(url: string | null | undefined, e2eMode: boolean): E2EUserInfo | null {
  if (!e2eMode || !url) return null;
  const queryStart = url.indexOf('?');
  if (queryStart < 0) return null;
  const query = url.slice(queryStart + 1).split('#')[0];

  const params = new Map<string, string>();
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=');
    if (eq < 0) continue;
    try {
      params.set(decodeURIComponent(pair.slice(0, eq)), decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, ' ')));
    } catch {
      return null; // a malformed escape: never guess a user
    }
  }

  const id = params.get('e2e-user-id');
  const email = params.get('e2e-user-email');
  if (!id || !email) return null;
  const fixtureId = params.get('e2e-fixture-id');
  return fixtureId ? { id, email, fixtureId } : { id, email };
}
