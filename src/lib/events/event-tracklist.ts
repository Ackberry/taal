import "server-only";

import { gunzipSync, gzipSync } from "node:zlib";
import { getFirestore, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "../firebase/admin.ts";
import type { SpotifyPlaylistTrack } from "../spotify/playlists.ts";
import { isEventId, openEventFromSnapshot, type EventRecord } from "./event-record.ts";

// Keep playlist data out of the event document and leave room under Firestore's
// 1 MiB document limit for each part's metadata.
const tracklistPartBytes = 256 * 1024;

function partRef(event: DocumentReference, index: number) {
  return event.collection("tracklistParts").doc(String(index));
}

export function encodeTracklist(tracks: SpotifyPlaylistTrack[]): Buffer[] {
  const data = gzipSync(JSON.stringify(tracks));
  const parts: Buffer[] = [];
  for (let start = 0; start < data.length; start += tracklistPartBytes) {
    parts.push(data.subarray(start, start + tracklistPartBytes));
  }
  return parts;
}

export function replaceTracklistParts(
  transaction: Transaction,
  event: DocumentReference,
  previousPartCount: number,
  parts: Buffer[],
): void {
  parts.forEach((data, index) => transaction.set(partRef(event, index), { data }));
  for (let index = parts.length; index < previousPartCount; index++) {
    transaction.delete(partRef(event, index));
  }
}

export async function readTracklistParts(
  transaction: Transaction,
  event: DocumentReference,
  tracklist: EventRecord["spotifyTracklist"],
): Promise<SpotifyPlaylistTrack[] | null> {
  if (!tracklist) return null;
  const refs = Array.from({ length: tracklist.partCount }, (_, index) => partRef(event, index));
  const snapshots = await transaction.getAll(...refs);
  const parts = snapshots.map((snapshot) => {
    const data: unknown = snapshot.get("data");
    if (!Buffer.isBuffer(data)) throw new Error("Missing event tracklist data");
    return data;
  });
  return JSON.parse(gunzipSync(Buffer.concat(parts)).toString("utf8")) as SpotifyPlaylistTrack[];
}

// Server-side data source. Response builders must enforce the viewer's event
// permissions and sharing rules before exposing any full tracklist.
export async function readEventTracklist(
  eventId: string,
  db = getFirestore(getFirebaseAdminApp()),
): Promise<SpotifyPlaylistTrack[] | null> {
  if (!isEventId(eventId)) return null;
  const ref = db.collection("events").doc(eventId);
  return db.runTransaction(async (transaction) => {
    const event = openEventFromSnapshot(await transaction.get(ref));
    return readTracklistParts(transaction, ref, event?.spotifyTracklist);
  }, { readOnly: true });
}
