import console from "node:console";
import { setTimeout as wait } from "node:timers/promises";
import { URL } from "node:url";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { checkEventBeforeSend, isCurrentRecipient } from "./event-recipient.js";

const priorities = [0, 1];
// Closure notices, RSVP confirmations, and event updates precede announcements.
const kindPriorities = { "event-closure": 0, "event-update": 0, "rsvp-confirmation": 0, announcement: 1 };
// Closure notices and host invitations remain due across daily quota resets.
const alwaysReadyWindow = "0000-00-00";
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

function nextMonthWindow(window) {
  const date = new Date(`${window.slice(0, 7)}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return date.toISOString().slice(0, 10);
}

function report(entry) {
  console.info(JSON.stringify(entry));
}

function savedContactEmail(snapshot) {
  const email = snapshot.get("contactEmail");
  return typeof email === "string" && email.length > 0 ? email : null;
}

async function expandBatch(db, auth, timeZone) {
  const [batch] = (await db.collection("eventEmailBatches").where("state", "==", "pending")
    .orderBy("createdAt").limit(1).get()).docs;
  if (!batch) return false;
  // Batches written before confirmation emails carry no kind and are event updates.
  const { kind = "event-update", eventId, eventName, labels, recipients, createdAt } = batch.data();
  if (!Object.hasOwn(kindPriorities, kind)) {
    // A kind this worker can't send (for example, written by a newer app before the worker is deployed)
    // is set aside so it can't hold every later batch. Set it back to pending after deploying a worker
    // that supports it; delivery IDs derive from the batch, so expanding it again is safe.
    await db.runTransaction(async (transaction) => {
      if ((await transaction.get(batch.ref)).get("state") !== "pending") return;
      transaction.update(batch.ref, { state: "unsupported", reason: "unknown_kind" });
    });
    report({ operation: "email_batch_unsupported", batchId: batch.id, kind: String(kind) });
    return true;
  }
  const closure = kind === "event-closure";
  // The closure transaction already selected recipients with an address.
  const { users } = closure ? { users: [] } : await auth.getUsers(recipients.map(({ uid }) => ({ uid })));
  const accounts = new Map(users.map((user) => [user.uid, user]));
  const contacts = db.collection("guestContacts");
  const contactRefs = users.filter((user) => !user.disabled && !user.email).map(({ uid }) => contacts.doc(uid));
  const savedContacts = contactRefs.length > 0 ? await db.getAll(...contactRefs) : [];
  const hasSavedEmail = new Set(savedContacts.filter(savedContactEmail).map(({ id }) => id));
  const readyWindow = closure ? alwaysReadyWindow : windowFor(createdAt.toDate(), timeZone);

  await db.runTransaction(async (transaction) => {
    if ((await transaction.get(batch.ref)).get("state") !== "pending") return;
    if (!closure && (await transaction.get(db.collection("events").doc(eventId))).get("closedAt")) {
      transaction.update(batch.ref, {
        state: "skipped", reason: "event_closed", recipients: FieldValue.delete(),
        deliveryCount: 0, skippedCount: recipients.length,
      });
      return;
    }
    let deliveryCount = 0;
    for (const recipient of recipients) {
      const account = accounts.get(recipient.uid);
      const ref = db.collection("emailDeliveries").doc(`${batch.id}-${recipient.participantId}`);
      const delivery = {
        kind, priority: kindPriorities[kind], eventId, ...(labels && { labels }), recipient, createdAt,
        ...(closure && { eventName: eventName ?? null }),
      };
      if (!closure && (!account || account.disabled || (!account.email && !hasSavedEmail.has(recipient.uid)))) {
        transaction.create(ref, {
          ...delivery, state: "skipped", reason: !account || account.disabled ? "ineligible" : "no_email",
          finishedAt: FieldValue.serverTimestamp(),
        });
      } else {
        transaction.create(ref, { ...delivery, state: "queued", readyWindow });
        deliveryCount++;
      }
    }
    transaction.update(batch.ref, {
      state: "expanded", recipients: FieldValue.delete(), deliveryCount, skippedCount: recipients.length - deliveryCount,
    });
  });
  return true;
}

function quotaExhaustion(control, limits) {
  if (control.monthlyExhausted || control.monthUsed >= limits.monthly) return "monthly_quota";
  if (control.dailyExhausted || control.used >= limits.daily) return "daily_quota";
  return null;
}

async function synchronizeQuota(db, quota, window, timeZone, limits) {
  const control = await db.runTransaction(async (transaction) => {
    const current = (await transaction.get(quota)).data();
    if (current && current.window >= window) return { ...current, opened: false };
    const sameMonth = current?.window.slice(0, 7) === window.slice(0, 7);
    const next = {
      window, used: 0, monthUsed: sameMonth ? current.monthUsed : 0,
      monthlyExhausted: sameMonth && current.monthlyExhausted === true,
      ...(current?.pauseUntil && { pauseUntil: current.pauseUntil }),
    };
    transaction.set(quota, next);
    return { ...next, opened: true, reset: !!current };
  });

  if (control.reset) report({ operation: "email_quota_reset", window, nextWindow: nextWindow(window), timeZone, limit: limits.daily });
  return control;
}

async function findDelivery(db, window, allowAnnouncements) {
  for (const priority of allowAnnouncements ? priorities : [0]) {
    const queued = db.collection("emailDeliveries").where("state", "==", "queued").where("priority", "==", priority);
    // Older invitation workers replaced the sentinel with a date after quota exhaustion.
    // Only legacy invitation rows may be looked up from an earlier window.
    const [current, legacy] = await Promise.all([
      queued.where("readyWindow", "in", [alwaysReadyWindow, window]).orderBy("createdAt").limit(1).get(),
      queued.where("kind", "==", "host-invite").where("readyWindow", ">", alwaysReadyWindow)
        .where("readyWindow", "<", window).orderBy("readyWindow").orderBy("createdAt").limit(1).get(),
    ]);
    const [ready] = current.docs;
    const [carriedInvite] = legacy.docs;
    const delivery = carriedInvite && (!ready || carriedInvite.get("createdAt") < ready.get("createdAt"))
      ? carriedInvite
      : ready;
    if (delivery) return delivery.ref;
  }
  return null;
}

async function reportHeldDeliveries(db, window, exhausted) {
  let held = db.collection("emailDeliveries").where("state", "==", "queued")
    .where("readyWindow", exhausted ? "<=" : "<", window);
  // Report ordinary event overflow separately from work that stays due across windows.
  if (!exhausted) held = held.where("kind", "in", Object.keys(templates));
  const { count } = (await held.count().get()).data();
  if (count) report({ operation: "email_queue_held", window, count });
}

function skip(transaction, ref, reason) {
  transaction.update(ref, {
    state: "skipped", reason, finishedAt: FieldValue.serverTimestamp(), token: FieldValue.delete(),
  });
  return { status: "skipped", reason };
}

async function claimDelivery(db, ref, quotaRef, { eventWindow, quotaWindow, timeZone, limits, now }) {
  return db.runTransaction(async (transaction) => {
    const [deliveryDoc, quotaDoc] = await transaction.getAll(ref, quotaRef);
    const delivery = deliveryDoc.data();
    const quota = quotaDoc.data();
    if (delivery?.state !== "queued") return { status: "changed" };
    const hostInvite = delivery.kind === "host-invite";
    const closure = delivery.kind === "event-closure";
    const ready = hostInvite
      ? typeof delivery.readyWindow === "string" && delivery.readyWindow <= eventWindow
      : delivery.readyWindow === (closure ? alwaysReadyWindow : eventWindow);
    if (!ready) return { status: "changed" };
    if (quota?.window !== quotaWindow || quota.pauseUntil?.toMillis() > now.getTime()) return { status: "paused" };

    if (!hostInvite && !closure) {
      // Older builds could move readyWindow forward. Restore the originating window
      // so legacy deferred event records cannot be sent under a fresh quota.
      const originalWindow = windowFor(delivery.createdAt.toDate(), timeZone);
      if (originalWindow !== eventWindow) {
        transaction.update(ref, { readyWindow: originalWindow });
        return { status: "held" };
      }
    }
    const exhausted = quotaExhaustion(quota, limits);
    if (exhausted) return { status: "exhausted", reason: exhausted };

    let target;
    if (hostInvite) {
      const invite = (await transaction.get(db.collection("hostInvitations").doc(delivery.invitationId))).data();
      if (!invite || invite.revokedAt || invite.acceptedAt || invite.expiresAt.toMillis() <= now.getTime()) {
        return skip(transaction, ref, "invitation_unavailable");
      }
      target = { email: invite.email };
    } else if (closure) {
      const event = await transaction.get(db.collection("events").doc(delivery.eventId));
      if (!event.get("closedAt") || typeof delivery.eventName !== "string" || !delivery.eventName) {
        return skip(transaction, ref, "ineligible");
      }
      target = { eventName: delivery.eventName };
    } else {
      const eventRef = db.collection("events").doc(delivery.eventId);
      const [eventDoc, guestDoc] = await transaction.getAll(
        eventRef, eventRef.collection("participants").doc(delivery.recipient.participantId),
      );
      const event = eventDoc.data();
      if (event?.closedAt) return skip(transaction, ref, "event_closed");
      if (!event || !isCurrentRecipient(guestDoc.data(), delivery.recipient)) {
        return skip(transaction, ref, "ineligible");
      }
      target = { eventName: event.name, eventRef };
    }

    const reserved = { used: quota.used + 1, monthUsed: quota.monthUsed + 1 };
    transaction.update(quotaRef, reserved);
    transaction.update(ref, { state: "submitting", claimedAt: Timestamp.fromDate(now) });
    return { status: "claimed", delivery, target, exhausted: quotaExhaustion(reserved, limits) };
  });
}

async function currentContact(db, auth, uid) {
  try {
    const user = await auth.getUser(uid);
    if (user.disabled) return null;

    const contact = await db.collection("guestContacts").doc(uid).get();
    return savedContactEmail(contact) ?? user.email ?? null;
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
  if (delivery.kind === "event-closure") {
    return {
      email,
      subject: "Taal · Event closed",
      textContent: `${target.eventName}\n\nThis event has been closed in Taal.`,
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

const requeueOutcomes = new Set(["daily_quota", "monthly_quota", "retry", "unauthorized", "boundary"]);

async function finishDelivery(db, ref, quotaRef, window, result, now) {
  await db.runTransaction(async (transaction) => {
    const [deliveryDoc, quotaDoc] = await transaction.getAll(ref, quotaRef);
    if (deliveryDoc.get("state") !== "submitting") return;
    const quota = quotaDoc.data();
    const sameDay = quota?.window === window;
    const sameMonth = quota?.window.slice(0, 7) === window.slice(0, 7);
    const requeue = requeueOutcomes.has(result);
    const skipped = result === "no_email" || result === "rejected" || result === "event_closed" || result === "ineligible";
    const changes = {};

    if (requeue || skipped) {
      if (sameDay) changes.used = Math.max(0, quota.used - 1);
      if (sameMonth) changes.monthUsed = Math.max(0, quota.monthUsed - 1);
    }
    if (sameDay && result === "daily_quota") changes.dailyExhausted = true;
    if (sameMonth && result === "monthly_quota") changes.monthlyExhausted = true;
    if (result === "retry" || result === "unauthorized") {
      changes.pauseUntil = Timestamp.fromMillis(Math.max(quota.pauseUntil?.toMillis() ?? 0, now.getTime() + 60_000));
    }
    if (Object.keys(changes).length) transaction.update(quotaRef, changes);

    if (requeue) {
      transaction.update(ref, { state: "queued", reason: result, claimedAt: FieldValue.delete() });
    } else {
      transaction.update(ref, {
        state: skipped ? "skipped" : result, reason: result,
        finishedAt: FieldValue.serverTimestamp(), token: FieldValue.delete(),
      });
    }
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
  db, auth, appOrigin, sendEmail, timeZone, resendLimits: limits, clock = () => new Date(), sleep = wait,
}) {
  if (!limits || ![limits.daily, limits.monthly, limits.requestsPerSecond].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new Error("Resend requires positive daily, monthly, and per-second email limits.");
  }
  // Keep the original event window for eligibility. Resend's send budget resets in UTC.
  const quotaTimeZone = "UTC";
  const quota = db.collection("emailDeliveryControl").doc("resend");

  const started = clock();
  await resolveInterruptedClaims(db, started);
  let reportBacklog = false;
  for (let index = 0; index < 3; index++) {
    if (!await expandBatch(db, auth, timeZone)) break;
    reportBacklog = true;
  }
  const pendingBatches = await db.collection("eventEmailBatches").where("state", "==", "pending").limit(1).get();

  let syncedWindow;
  let eventWindow;
  let exhausted;
  const counts = {};
  for (let index = 0; index < 24; index++) {
    const now = clock();
    if (now.getTime() - started.getTime() > 65_000) break;
    eventWindow = windowFor(now, timeZone);
    const quotaWindow = windowFor(now, quotaTimeZone);
    if (quotaWindow !== syncedWindow) {
      const control = await synchronizeQuota(db, quota, quotaWindow, quotaTimeZone, limits);
      syncedWindow = quotaWindow;
      reportBacklog ||= control.opened;
      if (control.window !== quotaWindow || control.pauseUntil?.toMillis() > now.getTime()) break;
      exhausted = quotaExhaustion(control, limits);
      if (exhausted) break;
    }

    const ref = await findDelivery(db, eventWindow, pendingBatches.empty);
    if (!ref) break;
    const claim = await claimDelivery(db, ref, quota, { eventWindow, quotaWindow, timeZone, limits, now });
    if (claim.status === "paused") break;
    if (claim.status === "changed") continue;
    if (claim.status === "held") {
      reportBacklog = true;
      continue;
    }
    if (claim.status === "exhausted") {
      exhausted = claim.reason;
      reportBacklog = true;
      break;
    }
    let outcome = claim.reason;
    if (claim.status === "claimed") {
      let submitted = false;
      const email = claim.target.email ?? await currentContact(db, auth, claim.delivery.recipient.uid);
      // An event can close while the worker is resolving a recipient's email address.
      const unavailable = email && email !== "retry" && claim.target.eventRef
        ? await checkEventBeforeSend(claim.target.eventRef)
        : null;
      const boundaryCheck = new Date(clock().getTime() + 15_000);
      if (unavailable) {
        outcome = unavailable;
      } else if (windowFor(boundaryCheck, timeZone) !== eventWindow ||
          windowFor(boundaryCheck, quotaTimeZone) !== quotaWindow) {
        outcome = "boundary";
      } else if (email === "retry") {
        outcome = "retry";
      } else if (!email) {
        outcome = "no_email";
      } else {
        outcome = await sendEmail({ ...prepareMessage(appOrigin, claim, email), deliveryId: ref.id });
        submitted = true;
      }
      await finishDelivery(db, ref, quota, quotaWindow, outcome, clock());
      // The task queue dispatches one worker at a time. Space sends within a task and across task boundaries.
      if (submitted) await sleep(Math.ceil(1000 / limits.requestsPerSecond));
    }
    counts[outcome] = (counts[outcome] ?? 0) + 1;

    if (outcome === "daily_quota" || outcome === "monthly_quota") exhausted = outcome;
    else if (outcome === "sent" || outcome === "unknown") exhausted = claim.exhausted;
    if (exhausted) {
      reportBacklog = true;
      const monthly = exhausted === "monthly_quota";
      report({
        operation: "email_quota_exhausted", window: quotaWindow, timeZone: quotaTimeZone,
        nextWindow: monthly ? nextMonthWindow(quotaWindow) : nextWindow(quotaWindow),
        limit: monthly ? limits.monthly : limits.daily, reason: exhausted,
      });
      break;
    }
    if (requeueOutcomes.has(outcome)) break;
  }

  if (Object.keys(counts).length) report({ operation: "email_queue", window: syncedWindow, outcomes: counts });
  if (reportBacklog && eventWindow) await reportHeldDeliveries(db, eventWindow, exhausted);
}
