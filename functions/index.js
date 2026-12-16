import { URL } from "node:url";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { defineSecret, defineString } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { createBrevoSender } from "./brevo.js";
import { runEmailQueue } from "./email-worker.js";

const app = initializeApp();
const apiKey = defineSecret("BREVO_API_KEY");
const sender = defineString("BREVO_SENDER_EMAIL");
const appOrigin = defineString("TAAL_APP_ORIGIN");
const timeZone = defineString("BREVO_QUOTA_TIME_ZONE");

function enqueueEmailWork() {
  return getFunctions(app).taskQueue("deliverEventEmails").enqueue({});
}

export const queueEventUpdateEmail = onDocumentCreated({
  document: "eventEmailBatches/{batchId}",
  retry: true,
}, enqueueEmailWork);

export const queueHostInvitationEmail = onDocumentCreated({
  document: "hostInvitations/{invitationId}",
  retry: true,
}, enqueueEmailWork);

export const resumeEventEmail = onSchedule("every 1 minutes", enqueueEmailWork);

export const deliverEventEmails = onTaskDispatched({
  secrets: [apiKey],
  rateLimits: { maxConcurrentDispatches: 1, maxDispatchesPerSecond: 1 },
  retryConfig: { maxAttempts: 5, minBackoffSeconds: 30 },
  timeoutSeconds: 120,
}, async () => {
  const origin = new URL(appOrigin.value());
  if (origin.protocol !== "https:") throw new Error("The Taal email origin must use HTTPS.");
  await runEmailQueue({
    db: getFirestore(app),
    auth: getAuth(app),
    appOrigin: origin.origin,
    sendEmail: createBrevoSender({ apiKey: apiKey.value(), senderEmail: sender.value() }),
    timeZone: timeZone.value(),
  });
});
