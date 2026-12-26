import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import process from "node:process";
import test from "node:test";
import { getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../../src/lib/firebase/admin.ts";
import { readDiscoveryPage, readEventListings } from "../../src/lib/events/event-listings.ts";
import { eventAccountKey } from "../../src/lib/events/event-participant.ts";

process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:9099";
process.env.FIRESTORE_EMULATOR_HOST ??= "127.0.0.1:8080";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-taal";
const db = getFirestore(getFirebaseAdminApp());

test("listing reads apply the opt-in and event block and return only discovery fields", async (t) => {
  const ownerUid = randomUUID();
  const host = db.collection("hostAccounts").doc(ownerUid);
  const event = db.collection("events").doc(`test-${randomUUID()}`);
  const hidden = db.collection("events").doc(`test-${randomUUID()}`);
  const other = db.collection("events").doc(`test-${randomUUID()}`);
  const banner = { id: randomUUID(), kind: "photo", alt: "Listing banner" };
  const featuredArtists = ["Moss Ensemble", "Shoreline Trio"];
  const blocked = { uid: randomUUID() };
  const canceled = { uid: randomUUID() };
  const outsider = { uid: randomUUID() };
  const participant = ({ uid }) => event.collection("participants").doc(eventAccountKey(uid));
  const now = Timestamp.now();
  t.after(() => Promise.all([db.recursiveDelete(event), hidden.delete(), other.delete(), host.delete()]));

  await db.batch()
    .create(host, { displayName: "Listing Host", email: "host@example.test" })
    .create(event, {
      ownerUid, listed: true, name: "Listed Event", startAt: now, capacity: 20,
      featuredArtists,
      privateDetails: { location: "Private venue" },
      spotifyPlaylist: { id: "private-playlist", name: "Private playlist", accountId: "private-account" },
      spotifyTracklist: { revision: "private-revision", partCount: 1 },
    })
    .create(hidden, { ownerUid, name: "Hidden Event", startAt: null, featuredArtists })
    .create(other, { ownerUid: randomUUID(), listed: true, name: "Other Event", startAt: null })
    .create(event.collection("media").doc("photo"), { ...banner, objectPath: "private/photo.webp", createdAt: now })
    .create(event.collection("media").doc(randomUUID()), { kind: "reference", objectPath: "private/reference.webp", createdAt: now })
    .create(participant(blocked), { membershipStatus: "removed", blockedAt: now })
    .create(participant(canceled), { membershipStatus: "canceled", blockedAt: null })
    .commit();

  const expected = [{ eventId: event.id, name: "Listed Event", banner, hostDisplayName: "Listing Host", featuredArtists }];
  assert.deepEqual(await readEventListings(null, ownerUid), []);
  assert.deepEqual(await readEventListings(blocked, ownerUid), []);
  assert.deepEqual(await readEventListings(canceled, ownerUid), expected);
  assert.deepEqual(await readEventListings(outsider, ownerUid), expected);
  assert.deepEqual(await readEventListings({ uid: ownerUid }, ownerUid), expected);
  const listings = await readEventListings(outsider);
  assert.deepEqual(listings.find(({ eventId }) => eventId === other.id), { eventId: other.id, name: "Other Event" });
  assert.ok(!listings.some(({ eventId }) => eventId === hidden.id));

  await event.update({ listed: false });
  assert.deepEqual(await readEventListings(outsider, ownerUid), []);
});

test("discovery pages advance past blocked listings without exposing their IDs", async (t) => {
  const viewer = { uid: randomUUID(), sessionKey: randomUUID() };
  const otherViewer = { uid: randomUUID(), sessionKey: randomUUID() };
  const session = db.collection("authSessions").doc(viewer.sessionKey);
  const otherSession = db.collection("authSessions").doc(otherViewer.sessionKey);
  const prefix = `test-page-${randomUUID()}`;
  const events = Array.from({ length: 51 }, (_, index) =>
    db.collection("events").doc(`${prefix}-${String(index).padStart(2, "0")}`),
  );
  t.after(() => Promise.all([...events.map((event) => db.recursiveDelete(event)), session.delete(), otherSession.delete()]));

  const batch = db.batch().create(session, {}).create(otherSession, {});
  const participantKey = eventAccountKey(viewer.uid);
  for (const [index, event] of events.entries()) {
    batch.create(event, { ownerUid: viewer.uid, listed: true, name: "Same display name" });
    if (index < 24) {
      batch.create(event.collection("participants").doc(participantKey), { blockedAt: Timestamp.now() });
    }
  }
  await batch.commit();

  const first = await readDiscoveryPage(viewer);
  assert.deepEqual(first.cards, []);
  assert.ok(first.nextCursor);
  assert.ok(!JSON.stringify(first).includes(events[23].id));

  const second = await readDiscoveryPage(viewer, first.nextCursor);
  assert.deepEqual(second.cards.map(({ listing }) => listing.eventId), events.slice(24, 48).map(({ id }) => id));
  assert.ok(second.nextCursor);
  const last = await readDiscoveryPage(viewer, second.nextCursor);
  assert.deepEqual(last.cards.map(({ listing }) => listing.eventId), events.slice(48).map(({ id }) => id));
  assert.equal(last.nextCursor, undefined);

  const foreign = await readDiscoveryPage(otherViewer, first.nextCursor);
  assert.deepEqual(foreign.cards.map(({ listing }) => listing.eventId), events.slice(0, 24).map(({ id }) => id));
});
