# Taal

Taal is a collaborative Spotify playlist planner for private events. Guests RSVP and request songs, and hosts review requests before adding tracks to the event playlist.

**Status:** MVP development.

## Project docs

| Document | Purpose |
| --- | --- |
| [rules.md](rules.md) | Confirmed product rules for invites, RSVPs, waitlists, notifications, song requests, and Spotify playlists. |
| [mvp-architecture.md](mvp-architecture.md) | Draft architecture for event invitations, attendance, and announcement permissions. |
| [AGENTS.md](AGENTS.md) | Workflow for contributors and agents, including issue, branch, and commit conventions and direct pushes to `main`. |

Open decisions and follow-up work are tracked in [GitHub Issues](https://github.com/Ackberry/taal/issues).

## Run the sign-in flow locally

Use Node.js 24 or newer, Java 21 or newer, and the Firebase CLI. Run `npm ci`, then start the Auth and Firestore emulators in one terminal.

```sh
firebase emulators:start --only auth,firestore --project demo-taal
```

In a second terminal, start Next.js with the same demo project.

```sh
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 \
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 \
NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_URL=http://127.0.0.1:9099 \
NEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-taal \
npm run dev
```

Open `http://localhost:3000`. The emulator supplies a simulated Google sign-in and shows SMS verification codes in its terminal. With both processes running, run `npm run test:auth` to check session creation, access control, U.S.-only phone handling, and per-session sign-out.

For the event deletion keyboard test, install the headless Chromium browser once with `npx playwright install chromium --only-shell`. With the app and Auth and Firestore emulators running, run `npm run test:delete-event-dialog`. The test uses a disconnected Spotify account to exercise the warning after closure.

For live testing, copy `.env.example` to `.env.local` and fill in the Firebase Web app configuration. Authenticate the server with Application Default Credentials for the Firebase project or provide `FIREBASE_SERVICE_ACCOUNT_JSON` as a private server variable. Set `TAAL_APP_ORIGIN` to the origin users actually visit. Initialize the default Firestore database in production mode and apply the server-only rules in `firestore.rules`. Give the server credentials access to Firebase Auth and Firestore. Enable Firestore TTL on `authSessions.expiresAt` to clean up expired session records, and on `songRequestBursts.expiresAt` to clean up ended song request windows. Add the deployed domain to Firebase Authentication’s authorized domains before testing Google and real SMS. [Firebase Admin setup](https://firebase.google.com/docs/admin/setup) · [Firestore TTL](https://firebase.google.com/docs/firestore/ttl) · [Firebase web phone sign-in](https://firebase.google.com/docs/auth/web/phone-auth)

### Contact email settings

Sign in by SMS and open **Your account** to add or correct the address used for event updates. The form loads the saved address when the page opens.

An SMS guest without a saved contact email can also add one on the event page after direct RSVP confirmation or waitlist promotion. The prompt uses the same save endpoint as account settings. **Skip for now** tells the guest to check the event page for updates and dismisses the form for the current visit. Both choices preserve the RSVP and access to the event.

`PATCH /api/account/contact-email` requires the app’s origin, a verified SMS session, and a JSON body containing only `{ contactEmail }`. The server trims surrounding spaces and validates the address before saving it for the account in the session. A successful response is `200 { contactEmail }` with the saved address. Taal stores this unverified address in Firestore for communications. Firebase Authentication retains the verified sign-in details used for authentication and manual guest lookup.

Errors contain `{ code, message }`. Expect `400 invalid_input` for malformed JSON or an invalid address, `401 sign_in_required` for a missing or invalid session, `403 invalid_origin` for the wrong origin, `403 sms_sign_in_required` for a session from another provider, `415 invalid_content_type` for a non-JSON request, and `503 contact_email_unavailable` if the service is unavailable. Responses use `Cache-Control: no-store`. Run `npm run test:contact-email` with Next.js and the Auth and Firestore emulators running.

## Continuous integration

GitHub Actions runs `.github/workflows/checks.yml` on every pull request and on pushes to `main`. A clean Ubuntu runner installs dependencies with `npm ci` on Node.js 24 and runs each check as its own job, so a failure names the check that failed.

| Job | Command |
| --- | --- |
| Lint | `npm run lint` |
| Type check | `npm run typecheck` |
| Production build | `npm run build` |

The checks use no secrets or live service credentials, so pull requests from forks run them too. The workflow can only read the repository, and a newer push to the same pull request cancels the older run.

`.github/workflows/tests.yml` runs the automated suites on the same triggers, with each suite as its own step.

| Job | What runs |
| --- | --- |
| Unit tests | `tests/auth/return-path.test.mjs`, `tests/events/browser-time.test.mjs`, `tests/events/field-errors.test.mjs`, `tests/events/host-invitation-rollout.test.mjs`, `tests/events/rsvp-transaction.test.mjs`, `npm run test:song-request-input`, `npm run test:event-images`, and `npm run test:railway-pilot` (simulated responses). All run on Node.js 24 without services. |
| Email worker tests | `npm test --prefix functions` on Node.js 22, the Functions runtime, inside `firebase emulators:exec --only firestore`. Provider requests are stubbed. |
| App tests (`1/3`–`3/3`) | Three parallel shards on Node.js 24, each with its own Auth, Firestore, and Storage emulators and `npm run dev` (`fail-fast: false`): `test:auth`, `test:contact-email`, `test:spotify`, `test:host-guests`, `test:host-events`, `test:host-profile`, `test:profile-announcements`, `test:event-details`, `test:event-schedule`, `test:event-capacity`, `test:event-blocks`, `test:event-listings`, `test:event-image-storage`, `test:host-event-media`, `test:guest-event-editing`, `test:invites`, `test:redemption`, `test:event-access-scenarios`, `test:attendance-scenarios`, `test:page-titles`, `test:rsvp`, `test:rsvp-confirmation-email`, `test:waitlist-texts`, `test:song-requests`, `test:tracklist-sharing`, `test:guest-permissions`, `test:event-announcements`, `test:announcement-emails`, `tests/events/event-update-queue.test.mjs`, and `tests/events/host-invitations.test.mjs` with `tests/events/host-activation.test.mjs`, and `test:track-request-counts`, `test:song-request-closure`. |

Shard 1 also runs `test:song-request-details` after `test:rsvp` to check which event details guests receive with a saved song request.

The runners use Java 21 and `firebase-tools` 14.27.0. Each App tests shard caches the installed Firebase CLI and starts its own emulators while installing app dependencies. Its job summary reports startup and setup times per shard. Each shard uses the demo project `demo-taal`, placeholder Spotify credentials (`test-client` and `test-secret`), and invitation issuance enabled. Before starting Next.js it creates a synthetic project owner in the Auth emulator with `node scripts/ci-owner-session.mjs uid`. After Next.js starts it saves that owner's session with `node scripts/ci-owner-session.mjs session <file>` for `TAAL_TEST_PROJECT_OWNER_SESSION_FILE`. Every suite in a shard runs after its services start, even when an earlier suite fails, and `fail-fast: false` keeps one failing shard from canceling the others. If any step fails, the shard prints the end of its emulator and Next.js logs.

Coverage that CI skips or cannot reach:

- The host invitation check for disabled sending is skipped because the app job runs with sending enabled. `tests/events/host-invitation-rollout.test.mjs` still covers the gate.
- The Spotify suites simulate Spotify in the test process. The app server's own Spotify requests use the placeholder credentials and fail, which the guest search checks expect as `503 spotify_unavailable`.
- The email worker runs with stubbed provider requests. CI deploys no functions, so recorded event emails and invitations are never delivered.

### Firebase startup benchmark

These three post-merge runs on `main` each passed with 472 tests reported, including one existing skip.

| Run | Firebase startup | App install and Firebase ready | App tests job |
| --- | ---: | ---: | ---: |
| [#219 · Original workflow](https://github.com/Ackberry/taal/actions/runs/52080009620) | ~24s | 31s | 8m 38s |
| [#220 · Timing added](https://github.com/Ackberry/taal/actions/runs/52081293850) | 29s | 40s | 9m 09s |
| [#222 · Cached CLI and parallel setup](https://github.com/Ackberry/taal/actions/runs/52082895228) | 22s | 23s | 7m 35s |

Combined setup time comes from the step logs and includes the CLI cache lookup when present. The original workflow's Firebase startup time was estimated from step timestamps. The optimized run started with a cold CLI cache and populated it on `main`. Warm-cache performance is unmeasured. Suite runtimes varied across runs, so combined setup time is the more direct measure of the change.

### App tests sharding benchmark

Sharding splits the 33 suite steps across 3 isolated runners (`App tests (1/3)`–`(3/3)`), reporting the same 472 tests (471 passed, 1 skipped).

| Run | Mode | Firebase startup | App install and Firebase ready | Suites | Wall clock | Combined runner time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| [#226 · Single runner (warm CLI cache, `main`)](https://github.com/Ackberry/taal/actions/runs/52088105862) | 1 job | 10s | 10s | 7m 02s | 7m 28s | 7m 28s |
| [#228 · 3-shard matrix (PR run)](https://github.com/Ackberry/taal/actions/runs/52089194625) | 3 shards | 12s / 15s / 16s | 12s / 15s / 16s | 2m 26s / 2m 43s / 3m 01s | **3m 33s** | 9m 51s |

Per-shard breakdown for [#228](https://github.com/Ackberry/taal/actions/runs/52089194625):

- `App tests (1/3)`: 209 tests (209 passed, 0 skipped), 43s setup, 2m 26s suites, 3m 09s total.
- `App tests (2/3)`: 124 tests (123 passed, 1 skipped), 27s setup, 2m 43s suites, 3m 10s total.
- `App tests (3/3)`: 139 tests (139 passed, 0 skipped), 31s setup, 3m 01s suites, 3m 32s total.

Wall clock spans from the earliest shard start to the latest shard completion. Each shard pays its own setup (~27s–43s) and compiles the Next.js routes it hits, so wall-clock time drops by more than half (7m 28s → 3m 33s) while combined billed runner time rises (7m 28s → 9m 51s).

#### Benchmark changelog

- **#219** — Baseline sequential `App tests` workflow (8m 38s job, ~24s Firebase startup, 31s install and ready).
- **#220** — Added Firebase emulator startup timing to logs and job summary (9m 09s job, 29s startup, 40s install and ready).
- **#222** — Cached the pinned Firebase CLI and started emulators in parallel with `npm ci` (7m 35s job, 22s cold-cache startup, 23s install and ready).
- **#226** — First recorded warm-cache single-runner baseline on `main` (7m 28s job, 10s startup, 10s install and ready).
- **#228** — Sharded `App tests` across 3 parallel runners with isolated emulators and Next.js per shard (3m 33s wall clock, 9m 51s combined runner time).

### Live-only checks

These need real services or the pilot deployment and are verified by hand, never in CI:

- Firebase access controls, TTL, and rules on the pilot project ([#94](https://github.com/Ackberry/taal/issues/94)).
- The pilot web service on Railway ([#95](https://github.com/Ackberry/taal/issues/95)).
- Live notification deployment, recovery, and replay checks ([#96](https://github.com/Ackberry/taal/issues/96)).
- Host activation before enabling invitations ([#98](https://github.com/Ackberry/taal/issues/98)).
- Google sign-in and U.S. SMS sign-in on the pilot domain ([#99](https://github.com/Ackberry/taal/issues/99), [#100](https://github.com/Ackberry/taal/issues/100)).
- Live waitlist approval texts ([#101](https://github.com/Ackberry/taal/issues/101)).
- Guest search and playlist writes against the pilot Spotify app ([#102](https://github.com/Ackberry/taal/issues/102), [#103](https://github.com/Ackberry/taal/issues/103)).

### Railway pilot deployment

Use one Railway web service in the `production` environment. Connect the repository root to `main` and enable **Wait for CI**. In **Project Settings → Environments**, keep PR environments and bot PR environments disabled. Open and unmerged PRs run GitHub checks only. Preview environments are deferred in [#214](https://github.com/Ackberry/taal/issues/214).

[railway.json](railway.json) selects Railpack, runs `npm run build`, starts the standalone Next.js server with `npm start`, and checks `/` for HTTP 200. The npm postbuild step copies static assets and any public files into the standalone bundle. Use `npm run build` when building locally so this step runs. The homepage health check confirms the server responds. It does not exercise Firebase sign-in.

Configure the service before building and attach the custom domain `taal.wtf` over HTTPS. Store credentials only in private service variables.

| When needed | Variables |
| --- | --- |
| Build | Set `RAILPACK_NODE_VERSION` to `24`. Supply the pilot web app’s `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID` and `NEXT_PUBLIC_FIREBASE_APP_ID`. These are public browser settings. Rebuild after changing them. |
| Server | Keep `NEXT_PUBLIC_FIREBASE_PROJECT_ID` available at runtime. Set `TAAL_APP_ORIGIN` to `https://taal.wtf`, `FIREBASE_SERVICE_ACCOUNT_JSON` to the matching service account JSON and `FIREBASE_STORAGE_BUCKET` to the bucket name. Leave all emulator variables unset. |
| Networking | Set `HOSTNAME` to `0.0.0.0` and let Railway supply `PORT`. |
| Other features | Host invitations use `TAAL_PROJECT_OWNER_UID` and `TAAL_HOST_INVITATIONS_ENABLED`. Keep sending disabled until verified. Spotify uses `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`. |

#### Verify a Railway deployment

After Railway marks the intended `main` revision healthy, run `npm run verify:railway-pilot` from a checkout with Node.js 24. This manual check targets `https://taal.wtf` over HTTPS. It sends no cookies or credentials and stops at the first failure, including redirects and requests that exceed ten seconds.

| Request | Expected result |
| --- | --- |
| Signed-out `GET /` | `200` with the “Sign in to Taal” heading |
| Same-origin `POST /api/session` with JSON `{}` | `400 invalid_token_input` |
| Same-origin `DELETE /api/session` without a cookie | `204` |
| Repeat the POST with a foreign origin, then without an origin | `403 invalid_origin` both times |

The `400` shows that the same-origin POST reached token validation. To verify Firebase session creation separately, sign in with an authorized pilot account, confirm the session POST returns `204`, open `/account`, then sign out and confirm the account page requires sign-in again. Record only the revision, date and outcomes. Keep tokens, cookies and account details private.

#### Pilot verification record

On 2026-12-27, GitHub Actions Checks and Tests passed for [`805dfeb`](https://github.com/Ackberry/taal/commit/805dfeb18427163c5c54e423c49dfc1e1defb192). Railway built and started that revision of `main` with `next start` in the sole `production` environment. Railway watches only `main` and waits for both GitHub check suites. PR and bot previews were disabled.

Railway verified the root domain and issued a valid certificate. HTTP redirected to HTTPS. All five smoke checks passed at `https://taal.wtf`, and the homepage served all 11 referenced CSS and JavaScript assets. A malformed sign-in token returned `401 invalid_sign_in` without a session cookie. A signed-out request to `/account` redirected to `/` with HTTP 307.

During the pilot sign-in check, Railway recorded `POST /api/session` returning `204` and `GET /account` returning `200`. After `DELETE /api/session` returned `204`, the next `GET /account` redirected to the sign-in page with `307`. Repeat the smoke checks after the standalone build reaches `main`.

### Firebase pilot configuration

Use the pilot project ID explicitly in each CLI command. Set `TAAL_APP_ORIGIN` to `https://taal.wtf` on the deployed server and `FIREBASE_STORAGE_BUCKET` to the default bucket name without `gs://`. Keep emulator variables unset on the deployment.

On 2026-12-24, the following settings were verified in the pilot project for [#94](https://github.com/Ackberry/taal/issues/94).

- Firebase Authentication lists `taal.wtf` as an authorized domain.
- The default Firestore Native database and default Firebase Storage bucket are in `us-central1`. The bucket enforces public access prevention and uniform bucket-level access.
- The active Firestore and Storage rules matched [firestore.rules](firestore.rules) and [storage.rules](storage.rules). Both deny all direct client reads and writes. Check the deployed server's credentials separately because server access depends on IAM.
- Firestore reports the TTL policy on `authSessions.expiresAt` as `ACTIVE`. The [session verifier](src/lib/auth/session.ts) rejects expired sessions even while their records await deletion.

Recheck session cleanup with `gcloud firestore fields ttls list --project="$PROJECT_ID" --database='(default)'`.

#### Verify pilot access

Run `npm run verify:firebase-pilot -- "$PROJECT_ID"` inside the deployed Railway service with Node.js 24. Set `PROJECT_ID` independently to the intended pilot project. The script requires a matching `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, the project's default `FIREBASE_STORAGE_BUCKET`, and `NEXT_PUBLIC_FIREBASE_API_KEY`. It refuses emulator settings. Use the service's existing Firebase Admin credentials. They must also support creating and deleting a temporary Auth user and signing a custom token.

This live check creates temporary resources. Use fresh random IDs and synthetic data only. Keep the event unlisted and skip invitations and notifications.

1. With the deployed server identity, create an event at `events/{eventId}` and a private WebP at `events/{eventId}/{imageId}.webp`. Require both paths to be unused. Read back the fields and image bytes and compare them with the originals.
2. Against those same paths, try a Firestore read and update and a Firebase Storage download and upload. Use the Firebase client endpoints first without credentials and then with a disposable signed-in user's Firebase ID token. Expect permission denied for every operation. A missing resource or invalid token does not demonstrate rule enforcement.
3. Read both resources again as the server to confirm they are unchanged. Even if a check fails, delete the synthetic resources and temporary user and verify cleanup.

Expect a matching server readback, eight explicit permission denials, unchanged data, and three verified deletions. A failed check exits nonzero. Check for leftover synthetic resources if cleanup fails or the process is interrupted. Record only sanitized outcomes. Run `npm run test:firebase-pilot` locally to test the script with simulated services.

On 2026-12-24, the pilot Firebase Admin service account created and read back the event and WebP using short-lived credentials. All eight direct client requests returned HTTP 403, four anonymous and four with a verified synthetic user's ID token. The event fields and image bytes still matched the originals. After cleanup, both resources returned 404, the test account lookup failed, and the temporary impersonation grant was removed.

On 2026-12-27, the access check passed locally with Railway production variables and then inside Railway’s production `web` container running [`9eded9e`](https://github.com/Ackberry/taal/commit/9eded9efd0683f0be39211eadce4282dad7b17b2). The container ran a temporary copy of the verifier from [`d9eef2a`](https://github.com/Ackberry/taal/commit/d9eef2aac8a95377ce5c32a7bda0ac7cada0e716) with the deployed Firebase Admin and image storage modules. The server created and read back the unlisted event and private WebP. Firestore and Storage denied all four operations for each client identity. The event fields and image bytes stayed unchanged. Cleanup checks confirmed deletion of the image, event and synthetic user. The temporary Railway SSH key was removed.

The same day, a read-only check confirmed that Firebase Auth authorized `taal.wtf`, the `authSessions.expiresAt` TTL policy was `ACTIVE`, and both deployed rules matched the repository. The default bucket enforced public access prevention and uniform bucket-level access.

## Event image storage

For local event image work, add `storage` to the emulator startup command and set `FIREBASE_STORAGE_EMULATOR_HOST=127.0.0.1:9199` when starting Next.js. The app uses the demo project’s local bucket. Run `npm run test:event-images` for image validation and `npm run test:event-image-storage` against the Storage emulator for upload, retrieval, and deletion.

For live media, set the server-only `FIREBASE_STORAGE_BUCKET` to the name of the private Firebase bucket. Apply `storage.rules` to that bucket and give the server service account permission to create, read, and delete objects. Enable uniform bucket-level access and enforce public access prevention. Image objects are written without download tokens or public URLs. [Storage emulator](https://firebase.google.com/docs/emulator-suite/connect_storage) · [Public access prevention](https://cloud.google.com/storage/docs/public-access-prevention) · [Uniform bucket-level access](https://cloud.google.com/storage/docs/uniform-bucket-level-access)

### Host image API

From `/host/events`, use **Manage images** to open the owner-only image editor. Upload an event photo, add or remove private reference images, and optionally provide descriptions that serve as alt text. On the event page, the photo is visible to active members and reference images are shown to confirmed guests.

`POST /api/host/events/{eventId}/media` requires the event owner’s verified session, the app’s origin, and `multipart/form-data`. Send `kind` as `photo` to add or replace the event photo or `reference` to add a reference image. Each event can have up to five images total. Replacing the photo uses its existing slot. Send one `image` file (JPEG, PNG, or still WebP, at most 3 MB) and an optional `alt` description of up to 200 characters. Success returns `201` with `{ id, kind, alt }`. Storage paths stay on the server. Failed validation leaves saved images intact.

`DELETE /api/host/events/{eventId}/media?imageId={id}` requires the same session and origin. It removes a reference image and returns `204`. The event photo is replaced with `POST`. Image edits update the Firestore media record and save an audit entry together. Detached objects are deleted after the edit commits. Storage deletion failures or an uncertain Firestore commit can leave a private object for later cleanup.

Errors return `{ code, message }`. Expect `400` for invalid input, `401` for a missing or invalid session, `403` for the wrong origin, `404` for unavailable media or a non-owner, `409` with `image_limit_reached` when the event is full, `413` for an oversized image, `415` for a non-multipart upload, and `503` when media editing is unavailable. Responses use `Cache-Control: no-store`.

With Next.js and all three Firebase emulators running, run `npm run test:host-event-media` to exercise media uploads, removals, and viewer access.

### Event image reads

`GET /api/events/{eventId}/media/{imageId}` returns a WebP to a verified viewer with current access. Owners and active event members can read the event photo. The photo also serves as the listing banner for verified viewers who can discover the event. Reference images require ownership or a current confirmed RSVP. The image response uses `Cache-Control: private, no-store` and returns `401` for a missing session, `404` for unavailable or inaccessible images, and `503` when media is unavailable.

Owner and active guest views add a `photo` summary when a photo is set. For owners and confirmed guests, `details.referenceImages` lists any reference image summaries. Each summary contains `{ id, kind, alt }`. The browser requests image bytes from the route above.

## Auth interface

- `POST /api/session` accepts JSON with an `idToken` from Firebase sign-in. Success returns `204` and sets an HTTP-only session cookie. On protected requests the server verifies the Firebase credential and checks for an active Firestore session record.
- `DELETE /api/session` deletes the current session record and clears the cookie. Success returns `204`. A temporary revocation failure returns `503` so the browser can retry. Other sessions for the same account stay signed in.
- Both methods require the app’s origin. Error responses contain `code` and `message` fields. A request to `/account` without a valid session redirects to sign-in.

## Create a private event locally

With Next.js and both Firebase emulators running, sign in and find your test account’s UID in the local [Authentication emulator](http://127.0.0.1:4000/auth). Approve it with the emulator-only command.

```sh
npm run approve:test-host -- <host-uid>
```

From the signed-in homepage, open **Your account**, then **Manage your events**, and create an event. Enter a date and time in your browser’s time zone or mark it TBA. Leave capacity blank for unlimited RSVPs. The event appears in **Your events**, with a link to **Manage guest invites**. Run `npm run test:host-events` to check approval, event ownership, retries, invite redemption, and RSVP.

For a live pilot, the project owner provisions approval using trusted Firebase administration. Create a document named with the approved account’s Firebase UID in the `hostAccounts` Firestore collection. Set its `profileId` string to a unique, lowercase UUID v4, for example one generated by `node -p 'require("node:crypto").randomUUID()'`. The document’s presence grants access to the host event list and creation. The application derives event ownership from that account’s verified session.

Before rolling out host profiles, add a different generated `profileId` to each existing approved host document that lacks one. Keep the stored ID when updating approval or changing the display name so existing profile URLs keep working. In the emulator, rerun `npm run approve:test-host -- <host-uid>` to fill in a missing ID while preserving the other host fields.

## Connect Spotify as a host

Open **Your account**, then **Manage your events**, and select **Connect Spotify**. Sign in to your allowlisted Spotify account and approve access. The dashboard shows the saved connection and offers **Reconnect Spotify**. If authorization fails, follow the recovery message and retry from the dashboard. You can create events before connecting.

Taal requests permission to find owned playlists, including private and collaborative playlists, and to manage public and private playlists for later track approvals. If you connected before Taal requested those permissions, use **Reconnect Spotify** to grant them.

**Public Spotify playlists are allowed.** A playlist named after a private event can reveal the event name and tracks on Spotify. If you need a private playlist, create it in Spotify, verify its visibility there, and link it to the event before approving requests.

Under **Your events**, open **Manage Spotify playlist**, choose a playlist you own, and select **Save playlist**. Open the same page again to see the linked playlist or replace it. If Spotify needs to be reconnected, use **Manage Spotify connection** to return to the account controls.

Saving a playlist also attempts to load its tracks. Use **Refresh tracklist** after editing the playlist in Spotify or to retry a failed sync. The page shows the last successful result for the linked playlist, even if Spotify is temporarily unavailable.

### Configure and verify the pilot

1. In the Spotify Developer Dashboard, add each pilot host’s Spotify account to the app’s users list. Set `SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET` in the server environment.
2. Register the exact callback URI, `<TAAL_APP_ORIGIN>/api/host/spotify/callback`. For local Spotify authorization, register `http://127.0.0.1:3000/api/host/spotify/callback`, set `TAAL_APP_ORIGIN=http://127.0.0.1:3000`, and open the dashboard on that same origin so the session cookie reaches the callback.
3. In separate browser profiles, sign in as two different approved Taal hosts and authorize a different allowlisted Spotify account for each. Check that both dashboards show **Spotify connected**. Reconnect one host and confirm that the other stays connected. In a private Firebase Admin view, verify that each host’s `spotifyConnections` record has its own Spotify account ID and that the second host’s record is unchanged.

[Spotify user allowlist](https://developer.spotify.com/documentation/web-api/concepts/quota-modes#adding-a-user-to-your-apps-allowlist) · [Spotify redirect URIs](https://developer.spotify.com/documentation/web-api/concepts/redirect_uri)

### Spotify connection API

`POST /api/host/spotify` takes no body. It requires the app’s origin and an approved host’s verified session. Success returns `200 { authorizationUrl }`, which the dashboard opens in the same browser. Error responses contain `{ code, message }`. Expect `401 sign_in_required`, `403 invalid_origin` or `host_approval_required`, and `503 spotify_unavailable`.

Spotify calls `GET /api/host/spotify/callback` with `state` and either `code` or `error`. State expires after ten minutes and belongs to the Taal session that started the flow. Starting again replaces the previous attempt. The callback normally returns `303` to `/host/events?spotify=<outcome>`. It returns `503` if the app origin is unavailable. The dashboard reads the saved connection from Firestore. It shows recovery text for `sign_in_required`, `invalid_attempt`, `authorization_denied`, `authorization_failed`, `account_unavailable`, and `spotify_unavailable`. A host whose session ended can sign in again and restart from the dashboard. Tokens stay on the server.

Run `npm run test:spotify` with the Auth and Firestore emulators and Next.js running on the default local test origin. Start Next.js with `SPOTIFY_CLIENT_ID=test-client` and `SPOTIFY_CLIENT_SECRET=test-secret` for these tests. The suite simulates Spotify and checks session binding, reconnect isolation, playlist saves, playlist creation and track adds on approval, and guest visibility. `tests/spotify/song-request-adds.test.mjs` covers adds with a stale tracklist, a recovered playlist, relinked tracks, concurrent approvals, relinks during an approval, each Spotify failure, and removals during an approval.

### Event playlist API

`GET /api/host/events/{eventId}/spotify-playlist` requires the event owner’s verified session and current host approval. Pass `offset` from the previous page’s `nextOffset`, or omit it to start at the first page. Success returns `200 { savedPlaylist, tracklist, choices, warning }`. The saved selection is `{ id, name }` or `null`. The tracklist contains `{ id, name, artists: string[] }` entries in playlist order. It is `null` until the linked playlist has synced and `[]` after a successful empty sync. Choices are `{ playlists: [{ id, name }], nextOffset }`, where `nextOffset` is a number or `null`. A page can contain no owned playlists and still have a next page.

A Spotify failure still returns the saved selection. When choices cannot load, `choices` is `null` and `warning` contains `{ code, message }` with `spotify_reconnect_required` or `spotify_unavailable`. On the first page, `playlist_unavailable` warns that the saved playlist is no longer available to the connected account. The host can still choose a replacement from the returned choices. When there is no warning, `warning` is `null`.

`PATCH /api/host/events/{eventId}/spotify-playlist` requires the same session and approval, the app’s origin, and a JSON body containing only `{ playlistId }`. Taal verifies ownership in Spotify and returns `200 { savedPlaylist: { id, name } }` after saving to the event. A failed save preserves the current selection. Saving uses Spotify reads and writes the selection only to Firestore. Guest listings and event responses omit the selection.

`POST /api/host/events/{eventId}/spotify-playlist` requires the same session, approval, and origin, and a JSON body containing only `{ playlistId }` for the currently linked playlist. Success returns `200 { tracklist }` with the newly saved tracks. A failed refresh preserves the last successful result for the current link. Guest listing and event responses omit the tracklist and Spotify link.

Error responses contain `{ code, message }`. Expect `400 invalid_input`, `401 sign_in_required`, `403 host_approval_required` or `invalid_origin`, `404 event_unavailable` for a missing event or a non-owner, and `415 invalid_content_type`. Saves and refreshes can return `409 spotify_reconnect_required` or `playlist_unavailable` and `503 spotify_unavailable` for a temporary Spotify failure or a concurrent reconnect. A refresh can return `409 tracklist_changed` if the requested link is stale, the host relinks during the refresh, or another refresh publishes first. All operations can return `503 events_unavailable` during a server failure. Responses use `Cache-Control: no-store`.

### Tracklist sharing API

From the Spotify playlist page, open **Share the tracklist** to reach `/host/events/{eventId}/tracklist-sharing`. The owner chooses who besides them can see the synced tracklist and the playlist link: only the owner, selected confirmed guests, or all confirmed guests. By default, only the owner sees these in Taal. This setting does not change playlist visibility on Spotify. Selected sharing excludes other confirmed guests. All-confirmed sharing includes guests confirmed later, such as waitlist promotions. Confirmed guests it is shared with see a **Tracklist** section with the playlist link on the event page. Listing previews and the event view are unchanged.

`GET /api/host/events/{eventId}/tracklist-sharing` requires the event owner’s verified session. Success returns `200 { name, mode, confirmedGuests }`. `mode` is `private`, `selected`, or `confirmed`. Each confirmed guest is `{ participantId, label, selected }`, where `label` is the verified sign-in email or phone number.

`PUT /api/host/events/{eventId}/tracklist-sharing` requires the event owner’s verified session, the app’s origin, and JSON `{ mode, participantIds? }`. Send unique confirmed participant IDs, at least one and up to 500, only with `selected`. Other modes omit `participantIds` or send an empty list. The change replaces the previous choice in a transaction that checks each selected guest is still confirmed and records an audit entry. Success returns `200 { mode, selectedCount }`. A selected guest stays selected for their current membership only. After cancellation or removal they lose access, and if they rejoin the owner must select them again.

`GET /api/events/{eventId}/tracklist` returns `200 { playlist, tracklist }` to the owner or to a confirmed guest the tracklist is shared with. `playlist` is `{ name, url }` with the `https://open.spotify.com/playlist/{id}` link, or `null` when no playlist is linked. `tracklist` lists `{ id, name, artists }` in playlist order, or is `null` until the linked playlist has synced. Responses never include who requested a track. Membership, confirmation, and sharing are checked in the same read as the tracklist, so withdrawn sharing and lost confirmation block the next request.

Errors return `{ code, message }`. All three endpoints return `401 sign_in_required` without a session and `503` (`events_unavailable` or `tracklist_unavailable`) on a server failure. The owner endpoints return `404 event_unavailable` to anyone but the owner, and `PUT` can return `400 invalid_input`, `403 invalid_origin`, `409 stale_selection` when a selected guest is no longer confirmed, and `415 invalid_content_type`. The guest endpoint returns `404 event_unavailable` for accounts without active membership, `403 confirmed_rsvp_required` for members without a confirmed RSVP, and `403 tracklist_not_shared` when the owner has not shared the tracklist with the guest. Responses use `Cache-Control: private, no-store`. The sharing choice is stored at `events/{eventId}/tracklistSharing/current`.

With Next.js and both Firebase emulators running, run `npm run test:tracklist-sharing` to verify owner-only changes, selected and all-confirmed sharing, promotions, revocation, and that guests receive only track IDs, names, and artists.

### Guest track search API

Confirmed guests see **Request a song** at the end of the event page. They can search by title or artist or paste a Spotify track link into the same field, choose one result, and retry after a failure. The choice stays on the page until the guest requests it or picks another song. A new search or link lookup clears it, so a failed or unavailable link never leaves an earlier song selected. `GET /api/events/{eventId}/track-search?q={query}` requires a verified session. Send exactly one `q` of up to 100 characters. The server collapses whitespace and rejects control and format characters. Before contacting Spotify, it checks that the caller is an active, unblocked guest with a confirmed RSVP. Hosts searching their own events are refused. Taal searches with its own app credentials (`SPOTIFY_CLIENT_ID` and `SPOTIFY_CLIENT_SECRET`) and caches the client-credentials token on the server. Browsers never receive Spotify credentials.

Success returns `200 { tracks }` with up to ten tracks in Spotify's order. An empty array means nothing matched. Each track has this shape, which pasted track links and song requests also use.

| Field | Value |
| --- | --- |
| `id` | Spotify catalog track ID of 22 base62 characters. |
| `name` | Track title. |
| `artists` | Artist names in credit order. |
| `album` | Album name or `null`. |
| `imageUrl` | Small album cover on Spotify's image CDN or `null`. |
| `durationMs` | Length in milliseconds or `null`. |
| `url` | `https://open.spotify.com/track/{id}`, built from the ID. |

Errors contain `{ code, message }`. Expect `400 invalid_input` for a missing, repeated, blank, or invalid query, `401 sign_in_required`, `403 confirmed_rsvp_required` for an event member without a confirmed RSVP or the event's host, and `404 event_unavailable` for an unknown event or an account without active membership. Each guest can make 30 lookups per minute for each event, shared between searches and pasted track links. Further lookups return `429 rate_limited` with a `Retry-After` header in seconds. `503 spotify_unavailable` means Spotify failed or Taal's Spotify credentials are missing. `503 track_search_unavailable` means Taal could not check access. Guests can retry any of these failures. Responses use `Cache-Control: no-store`.

### Guest track link API

`GET /api/events/{eventId}/track-link?url={link}` resolves a pasted Spotify track link into the track shape above. It requires a verified session and exactly one `url` of up to 512 characters. The server reads the track ID from the text and never requests the pasted URL. It accepts these forms.

- `https://open.spotify.com/track/{id}`, with an optional trailing slash, query such as `?si=…` or `?context=…`, or fragment.
- The same path with a locale segment, such as `/intl-de/track/{id}`, or an `/embed/track/{id}` path.
- The same links over `http` or without a scheme, such as `open.spotify.com/track/{id}`. Taal still only reads the ID.
- `spotify:track:{id}`.

The ID must have 22 base62 characters. Other hosts, lookalike hosts, user info, explicit ports (including default ones), encoded or non-ASCII dots in the host, `.` or `..` and extra path segments, whitespace, and albums, playlists, artists, episodes, or shows are refused. Short `spotify.link` and `spotify.app.link` links are refused too, because resolving them means following a redirect. The guest is asked to open the link and copy the `open.spotify.com` track link instead. The event page applies the same checks before sending a request.

After the access checks and rate limit used by search, the server reads `GET https://api.spotify.com/v1/tracks/{id}?market=US` with Taal's app token. The U.S. market makes Spotify report whether the track is playable for Taal's U.S. guests. Spotify can also relink the track to a playable copy with another ID. Taal then returns that copy, with or without Spotify's `linked_from` field, which Spotify's February 2026 changes list as removed. Taal refuses the answer only when `linked_from` names a different requested ID. Success returns `200 { track }`. Errors contain `{ code, message }`. Expect `400 invalid_track_link` for a missing, repeated, or unusable link, and `404 track_unavailable` when Spotify has no catalog track for the ID or marks it unplayable in the U.S. The other errors match search: `401 sign_in_required`, `403 confirmed_rsvp_required`, `404 event_unavailable`, `429 rate_limited` with `Retry-After`, `503 spotify_unavailable`, and `503 track_search_unavailable`. Responses use `Cache-Control: no-store`.

### Song request API

After choosing a song, the guest enters a first name or nickname and selects **Request this song**. The name carries over when they choose another song. The page reports a new or repeated request and offers a retry for rate limits and temporary failures. Access errors refresh the page. Only the event host sees the name. After the server saves the request, the page shows a confirmation with the saved song, the saved name, and the event details from the response, and moves keyboard focus to it. The start time and venue show TBA until the host announces them. Only a successful response carrying the saved request shows the confirmation.

`POST /api/events/{eventId}/song-requests` requires a verified session, the app’s origin, and JSON `{ trackId, name }` with no other fields. `trackId` is a Spotify track ID of 22 base62 characters. Taal reads the track details from Spotify itself, so the browser cannot supply them. The name must fit on one line and contain a letter, number, or symbol. The server normalizes it to NFC, trims it, and collapses inner spaces. After that it can have up to 40 characters, counted as Unicode code points. Control characters and invisible format characters such as bidi overrides are refused. The zero-width joiner is allowed for emoji sequences.

The server also screens every name for obvious slurs, including names sent directly to the API. Screening folds the name to lowercase ASCII by applying NFKC, removing accents, and mapping common digit, symbol, and Cyrillic or Greek lookalikes. It matches a term as a whole word, with punctuation, symbols, and emoji inside a word treated both as joiners and as separators, or as spaced-out letters of at most two per word joined together. A name followed by an initial, or two ordinary words that happen to spell a term, pass. Whole-word terms allow stretched vowels and a plural ending but not doubled consonants, so surnames like that pass. Only a few long terms also match, fully stretched, anywhere in the name with every separator removed. Terms that are also common given names or nicknames are left out, since a whole-word match cannot tell them apart. The term list lives in a server-only module and is never sent to browsers. A flagged name returns `400 invalid_input` with `fields: { "name": "flagged" }` and the message “Choose a different name.” It creates no request. The event page keeps the song selected and moves focus to the name field, so the guest can send the same song with another name. Screening runs with the other input checks, before access checks, so a flagged attempt uses none of the lookup budget. It catches casual disguises, not every deliberate misspelling.

The server first checks that the caller is an active, unblocked guest with a confirmed RSVP and counts the submission against the guest’s shared 30-per-minute lookup budget. It returns an existing request for the same account and track without contacting Spotify, unless Spotify relinked the track, in which case a repeat sent with the original ID is matched after the lookup. Otherwise it reads the track with the U.S. market as described for track links. It then checks membership, the confirmed RSVP, and whether the event accepts requests again in the transaction that stores the request. A page opened before the guest canceled, was removed or blocked, or before requests closed cannot submit.

Each browser can create 5 new requests per event in a 10-minute window. The window starts with the browser's first counted request, and the count resets when it ends. A browser is identified by its Taal session: each sign-in gets its own session, so another browser signed in to the same account has a separate limit. Signing out and back in starts a new session. The transaction that stores a request also checks and advances the count, so simultaneous submissions cannot pass the limit. Only newly created requests count. Repeated requests for a track the account already requested, invalid or flagged input, and other refusals do not. Over the limit, the server returns `429 rate_limited` with `Retry-After` in seconds and a message that differs from the lookup budget's, and it stores nothing. A browser already at its limit is refused before the Spotify lookup, though the attempt still uses one lookup from the budget. The event page keeps the song and name, holds back sending until the wait ends so repeated clicks spend no lookups, then says the guest can try again and offers **Try again**. The counts live at `events/{eventId}/songRequestBursts/{browserKey}` as `{ count, expiresAt }`, where `browserKey` is a SHA-256 hash derived from the session record ID. Enable Firestore TTL on the `songRequestBursts` collection group's `expiresAt` field to delete ended windows.

Each guest can have 200 requests per event, across all their browsers. The count lives on the guest's participant document as `songRequestCount`. The transaction that stores a request checks and advances it, so simultaneous submissions cannot pass the limit. A guest without the field, such as one whose requests were saved before it existed, has their saved requests counted first. At the limit, a new request returns `409 guest_limit_reached` and stores nothing. The attempt still uses one lookup, because a repeat of a relinked track is only recognized after it. Repeats still succeed. When the host removes a request, the same transaction lowers the count. Ending the guest's attendance clears it.

A new request returns `201 { request, event }`. Repeating a request for the same track returns `200 { request, event }` with the saved request and creates nothing, including after requests close. `request` is `{ track, name, createdAt }`, with the track shape above and an ISO timestamp. The response never contains other guests’ names.

After the request is saved or found, the server reads the event again with the same access rules as the event page. `event` is `{ name, details }` for a guest whose RSVP is still confirmed, with `details` in the shape of the event view API: `startAt`, the announced optional fields, and reference image summaries (`{ id, kind, alt }`), with unset fields omitted. `event` is `null` if the guest lost confirmed access after the request was saved or the detail read fails. The request stays saved, and the page refreshes to the current event view. Error responses never include `request` or `event`.

Errors contain `{ code, message }`. Expect `400 invalid_input` with `fields` such as `{ "trackId": "invalid" }` or `{ "name": "blank" | "too_long" | "invalid" | "flagged" }` for malformed JSON or invalid input, `401 sign_in_required`, `403 invalid_origin`, `403 confirmed_rsvp_required` for an event member without a confirmed RSVP or the event's host, `404 event_unavailable`, `404 track_unavailable`, `409 song_requests_closed`, `409 guest_limit_reached`, `415 invalid_content_type`, `429 rate_limited` with `Retry-After` for the lookup budget or the per-browser limit, `503 spotify_unavailable`, and `503 song_requests_unavailable`. Responses use `Cache-Control: no-store`.

Requests are stored at `events/{eventId}/songRequests/{participantId}_{trackId}`, where `participantId` is the guest's event participant ID. The ID allows one request per account and track. A guest can have up to 200 requests per event, each for a different track. Each record holds `uid`, `participantId`, `trackId`, the server's `track` snapshot, `name`, and `createdAt`. When Spotify relinks a track to a playable copy, Taal stores the request under the returned ID and keeps the ID the guest asked for in `requestedTrackId`. When a guest cancels or is removed, the same transaction deletes their requests for that event. Other guests’ requests and the linked Spotify playlist stay as they are. A guest who rejoins starts with no requests, and an ongoing per-browser limit still applies. Firestore caps a transaction at 10 MiB, counting the index entries it deletes, so `firestore.indexes.json` turns off indexing for the request fields no query uses. At an estimated 2.2 KB per request, one transaction can delete about 4,700 requests. A capacity change shares that room across every guest it removes. Past it, the change fails and nothing is saved. With at most 200 requests per guest, one guest always fits, and so does removing about 20 guests who are all at the limit. Deploy the Firestore indexes before the app. Requests are open unless the event has `songRequestsClosedAt` set.

`GET /api/host/events/{eventId}/song-requests` returns `200 { requests, truncated, availability }` to the event owner, with up to 500 requests oldest first. `truncated` is `true` when more requests exist past the limit. `availability` is described under closing song requests below. Each request is `{ id, name, track, createdAt, version }`, where `id` is `{participantId}_{trackId}` and `version` identifies the specific submission. Only the owner receives guests’ names. Other accounts and unknown events get `404 event_unavailable`. Expect `401 sign_in_required` without a session and `503 song_requests_unavailable` on a server failure. Responses use `Cache-Control: private, no-store`.

`GET /api/host/events/{eventId}/song-requests/review` takes no query parameters and requires the event owner's verified session. A ready queue returns `200 { status: "ready", eventName, tracks, linked }`. Each row contains `track: { id, name, artists }`, `requestCount`, and `submissions: [{ id, name, createdAt, version }]`. The submission ID matches the flat list, and `createdAt` is an ISO 8601 UTC timestamp. Pending rows are ordered by their first submission. Linked rows follow the synced playlist order. Submissions within each row are oldest first. Counts include all saved requests and linked tracks stay visible at zero requests. An event without a playlist has a ready queue. A linked playlist that has never synced returns `200 { status: "tracklist_sync_required", eventName }`. The review uses the last successful sync and does not contact Spotify.

Review responses use `Cache-Control: private, no-store`. Errors return `{ code, message }` with `401 sign_in_required`, `404 event_unavailable` for an invalid or missing event or a different account, or `503 song_requests_unavailable` on a server failure.

Open **Review song requests** from the host events page to review pending tracks and the synced playlist. Expand a track’s requests and select **Remove request** beside the submission. The last removal clears a pending track or leaves a linked track with zero requests.

`DELETE /api/host/events/{eventId}/song-requests/{requestId}?version={version}` requires a verified session and the app’s origin. Send the ID and opaque version from the owner’s request list. Only the event owner can remove a submission. Success returns `204` even if the submission is already absent. Other submissions and tracks already on Spotify stay in place.

Errors use `{ code, message }` with `400 invalid_input` for an invalid ID or version, `401 sign_in_required`, `403 invalid_origin`, `404 event_unavailable` for an unknown event or a caller who does not own it, `409 request_changed` if the guest submitted the track again, and `503 song_requests_unavailable` on a server failure. Refresh the list after removal or a conflict. Responses use `Cache-Control: private, no-store`.

Run `npm run test:song-request-input` to check name validation, screening, input parsing, and the per-browser window without emulators. With Next.js and both emulators running, run `npm run test:song-requests` to check storage, duplicates, access rechecks, closed requests, the per-browser and per-guest limits, both owner-only reads, single-submission removal, and request deletion when a guest leaves. Run `npm run test:song-request-details` to check the event details returned with a saved request and that losing confirmed access stops the detail read.

### Approving song requests

On `/host/events/{eventId}/song-requests/review`, the owner selects pending tracks and chooses **Add selected**. When the event has no linked playlist, Taal creates a Spotify playlist named after the event in the owner's connected account and links it. Taal requests private visibility, but Spotify may make the playlist public. The review page warns the owner before approval that the event name may be visible on Spotify. Taal then adds the selected songs to the event's current playlist in the order selected. Songs already on the playlist aren't added again. After a confirmed add, the page refreshes, clears the selection, moves focus to the synced tracklist heading, and shows and announces the result right below that heading. A failure shows and is announced right after the **Add selected** button. The page scrolls the result into view if it is off screen. Unselected requests stay pending. Changing the selection and removing a submission are unavailable while an approval runs.

`POST /api/host/events/{eventId}/song-requests/approve` requires the event owner's verified session, current host approval, the app's origin, and a JSON body containing only `{ trackIds }`: 1 to 100 distinct Spotify track IDs, each with a request for this event and not in the synced playlist. Success returns `200 { playlist: { id, name }, created, added, alreadyPresent }`. `created` is `true` when this approval created the playlist and `false` when the event already had one. An existing link, including one the owner saves while creation is in progress, is kept. `added` lists the selected track IDs Spotify confirmed adding. `alreadyPresent` lists those Taal skipped because the song was already on the playlist. Submitting requests and reading the review list never create a playlist or add tracks.

A song is already present when any of its track IDs is on the playlist. A request stores the ID the guest chose (`requestedTrackId`) and the playable ID Spotify returned (`trackId`), and requests sharing either ID count as one song, as in the song counts. The review list and the pending check use the same rule, so a request whose relinked ID is on the playlist appears under the synced tracklist with its count instead of staying pending. When two selected requests are one song, Taal adds it once.

The review list shows one row per song, like `GET /api/host/events/{eventId}/track-requests`. A pending song is listed under its earliest request's track. Each row counts every account once, so a guest who requested two IDs of one song counts as 1, while the row lists both submissions so each can be removed. Participant IDs stay server-side beyond what submission IDs already contain.

Errors return `{ code, message }`. Expect `400 invalid_input`, `401 sign_in_required`, `403 invalid_origin` or `host_approval_required`, `404 event_unavailable` for an invalid or missing event or a different account, and `415 invalid_content_type`. `409 tracks_not_pending` means a selected track has no request or is already in the playlist. `409 tracklist_sync_required` means a linked playlist has never synced. `409 playlist_creation_in_progress` or `409 playlist_add_in_progress` means another approval is creating the playlist or adding tracks, or that Taal is still waiting out an earlier add it couldn't confirm. Both include a `Retry-After` header in seconds. `409 tracklist_changed` means the owner relinked or refreshed the playlist during the approval. If it happens after Spotify confirmed the add, the message says so, and Taal keeps the newer link and tracklist instead of saving its result. `409 playlist_unavailable` means the linked playlist was deleted, is no longer owned by the connected account, or belongs to a different Spotify account than the one connected. Spotify failures return `409 spotify_reconnect_required` when Spotify isn't connected or authorization was revoked, `429 spotify_rate_limited` with `Retry-After` when Spotify limits the create or add request, `503 spotify_add_unconfirmed` with `Retry-After` when Taal couldn't confirm whether Spotify added the songs, `503 playlist_read_too_slow` when Spotify didn't return the whole playlist within the read budget, and `503 spotify_unavailable` when Spotify is down, limits the account or playlist reads, or the owner reconnects during the approval. A server failure returns `503 events_unavailable`. If Spotify refuses a write, Taal keeps the error and syncs any selected songs already found during the initial read. The rest stay pending. A connection made before Taal asked for the playlist-modify scopes gets `409 spotify_reconnect_required` before any Spotify request, because Taal checks the stored scopes first. A playlist created before a failed add stays linked. Responses use `Cache-Control: no-store`.

Spotify calls can't run inside a Firestore transaction, so one approval at a time reserves creation on the event for up to two minutes, longer than its Spotify requests can take before they time out. It then creates the playlist and saves the link in a transaction. That transaction rechecks ownership, the reservation, and the Spotify connection, and it checks that no playlist was linked meanwhile. A failure releases the reservation right away. Spotify documents no idempotency key for creating playlists. Each attempt writes a `Ref` marker into the playlist description. If an attempt's outcome is unknown, a retry in the same Spotify account looks for its marker in the first 100 of the account's playlists before creating another. Unknown outcomes include a timeout, a Spotify server error, or a process that stopped while holding the reservation. A duplicate playlist is still possible: Spotify documents playlist descriptions as sometimes `null`, the playlist might not be in the first 100, Taal keeps the markers of only the last five unknown attempts, or the owner can reconnect a different account between attempts. A playlist created just before the owner linked one manually, or before a reconnect, stays in Spotify unlinked. The owner can delete such a playlist in Spotify.

Adding tracks uses a separate reservation on the event, `spotifyPlaylistAdd`, held for up to two minutes. Before reserving, Taal checks ownership, that each selected request is pending, and that the connected Spotify account matches the link. With the reservation held, it reads the whole playlist from Spotify, so a stale saved tracklist or a recovered playlist that already has tracks doesn't cause duplicates. It then sends one `POST /v1/playlists/{id}/items` request of up to 100 track URIs. The read has an 80-second budget and the add a 10-second timeout, which leaves 30 seconds of the lease for saving and clock skew. A playlist that can't be read within the budget fails with `503 playlist_read_too_slow` before anything is added. This usually means the playlist is very large, so retrying may not help. Link a smaller playlist, or retry later if Spotify was only slow. The save transaction then replaces the synced tracklist with the playlist read plus the added songs. It saves only if the link and tracklist revision are unchanged since the approval started.

Spotify documents no idempotency key for adding tracks. When the outcome is unknown, such as a timeout, a network failure, a Spotify server error, or a response without a `snapshot_id`, Taal reads the linked playlist again with a 10-second budget. It checks the original link, tracklist revision, reservation, host session and Spotify connection before saving. If every selected song is present, the normal success response applies. If only some are present, the `200` response also includes `remaining` (selected track IDs still missing) and `retryAfter` (seconds, also in the `Retry-After` header). The review page keeps the remaining songs selected. Choose **Add selected** after the wait to retry them. If the read fails or confirms nothing, Taal reports `spotify_add_unconfirmed` and leaves the selection pending. Spotify may still apply a request Taal gave up on, so Taal holds unresolved adds for 60 seconds from the failure, and approvals for the event get `409 playlist_add_in_progress` until then. Both responses tell the owner how long to wait. The hold is six request timeouts, long past the delays seen in testing, and it keeps the wait under a minute. After the hold, a retry reads the playlist again and skips songs that landed. An add that lands after the hold ends can still be duplicated by a retry. If saving the hold fails, the original reservation still runs at least 30 seconds past the add's deadline. Failures that show nothing was added (`401`, `403`, `404`, `429`, another `4xx`, or a deadline that passed before sending) release the reservation at once. Taal never retries a write automatically.

The reservation is per event. Two events linked to the same Spotify playlist can both add the same song if their owners approve it at the same moment, because each reads the playlist before the other's add lands.

Taal learns that two track IDs are the same song from a request Spotify relinked. If that request is removed, or its guest leaves, after the song is added, a remaining request under the other ID can return to pending, and approving it adds a second version of the song.

A guest can remove their submission, or leave, during an approval. The add still proceeds with the songs selected. If other submissions of that song remain, the song appears in the synced tracklist with their count. If none remain, it appears with a count of 0.

### Closing song requests

Requests start open. The event owner opens **Manage song requests** from the host events page to close or reopen them, or to set a closing time. The page at `/host/events/{eventId}/song-requests` says whether requests are open. While closed, it says whether the owner closed them or the closing time passed, and when. While a closing time is ahead and requests are open, it shows a countdown. It has a **Close song requests** or **Reopen song requests** button and a **Close requests at** date and time field in the owner’s time zone, with **Save closing time** and **Remove closing time**. The requests already made stay listed while closed. The buttons stay focusable while a change saves, and the result is announced. Other accounts get a 404.

`PUT /api/host/events/{eventId}/song-requests/availability` requires a verified session, the app’s origin, and JSON with exactly one field. Only the event owner can change it.

| Body | Effect |
| --- | --- |
| `{ "open": false }` | Closes requests now. Stores `songRequestsClosedAt` and records `event_song_requests_closed`. Closing while already closed keeps the first close time. |
| `{ "open": true }` | Reopens requests. Clears `songRequestsClosedAt`, and clears a closing time that has already passed so it can't close requests again. A closing time still ahead stays. Records `event_song_requests_reopened` when requests were closed. |
| `{ "closesAt": "2031-04-13T16:47:00.000Z" }` | Schedules the close. Send a UTC ISO time with milliseconds, after the server’s current time and at most 366 days ahead. It replaces any earlier closing time, stores `songRequestsCloseAt`, and records `event_song_requests_close_scheduled` with `closesAt`. A manual close stays in place. If an earlier closing time had already closed requests, this reopens them until the new time. |
| `{ "closesAt": null }` | Removes the closing time. If that time had already closed requests, this reopens them. Records `event_song_requests_close_cleared`. |

Success returns `200 { open, closedAt, closedBy, closesAt }`. While closed, `closedAt` is when requests closed and `closedBy` is `owner` or `schedule`; both are `null` while open. `closesAt` is a closing time still ahead, or `null`. A request that changes nothing records no audit entry. Errors contain `{ code, message }`. Expect `400 invalid_input` for a malformed body, `400 invalid_closing_time` for a time that has passed or is too far ahead, `401 sign_in_required`, `403 invalid_origin`, `404 event_unavailable` for other accounts and unknown events, `415 invalid_content_type`, and `503 song_requests_unavailable`. Responses use `Cache-Control: private, no-store`.

`songRequestsOpen(event, now)` in `src/lib/events/song-request-record.ts` is the one check for whether requests are open. Requests are closed while `songRequestsClosedAt` is set, or once `now` reaches `songRequestsCloseAt`. Callers pass the server’s current time. Guest submissions check it again inside the transaction that stores a request.

A confirmed guest’s event view includes `songRequestsOpen`. While requests are open with a closing time ahead, it also includes `songRequestsClosesAt` as an ISO time. The field is omitted otherwise. The event page then shows “Song requests close in…” with the local closing time above song search. The text updates about once a minute and isn’t a live region, so screen readers don’t announce each change. At the closing time the page shows “Checking whether song requests have closed…” and refreshes until the server reports the close, since a guest’s clock can run ahead. While requests are closed, the event page shows “Song requests are closed.” in place of song search. A page opened before the close gets `409 song_requests_closed` on submit and refreshes to show the closed state. A submission after closure creates no request and does not contact Spotify. It still counts against the guest’s lookup budget, since that check comes first. Reopening lets confirmed guests request songs again.

If requests close while a guest has the page open, “Song requests are closed.” replaces the form in a status region that was already on the page, so it is announced. Focus moves to the message only if it was in the form or song search. A page that loads already closed shows the same words as plain text. If “Request sent to the host” is on screen at that moment, it stays below the closed message, without the event details repeated. If a request is still being sent, its result is shown and announced there once the server answers: sent, not sent, or, after a server or network failure, that it couldn’t be confirmed. Reopening brings back an empty form.

With Next.js and both emulators running, run `npm run test:song-request-closure` to check owner-only closing, reopening, and scheduling, refused submissions before and after a closing time, the owner list while closed, and the guest and owner pages and countdown.

### Track request counts

Requests are grouped by event and song, and each verified account counts once per song. A song is usually one Spotify track. Relinked copies, described below, join one song. The request ID `{participantId}_{trackId}` already allows one request per account and track, so two accounts give one track a count of 2, and parallel retries leave it at 2. The same track at another event has its own count.

Counts are derived from the request documents each time they are read, not from a stored counter. That keeps them exact without a backfill for requests made before counting existed. Concurrent requests can't make them drift, and they drop as soon as a request is deleted, for example by a later removal tool. Every request is read, so counts are never cut off at the owner list's 500-request limit. `src/lib/events/track-request-counts.ts` holds `groupRequestsBySong`, which returns each song's track IDs and its requests earliest first, and `readTrackRequestCounts(transaction, eventRef, event)` for host tools that act on the same snapshot after their own permission check.

Counts are split by the last synced tracklist of the linked playlist. A requested track already on that tracklist only gains a count: it gets no review row, and guest requests never write to Spotify. Other requested tracks need the owner's review. When the host adds or removes tracks in Spotify, the split follows on the next tracklist sync. Linking a different playlist clears the tracklist until it syncs, so every requested track needs review until then.

Spotify can relink a requested track to a playable copy with another ID. The request is then stored under the copy's ID, and Taal also stores the ID the guest asked for as `requestedTrackId`. Guests never receive that field. Counting groups requests by song: every track ID joined through those links, including chains such as X relinked to Y and a later request for Y relinked to Z. Each account counts once per song. If any of a song's IDs is on the synced tracklist, the whole song counts on exactly one playlist row, at the earliest of its IDs in playlist order, and other copies on the playlist show no count. `onPlaylist[].trackId` is always that ID on the playlist. Otherwise the song gets exactly one review row, whose `trackId`, `track`, and `firstRequestedAt` come from the song's earliest request, with ties broken by track ID. No song appears in both lists. Requests saved before `requestedTrackId` existed link nothing, so each stored ID stays its own song. A request made directly with a copy's ID joins the original's song only when another request links the two IDs.

`GET /api/host/events/{eventId}/track-requests` returns `200 { review, onPlaylist, tracklistSynced, totalRequests }` to the event owner. `review` lists requested tracks not on the tracklist as `{ trackId, track, requestCount, firstRequestedAt }`, most requested first and then oldest first, with the track details from the earliest request. `onPlaylist` lists `{ trackId, requestCount }` for requested tracks on the tracklist, in playlist order. `tracklistSynced` is `false` when no playlist is linked or the linked playlist hasn't synced since it was linked. `totalRequests` counts every stored request. The response never contains guests' names or account IDs. Errors contain `{ code, message }`: `401 sign_in_required`, `404 event_unavailable` for other accounts and unknown events, and `503 song_requests_unavailable`. Responses use `Cache-Control: private, no-store`.

With the Auth and Firestore emulators and Next.js running, run `npm run test:track-request-counts` to check distinct counts under parallel retries, tracks on the playlist, per-event counts, tracklist changes and relinking a playlist, relinked track copies, requests stored before counting, counts past 500 requests, and owner-only access.

`npm run test:spotify` includes `tests/spotify/track-search.test.mjs` and `tests/spotify/track-search-cases.test.mjs`, which simulate Spotify's token and search endpoints, and `tests/spotify/guest-track-search.test.mjs`, which checks access, rate limits, and route errors. `tests/spotify/track-link.test.mjs`, `tests/spotify/track-link-cases.test.mjs`, and `tests/spotify/track-lookup.test.mjs` cover link parsing and track lookups without emulators. `tests/spotify/guest-track-link.test.mjs` checks link access, the shared rate limit, and route errors. Run the suite with the Auth and Firestore emulators and Next.js running, as described above. The route checks pass without real Spotify credentials because a confirmed guest's search then returns `503 spotify_unavailable`.

## Host display name

Approved hosts can set or update their **Host display name** under **Your account**. Listed event cards use the name saved here.

`PATCH /api/host/profile` requires the app’s origin, a verified approved host session, and a JSON body with only `{ displayName }`. The name must be nonblank, fit on one line, and be at most 120 characters after trimming. The server selects the host account from the session. A successful response is `200 { displayName }` with the saved name.

Errors contain `{ code, message }`. Expect `400 invalid_input` for an invalid body, `401 sign_in_required` for a missing or invalid session, `403 invalid_origin` for the wrong origin, `403 host_approval_required` for an account without host approval, `415 invalid_content_type` for a non-JSON request, and `503 profile_unavailable` when the service is unavailable. Responses use `Cache-Control: no-store`. Run `npm run test:host-profile` with Next.js and the Auth and Firestore emulators running.

## Host profiles

`GET /hosts/{profileId}` shows sign-in for visitors without a verified session and returns 404 to verified viewers when the ID has no approved host. The page shows the host’s display name, or **Host profile** until a name is set, and uses the shared discovery cards for that host’s listed events. Event blocks affect individual listings. A host can open their own profile from **Your account**. Host profile links on discovery cards and event previews use the opaque profile ID.

The server checks the session on direct page and navigation-data requests. The profile shows its announcements newest first alongside the display name and the viewer’s eligible listings. Approved hosts can publish from the **Announcements** section of their own profile. The host’s account ID, sign-in email and phone, and private event fields stay server-side.

### Host profile announcements API

`GET /api/hosts/{profileId}/announcements` requires a verified session and a visible host profile. It returns `200 { announcements }` with posts ordered newest first, including an empty array for a profile with no posts. Event membership and RSVP status do not affect access.

`POST /api/hosts/{profileId}/announcements` requires the app’s origin and the approved profile owner’s verified session. Send a JSON body containing only `{ text }`. Text can span multiple lines and must be nonblank and at most 2,000 characters after trimming. Success returns `201` with the saved post. Each post contains only `{ id, text, publishedAt }`, with `publishedAt` in ISO 8601 UTC format. Posts are scoped to the host profile.

Errors contain `{ code, message }`. Both methods return `401 sign_in_required` for a missing or invalid session, `404 profile_unavailable` for an unavailable profile, and `503 announcements_unavailable` when the service is unavailable. Publishing can also return `404 profile_unavailable` for a different owner, `403 invalid_origin` for the wrong origin, `415 invalid_content_type` for a non-JSON request, or `400 invalid_input` for invalid JSON or text. Responses use `Cache-Control: no-store`. Run `npm run test:profile-announcements` with Next.js and the Auth and Firestore emulators running.

## Host event interface

The host event page is `/host/events`. It redirects signed-out visitors to sign-in and returns 404 to verified accounts without host approval. It lists only events owned by the signed-in host.

`POST /api/host/events` requires a verified, approved host session, the app’s origin, and a JSON body.

| Field | Input |
| --- | --- |
| `requestId` | UUID v4 generated once per submission. Reuse it when retrying the same submission. |
| `name` | Nonblank event name up to 120 characters after trimming. |
| `startAt` | A future UTC ISO timestamp with milliseconds, or `null` for TBA. |
| `capacity` | Positive safe integer, `null`, or omitted for unlimited RSVPs. |

Creation returns `201` and `{ eventId, name, startAt, capacity }`. Retrying with the same `requestId` and event details returns `200` for the existing event. Use `/host/events/{eventId}/invites` to manage its guest links.

Errors contain `{ code, message }`, with an optional `fields` map keyed by `name`, `startAt`, and `capacity` for field validation. Expect `400` for invalid input, `401` for a missing or invalid session, `403` for the wrong origin or missing host approval, `409` for reusing a request ID with different details, `415` for a non-JSON request, and `503` when the service is unavailable. Responses use `Cache-Control: no-store`.

## Host event listing settings

From `/host/events`, choose **List event** or **Hide event** on an event you own. Events start hidden, and the page shows the saved setting after refresh. Hiding an event preserves its ordinary URL, invites, and attendance.

If you lose host approval, open **Your account** and choose **Hide event** under **Your listed events**. This section only shows listed events you own.

Open **Featured artists** on an event to enter up to three names. Eligible viewers see the names in the saved order on homepage and host-profile cards and on the locked event page. Clear all fields and save to remove the section. The names come from the host's input and work without a Spotify connection.

`PATCH /api/host/events/{eventId}/listing` requires the event owner’s verified session, the app’s origin, and a JSON body with exactly one of these fields.

| Field | Input | `200` response |
| --- | --- | --- |
| `listed` | Boolean listing visibility. | `{ listed }` |
| `featuredArtists` | An ordered array of up to three single-line strings, each up to 100 characters after trimming. Unicode control and format characters and line and paragraph separators are rejected. Blank values are ignored. Send `[]` to clear the names. | `{ featuredArtists }` with the saved names. |

Listing the event or changing its featured artists requires current host approval. The owner can send `{ "listed": false }` after losing approval. The other setting is preserved. Repeating the same setting succeeds without recording another change.

Errors contain `{ code, message }`. Expect `400 invalid_input` for an invalid body, `401 sign_in_required` for a missing or invalid session, `403 invalid_origin` for the wrong origin, `404 event_unavailable` for an unknown event, a different owner, or missing host approval for an action that requires it, `415 invalid_content_type` for a non-JSON request, and `503 events_unavailable` when the service is unavailable. Responses use `Cache-Control: no-store`. Run `npm run test:host-events` with the Auth and Firestore emulators and Next.js running.

The server-side `readEventListings` function takes a verified session (or `null`) and an optional owner UID for scoped results. It returns discoverable events as `{ eventId, name, banner?, hostDisplayName?, hostProfileId?, featuredArtists? }`. The banner uses the current event photo as `{ id, kind, alt }`, including its saved description. The host display name and profile ID come from the approved host account when present. `featuredArtists` is omitted when the event has no saved names. Signed-out viewers get an empty list, and active event blocks exclude the corresponding event. Run `npm run test:event-listings` with the Firestore emulator running to check the projection.

## Signed-in discovery

`GET /` shows the sign-in form to signed-out visitors, with a note that a first sign-in with Google or a U.S. phone number creates the account, and returns them to the homepage after verification. For verified viewers, the server renders eligible event listings using the shared listing fields and a per-viewer locked state. Owners and active guests see an unlocked card. Each card opens `/events/{eventId}`, where the server rechecks access before showing the appropriate event view. The browser loads available banners from the session-protected event image endpoint.

With Next.js and the Auth, Firestore, and Storage emulators running, use `npm run test:host-event-media` to verify homepage eligibility, event navigation, and direct banner access.

The same services run `npm run test:event-access-scenarios`, which takes one synthetic event through the pre-pilot discovery and invite checks. The results are recorded in [docs/event-access-verification.md](docs/event-access-verification.md).

`npm run test:attendance-scenarios` needs the same services. It checks last-spot races, promotion, manual lookup, re-entry, open editor pages, and every protected view after a guest leaves. The results are recorded in [docs/attendance-verification.md](docs/attendance-verification.md).

The guest request and host approval pages were reviewed on phone-sized screens with long and non-Latin content. The viewports, steps, and findings are recorded in [docs/narrow-screen-verification.md](docs/narrow-screen-verification.md).

A keyboard-only pass through invite redemption, RSVP, song search and requests, and the host's review and approval is recorded in [docs/keyboard-access-verification.md](docs/keyboard-access-verification.md).

What guests and hosts see, and what is stored, when a song request or playlist approval is interrupted or a session ends is recorded in [docs/interrupted-actions-verification.md](docs/interrupted-actions-verification.md). That pass ran locally, and the document lists what still needs the test deployment.

## Host event details interface

From `/host/events`, use **Edit details** to open `/host/events/{eventId}/details`. The editor uses `PATCH /api/host/events/{eventId}/details`. Both require the event owner’s verified session. The write also requires the app’s origin and JSON.

Send only the fields that changed. Omitted fields are preserved. Use `null` or blank text to clear an optional field. Text is trimmed and checked against these limits.

| Field | Input |
| --- | --- |
| `name` | Required when supplied. Nonblank text up to 120 characters. |
| `location` | Venue or address, up to 300 characters. |
| `description` | Up to 4,000 characters. |
| `lastEntryTime` | Up to 100 characters. Include the time zone in the text. |
| `directions` | Up to 1,000 characters. |
| `dressCode`, `idRequirements`, `plusOnePolicy`, `entrance`, `dropOff`, `stepFreeAccess`, `contact` | Up to 500 characters each. |

Success returns `200` with `{ name, ...privateDetails }`, including only the optional fields currently set. Each change saves an `event_details_updated` audit entry in `events/{eventId}/auditEntries` with the acting account, changed field names, and server timestamp, in the same transaction. An unchanged patch creates no audit entry.

Errors return `{ code, message }` with an optional `fields` map. Expect `400` for invalid JSON, unsupported fields, or invalid values, `401` for a missing or invalid session, `403` for the wrong origin, `404` for a missing event or non-owner, `415` for a non-JSON request, and `503` when editing is unavailable. Responses use `Cache-Control: no-store`.

With Next.js and both Firebase emulators running, run `npm run test:event-details` to verify validation, editor access, guest visibility, and auditing.

## Host event schedule interface

From `/host/events`, use **Edit start** to open `/host/events/{eventId}/schedule`. The editor shows the start in the browser’s time zone.

`PATCH /api/host/events/{eventId}/schedule` requires the event owner’s verified session, the app’s origin, and a JSON body with a single field, `startAt`. Use a future UTC ISO timestamp with milliseconds. The endpoint can announce a start for a TBA event or move a scheduled start.

Success returns `200` and `{ startAt }`. The change moves expirations for live guest invites that follow the event start. Manual, disabled, and already expired invites keep their saved expirations. The event, affected invites, and an `event_details_updated` audit entry with `changedFields: ["startAt"]` are saved together. Repeating the current start succeeds without writing another audit entry.

Errors return `{ code, message }` with an optional `fields.startAt` message. Expect `400` for invalid input, including a `null` start or a changed start at or before server time, `401` for a missing or invalid session, `403` for the wrong origin, `404` for a missing event or non-owner, `415` for a non-JSON request, and `503` when scheduling is unavailable. Responses use `Cache-Control: no-store`.

With Next.js and both Firebase emulators running, run `npm run test:event-schedule` to verify scheduling and invite expiration behavior.

## Guest event editing

A confirmed guest the owner granted **Edit event details** can use the same detail, schedule, and image editors as the owner: `PATCH /api/host/events/{eventId}/details`, `PATCH /api/host/events/{eventId}/schedule`, and `POST` and `DELETE /api/host/events/{eventId}/media`. Requests, validation, responses, and errors are the same as for the owner. Each saved change records an `event_details_updated` audit entry with the guest’s account as `actorUid` and queues the same attendee update emails. A rescheduled start also moves live default-expiration invite links, as it does for the owner.

`readEventEditor` in `src/lib/events/event-editor-access.ts` is the one check for these editors. It allows the owner, or a guest holding the grant with an active, unblocked membership and a confirmed RSVP. Each write repeats it inside the transaction that saves the change, so revoking the grant, canceling, or removal blocks the next write, including one sent from an editor that was already open. An image upload is also checked before the file is read and stored. Anyone else gets the owner editors’ `404` response.

On the event page, such a guest sees **Edit event details**, **Edit date and time**, and **Manage event images** links to the editor pages at `/host/events/{eventId}/details`, `/schedule`, and `/media`. Those pages hide links to owner controls. `GET /api/events/{eventId}` includes `canEditDetails: true` for a confirmed guest with the grant and omits it otherwise.

The grant gives no access to owner controls. Capacity, guests and permissions, listing and featured artists, invites, blocks, song requests, tracklist sharing, and the Spotify playlist keep checking event ownership, and their pages return 404 to editors.

With Next.js and the Auth, Firestore, and Storage emulators running, run `npm run test:guest-event-editing` to check editing as a guest, refused writes after revocation, cancellation, or removal, and refused owner controls.

## Host event capacity interface

From `/host/events`, use **Edit capacity** to open `/host/events/{eventId}/capacity`. The owner-only editor shows confirmed and waitlisted counts and offers confirmed guests as removal options when lowering capacity. It refreshes attendance after a conflict and keeps the requested limit for review.

`PATCH /api/host/events/{eventId}/capacity` requires the event owner’s verified session, the app’s origin, and a JSON body with `capacity` and optional `removeParticipantIds`. Set `capacity` to a positive safe integer or `null` for unlimited. Send unique confirmed participant IDs only when the confirmed count exceeds the new limit.

Success returns `200` with `{ capacity, promotedCount, removedCount }`. The limit, selected removals, event blocks, cleared permission grants, deleted song requests, and waitlist promotions commit together. Promotions fill open spots in waitlist order, including when the limit is cleared.

Errors return `{ code, message }`. Expect `400` for invalid input, `401` for a missing or invalid session, `403` for the wrong origin, `404` for a missing event or non-owner, `415` for a non-JSON request, and `503` when editing is unavailable. A `409` with `stale_selection` or `insufficient_selection` includes `requiredRemovals` from the current confirmed count. Reload attendance before retrying a conflict. Responses use `Cache-Control: no-store`.

With Next.js and both Firebase emulators running, run `npm run test:event-capacity` to verify capacity updates, removals, and concurrent RSVPs.

## Host event block interface

Removing a guest blocks the account for that event. From `/host/events`, use **Manage blocked accounts** to open `/host/events/{eventId}/blocks`. The owner-only page lists blocked accounts by verified sign-in email or phone number, newest block first, with a **Clear block** button for each. Clearing a block restores eligibility only. The membership stays removed with no RSVP, so the guest must redeem a live invite and submit a fresh RSVP under the usual capacity and waitlist rules. The owner can instead add the guest directly under **Add a guest** on the capacity page (`POST /api/host/events/{eventId}/guests`), which confirms them only if a spot is open and otherwise returns `409 capacity_reached`. Either way they rejoin with standard guest access. Other blocks stay in effect. A cleared account stays removed but unblocked until it rejoins, so the owner can block it again only by removing it after it rejoins.

`GET /api/host/events/{eventId}/blocks` requires the event owner’s verified session. Success returns `200 { name, blockedGuests }`. Each blocked guest is `{ participantId, label, blockedAt }`, where `label` is the account’s verified sign-in email or phone number, or `Guest` followed by the start of the participant ID, and `blockedAt` is an ISO timestamp.

`DELETE /api/host/events/{eventId}/blocks/{participantId}?blockedAt={blockedAt}` requires the event owner’s verified session and the app’s origin. Send no body, and pass the `blockedAt` value from the list unchanged. It clears that participant’s block in a transaction that rechecks ownership and changes only `blockedAt`. Success returns `204` with an empty body. Repeating a clear for the same account also returns `204`. If the account was removed again after the list loaded, its block has a newer time and the request returns `409 block_changed` without clearing it, so a stale list cannot undo a newer block. A missing or malformed `blockedAt` returns `400 invalid_input`.

Errors return `{ code, message }`. Expect `401 sign_in_required` for a missing or invalid session, `403 invalid_origin` for a clear from the wrong origin, `404 event_unavailable` for a missing event or a caller who is not the owner, `404 block_unavailable` when the participant is not blocked or was never removed, `400 invalid_input` for a missing or malformed `blockedAt`, `409 block_changed` when the account was blocked again after the list loaded, and `503 events_unavailable` if the service is unavailable. Responses use `Cache-Control: private, no-store`.

With Next.js and both Firebase emulators running, run `npm run test:event-blocks` to verify owner-only access, eligibility-only clearing, rejoining through a live invite, and concurrent clears.

## Seed an event for invite tests

With the app and both emulators running, sign in as the test host. Find that account’s UID in the local [Authentication emulator](http://127.0.0.1:4000/auth). Seed a private event using the UID, a lowercase event ID, a future UTC start timestamp or `tba`, and an optional RSVP capacity.

```sh
npm run seed:test-event -- <host-uid> demo-event 2030-09-22T00:00:00Z 30
npm run seed:test-event -- <host-uid> demo-tba tba
```

Open the printed host page while signed in as that account. Generate multiple links, copy one, and disable another. The seed command uses only the local emulators and requires an unused event ID. Run `npm run test:invites` to verify ownership, expiration, and independent disable behavior. Guest redemption is tracked in [issue #12](https://github.com/Ackberry/taal/issues/12).

## Host invite interface

The host page is `/host/events/{eventId}/invites`. It redirects signed-out visitors to sign-in and returns 404 to signed-in non-owners. Both writes to `/api/host/events/{eventId}/invites` require a verified session, the app’s origin, and JSON.

| Method | Input | Success |
| --- | --- | --- |
| `POST` | `{ slug, expiresAt? }`. Use at most 80 lowercase letters, digits, and hyphens, with no leading, trailing, or consecutive hyphens. Omit `expiresAt` to follow the event start. For manual expiration, send a future UTC timestamp in ISO format with milliseconds. | `201` and the new invite. |
| `PATCH` | `{ token }` | `200` and the disabled invite. Retrying preserves the original disable timestamp. |

Successful writes return `{ token, slug, expiresAt, expirationMode, disabledAt }`. Timestamps are ISO strings and `disabledAt` is null for links the host has yet to disable. The expiration mode is `event-start` or `manual`. The share path is `/invite/{slug}-{token}`. The last 43 characters are the URL-safe token, which indexes a Firestore record containing the event ID and the exact slug. All records represent standard guest access.

Errors return `{ code, message }`. Expect `400` for invalid input, missing expiration on a TBA event, or a past expiration, `401` for a missing or invalid session, `403` for the wrong origin, `404` for an inaccessible event or invite, `415` for a non-JSON request, and `503` when the service is unavailable.

## Guest invite redemption interface

`POST /api/invites/redeem` requires a verified session, the app’s origin, and JSON `{ invite }`. Send the full path segment after `/invite/`, including the readable slug and token. A successful response returns `200` and `{ eventId }`. Redeeming another link for the same event reuses an active membership and preserves its RSVP state.

Errors contain `{ code, message }`. Expect `400` for a missing invite value, `401` for a missing or invalid session, `403` for the wrong origin, `404` for an unavailable invite, `415` for a non-JSON request, and `503` when redemption is unavailable. After 10 attempts against matching links in a 10-minute window for the same event and account, further attempts return `429` with a `Retry-After` header in seconds. Attempts by a blocked account count toward the limit.

The browser entry point is `GET /invite/{slug}-{token}`. It checks availability on the server before showing sign-in. An invalid, expired, or disabled link returns the default 404. After Google or SMS verification, the browser reloads that same invite and sends the redemption request. On success it navigates to `/events/{eventId}`.

## Event view interface

`GET /events/{eventId}` asks signed-out guests to sign in and returns them to the same URL. Eligible verified accounts without active membership see a locked preview for listed events. A verified account without access receives the default 404. Opening the event URL does not create membership.

The page title is the event's name for the host, active guests, and preview viewers, the same people who see it in the heading. Signed-out visitors get "Sign in to view the event | Taal" for every event ID, real or not. Everyone else gets the default 404 with its default title, the same as for a missing event. The title and the page share one session and access read per request. Other pages use fixed titles that end in "| Taal", set through the title template in the root layout; host pages never include the event name. `npm run test:page-titles` checks the titles and that the name stays out of the HTML and the router payload for anyone without access.

`GET /api/events/{eventId}` requires a verified session. Active guests receive `{ name, role: "guest", rsvpStatus }`, with RSVP status `none`, `waitlisted`, or `confirmed`. Confirmed guests also receive `details` with `startAt` and the optional fields listed under the host event details interface, and `songRequestsOpen`, which is `false` while song requests are closed. While requests are open with a closing time ahead, they also receive `songRequestsClosesAt`. The event owner receives `{ name, role: "host", details }` with the same details shape. The start time is an ISO timestamp or null for TBA. Unset optional fields are omitted from the API response. The page displays TBA when `location` is unset. Both the page and endpoint use the current membership and RSVP status to determine which fields to return.

Eligible verified nonmembers receive `{ role: "preview", eventId, name, banner?, hostDisplayName?, hostProfileId?, featuredArtists? }` from the shared listing projection. The banner summary uses the existing event image endpoint, which checks listing visibility again on each request. Hidden events and active event blocks return `404` to viewers ineligible for the preview. The preview contains no RSVP status, exact start, venue, reference images, full tracklist, or Spotify playlist link.

Errors contain `{ code, message }`. Expect `401` for a missing or invalid session, `404` for a missing event or an account without access, and `503` when event data is unavailable.

## RSVP interface

`POST /api/events/{eventId}/rsvp` requires a verified session and the app’s origin. Send no request body. The server uses the event ID and the signed-in account’s membership to decide the outcome. A successful response returns `200` and `{ rsvpStatus }` with `confirmed` or `waitlisted`. Repeat submissions return the guest’s current saved status. Fetch the event view for details available to that guest.

`DELETE /api/events/{eventId}/rsvp` requires a verified session and the app’s origin. Send no request body. It cancels the signed-in guest’s confirmed or waitlisted RSVP, ends their membership, clears their permission grants, and deletes their song requests for this event. If a confirmed cancellation opens a spot, the first guest in line is promoted in the same transaction. Success returns `204` with an empty body. Repeating a cancellation while the membership is canceled also returns `204`. The former guest can access the preview if the event is listed, and a live invite lets them rejoin and submit a fresh RSVP.

After a successful cancellation, the event page is replaced by an “RSVP canceled” heading, which takes focus, and a link to Discover events. Replacing the page is what removes the private event content from view. The page beneath also refreshes, so going Back later shows the preview or the 404 instead of the event page the browser had cached. Data that Next.js embedded in the original page’s script tags stays in the document until a reload. The message exists only in that tab’s memory. Reloading or returning to the URL shows the preview or the 404, and no URL can show the message.

Errors contain `{ code, message }`. Expect `401` for a missing or invalid session, `403` for the wrong origin, `404` for an unavailable event or ineligible account, and `503` if RSVP is unavailable. Responses use `Cache-Control: no-store`.

Simultaneous RSVPs and cancellations for one event compete for the event document. Firestore retries a transaction that loses, up to 7 attempts for RSVPs instead of its default of 5. Contention alone usually resolves in under a minute; a quota error (Firestore's `RESOURCE_EXHAUSTED`) waits much longer between attempts and can take several minutes. A `503` follows only when every attempt fails. The server then logs the Firestore error code and the attempt count, never the error message, because it can name event and participant documents.

With Next.js and both emulators running, run `npm run test:rsvp` to verify access, capacity, duplicate submissions and cancellations, waitlist order, and re-entry.

## Event announcement board

Each event has a private announcement board, separate from host profile announcements. The event owner and guests with a current confirmed RSVP see an **Announcements** section on `/events/{eventId}`, newest first. The owner and guests the owner has allowed to post publish from the labeled composer in that section. Waitlisted guests, guests without an RSVP, and preview viewers see no board. A waitlisted guest who is promoted can read every earlier post. Board content never appears in the event view API, previews, discovery listings, or host profiles.

`GET /api/events/{eventId}/announcements` requires a verified session. The server checks the account’s current membership and RSVP in the same transaction as the read. It returns `200 { announcements, truncated, canPublish }` with at most the newest 100 posts, ordered newest first, including an empty array for a board with no posts. `truncated` is `true` when older posts exist beyond those 100, and the event page then notes that it shows the latest 100. `canPublish` is `true` for the event owner and for a confirmed guest the owner granted **Publish announcements** for this event. The event page shows the posting form only when it is `true`.

`POST /api/events/{eventId}/announcements` requires a verified session for the event owner or a confirmed guest holding the `postAnnouncements` grant for this event, and the app’s origin. The editing grant alone, or a grant for another event, doesn’t allow posting. The grant and the current confirmed RSVP are checked in the same transaction as the post, so revoking the grant, canceling, or removal refuses the next post, even from a page opened earlier. A guest whose grant was revoked can still read the board while confirmed. Send a JSON body containing only `{ text }`. Text can span multiple lines and must be nonblank and at most 2,000 characters after trimming. Success returns `201` with the saved post. Each post contains only `{ id, text, publishedAt }`, with `publishedAt` in ISO 8601 UTC format. Posts are scoped to the event. In the same transaction, each publication saves an `event_announcement_published` audit entry in `events/{eventId}/auditEntries` with the acting account, the announcement ID, and a server timestamp. The stored post records the author’s account as `authorUid`, which the board response doesn’t include. The entry does not copy the post text. Posts and entries remain if the author later loses the grant or leaves.

Errors contain `{ code, message }`. Both methods return `401 sign_in_required` for a missing or invalid session, `403 confirmed_rsvp_required` for an active guest without a confirmed RSVP, `404 event_unavailable` for a missing event or an account that never joined, canceled, was removed, or is blocked, and `503 announcements_unavailable` when the service is unavailable. Publishing can also return `403 posting_not_allowed` for a confirmed guest without the posting grant, including a guest whose grant was revoked after the page loaded, `403 invalid_origin` for the wrong origin, `415 invalid_content_type` for a non-JSON request, or `400 invalid_input` for invalid JSON or text. Responses use `Cache-Control: no-store`. A posting form left open after revocation shows the `posting_not_allowed` message.

With Next.js and both emulators running, run `npm run test:event-announcements` to check publishing by the owner and by guests with the posting grant, revocation, cancellation, and removal before, after, and racing a post, audit entries, per-event isolation, waitlist promotion, loss of access, and the 100-post read cap.

## Host guest confirmation

From **Your events**, open **Manage guests and capacity** for the event. Enter the guest’s sign-in email or U.S. phone number under **Add a guest**. If the event is full, save a higher capacity on the same page and submit the guest again. After too many lookups, the form shows the time when the host can try again, keeps what they typed, and says when the wait is over.

`POST /api/host/events/{eventId}/guests` requires the event owner’s verified session, the app’s origin, and JSON `{ signIn }`. Enter the full verified Google sign-in email or U.S. sign-in phone number. Email matches are case-insensitive and U.S. phone formatting is normalized. A successful request returns `200` with `{ rsvpStatus: "confirmed" }`. The guest can open the ordinary event URL without redeeming an invite. Repeating a successful addition returns the same status and consumes no extra spot.

Each host can make 60 lookups in a 10-minute window, counted across all their events. The window starts with the first counted lookup, and the count resets when it ends. Every valid request for an event the host owns counts, whether or not it finds or adds a guest. The server checks ownership and counts the lookup in one transaction before it looks up an account, so simultaneous requests can't pass the limit. The count is stored at `guestLookupAttempts/{accountKey}`, one document per host.

Errors contain `{ code, message }`. Expect `400 invalid_input`, `401 sign_in_required`, `403 invalid_origin`, `404 event_unavailable` for an inaccessible event, `404 guest_unavailable` for an ineligible or unmatched account, `409 capacity_reached` when no eligible spot remains after applying waitlist priority, `429 rate_limited` with a `Retry-After` header in seconds over the lookup limit, `415 invalid_content_type`, or `503 events_unavailable`. A rejected addition leaves attendance unchanged. Responses use `Cache-Control: no-store`.

With Next.js and both emulators running, run `npm run test:host-guests` to check account eligibility, event access, capacity, and the lookup limit.

## Host guest removal

On **Guests and capacity**, the **Guest roster** shows active guests with their RSVP status. Select **Remove** and confirm to end a guest’s membership and block them from this event. The capacity stays the same. If a confirmed place opens, the longest-waiting guest is confirmed.

`DELETE /api/host/events/{eventId}/guests/{participantId}` requires the event owner’s verified session and the app’s origin. Use the participant ID from the roster. The request takes no body.

Success returns `200` with `{ removed, promotedCount }`. A newly removed guest returns `removed: true`. The transaction clears their RSVP and permission grants, deletes their song requests for this event, records the event block, and confirms at most one waitlisted guest. Retrying an already blocked removal returns `{ removed: false, promotedCount: 0 }`.

Errors contain `{ code, message }`. Expect `400 invalid_input` for an invalid participant ID, `401 sign_in_required`, `403 invalid_origin`, `404 event_unavailable` for a missing event or non-owner, `404 guest_unavailable` for a missing or inactive participant, and `503 events_unavailable` when removal is unavailable. Responses use `Cache-Control: no-store`.

With Next.js and both Firebase emulators running, run `npm run test:host-guests` to verify event-scoped blocking and waitlist promotions.

## Guest permissions

In the **Guest roster** on **Guests and capacity**, choose **Edit permissions** on a confirmed guest’s row. Select **Publish announcements**, **Edit event details**, both, or neither, then save. After a conflict, the page reloads the roster.

`/api/host/events/{eventId}/guests/{participantId}/permissions` reads and replaces the grants held by one confirmed guest. Both methods require the event owner’s verified session. The participant ID is the 64-character ID listed for each confirmed guest. Grants are `postAnnouncements` and `editDetails`. Using either one also requires the guest’s current confirmed RSVP.

| Method | Input | Success |
| --- | --- | --- |
| `GET` | None. | `200` and `{ participantId, grants }`. |
| `PUT` | The app’s origin and JSON `{ grants }`, the complete set the guest should hold. Send unique grant names, or `[]` to remove all grants. | `200` and the saved `{ participantId, grants }`. |

Grants are returned in a fixed order. A `PUT` that adds one grant and removes another applies both together. It records an audit entry with the owner, the guest’s participant ID, and the added and removed grants. Saving the current grants writes nothing. Membership and RSVP status don’t change. Both grants are deleted in the same transaction that ends a guest’s attendance, whether they cancel, the owner removes them, or a capacity change removes them. A save that arrives afterwards returns `409 stale_selection`. Announcements and audit entries stay. A guest who rejoins, through an invite or the owner’s confirmation, starts with no grants, even if their record still held grants saved before attendance changes cleared them.

Errors contain `{ code, message }`. Expect `400 invalid_input`, `401 sign_in_required`, `403 invalid_origin`, `404 event_unavailable` for a missing event or non-owner, `415 invalid_content_type`, and `503 events_unavailable`. `GET` returns `404 guest_unavailable` when the participant has no confirmed RSVP. `PUT` returns `409 stale_selection` when the guest has lost confirmation. Reload the guest list before retrying. Responses use `Cache-Control: no-store`.

With Next.js and both emulators running, run `npm run test:guest-permissions` to check owner access, stale selections, combined changes, and grants ending with attendance.

## Event emails

A successful change to event details, schedule, event photo, or reference images records the confirmed audience and changed field labels in the same Firestore transaction. The Firebase worker resolves eligible recipients through Firebase Auth, checks their current access and contact address before delivery, and uses the ordinary event URL. Unchanged or rejected edits and host-only settings do not create email records.

Each transition to a confirmed RSVP records an RSVP confirmation email in the same transaction. This covers a direct confirmation, a host’s manual addition, and a waitlist promotion after a cancellation, a host’s guest removal or manual addition, or a capacity change. The email names the event, says the RSVP is confirmed, and links to the ordinary event URL. Repeat RSVP submissions and repeat manual additions for a guest who is already confirmed record nothing. Confirmation batches use generated IDs, so recording one never collides with an earlier record. The transaction prevents duplicates: Firestore discards writes from failed or retried attempts, and a guest who is already confirmed returns before any write. A guest who cancels and later rejoins gets a new confirmation when confirmed again.

Each event announcement, from the owner or a guest allowed to post, records an announcement email in the same transaction as the post. Recipients are fixed at publication: active, unblocked guests with a confirmed RSVP whose enabled Firebase Auth account has an email address or who saved a contact email. A guest promoted from the waitlist or who first adds an address afterwards isn't added to that post's email. Guests who cancel, are removed, or are blocked before delivery are skipped, and delivery uses the guest's latest saved address. The email says a new announcement is available and links to the ordinary event URL. It never includes the post text or its author. No batch is recorded when nobody has an address. Firebase Auth can't join a Firestore transaction, so the server checks that the caller may post, looks up the confirmed guests' accounts in groups of 100, then checks again and reads saved contacts in the transaction, looking up any guest confirmed in between. If an account lookup fails, nothing is published and the request returns `503 announcements_unavailable`, so the author can try again without a lost or duplicate post.

Each kind is stored in `eventEmailBatches` as `{ kind, eventId, recipients, state: "pending", createdAt }`, where `kind` is `event-update`, `rsvp-confirmation`, or `announcement`, in batches of at most 100 recipients, and each recipient is `{ participantId, uid, joinedAt }`. Event updates add `labels`. The worker treats batches without a `kind` as event updates. A batch with a `kind` the worker doesn't recognize is marked `unsupported` with reason `unknown_kind` and logged as `email_batch_unsupported`, so it can't hold later batches. After deploying a worker that supports it, set its `state` back to `pending` to deliver it. Each batch expands into one `emailDeliveries` record per recipient with ID `{batchId}-{participantId}`. Before sending, the worker skips recipients who are no longer confirmed or whose membership changed since the batch was recorded.

### Resend deployment

Use the Node.js 22 Functions runtime and deploy the Firestore indexes for the notification worker. The enqueuing functions need permission to enqueue Cloud Tasks, and Cloud Tasks needs permission to invoke the worker.

| Firebase Functions parameter | Value |
| --- | --- |
| `TAAL_APP_ORIGIN` | Canonical HTTPS app origin. |
| `TAAL_EMAIL_EVENT_TIME_ZONE` | The IANA time zone used by the previous worker. Keep it so existing event deliveries retain their original eligibility window. |
| `RESEND_SENDER_EMAIL` | Sender address on the verified Resend domain. |
| `RESEND_DAILY_EMAIL_LIMIT`, `RESEND_MONTHLY_EMAIL_LIMIT`, `RESEND_REQUESTS_PER_SECOND` | Positive integer caps confirmed against the pilot team's plan and sending rate. Allow for any other traffic that shares those limits. |
| `RESEND_API_KEY` | A Resend key with **Sending access**, restricted to the verified sender domain. Store it with `firebase functions:secrets:set RESEND_API_KEY --project <project-id>`. |

The worker keeps its Resend counters in `emailDeliveryControl/resend` and uses UTC calendar days and months for the local budgets. Check the pilot team's Usage page and rate limit before setting the caps. Resend quota responses pause the affected budget even if the local cap hasn't been reached. One Cloud Task runs at a time and the worker spaces individual provider requests. Throttling or sender authorization errors leave deliveries queued for a later wake-up. [Resend account limits](https://resend.com/docs/knowledge-base/account-quotas-and-limits) · [Resend API key permissions](https://resend.com/docs/dashboard/api-keys/introduction)

The Firestore creation triggers wake the task queue after commit. A scheduled wake-up recovers pending work. Within the event eligibility window, RSVP confirmations and event updates take precedence over announcements. Older queued event mail stays held in its original window pending [#9](https://github.com/Ackberry/taal/issues/9). Due host invitations can be sent until their own expiry. The worker logs the held count as `email_queue_held`.

The worker looks up the recipient's current address, preferring the saved contact email. Event delivery records store the recipient UID and membership information. Recipients without an address are skipped without consuming quota. Each Resend submission uses an idempotency key derived from the Firestore delivery ID. An uncertain submission becomes `unknown` for investigation and consumes a quota reservation. An interrupted claim also becomes `unknown` after five minutes.

#### Pilot cutover

1. Keep the email task queue and recovery scheduler paused. Allow any in-flight Brevo worker invocation to finish before deploying. Preserve the Firestore outbox and delivery states. In particular, keep `sent`, `unknown`, and interrupted `submitting` rows out of any manual replay.
2. Verify the sending domain, set the Functions parameters and secret above, and deploy the four email functions and indexes to the pilot project. The email function names stay the same. Check that the task queue is still paused after deployment.
3. If any deferred SMS functions are still deployed, disable their scheduler and task dispatch and remove the old `queueWaitlistApprovalText`, `resumeWaitlistTexts`, and `deliverWaitlistTexts` functions. Keep the `smsDeliveries` collection.
4. Review the deployed Functions inventory and secret bindings in every region, including the serving Cloud Run revisions for second-generation functions. Confirm that only the email worker binds `RESEND_API_KEY` and that no deployed function or serving revision references `BREVO_API_KEY` before retiring the old secret. [Manage Firebase functions](https://firebase.google.com/docs/functions/manage-functions) · [Firebase secret configuration](https://firebase.google.com/docs/functions/config-env#secret_parameters)
5. Resume email dispatch and the recovery scheduler for the controlled delivery, recovery, and replay checks in [#96](https://github.com/Ackberry/taal/issues/96). Check the queued backlog first so you know which eligible deliveries will also resume.

Run the app and Firebase emulators for `node --test tests/events/event-update-queue.test.mjs`, `npm run test:rsvp-confirmation-email`, and `npm run test:announcement-emails`. Run `npm ci --prefix functions` and `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm test --prefix functions` to test the worker with provider stubs.

### Deploy and verify the notification queue

Use the exact revision under test and set `PROJECT_ID` to the Firebase project used by the deployed pilot. Verify [pilot access](#verify-pilot-access) first. Before deploying in a project that has recorded notifications, inspect pending `eventEmailBatches`, queued or submitting `emailDeliveries` and `smsDeliveries`, and pending `hostInvitations`. The scheduled worker can pick up existing records across events as soon as it starts. Resolve any backlog that must stay unsent before enabling delivery. Use an unlisted synthetic event, disposable host and guest accounts, and a guest inbox you control.

Set the Functions runtime parameters in `functions/.env.${PROJECT_ID}` and store `RESEND_API_KEY` as a Firebase Functions secret, keeping credentials out of Git. Deploy the indexes first, compare the live definitions with [firestore.indexes.json](firestore.indexes.json), and wait for the required composite indexes to become ready. Preserve unrelated live indexes and field settings. Then deploy the Node.js 22 notification functions before releasing app changes that add new notification types.

```sh
firebase deploy --only firestore:indexes --project "$PROJECT_ID"
gcloud firestore indexes composite list --project="$PROJECT_ID" --database='(default)'
firebase deploy --only functions --project "$PROJECT_ID"
```

Check the deployed `deliverEventEmails` Cloud Tasks queue in `us-central1`. Inspect the actual runtime identities used by the Firestore triggers and scheduled functions. Each enqueuer needs `cloudtasks.tasks.create` and permission to act as the task's request identity. That request identity needs Cloud Run Invoker on the corresponding second-generation worker. Verify that the worker can read Firebase Auth, transact in Firestore, and access `RESEND_API_KEY`. Keep the worker endpoint private. [Firebase task functions](https://firebase.google.com/docs/functions/task-functions) · [Cloud Run invocation permissions](https://cloud.google.com/run/docs/authenticating/service-to-service)

1. **Prepare the fixture.** Allow quota for two test messages in the current Resend window. Create the unlisted event and seed one active, confirmed synthetic participant with a Firestore timestamp for `joinedAt`. Store the guest’s Firebase Auth UID in `uid` and use its SHA-256 hex digest as the participant document ID. Set the guest’s Auth email to the controlled inbox. Seeding the participant directly avoids creating an RSVP confirmation that would obscure the test. Pause the Cloud Scheduler job for `resumeEventEmail` and let any scheduled invocation and outstanding email tasks finish. Record task creation and dispatch in Cloud Tasks logs. If you change the queue's log sampling for the check, record the previous setting.
2. **Check the rejected edit.** Using the synthetic guest’s session and no edit grant, send a same-origin `PATCH /api/host/events/{eventId}/details` with a JSON `location` value. Expect the details route to return `404`. Compare the event and its `eventEmailBatches` records before and after. The venue should be unchanged and there should be no new batch, delivery record, or task from that edit.
3. **Check the committed edit.** Make the same venue change as the host and expect `200`. With the scheduler still paused, match the new `event-update` batch to the `queueEventUpdateEmail` invocation and the Cloud Tasks creation and successful dispatch to `deliverEventEmails`. The batch should become `expanded` and its one delivery should become `sent`. Confirm one message arrived with the changed field label and ordinary event URL.
4. **Check scheduled recovery.** With the scheduler still paused, create a second synthetic batch using the same kind, event, field labels, and recipient, a new ID, a current Firestore timestamp, and `state: "unsupported"` so the worker ignores it initially. Wait for its creation trigger and task to finish. Confirm it has no delivery record, then update only its state to `pending`. This update leaves the creation trigger idle. Resume the scheduler and observe its next scheduled run enqueuing the worker. Verify that the second batch expands and sends one message.
5. **Check a repeated dispatch.** After the recovery delivery is `sent`, observe a second successful worker dispatch with the same empty payload. Verify both deliveries retain their state and `finishedAt`, and the controlled inbox or Resend dashboard shows no further submission for either delivery.
6. **Clean up and record results.** Remove the synthetic event, participant, accounts, batches, and deliveries. Restore any temporary scheduler or log settings even if a check fails. Record the revision, date, and result of each check for [#96](https://github.com/Ackberry/taal/issues/96). Keep account identifiers, addresses, raw logs, and credentials out of the record.

[Cloud Scheduler job controls](https://cloud.google.com/scheduler/docs/creating) · [Cloud Tasks logs](https://cloud.google.com/tasks/docs/monitor)

On December 27, 2026, the notification queue was deployed from `53fcdb8` and verified on `taal-ackberry` (`us-central1`) for [#96](https://github.com/Ackberry/taal/issues/96) using an unlisted synthetic event and controlled inbox:

- All 8 composite indexes were ready and all 4 Node.js 22 email functions (`queueEventUpdateEmail`, `queueHostInvitationEmail`, `resumeEventEmail`, `deliverEventEmails`) deployed and became active, with only `deliverEventEmails` binding `RESEND_API_KEY` and `BREVO_API_KEY` retired.
- Rejected guest `PATCH /api/host/events/{eventId}/details` returned `404` with no `eventEmailBatches` record, `emailDeliveries` record, or queued task.
- Committed host `PATCH /api/host/events/{eventId}/details` returned `200`, expanded the `event-update` batch, and dispatched `deliverEventEmails` (`204`) with the scheduler paused, finishing one delivery as `sent`.
- Resuming `resumeEventEmail` picked up a `pending` batch without a fresh creation event and sent one delivery (`sent`).
- A subsequent `deliverEventEmails` (`204`) dispatch after completion produced no additional `email_queue` send.
- Synthetic event, participant, batch, delivery, contact, and Auth records were removed, and the scheduler (`ENABLED`) and queue logging settings were restored.

### Verify live Resend email delivery

After deploying and verifying the [notification queue](#deploy-and-verify-the-notification-queue), run this controlled check against the live pilot (`taal-ackberry` and `taal.wtf`) for [#97](https://github.com/Ackberry/taal/issues/97). Use an unlisted synthetic event, a disposable host account, a disposable confirmed guest account whose Auth email is an inbox you control, and a disposable signed-in account without a confirmed RSVP (for the negative link-access check). Allow quota for one message in the current Resend UTC day and month.

1. **Check sender, limits, and quota state.** Inspect the non-secret runtime parameters on `deliverEventEmails` (`TAAL_APP_ORIGIN`, `TAAL_EMAIL_EVENT_TIME_ZONE`, `RESEND_SENDER_EMAIL`, `RESEND_DAILY_EMAIL_LIMIT`, `RESEND_MONTHLY_EMAIL_LIMIT`, `RESEND_REQUESTS_PER_SECOND`) and confirm `RESEND_API_KEY` is bound as a secret (sending access restricted to the verified domain). Compare the caps against the pilot Resend team's Usage page and rate limit, allowing for any shared traffic. Note the baseline `window`, `used`, and `monthUsed` in `emailDeliveryControl/resend` (if present); the worker resets counters in UTC when it runs, while `TAAL_EMAIL_EVENT_TIME_ZONE` remains unchanged for event eligibility windows. Do not print or record secret values.
2. **Send one controlled event update.** Save an initial synthetic `location` value on the unlisted event before seeding the confirmed guest, so the fixture creates no extra edit email. Seed one active, confirmed participant record using the guest UID's SHA-256 hex digest as the document ID, with `uid` and a Firestore timestamp `joinedAt` (avoiding an RSVP confirmation email). Send one same-origin host `PATCH /api/host/events/{eventId}/details` changing `location` to a second distinct sentinel value. Wait for the `event-update` batch to become `expanded` and its single `emailDeliveries` record to become `sent`.
3. **Inspect the delivered email.** In the controlled inbox (and Resend's email log if needed), confirm exactly one message arrived:
   - The `From` address matches `Taal <${RESEND_SENDER_EMAIL}>` on the verified domain.
   - The subject is `Taal · Event details changed`.
   - The body includes the event listing name, the changed label (`Updated: Venue or address.`), and the ordinary event URL (`{TAAL_APP_ORIGIN}/events/{eventId}`).
   - Neither the old nor new synthetic `location` values, invite tokens, nor sign-in links appear in the subject, body, or URL.
4. **Verify link access after sign-in.** Open the exact URL copied from the email in three states:
   - Signed out: prompts for sign-in and exposes no private event details.
   - Signed in as the disposable account without a confirmed RSVP: exposes no private event details for the unlisted event.
   - Signed in as the confirmed guest account: loads the event page and shows the updated venue or address.
5. **Confirm quota accounting and cleanup.** Re-read `emailDeliveryControl/resend` and verify `window` is the current UTC `YYYY-MM-DD` date, `used` and `monthUsed` reflect the send (incremented by `1` within the same UTC day/month, or `1` after a rollover), and no unexpected `dailyExhausted`, `monthlyExhausted`, or `pauseUntil` flag is set. Remove the synthetic event, participant, batch, delivery, any contact document, and disposable Auth accounts. Keep `emailDeliveryControl/resend` intact so its counters reflect the real send. Record the date, revision, and sanitized outcomes for [#97](https://github.com/Ackberry/taal/issues/97), keeping email addresses, account identifiers, invite links, raw logs, and credentials out of the repository. Keep quota overflow deferred under [#9](https://github.com/Ackberry/taal/issues/9).

On December 27, 2026, live Resend delivery was partially verified on `taal-ackberry` (`us-central1`, `deliverEventEmails` revision `delivereventemails-00002-sax` from `53fcdb8`) and `https://taal.wtf` for [#97](https://github.com/Ackberry/taal/issues/97):

- **Deployed config and quota baseline:** All 4 email functions are `ACTIVE`, with only `deliverEventEmails` binding `RESEND_API_KEY`. Runtime parameters are `TAAL_APP_ORIGIN=https://taal.wtf`, `TAAL_EMAIL_EVENT_TIME_ZONE=UTC`, `RESEND_DAILY_EMAIL_LIMIT=100`, `RESEND_MONTHLY_EMAIL_LIMIT=3000`, `RESEND_REQUESTS_PER_SECOND=2`, and `RESEND_SENDER_EMAIL` set on the pilot domain. `firebase-schedule-resumeEventEmail-us-central1` is `ENABLED` (`every 1 minutes`, `UTC`) with `0` pending batches and `0` queued or submitting deliveries before and after the check.
- **Controlled `event-update` delivery:** An unlisted synthetic event was created with an initial sentinel `location`, updated to a second sentinel `location`, and paired with a synthetic `event-update` batch (`Venue or address`) for one disposable confirmed guest routed to the authorized pilot test inbox. The batch reached `expanded`, its single `emailDeliveries` document finished as `sent` (`reason: "sent"`, `finishedAt` recorded), Cloud Logging recorded `email_queue` with `outcomes: { sent: 1 }` on UTC `2026-12-27` (`10:30:13Z`), and `emailDeliveryControl/resend` remained on UTC `window: "2026-12-27"` while incrementing `used` and `monthUsed` from `7` to `8` with no exhaustion or pause flags.
- **Signed-out access checks:** `GET https://taal.wtf/events/{eventId}` before and after the edit returned `200` (rendering the sign-in view) without exposing the event name or either sentinel `location` value. Signed-out `PATCH /api/host/events/{eventId}/details` returned `401`.
- **Cleanup:** Removed the synthetic event, participant, batch, delivery, contact record, and disposable Auth account, confirmed the event and batch return `404` with `0` pending batches remaining, and kept `emailDeliveryControl/resend` intact.
- **Not verified directly from this CLI:** Raw inbox inspection of the delivered MIME message (display header, subject, `Updated: Venue or address.`, ordinary URL, and absence of sentinel values/tokens/sign-in links), Resend dashboard checks (domain verification, `RESEND_API_KEY` scope, and plan/rate alignment against `100` / `3000` / `2 req/s`), and signed-in browser checks on the emailed URL for non-confirmed and confirmed accounts. The `event-update` batch was also written directly to Firestore rather than through a host-authenticated `PATCH /api/host/events/{eventId}/details` request because this session has no verified Google or U.S. phone session on `taal.wtf`.

## Waitlist approval texts

Each waitlist promotion records one approval text in the same transaction as the RSVP confirmation. This covers guests promoted after a cancellation, a host’s guest removal, or a capacity change, and guests a host’s manual addition promotes, including the waitlisted guest the host confirms. A direct confirmation and a manual addition of a guest who was not waitlisted record no text. A rolled-back transaction records nothing.

Texts are stored in `smsDeliveries` with generated IDs as `{ kind: "waitlist-approval", eventId, recipient: { participantId, uid, joinedAt }, state: "queued", createdAt }`. Records never store a phone number. The worker claims each text in a transaction that skips guests who are no longer confirmed or whose membership changed, with reason `ineligible`. It then looks up the account in Firebase Auth. It sends only to accounts that signed in with a verified U.S. phone number, using the same U.S. validation as the app. Google-only accounts and other numbers are `skipped` with `no_phone`. The text reads `Taal: You're off the waitlist for {event name}. Your RSVP is confirmed. {ordinary event URL}` and contains no invite link or private details. The event name is trimmed to one line of at most 60 characters, and content outside printable ASCII is sent with Unicode enabled.

A delivery moves from `queued` to `submitting` and finishes as `sent`, `unknown`, or `skipped`. Sent and ambiguous submissions are final, so task retries never text a guest twice. A submission interrupted for more than five minutes becomes `unknown` with `interrupted_submission`. Brevo throttling (`retry`), exhausted SMS credits (`credits`), or a rejected API key (`unauthorized`, from a 401 or 403) return the text to `queued` and end the run, so a setup mistake holds texts instead of skipping them. The worker logs `sms_credits_exhausted`, `sms_sender_unauthorized`, and its outcome counts as `sms_queue`.

The pilot records these rows while waitlist SMS delivery is deferred. The SMS worker and adapter are covered by tests and excluded from the Firebase deployment. Sender registration is tracked in [#221](https://github.com/Ackberry/taal/issues/221). Firebase Authentication continues sending sign-in verification codes.

Run `npm run test:waitlist-texts` with the app and emulators running to check which RSVP transitions record a text. Run `FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npm test --prefix functions` to verify the worker with provider stubs. Live delivery checks are tracked in [#101](https://github.com/Ackberry/taal/issues/101).

## Host invitation issuance

Set `TAAL_PROJECT_OWNER_UID` to the verified Firebase UID for the owner. From **Your account**, that person can open **Invite hosts**, view invitations and revoke pending ones. The acceptance route is included in this build. Verify the deployed route before setting the server-only `TAAL_HOST_INVITATIONS_ENABLED=true` to enable issuing invitations. The default is disabled; revocation remains available while sending is disabled.

`POST /api/host/invitations` and `PATCH /api/host/invitations` require a verified owner session, the app’s origin, and JSON. Send `{ email }` to issue an invitation. A successful response returns `{ id, email, expiresAt, status }`. The response is `201` for a new seven-day invitation or `200` for the recipient’s existing live invitation. Issuing an invitation queues email and grants no host access. Send `{ id }` with `PATCH` to revoke a live invitation. Success returns `204`, including a repeat revocation of the same unexpired invitation.

Errors return `{ code, message }` with `400` for invalid input, `401` for an invalid session, `403` for the wrong origin, `404` for a non-owner or unavailable invitation, `415` for non-JSON, or `503` if unavailable. A verified owner’s attempt to send while disabled returns `503` with `invitation_issuance_disabled` and creates no invitation. The response uses `Cache-Control: private, no-store` and the acceptance token is sent only in the recipient’s email.

Run `node --conditions=react-server --test tests/events/host-invitation-rollout.test.mjs` to verify the rollout gate. To check the HTTP flow against the app and Firebase emulators, run `node --test tests/events/host-invitations.test.mjs` with `TAAL_TEST_PROJECT_OWNER_SESSION_FILE` pointing to a private, synthetic owner session. Tests expect disabled sending by default; set `TAAL_TEST_HOST_INVITATIONS_ENABLED=true` only when testing a deployment with acceptance and sending enabled.

## Accepting a host invitation

An emailed host invitation resumes after Google sign-in. The visitor sees an explicit acceptance action only when the invitation is live and the verified Google email matches the recipient. Opening the page alone does not create host approval. On acceptance, the app consumes the link and approves the signed-in Firebase UID in one Firestore transaction, then opens `/host/events`.

`POST /api/host/invitations/accept` requires a verified session, the app’s origin, and JSON `{ invite }` containing the full invitation path segment. It returns `204` on success. Errors return `{ code, message }` with `400` for missing input, `401` for an invalid session, `403` for the wrong origin, `404` for an unavailable or wrong-recipient link, `415` for non-JSON, or `503` if unavailable. Responses use `Cache-Control: private, no-store`. Verify Railway’s handling of invitation paths in staging with a disposable link before sending real invitations.

For emulator tests, capture an owner session with the `signIn()` helper in `tests/events/emulator-session.mjs`. Use that UID for the local app’s `TAAL_PROJECT_OWNER_UID` and pass the path to the saved emulator session as `TAAL_TEST_PROJECT_OWNER_SESSION_FILE`. With the local app running with `TAAL_HOST_INVITATIONS_ENABLED=true`, run `TAAL_TEST_HOST_INVITATIONS_ENABLED=true node --test tests/events/host-invitations.test.mjs tests/events/host-activation.test.mjs`.
