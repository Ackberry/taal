/**
 * Whether a guest recorded for an event notification is still that confirmed member:
 * the same account and membership, active, unblocked, and confirmed.
 */
export function isCurrentRecipient(guest, recipient) {
  return guest?.uid === recipient.uid && guest.membershipStatus === "active" &&
    guest.rsvpStatus === "confirmed" && !guest.blockedAt &&
    (guest.joinedAt?.toMillis() ?? null) === (recipient.joinedAt?.toMillis() ?? null);
}

/** Check again after the recipient lookup, immediately before calling the provider. */
export async function checkEventBeforeSend(eventRef) {
  try {
    const event = await eventRef.get();
    if (!event.exists) return "ineligible";
    return event.get("closedAt") ? "event_closed" : null;
  } catch {
    return "retry";
  }
}
