/**
 * The E2E user a native test run chose with its launch link.
 *
 * A native app has no window.location, so the native E2E harness (Maestro, e2e/mobile/) opens
 *   meetwithoutfear://<route>?e2e-user-id=<uuid>&e2e-user-email=<address>
 * and E2EAuthProvider sends that user's x-e2e-* headers. `e2eMode` must be true: the caller passes
 * isE2EMode(), so a production build never reads a user from a link. (The backend honours the
 * headers only in its own e2e mode too: backend/src/lib/e2e-bypass.ts.)
 *
 * The query is parsed by hand: React Native's URL polyfill does not implement searchParams.
 */
export interface E2EUserInfo {
  id: string;
  email: string;
}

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
  return id && email ? { id, email } : null;
}
