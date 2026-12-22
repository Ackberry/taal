import { URL } from "node:url";
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { defineSecret, defineString } from "firebase-functions/params";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { createBrevoSender, createBrevoSmsSender } from "./brevo.js";
import { runEmailQueue } from "./email-worker.js";
import { runSmsQueue } from "./sms-worker.js";

const app = initializeApp();
const apiKey = defineSecret("BREVO_API_KEY");
const sender = defineString("BREVO_SENDER_EMAIL");
const appOrigin = defineString("TAAL_APP_ORIGIN");
const timeZone = defineString("BREVO_QUOTA_TIME_ZONE");
const smsSender = defineString("BREVO_SMS_SENDER");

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
    sendEmail: createBrevoSender({ apiKey: apiKey.value(), senderEmail: sender.value() }),
    timeZone: timeZone.value(),
  });
});

// Waitlist approval texts use prepaid Brevo SMS credits, separate from the daily email quota.
function enqueueTextWork() {
  return getFunctions(app).taskQueue("deliverWaitlistTexts").enqueue({});
}

export const queueWaitlistApprovalText = onDocumentCreated({
  document: "smsDeliveries/{deliveryId}",
  retry: true,
}, enqueueTextWork);

export const resumeWaitlistTexts = onSchedule("every 5 minutes", enqueueTextWork);

export const deliverWaitlistTexts = onTaskDispatched({
  secrets: [apiKey],
  rateLimits: { maxConcurrentDispatches: 1, maxDispatchesPerSecond: 1 },
  retryConfig: { maxAttempts: 5, minBackoffSeconds: 30 },
  timeoutSeconds: 120,
}, async () => {
  await runSmsQueue({
    db: getFirestore(app),
    auth: getAuth(app),
    appOrigin: eventOrigin(),
    sendSms: createBrevoSmsSender({ apiKey: apiKey.value(), sender: smsSender.value() }),
  });
});
