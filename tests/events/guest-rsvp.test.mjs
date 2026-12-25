import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const db = getFirestore(initializeApp({ projectId: "demo-taal" }));
const startAt = "2031-04-13T16:47:00.000Z";
const rsvpButton = /<button[^>]*>RSVP<\/button>/;
const cancelButton = /<button[^>]*>Cancel RSVP<\/button>/;

async function createEvent(fields = {}) {
  const event = db.collection("events").doc("test-" + randomUUID());
  await event.create({
    name: "Test event",
    startAt: Timestamp.fromDate(new Date(startAt)),
    ...fields,
  });
  return event;
}

async function addMember(event, account, fields = {}) {
  const key = createHash("sha256").update(account.uid).digest("hex");
  const ref = event.collection("participants").doc(key);
  await ref.create({
    uid: account.uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "none",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...fields,
  });
  return ref;
}

function submit(event, account, origin = appOrigin) {
  return requestRsvp("POST", event, account, origin);
}

function cancel(event, account, origin = appOrigin) {
  return requestRsvp("DELETE", event, account, origin);
}

function requestRsvp(method, event, account, origin) {
  return fetch(appOrigin + "/api/events/" + event.id + "/rsvp", {
    method,
    headers: { origin, ...(account && { cookie: account.cookie }) },
  });
}

async function eventPage(event, account) {
  const response = await fetch(appOrigin + "/events/" + event.id, { headers: { cookie: account.cookie } });
  assert.equal(response.status, 200);
  return response.text();
}

async function savedOutcome(response) {
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { rsvpStatus } = await response.json();
  return rsvpStatus;
}

test("RSVP requires a verified, active, unblocked guest and the app origin", async () => {
  const [guest, host] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent({ ownerUid: host.uid });
  assert.equal((await submit(event)).status, 401);
  assert.equal((await submit(event, guest, "https://example.test")).status, 403);
  assert.equal((await submit(event, guest)).status, 404);
  await addMember(event, host);
  assert.equal((await submit(event, host)).status, 404);

  const member = await addMember(event, guest, { blockedAt: Timestamp.now() });
  assert.equal((await submit(event, guest)).status, 404);
  await member.update({ blockedAt: null, membershipStatus: "canceled" });
  assert.equal((await submit(event, guest)).status, 404);
  assert.equal((await member.get()).get("rsvpStatus"), "none");
});

test("concurrent RSVPs for the final spot save one outcome per guest", async () => {
  const event = await createEvent({ capacity: 1 });
  const guests = await Promise.all([signIn(), signIn()]);
  const members = await Promise.all(guests.map((guest) => addMember(event, guest)));
  const beforeRsvp = await eventPage(event, guests[0]);
  assert.match(beforeRsvp, rsvpButton);
  assert.doesNotMatch(beforeRsvp, cancelButton);
  const outcomes = await Promise.all(guests.map(async (guest) => savedOutcome(await submit(event, guest))));
  assert.deepEqual([...outcomes].sort(), ["confirmed", "waitlisted"]);

  for (const [index, guest] of guests.entries()) {
    const member = members[index];
    const before = (await member.get()).data();
    assert.equal(before.rsvpStatus, outcomes[index]);
    assert.equal(await savedOutcome(await submit(event, guest)), outcomes[index]);
    assert.deepEqual((await member.get()).data(), before);

    const view = await fetch(appOrigin + "/api/events/" + event.id, { headers: { cookie: guest.cookie } });
    assert.equal(view.status, 200);
    const details = outcomes[index] === "confirmed" ? { details: { startAt }, songRequestsOpen: true } : {};
    assert.deepEqual(await view.json(), {
      name: "Test event", role: "guest", rsvpStatus: outcomes[index], ...details,
    });

    const page = await eventPage(event, guest);
    assert.doesNotMatch(page, rsvpButton);
    assert.match(page, cancelButton);
    if (outcomes[index] === "confirmed") {
      assert.match(page, /You’re going/);
      assert.ok(page.includes(startAt));
    } else {
      assert.match(page, /You’re on the waitlist/);
      assert.ok(!page.includes(startAt));
    }
  }
  assert.equal((await event.get()).get("rsvpSequence"), 2);
});

test("an open spot goes to the oldest eligible waitlisted guest", async () => {
  const event = await createEvent({ capacity: 1 });
  const [first, second, incoming] = await Promise.all([signIn(), signIn(), signIn()]);
  const earlier = await addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 4 });
  const later = await addMember(event, second, { rsvpStatus: "waitlisted", waitlistPosition: 5 });
  const newcomer = await addMember(event, incoming);

  assert.equal(await savedOutcome(await submit(event, incoming)), "waitlisted");
  assert.equal((await earlier.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await earlier.get()).get("waitlistPosition"), null);
  assert.equal((await later.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await later.get()).get("waitlistPosition"), 5);
  assert.equal((await newcomer.get()).get("waitlistPosition"), 6);
});

test("the contact email prompt follows confirmed SMS attendance and the saved account address", async (t) => {
  const [guest, googleGuest] = await Promise.all([signInByPhone(), signIn()]);
  const event = await createEvent();
  const limitedEvent = await createEvent({ capacity: 1 });
  const contact = db.collection("guestContacts").doc(guest.uid);
  t.after(async () => {
    await Promise.all([contact.delete(), db.recursiveDelete(event), db.recursiveDelete(limitedEvent)]);
  });
  const [directMember, promotedMember] = await Promise.all([
    addMember(event, guest),
    addMember(limitedEvent, guest),
    addMember(limitedEvent, googleGuest),
  ]);
  const prompt = /<button[^>]*>Skip for now<\/button>/;

  assert.doesNotMatch(await eventPage(event, guest), prompt);
  assert.equal(await savedOutcome(await submit(event, guest)), "confirmed");
  assert.match(await eventPage(event, guest), prompt);

  assert.equal(await savedOutcome(await submit(limitedEvent, googleGuest)), "confirmed");
  assert.doesNotMatch(await eventPage(limitedEvent, googleGuest), prompt);
  assert.equal(await savedOutcome(await submit(limitedEvent, guest)), "waitlisted");
  assert.doesNotMatch(await eventPage(limitedEvent, guest), prompt);

  assert.equal((await cancel(limitedEvent, googleGuest)).status, 204);
  const promotedPage = await eventPage(limitedEvent, guest);
  assert.match(promotedPage, prompt);
  assert.ok(promotedPage.includes(startAt));

  const beforeSave = await Promise.all([directMember.get(), promotedMember.get()]);
  const contactEmail = "event-updates@example.test";
  const response = await fetch(`${appOrigin}/api/account/contact-email`, {
    method: "PATCH",
    headers: { origin: appOrigin, cookie: guest.cookie, "content-type": "application/json" },
    body: JSON.stringify({ contactEmail }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { contactEmail });

  const account = await fetch(`${appOrigin}/account`, { headers: { cookie: guest.cookie } });
  assert.equal(account.status, 200);
  assert.match(await account.text(), /<input[^>]*id="contact-email"[^>]*value="event-updates@example\.test"/);
  for (const attendedEvent of [event, limitedEvent]) {
    const page = await eventPage(attendedEvent, guest);
    assert.doesNotMatch(page, prompt);
    assert.ok(page.includes(startAt));
  }
  const afterSave = await Promise.all([directMember.get(), promotedMember.get()]);
  assert.deepEqual(afterSave.map((member) => member.data()), beforeSave.map((member) => member.data()));
});

test("an event without capacity confirms existing waitlisted guests and new RSVPs", async () => {
  const event = await createEvent({ capacity: null });
  const [first, second] = await Promise.all([signIn(), signIn()]);
  const earlier = await addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  await addMember(event, second);

  const duplicate = await Promise.all([submit(event, second), submit(event, second)]);
  assert.deepEqual(await Promise.all(duplicate.map(savedOutcome)), ["confirmed", "confirmed"]);
  assert.equal((await earlier.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await event.get()).get("rsvpSequence"), 2);
});

test("cancellation requires a verified same-origin guest with an active RSVP", async () => {
  const [host, guest, otherGuest] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent({ ownerUid: host.uid, capacity: 1 });
  await addMember(event, host, { rsvpStatus: "confirmed" });
  const member = await addMember(event, guest, { rsvpStatus: "confirmed" });
  const before = (await member.get()).data();
  assert.equal((await cancel(event)).status, 401);
  assert.equal((await cancel(event, guest, "https://example.test")).status, 403);
  assert.equal((await cancel(event, host)).status, 404);
  assert.doesNotMatch(await eventPage(event, host), cancelButton);
  assert.equal((await cancel(event, otherGuest)).status, 404);

  const ineligible = await addMember(event, otherGuest);
  assert.equal((await cancel(event, otherGuest)).status, 404);
  await ineligible.update({ rsvpStatus: "waitlisted", waitlistPosition: 1, blockedAt: Timestamp.now() });
  assert.equal((await cancel(event, otherGuest)).status, 404);
  assert.deepEqual((await member.get()).data(), before);
  assert.equal((await ineligible.get()).get("rsvpStatus"), "waitlisted");
});

test("duplicate cancellation of a confirmed RSVP releases one spot and revokes private access", async () => {
  const [guest, first, second, incoming] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent({ capacity: 1, rsvpSequence: 2 });
  const member = await addMember(event, guest, { rsvpStatus: "confirmed" });
  const earlier = await addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const later = await addMember(event, second, { rsvpStatus: "waitlisted", waitlistPosition: 2 });
  const newcomer = await addMember(event, incoming);

  const [firstCancel, duplicate, submission] = await Promise.all([
    cancel(event, guest), cancel(event, guest), submit(event, incoming),
  ]);
  for (const response of [firstCancel, duplicate, await cancel(event, guest)]) {
    assert.equal(response.status, 204, await response.clone().text());
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), "");
  }
  assert.equal(await savedOutcome(submission), "waitlisted");

  const canceled = (await member.get()).data();
  assert.equal(canceled.membershipStatus, "canceled");
  assert.equal(canceled.rsvpStatus, "none");
  assert.equal(canceled.waitlistPosition, null);
  assert.equal((await earlier.get()).get("rsvpStatus"), "confirmed");
  assert.equal((await later.get()).get("rsvpStatus"), "waitlisted");
  assert.equal((await later.get()).get("waitlistPosition"), 2);
  assert.equal((await newcomer.get()).get("waitlistPosition"), 3);

  const headers = { cookie: guest.cookie };
  assert.equal((await fetch(appOrigin + "/api/events/" + event.id, { headers })).status, 404);
  assert.equal((await fetch(appOrigin + "/events/" + event.id, { headers })).status, 404);
  assert.equal((await submit(event, guest)).status, 404);
});

test("no URL shows a cancellation confirmation or tells a hidden event from a missing one", async () => {
  const [host, guest] = await Promise.all([signIn(), signIn()]);
  const [hidden, listed] = await Promise.all([
    createEvent({ ownerUid: host.uid, name: "Hidden supper", privateDetails: { location: "Hidden address" } }),
    createEvent({ ownerUid: host.uid, name: "Listed supper", privateDetails: { location: "Hidden address" }, listed: true }),
  ]);
  await Promise.all([hidden, listed].map((event) => addMember(event, guest, { rsvpStatus: "confirmed" })));
  for (const event of [hidden, listed]) {
    assert.match(await eventPage(event, guest), /Hidden address/);
    assert.equal((await cancel(event, guest)).status, 204);
  }

  const missing = db.collection("events").doc("test-" + randomUUID());
  for (const [event, status] of [[hidden, 404], [missing, 404], [listed, 200]]) {
    for (const query of ["", "?canceled=1", "?rsvp=canceled"]) {
      const response = await fetch(appOrigin + "/events/" + event.id + query, { headers: { cookie: guest.cookie } });
      const html = await response.text();
      assert.equal(response.status, status);
      assert.doesNotMatch(html, /RSVP canceled|You’ve left this event|Hidden supper|Hidden address/);
    }
  }
});

test("leaving the waitlist preserves its order and re-entry joins at the end", async () => {
  const [host, confirmed, guest, first, second] = await Promise.all([
    signIn(), signIn(), signIn(), signIn(), signIn(),
  ]);
  const event = await createEvent({ ownerUid: host.uid, listed: true, capacity: 1, rsvpSequence: 3 });
  const attendee = await addMember(event, confirmed, { rsvpStatus: "confirmed" });
  const member = await addMember(event, guest, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const earlier = await addMember(event, first, { rsvpStatus: "waitlisted", waitlistPosition: 2 });
  const later = await addMember(event, second, { rsvpStatus: "waitlisted", waitlistPosition: 3 });
  const earlierBefore = (await earlier.get()).data();
  const laterBefore = (await later.get()).data();

  assert.equal((await cancel(event, guest)).status, 204);
  const canceled = (await member.get()).data();
  assert.equal(canceled.membershipStatus, "canceled");
  assert.equal(canceled.waitlistPosition, null);
  assert.equal(canceled.rsvpStatus, "none");
  assert.equal((await attendee.get()).get("rsvpStatus"), "confirmed");
  assert.deepEqual((await earlier.get()).data(), earlierBefore);
  assert.deepEqual((await later.get()).data(), laterBefore);

  const preview = await fetch(appOrigin + "/api/events/" + event.id, { headers: { cookie: guest.cookie } });
  assert.equal(preview.status, 200);
  assert.deepEqual(await preview.json(), { role: "preview", eventId: event.id, name: "Test event" });
  const previewPage = await eventPage(event, guest);
  assert.match(previewPage, /Ask the host for an invitation to join/);
  assert.doesNotMatch(previewPage, rsvpButton);
  assert.doesNotMatch(previewPage, cancelButton);
  assert.ok(!previewPage.includes(startAt));
  assert.equal((await submit(event, guest)).status, 404);

  const slug = "fresh-rsvp";
  const token = randomBytes(32).toString("base64url");
  await db.collection("eventInvites").doc(token).create({
    eventId: event.id,
    slug,
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    expirationMode: "manual",
    disabledAt: null,
  });
  const redemption = await fetch(appOrigin + "/api/invites/redeem", {
    method: "POST",
    headers: { origin: appOrigin, cookie: guest.cookie, "content-type": "application/json" },
    body: JSON.stringify({ invite: slug + "-" + token }),
  });
  assert.equal(redemption.status, 200, await redemption.clone().text());
  assert.equal((await member.get()).get("rsvpStatus"), "none");
  assert.match(await eventPage(event, guest), rsvpButton);
  assert.equal(await savedOutcome(await submit(event, guest)), "waitlisted");
  assert.equal((await member.get()).get("waitlistPosition"), 4);
});
