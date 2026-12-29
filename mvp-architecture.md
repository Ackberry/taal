# MVP architecture for event access

**Draft.** A verified guest redeems an event invite to become a member. The RSVP determines whether that member can see private details, read announcements, or request songs. Posting an announcement additionally requires an event-specific grant from the host. The server checks these conditions on each request. [Confirmed product rules](rules.md)

## Confirmed decisions

- Use one Next.js App Router project for the guest pages, host dashboard, and server endpoints. Run the server code on Node.js. [Next.js App Router](https://nextjs.org/docs/app)
- Deploy the Next.js app as one web service on the existing Railway Hobby plan. Its included resource usage is shared with other Railway usage on the plan. [Railway pricing](https://docs.railway.com/pricing/plans)
- Use Firebase Authentication on the existing Blaze plan. Require a verified Taal account to browse event listings and host profiles, participate as a guest, or act as a host or delegate. Guests can sign in with Google or verify a U.S. phone number by SMS.
- Use Cloud Firestore for event data, including invite redemption, membership, and RSVP transactions.
- Use Cloud Storage for Firebase for event photos and reference images. Choose an eligible U.S. region when provisioning the bucket. [Firebase Storage locations](https://firebase.google.com/docs/storage/locations)
- Use a Firestore creation trigger and Firebase task queue functions backed by Google Cloud Tasks for email delivery. [Firestore triggers](https://firebase.google.com/docs/functions/firestore-events) · [Firebase task queues](https://firebase.google.com/docs/functions/task-functions)
- Use Resend for RSVP confirmations, event updates, announcements, and host invitations during the pilot. [Resend account limits](https://resend.com/docs/knowledge-base/account-quotas-and-limits)
- Defer waitlist SMS delivery during the pilot while sender registration is pending. [Waitlist SMS sender registration](https://github.com/Ackberry/taal/issues/221)
- Run the Spotify pilot with one Development Mode app and up to five authorized Spotify accounts for hosts. Keep Premium active on the app owner’s Spotify account. [Spotify quota modes](https://developer.spotify.com/documentation/web-api/concepts/quota-modes)
- Use one invite creation screen for guest links, with a host-chosen readable path and an automatically generated random suffix. Multiple links can be active at once, each with its own expiration and a host-only **Disable** action. The host grants elevated permissions individually after RSVP confirmation.

## Deployment

Deploy the Next.js Node.js service from GitHub on Railway. Connect it to Firebase Authentication and Cloud Firestore through the Firebase Admin SDK. Supply Firebase server credentials and the Spotify secrets as server-only Railway variables. Configure the Resend sender, limits, and sending-only secret in Firebase Functions. [Railway variables](https://docs.railway.com/variables) · [Firebase Admin SDK setup](https://firebase.google.com/docs/admin/setup)

## U.S. phone numbers

Set Firebase Authentication’s SMS region policy to allow the United States. Reuse one server-side validator for phone input, account lookup, and SMS recipients. Validate the U.S. numbering region before normalizing accepted numbers to E.164. The `+1` country calling code is shared with other regions. [Firebase SMS region policy](https://firebase.google.com/docs/auth/faq-and-troubleshooting#how-can-i-prevent-sms-abuse-when-using-phone-authentication) · [Google libphonenumber](https://github.com/google/libphonenumber)

## Event media

Store event image files in a private Cloud Storage bucket and save their object paths in Firestore. Serve images through Next.js after applying the event access rules. Listing banners use listing visibility, and private reference images require a current confirmed RSVP for guests.

## Invite creation and redemption

Create each guest link as its own Firestore invite record. Let the host enter a readable path such as `special-party` and append a cryptographically random, URL-safe token as a suffix. Show the complete URL for copying. Resolve the invite by the token and match the readable path against the invite record before redemption. Every link uses the same guest experience and standard guest access.

Before showing sign-in, make a read-only server check of the invite token, disable status, and expiration. Return the unavailable page for an invalid, expired, or disabled link. The check exposes no event data. For a live link, send signed-out guests through Google sign-in or SMS verification and resume redemption afterward. The server verifies the Firebase session and checks the token, disable status, and expiration against server time. Check the event block list and the invite in the same transaction that creates or returns membership. Apply the same RSVP and waitlist rules to all invite recipients. Rate-limit redemption by event and account across links so changing the link cannot reset the limit. Blocked attempts generate no host notifications.

Prefill each new invite’s expiration when the event has a start time. When the start is TBA, require the host to enter an expiration in the form and validate it on the server before creating the invite. Let the host set a different date and time. Save the expiration as a Firestore timestamp and track whether it follows the event start or was set manually. Compare the stored timestamp with server time during redemption. When saving a new event start, check each default link against its current expiration and disable status. Update only links that are still live, and apply the start time and expiration changes together. Store the disable timestamp separately on the invite record. A redemption ordered after disabling fails. Existing memberships, RSVPs, grants, and other links stay active under their usual rules.

Use the framework’s default page for 404 responses until the custom Taal page is in scope. [GitHub issue #8](https://github.com/Ackberry/taal/issues/8)

## Editing guest permissions

The host can open **Edit permissions** on a confirmed attendee’s row and select **Publish announcements**, **Edit event details**, or both. In one server transaction, check event ownership and the guest’s current confirmed RSVP, update the guest’s grants, and record who changed which permissions. Changes apply to subsequent requests, including requests from a page the guest already had open.

## Access by event state

Each guest row assumes a verified Firebase session. On the ordinary event URL, active members see their RSVP and status view. Eligible accounts without active membership see the limited preview if the event is listed. Serve the signed-out homepage without loading or embedding event or host data. Additional signed-out homepage content is deferred. [GitHub issue #7](https://github.com/Ackberry/taal/issues/7)

| Event relationship | Ordinary event URL | Exact details and board | Request songs while open | Publish announcements | Edit event details |
| --- | --- | --- | --- | --- | --- |
| Guest without membership | Preview if listed | — | — | — | — |
| Member without an RSVP | RSVP and status | — | — | — | — |
| Waitlisted member | RSVP and status | — | — | — | — |
| Confirmed member | RSVP and event details | Yes | Yes | With a posting grant | With an editing grant |
| Canceled guest | Preview if listed | — | — | — | — |
| Host-removed guest with an active block | — | — | — | — | — |
| Event host | Event details | Yes | Manages requests | Yes | Yes |

Exact details include the time, location, and private reference images. The server requires a current confirmed RSVP for guest access to private media and announcement history. Full tracklist access for a confirmed guest also requires the host's tracklist sharing setting to include them. [Event and announcement rules](rules.md#private-events)

Verify the Firebase session on the server for listings, ordinary URL previews, host profiles, and listing banners. Use the same owner opt-in and viewer block checks for the homepage, host-profile event lists, ordinary URL previews, and direct listing banner requests. Serve the event name, banner, host display name, and optional featured artists from a shared listing field set. Only the event owner can change the listing settings. Require current host approval to list the event or edit featured artists. Allow the owner to hide the event after losing host approval. Hiding an event preserves live invites and member access. Verify host approval before serving a host profile, and filter its event list for the current viewer. [Discovery and profile rules](rules.md#event-discovery-and-host-profiles)

Store up to three host-entered artist names in order on the event record. Use the listing settings endpoint to save or clear them and record changes in the event audit log. The listing projection reads the saved names directly from the event and omits the field when empty. Host entry lets the listing display music context independently of Spotify and avoids analyzing tracklist metadata. [Spotify Developer Policy](https://developer.spotify.com/policy)

## Proposed data and authorization model

| Record | What it represents |
| --- | --- |
| Host account | A Firebase user ID with the ability to host, assigned through the owner's separate host invite flow. |
| Event | The owning host, listing opt-in, featured artist names, other locked-card listing fields, private details, capacity, and song request settings. The event has a stable URL for normal navigation and notifications. |
| Event invite | An event-scoped token with a readable URL path, an expiration, its default or manual setting, and an optional disable timestamp. Every link admits verified guests under the same membership and RSVP rules. |
| Event participant | One record per event and Firebase user ID. It holds membership status, current RSVP status, and the waitlist position for an active waitlisted RSVP. A canceled guest can rejoin by redeeming a live invite and submitting a new RSVP. A host-removed record stays on the event’s block list until the event host clears it there. |
| Event permission grant | A host-managed grant for one event, attendee account, and permission. The attendee needs a current confirmed RSVP to use a posting or editing grant. |
| Event announcement | The event, author, content, and publication time. Keep existing posts available to confirmed attendees after the author loses access. |
| Event audit entry | The event, acting account, action, and timestamp for an announcement publication, event edit, or guest permission change. Retain the entry after the actor cancels. |

Redeeming a guest link again returns existing membership and preserves the RSVP and queue position. Redirect to the ordinary event URL after redemption. Keep the invite token out of ordinary URLs, notification content, and application logs.

Use server-rendered pages for protected views and Route Handlers for invite redemption, RSVP and permission changes, and integration callbacks. Share the same server-side Firebase session and event access checks across them. Build listing, RSVP, and private-detail responses from explicit field sets. Check event ownership for host-only actions and the applicable grant for delegated actions. For guest actions, read current membership and RSVP state, plus the specific grant or setting required by the operation. Keep revocation-sensitive responses out of shared caches, and authorize private media requests when they arrive. Spotify search for an event follows the server-side event access checks. Song submission also checks whether the host has closed requests and whether the deadline has passed, using server time.

## RSVP and capacity changes

Use one transaction boundary per event for operations that change attendance. A new RSVP, a cancellation, a host add or removal, and a capacity edit all use the same capacity and waitlist logic. Assign a stable queue position when a guest joins the waitlist. The transaction checks current membership and active RSVP state, fills open spots in queue order, and confirms or waitlists the incoming RSVP. Removing the capacity limit confirms everyone waiting. A capacity decrease that needs removals saves the selected removals and the new limit together, or rejects the whole change.

Cancellation revokes access to the event and board, removes posting and editing grants, deletes the guest's requests, and removes their contributions to request counts. The guest can redeem a live shared invite and submit a fresh RSVP under the usual capacity and waitlist rules. Assign a new waitlist position if needed. Tracks already on Spotify stay on the playlist. [Deferred Spotify decision](https://github.com/Ackberry/taal/issues/1)

Save an audit entry alongside each announcement publication or event edit. Keep the published announcements, saved edits, and audit entries when the actor cancels. If the guest returns, the host can grant permissions again after a new RSVP is confirmed.

Host removal revokes access and grants, deletes the guest's requests, and blocks the account for that event in the same transaction. If a confirmed spot opens, the next eligible guest moves up. Only the host can clear the block through the event’s block list. An unblocked account can redeem a live invite and submit a fresh RSVP. The guest rejoins with standard membership. The host can grant permissions again after a new RSVP is confirmed.

For manual additions, use the Firebase Admin SDK on the server to look up an exact verified sign-in email or phone number. Normalize phone numbers to E.164 before lookup. Firebase looks up the primary authentication email and primary phone number. Keep the lookup limited to the event host, rate-limit attempts, and use the resulting Firebase user ID in the capacity transaction. [Firebase Admin SDK user lookup](https://firebase.google.com/docs/auth/admin/manage-users)

Serialize song requests, announcement publication, and delegated edits with changes to the RSVP and grants they depend on so an action ordered after revocation fails.

## Event closure API

`DELETE /api/host/events/{eventId}` takes an event ID in the path, a verified session, and a same-origin request. The owner can omit the body or send a JSON object with an optional boolean `deletePlaylist` (default `false`). When opting in, the dashboard sends the displayed playlist ID as an additional guard, for example `{"deletePlaylist":true,"playlistId":"party"}`. The optional `playlistId` can only restrict removal. The target always comes from the event record.

| Status | Response |
| --- | --- |
| 200 | JSON with `code: "playlist_removal_failed"` and a `message`. The event closed and notices were queued. Keep the warning visible when refreshing the dashboard. |
| 204 | Empty response for closure with no removal requested, no linked playlist, successful removal, or an already closed event. Refresh the dashboard. |
| 400 | `invalid_input` for malformed JSON, unknown fields, a non-boolean flag, or an invalid or unexpected playlist ID. |
| 401 | `sign_in_required` in a JSON error. |
| 403 | `invalid_origin` in a JSON error. |
| 404 | `event_unavailable` in a JSON error for an invalid or missing event or a caller who does not own it. |
| 503 | `events_unavailable` in a JSON error. A retry is safe. |

Only the request that closes the event can attempt removal. After the transaction commits, compare the displayed ID when supplied, verify the connected grant matches the stored playlist account ID, and check ownership with Spotify. A mismatch or Spotify failure returns the 200 warning. A missing playlist counts as removed. A retry never starts another removal or reports the previous attempt’s outcome.

Use [Spotify’s library endpoint](https://developer.spotify.com/documentation/web-api/reference/remove-library-items) with `DELETE /v1/me/library` and a single `spotify:playlist:{id}` URI in the `uris` query parameter. Taal already requests `playlist-modify-public`, so existing valid grants need no new consent. Hosts with revoked or insufficient grants must reconnect for Spotify access.

Every error includes a `message` for the frontend. The transaction rechecks ownership, reads active RSVPs and saved contact availability, sets the permanent closure timestamp, and records the closure email batches. Each email uses the name captured in the batch. Closure notices stay due across quota resets. Workers suppress older notices when they see closure, including after contact lookup and before calling the provider. A request the provider has already received may still complete. [Event closure rules](rules.md#event-closure)

## Notification delivery

Record pending notifications in Firestore alongside the state change. After commit, the creation trigger enqueues work in Cloud Tasks. The task queue function claims pending deliveries in Firestore, sends them through Resend with a stable idempotency key per delivery, and records the result per recipient. Use Cloud Tasks for retry and dispatch limits. Select pending emails in Firestore priority order, with closure notices, RSVP confirmations, and attendee-facing event updates ahead of announcements. Reserve against the pilot's daily and monthly send budgets and keep overflow from confirmations, updates, and announcements in its original eligibility window. [Deferred quota decision](https://github.com/Ackberry/taal/issues/9)

Record an RSVP confirmation in the same transaction as each transition to confirmed, including direct confirmation, manual addition, and waitlist promotion. The transaction records it once per transition: retried attempts discard their writes, and an already-confirmed guest records nothing. Key deliveries by notification and recipient so retried or duplicate work can skip completed sends. Start with zero minimum function instances so the worker can scale to zero when idle. [Cloud Run pricing](https://cloud.google.com/run/pricing) · [Cloud Tasks pricing](https://cloud.google.com/tasks/pricing)

For a published announcement, record which guests were confirmed and had contact email at publication. Use the latest saved contact email for delivery. Use the ordinary event URL and the limited email content specified in the rules. [Notification rules](rules.md#rsvp-guest-confirmation-and-event-updates)

When a guest who signed up by SMS is promoted from the waitlist, record the approval text in the same transaction as RSVP confirmation. Keep those records queued during the pilot. When SMS delivery is enabled, Cloud Tasks will dispatch the worker for the guest’s verified U.S. number. Firebase Authentication sends phone verification codes. Store the delivery without the phone number. Resolve the number from the Firebase account at send time and skip accounts without a verified U.S. phone sign-in, such as Google-only accounts. Direct confirmations and manual additions of guests who were not waitlisted send no text.

## Spotify pilot

The pilot [allows public playlists](rules.md#host-approval-and-playlist-creation) because Spotify blocked private playlist creation in our live test. A direct `POST /v1/me/playlists` returned `201` with `public: false`, but subsequent reads returned `public: true` and an app-only token could read the playlist. A follow-up `PUT` changed the description while the playlist stayed public. Do not promise hosts a private playlist based on the creation response.

Allowlist the pilot hosts in the Spotify Developer Dashboard. Each host connects their own Spotify account through Spotify authorization so Taal can manage that host’s event playlists. Use the app’s server-side credentials for catalog search and check the guest’s Taal membership and confirmed RSVP before calling Spotify. Test both playlist writes and guest search against the pilot app. [Spotify authorization](https://developer.spotify.com/documentation/web-api/concepts/authorization)

## First acceptance checks

- A signed-out visitor sees sign-in and account creation. Direct requests for listings, previews, host profiles, and listing banners return no protected content.
- A verified user without membership can see the limited preview at a listed event's ordinary URL. Hiding the event removes the preview and its listings from the homepage and host profile, and a live invite can still establish membership. Redeeming the invite twice establishes one membership and leaves any active RSVP untouched.
- An event block excludes that event from the removed account's homepage and host-profile listings. Direct preview and banner requests fail for that account, and the approved host's profile remains available.
- Invalid, expired, and disabled invites open the unavailable page without prompting for sign-in. A link that expires during sign-in also fails the server check at redemption.
- A new invite defaults to expiring at the event start time. A host can set a different expiration for that link, including a later time, and redemption uses the saved time.
- When an event start is TBA, the host must enter an expiration before Taal creates a link. The selected expiration stays fixed when the event start is announced.
- If the host reschedules before a default link expires, the link’s expiration moves to the new start. A reschedule at or after expiration leaves the link expired. A manually set expiration stays fixed and a disabled link stays disabled.
- Two links for one event can be redeemed while both are live. When one expires, the other still works, and a guest who already redeemed the expired link can use their existing membership through the ordinary event URL.
- After the host disables a link, it cannot be redeemed even before expiration. Other live links still work, and prior redemptions retain their membership, RSVP status, and grants.
- A host can create multiple guest links with custom URL paths for one event. Each link includes its own random suffix. The readable path alone grants no membership. The full live path opens the standard guest invite flow and follows the same RSVP and waitlist rules.
- A Canadian number with a `+1` prefix is rejected for SMS sign-in, phone lookup, and waitlist texts.
- A host can manually confirm an existing verified Taal account found by exact sign-in email or phone when capacity allows. A lookup that only matches a notification contact address leaves the attendee list and available spots unchanged.
- With one remaining spot and two simultaneous RSVP submissions, one is confirmed and the other is waitlisted. When the confirmed guest cancels, the longest-waiting guest is promoted and can read prior announcements.
- A confirmed guest without a grant can read the board. Once granted permission, they can publish for that event. After revocation, a direct publish request fails even from a page opened before the revocation.
- A host can add editing permission and remove posting permission for the same guest without changing their RSVP. After the change, the guest can edit if confirmed, and a direct publish request using the old page fails.
- The host can grant editing permission to a confirmed attendee. Later loss of confirmation immediately blocks editing.
- A guest who cancels can redeem a live guest link and RSVP again. If the event is full, the guest joins at the end of the existing waitlist.
- When a guest with posting or editing permission cancels, their grants are removed immediately and their published posts, edits, and audit entries are retained. The guest returns with standard attendee access. The host can grant extra permissions again after confirmation.
- After host removal, event invite links fail for that account at that event. Repeated attempts are rate-limited across links and generate no host notification. Only the host can clear the block from the event’s block list.
- After the host clears a block, the guest can redeem a live link and RSVP again with standard guest access.
- After a cancellation or host removal, direct requests for private event details and board content fail. A guest's canceled song requests no longer count toward event totals, and tracks already on Spotify remain on the playlist.
- Creating a pending notification triggers delivery work after the Firestore transaction commits. Retrying an already completed delivery skips that recipient.
- A committed waitlist promotion records an approval text for a guest who signed up by SMS. Pilot SMS delivery is deferred. Firebase sends phone sign-in verification codes.
- When capacity is limited and both kinds are pending, choose RSVP confirmations and attendee-facing event updates before announcement emails.
- An allowlisted host can approve a track and add it to their own Spotify playlist. A confirmed guest can search for tracks using only their Taal sign-in.
- Announcement notifications go to eligible recipients as of publication. The email carries the ordinary event URL and omits private details, announcement text, and invite tokens.
