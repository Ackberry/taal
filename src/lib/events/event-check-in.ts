import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { getFirestore, Timestamp, type DocumentReference, type Transaction } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { eventAccountKey, isConfirmedEventGuest, type EventParticipant } from "./event-participant";
import { isEventId, type EventRecord } from "./event-record";

export const entryPassPattern = /^[A-Za-z0-9_-]{43}$/;
export const participantIdPattern = /^[a-f0-9]{64}$/;

function passId(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

async function checkScanner(transaction: Transaction, eventRef: DocumentReference, uid: string) {
  const [eventDoc, scannerDoc] = await transaction.getAll(
    eventRef, eventRef.collection("participants").doc(eventAccountKey(uid)),
  );
  const event = eventDoc.data() as EventRecord | undefined;
  const scanner = scannerDoc.data() as EventParticipant | undefined;
  if (!event) return null;
  if (event.ownerUid === uid) return { name: event.name, role: "host" as const };
  return isConfirmedEventGuest(scanner) && scanner.canCheckIn === true
    ? { name: event.name, role: "guest" as const }
    : null;
}

export class EventCheckIn {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  async readScanner(eventId: string, uid: string) {
    if (!isEventId(eventId)) return null;
    const event = this.db.collection("events").doc(eventId);
    return this.db.runTransaction((transaction) => checkScanner(transaction, event, uid), { readOnly: true });
  }

  async issuePass(eventId: string, uid: string) {
    if (!isEventId(eventId)) return null;
    const event = this.db.collection("events").doc(eventId);
    const participant = event.collection("participants").doc(eventAccountKey(uid));
    const token = randomBytes(32).toString("base64url");
    return this.db.runTransaction(async (transaction) => {
      const [eventDoc, guestDoc] = await transaction.getAll(event, participant);
      const guest = guestDoc.data() as EventParticipant | undefined;
      if (!eventDoc.exists || !isConfirmedEventGuest(guest)) return null;
      if (guest.entryPass) return guest.entryPass.token;

      transaction.create(event.collection("entryPasses").doc(passId(token)), { participantId: participant.id });
      transaction.update(participant, { entryPass: { token, admittedAt: null } });
      return token;
    });
  }

  async scan(eventId: string, uid: string, token: string) {
    if (!isEventId(eventId) || !entryPassPattern.test(token)) return null;
    const event = this.db.collection("events").doc(eventId);
    const passRef = event.collection("entryPasses").doc(passId(token));
    const audit = event.collection("auditEntries").doc();
    return this.db.runTransaction(async (transaction) => {
      if (!await checkScanner(transaction, event, uid)) return null;
      const participantId: unknown = (await transaction.get(passRef)).get("participantId");
      if (typeof participantId !== "string" || !participantIdPattern.test(participantId)) return "invalid_pass" as const;

      const participant = event.collection("participants").doc(participantId);
      const guest = (await transaction.get(participant)).data() as EventParticipant | undefined;
      if (!isConfirmedEventGuest(guest) || guest.entryPass?.token !== token) return "invalid_pass" as const;
      if (guest.entryPass.admittedAt) return "already_checked_in" as const;

      const at = Timestamp.now();
      transaction.update(participant, { "entryPass.admittedAt": at });
      transaction.create(audit, { action: "guest_checked_in", actorUid: uid, participantId, createdAt: at });
      return "admitted" as const;
    });
  }

  async setPermission(eventId: string, uid: string, participantId: string, allowed: boolean) {
    if (!isEventId(eventId) || !participantIdPattern.test(participantId)) return false;
    const event = this.db.collection("events").doc(eventId);
    const participant = event.collection("participants").doc(participantId);
    return this.db.runTransaction(async (transaction) => {
      const [eventDoc, participantDoc] = await transaction.getAll(event, participant);
      if (eventDoc.get("ownerUid") !== uid || !isConfirmedEventGuest(participantDoc.data() as EventParticipant | undefined)) {
        return false;
      }
      transaction.update(participant, { canCheckIn: allowed });
      return true;
    });
  }
}
