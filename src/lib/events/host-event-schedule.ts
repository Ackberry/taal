import "server-only";

import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { readEventEditor, type EventEditor } from "./event-editor-access";
import { isEventId } from "./event-record";
import { assertFutureEventStart } from "./event-start";
import { queueEventUpdate } from "./event-update-queue";
import { isLiveInvite, type InviteRecord } from "./invite-record";

export class HostEventSchedule {
  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {}

  async read(eventId: string, uid: string): Promise<{ role: EventEditor["role"]; name: string; startAt: string | null } | null> {
    if (!isEventId(eventId)) return null;
    const editor = await readEventEditor(this.db, this.db.collection("events").doc(eventId), uid);
    if (!editor) return null;

    const { event, role } = editor;
    return { role, name: event.name, startAt: event.startAt?.toDate().toISOString() ?? null };
  }

  async reschedule(eventId: string, uid: string, newStart: Date): Promise<{ startAt: string } | null> {
    if (!isEventId(eventId)) return null;

    const eventRef = this.db.collection("events").doc(eventId);
    const auditRef = eventRef.collection("auditEntries").doc();
    const startAt = Timestamp.fromDate(newStart);
    const result = { startAt: newStart.toISOString() };

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const editor = await readEventEditor(transaction, eventRef, uid);
      if (!editor) return null;
      if (editor.event.startAt?.isEqual(startAt)) return result;

      const invites = await transaction.get(this.db.collection("eventInvites").where("eventId", "==", eventId));
      const now = Timestamp.now();
      assertFutureEventStart(newStart, now.toMillis());
      await queueEventUpdate(transaction, eventRef, auditRef.id, ["startAt"]);
      for (const doc of invites.docs) {
        const invite = doc.data() as InviteRecord;
        if (invite.expirationMode === "event-start" && isLiveInvite(invite, now)) {
          transaction.update(doc.ref, { expiresAt: startAt });
        }
      }

      transaction.update(eventRef, { startAt });
      transaction.create(auditRef, {
        action: "event_details_updated",
        actorUid: uid,
        changedFields: ["startAt"],
        createdAt: FieldValue.serverTimestamp(),
      });
      return result;
    });
  }
}
