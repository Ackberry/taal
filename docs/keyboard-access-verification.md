# Keyboard access verification

A keyboard-only review of the first event flow: invite redemption (#12), RSVP (#13), guest song search and requests (#72, #74), and the host's request review and playlist approval (#81, #84). Refs #110.

| | |
| --- | --- |
| Date | 2026-12-24 (local time) |
| App commit | `7a5abe8` |
| Viewports | 1280×800 CSS pixels, and 320×200, which is the same window at 400% zoom |
| Browser | Headless Chrome 159 through Playwright, plain desktop context, locale `en-US` |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. Spotify was simulated: a stub inside the dev server answered catalog search and track lookups, and a local fake answered the host's playlist calls. Nothing reached Spotify. |
| Result | All 24 steps ran at both sizes, and every action in them was done with the keyboard alone. Six steps failed at both sizes, for four reasons: cancelling an RSVP and closed requests leave focus nowhere and announce nothing (findings 1 and 2), some errors aren't tied to their field (finding 3), and the review page's disclosures are named only by a count (finding 4). No action was blocked and there was no keyboard trap. |

Emulated checks read Chrome's accessibility tree. They show what a screen reader is given, not what it says. VoiceOver, NVDA, JAWS, and TalkBack were not used.

## Method

Each size ran two scripts, one for the guest path and one for the host path, each with its own host, guest, and event. Setup used the app's HTTP APIs, except for the parts with no API: host approval, the Spotify connection record, and five song requests from other guests, which were written to Firestore. All names are invented.

In the browser, every action used key presses only: Tab, Shift+Tab, Enter, Space, the arrow keys, Escape, and typed text. The scripts never clicked, tapped, or moved focus or filled a field directly. Pages were opened by URL, as if typed into the address bar. The guest chose search results with the arrow keys and Space, including the Arabic result and the result whose title has no spaces.

On each page, the script pressed Tab from the top until focus left the page, then Shift+Tab back. At every stop it recorded:

- the role, name, description, and states (checked, expanded, invalid, required, disabled) of the focused element, from Chrome's accessibility tree through the DevTools protocol
- whether the element matches `:focus-visible` and has a computed outline or box shadow
- whether the pixels around the element change when focus moves on, comparing a screenshot taken while focused with one taken after the next Tab
- whether the indicator is inside the viewport, clipped by an ancestor's overflow, or covered by another element at its center
- whether the next stop sits above the previous one or to its left on the same row (tab order against reading order)
- whether Shift+Tab visits the same stops in reverse, and whether focus repeats on one element (a trap)

After each action it recorded where focus went, whether it fell back to the page body, and the text of every `role="alert"`, `role="status"`, and `aria-live` region. For each error it also recorded the field's `aria-invalid` and `aria-describedby`.

Two kinds of tool artifact were separated from real problems:

- Chrome gives a date and time field one Tab stop per segment plus one for the picker button, all on the same element. The script counted these as one stop instead of a trap. The picker button doesn't match `:focus-visible` on the input. Screenshots show Chrome's own focus ring on the button instead.
- The arrow keys didn't change the closed playlist `<select>` in headless Chrome on macOS, where they open the native list. Typing the start of a playlist name selected it. Native pop-up lists and the date picker are not drawn in headless mode, so they weren't used.

Each failure was confirmed a second way: at the other size, and by one more Tab that showed where the browser continued from. Screenshots were taken at every action and at every stop whose indicator touched the viewport edge, and they were read. They and the scripts are not committed. Console errors and uncaught page errors were collected. The only console errors were the expected failed requests (404, 409, 429, and 503) from the error steps, and there were no uncaught errors.

## Results

Unless a row says otherwise, the result was the same at both sizes.

| # | Step | Result |
| --- | --- | --- |
| K1 | Sign-in page, signed out: walk, then a short phone number | **Fail: error not tied to the field.** Three stops in visual order: **Continue with Google**, **U.S. phone number** (required), **Get a code by text**. Enter with "555" announced "Enter a valid U.S. phone number." in an alert and kept focus in the field, but the field has no `aria-invalid` or `aria-describedby`. At 320×200 the error was below the visible area. See finding 3. |
| K2 | Invite page, signed out | Pass. Same three stops as K1. |
| K3 | Invite link with a malformed token, signed in | Pass for keyboard access. The generic 404 page has nothing to focus. A clearer page is #8. |
| K4 | Invite redeems to the event page | Pass. The page loads with focus at the top, and **RSVP** is the only stop. "You haven't RSVPed yet." is a status. |
| K5 | RSVP, then Cancel RSVP: Escape, Keep RSVP, Yes, cancel RSVP | **Fail after cancelling.** RSVP moved focus to the "You're going." status, with a visible ring. **Cancel RSVP** moved focus to **Keep RSVP** and showed the warning as a status. Escape did nothing: the choice is inline, not a dialog, and **Keep RSVP** returned focus to **Cancel RSVP**. **Yes, cancel RSVP** left the guest on the generic 404 page with focus on the body and nothing announced. Opening the invite again and pressing **RSVP** worked. See finding 1. |
| K6 | Event page after RSVP | Pass. Stops: **Cancel RSVP**, the search field (named "Song title, artist, or Spotify link", with the paste hint as its description), **Search**. |
| K7 | Search, choose a result, blank name, request | Pass. Enter searched, focus stayed in the field, and "9 songs found for “night walk”." was announced as a status. Tab entered the results on the first radio, Space checked it, and the arrow keys moved and checked the Japanese and then the Arabic result. Each radio's name is the title, artists, album, and length. Enter with a blank name kept focus on the field, set `aria-invalid="true"`, and linked the alert "Enter your first name or a nickname." through `aria-describedby`. Sending moved focus to the "Request sent to the host" region. Its heading is on screen, and the rest runs below the visible area. |
| K7w | Event page after the request | Pass. Seven stops in visual order. Only the checked radio is a Tab stop, as expected for a radio group. |
| K8 | Result with a 120-character title and no spaces | Pass. Chosen with the arrow keys and sent with Enter. The page width is #158. |
| K9 | Search errors: query over 100 characters, Spotify failure and **Try again**, no results, Escape | **Fail: errors not tied to the field.** Each message was announced (an alert for the long query and the failure, a status for no results) and focus stayed in the field. **Try again** returned focus to the field. The field never gets `aria-invalid`, and its `aria-describedby` points only at the hint. At 320×200 the long-query error was partly below the visible area. Escape cleared the field (Chrome's behavior for search fields). See finding 3. |
| K10 | Pasted track link, then request | Pass. "Found … from your Spotify link. It's selected." was announced, focus stayed in the field, and the request was sent. |
| K11 | Requests close while the form is open, then Enter | **Fail: focus lost, nothing announced.** The server refused the request (409), and the form was replaced with "Song requests are closed." Focus fell to the body and no alert or status had text. One more Tab left the page instead of reaching a control. See finding 2. |
| K12 | Closed requests | Pass. "Song requests are closed." is plain text. **Cancel RSVP** is the only stop. |
| H1 | Host events page | Pass. 18 stops in visual order. Event links include the event name, for example "Edit details for Rooftop Supper Club". |
| H2 | Spotify playlist: choose, **Save playlist**, **Refresh tracklist**, **Reload playlists** | Pass. Typing selected the playlist. Each button kept focus and announced its result as a status ("Playlist saved and tracklist synced.", "Tracklist refreshed.", "Playlists reloaded."). Chrome reports the empty required `<select>` as invalid on first focus, before anything is saved. Note only. |
| H3 | Song request settings: a past closing time, a future time, **Remove closing time** | Pass. The past time announced "Choose a closing date and time in the future." in an alert, set `aria-invalid="true"` on the field, and linked the message through `aria-describedby`. Focus stayed on **Save closing time**. The future time saved with a status. **Remove closing time** moved focus to the time field. |
| H4 | Review page: walk with disclosures closed, open one, remove a request | **Fail: disclosures named only by a count.** Eleven stops in visual order, none inside closed disclosures. Enter and Space opened and closed a disclosure, and Chrome reported its expanded state. Its name is just "2 requests". **Remove request from Jordan Sample for Second Sample Song** removed the request, moved focus to the **Pending tracks** heading, and announced "Song request removed.". See finding 4. |
| H5 | **Add selected** fails (Spotify busy) | Pass. Space checked the box. Enter on **Add selected** kept focus on the button and announced "Spotify is busy right now. Wait a moment and try again." in an alert. |
| H6 | **Add selected** unconfirmed, then retried during the wait | Pass. Both messages were alerts, and focus stayed on the button. |
| H7 | **Add selected** succeeds | Pass. Focus moved to the **Linked tracklist** heading and "Added 1 song to “Rooftop Supper Club Mix”." was announced. |
| H8 | **Add selected** with a song already on the playlist | Pass, as H7, with "1 song was already on the playlist." |
| H9 | Review page after the adds | **Fail**, from finding 4. The linked tracklist's disclosures are also named "1 request". |
| H10 | Close song requests | Pass. Focus stayed on the button, now **Reopen song requests**, and "Song requests closed." was announced. |
| H11 | Guest sees the shared tracklist | Pass. Stops: **Cancel RSVP** and **Open Rooftop Supper Club Mix**. |

Across the 192 Tab stops in the walks, every focused element matched `:focus-visible` and drew the app's 3 px outline, and none was clipped by an ancestor or covered. The pixel comparison confirmed the change on 170 stops. On the other 22 (2 at 1280×800 and 20 at 320×200), the next Tab scrolled the element off screen before the second screenshot. Tab order matched reading order on every page, Shift+Tab visited the same stops in reverse, and focus never stuck.

Two notes that aren't findings:

- When Tab scrolls a control to the bottom edge, Chrome scrolls just far enough to show the control, so up to 6 px of the outline below it falls outside the viewport. The control and the rest of the ring stay visible.
- At 320×200 an error under a field can sit below the visible area while focus stays in the field (K1, K7, K9). Screen readers still hear the alert. Search results below the visible area are #159.

## Findings

No action was blocked. Severity is from the point of view of a keyboard or screen reader user.

### 1. Cancelling an RSVP lands on a 404 page with nothing announced

Not blocking. After **Yes, cancel RSVP**, the refresh finds that the guest no longer has access and shows the generic "This page could not be found." page. Focus is on the body, no status says the RSVP was cancelled, and the page has nothing to focus. A sighted guest sees a 404 page right after confirming. A screen reader user hears nothing at all. Opening the invite again works.

Steps to reproduce:

1. As a confirmed guest, open the event page and press Tab to **Cancel RSVP**, then Enter.
2. Press Enter on **Yes, cancel RSVP**.
3. Check `document.activeElement` and the page's live regions.

Related: #8 asks for a custom 404 page for unavailable links.

### 2. Focus is lost and nothing is announced when requests close while the form is open

Not blocking. If the host closes requests after the guest has chosen a song, pressing Enter in the name field gets a 409 response. The form refreshes the page, and the request section is replaced with "Song requests are closed." That text isn't a live region, the error message is removed with the form, and focus falls to the body. The next Tab leaves the page. The guest has to find out what happened by reading the page from the top.

Steps to reproduce:

1. As a confirmed guest, search, choose a song, and type a name.
2. As the host, close song requests.
3. As the guest, press Enter in the name field.
4. Check `document.activeElement` and the page's live regions, then press Tab once.

### 3. Some errors aren't tied to their field

Minor. The phone number error on the sign-in page and the search errors on the event page are announced through `role="alert"`, and focus stays in the field. But the field never gets `aria-invalid`, and its `aria-describedby` doesn't include the message. A screen reader user who moves away and comes back hears no error on the field. By reading the code, the playlist picker's error on `/host/events/{eventId}/spotify-playlist` works the same way, but that error wasn't triggered here. The name field and the closing time field already link their errors.

Steps to reproduce:

1. On the sign-in page, press Tab to **U.S. phone number**, type 555, and press Enter.
2. Or, on the event page, type 101 characters in the search field and press Enter.
3. Check the field's `aria-invalid` and `aria-describedby`.

### 4. Review page disclosures are named only by a count

Minor. Each song's submissions are inside a disclosure whose name is "1 request" or "2 requests". Moving with Tab, a screen reader user hears "1 request, collapsed" several times without the song. The song's checkbox or link comes just before, so the context is there when reading in order, but not when moving between controls.

Steps to reproduce:

1. As the owner, open the review page with pending requests for several songs.
2. Press Tab through the pending tracks and the linked tracklist, and note each disclosure's name.

## Not covered

- **Real screen readers.** Only Chrome's accessibility tree was read. Announcements and their timing in VoiceOver, NVDA, JAWS, and TalkBack were not checked.
- **Other browsers.** Firefox and Safari handle focus, `:focus-visible`, and date fields differently. Safari doesn't Tab to links by default.
- **Browser zoom.** The 320×200 pass used a small viewport, not the zoom setting. Windows high contrast and forced colors weren't checked.
- **Native pop-ups.** The playlist list and the date picker were not opened.
- **Real sign-in.** The browser received an emulator session cookie. The Google and SMS sign-in flows past the phone number check were not used, and **Continue with Google** was not pressed.
- **Real Spotify.** Search, lookups, and playlist calls went to local fakes.
- **Other pages**, such as event creation, invites, guests, details, schedule, images, tracklist sharing, the announcement form, and the contact email prompt. Event creation was walked on the host events page but not submitted.
- **Loading states**, which [docs/loading-states-verification.md](loading-states-verification.md) covers.
