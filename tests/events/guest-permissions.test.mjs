import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { initializeApp } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { hasEventGrant } from "../../src/lib/events/event-grants.ts";
import { appOrigin, signIn, signInByPhone } from "./emulator-session.mjs";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST = "127.0.0.1:8080";
const app = initializeApp({ projectId: "demo-taal" });
const db = getFirestore(app);

async function createEvent(owner, capacity = null) {
  const event = db.collection("events").doc("test-" + randomUUID());
  await event.create({ ownerUid: owner.uid, capacity, name: "Private event", startAt: null });
  return event;
}

async function createInvite(event) {
  const token = randomBytes(32).toString("base64url");
  await db.collection("eventInvites").doc(token).create({
    eventId: event.id,
    slug: "guest-link",
    createdAt: Timestamp.now(),
    expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    expirationMode: "manual",
    disabledAt: null,
  });
  return "guest-link-" + token;
}

function guestRequest(path, account, { method = "POST", body } = {}) {
  return fetch(appOrigin + path, {
    method,
    headers: { origin: appOrigin, cookie: account.cookie, ...(body && { "content-type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
}

function redeem(invite, account) {
  return guestRequest("/api/invites/redeem", account, { body: { invite } });
}

function rsvp(event, account, method = "POST") {
  return guestRequest(`/api/events/${event.id}/rsvp`, account, { method });
}

function confirmGuest(event, owner, guest) {
  return guestRequest(`/api/host/events/${event.id}/guests`, owner, { body: { signIn: guest.email } });
}

const allGrants = { grants: ["postAnnouncements", "editDetails"] };

function assertNoGrants(participant) {
  assert.equal(participant.grants, undefined);
  for (const grant of allGrants.grants) assert.equal(hasEventGrant(participant, grant), false);
}

async function addMember(event, { uid }, fields = {}) {
  const ref = event.collection("participants").doc(createHash("sha256").update(uid).digest("hex"));
  await ref.create({
    uid,
    membershipStatus: "active",
    blockedAt: null,
    rsvpStatus: "confirmed",
    waitlistPosition: null,
    joinedAt: Timestamp.now(),
    ...fields,
  });
  return ref;
}

function permissionsUrl(event, participantId) {
  return `${appOrigin}/api/host/events/${event.id}/guests/${participantId}/permissions`;
}

function readPermissions(event, participantId, account) {
  return fetch(permissionsUrl(event, participantId), { headers: account ? { cookie: account.cookie } : {} });
}

function savePermissions(event, participantId, account, body, { origin = appOrigin, contentType = "application/json" } = {}) {
  return fetch(permissionsUrl(event, participantId), {
    method: "PUT",
    headers: { origin, "content-type": contentType, ...(account && { cookie: account.cookie }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function expectResponse(response, status, fields) {
  assert.equal(response.status, status, await response.clone().text());
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  if (status === 200) assert.deepEqual(body, fields);
  else assert.equal(body.code, fields.code);
}

async function auditEntries(event) {
  const snapshot = await event.collection("auditEntries").get();
  return snapshot.docs.map((doc) => doc.data()).sort((first, second) => first.createdAt.toMillis() - second.createdAt.toMillis());
}

test("only the signed-in event owner can view and change a guest's grants", async () => {
  const [owner, guest, outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const before = (await guestRef.get()).data();
  const grants = { grants: ["editDetails"] };

  await expectResponse(await readPermissions(event, guestRef.id), 401, { code: "sign_in_required" });
  await expectResponse(await savePermissions(event, guestRef.id, null, grants), 401, { code: "sign_in_required" });
  for (const account of [guest, outsider]) {
    await expectResponse(await readPermissions(event, guestRef.id, account), 404, { code: "event_unavailable" });
    await expectResponse(await savePermissions(event, guestRef.id, account, grants), 404, { code: "event_unavailable" });
  }
  const page = await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: guest.cookie } });
  assert.equal(page.status, 404);

  await expectResponse(await savePermissions(event, guestRef.id, owner, grants, { origin: "https://example.test" }), 403,
    { code: "invalid_origin" });
  await expectResponse(await savePermissions(event, guestRef.id, owner, grants, { contentType: "text/plain" }), 415,
    { code: "invalid_content_type" });
  for (const body of [
    "not json", {}, { grants: "editDetails" }, { grants: ["manageGuests"] }, { grants: ["editDetails", "editDetails"] },
    { grants: [], extra: true }, [],
  ]) {
    await expectResponse(await savePermissions(event, guestRef.id, owner, body), 400, { code: "invalid_input" });
  }
  await expectResponse(await readPermissions(event, "not-a-participant", owner), 404, { code: "guest_unavailable" });
  await expectResponse(await savePermissions(event, "a".repeat(64), owner, grants), 409, { code: "stale_selection" });

  assert.deepEqual((await guestRef.get()).data(), before);
  assert.deepEqual(await auditEntries(event), []);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("a guest without a current confirmed RSVP cannot receive grants", async () => {
  const [owner, ...guests] = await Promise.all(Array.from({ length: 5 }, () => signIn()));
  const event = await createEvent(owner);
  const refs = await Promise.all([
    addMember(event, guests[0], { rsvpStatus: "none" }),
    addMember(event, guests[1], { rsvpStatus: "waitlisted", waitlistPosition: 1 }),
    addMember(event, guests[2], { membershipStatus: "canceled", rsvpStatus: "none" }),
    addMember(event, guests[3], { membershipStatus: "removed", rsvpStatus: "none", blockedAt: Timestamp.now() }),
  ]);

  for (const ref of refs) {
    const before = (await ref.get()).data();
    await expectResponse(await readPermissions(event, ref.id, owner), 404, { code: "guest_unavailable" });
    await expectResponse(await savePermissions(event, ref.id, owner, { grants: ["postAnnouncements"] }), 409,
      { code: "stale_selection" });
    assert.deepEqual((await ref.get()).data(), before);
  }
  assert.deepEqual(await auditEntries(event), []);
});

test("one save adds editing and removes posting without changing membership or RSVP", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const participantId = guestRef.id;

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["postAnnouncements"] }), 200,
    { participantId, grants: ["postAnnouncements"] });
  const before = (await guestRef.get()).data();

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails"] }), 200,
    { participantId, grants: ["editDetails"] });
  await expectResponse(await readPermissions(event, participantId, owner), 200, { participantId, grants: ["editDetails"] });
  assert.deepEqual((await guestRef.get()).data(), { ...before, grants: ["editDetails"] });

  const page = await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: owner.cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Edit permissions/);
  assert.match(html, /Edit event details/);
  assert.doesNotMatch(html, /Publish announcements/);

  const entries = await auditEntries(event);
  assert.deepEqual(entries.map(({ action, actorUid, participantId: id, added, removed }) => ({ action, actorUid, id, added, removed })), [
    { action: "guest_permissions_changed", actorUid: owner.uid, id: participantId, added: ["postAnnouncements"], removed: [] },
    { action: "guest_permissions_changed", actorUid: owner.uid, id: participantId, added: ["editDetails"], removed: ["postAnnouncements"] },
  ]);

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails"] }), 200,
    { participantId, grants: ["editDetails"] });
  assert.equal((await auditEntries(event)).length, 2);

  await expectResponse(await savePermissions(event, participantId, owner, { grants: ["editDetails", "postAnnouncements"] }), 200,
    { participantId, grants: ["postAnnouncements", "editDetails"] });
  await expectResponse(await savePermissions(event, participantId, owner, { grants: [] }), 200, { participantId, grants: [] });
  const after = (await guestRef.get()).data();
  for (const field of ["uid", "membershipStatus", "blockedAt", "rsvpStatus", "waitlistPosition", "joinedAt"]) {
    assert.deepEqual(after[field], before[field]);
  }
});

test("a grant save ordered after the guest cancels is rejected", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);

  const [save, cancel] = await Promise.all([
    savePermissions(event, guestRef.id, owner, { grants: ["editDetails"] }),
    fetch(`${appOrigin}/api/events/${event.id}/rsvp`, { method: "DELETE", headers: { origin: appOrigin, cookie: guest.cookie } }),
  ]);
  assert.equal(cancel.status, 204, await cancel.clone().text());
  const saved = save.status === 200;
  await expectResponse(save, saved ? 200 : 409, saved ? { participantId: guestRef.id, grants: ["editDetails"] } : { code: "stale_selection" });
  assert.equal((await auditEntries(event)).length, saved ? 1 : 0);
  assert.equal((await guestRef.get()).get("membershipStatus"), "canceled");

  await expectResponse(await savePermissions(event, guestRef.id, owner, { grants: ["postAnnouncements"] }), 409,
    { code: "stale_selection" });
  assertNoGrants((await guestRef.get()).data());
});

test("a guest who rejoins through an invite starts with standard access", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await rsvp(event, guest, "DELETE")).status, 204);
  assert.equal((await redeem(invite, guest)).status, 200);
  assertNoGrants((await guestRef.get()).data());
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });

  const participant = (await guestRef.get()).data();
  assert.equal(participant.rsvpStatus, "confirmed");
  assertNoGrants(participant);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("a guest the owner confirms again after canceling starts with standard access", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await rsvp(event, guest, "DELETE")).status, 204);
  await expectResponse(await confirmGuest(event, owner, guest), 200, { rsvpStatus: "confirmed" });
  assertNoGrants((await guestRef.get()).data());
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("membership and RSVP changes that are not a rejoin keep grants", async () => {
  const [owner, guest, leaving, waiting] = await Promise.all([signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 2);
  const guestRef = await addMember(event, guest);
  await addMember(event, leaving);
  // Grants are saved only for confirmed guests. Seed a waitlisted record directly to check that promotion writes
  // only RSVP fields.
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1, grants: ["editDetails"] });
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  assert.equal((await redeem(invite, guest)).status, 200);
  await expectResponse(await confirmGuest(event, owner, guest), 200, { rsvpStatus: "confirmed" });
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });
  const participant = (await guestRef.get()).data();
  assert.deepEqual(participant.grants, allGrants.grants);
  for (const grant of allGrants.grants) assert.equal(hasEventGrant(participant, grant), true);

  assert.equal((await rsvp(event, leaving, "DELETE")).status, 204);
  const promoted = (await waitingRef.get()).data();
  assert.equal(promoted.rsvpStatus, "confirmed");
  assert.deepEqual(promoted.grants, ["editDetails"]);
  assert.equal(hasEventGrant(promoted, "editDetails"), true);
  assert.equal(hasEventGrant({ ...promoted, rsvpStatus: "waitlisted" }, "editDetails"), false);
});

const participantKey = ({ uid }) => createHash("sha256").update(uid).digest("hex");

test("oversized selections are refused without saving", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const before = (await guestRef.get()).data();

  for (const body of [
    { grants: Array(10_000).fill("editDetails") },
    { grants: ["editDetails", "postAnnouncements", "editDetails"] },
    { grants: ["x".repeat(1_000_000)] },
    { grants: [["editDetails"]] }, { grants: [{ grant: "editDetails" }] }, { grants: null }, "null", '"editDetails"',
  ]) {
    const response = await savePermissions(event, guestRef.id, owner, body);
    assert.ok([400, 413].includes(response.status), `${String(body).slice(0, 40)}: ${response.status}`);
  }
  assert.deepEqual((await guestRef.get()).data(), before);
  assert.deepEqual(await auditEntries(event), []);
});

test("the owner's own ID and guests of other events cannot receive grants", async () => {
  const [owner, guest, elsewhere] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner);
  const otherEvent = await createEvent(owner);
  await addMember(event, guest);
  const elsewhereRef = await addMember(otherEvent, elsewhere);
  // The owner cannot become a confirmed guest of their own event, so their ID never holds grants.
  assert.equal((await redeem(await createInvite(event), owner)).status, 200);
  assert.equal((await rsvp(event, owner)).status, 404);
  await expectResponse(await readPermissions(event, participantKey(owner), owner), 404, { code: "guest_unavailable" });
  await expectResponse(await savePermissions(event, participantKey(owner), owner, { grants: ["editDetails"] }), 409,
    { code: "stale_selection" });
  assert.equal((await event.collection("participants").doc(participantKey(owner)).get()).get("grants"), undefined);

  await expectResponse(await readPermissions(event, elsewhereRef.id, owner), 404, { code: "guest_unavailable" });
  await expectResponse(await savePermissions(event, elsewhereRef.id, owner, { grants: ["editDetails"] }), 409,
    { code: "stale_selection" });
  assert.equal((await elsewhereRef.get()).get("grants"), undefined);
  assert.equal((await event.collection("participants").doc(elsewhereRef.id).get()).exists, false);
});

test("concurrent owner saves end in one of the selections, matching the audit trail", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const selections = [["postAnnouncements"], ["editDetails"], ["postAnnouncements", "editDetails"], []];

  const responses = await Promise.all(selections.map((grants) => savePermissions(event, guestRef.id, owner, { grants })));
  for (const response of responses) assert.equal(response.status, 200, await response.clone().text());
  const final = (await guestRef.get()).get("grants") ?? [];
  assert.ok(selections.some((grants) => JSON.stringify(grants) === JSON.stringify(final)), JSON.stringify(final));

  // Replaying the audit entries in order reproduces the stored grants.
  let replayed = [];
  for (const { added, removed } of await auditEntries(event)) {
    assert.ok(added.every((grant) => !replayed.includes(grant)), "an entry only adds grants the guest lacked");
    assert.ok(removed.every((grant) => replayed.includes(grant)), "an entry only removes grants the guest held");
    replayed = ["postAnnouncements", "editDetails"].filter((grant) => (replayed.includes(grant) || added.includes(grant)) &&
      !removed.includes(grant));
  }
  assert.deepEqual(replayed, final);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: final });
});

test("a save racing a capacity removal leaves a removed guest who cannot use grants", async () => {
  const [owner, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 2);
  const [guestRef] = await Promise.all([addMember(event, guest), addMember(event, other)]);

  const [save, removal] = await Promise.all([
    savePermissions(event, guestRef.id, owner, allGrants),
    guestRequest(`/api/host/events/${event.id}/capacity`, owner, {
      method: "PATCH", body: { capacity: 1, removeParticipantIds: [guestRef.id] },
    }),
  ]);
  assert.equal(removal.status, 200, await removal.clone().text());
  const participant = (await guestRef.get()).data();
  assert.equal(participant.membershipStatus, "removed");
  assert.ok(participant.blockedAt instanceof Timestamp);
  if (save.status === 200) {
    assert.equal((await auditEntries(event)).length, 1);
  } else {
    await expectResponse(save, 409, { code: "stale_selection" });
    assert.equal((await auditEntries(event)).length, 0);
  }
  assertNoGrants(participant);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 404, { code: "guest_unavailable" });
});

test("audit entries hold only the documented fields", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  await expectResponse(await savePermissions(event, guestRef.id, owner, { grants: ["editDetails"] }), 200,
    { participantId: guestRef.id, grants: ["editDetails"] });

  const [entry] = await auditEntries(event);
  const { createdAt, ...fields } = entry;
  assert.ok(createdAt instanceof Timestamp);
  assert.deepEqual(fields, {
    action: "guest_permissions_changed", actorUid: owner.uid, participantId: guestRef.id, added: ["editDetails"], removed: [],
  });
  const text = JSON.stringify(entry);
  for (const secret of [guest.email, guest.uid, owner.email]) assert.equal(text.includes(secret), false, secret);
});

test("guest editors see their edit link while raw grants stay private", async () => {
  const [owner, guest, outsider] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 5);
  await event.update({ listed: true, name: "Listed permissions event" });
  const guestRef = await addMember(event, guest);
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });
  const grantData = /postAnnouncements|editDetails|Publish announcements|grants/;
  const leaks = new RegExp(`${grantData.source}|Edit event details|canEditDetails`);
  const fetchText = async (path, account, status = 200) => {
    const response = await fetch(appOrigin + path, { headers: account ? { cookie: account.cookie } : {}, redirect: "manual" });
    assert.equal(response.status, status, path);
    return response.text();
  };

  const editorView = await fetchText(`/api/events/${event.id}`, guest);
  assert.doesNotMatch(editorView, grantData);
  assert.equal(JSON.parse(editorView).canEditDetails, true);
  const editorPage = await fetchText(`/events/${event.id}`, guest);
  assert.doesNotMatch(editorPage, grantData);
  assert.ok(editorPage.includes(`href="/host/events/${event.id}/details"`));
  assert.doesNotMatch(await fetchText(`/api/events/${event.id}`, outsider), leaks);
  assert.doesNotMatch(await fetchText(`/events/${event.id}`, outsider), leaks);
  for (const account of [guest, outsider]) {
    const listings = await fetchText("/", account);
    assert.match(listings, /Listed permissions event/);
    assert.doesNotMatch(listings, leaks);
  }
  for (const account of [null, outsider]) assert.doesNotMatch(await fetchText(`/invite/${invite}`, account), leaks);
  const rsvpResponse = await rsvp(event, guest);
  assert.doesNotMatch(await rsvpResponse.text(), leaks);

  // The capacity page and its grant summaries are for the owner only.
  for (const account of [guest, outsider]) {
    const html = await fetchText(`/host/events/${event.id}/capacity`, account, 404);
    assert.doesNotMatch(html, /Publish announcements|Edit event details/);
  }
  const capacity = await guestRequest(`/api/host/events/${event.id}/capacity`, owner, { method: "PATCH", body: { capacity: 6 } });
  assert.equal(capacity.status, 200);
  assert.doesNotMatch(await capacity.text(), leaks);
});

test("an SMS guest who rejoins by invite or owner confirmation starts with standard access", async () => {
  const owner = await signIn();
  const guest = await signInByPhone();
  for (const rejoin of ["invite", "owner"]) {
    const event = await createEvent(owner);
    const guestRef = await addMember(event, guest);
    await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });
    assert.equal((await rsvp(event, guest, "DELETE")).status, 204);
    assertNoGrants((await guestRef.get()).data());

    if (rejoin === "invite") {
      assert.equal((await redeem(await createInvite(event), guest)).status, 200);
      await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });
    } else {
      const response = await guestRequest(`/api/host/events/${event.id}/guests`, owner, { body: { signIn: guest.formattedPhone } });
      await expectResponse(response, 200, { rsvpStatus: "confirmed" });
    }
    assertNoGrants((await guestRef.get()).data());
    await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
  }
});

test("the guest list renders keyboard-accessible permission toggles", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  await addMember(event, guest);
  const html = await (await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: owner.cookie } })).text();
  const buttons = html.match(/<button[^>]*>Edit permissions<\/button>/g) ?? [];
  assert.equal(buttons.length, 1);
  const [button] = buttons;
  assert.match(button, /type="button"/);
  assert.match(button, /aria-expanded="false"/);
  // The editor is not rendered while closed, so the button names no controlled element yet.
  assert.doesNotMatch(button, /aria-controls=/);
  assert.match(button, new RegExp(`aria-label="Edit permissions for ${guest.email.replace(/[.]/g, "\\.")}"`));
  assert.match(html, /role="status"/);
  assert.match(html, /Standard guest access/);
});

test("a guest removed from the roster can't use grants, and returns with standard access once unblocked", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  const invite = await createInvite(event);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });

  const removal = await guestRequest(`/api/host/events/${event.id}/guests/${guestRef.id}`, owner, { method: "DELETE" });
  assert.equal(removal.status, 200, await removal.clone().text());
  const removed = (await guestRef.get()).data();
  assert.equal(removed.membershipStatus, "removed");
  assertNoGrants(removed);
  await expectResponse(await readPermissions(event, guestRef.id, owner), 404, { code: "guest_unavailable" });
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 409, { code: "stale_selection" });
  assert.equal((await redeem(invite, guest)).status, 404);
  await expectResponse(await confirmGuest(event, owner, guest), 404, { code: "guest_unavailable" });

  // Clearing the event block is a later host action; model it directly to check the rejoin path.
  await guestRef.update({ blockedAt: null });
  assert.equal((await redeem(invite, guest)).status, 200);
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });
  assertNoGrants((await guestRef.get()).data());
  await expectResponse(await readPermissions(event, guestRef.id, owner), 200, { participantId: guestRef.id, grants: [] });
});

test("one roster row offers both permission editing and removal for each confirmed guest", async () => {
  const [owner, confirmed, waiting] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  await addMember(event, confirmed, { grants: ["editDetails"] });
  await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  const html = await (await fetch(`${appOrigin}/host/events/${event.id}/capacity`, { headers: { cookie: owner.cookie } })).text();

  assert.equal(html.match(/<h2[^>]*>Guest roster<\/h2>/g)?.length, 1);
  assert.doesNotMatch(html, /Confirmed guests<\/h2>/);
  const rows = html.match(/<li>.*?<\/li>/gs) ?? [];
  const row = (account) => rows.find((item) => item.includes(account.email));
  assert.match(row(confirmed), /Edit permissions for/);
  assert.match(row(confirmed), /Remove /);
  assert.match(row(confirmed), /Edit event details/);
  assert.doesNotMatch(row(waiting), /Edit permissions/);
  assert.match(row(waiting), /Remove /);
});

// Every request that ends a confirmed guest's attendance.
const endings = [
  { name: "cancellation", status: 204, end: (event, owner, guest) => rsvp(event, guest, "DELETE") },
  {
    name: "host removal",
    status: 200,
    end: (event, owner, guest) => guestRequest(`/api/host/events/${event.id}/guests/${participantKey(guest)}`, owner, { method: "DELETE" }),
  },
  {
    name: "capacity removal",
    status: 200,
    end: (event, owner, guest) => guestRequest(`/api/host/events/${event.id}/capacity`, owner, {
      method: "PATCH", body: { capacity: 1, removeParticipantIds: [participantKey(guest)] },
    }),
  },
];

// Stands in for a delegated action: it checks the grant in the same transaction as the write it allows.
function actWithGrant(event, guestRef, grant) {
  return db.runTransaction(async (transaction) => {
    if (!hasEventGrant((await transaction.get(guestRef)).data(), grant)) return false;
    transaction.create(event.collection("delegatedActions").doc(), { grant });
    return true;
  });
}

for (const { name, status, end } of endings) {
  test(`${name} deletes both grants and keeps announcements, event edits, and audit history`, async () => {
    const [owner, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
    const event = await createEvent(owner, 2);
    const [guestRef, otherRef] = await Promise.all([addMember(event, guest), addMember(event, other)]);
    for (const { id } of [guestRef, otherRef]) {
      await expectResponse(await savePermissions(event, id, owner, allGrants), 200, { participantId: id, ...allGrants });
    }
    await event.update({ name: "Name saved by the guest" });
    await event.collection("announcements").doc("guest-post").create({
      text: "Posted by the guest", authorUid: guest.uid, publishedAt: Timestamp.now(),
    });
    await event.collection("auditEntries").doc("guest-post").create({
      action: "event_announcement_published", actorUid: guest.uid, announcementId: "guest-post", createdAt: Timestamp.now(),
    });
    const announcements = async () => (await event.collection("announcements").get()).docs.map((doc) => doc.data());
    const before = { announcements: await announcements(), audit: await auditEntries(event) };
    for (const grant of allGrants.grants) assert.equal(await actWithGrant(event, guestRef, grant), true);

    const ended = await end(event, owner, guest);
    assert.equal(ended.status, status, await ended.clone().text());

    assertNoGrants((await guestRef.get()).data());
    for (const grant of allGrants.grants) assert.equal(await actWithGrant(event, guestRef, grant), false);
    const publish = await guestRequest(`/api/events/${event.id}/announcements`, guest, { body: { text: "Stale post" } });
    await expectResponse(publish, 404, { code: "event_unavailable" });
    await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 409, { code: "stale_selection" });

    assert.deepEqual({ announcements: await announcements(), audit: await auditEntries(event) }, before);
    assert.equal((await event.get()).get("name"), "Name saved by the guest");
    assert.deepEqual((await otherRef.get()).get("grants"), allGrants.grants, "another guest keeps their grants");
  });

  test(`${name} racing a permission save and a delegated action leaves no grants`, async () => {
    const [owner, guest, other] = await Promise.all([signIn(), signIn(), signIn()]);
    const event = await createEvent(owner, 2);
    const [guestRef] = await Promise.all([addMember(event, guest, { grants: ["postAnnouncements"] }), addMember(event, other)]);

    const [ended, save, acted] = await Promise.all([
      end(event, owner, guest),
      savePermissions(event, guestRef.id, owner, allGrants),
      actWithGrant(event, guestRef, "postAnnouncements"),
    ]);
    assert.equal(ended.status, status, await ended.clone().text());
    if (save.status !== 200) await expectResponse(save, 409, { code: "stale_selection" });
    assert.equal((await auditEntries(event)).length, save.status === 200 ? 1 : 0);

    assertNoGrants((await guestRef.get()).data());
    assert.equal(await actWithGrant(event, guestRef, "postAnnouncements"), false);
    assert.equal((await event.collection("delegatedActions").get()).size, acted ? 1 : 0);
  });
}

test("grants left on an ended membership before attendance changes cleared them never return", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  for (const membershipStatus of ["canceled", "removed"]) {
    for (const rejoin of ["invite", "owner"]) {
      const event = await createEvent(owner);
      const guestRef = await addMember(event, guest, { membershipStatus, rsvpStatus: "none", ...allGrants });
      for (const grant of allGrants.grants) assert.equal(await actWithGrant(event, guestRef, grant), false);
      await expectResponse(await readPermissions(event, guestRef.id, owner), 404, { code: "guest_unavailable" });

      if (rejoin === "invite") {
        assert.equal((await redeem(await createInvite(event), guest)).status, 200);
        assertNoGrants((await guestRef.get()).data());
        await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "confirmed" });
      } else {
        await expectResponse(await confirmGuest(event, owner, guest), 200, { rsvpStatus: "confirmed" });
      }
      assertNoGrants((await guestRef.get()).data());

      // The owner can grant permission again once the new RSVP is confirmed.
      await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });
      assert.equal(await actWithGrant(event, guestRef, "editDetails"), true);
    }
  }
});

test("one capacity change removes several granted guests, promotes a waitlisted guest with standard access", async () => {
  const [owner, first, second, staying, waiting] = await Promise.all([signIn(), signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 3);
  const [firstRef, secondRef, stayingRef] = await Promise.all([
    addMember(event, first), addMember(event, second), addMember(event, staying),
  ]);
  const waitingRef = await addMember(event, waiting, { rsvpStatus: "waitlisted", waitlistPosition: 1 });
  for (const { id } of [firstRef, secondRef, stayingRef]) {
    await expectResponse(await savePermissions(event, id, owner, allGrants), 200, { participantId: id, ...allGrants });
  }
  const auditBefore = await auditEntries(event);

  // Capacity 2 needs one removal; removing two opens a spot for the waitlisted guest.
  const change = await guestRequest(`/api/host/events/${event.id}/capacity`, owner, {
    method: "PATCH", body: { capacity: 2, removeParticipantIds: [firstRef.id, secondRef.id] },
  });
  assert.equal(change.status, 200, await change.clone().text());
  assert.equal((await change.json()).promotedCount, 1);

  for (const ref of [firstRef, secondRef]) {
    const participant = (await ref.get()).data();
    assert.equal(participant.membershipStatus, "removed");
    assertNoGrants(participant);
  }
  assert.deepEqual((await stayingRef.get()).get("grants"), allGrants.grants);
  const promoted = (await waitingRef.get()).data();
  assert.equal(promoted.rsvpStatus, "confirmed");
  assertNoGrants(promoted);
  for (const grant of allGrants.grants) assert.equal(await actWithGrant(event, waitingRef, grant), false);
  await expectResponse(await readPermissions(event, waitingRef.id, owner), 200, { participantId: waitingRef.id, grants: [] });
  assert.deepEqual(await auditEntries(event), auditBefore);
});

test("repeated cancellation or removal stays without grants and adds no audit entries", async () => {
  const [owner, leaving, removed] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner);
  const [leavingRef, removedRef] = await Promise.all([addMember(event, leaving), addMember(event, removed)]);
  for (const { id } of [leavingRef, removedRef]) {
    await expectResponse(await savePermissions(event, id, owner, allGrants), 200, { participantId: id, ...allGrants });
  }
  const auditBefore = await auditEntries(event);

  assert.equal((await rsvp(event, leaving, "DELETE")).status, 204);
  // Canceling again is idempotent and writes nothing.
  assert.equal((await rsvp(event, leaving, "DELETE")).status, 204);
  assertNoGrants((await leavingRef.get()).data());

  const removeUrl = `/api/host/events/${event.id}/guests/${removedRef.id}`;
  const firstRemoval = await guestRequest(removeUrl, owner, { method: "DELETE" });
  assert.equal(firstRemoval.status, 200);
  assert.equal((await firstRemoval.json()).removed, true);
  const blockedAt = (await removedRef.get()).get("blockedAt").toMillis();
  const again = await guestRequest(removeUrl, owner, { method: "DELETE" });
  assert.equal(again.status, 200);
  assert.deepEqual(await again.json(), { removed: false, promotedCount: 0 });
  const participant = (await removedRef.get()).data();
  assert.equal(participant.blockedAt.toMillis(), blockedAt);
  assertNoGrants(participant);
  assert.deepEqual(await auditEntries(event), auditBefore);
});

test("a waitlisted guest who leaves or is removed keeps no grants and promotes nobody", async () => {
  const [owner, confirmed, leaving, removed, last] = await Promise.all([signIn(), signIn(), signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  await addMember(event, confirmed);
  // Grants stored on a waitlisted record can only come from older data; leaving still deletes them.
  const leavingRef = await addMember(event, leaving, { rsvpStatus: "waitlisted", waitlistPosition: 1, ...allGrants });
  const removedRef = await addMember(event, removed, { rsvpStatus: "waitlisted", waitlistPosition: 2, ...allGrants });
  const lastRef = await addMember(event, last, { rsvpStatus: "waitlisted", waitlistPosition: 3 });

  assert.equal((await rsvp(event, leaving, "DELETE")).status, 204);
  const removal = await guestRequest(`/api/host/events/${event.id}/guests/${removedRef.id}`, owner, { method: "DELETE" });
  assert.equal(removal.status, 200);
  assert.deepEqual(await removal.json(), { removed: true, promotedCount: 0 });

  assertNoGrants((await leavingRef.get()).data());
  assertNoGrants((await removedRef.get()).data());
  assert.equal((await lastRef.get()).get("rsvpStatus"), "waitlisted");
});

test("a guest who rejoins and is promoted from the waitlist starts with standard access", async () => {
  const [owner, guest, filler] = await Promise.all([signIn(), signIn(), signIn()]);
  const event = await createEvent(owner, 1);
  const guestRef = await addMember(event, guest);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });
  assert.equal((await rsvp(event, guest, "DELETE")).status, 204);

  await addMember(event, filler);
  assert.equal((await redeem(await createInvite(event), guest)).status, 200);
  await expectResponse(await rsvp(event, guest), 200, { rsvpStatus: "waitlisted" });
  assertNoGrants((await guestRef.get()).data());

  assert.equal((await rsvp(event, filler, "DELETE")).status, 204);
  const promoted = (await guestRef.get()).data();
  assert.equal(promoted.rsvpStatus, "confirmed");
  assertNoGrants(promoted);
  for (const grant of allGrants.grants) assert.equal(await actWithGrant(event, guestRef, grant), false);
  await expectResponse(await savePermissions(event, guestRef.id, owner, { grants: ["editDetails"] }),
    200, { participantId: guestRef.id, grants: ["editDetails"] });
});

test("grant saves and attendance endings in either order, repeated, never leave grants on a departed guest", async () => {
  const owner = await signIn();
  for (let round = 0; round < 4; round += 1) {
    for (const ending of endings.slice(0, 2)) {
      const [guest, other] = await Promise.all([signIn(), signIn()]);
      const event = await createEvent(owner, 2);
      const [guestRef] = await Promise.all([addMember(event, guest), addMember(event, other)]);
      const grantFirst = round % 2 === 0;
      const save = () => savePermissions(event, guestRef.id, owner, allGrants);
      const end = () => ending.end(event, owner, guest);
      const [a, b] = await Promise.all(grantFirst ? [save(), end()] : [end(), save()]);
      const [saved, ended] = grantFirst ? [a, b] : [b, a];
      assert.equal(ended.status, ending.status, `${ending.name}: ${await ended.clone().text()}`);
      assert.ok([200, 409].includes(saved.status), `${ending.name}: ${saved.status}`);
      assertNoGrants((await guestRef.get()).data());
      const audit = await auditEntries(event);
      assert.equal(audit.length, saved.status === 200 ? 1 : 0, ending.name);
    }
  }
});

test("publishing while leaving saves a post only if it was accepted, and a former guest can never publish", async () => {
  const [owner, guest] = await Promise.all([signIn(), signIn()]);
  const event = await createEvent(owner);
  const guestRef = await addMember(event, guest);
  await expectResponse(await savePermissions(event, guestRef.id, owner, allGrants), 200, { participantId: guestRef.id, ...allGrants });
  await event.collection("announcements").doc("owner-post").create({
    text: "Owner post", authorUid: owner.uid, publishedAt: Timestamp.now(),
  });

  const [publish, cancel] = await Promise.all([
    guestRequest(`/api/events/${event.id}/announcements`, guest, { body: { text: "Leaving post" } }),
    rsvp(event, guest, "DELETE"),
  ]);
  assert.equal(cancel.status, 204);
  // The granted guest can publish until the cancellation commits, so either order is valid.
  assert.ok([201, 404].includes(publish.status), String(publish.status));
  const guestPosts = async () => (await event.collection("announcements").get()).docs
    .filter((doc) => doc.id !== "owner-post").map((doc) => doc.data()).map(({ text, authorUid }) => ({ text, authorUid }));
  const accepted = publish.status === 201 ? [{ text: "Leaving post", authorUid: guest.uid }] : [];
  assert.deepEqual(await guestPosts(), accepted);
  await expectResponse(await guestRequest(`/api/events/${event.id}/announcements`, guest, { body: { text: "Later" } }), 404,
    { code: "event_unavailable" });
  assert.deepEqual(await guestPosts(), accepted);
  assertNoGrants((await guestRef.get()).data());
});
