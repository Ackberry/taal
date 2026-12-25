# Attendance and permission verification

Pre-pilot evidence for the attendance checks in [mvp-architecture.md](../mvp-architecture.md#first-acceptance-checks). Refs #105. Discovery and invite checks are in [event-access-verification.md](event-access-verification.md).

| | |
| --- | --- |
| Date | 2026-12-24 |
| App commit | `3dc93c9` (application code under test; the suite was added on top of it) |
| Suite | [`tests/events/attendance-scenarios.test.mjs`](../tests/events/attendance-scenarios.test.mjs), `npm run test:attendance-scenarios` |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. CI runs the same suite on Node.js 24. |
| Result | 17 of 17 checks passed in about 70 seconds. Earlier runs on `aa88805` and `3ad6ea9` also passed. One gap found against the architecture guide, fixed since in [#157](https://github.com/Ackberry/taal/issues/157): manual guest lookups were not rate-limited. See [Findings](#findings). |

## Method

Each check creates its own event and generated accounts, and acts through the app's HTTP APIs with real sessions. "Open page" means the guest loaded the page while permitted, then sent the requests that page sends after the status changed. The suite sends them directly rather than driving a browser.

The suite writes to Firestore directly in three places:

- **Host approval.** `hostAccounts/{uid}` is provisioned by trusted administration and has no API.
- **Linked playlist and synced tracklist.** Linking and syncing need a live Spotify account. The suite stores them the way a sync does.
- **Song requests.** The request API looks each track up on Spotify before saving. The suite stores the record an accepted request leaves. Repeating that request through the API is then answered without Spotify.

It reads Firestore directly for waitlist positions, stored grants, membership records, audit entries, and image records, which no API returns in full.

## Results

| # | Scenario | Expected | Result | Evidence (check in the suite) |
| --- | --- | --- | --- | --- |
| 1 | Last spot, four simultaneous RSVPs, two rounds | One confirmed, three waitlisted, each with their own place. The first in line is promoted next. | Pass | `simultaneous RSVPs for the last spot…` |
| 2 | Promotion order | Cancellation, host removal, and a capacity increase each confirm only the longest-waiting guest. Removing the limit confirms everyone waiting. | Pass | `each opening promotes the longest-waiting guest…` |
| 3 | Earlier announcements | A waiting guest gets 403 from the board, and reads the earlier post once promoted. | Pass | `each opening promotes the longest-waiting guest…` |
| 4 | New RSVP racing a cancellation, three rounds | The waiting guest gets the spot and the newcomer is waitlisted. | Pass | `a new RSVP racing a cancellation…` |
| 5 | Manual lookup by sign-in email or phone | Confirms an existing account that never used an invite, when a spot is open. | Pass | `manual lookup matches only a sign-in email or phone…` |
| 6 | Lookup matching only a contact address | 404 `guest_unavailable`. No attendee is added and both spots stay open. | Pass | `manual lookup matches only a sign-in email or phone…` |
| 7 | Manual addition to a full event | 409 `capacity_reached` until the host saves a higher capacity. Two simultaneous additions for one spot confirm one. | Pass | `manual lookup matches only a sign-in email or phone…` |
| 8 | Re-entry after canceling | A live link and a new RSVP put the guest behind everyone waiting. Once confirmed they have standard access, and the host can grant permission again. | Pass | `a guest who cancels rejoins at the end…` |
| 9 | Re-entry after removal | Existing links, a link created later, and manual addition all fail. Only the host can clear the block. Clearing alone gives no access. A link and a new RSVP then follow the waitlist, with standard access. | Pass | `a removed guest can't use any link…` |
| 10 | Repeated attempts while blocked | Attempts count across links. After ten in the window, both links return 429. Blocked attempts queue no email. | Pass | `a blocked guest's repeated attempts…` |
| 11 | Open editor after cancellation, removal, or revoked grants | Details, schedule, image upload, and image removal requests and the editor page return 404. Publishing returns 404 after leaving and 403 `posting_not_allowed` after a revocation. No grant stays stored. | Pass | `an open editor page can't edit or publish after…` |
| 12 | Edit and post racing each of those changes, three rounds each | Each request is saved together with its audit entry, or refused and stores nothing. Later requests fail. Which requests won each round varies by run, and the suite logs it. | Pass | `edits and posts racing…` |
| 13 | Swapping posting for editing | Publishing from the old page fails, editing works, and the RSVP stays confirmed. | Pass | `swapping posting for editing…` |
| 14 | Protected views with a confirmed RSVP | Event API and page, reference image, board, and shared tracklist with its playlist link return 200. Search and pasted links pass the access check. A repeated song request returns 200. | Pass | `every protected view follows…` |
| 15 | Protected views while waitlisted or before an RSVP | The event page and API show no private details. The reference image returns 404. The board, publishing, search, pasted links, song requests, and tracklist return 403. | Pass | `every protected view follows…` |
| 16 | Protected views after a cancellation, host removal, or capacity removal | Every request returns 404. No response contains the location, announcement, image ID, playlist ID, or playlist track name. | Pass | `every protected view follows…` |
| 17 | The same guests once the event is listed | The guest who canceled gets only the limited preview. Removed guests still get 404. | Pass | `every protected view follows…` |
| 18 | Request counts after a cancellation and a removal | Only the departing guest's requests stop counting. A song nobody else requested leaves review. Rejoining restores none. | Pass | `request counts drop when guests leave…` |
| 19 | History | The guest's posts, edits, images, and audit entries are unchanged after they leave. | Pass | `an open editor page can't edit or publish after…` |
| 20 | Synced playlist | The playlist link and synced tracklist are unchanged, including a track with no requests left. | Pass | `request counts drop when guests leave…` |
| 21 | Cancellation racing a host removal | The guest ends without access. See the emulator note below. | Pass | `a cancellation racing a host removal…` |

## Findings

- **Fixed gap: manual guest lookups were not rate-limited.** [mvp-architecture.md](../mvp-architecture.md) says to rate-limit the host's lookups by sign-in email or phone. `POST /api/host/events/{eventId}/guests` had no limit when these checks ran. [#157](https://github.com/Ackberry/taal/issues/157) added one of 60 lookups per host in 10 minutes, which `npm run test:host-guests` checks.
- **To confirm: clearing a block does not reset the invite attempt limit.** A removed guest who used all ten attempts still gets 429 after the host clears the block, until the 10-minute window ends. The acceptance check says the guest can redeem a live link after the block is cleared, and does not mention the limit.

## Detecting failures

To check that the suite notices a broken rule, separate copies of the app each had one protection changed. The matching checks were run against each copy, and every copy failed. The worktree source was not edited.

| Change | Failing checks |
| --- | --- |
| Ending attendance keeps the grants | Open editor after cancellation and after host removal |
| Ending attendance keeps song requests | Request counts |
| Waitlist order reversed | Promotion order, rejoining at the end |
| Any confirmed guest may post | Open editor after revoked grants, swapping posting for editing |
| Redemption ignores the event block | Re-entry after removal, repeated attempts while blocked |
| One RSVP over capacity is confirmed | Last spot, new RSVP racing a cancellation |
| The tracklist skips the confirmed RSVP check | Protected views |

## Emulator note

On the emulator, a guest canceling at the same moment as a host removal can return 503 to both, with `ABORTED: Transaction lock timeout`. The guest then stays active and either side can retry. The suite accepts that outcome only if nothing changed and a retried removal works. It did not occur in the recorded runs.

## Not covered

- **Live Spotify.** Search results, pasted-link lookups, new song requests, and the playlist on Spotify itself. Search and link checks stop at `spotify_unavailable` because the credentials are placeholders. The suite shows that Taal's synced copy is unchanged, not the playlist in Spotify.
- **A real browser.** What an open page shows after its request fails, and focus and message behavior.
- **Production Firestore.** Contention and transaction timing under real latency. Local races cover a few rounds and don't prove every ordering.
- **Notifications.** Delivery of confirmation emails and approval texts after a promotion. The email and text suites cover queueing and delivery rules.
- **Large events.** The suite uses up to six guests per event.
