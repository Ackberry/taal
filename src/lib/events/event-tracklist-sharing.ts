import "server-only";

import { getAuth, type Auth } from "firebase-admin/auth";
import {
  FieldValue, getFirestore, type DocumentReference, type Firestore, type Timestamp, type Transaction,
} from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import { runFirestoreWriteTransaction } from "../firebase/firestore-transaction.ts";
import { eventAccountKey, isActiveEventGuest, type EventParticipant } from "./event-participant.ts";
import { isEventId, type EventRecord } from "./event-record.ts";
import { readTracklistParts } from "./event-tracklist.ts";
import type { TracklistSharingChange, TracklistSharingMode } from "./tracklist-sharing-input.ts";

/**
 * Stored at `events/{eventId}/tracklistSharing/current`. A selected guest is stored with the `joinedAt`
 * of the membership they were selected in, so a guest who cancels and rejoins is not selected again
 * until the owner selects them.
 */
type TracklistSharingRecord = {
  mode: TracklistSharingMode;
  selected: Record<string, Timestamp | null>;
  updatedAt: Timestamp;
  updatedBy: string;
};

/** A track as guests see it. Built field by field so request data such as names can never leak. */
export type SharedTrack = { id: string; name: string; artists: string[] };

export type SharedTracklist = {
  /** The linked Spotify playlist, or `null` when none is linked. */
  playlist: { name: string; url: string } | null;
  /** Tracks in playlist order, or `null` until the linked playlist has synced. */
  tracklist: SharedTrack[] | null;
};

export type SharedTracklistResult =
  | ({ status: "shared" } & SharedTracklist)
  | { status: "event_unavailable" | "confirmed_rsvp_required" | "tracklist_not_shared" };

export type HostTracklistSharingView = {
  name: string;
  mode: TracklistSharingMode;
  confirmedGuests: { participantId: string; label: string; selected: boolean }[];
};

export class TracklistSharingStale extends Error {}

function sharingRef(eventRef: DocumentReference) {
  return eventRef.collection("tracklistSharing").doc("current");
}

function sameJoin(selected: Timestamp | null | undefined, guest: EventParticipant) {
  return selected !== undefined && (selected?.toMillis() ?? null) === (guest.joinedAt?.toMillis() ?? null);
}

/** Whether a confirmed guest can read the tracklist under the current sharing record. */
function isSharedWith(sharing: TracklistSharingRecord | undefined, participantId: string, guest: EventParticipant) {
  if (sharing?.mode === "confirmed") return true;
  return sharing?.mode === "selected" && sameJoin(sharing.selected?.[participantId], guest);
}

async function readConfirmedGuests(transaction: Transaction, eventRef: DocumentReference) {
  const snapshot = await transaction.get(eventRef.collection("participants").where("rsvpStatus", "==", "confirmed"));
  return snapshot.docs.flatMap((doc) => {
    const guest = doc.data() as EventParticipant;
    return isActiveEventGuest(guest) ? [{ participantId: doc.id, guest }] : [];
  });
}

/**
 * Lets the event owner choose who besides them can read the synced tracklist and playlist link.
 * Sharing is checked again on every guest read, so changes and lost confirmation apply immediately.
 */
export class HostTracklistSharing {
  private readonly db;
  private readonly auth;

  constructor(db: Firestore = getFirestore(getFirebaseAdminApp()), auth: Auth = getAuth(getFirebaseAdminApp())) {
    this.db = db;
    this.auth = auth;
  }

  async read(eventId: string, uid: string): Promise<HostTracklistSharingView | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const snapshot = await this.db.runTransaction(async (transaction) => {
      const [eventSnapshot, sharingSnapshot] = await transaction.getAll(eventRef, sharingRef(eventRef));
      const event = eventSnapshot.data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;
      const sharing = sharingSnapshot.data() as TracklistSharingRecord | undefined;
      return { name: event.name, sharing, confirmed: await readConfirmedGuests(transaction, eventRef) };
    }, { readOnly: true });
    if (!snapshot) return null;

    const lookups = [];
    // Firebase Auth accepts up to 100 account identifiers per lookup.
    for (let index = 0; index < snapshot.confirmed.length; index += 100) {
      lookups.push(this.auth.getUsers(snapshot.confirmed.slice(index, index + 100).map(({ guest }) => ({ uid: guest.uid }))));
    }
    const users = (await Promise.all(lookups)).flatMap(({ users }) => users);
    const contacts = new Map(users.map((user) => [user.uid, user.emailVerified ? user.email : user.phoneNumber]));
    const confirmedGuests = snapshot.confirmed.map(({ participantId, guest }) => ({
      participantId,
      label: contacts.get(guest.uid) || `Guest ${participantId.slice(0, 8)}`,
      selected: snapshot.sharing?.mode === "selected" && sameJoin(snapshot.sharing.selected?.[participantId], guest),
    }));
    confirmedGuests.sort((first, second) => first.label.localeCompare(second.label));
    return { name: snapshot.name, mode: snapshot.sharing?.mode ?? "private", confirmedGuests };
  }

  /**
   * Replaces the sharing choice. Selected guests must currently be confirmed; otherwise the change is
   * rejected with `TracklistSharingStale` and nothing is saved. Returns `null` for anyone but the owner.
   */
  async update(eventId: string, uid: string, { mode, participantIds }: TracklistSharingChange) {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const auditRef = eventRef.collection("auditEntries").doc();
    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const event = (await transaction.get(eventRef)).data() as EventRecord | undefined;
      if (event?.ownerUid !== uid) return null;

      const selected: Record<string, Timestamp | null> = {};
      if (mode === "selected") {
        const confirmed = new Map((await readConfirmedGuests(transaction, eventRef))
          .map(({ participantId, guest }) => [participantId, guest]));
        for (const participantId of participantIds) {
          const guest = confirmed.get(participantId);
          if (!guest) throw new TracklistSharingStale();
          selected[participantId] = guest.joinedAt ?? null;
        }
      }

      transaction.set(sharingRef(eventRef), { mode, selected, updatedAt: FieldValue.serverTimestamp(), updatedBy: uid });
      transaction.create(auditRef, {
        action: "event_tracklist_sharing_updated",
        actorUid: uid,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { mode, selectedCount: participantIds.length };
    });
  }
}

/**
 * Returns the synced tracklist and playlist link to the owner or to a confirmed guest it is shared with.
 * Membership, confirmation, and sharing are read in the same transaction as the tracklist.
 */
export async function readSharedTracklist(
  eventId: string,
  uid: string,
  db: Firestore = getFirestore(getFirebaseAdminApp()),
): Promise<SharedTracklistResult> {
  if (!isEventId(eventId)) return { status: "event_unavailable" };

  const eventRef = db.collection("events").doc(eventId);
  const participantId = eventAccountKey(uid);
  return db.runTransaction(async (transaction): Promise<SharedTracklistResult> => {
    const [eventSnapshot, guestSnapshot, sharingSnapshot] = await transaction.getAll(
      eventRef, eventRef.collection("participants").doc(participantId), sharingRef(eventRef),
    );
    const event = eventSnapshot.data() as EventRecord | undefined;
    if (!event) return { status: "event_unavailable" };
    if (event.ownerUid !== uid) {
      const guest = guestSnapshot.data() as EventParticipant | undefined;
      if (!isActiveEventGuest(guest)) return { status: "event_unavailable" };
      if (guest.rsvpStatus !== "confirmed") return { status: "confirmed_rsvp_required" };
      if (!isSharedWith(sharingSnapshot.data() as TracklistSharingRecord | undefined, participantId, guest)) {
        return { status: "tracklist_not_shared" };
      }
    }

    const tracks = await readTracklistParts(transaction, eventRef, event.spotifyTracklist);
    const playlist = event.spotifyPlaylist;
    return {
      status: "shared",
      playlist: playlist ? { name: playlist.name, url: `https://open.spotify.com/playlist/${encodeURIComponent(playlist.id)}` } : null,
      tracklist: tracks?.map(({ id, name, artists }) => ({ id, name, artists: [...artists] })) ?? null,
    };
  }, { readOnly: true });
}
