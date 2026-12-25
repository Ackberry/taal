# Narrow screen verification

A combined phone-sized review of the guest song request path and the host approval path from #74 and #84. Refs #109.

| | |
| --- | --- |
| Date | 2026-12-24 (local time) |
| App commit | `05bd8d4` (branch for #84, before merge) |
| Viewports | 320×568, 360×640, 390×844, and 430×932 CSS pixels, plus a 300 px tall viewport for the on-screen keyboard case |
| Browser | Headless Chrome through Playwright with mobile emulation (`isMobile`, `hasTouch`, device pixel ratio 2) |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. Spotify was simulated: a stub inside the dev server answered catalog search and track lookups, and a local fake answered the host's playlist calls. Nothing reached Spotify. |
| Result | All 28 steps ran at every viewport. Five failed because the page became wider than the screen, in four places: the selected song panel and the search status line on the event page, the host request list, and the guest tracklist (findings 1 to 3). No action was blocked. Two smaller problems are findings 4 and 5. |

Emulated Chromium is not a real phone. It does not reproduce Safari's page zoom on focus, the real on-screen keyboard, safe areas, or how a phone zooms out a page that is wider than the screen.

## Method

Each viewport ran one script with its own host, guest, and event, so three viewports could run in parallel. Setup used the app's HTTP APIs, except for the parts with no API: host approval, the Spotify connection record, and six song requests from other guests, which were written to Firestore. The guest and host then used the pages in the browser with taps.

The content was chosen to be hard to lay out. All names are invented.

- An event name of 120 characters with no spaces (the limit) and a host display name of 115 characters.
- A venue of 300 characters that is one long URL, a description with long unbroken words, and an announcement with an unbroken word of over 200 characters and a line of Japanese and Arabic text.
- Search results with a very long title, artist, and album; a 120-character title with no spaces; and Japanese, Arabic, Hindi, and Russian titles with emoji.
- A 100-character search query with no spaces (the limit), a query over the limit, and a pasted track link with a share parameter.
- Requester names of 40 characters with no spaces (the limit), with spaces, and in Japanese and Arabic.
- A playlist name of about 100 characters.

At each step the script recorded:

- `documentElement.scrollWidth` against `clientWidth`, and the outermost elements past either edge.
- Text that is cut off by `overflow: hidden` or an ellipsis.
- Every visible link, button, field, and disclosure: its size against 24×24 CSS px (WCAG 2.2 target size, AA), including the spacing exception, and how many are under 44 px.
- Fields whose computed font size is under 16 px, which makes iOS Safari zoom the page on focus.
- Whether the step's main action and its result message are on screen, and whether `elementFromPoint` at an action's center hits it.

Controls that are not rendered, such as those inside a closed disclosure, were left out. When emulation widens the layout viewport, Playwright's tap ignores the sideways scroll offset and can miss a control that a real tap reaches, so the request on the widest page was also sent with Enter.

Screenshots of every step were taken and read. They and the scripts are not committed.

## Results

"Wide" means the page was wider than the viewport, so it scrolls sideways. Unless a row says otherwise, the result was the same at all four sizes.

| # | Step | Result |
| --- | --- | --- |
| G1 | Sign-in page, signed out | Pass. Fits. Both sign-in buttons and the phone field are 44 px tall and on screen. |
| G2 | Invite page, signed out | Pass. Fits. |
| G2b | Phone field focused at 300 px height | Pass. The field stays visible. **Get a code** sits just below the visible area (top at 300 px), so the guest scrolls or uses the keyboard's Go key. Note only. |
| G3 | Signed-in invite redeems to the event page | Pass. The 120-character name wraps. |
| G4 | RSVP | Pass. The status changes to "You're going." |
| G5 | Search with a 100-character query that has no spaces | **Fail: wide (about 857 px).** The status line repeats the query and doesn't wrap. See finding 1. |
| G5a | Results showing a 120-character title that has no spaces | Pass. Titles, artists, and albums wrap inside the result cards. |
| G5b | Query over 100 characters | Pass. The error appears below the field. At 360 and 390 it appeared just below the visible area. See finding 4. |
| G5c | Spotify search failure | Pass, same as G5b. **Try again** was below the visible area at 320, 360, and 390. |
| G6 | Pasted track link with a long title | Pass. The song is selected. The name field started 811, 741, 706, and 524 px below the visible area at 320, 360, 390, and 430. See finding 4. |
| G6b | Name field focused at 300 px height | Pass. The field and **Request this song** are both visible. |
| G7 | Blank name | Pass. The error is on screen next to the field. |
| G8 | Request with a 40-character name with no spaces | Pass. The confirmation is on screen and wraps. |
| G9 | Arabic result requested | Pass. The text runs right to left inside its card. |
| G9b | Result with a 120-character title and no spaces selected | **Fail: wide (about 916 px).** The selected song panel doesn't wrap, and **Request this song** sits at x 750 to 916. Enter in the name field sent the request. See finding 1. |
| H1 | Host events page | Pass. Fits. |
| H2 | Song request settings | **Fail: wide (about 971 px).** The request list doesn't wrap a title with no spaces. See finding 2. The buttons and closing time field still worked (H11). |
| H3 | Spotify playlist selection | Pass. Choosing, saving, and refreshing the long-named playlist worked. |
| H4 | Review page with every submission expanded | Pass. Fits, including the title with no spaces. |
| H5 | Remove a request | Pass. The tap reached the button. "Song request removed." was off screen above the viewport at 430. See finding 5. |
| H6 | **Add selected** fails (Spotify busy) | Pass. The error appears next to the button, on screen. |
| H7 | **Add selected** unconfirmed, then retried during the wait | Pass. Both messages appear next to the button, on screen. |
| H8 | **Add selected** succeeds with long titles | Pass. Focus moves to **Linked tracklist** and the result is below it, on screen. |
| H9 | **Add selected** with a song already on the playlist | Pass, as H8. |
| H10 | Linked tracklist | Pass. Fits. |
| H11 | Close song requests | **Fail: wide**, from finding 2. Closing worked. |
| G10 | Guest sees closed requests | Pass. "Song requests are closed." |
| G11 | Guest sees the shared tracklist | **Fail: wide (about 956 px).** The tracklist doesn't wrap a title with no spaces. See finding 3. |

No step showed text cut off by an ellipsis or hidden overflow, and no page threw an uncaught error. Every field used text of at least 16 px, so iOS shouldn't zoom on focus. Every target met 24 px or the WCAG 2.2 spacing exception. Host pages had up to 11 targets under 44 px, mostly 18 px tall text links. That's a note, not a finding.

## Findings

No action was blocked: every action was still reachable by scrolling sideways or by pressing Enter. Findings 1 to 3 are tracked in [#158](https://github.com/Ackberry/taal/issues/158), finding 4 in [#159](https://github.com/Ackberry/taal/issues/159), and finding 5 in [#160](https://github.com/Ackberry/taal/issues/160).

### 1. Song search text without break points widens the event page

The selected song panel and the status lines under the search field don't wrap text that has no break points. On a phone, **Request this song** and **Search** move off the right edge. Scrolling sideways and tapping, or pressing Enter in the field, still works.

- **Selected song.** Selecting a result whose title is 120 characters with no spaces, or pasting its link, makes the page about 916 px wide at every tested size. **Request this song** sits at x 750 to 916. A title of about 40 letters without spaces is enough at 320, and about 49 at 390. The "Found … from your Spotify link" and "Sending your request for …" status lines repeat the title in the same way.
- **Search status.** A query of about 36 letters with no break points at 320, or 44 at 390, widens the page through "N songs found for “…”". The 100-character query made it about 857 px wide. Wide letters need fewer. Pasted text starting with `https://` gets an error instead, but `www.youtube.com/watch?v=` followed by a long ID can still widen the page.

Steps to reproduce:

1. As a confirmed guest, open the event page at 320×568.
2. Search, and select a result whose title is 120 characters with no spaces. Or search for 100 letters without spaces.
3. Compare `document.documentElement.scrollWidth` with the viewport width, and find **Request this song** or **Search**.

### 2. The host request list widens the song request settings page

On `/host/events/{eventId}/song-requests`, the **Requests** list doesn't wrap a track title with no spaces. The list runs past its card, and the page is about 971 px wide at every tested size. **Close song requests** and **Save closing time** still worked. The review page wraps the same title.

Steps to reproduce:

1. Store a request for a track whose title is 120 characters with no spaces.
2. As the owner, open the song request settings page at 320×568 and compare `scrollWidth` with the viewport width.

### 3. The guest tracklist widens the event page

When the tracklist is shared, the **Tracklist** section on the event page doesn't wrap a track title or artist with no spaces, so the page is about 956 px wide at every tested size. A playlist link whose name has no spaces also overflows. The section has no other actions.

Steps to reproduce:

1. Link and sync a playlist with a track whose title is 120 characters with no spaces, and share the tracklist with confirmed guests.
2. As a confirmed guest, open the event page at 320×568 and compare `scrollWidth` with the viewport width.

### 4. Search results and the request form can appear below the visible area

Minor usability problem. After the guest taps **Search** near the bottom of the screen, the outcome can appear below the visible area:

- the error, at 360 and 390
- **Try again**, at 320 to 390
- after a pasted link, the name field: 811, 741, 706, and 524 px below the screen at 320, 360, 390, and 430

Focus stays on the **Search** button, so nothing visible changes until the guest scrolls. Screen readers hear the status.

Steps to reproduce:

1. Use an event page long enough that **Request a song** is below the first screen, for example with a long description and an announcement.
2. At 390×844, scroll until **Search** is at the bottom edge of the screen.
3. Paste a Spotify track link and tap **Search**, or enter 101 characters and tap **Search**.
4. Check whether the name field or the error is on screen.

### 5. The removal confirmation can be off screen

Cosmetic. "Song request removed." is shown at the top of the review page. After a removal lower on the page it can be above the visible area. Focus moves to the list heading, and the removed row disappears.

Steps to reproduce:

1. At 430×932, scroll until the **Pending tracks** heading is just inside the top of the screen.
2. Expand a submission below it and tap **Remove request**.
3. Check whether the confirmation is on screen.

## Not covered

- **Real devices and other browsers.** iOS Safari, Android Chrome, Firefox, and desktop Safari; real on-screen keyboards, how a phone zooms out a wide page, safe areas, landscape, and text size or zoom settings. The keyboard case was simulated with a 300 px tall viewport.
- **Console errors.** Only uncaught page errors were collected, not console messages.
- **Real sign-in.** The browser received an emulator session cookie. The Google and SMS sign-in flows themselves were not used.
- **Real Spotify.** Search, lookups, and playlist calls went to local fakes.
- **My requests.** The app has no guest page listing a guest's own requests, so there was nothing to check.
- **The host's own view of the event page**, including the announcement posting form. Only the guest's view of the event page was checked.
- **Other host pages** such as invites, guests, details, schedule, images, and tracklist sharing, apart from the sharing setting made through the API.
- **The contact email prompt** on the event page, which these emulator accounts didn't trigger.
- **Loading states**, which #111 covers.
