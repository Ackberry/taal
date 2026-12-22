// Delegated event permissions the owner grants to individual confirmed guests. A grant is stored on the guest's
// participant record, so changes to grants serialize with the RSVP and membership changes they depend on.
export const eventGrants = ["postAnnouncements", "editDetails"] as const;

export type EventGrant = (typeof eventGrants)[number];

type GrantHolder = {
  membershipStatus: string;
  blockedAt: unknown;
  rsvpStatus: string;
  grants?: unknown;
};

function isEventGrant(value: unknown): value is EventGrant {
  return eventGrants.includes(value as EventGrant);
}

// Reads stored grants in a stable order and ignores unknown values.
export function storedEventGrants(value: unknown): EventGrant[] {
  if (!Array.isArray(value)) return [];
  return eventGrants.filter((grant) => value.includes(grant));
}

// Parses the complete set of grants the owner wants a guest to have.
export function parseEventGrantSelection(body: unknown): EventGrant[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (Object.keys(body).some((key) => key !== "grants")) return null;

  const { grants } = body as Record<string, unknown>;
  if (!Array.isArray(grants) || !grants.every(isEventGrant) || new Set(grants).size !== grants.length) return null;
  return storedEventGrants(grants);
}

export function isConfirmedEventGuest(guest: GrantHolder | undefined): boolean {
  return guest?.membershipStatus === "active" && !guest.blockedAt && guest.rsvpStatus === "confirmed";
}

// Using a grant always requires the current confirmed RSVP, whatever grants remain stored.
export function hasEventGrant(guest: GrantHolder | undefined, grant: EventGrant): boolean {
  return isConfirmedEventGuest(guest) && storedEventGrants(guest?.grants).includes(grant);
}

export function diffEventGrants(current: EventGrant[], next: EventGrant[]) {
  return {
    added: next.filter((grant) => !current.includes(grant)),
    removed: current.filter((grant) => !next.includes(grant)),
  };
}
