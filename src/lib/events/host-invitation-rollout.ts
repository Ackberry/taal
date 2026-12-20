import "server-only";

// This build includes /host/invite/[segment] and its acceptance API.
const acceptanceRouteAvailable = true;

export function isHostInvitationIssuanceEnabled() {
  return acceptanceRouteAvailable && process.env.TAAL_HOST_INVITATIONS_ENABLED === "true";
}
