import "server-only";

import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { getFirebaseAdminApp } from "@/lib/firebase/admin";
import { runFirestoreWriteTransaction } from "@/lib/firebase/firestore-transaction";
import { privateDetailKeys, type EditableEventDetails, type EventDetailsPatch } from "./event-details-input";
import { readEventEditor, type EventEditor } from "./event-editor-access";
import { isEventId, selectPrivateEventDetails } from "./event-record";
import { queueEventUpdate } from "./event-update-queue";

export class HostEventDetails {
  private readonly events;

  constructor(private readonly db = getFirestore(getFirebaseAdminApp())) {
    this.events = db.collection("events");
  }

  /** Returns the editable details and the caller's editor role, or `null` for anyone who can't edit. */
  async read(eventId: string, uid: string): Promise<{ role: EventEditor["role"]; details: EditableEventDetails } | null> {
    if (!isEventId(eventId)) return null;
    const editor = await readEventEditor(this.db, this.events.doc(eventId), uid);
    if (!editor) return null;
    return { role: editor.role, details: { name: editor.event.name, ...selectPrivateEventDetails(editor.event) } };
  }

  async update(eventId: string, uid: string, input: EventDetailsPatch): Promise<EditableEventDetails | null> {
    if (!isEventId(eventId)) return null;
    const ref = this.events.doc(eventId);
    const auditRef = ref.collection("auditEntries").doc();

    return runFirestoreWriteTransaction(this.db, async (transaction) => {
      const editor = await readEventEditor(transaction, ref, uid);
      if (!editor) return null;
      const { event } = editor;

      const name = input.name ?? event.name;
      const privateDetails = selectPrivateEventDetails(event);
      const changedFields: ("name" | keyof typeof privateDetails)[] = [];
      if (name !== event.name) changedFields.push("name");
      for (const key of privateDetailKeys) {
        const next = input[key];
        if (next === undefined || next === (privateDetails[key] ?? null)) continue;
        if (next === null) delete privateDetails[key];
        else privateDetails[key] = next;
        changedFields.push(key);
      }

      if (changedFields.length) {
        await queueEventUpdate(transaction, ref, auditRef.id, changedFields);
        transaction.update(ref, { name, privateDetails });
        transaction.create(auditRef, {
          action: "event_details_updated",
          actorUid: uid,
          changedFields,
          createdAt: FieldValue.serverTimestamp(),
        });
      }
      return { name, ...privateDetails };
    });
  }
}
