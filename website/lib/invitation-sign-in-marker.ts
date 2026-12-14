/**
 * The invitation page's sign-out-first guard (M19, work-vvcv): a visitor who arrives signed in is signed out, so
 * joining a session takes a deliberate sign-in on this page. The one exception is the visitor coming back from the
 * sign-in this page offered for this invitation. That is recorded here, in this origin's storage, when the page
 * shows its sign-in; a link cannot write it. The old `?returning=1` query flag was trusted instead, and anyone who
 * wrote the link could add it.
 *
 * localStorage, not sessionStorage: an OAuth round trip on a phone can come back in another tab. The marker names
 * the invitation and expires, so an old visit never keeps a session for another link.
 */
const MARKER_KEY = "mwf.invitation.signInStarted";
const MARKER_TTL_MS = 30 * 60 * 1000;

interface Marker {
  invitationId: string;
  startedAt: number;
}

/** The page is showing its sign-in for this invitation. */
export function markInvitationSignInStarted(invitationId: string): void {
  try {
    const marker: Marker = { invitationId, startedAt: Date.now() };
    window.localStorage.setItem(MARKER_KEY, JSON.stringify(marker));
  } catch {
    // Storage unavailable: the visitor is signed out on return and signs in once more.
  }
}

/** Whether this visitor started the sign-in for this invitation on this page, recently. */
export function invitationSignInStartedHere(invitationId: string): boolean {
  try {
    const raw = window.localStorage.getItem(MARKER_KEY);
    if (!raw) return false;
    const marker = JSON.parse(raw) as Partial<Marker>;
    return (
      marker.invitationId === invitationId &&
      typeof marker.startedAt === "number" &&
      Date.now() - marker.startedAt < MARKER_TTL_MS
    );
  } catch {
    return false;
  }
}

/** The invitation was answered (accepted or declined): the marker has done its job. */
export function clearInvitationSignInMarker(): void {
  try {
    window.localStorage.removeItem(MARKER_KEY);
  } catch {
    // ignore
  }
}
