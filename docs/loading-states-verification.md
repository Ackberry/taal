# Loading states verification

Pre-pilot review of pending feedback, duplicate-submission protection, and loading cleanup under slow network responses. Refs #111 (covering #13, #74, and #84).

| | |
| --- | --- |
| Date | 2026-12-24 |
| App commit | `3ad6ea9` |
| Method | Full code audit of all 31 interactive `"use client"` components and [`src/app/globals.css`](../src/app/globals.css), plus live headless Chromium verification (CDP `Fetch.enable` delaying `/api/*` responses by 900 ms and injecting `503` failures) |
| Environment | Local Firebase Auth and Firestore emulators (`demo-taal`), `npm run dev` on Node.js 24.14.0, Chromium 159.0.8154.58 |
| Result | Most actions guard duplicate clicks and clear loading on success and failure. Found **10 reproducible gaps** (including duplicate requests in guest track search, missing progress text on several host actions, interactive sibling controls during song-request approval, and inconsistent `aria-disabled` styling). |

## Follow-up

All 10 findings were addressed by 2026-12-27. The rest of this document describes the app at the commit above and hasn't been rewritten.

| Finding | Issue | Pull request |
| --- | --- | --- |
| 1. Repeat song searches | #161 | #164 |
| 2. Review list during approval | #84, #194 | #154 (**Remove request** buttons), #202 (checkboxes) |
| 3. Host invitation feedback | #195 | #203 |
| 4. Guest removal progress | #196 | #204 |
| 5. Event image removal progress | #197 | #205 |
| 6 to 9. Busy button labels, timing, and styling | #201 | #209 |
| 10. `InviteManager` | #198 | #206 |
| 10. `AcceptHostInvitation` | #199 | #207 |
| 10. `SignInForm` | #216 | #231 |
| 10. `SpotifyPlaylistPicker` | #200 | #208 |
| 10. `RsvpSection` | None | No change needed: progress is announced in its status text |

## Method

1. Inventoried every `"use client"` file under `src/app/` (32 files; 31 interactive components plus the display-only `EventStartTime`) and inspected their pending state, duplicate-submission guard, input lock, success/failure cleanup, and status/alert announcements.
2. Verified the core flows in headless Chromium with Chrome DevTools Protocol `Fetch.enable` pausing `/api/*` requests for 900 ms (and returning `503` for failure paths), capturing button text, `disabled`, `aria-disabled`, computed `opacity` and `cursor`, `role="status"` / `role="alert"` text, and duplicate request counts when clicking a control twice while pending.

All accounts and events used in the run were synthetic emulator records with placeholder Spotify credentials.

## Core findings (reproducible)

### 1. Guest track search allows duplicate submissions while pending (#74)

- **Location:** [`src/app/events/[eventId]/track-search-section.tsx`](../src/app/events/[eventId]/track-search-section.tsx) (submit button lines 154–156, `runSearch` lines 60–120)
- **Expected:** While a search or link lookup is pending, repeat submits are blocked (or clearly styled as pending) so guests don't spend the shared Spotify lookup budget on duplicate calls.
- **Actual (verified in Chromium):** Clicking **Search** twice while a 900 ms `/track-search` request is pending sends **2 requests** (aborting the first and firing a second). The button text changes to `Searching…`, but `disabled` is `false`, `aria-disabled` is `null`, computed `opacity` is `1`, and `cursor` is `pointer`.
- **Repro:** Open a confirmed guest event page, throttle `/api/events/*/track-search`, enter a query, and click **Search** twice within 150 ms.
- **Suggested issue:** `fix(playlist): guard track search against repeat submits while loading`

### 2. Host approval does not lock selection or removal controls while pending (#84)

- **Location:** [`src/app/host/events/[eventId]/song-requests/review/pending-track-list.tsx`](../src/app/host/events/[eventId]/song-requests/review/pending-track-list.tsx) and [`src/app/host/events/[eventId]/song-requests/review/approve-selected.tsx`](../src/app/host/events/[eventId]/song-requests/review/approve-selected.tsx)
- **Expected:** While **Add selected** is running, the host cannot modify the track selection or remove submissions for tracks in the active approval batch, and the button communicates a waiting state.
- **Actual (verified in Chromium):** Clicking **Add selected** twice sends only **1 request** and switches the label to `Adding…`, and a `503` properly restores `Add selected` with a `role="alert"` message. However:
  - Track checkboxes remain enabled (`disabled: false`).
  - Submission **Remove request** buttons remain enabled (`disabled: false`, `aria-disabled: null`).
  - The button's computed `cursor` is `pointer` instead of `wait` (see finding #9).
  - Note: adding approved tracks to Spotify is still in progress under #84, so only playlist-creation/linking approval exists today.
- **Repro:** Open `/host/events/{eventId}/song-requests/review` with a pending track, throttle `POST /api/host/events/*/song-requests/approve`, select a track, and click **Add selected**. While pending, inspect checkboxes and **Remove request** buttons.
- **Suggested issue:** `fix(playlist): lock review list controls while approving tracks`

### 3. Host invitation form shows no pending label and renders errors as `role="status"`

- **Location:** [`src/app/host/invitations/host-invitation-manager.tsx`](../src/app/host/invitations/host-invitation-manager.tsx) (lines 15–68)
- **Expected:** Visible progress text while sending/revoking (e.g. `Sending…` / `Revoking…`), input locked while sending, and errors surfaced with `role="alert"` and error styling.
- **Actual (verified in Chromium):** Submitting disables the button (`disabled: true`, `opacity: 0.65`, `cursor: wait`), blocking duplicate clicks, but the label stays `Send host invitation` (and `Revoke invitation` for revokes), `#host-invite-email` stays editable (`readOnly: false`, `disabled: false`), and a `503` renders `"Couldn’t send invitation."` inside `<p role="status">` with no `role="alert"` or `.error` class.
- **Suggested issue:** `fix(auth): show pending and alert feedback for host invitations`

### 4. Host guest removal shows no progress label and leaves `Edit permissions` interactive

- **Location:** [`src/app/host/events/[eventId]/capacity/event-guest-roster.tsx`](../src/app/host/events/[eventId]/capacity/event-guest-roster.tsx) (lines 37–115)
- **Expected:** Clear pending text on the guest being removed (matching `Clearing…` in `BlockedGuestList` and `Removing…` in `SongRequestReview`) and sibling row actions locked during removal/refresh.
- **Actual (verified in Chromium):** During a delayed `DELETE /api/host/events/*/guests/*`, the **Remove** button gets `aria-disabled="true"` (`opacity: 0.65`, `cursor: wait`), but its text stays `Remove` and the section's `role="status"` region is empty (`""`). The sibling **Edit permissions** button stays interactive (`disabled: false`, `aria-disabled: null`).
- **Suggested issue:** `fix(rsvp): show removal progress and disable edit permissions while removing`

### 5. Event media removal shows no `"Removing…"` label, and refresh keeps idle labels

- **Location:** [`src/app/host/events/[eventId]/media/event-media-manager.tsx`](../src/app/host/events/[eventId]/media/event-media-manager.tsx) (lines 25–121)
- **Expected:** Visible removal progress text and pending feedback until post-action `router.refresh()` completes.
- **Actual (code audit):** While `action === "remove"`, the **Remove image** button is disabled, but its label never changes to `Removing…` and `<MediaFeedback>` is empty (only `aria-busy="true"` is set on the feedback container). After any upload or removal resolves, `finally` resets `action` to `null` while `pending` remains `true` for `refreshing`, so buttons revert to idle labels (`Add event photo`, `Add reference image`, `Remove image`) while still disabled.
- **Suggested issue:** `fix(events): keep pending labels during event media removal and refresh`

### 6. Event listing controls keep static button labels while saving

- **Location:** [`src/app/host/events/event-listing-control.tsx`](../src/app/host/events/event-listing-control.tsx) (lines 58–86)
- **Expected:** Inline pending text on the clicked button and `cursor: wait` while saving.
- **Actual (verified in Chromium):** During a delayed `PATCH /api/host/events/*/listing`, the button gets `aria-disabled="true"` (`opacity: 0.65`), blocking duplicate clicks, but its text stays `List event` (or `Hide event` / `Save featured artists`), its computed `cursor` is `pointer`, and progress only appears in a shared `<p role="status">Saving…</p>` below the collapsed `<details>` disclosure.
- **Suggested issue:** `fix(events): show inline pending state on event listing controls`

### 7. Song request availability controls keep static button labels while saving

- **Location:** [`src/app/host/events/[eventId]/song-requests/song-request-availability-control.tsx`](../src/app/host/events/[eventId]/song-requests/song-request-availability-control.tsx) (lines 114–148)
- **Expected:** Inline pending feedback on whichever button was clicked.
- **Actual (verified in Chromium):** `Close song requests` / `Reopen song requests`, `Save closing time`, and `Remove closing time` stay unchanged while `pending` is `true` (`aria-disabled="true"`, `opacity: 0.65`, `cursor: wait`); only a single shared `<p role="status">Saving…</p>` at the bottom of the section indicates progress.

### 8. Pending labels revert early during `router.refresh()` in three components

- **Locations:**
  - [`src/app/host/events/[eventId]/tracklist-sharing/tracklist-sharing-form.tsx`](../src/app/host/events/[eventId]/tracklist-sharing/tracklist-sharing-form.tsx) (line 106: checks `saving` instead of `pending` while `aria-disabled={pending || undefined}`)
  - [`src/app/host/events/[eventId]/song-requests/review/pending-track-list.tsx`](../src/app/host/events/[eventId]/song-requests/review/pending-track-list.tsx) (line 140: `setRemoving(null)` runs in `finally` before `refreshing` ends)
  - [`src/app/host/events/[eventId]/blocks/blocked-guest-list.tsx`](../src/app/host/events/[eventId]/blocks/blocked-guest-list.tsx) (line 48: `setClearing(null)` runs in `finally` before `refreshing` ends)
- **Actual (code audit):** Buttons remain `aria-disabled="true"` during the post-action `router.refresh()`, but their labels revert from `Saving…` / `Removing…` / `Clearing…` back to the idle labels before the refreshed data arrives.

### 9. Inconsistent `aria-disabled` CSS across pages

- **Location:** [`src/app/globals.css`](../src/app/globals.css) (lines 103–124, 197–200, 302–304, 368–371, 636–639)
- **Actual (verified in Chromium):** There is no shared `button[aria-disabled="true"]` style, leading to inconsistent visual feedback across the app:
  - **`/account` (`HostDisplayNameForm`, `ContactEmailForm`, `HideEventButton`):** computed `opacity: 1` and `cursor: pointer` while pending (no dimming or wait cursor at all).
  - **`/events/[eventId]` (`ContactEmailForm`, `RsvpSection`):** computed `opacity: 1` and `cursor: wait` while pending (wait cursor, no dimming).
  - **`/host/events` & `/host/events/[eventId]/song-requests/review` (`EventListingControl`, `SpotifyConnectionControl`, `ApproveSelected`):** computed `opacity: 0.65` and `cursor: pointer` while pending (dimmed, no wait cursor).
  - **`TracklistSharingForm` & `SpotifyPlaylistPicker`:** computed `opacity: 0.65` and `cursor: default` even while actively saving/refreshing.
- **Suggested issue:** `fix(repo): unify aria-disabled styling across action buttons`

### 10. Minor polish findings

- **`InviteManager`** ([`src/app/host/events/[eventId]/invites/invite-manager.tsx`](../src/app/host/events/[eventId]/invites/invite-manager.tsx)): Inputs (`#invite-slug`, expiration radios, `#invite-expiration`) stay editable while creating an invite, and `role="status"` stays empty while `Creating…` / `Disabling…` runs.
- **`AcceptHostInvitation`** ([`src/app/host/invite/[segment]/accept-host-invitation.tsx`](../src/app/host/invite/[segment]/accept-host-invitation.tsx)): Failure messages render in `<p role="status">` instead of `role="alert"` with `.error`.
- **`SignInForm`** ([`src/app/auth/sign-in-form.tsx`](../src/app/auth/sign-in-form.tsx)): Inputs remain editable during SMS send/verify, and there is no `role="status"` announcement while `Opening Google…`, `Sending…`, or `Verifying…`.
- **`SpotifyPlaylistPicker`** ([`src/app/host/events/[eventId]/spotify-playlist/spotify-playlist-picker.tsx`](../src/app/host/events/[eventId]/spotify-playlist/spotify-playlist-picker.tsx)): If saving a playlist succeeds and the immediate tracklist sync fails, the UI leaves both `"Playlist saved."` (`role="status"`) and the refresh error (`role="alert"`) visible at once.
- **`RsvpSection`** ([`src/app/events/[eventId]/rsvp-section.tsx`](../src/app/events/[eventId]/rsvp-section.tsx)): Button text stays `RSVP` / `Cancel RSVP` while pending (progress is announced in the `role="status"` paragraph above it, which is clear and verified in Chromium).

## Full component inventory

All 31 interactive client components (`EventStartTime` is display-only):

| Component | Visible progress while pending | Duplicate-submit guard | Ends on success & failure | Notes |
| --- | --- | --- | --- | --- |
| `SignInForm` | Button label (`Opening Google…`, `Sending…`, `Verifying…`) | `disabled={busy}` | Yes (stays pending on redirect) | Inputs editable during SMS; no `role="status"` |
| `SignOutButton` | `Signing out…` | `disabled={pending}` | Yes (stays pending on redirect) | Clean |
| `ContactEmailForm` | `Saving…` | `aria-disabled={pending}` + guard | Yes | No `opacity: 0.65` on `/events/[id]` or `/account`; no `cursor: wait` on `/account` |
| `RedeemInvite` | `Opening invite…` (`role="status"`) | Reuses `request.current` promise | Yes | Clean |
| `RsvpSection` (#13) | `Saving your RSVP…` / `Canceling your RSVP…` (`role="status"`) | `aria-disabled={pending}` + guard (1 hit on double-click) | Yes (verified) | Button stays `RSVP`; no `opacity: 0.65` |
| `SongRequestCountdown` | `Checking whether song requests have closed…` | Backoff timer | Refreshes until server confirms | Clean |
| `TrackSearchSection` (#74) | `Searching…` + `role="status"` | **No** (2 hits on double-click) | Yes (verified) | **Finding #1** |
| `SongRequestForm` (#74) | `Sending…` + `role="status"` | `aria-disabled` + guard (1 hit on double-click) | Yes (verified on 503) | Input stays editable while sending |
| `PublishEventAnnouncementForm` | `Publishing…` | `aria-disabled={pending}` + guard | Yes (through refresh) | No `opacity: 0.65` |
| `SongRequestReview` (#84) | `Removing…` (reverts during refresh) | `aria-disabled={busy}` + guard | Yes | Checkboxes/remove open during approve (**#2**); label reverts early (**#8**) |
| `ApproveSelected` (#84) | `Adding…` | `aria-disabled={blocked}` + guard (1 hit on double-click) | Yes (verified on 503) | `cursor: pointer` (**#9**); doesn't lock parent list (**#2**) |
| `SongRequestAvailabilityControl` | Shared `Saving…` (`role="status"`) | `aria-disabled={pending}` + guard | Yes | Static button labels (**#7**) |
| `SpotifyPlaylistPicker` | `Loading…`, `Saving…`, `Refreshing tracklist…` | `aria-disabled` + guard | Yes | `cursor: default` (**#9**); stale `"Playlist saved."` on sync error (**#10**) |
| `TracklistSharingForm` | `Saving…` (reverts during refresh) | `aria-disabled={pending}` + guard | Yes | Label reverts early (**#8**); `cursor: default` (**#9**) |
| `BlockedGuestList` | `Clearing…` (reverts during refresh) | `aria-disabled={pending}` + guard | Yes | Label reverts early (**#8**) |
| `ConfirmEventGuestForm` | `Confirming…` | `disabled={pending}` + guard | Yes (through refresh) | Clean |
| `EditEventCapacityForm` | `Saving…` | `disabled={pending}` + guard | Yes (through refresh) | Clean |
| `EventGuestRoster` | **Missing label** (`Remove` stays `Remove`, status empty) | `aria-disabled={pending}` + guard | Yes (verified on 503) | **Finding #4** |
| `GuestPermissionsEditor` | `Saving…` | `aria-disabled={saving}` + guard | Yes | Clean |
| `EditEventDetailsForm` | `Saving…` | `disabled={pending}` + fieldset disabled | Yes | Clean |
| `InviteManager` | `Creating…` / `Disabling…` | `disabled={pending !== null}` | Yes | Inputs editable while creating (**#10**) |
| `EventMediaManager` | `Uploading…`; **missing** for `Remove image` | `disabled={pending}` + guard | Yes | **Finding #5** |
| `EditEventScheduleForm` | `Saving…` | `disabled={pending}` | Yes | Clean |
| `CreateEventForm` | `Creating…` | `disabled={pending}` + fieldset disabled | Yes | Clean |
| `EventListingControl` | Shared `Saving…` (`role="status"`) | `aria-disabled={pending}` + guard | Yes | Static button labels (**#6**); `cursor: pointer` (**#9**) |
| `SpotifyConnectionControl` | `Opening Spotify…` | `aria-disabled={pending}` + guard | Yes (stays pending on redirect) | `cursor: pointer` (**#9**) |
| `HideEventButton` | `Hiding event…` (`role="status"`) | `aria-disabled={pending \|\| hidden}` + guard | Yes | No `opacity: 0.65` or `cursor: wait` on `/account` (**#9**) |
| `HostDisplayNameForm` | `Saving…` | `aria-disabled={pending}` + guard | Yes (verified) | `opacity: 1`, `cursor: pointer` on `/account` (**#9**) |
| `PublishAnnouncementForm` | `Publishing…` | `aria-disabled={pending}` + guard | Yes (through refresh) | No `opacity: 0.65` |
| `HostInvitationManager` | **Missing label** (`Send host invitation` / `Revoke invitation`) | `disabled={pending}` | Yes (verified on 503) | **Finding #3** |
| `AcceptHostInvitation` | `Accepting invitation…` | `disabled={pending}` | Yes (stays pending on redirect) | Error uses `role="status"` (**#10**) |

## Not covered by this run

- **Adding tracks to Spotify (#84):** Still in progress in a separate PR, so only playlist-creation/linking approval was exercised.
- **Live deployment latency (#95):** Run against local emulators with synthetic 900 ms delays and injected `503` responses, not Railway/Firebase/Spotify over the public internet.
- **Real Google popup and SMS verification:** Auth flows were audited in code only; real provider latency requires the pilot domain (#99, #100).
- **Assistive technology testing:** Checked `role="status"` / `role="alert"` / `aria-disabled` / `aria-busy` attributes and focus code, not live screen-reader announcements (covered separately by #110).
- **Components exercised by code audit only:** Upload/remove in `EventMediaManager`, `InviteManager`, `BlockedGuestList`, `TracklistSharingForm`, `SpotifyPlaylistPicker`, `EditEventDetailsForm`, `EditEventScheduleForm`, `CreateEventForm`, `ConfirmEventGuestForm`, `EditEventCapacityForm`, `GuestPermissionsEditor`, `PublishAnnouncementForm`, `PublishEventAnnouncementForm`, `RedeemInvite`, `HideEventButton`, `SignInForm`, `SignOutButton`, `SpotifyConnectionControl`, and `AcceptHostInvitation` were audited in source without a separate Chromium interception pass.
