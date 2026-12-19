import "server-only";

// The acceptance PR changes this only after the app includes the acceptance route.
const acceptanceRouteAvailable = false;

export function isHostInvitationIssuanceEnabled() {
  return acceptanceRouteAvailable && process.env.TAAL_HOST_INVITATIONS_ENABLED === "true";
}
