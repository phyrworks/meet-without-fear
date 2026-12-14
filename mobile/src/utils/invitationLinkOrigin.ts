/**
 * How an invitation link reached the app (M19, CLI-4).
 *
 * The verified web link — `https://meetwithoutfear.com/invitation/<id>`, the domain bound to the app by its iOS
 * associated domain and Android App Link (app.json) — can only come from that site, so a hand-shared invitation
 * opened that way is accepted on open (the owner's decision). Any other link, above all the custom scheme
 * `meetwithoutfear://invitation/<id>`, can be opened by any web page or app, so the user taps Accept.
 *
 * `app/+native-intent.ts` records every link the system hands the app before Expo Router routes it. The record lives
 * in memory for this app run; the latest arrival of an id wins. An invitation opened from inside the app (a push, the
 * sessions list) or in the web build has no record: it asks.
 */
export type InvitationLinkOrigin = 'verified-link' | 'unverified-link';

/** The host the app's universal links and App Links are verified for (app.json `associatedDomains`, `intentFilters`). */
const VERIFIED_HOST = 'meetwithoutfear.com';

const origins = new Map<string, InvitationLinkOrigin>();

/** scheme://authority/path, without query or fragment. */
const URL_SHAPE = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(\/[^?#]*)?/i;
const INVITATION_PATH = /^\/invitation\/([^/?#]+)\/?$/;

/** A path segment, decoded; a malformed escape is kept as it is (it then matches no real invitation id). */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The invitation id and origin of a link the system handed the app, or null when it is not an invitation link. */
export function parseInvitationLink(url: string): { id: string; origin: InvitationLinkOrigin } | null {
  const match = URL_SHAPE.exec(url);
  if (!match) return null;
  const [, scheme, authority, path = ''] = match;
  const lowerScheme = scheme.toLowerCase();

  if (lowerScheme === 'https' || lowerScheme === 'http') {
    const id = INVITATION_PATH.exec(path)?.[1];
    if (!id) return null;
    const verified = lowerScheme === 'https' && authority.toLowerCase() === VERIFIED_HOST;
    return { id: decodeSegment(id), origin: verified ? 'verified-link' : 'unverified-link' };
  }

  // A custom scheme: `scheme://invitation/<id>` (the authority is "invitation") or `scheme:///invitation/<id>`.
  const fullPath = authority ? `/${authority}${path}` : path;
  const id = INVITATION_PATH.exec(fullPath)?.[1];
  return id ? { id: decodeSegment(id), origin: 'unverified-link' } : null;
}

/** Record how an invitation link arrived (a link that is not an invitation is ignored). */
export function recordInvitationLinkOrigin(url: string): void {
  const link = parseInvitationLink(url);
  if (link) origins.set(link.id, link.origin);
}

/** How this invitation last arrived by link in this app run; undefined when it never did. */
export function invitationLinkOrigin(invitationId: string): InvitationLinkOrigin | undefined {
  return origins.get(invitationId);
}

/** Tests only: forget every recorded link. */
export function resetInvitationLinkOrigins(): void {
  origins.clear();
}
