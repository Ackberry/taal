# Event access verification

Pre-pilot evidence for the discovery and invite checks in [mvp-architecture.md](../mvp-architecture.md#first-acceptance-checks). Refs #104.

| | |
| --- | --- |
| Date | 2026-12-22 |
| App commit | `ecffb4e` (application code under test; the suite was added on top of it) |
| Suite | [`tests/events/event-access-scenarios.test.mjs`](../tests/events/event-access-scenarios.test.mjs), `npm run test:event-access-scenarios` |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. CI runs the same suite on Node.js 24. |
| Result | 13 of 13 checks passed in about 25 seconds. No defects found. |

## Method

The suite takes one synthetic event through every state in order. An approved host creates it with a TBA start, saves a private location, uploads an event photo (the listing banner) and a reference image, and lists it. Later checks build on the earlier state: the start is announced and moved twice, the event is hidden, links are created, disabled, and expire, and one guest is removed.

All state changes go through the app's HTTP APIs as the host or guest. The suite writes to Firestore directly in only two places:

- **Host approval.** `hostAccounts/{uid}` is provisioned by trusted administration and has no API.
- **Reaching an expiration.** The invite API refuses past expiration times, so the suite sets `eventInvites/{token}.expiresAt` one second in the past instead of waiting. This is used for the lapsed default link, the expired parallel link, and the link that expires during sign-in.

Accounts are fresh emulator users with generated addresses. Each "viewer" check requests the homepage, the host profile page, the ordinary event page, `GET /api/events/{id}`, and direct requests for the banner and the reference image.

## Results

| # | Scenario | Expected | Result | Evidence (check in the suite) |
| --- | --- | --- | --- | --- |
| 1 | Signed-out visitor, event listed | Homepage, host profile, and event page show sign-in only. Event API and both images return 401. No event name, location, or image IDs appear in any response. | Pass | `access while listed` |
| 2 | Verified non-member, event listed | Card on homepage and host profile, marked locked. Event page shows the locked preview. API role `preview` with the banner. Banner 200, reference image 404. No private location or reference image IDs. | Pass | `access while listed` |
| 3 | Member with a confirmed RSVP | Unlocked cards. Full event page. API role `guest`, RSVP `confirmed`, private location. Banner and reference image 200. | Pass | `access while listed` |
| 4 | Blocked account (removed by host) | No card on homepage or host profile. Host profile still 200 with the host's name. Event page, API, banner, and reference image 404. No protected content. | Pass | `access while listed` |
| 5 | Event hidden: non-member and signed-out | Non-member: no cards, event page, API, and both images 404. Signed-out: 401s, no protected content. | Pass | `access while hidden` |
| 6 | Event hidden: blocked account | Host profile still 200 with no card. Event page and banner 404. | Pass | `access while hidden` |
| 7 | Event hidden: member and live invite | Member keeps full access and both images. A non-member redeems a live link while hidden and gets guest access with RSVP `none`. | Pass | `access while hidden` |
| 8 | Two parallel live links | Two links for one event have different tokens. Two accounts redeem them at the same time; both return 200 with membership. | Pass | `invites: a default link expires at the start…` |
| 9 | Default expiration equals start | A link created without an expiration has mode `event-start` and expires at the announced start. | Pass | `invites: a default link expires at the start…` |
| 10 | Manual expiration | A link with an entered expiration (later than the start) has mode `manual` and keeps that time. | Pass | `invites: a default link expires at the start…` |
| 11 | TBA start needs an expiration | Without an expiration: 400 `expiration_required`. With one: created as `manual`. Announcing the start leaves it unchanged. | Pass | `invites: a TBA event needs an entered expiration…` |
| 12 | Reschedule before expiry | The default link moves to the new start. Manual links keep their times. | Pass | `rescheduling before expiry moves only default links…` |
| 13 | Disabled link across a reschedule | The disabled link keeps its `disabledAt` and redemption returns 404. Another live link still redeems for a new account. | Pass | `rescheduling before expiry moves only default links…` |
| 14 | Reschedule at or after expiry | A default link already past its expiration keeps that expiration after a reschedule and redemption returns 404. A live default link moves to the new start. | Pass | `rescheduling at or after a default link's expiry…` |
| 15 | Redeeming twice | Redeeming the same link again and a second link returns 200. The membership record is unchanged, RSVP stays `confirmed`, and there is one participant record for the account. | Pass | `redeeming again gives one membership…` |
| 16 | Access after the link expires or is disabled | After their links expire or are disabled, the member (confirmed) and the late guest keep guest access through `/events/{id}`. An unrelated live link still works. | Pass | `guests keep access through the ordinary URL…` |
| 17 | Unavailable invite page | Malformed, unknown-token, expired, lapsed, disabled, and wrong-slug paths return 404 with no Google or SMS sign-in prompt and no event name. A live link shows the sign-in prompt. | Pass | `invalid, expired, and disabled links show the unavailable page…` |
| 18 | Link expires during sign-in | A live link opens with the sign-in prompt. After it expires, redemption returns 404 and no membership is created. | Pass | `a link that expires during sign-in fails at redemption` |
| 19 | Blocked account redemption | The blocked account gets 404 for every existing link and for a link created after the block. The record stays `removed` with `blockedAt`. | Pass | `a blocked account can't redeem any link…`, `the blocked account still can't redeem a newly created live link` |

## Not covered by the emulators

The pilot domain needs these checks:

- **Real sign-in.** Google and SMS sign-in, the session cookie's `Secure` and `SameSite` behavior on the pilot domain, and the browser path from the invite page through sign-in to redemption. The suite signs in through the Auth emulator and calls the redeem endpoint directly. For scenario 18 it opens the page, then expires the link, then redeems.
- **Storage exposure.** Production Storage rules and bucket permissions. The suite proves that only the app's image endpoint gates access. It cannot prove that event images are unreachable through public bucket URLs.
- **Caching.** Whether any CDN or edge layer in front of the deployment caches image, event page, or API responses across viewers. Locally, responses are not cached by an intermediary.
- **Real time.** Links reaching their expiration by the clock, and clock skew between app instances. The suite simulates expiration with a Firestore write.
- **Production Firestore.** Composite indexes and transaction contention under real latency. The emulator does not enforce indexes. The two parallel redemptions only show one concurrent pair succeeding locally.
- **Rate limiting across instances.** The suite stays under the 10-attempts-per-10-minutes redemption limit and does not exercise it. The existing redemption suite covers the limit on a single local server.
- **Other first acceptance checks.** Checks unrelated to discovery and invites, such as SMS number rules, capacity races, grants, and notifications, are outside #104.
