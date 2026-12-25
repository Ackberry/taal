# Narrow screen verification

A combined phone-sized review of the guest song request path and the host approval path from #74 and #84. Refs #109.

| | |
| --- | --- |
| Date | 2026-12-25 |
| App commit | `05bd8d4` (branch for #84, before merge) |
| Viewports | 320×568, 360×640, 390×844, and 430×932 CSS pixels, plus a 300 px tall viewport for the on-screen keyboard case |
| Browser | Headless Chrome through Playwright with mobile emulation (`isMobile`, `hasTouch`, device pixel ratio 2) |
| Environment | Local Firebase Auth, Firestore, and Storage emulators (project `demo-taal`) with `npm run dev` on Node.js 25. Spotify was simulated: a stub inside the dev server answered catalog search and track lookups, and a local fake answered the host's playlist calls. Nothing reached Spotify. |
| Result | 27 of 27 steps completed at every viewport. Three pages widen beyond the screen when a name has no spaces (findings 1 to 3). In emulation, finding 1 stopped the guest from tapping **Search** again. The other findings are cosmetic or concern target spacing. Input text is at least 16 px everywhere. |

Emulated Chromium is not a real phone. It does not reproduce Safari's page zoom when a field gets focus, the real on-screen keyboard, safe areas, or how a real browser zooms out a page that is wider than the screen. The findings below say where a real device needs to confirm the effect.

## Method

Each viewport ran one script with its own host, guest, and event, so three viewports could run in parallel. Setup used the app's HTTP APIs, except for the parts with no API: host approval, the Spotify connection record, and six song requests from other guests, which were written to Firestore. The guest and host then used the pages in the browser with taps.

The content was chosen to be hard to lay out. All names are invented.

- An event name of 120 characters with no spaces (the limit) and a host display name of 120 characters.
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
| G5 | Search with a 100-character query that has no spaces | **Fail: wide (857 px).** The results status line repeats the query and doesn't wrap. See finding 1. |
| G5a | Results with a 120-character title that has no spaces | Pass. Titles, artists, and albums wrap inside the result cards. |
| G5b | Query over 100 characters | Pass. The error appears below the field. At 360 and 390 it appeared just below the visible area. See finding 5. |
| G5c | Spotify search failure | Pass, same as G5b. **Try again** was below the visible area at 320, 360, and 390. |
| G6 | Pasted track link with a long title | Pass. The song is selected. The name field started about 800 px below the visible area at 320 and further at 390. See finding 5. |
| G6b | Name field focused at 300 px height | Pass. The field and **Request this song** are both visible. |
| G7 | Blank name | Pass. The error is on screen next to the field. |
| G8 | Request with a 40-character name with no spaces | Pass. The confirmation is on screen and wraps. |
| G9 | Arabic result requested | Pass. The text runs right to left inside its card. |
| H1 | Host events page | Pass. Fits. The event's links are 18 px tall text links. They pass the 24 px spacing exception. |
| H2 | Song request settings | **Fail: wide (971 px).** The request list doesn't wrap a title with no spaces. See finding 2. The buttons and closing time field still worked (H11). |
| H3 | Spotify playlist selection | Pass. Choosing, saving, and refreshing the long-named playlist worked. |
| H4 | Review page with every submission expanded | Pass. Fits, including the title with no spaces. |
| H5 | Remove a request | Pass. The tap reached the button. "Song request removed." was off screen above the viewport at 430. See finding 6. |
| H6 | **Add selected** fails (Spotify busy) | Pass. The error appears next to the button, on screen. |
| H7 | **Add selected** unconfirmed, then retried during the wait | Pass. Both messages appear next to the button, on screen. |
| H8 | **Add selected** succeeds with long titles | Pass. Focus moves to **Linked tracklist** and the result is below it, on screen. The "1 request" toggles in synced rows fail the 24 px spacing rule. See finding 4. |
| H9 | **Add selected** with a song already on the playlist | Pass, as H8. |
| H10 | Linked tracklist | Pass. Fits. Finding 4 applies. |
| H11 | Close song requests | Pass. Still wide from finding 2. |
| G10 | Guest sees closed requests | Pass. "Song requests are closed." |
| G11 | Guest sees the shared tracklist | **Fail: wide (956 px).** The tracklist doesn't wrap a title with no spaces. See finding 3. |

No step showed text cut off by an ellipsis or hidden overflow, and no page logged an error. Every field used at least 16 px text. Pages for the host had between 4 and 11 targets under 44 px, nearly all text links and disclosure toggles 18 px tall. These pass WCAG 2.2 AA through the spacing exception, and are listed as a note only.

## Findings

### 1. The search status line widens the guest page for a query without spaces

Blocks the next search in emulated Chromium. A real device needs to confirm whether it blocks there or only needs sideways scrolling.

After a search for text of roughly 30 or more characters with no break points, the status line ("N songs found for “…”") doesn't wrap. The **Request a song** section and the page become 857 px wide at every tested size. In emulation the browser widened the page to fit. Taps on **Search** then hit other elements, so the guest couldn't start another search. Pasted URLs don't trigger it: a non-Spotify URL gets an error message, and slashes and hyphens give the browser break points.

Steps to reproduce:

1. As a confirmed guest, open the event page at 320×568.
2. Enter `Searchtermwithoutanyspaces` repeated to 100 characters in **Song title, artist, or Spotify link** and tap **Search**.
3. Compare `document.documentElement.scrollWidth` (857) with the viewport width, and tap **Search** again.

### 2. The host request list widens the song request settings page for a title without spaces

Cosmetic. Nothing was blocked: **Close song requests** and **Save closing time** worked.

On `/host/events/{eventId}/song-requests`, the **Requests** list doesn't wrap a track title with no spaces. The list is wider than its card, and the page is 971 px wide at every tested size. The review page wraps the same title.

Steps to reproduce:

1. Store a request for a track whose title is 120 characters with no spaces.
2. As the owner, open the song request settings page at 320×568.
3. Compare `scrollWidth` (971) with the viewport width.

### 3. The guest tracklist widens the event page for a title without spaces

Cosmetic. The section has no actions.

When the tracklist is shared, the **Tracklist** list on the event page doesn't wrap a track title or artist with no spaces. The page is 956 px wide at every tested size.

Steps to reproduce:

1. Link a playlist that contains a track whose title is 120 characters with no spaces, sync it, and share the tracklist with confirmed guests.
2. As a confirmed guest, open the event page at 320×568.
3. Compare `scrollWidth` (956) with the viewport width.

### 4. Request toggles on synced rows are too close to the track link

Accessibility (WCAG 2.2 target size), not blocking.

In **Linked tracklist** on the review page, a row whose track link fits on one line puts the 18 px tall "1 request" toggle about 12 px below the 18 px tall link. Neither is 24 px tall, and their 24 px circles overlap, so the spacing exception doesn't apply. Pending rows pass, because the toggle sits below the larger checkbox label.

Steps to reproduce:

1. Approve a request for a song with a short title so it moves to **Linked tracklist**.
2. At any tested width, measure the row's track link and its "1 request" summary.

### 5. Search results and the request form can appear below the visible area

Cosmetic. Focus and the status announcement work, and scrolling reaches everything.

When **Search** is near the bottom of the screen, which is where it is after a guest scrolls to it on a long event page, the result appears below the visible area:

- the error (G5b, G5c)
- **Try again** (G5c)
- after a pasted link, the name field and **Request this song** (G6, about 800 px further down at 320)

Focus stays in the search field, so nothing on screen changes for a sighted guest until they scroll.

Steps to reproduce:

1. At 390×844, scroll so **Search** is at the bottom edge of the screen.
2. Paste a Spotify track link and tap **Search**, or enter 101 characters and tap **Search**.
3. Check whether the selected song's name field, or the error, is on screen.

### 6. The removal confirmation can be off screen

Cosmetic. The removed row disappears visibly.

"Song request removed." is shown at the top of the review page. After removing a request lower on the page, it was above the visible area at 430×932. Focus moves to the list heading.

Steps to reproduce:

1. At 430×932, expand a submission in the lower half of **Pending tracks** and tap **Remove request**.
2. Check whether the confirmation is on screen.

## Not covered

- **Real devices.** iOS Safari and Android Chrome, their real on-screen keyboards, how they zoom out a wide page, safe areas, landscape, and text size or zoom settings. The keyboard case was simulated with a 300 px tall viewport.
- **Real sign-in.** The browser received an emulator session cookie. The Google and SMS sign-in flows themselves were not used.
- **Real Spotify.** Search, lookups, and playlist calls went to local fakes.
- **My requests.** The app has no guest page listing a guest's own requests, so there was nothing to check.
- **The host's own view of the event page**, including the announcement posting form. Only the guest's view of the event page was checked.
- **Other host pages** such as invites, guests, details, schedule, images, and tracklist sharing, apart from the sharing setting made through the API.
- **The contact email prompt** on the event page, which these emulator accounts didn't trigger.
- **Loading states**, which #111 covers.
