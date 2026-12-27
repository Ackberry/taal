import console from "node:console";
import { URL } from "node:url";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { parsePhoneNumberFromString } from "libphonenumber-js/max";
import { checkEventBeforeSend, isCurrentRecipient } from "./event-recipient.js";

const staleClaimMs = 5 * 60_000;

function report(entry) {
  console.info(JSON.stringify(entry));
}

/**
 * Returns the account's E.164 number if it signed in by SMS with a valid U.S. number, or null.
 * Matches the app's U.S. phone validator, so Google-only accounts and other regions get no text.
 */
export function verifiedUsPhoneNumber(user) {
  if (!user || user.disabled || typeof user.phoneNumber !== "string") return null;
  const signedInByPhone = user.providerData?.some(
    (provider) => provider.providerId === "phone" && provider.phoneNumber === user.phoneNumber,
  );
  if (!signedInByPhone) return null;
  const phone = parsePhoneNumberFromString(user.phoneNumber, { defaultCountry: "US", extract: false });
  if (!phone || phone.country !== "US" || !phone.isValid() || phone.ext || phone.number !== user.phoneNumber) {
    return null;
  }
  return phone.number;
}

async function currentPhoneNumber(auth, uid) {
  try {
    const user = await auth.getUser(uid);
    if (user.disabled) return { outcome: "ineligible" };
    const phoneNumber = verifiedUsPhoneNumber(user);
    return phoneNumber ? { phoneNumber } : { outcome: "no_phone" };
  } catch (error) {
    if (error?.code === "auth/user-not-found") return { outcome: "ineligible" };
    return { outcome: "retry" };
  }
}

function finished(state, reason) {
  return { state, reason, finishedAt: FieldValue.serverTimestamp() };
}

async function claimDelivery(db, ref, now) {
  return db.runTransaction(async (transaction) => {
    const delivery = (await transaction.get(ref)).data();
    if (delivery?.state !== "queued") return { status: "changed" };

    const eventRef = db.collection("events").doc(delivery.eventId);
    const [eventDoc, guestDoc] = await transaction.getAll(
      eventRef, eventRef.collection("participants").doc(delivery.recipient.participantId),
    );
    const event = eventDoc.data();
    if (!event || event.closedAt || !isCurrentRecipient(guestDoc.data(), delivery.recipient)) {
      const reason = event?.closedAt ? "event_closed" : "ineligible";
      transaction.update(ref, finished("skipped", reason));
      return { status: "skipped", reason };
    }

    transaction.update(ref, { state: "submitting", claimedAt: Timestamp.fromDate(now) });
    return { status: "claimed", delivery, eventName: event.name, eventRef };
  });
}

// Outcomes that return the text to the queue and end the run until a later wake-up.
const heldOutcomes = new Set(["retry", "credits", "unauthorized"]);
const maxEventNameLength = 60;

async function finishDelivery(db, ref, outcome) {
  await db.runTransaction(async (transaction) => {
    if ((await transaction.get(ref)).get("state") !== "submitting") return;
    if (heldOutcomes.has(outcome)) {
      transaction.update(ref, { state: "queued", reason: outcome, claimedAt: FieldValue.delete() });
    } else {
      // A sent or ambiguous submission is final, so retries never text the guest twice.
      const state = outcome === "sent" || outcome === "unknown" ? outcome : "skipped";
      transaction.update(ref, finished(state, outcome));
    }
  });
}

async function resolveInterruptedClaims(db, now) {
  const cutoff = Timestamp.fromMillis(now.getTime() - staleClaimMs);
  const claims = await db.collection("smsDeliveries").where("state", "==", "submitting")
    .where("claimedAt", "<", cutoff).limit(24).get();
  if (claims.empty) return;
  const batch = db.batch();
  for (const claim of claims.docs) {
    batch.update(claim.ref, {
      state: "unknown", reason: "interrupted_submission", finishedAt: FieldValue.serverTimestamp(),
    }, {
      lastUpdateTime: claim.updateTime,
    });
  }
  await batch.commit();
}

function textEventName(eventName) {
  // Keep the text short and well-formed even for long, multi-line, or missing names.
  const name = typeof eventName === "string" ? eventName.replace(/\s+/g, " ").trim() : "";
  if (!name) return "your event";
  return name.length > maxEventNameLength ? `${name.slice(0, maxEventNameLength - 1).trimEnd()}…` : name;
}

function approvalText(appOrigin, delivery, eventName) {
  const eventUrl = new URL(`/events/${delivery.eventId}`, appOrigin);
  return `Taal: You're off the waitlist for ${textEventName(eventName)}. Your RSVP is confirmed. ${eventUrl.href}`;
}

/**
 * Sends queued waitlist approval texts in creation order. Each delivery is claimed in a
 * transaction that re-checks the guest's confirmation, and its phone number is looked up only
 * at send time. Brevo throttling, exhausted credits, or a rejected API key returns the delivery
 * to the queue and ends the run; the scheduled wake-up tries again later.
 */
export async function runSmsQueue({ db, auth, appOrigin, sendSms, limit = 24, clock = () => new Date() }) {
  const started = clock();
  await resolveInterruptedClaims(db, started);
  const queue = db.collection("smsDeliveries").where("state", "==", "queued").orderBy("createdAt").limit(1);
  const counts = {};
  for (let index = 0; index < limit; index++) {
    if (clock().getTime() - started.getTime() > 65_000) break;
    const [next] = (await queue.get()).docs;
    if (!next) break;
    const claim = await claimDelivery(db, next.ref, clock());
    if (claim.status === "changed") continue;

    let outcome = claim.reason;
    if (claim.status === "claimed") {
      const { phoneNumber, outcome: noPhone } = await currentPhoneNumber(auth, claim.delivery.recipient.uid);
      const unavailable = phoneNumber ? await checkEventBeforeSend(claim.eventRef) : noPhone;
      outcome = unavailable ?? await sendSms({ phoneNumber, content: approvalText(appOrigin, claim.delivery, claim.eventName) });
      await finishDelivery(db, next.ref, outcome);
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    if (outcome === "credits") report({ operation: "sms_credits_exhausted" });
    if (outcome === "unauthorized") report({ operation: "sms_sender_unauthorized" });
    if (heldOutcomes.has(outcome)) break;
  }

  if (Object.keys(counts).length) report({ operation: "sms_queue", outcomes: counts });
}
