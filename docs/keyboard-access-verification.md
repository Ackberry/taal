# Keyboard access verification

A keyboard-only review of the first event flow: invite redemption (#12), RSVP (#13), guest song search and requests (#72, #74), and the host's request review and playlist approval (#81, #84, #85). Refs #110.

| | |
| --- | --- |
| Date | 2026-12-24 (local time) |
| App commit | `5674a7d` |
| Viewports | 1280×800 CSS pixels, and 320×200, which is the same window at 400% zoom |
| Browser | Headless Chrome 159 through Playwright, plain desktop context, locale `en-US` |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. Spotify was simulated: a stub inside the dev server answered catalog search and track lookups, and a local fake answered the host's playlist calls. Nothing reached Spotify. |
| Result | All 29 steps ran at both sizes, and every action in them was done with the keyboard alone. Eleven steps failed at both sizes. After canceling an RSVP, after requests close, and while some buttons are working, the app loses keyboard focus and doesn't clearly announce the outcome (findings 1, 2, and 5). Some field errors aren't tied to their field (finding 3), and some review page controls share names (findings 4 and 7). Separately, most pages have the same title (finding 6). No action was blocked and there was no keyboard trap. |

These checks read Chrome's accessibility tree and its live regions. They show what assistive technology is given, not what a screen reader says. VoiceOver, NVDA, JAWS, and TalkBack were not used.

## Method

Each size ran two scripts, one for the guest path and one for the host path, each with its own host, guest, and event. The main event was invite-only. Two more guest events were made for single steps: a listed event for K5L and an event with a closing time for K11b. Setup used the app's HTTP APIs, except for the parts with no API: host approval, the listed flag, the Spotify connection record, the invite attempt counter for K3b, and seven song requests from other guests, which were written to Firestore. All names are invented.

In the browser, every action used key presses only: Tab, Shift+Tab, Enter, Space, the arrow keys, Escape, and typed text. The scripts never clicked, tapped, or moved focus or filled a field directly. Pages were opened by URL, as if typed into the address bar. The guest chose search results with the arrow keys and Space, including the Arabic result and the result whose title has no spaces.

On each page, the script pressed Tab from the top until focus left the page, then Shift+Tab back. At every stop it recorded:

- the role, name, description, and states (checked, expanded, invalid, required, disabled) of the focused element, from Chrome's accessibility tree through the DevTools protocol
- whether the element matches `:focus-visible` and has a computed outline or box shadow
- whether the pixels around the element change when focus moves on, comparing a screenshot taken while focused with one taken after the next Tab
- whether the indicator is inside the viewport, clipped by an ancestor's overflow, or covered by another element at its center
- whether the next stop sits above the previous one or to its left on the same row (tab order against reading order)
- whether Shift+Tab visits the same stops in reverse, and whether focus repeats on one element (a trap)

Live regions were read with a script added to every page before it loaded. A `MutationObserver` logged each text change in a `role="alert"`, `role="status"`, or `aria-live` region, including Next.js's route announcer inside its shadow root, and noted when a region was removed from the page. Focus was polled every 15 ms. Each action reset the log, so the results below give the order and timing of announcements and focus changes, not only the settled state. After each action the script also recorded the page title and, for each error, the field's `aria-invalid` and `aria-describedby`.

Two kinds of tool artifact were separated from real problems:

- Chrome gives a date and time field one Tab stop per segment plus one for the picker button, all on the same element. The script counted these as one stop instead of a trap. The picker button doesn't match `:focus-visible` on the input. Screenshots show Chrome's own focus ring on the button instead.
- The arrow keys didn't change the closed playlist `<select>` in headless Chrome on macOS, where they open the native list. Typing the start of a playlist name selected it. Native pop-up lists and the date picker are not drawn in headless mode, so they weren't used.

Every failure appeared at both sizes. Where focus fell to the page body, one more Tab showed where the browser continued from (K1b, K3b, K5, K5L, K11, K11b, H12). Screenshots were taken at every action and at every stop whose indicator touched the viewport edge, and they were read. They and the scripts are not committed.

Console errors and uncaught page errors were collected. The console errors were the expected failed requests from the error steps (400, 404, 409, 429, and 503) and a 501 from the Auth emulator during phone sign-in. There were no uncaught errors.

Some results were checked separately by a second tester with their own keyboard-only scripts on the same setup, and are marked that way below.

## Results

Unless a row says otherwise, the result was the same at both sizes.

| # | Step | Result |
| --- | --- | --- |
| K1 | Sign-in page: walk, a short phone number, then a valid one sent from **Get a code by text** | **Fail.** Three stops in visual order. Enter with "555" announced "Enter a valid U.S. phone number." in an alert and kept focus in the field, but the field has no `aria-invalid` or `aria-describedby` (finding 3). Enter on **Get a code by text** dropped focus to the body for about 0.5 s until the code field appeared (finding 5). |
| K1b | Sign-in: the code can't be sent, Enter on **Get a code by text** | **Fail.** Focus fell to the body and stayed there. "We couldn't send a text. Check your number and try again." was an alert. The next Tab left the page. See finding 5. |
| K2 | Invite page, signed out | Pass. Same three stops as K1. |
| K3 | Invite link with a malformed token, signed in | Pass for keyboard access. The generic 404 page has nothing to focus. |
| K3b | Invite attempt limit, then **Try again** | **Fail.** "Too many attempts. Try again later." was an alert. **Try again** removes itself while it works, so focus fell to the body and the next Tab went back to **Try again**. See finding 5. |
| K4 | Invite redeems to the event page | Pass. Focus starts at the top, and **RSVP** is the only stop. |
| K5 | Invite-only event: RSVP, then Cancel RSVP with Escape, **Keep RSVP**, and **Yes, cancel RSVP** | **Fail after canceling.** RSVP moved focus to the "You're going." status. **Cancel RSVP** moved focus to **Keep RSVP** and showed the warning as a status. Escape did nothing: the choice is inline, not a dialog, and **Keep RSVP** returned focus to **Cancel RSVP**. **Yes, cancel RSVP** loses focus. See finding 1. |
| K5L | Listed event: **Yes, cancel RSVP** | **Fail**, as K5, on the locked preview. See finding 1. |
| K6 | Event page after RSVP | Pass. Stops: **Cancel RSVP**, the search field (named "Song title, artist, or Spotify link", with the paste hint as its description), **Search**. |
| K7 | Search, choose a result, blank name, request | Pass. Enter searched, focus stayed in the field, and the status went from "Searching for “night walk”…" to "9 songs found for “night walk”.". Tab entered the results on the first radio, Space checked it, and the arrow keys moved and checked the Japanese and then the Arabic result. Each radio's name is the title, artists, album, and length. Enter with a blank name kept focus on the field, set `aria-invalid="true"`, and linked the alert "Enter your first name or a nickname." through `aria-describedby`. Sending moved focus to the "Request sent to the host" region. Its heading is on screen, and the rest runs below the visible area. |
| K7w | Event page after the request | Pass. Seven stops in visual order. Only the checked radio is a Tab stop, as expected for a radio group. |
| K8 | Result with a 120-character title and no spaces | Pass. Chosen with the arrow keys and sent with Enter. The page width is #158. |
| K9 | Search errors: query over 100 characters, Spotify failure and **Try again**, no results, Escape | **Fail for the long query.** "Enter a song title or artist of up to 100 characters." was an alert and focus stayed in the field, but the field has no `aria-invalid` and its `aria-describedby` points only at the hint (finding 3). The Spotify failure and "no results" are not about the field's value, and they correctly leave it valid: the failure was an alert, and **Try again** returned focus to the field. "No results" was a status. Escape cleared the field (Chrome's behavior for search fields). |
| K10 | Pasted track link, then request | Pass. "Found … from your Spotify link. It's selected." was a status, focus stayed in the field, and the request was sent. |
| K11 | Host closes requests while the form is open, then Enter | **Fail.** Loses focus. See finding 2. |
| K11b | A scheduled closing time passes while the guest types a name | **Fail.** See finding 2. |
| K12 | Closed requests | Pass. "Song requests are closed." is plain text. **Cancel RSVP** is the only stop. |
| H1 | Host events page | Pass. 18 stops in visual order. Event links include the event name, for example "Edit details for Rooftop Supper Club". |
| H2 | Spotify playlist: choose, **Save playlist**, **Refresh tracklist**, **Reload playlists** | Pass. Typing selected the playlist. Each button kept focus while it showed its working label, then announced its result as a status ("Playlist saved and tracklist synced.", "Tracklist refreshed.", "Playlists reloaded."). Chrome reports the empty required `<select>` as invalid on first focus, before anything is saved. Note only. |
| H3 | Song request settings: a past closing time, a future time, **Remove closing time** | Pass. The past time gave the alert "Choose a closing date and time in the future.", set `aria-invalid="true"` on the field, and linked the message through `aria-describedby`. Focus stayed on **Save closing time**. The future time saved with a status. **Remove closing time** moved focus to the time field. |
| H4 | Review page: walk with disclosures closed, open some, remove a request | **Fail.** Eleven stops in visual order, none inside closed disclosures. Enter and Space opened and closed a disclosure, and Chrome reported its expanded state. Disclosures are named only by a count (finding 4), and two guests both named Sam who requested the same song give two buttons named "Remove request from Sam for Fourth Sample Song" (finding 7). Removing a request moved focus to the **Pending tracks** heading and "Song request removed." was a status. |
| H5 | **Add selected** fails (Spotify busy) | Pass. Space checked the box. **Add selected** kept focus while it showed "Adding…", then the alert "Spotify is busy right now. Wait a moment and try again." appeared. |
| H6 | **Add selected**: Spotify answers 500 after adding the song | Pass. The app found the song on the playlist, moved focus to the **Linked tracklist** heading, and announced "Added 1 song to “Rooftop Supper Club Mix”." |
| H7 | **Add selected** succeeds | Pass, as H6. |
| H8 | **Add selected** with a song already on the playlist | Pass, as H6, with "1 song was already on the playlist." |
| H9 | Review page after the adds | **Fail**, from finding 4. The linked tracklist's disclosures are also named "1 request". |
| H10 | Close song requests | Pass. Focus stayed on the button, now **Reopen song requests**, and "Song requests closed." was a status. |
| H11 | Guest sees the shared tracklist | Pass. Stops: **Cancel RSVP** and **Open Rooftop Supper Club Mix**. |
| H12 | Spotify disconnects, then **Reload playlists** | **Fail.** The alert "Connect or reconnect Spotify to manage this playlist." appeared, the button was removed, and focus fell to the body. The next Tab reached **Manage Spotify connection**. See finding 5. |

The page walks made 98 Tab stops at each size, 196 in all. Some controls count more than once because their page was walked again after a change. Every focused element matched `:focus-visible` and drew the app's 3 px outline, and none was clipped by an ancestor or covered. The pixel comparison confirmed the change on 174 stops. On the other 22 (2 at 1280×800 and 20 at 320×200), the next Tab scrolled the element off screen before the second screenshot. Tab order matched reading order on every page, Shift+Tab visited the same stops in reverse, and focus never stuck.

Two notes that aren't findings:

- When Tab scrolls a control to the bottom edge, Chrome scrolls just far enough to show the control, so up to 6 px of the outline below it falls outside the viewport. The control and the rest of the ring stay visible.
- At 320×200 an error under a field can sit below the visible area while focus stays in the field (K1, K7, K9). The error is still exposed as an alert. Search results below the visible area are #159.

## Findings

No action was blocked.

### 1. Canceling an RSVP loses focus and never confirms the cancellation

Fixed after this review in [#165](https://github.com/Ackberry/taal/issues/165). The rest of this finding describes the reviewed commit.

Moderate. Losing access after canceling is intended: [rules.md](../rules.md) revokes member access at once, and [mvp-architecture.md](../mvp-architecture.md) gives a canceled guest only the preview of a listed event. The fault is that nothing confirms the cancellation.

After **Yes, cancel RSVP**, the status changes to "Canceling your RSVP…", then the page refreshes and the RSVP section is removed with it, 0.1 to 0.15 s later on the dev server. Focus falls to the body.

- **Invite-only event (K5).** The page becomes the generic 404 page. The route announcer's only text is "404: This page could not be found.". The page has nothing to focus, and the next Tab leaves it.
- **Listed event (K5L).** The page becomes the locked preview. Nothing is announced after "Canceling your RSVP…", and the next Tab reaches the host's profile link.

The same happens for a waitlisted guest on both kinds of event (checked separately). #8 and PR #55 restyle the 404 page but don't confirm the cancellation or place focus.

Steps to reproduce:

1. As a confirmed guest, open the event page and press Tab to **Cancel RSVP**, then Enter.
2. Press Enter on **Yes, cancel RSVP**.
3. Log live region changes and `document.activeElement`, then press Tab once.

### 2. Focus is lost and the outcome disappears when requests close while the form is open

Fixed after this review in [#166](https://github.com/Ackberry/taal/issues/166). The rest of this finding describes the reviewed commit.

Moderate. Two ways:

- **The host closes requests (K11).** The guest presses Enter in the name field and the server refuses with 409. The alert "Song requests are closed for this event." appears, then the page refreshes and removes it with the form about 0.1 to 0.15 s later on the dev server. The only text left in a live region is the "You're going." status. "Song requests are closed." is plain text. Focus falls to the body, and the next Tab leaves the page.
- **A scheduled closing time passes (K11b).** While the guest is typing a name, the form disappears. Focus falls to the body and nothing new is announced: the section and its status are removed. The next Tab leaves the page.

Steps to reproduce:

1. As a confirmed guest, paste a track link and press Enter, then Tab to the name field.
2. Either have the host close requests and press Enter, or set a closing time 15 seconds away and keep typing until it passes.
3. Log live region changes and `document.activeElement`, then press Tab once.

### 3. Errors about a field's value aren't tied to the field

Minor. These errors are announced through `role="alert"` and focus stays in place, but the field never gets `aria-invalid` and its `aria-describedby` doesn't include the message:

- the phone number on the sign-in page (K1)
- the search text: too long (K9), and empty or a link that isn't a Spotify track link (checked separately)
- the playlist picker when the chosen playlist is no longer available, "This playlist is unavailable. Choose another playlist you own." (checked separately)

The verification code field has the same gap in the source, but wasn't tested. Service failures such as a Spotify outage and "no results" should not mark the field invalid, and they don't. The name field and the closing time field already link their errors.

Steps to reproduce:

1. On the sign-in page, press Tab to **U.S. phone number**, type 555, and press Enter.
2. Or, on the event page, type 101 characters in the search field and press Enter.
3. Check the field's `aria-invalid` and `aria-describedby`.

### 4. Review page disclosures are named only by a count

Minor. Each song's submissions are inside a disclosure whose accessible name is "1 request" or "2 requests", without the song. In the review page's accessibility tree, several disclosures share the name "1 request". The song's checkbox or link comes just before each one in reading order.

Steps to reproduce:

1. As the owner, open the review page with pending requests for several songs.
2. Press Tab through the pending tracks and the linked tracklist, and note each disclosure's name.

### 5. Buttons that disable or remove themselves while working drop focus

Moderate. Each of these buttons is disabled or removed while it works, and focus falls to the body:

- **Get a code by text**, pressed with Enter (K1). Focus comes back to the code field about 0.5 s later when sending works, and stays on the body when it fails (K1b). The next Tab then leaves the page.
- **Try again** on the invite page at the attempt limit (K3b).
- **Reload playlists** after Spotify disconnects (H12).
- **Continue with Google** when sign-in fails (checked separately).

Other buttons on these paths, such as **Save playlist** and **Add selected**, use `aria-disabled` and keep focus.

Steps to reproduce:

1. On the sign-in page, type a valid U.S. number, press Tab to **Get a code by text**, and press Enter.
2. Or open an invite after the account has reached the attempt limit, press Tab to **Try again**, and press Enter.
3. Watch `document.activeElement` while the request runs.

### 6. Most pages are titled "Taal"

Moderate (WCAG 2.4.2 Page Titled). These are the titles of every page on these paths:

| Page | Title |
| --- | --- |
| Sign-in (`/`) | Taal |
| Invite (`/invite/{segment}`) | Guest invite \| Taal |
| Event (`/events/{eventId}`), including the locked preview | Taal |
| Generic 404 page | 404: This page could not be found. |
| Host events (`/host/events`) | Taal |
| Spotify playlist (`/host/events/{eventId}/spotify-playlist`) | Taal |
| Song request settings (`/host/events/{eventId}/song-requests`) | Taal |
| Review song requests (`/host/events/{eventId}/song-requests/review`) | Taal |

Steps to reproduce: open each page and read `document.title`.

### 7. Two guests with the same name give identical remove buttons

Minor. When two guests who both entered "Sam" request the same song, the review page has two buttons named "Remove request from Sam for Fourth Sample Song". Nothing in either name tells them apart.

Steps to reproduce:

1. Store two requests for one song from different accounts with the same requester name.
2. As the owner, open that song's disclosure on the review page and compare the **Remove request** button names.

## Not covered

- **Real screen readers.** Only Chrome's accessibility tree and live regions were read.
- **Other browsers.** Firefox and Safari handle focus, `:focus-visible`, and date fields differently. Safari doesn't Tab to links by default.
- **Browser zoom.** The 320×200 pass used a small viewport, not the zoom setting. Windows high contrast and forced colors weren't checked.
- **Native pop-ups.** The playlist list and the date picker were not opened.
- **Real sign-in.** The browser received an emulator session cookie. Sending a code used the Auth emulator, and a code was never entered. Google sign-in, including a real failure, was not used; the **Continue with Google** failure above was simulated.
- **Real Spotify.** Search, lookups, and playlist calls went to local fakes.
- **Production timing.** Timings are from the dev server. A production build may refresh faster or slower, which changes how long messages stay before they are removed.
- **Other pages**, such as event creation, invites, guests, details, schedule, images, tracklist sharing, the announcement form, and the contact email prompt. Event creation was walked on the host events page but not submitted.
- **Loading states**, which [docs/loading-states-verification.md](loading-states-verification.md) covers.
