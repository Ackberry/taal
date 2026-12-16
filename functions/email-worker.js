import console from "node:console";
import { URL } from "node:url";
import { FieldValue, Timestamp } from "firebase-admin/firestore";

const priorities = [0, 1];
const staleClaimMs = 5 * 60_000;

const templates = {
  "event-update": {
    subject: "Event details changed",
    text: ({ labels }) => `Updated: ${labels.join(", ")}.`,
  },
  "rsvp-confirmation": { subject: "RSVP confirmed", text: () => "Your RSVP is confirmed." },
  announcement: { subject: "New event announcement", text: () => "A new announcement is available." },
};

function windowFor(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function nextWindow(window) {
  return new Date(Date.parse(`${window}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

function report(entry) {
  console.info(JSON.stringify(entry));
}

async function expandBatch(db, auth, timeZone) {
  const [batch] = (await db.collection("eventEmailBatches").where("state", "==", "pending")
    .orderBy("createdAt").limit(1).get()).docs;
  if (!batch) return false;
  const { eventId, labels, recipients, createdAt } = batch.data();
  const { users } = await auth.getUsers(recipients.map(({ uid }) => ({ uid })));
  const addressable = new Set(users.filter(({ email, disabled }) => email && !disabled).map(({ uid }) => uid));

  await db.runTransaction(async (transaction) => {
    if ((await transaction.get(batch.ref)).get("state") !== "pending") return;
    let deliveryCount = 0;
    for (const recipient of recipients) {
      if (!addressable.has(recipient.uid)) continue;
      transaction.create(db.collection("emailDeliveries").doc(`${batch.id}-${recipient.participantId}`), {
        kind: "event-update", priority: 0, eventId, labels, recipient, createdAt, state: "queued",
        readyWindow: windowFor(createdAt.toDate(), timeZone),
      });
      deliveryCount++;
    }
    transaction.update(batch.ref, { state: "expanded", recipients: FieldValue.delete(), deliveryCount });
  });
  return true;
}

async function synchronizeQuota(db, quota, window, timeZone, limit) {
  const changed = await db.runTransaction(async (transaction) => {
    const current = (await transaction.get(quota)).data();
    if (current && current.window >= window) return false;
    transaction.set(quota, { window, used: 0 });
    return !!current;
  });

  if (changed) report({ operation: "email_quota_reset", window, nextWindow: nextWindow(window), timeZone, limit });
}

async function findDelivery(db, window, allowAnnouncements) {
  for (const priority of allowAnnouncements ? priorities : [0]) {
    const [delivery] = (await db.collection("emailDeliveries").where("state", "==", "queued")
      .where("priority", "==", priority).where("readyWindow", "<=", window)
      .orderBy("readyWindow").orderBy("createdAt").limit(1).get()).docs;
    if (delivery) return delivery.ref;
  }
  return null;
}

function isCurrentRecipient(guest, recipient) {
  return guest?.uid === recipient.uid && guest.membershipStatus === "active" &&
    guest.rsvpStatus === "confirmed" && !guest.blockedAt &&
    (guest.joinedAt?.toMillis() ?? null) === (recipient.joinedAt?.toMillis() ?? null);
}

function skip(transaction, ref, reason) {
  transaction.update(ref, {
    state: "skipped", reason, finishedAt: FieldValue.serverTimestamp(), token: FieldValue.delete(),
  });
  return { status: "skipped", reason };
}

async function claimDelivery(db, ref, quotaRef, window, timeZone, limit, now) {
  return db.runTransaction(async (transaction) => {
    const [deliveryDoc, quotaDoc] = await transaction.getAll(ref, quotaRef);
    const delivery = deliveryDoc.data();
    const quota = quotaDoc.data();
    if (delivery?.state !== "queued" || delivery.readyWindow > window) return { status: "changed" };
    if (quota?.window !== window || quota.pauseUntil?.toMillis() > now.getTime()) return { status: "paused" };

    const originalWindow = windowFor(delivery.createdAt.toDate(), timeZone);
    if (delivery.kind === "announcement" && (originalWindow !== window || quota.used >= limit)) {
      return skip(transaction, ref, "announcement_quota");
    }
    const hostInvite = delivery.kind === "host-invite";
    if (!hostInvite && window > nextWindow(delivery.deferredWindow ?? originalWindow)) {
      return skip(transaction, ref, "expired");
    }

    let target;
    if (hostInvite) {
      const invite = (await transaction.get(db.collection("hostInvitations").doc(delivery.invitationId))).data();
      if (!invite || invite.revokedAt || invite.acceptedAt || invite.expiresAt.toMillis() <= now.getTime()) {
        return skip(transaction, ref, "invitation_unavailable");
      }
      target = { email: invite.email };
    } else {
      const eventRef = db.collection("events").doc(delivery.eventId);
      const [eventDoc, guestDoc] = await transaction.getAll(
        eventRef, eventRef.collection("participants").doc(delivery.recipient.participantId),
      );
      const event = eventDoc.data();
      if (!event || !isCurrentRecipient(guestDoc.data(), delivery.recipient)) return skip(transaction, ref, "ineligible");
      if (window !== originalWindow && event.startAt?.toMillis() <= now.getTime()) {
        return skip(transaction, ref, "event_started");
      }
      target = { eventName: event.name };
    }

    if (quota.used >= limit) {
      transaction.update(ref, {
        readyWindow: nextWindow(window),
        deferredWindow: delivery.deferredWindow ?? window,
        reason: "quota_deferred",
      });
      return { status: "deferred", reason: "quota_deferred" };
    }

    transaction.update(quotaRef, { used: quota.used + 1 });
    transaction.update(ref, { state: "submitting", claimedAt: Timestamp.fromDate(now) });
    return { status: "claimed", delivery, target, used: quota.used + 1 };
  });
}

async function currentContact(auth, uid) {
  try {
    const user = await auth.getUser(uid);
    return user.disabled ? null : user.email ?? null;
  } catch (error) {
    if (error?.code === "auth/user-not-found") return null;
    return "retry";
  }
}

function prepareMessage(appOrigin, claim, email) {
  const { target, delivery } = claim;
  if (delivery.kind === "host-invite") {
    const url = new URL(`/host/invite/${delivery.invitationId}-${delivery.token}`, appOrigin);
    return {
      email,
      subject: "Taal · Invitation to host events",
      textContent: `You’ve been invited to host events on Taal. Sign in with the invited Google account to accept.\n\n${url.href}`,
    };
  }
  const template = templates[delivery.kind];
  const eventUrl = new URL(`/events/${delivery.eventId}`, appOrigin);
  return {
    email,
    subject: `Taal · ${template.subject}`,
    textContent: `${target.eventName}\n\n${template.text(delivery)}\n\nOpen the event in Taal: ${eventUrl.href}`,
  };
}

async function finishDelivery(db, ref, quotaRef, window, limit, result, now) {
  await db.runTransaction(async (transaction) => {
    const [deliveryDoc, quotaDoc] = await transaction.getAll(ref, quotaRef);
    const delivery = deliveryDoc.data();
    if (delivery?.state !== "submitting") return false;
    const quota = quotaDoc.data();
    const sameWindow = quota?.window === window;

    if (result === "quota") {
      if (sameWindow) transaction.update(quotaRef, { used: limit });
      transaction.update(ref, {
        state: delivery.kind === "announcement" ? "skipped" : "queued",
        readyWindow: nextWindow(window),
        deferredWindow: delivery.deferredWindow ?? window,
        reason: delivery.kind === "announcement" ? "announcement_quota" : "quota_deferred",
      });
    } else if (result === "retry" || result === "boundary") {
      if (sameWindow) {
        transaction.update(quotaRef, {
          used: Math.max(0, quota.used - 1),
          ...(result === "retry" && { pauseUntil: Timestamp.fromMillis(now.getTime() + 60_000) }),
        });
      }
      transaction.update(ref, { state: "queued", reason: result });
    } else {
      if (sameWindow && (result === "no_email" || result === "rejected")) {
        transaction.update(quotaRef, { used: Math.max(0, quota.used - 1) });
      }
      const state = result === "no_email" || result === "rejected" ? "skipped" : result;
      transaction.update(ref, { state, reason: result, finishedAt: FieldValue.serverTimestamp(), token: FieldValue.delete() });
    }
    return true;
  });
}

async function resolveInterruptedClaims(db, now) {
  const cutoff = Timestamp.fromMillis(now.getTime() - staleClaimMs);
  const claims = await db.collection("emailDeliveries").where("state", "==", "submitting")
    .where("claimedAt", "<", cutoff).limit(24).get();
  if (claims.empty) return;
  const batch = db.batch();
  for (const claim of claims.docs) {
    batch.update(claim.ref, {
      state: "unknown", reason: "interrupted_submission", token: FieldValue.delete(),
    }, { lastUpdateTime: claim.updateTime });
  }
  await batch.commit();
}

export async function runEmailQueue({
  db, auth, appOrigin, sendEmail, timeZone, limit = 300, clock = () => new Date(),
}) {
  const started = clock();
  await resolveInterruptedClaims(db, started);
  for (let index = 0; index < 3; index++) {
    if (!await expandBatch(db, auth, timeZone)) break;
  }
  const pendingBatches = await db.collection("eventEmailBatches").where("state", "==", "pending").limit(1).get();

  const quota = db.collection("emailDeliveryControl").doc("brevo");
  let syncedWindow;
  let reportedExhaustion = false;
  const counts = {};
  for (let index = 0; index < 24; index++) {
    const now = clock();
    if (now.getTime() - started.getTime() > 65_000) break;
    const window = windowFor(now, timeZone);
    if (window !== syncedWindow) {
      await synchronizeQuota(db, quota, window, timeZone, limit);
      syncedWindow = window;
      reportedExhaustion = false;
    }

    const ref = await findDelivery(db, window, pendingBatches.empty);
    if (!ref) break;
    const claim = await claimDelivery(db, ref, quota, window, timeZone, limit, now);
    if (claim.status === "paused") break;
    if (claim.status === "changed") continue;
    let outcome = claim.reason;
    if (claim.status === "claimed") {
      const email = claim.target.email ?? await currentContact(auth, claim.delivery.recipient.uid);
      if (windowFor(new Date(clock().getTime() + 15_000), timeZone) !== window) outcome = "boundary";
      else if (email === "retry") outcome = "retry";
      else outcome = email ? await sendEmail(prepareMessage(appOrigin, claim, email)) : "no_email";
      await finishDelivery(db, ref, quota, window, limit, outcome, clock());
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;

    if (!reportedExhaustion && (claim.status === "deferred" || outcome === "quota" ||
        (outcome === "sent" && claim.used === limit) || outcome === "announcement_quota")) {
      report({ operation: "email_quota_exhausted", window, nextWindow: nextWindow(window), timeZone, limit });
      reportedExhaustion = true;
    }
    if (outcome === "retry" || outcome === "boundary") break;
  }

  if (Object.keys(counts).length) report({ operation: "email_queue", window: syncedWindow, outcomes: counts });
}
