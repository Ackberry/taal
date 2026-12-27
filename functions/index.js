import { URL } from "node:url";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { defineInt, defineSecret, defineString } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { runEmailQueue } from "./email-worker.js";
import { createResendSender } from "./resend.js";

const app = initializeApp();
const apiKey = defineSecret("RESEND_API_KEY");
const sender = defineString("RESEND_SENDER_EMAIL");
const appOrigin = defineString("TAAL_APP_ORIGIN");
const timeZone = defineString("TAAL_EMAIL_EVENT_TIME_ZONE");
const dailyLimit = defineInt("RESEND_DAILY_EMAIL_LIMIT");
const monthlyLimit = defineInt("RESEND_MONTHLY_EMAIL_LIMIT");
const requestsPerSecond = defineInt("RESEND_REQUESTS_PER_SECOND");

function eventOrigin() {
  const origin = new URL(appOrigin.value());
  if (origin.protocol !== "https:") throw new Error("The Taal app origin must use HTTPS.");
  return origin.origin;
}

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
  await runEmailQueue({
    db: getFirestore(app),
    auth: getAuth(app),
    appOrigin: eventOrigin(),
    sendEmail: createResendSender({ apiKey: apiKey.value(), senderEmail: sender.value() }),
    timeZone: timeZone.value(),
    resendLimits: {
      daily: dailyLimit.value(),
      monthly: monthlyLimit.value(),
      requestsPerSecond: requestsPerSecond.value(),
    },
  });
});
