/**
 * Expo Router hands every link the system opens the app with here before routing it (native only). The link is
 * passed on unchanged; an invitation link's origin is recorded so the invitation screen knows whether it came by the
 * verified link (the https link on our host, routed to the app by the OS; not proof the user came from our site) or
 * by the custom scheme any page or app can open (M19, src/utils/invitationLinkOrigin.ts).
 */
import { recordInvitationLinkOrigin } from '@/src/utils/invitationLinkOrigin';

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    recordInvitationLinkOrigin(path);
  } catch {
    // Never block a link: unrecorded, the invitation screen asks before accepting.
  }
  return path;
}
