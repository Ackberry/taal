# Interrupted actions verification

A check of what guests and hosts see, and what is stored, when a song request (#74) or a playlist approval (#85) is interrupted, and when a session ends while either page is open. Refs #112.

**This pass ran locally, not on the test deployment.** There was no test deployment to use. The results below come from the dev server, local emulators, and a simulated Spotify. Results marked "checked separately" also come from a local production build with its local-only restrictions removed. They don't settle #112 on their own. [Still needs the live deployment](#still-needs-the-live-deployment) lists what is left.

| | |
| --- | --- |
| Date | 2026-12-25 (local time) |
| App commit | `0bb21b9` |
| Viewport | 1280×800 CSS pixels |
| Browser | Headless Chrome 159 through Playwright, plain desktop context, locale `en-US` |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. Spotify was simulated: a stub inside the dev server answered catalog search and track lookups, and a local fake answered the host's playlist calls. Nothing reached Spotify. |
| Result | All 25 steps ran, and 22 passed. No interruption stored a duplicate song request or added a duplicate playlist track, and no failure was reported as a success. No private event data was returned to a broken, missing, or wrong session. Separate checks by a second tester confirmed the riskiest steps and the first two findings, and added a third. Approving offline replaces the review page with the browser's offline error page (finding 1). A host whose session ends is sent to the homepage and stays there after signing in again, and the approval error gives no way to sign in (finding 2). When a host's session ends while Spotify is adding a song, Taal reports a sign-in error although the song was added (finding 3). |

## Method

Three scripts ran side by side, one each for the guest, host, and session steps. Each made its own host, guests, and invite-only event through the app's HTTP APIs and phone sign-in on the Auth emulator. Song requests from other guests, the Spotify connection record, and the host's approval were written to Firestore where no API exists. All names, places, and event text are invented.

The guest and host scripts each ran twice, and the host script a third time. The session script ran twice. Every result below, including the first two findings, was the same in every run.

Interruptions were made in the browser:

- **Offline.** Playwright set the whole browser context offline before the button was pressed, and back online afterward.
- **Response lost after the server finished.** Playwright let the request reach the server, waited for its full response, and then reset the connection, so the server had done the work but the page never heard back.
- **Server errors.** Playwright answered the request itself with a 503 or 500, with a JSON body and with a plain HTML body, so the server never saw it.
- **Reload or tab close mid-request.** The guest asked for a song whose track lookup the stub delays by 5 seconds. The host's Spotify fake waited 4 seconds after adding a track. The page was reloaded, or its tab closed, while the request was still running.

The Spotify fake could also add nothing and answer 500, add the track and then answer 500, add nothing and not answer for 12 seconds, add the track and then not answer for 12 seconds, or answer 429. The app gives up on Spotify after 10 seconds.

When Taal can't confirm whether Spotify added a track, it holds the event's approvals for 60 seconds. In steps A4 and A6, the script retried once during the hold and then ended the hold by setting its expiry to the past in Firestore instead of waiting. That shortcut affects only how long the script waited.

Sessions were broken in four ways, matching how the server checks them:

- **Expired:** the session record's expiry was set to the past.
- **Revoked:** the account's refresh tokens were revoked through the Admin SDK.
- **Signed out elsewhere:** the same cookie was sent to `DELETE /api/session` from outside the browser.
- **Tampered:** the end of the cookie was changed.

A missing cookie was also checked. The session steps signed in again through the phone sign-in form on the page, with the code read from the Auth emulator.

After every step, the scripts read Firestore and the Spotify fake directly: the guest's stored requests, the event's pending and approved requests, the playlist contents, and any approval hold. On screen they recorded live regions, headings, buttons, and the URL. For private data, they searched API responses, page HTML, and visible text for five strings that only an authorized viewer should see: the event name, a word from its private description, a word from its announcement, the name another guest entered with a song request, and the street address. Screenshots were taken at each step and read. They and the scripts are not committed.

The console errors were the expected failed requests from the interruptions (offline, connection reset, 409, 429, 500, and 503) and Next.js's message that it fell back to a full page load in step A1. There were no uncaught page errors.

A second tester then checked a sample with their own scripts, on the dev server and on a local production build: G2, G4, A1, A2, A5, A6, A7, A9, and S1 to S6. For A6 they waited out the real 60-second hold. The production build normally refuses the emulators and plain HTTP, so they removed those local-only restrictions in their own copy of the app. Results that come only from those checks are marked "checked separately".

## Results

### Guest song requests

| # | Step | Result |
| --- | --- | --- |
| G1 | Offline, then **Request this song**, then online and **Try again** | Pass. The alert "Couldn’t send your request. Try again." and a **Try again** button appeared. Nothing was stored. **Try again** showed "Request sent to the host" and stored one request. |
| G2 | The server stores the request (201) but the response is lost, then **Try again** | Pass. The page showed the same alert as G1, not a success. One request was stored. **Try again** showed "Already requested", and there was still one. |
| G3 | The server answers 503 with a JSON message, then **Try again** | Pass. The server's message "Song requests are unavailable right now. Try again." was shown with **Try again**. Nothing was stored. The retry stored one. |
| G3b | The server answers 500 with an HTML body | Pass. The generic "Couldn’t send your request. Try again." was shown. Nothing was stored. |
| G4 | Reload while the server is still looking up the song, then request it again | Pass, with a note. After the reload, the page had no request message, and the server stored the request anyway. Requesting the song again showed "Already requested", and one request was stored. See [notes](#notes). |
| G5 | Close the tab while the server is still looking up the song, then open the event again and request it | Pass, as G4. The new tab showed nothing about the request. One was stored, and requesting it again showed "Already requested". |
| G6 | All stored requests after G1 to G5 | Pass. Five songs, one request each. |

### Host approvals

| # | Step | Result |
| --- | --- | --- |
| A1 | Offline, then **Add selected**, then online and **Add selected** again | **Fail.** The page was replaced by Chrome's offline error page, and Taal's message was not shown. Nothing was added, and the song stayed pending. After reloading online, **Add selected** added it once. See finding 1. |
| A2 | Spotify adds the track but Taal's response is lost | Pass. "Couldn’t reach Taal. Check the refreshed list before trying again." was shown, and the refreshed list showed the song in the linked tracklist and no longer pending. One copy was on the playlist. |
| A3 | Taal answers 503 with an HTML body, then **Add selected** again | Pass. Same message as A2. Nothing was added, and the song stayed pending. The retry added it once. |
| A4 | Spotify answers 500 without adding, then a retry during the hold, then a retry after it | Pass. "Taal couldn’t confirm whether Spotify added the songs. They stay pending. Wait 58 seconds before trying again…" The retry during the hold said Taal was still waiting and gave the seconds left. Nothing was added during the hold. After it, the retry added the song once. |
| A5 | Spotify adds the track and then answers 500 | Pass. Taal checked the playlist, found the track, and showed "Added 1 song to “Rooftop Supper Club Mix”." The song was approved, and one copy was on the playlist. |
| A6 | Spotify adds nothing and doesn't answer within 10 seconds, then a retry after the hold | Pass, as A4. |
| A7 | Spotify adds the track and doesn't answer within 10 seconds | Pass, as A5. |
| A8 | Spotify answers 429, then **Add selected** again | Pass. "Spotify is busy right now. Wait a moment and try again." Nothing was added. The retry added the song once. |
| A9 | Reload while Spotify is adding, then **Add selected** on the same song, then look again | Pass. Right after the reload, the track was already on the playlist but the song still showed as pending, because Taal had not yet heard back. **Add selected** on it was refused with "Taal is already adding songs to this event’s playlist. Try again in 118 seconds." Once the add finished, the song was approved, with one copy on the playlist. |
| A10 | Close the tab while Spotify is adding, then open the review page again | Pass. The song showed as approved, with one copy on the playlist. |
| A11 | Playlist contents after A1 to A10 | Pass. Eleven songs, one copy each, after 13 add calls to the Spotify fake. Ten came from A1 to A10, and one was on the playlist from the start. |

### Sessions

| # | Step | Result |
| --- | --- | --- |
| S1 | Fresh requests with a valid, expired, revoked, signed out elsewhere, tampered, and missing cookie | Pass. With a valid cookie, the guest and host got their data, and the tracklist API answered 403 because sharing was off. With every other cookie, the guest's event page answered 200 with "Sign in to view the event" and none of the private strings, the guest APIs (event, announcements, tracklist, search, and song requests) answered 401 `sign_in_required`, the host pages redirected to `/` with 307, and the host APIs (review, requests, and approve) answered 401. No private string appeared in any of these responses. |
| S2 | Guest page open, session expired, revoked, or signed out elsewhere, then **Request this song**, then sign in again | Pass. The request was refused with 401, and the page refreshed to the sign-in form, with no private text on screen. Signing in again returned the guest to the event page with "You’re going.". Nothing was stored for the refused request. |
| S3 | Guest page open, session expired, then sign in as a different account that isn't a guest | Pass. The page became the 404 page, with no private strings in the HTML. |
| S4 | Host review page open, session expired or revoked, then **Add selected** | **Fail**, also after signing out elsewhere or with a tampered cookie (checked separately). "Sign in again to approve song requests." was shown as an alert, and nothing was added. The page kept showing the review list and had no sign-in form or link. See finding 2. |
| S5 | Host review page opened fresh with an expired session, then sign in | **Fail.** The server redirected to `/`, which showed the sign-in form. After signing in, the host stayed on the homepage instead of returning to the review page. See finding 2. |
| S6 | Host review page and its API as a different signed-in account | Pass. The page was the 404 page, and the API answered 404 `event_unavailable`. Neither contained a private string. |
| S7 | The guest's stored requests after S1 to S3 | Pass. Only the one request sent with a valid cookie in S1 was stored. |

## Findings

No duplicate request or playlist track was stored, and no private data reached a broken session.

### 1. Approving offline replaces the review page with the browser's error page

Moderate. Nothing is added and nothing is reported as approved, so the host doesn't lose data. They lose the page and Taal's message, and see Chrome's "No internet" page instead. Going back online and reloading recovers the page.

When the approval request fails with a network error, the review page shows "Couldn’t reach Taal. Check the refreshed list before trying again." and calls `router.refresh()`. While offline, the refresh can't load, so Next.js falls back to a full page load of the same URL, which fails too. The console shows "Failed to fetch RSC payload … Falling back to browser navigation."

This was seen on the dev server in all three host runs, and three out of three times on both the dev server and a production build when checked separately. It happens only if the browser is still offline when the page refreshes. If only the approval request fails, the page, the selection, and Taal's message stay. Approval is the only form in the app that refreshes after a network error. The others show their message without refreshing.

The same refresh fallback can also make a guest lose the event page without pressing anything (checked separately, once on each build). At a scheduled closing time, the countdown refreshes the page. If the guest is offline then, the browser's offline page replaces it.

Steps to reproduce:

1. As a host with a connected playlist, open the review page with a pending song request and select it.
2. Turn off the network, for example with the browser's offline setting.
3. Press **Add selected**.

### 2. A host whose session ends doesn't get back to the page they were on

Minor. Nothing private is shown, and signing in works. The host has to find their way back to the event.

- **Fresh load (S5).** Opening a host page with an expired session redirects to `/`. After signing in there, the host stays on the homepage. The guest event page instead shows sign-in in place and returns the guest to the event.
- **Page already open (S4).** **Add selected** shows "Sign in again to approve song requests." The page keeps showing the review list, with no sign-in form or link. Reloading leads to the fresh-load case.

Steps to reproduce:

1. Sign in as a host and open the review page for an event.
2. End the session, for example by signing out in another tab.
3. Press **Add selected**. Then reload, and sign in on the page you land on.

### 3. A host whose session ends during an approval is told to sign in, although the song was added

Minor. This was checked separately, on both builds. If the session expires or the host signs out elsewhere while Spotify is adding a song, the song reaches the playlist. Taal then shows "Sign in again to approve song requests." and keeps the song pending. Nothing says it may already be on the playlist. After signing in, approving it again reports that it was already there and adds no duplicate.

If the sign-out comes earlier, while Taal is still reading the playlist, Taal still sends the add. If the session is revoked instead, the approval finishes, but the page goes to `/` and the host doesn't see the success message.

Steps to reproduce:

1. As a host with a connected playlist, open the review page, select a pending song, and press **Add selected**.
2. While Spotify is adding the song, sign out in another browser session that uses the same cookie.
3. Compare the message and the pending list with the playlist.

## Notes

These were seen but aren't recorded as findings:

- **The guest can't tell that an interrupted request was saved.** After a reload or a closed tab (G4, G5), the event page doesn't list the guest's own requests, so it doesn't show that the request went through. Requesting the song again says "Already requested" and stores nothing, so no duplicate results.
- **An open page keeps what it already loaded.** When a session ends with the page open (S2, S4), the page's HTML still contains the private data it was first rendered with. That data was already in this browser while the session was valid, and every new load and API request after the session ended was refused.
- **The held approval wait can be longer than the add.** In A9, the refusal gave 118 seconds, the most an add may take, while the add itself finished in about 4 seconds. Once the add finishes, a retry is allowed right away (checked separately).
- **A guest's request survives a session that ends mid-request** (checked separately). The request is saved once and the page shows success with the event details.
- **A guest whose request was refused for sign-in starts over.** After signing in again (S2), the search and the chosen song are gone.

## Still needs the live deployment

- **Real network failures** on phones and laptops: dropped Wi-Fi, mobile data handover, and captive portals. Here the browser's offline mode and Playwright's connection reset stood in for them.
- **The deployed production build**, including how quickly pages refresh after an error. Only a local production build was checked.
- **A redeploy or restart on Railway in the middle of an approval.**
- **Real Spotify**: its real errors, rate limits, and timeouts, and whether a track added after a timeout is found again by the check in A5 and A7.
- **Real session lifetimes**: a session that expires after its full five days, and Firebase revocation on the deployed project.
- **Secure cookies over HTTPS** on the deployment's domain, including the `__Host-` cookie prefix.
- **Google sign-in** when signing in again. Only phone sign-in on the Auth emulator was used. #99 and #100 cover signing in on the pilot domain.
- **Deployment latency and cold starts**, which change how often a reload or tab close lands mid-request.

## Not covered

- **Other actions**, such as RSVP, removing a request, invites, and event editing.
- **Other browsers and phone sizes.**
- **Loading states**, which [docs/loading-states-verification.md](loading-states-verification.md) covers.
