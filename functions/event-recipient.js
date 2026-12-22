/**
 * Whether a guest recorded for an event notification is still that confirmed member:
 * the same account and membership, active, unblocked, and confirmed.
 */
export function isCurrentRecipient(guest, recipient) {
  return guest?.uid === recipient.uid && guest.membershipStatus === "active" &&
    guest.rsvpStatus === "confirmed" && !guest.blockedAt &&
    (guest.joinedAt?.toMillis() ?? null) === (recipient.joinedAt?.toMillis() ?? null);
}
