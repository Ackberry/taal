# Proposal: event email quota overflow

Status: **Deferred; awaiting a maintainer decision.** [Issue #9](https://github.com/Ackberry/taal/issues/9) remains open. The proposal below is not a product rule or an implementation requirement. The current policy covers sends within the available daily budget, prioritizing RSVP confirmations and attendee-facing changes ahead of announcement email.

## Proposed overflow behavior

When Brevo’s daily email quota is exhausted, apply these rules to pending event emails and any created before the next reset.

| Email | Overflow behavior |
| --- | --- |
| RSVP confirmation | Carry it into the next quota window. Send only if the RSVP that triggered it is still confirmed. A canceled RSVP followed by a new confirmation uses the new confirmation’s email. |
| Attendee-facing event update | Carry it into the next quota window. Send only to a guest who still has a confirmed RSVP and event access. Show the changed field labels and link to the current event details. |
| Event announcement | Skip the email for any recipient still pending once quota runs out, including emails created while sending is paused. The post stays on the event’s announcement board. |

Before sending a carried email, check the guest’s current event access, confirmed RSVP, latest contact email, and the event’s current start time. Skip it if the guest is ineligible, has no email, the event is unavailable to the guest, or the known start time has arrived. A TBA start can still qualify. A carried email expires when the next quota window ends, including if that window also runs out of quota. [GitHub issue #9](https://github.com/Ackberry/taal/issues/9)

## Proposed delivery design

Track a shared email send budget aligned to the Brevo account’s daily reset, using the account’s documented free-plan limit of 300 sends. Reserve one send per recipient atomically with the delivery claim so concurrent workers cannot exceed the available budget. Account for all traffic that shares the Brevo quota. Pause submissions when the budget is exhausted or Brevo reports exhaustion, since Brevo can accept excess transactional messages into its own retry queue. Keep overflow in Firestore so Taal can apply its eligibility and expiration rules. [Brevo free-plan limits](https://help.brevo.com/hc/en-us/articles/208580669-FAQs-What-are-the-limits-of-the-Free-plan) · [Proposed overflow behavior](#proposed-overflow-behavior)

Schedule a wake-up at the next Brevo reset even if no new notification is created. Open the new quota window once across workers and recheck carried deliveries immediately before submission. Apply the same priority order to carried and new emails. Record delivery outcomes and reason codes for quota deferral, skipped announcements, ineligibility, and expiration. Log quota exhaustion and reset with the window, next reset time, and counts by email type and outcome. Keep recipient addresses, invite tokens, and private event details out of those logs.

## Acceptance scenarios if approved

- With a controllable clock and a Brevo stub, give concurrent workers one remaining send and queue all three email types. Observe one Brevo submission for a confirmation or event update, quota deferral for the remaining high-priority deliveries, and a quota skip for announcements. Create another announcement while paused and observe the same skip outcome and zero additional submissions. Verify the exhaustion log identifies the affected window and next reset.
- Advance the clock across the next reset without creating work. Observe one reset and renewed sending through the stub. Verify a still-confirmed RSVP and a current event update send ahead of a new announcement, use the latest contact email, and send once per delivery even if the reset task runs twice. Verify skipped announcements stay skipped and remain readable on the event board.
- At reset, verify that a canceled or replaced RSVP, a guest who lost access or email, and an event whose start has arrived cause carried deliveries to be skipped with a recorded reason. Verify a still-eligible TBA event can send. Exhaust the renewed quota and advance through one more reset. Verify remaining deliveries carried from the original window expire without a Brevo submission.
