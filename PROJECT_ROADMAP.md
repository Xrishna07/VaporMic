# VaporMic --- Project Implementation Roadmap

> **Status:** Planning\
> **Implementation status:** No implementation work has been started as
> part of this roadmap.\
> **Working rule:** Preserve the existing architecture, avoid
> unnecessary rewrites, fix critical defects before dependent features,
> and complete work in small, testable tasks. Do not begin coding until
> this roadmap is approved.

## 1. Project Overview

VaporMic is an anonymous, self-destructing voice-message application.

A sender records a voice message in the browser, previews it, uploads
it, and receives a shareable recipient link. A recipient opens the link
and listens to the message. The intended product behavior is that a
message can be played only once, can be manually destroyed by its
sender, and expires after 24 hours.

The current implementation provides the main recording, upload,
link-sharing, and playback journey. The roadmap focuses on making the
existing journey reliable and secure, enforcing the message lifecycle on
the backend, and preparing the application for production without
replacing its core architecture.

### Roadmap principles

-   [ ] Preserve the React/Vite frontend and Express/MongoDB backend.
-   [ ] Avoid a broad rewrite or introducing unnecessary architectural
    layers.
-   [ ] Fix file-path, audio-format, startup, and error-handling defects
    before building lifecycle and security features on top of them.
-   [ ] Make the backend authoritative for playback, destruction, and
    expiry.
-   [ ] Keep the product anonymous; use capability-based access rather
    than requiring user accounts.
-   [ ] Add automated tests alongside the features they protect.
-   [ ] Treat scaling work as measurement-driven, not as a prerequisite
    for the initial reliable release.

## 2. Existing Architecture

### High-level request and data flow

``` text
React + Vite client
       |
       | REST API requests / audio upload
       v
Express server
       |
       +---- MongoDB (note metadata and lifecycle fields)
       |
       +---- Local filesystem (audio files in server/uploads/)
```

### Frontend

-   **Framework/build:** React 19 with Vite.
-   **Routing:** React Router.
-   **Styling:** Tailwind CSS and project CSS.
-   **Sender flow:** `client/src/pages/Home.jsx`
    -   Captures audio with the browser's MediaRecorder API.
    -   Displays recording progress/waveform and a timer.
    -   Supports preview, reset, upload, and copying/sharing the
        generated link.
-   **Recipient flow:** `client/src/pages/Listen.jsx`
    -   Reads the note ID from the route.
    -   Verifies note availability through the API.
    -   Streams audio and provides playback controls.
    -   Sends a destruction request when playback ends.
-   **Application shell:** `client/src/App.jsx`
    -   Routes `/` to the sender page and `/listen/:id` to the recipient
        page.
    -   Includes the shared header/footer.
-   **Shared UI:** `client/src/components/Header.jsx`.
-   **Styles:** `client/src/index.css`; `client/src/App.css` appears
    unused in the supplied source.

### Backend

-   **Server entry point:** `server/src/server.js`
    -   Configures Express, CORS, request parsing, routes, health
        endpoint, error handling, cleanup scheduling, and server
        listening.
-   **Database connection:** `server/src/config/db.js`
    -   Connects to MongoDB through Mongoose.
-   **Routes:** `server/src/routes/noteRoutes.js`
    -   Creates notes, returns note metadata, streams audio, and
        destroys notes.
-   **Controller:** `server/src/controllers/noteController.js`
    -   Creates note records, checks note availability, streams files,
        and handles destruction.
-   **Upload middleware:** `server/src/middleware/upload.js`
    -   Uses Multer disk storage and applies upload filtering and a 25
        MB size limit.
-   **Model:** `server/src/models/Note.js`
    -   Stores the custom note ID, file path, duration, listened flag,
        and creation/expiry metadata.
-   **Audio storage:** `server/uploads/`.

### Current stack

-   Frontend: React, Vite, React Router DOM, Tailwind CSS, Lucide React.
-   Backend: Node.js, Express, Mongoose, MongoDB, Multer, Nanoid, CORS,
    Dotenv.
-   Development tooling includes concurrently, nodemon, and Oxlint.

The roadmap does not replace this stack.

## 3. Completed Features

The following features are present in the supplied source. "Completed"
here means that the feature has an implementation in the current code;
it does not mean that every production or security requirement around it
has been verified.

-   [x] React/Vite application structure and frontend entry point.
-   [x] Client-side routes for the home page and `/listen/:id`.
-   [x] Shared header and basic application layout.
-   [x] Browser microphone capture using `getUserMedia` and
    `MediaRecorder`.
-   [x] Recording timer and waveform/analyser visualization.
-   [x] Audio preview and playback controls on the sender page.
-   [x] Reset/record-again flow.
-   [x] FormData-based audio upload flow.
-   [x] Backend note-creation endpoint.
-   [x] Generation of a custom share ID and recipient path.
-   [x] MongoDB note model and persistence through Mongoose.
-   [x] Metadata lookup endpoint.
-   [x] Audio streaming endpoint with basic HTTP Range support.
-   [x] Recipient-side audio player and playback controls.
-   [x] Frontend request to destroy a note after the audio element
    reports playback completion.
-   [x] Manual-destruction endpoint exists in the backend API surface.
-   [x] A 24-hour TTL index is defined for note metadata.
-   [x] Basic upload-size and MIME-type filtering through Multer.
-   [x] Basic health endpoint and server error/404 handling.
-   [x] Development proxy for `/api` requests through Vite.
-   [x] Environment example file is present.

## 4. Incomplete, Broken, or Missing Features

### 4.1 Partially implemented or not yet reliably enforced

-   [ ] **One-time playback:** `isListened` is checked but is not set to
    `true` in the supplied controller flow. A note can therefore be
    requested/streamed more than once before it is destroyed.
-   [ ] **Manual destruction authorization:** The destruction route
    exists, but there is no separate sender-only secret/capability
    protecting it.
-   [ ] **24-hour expiry:** MongoDB TTL can remove metadata, but it does
    not remove the corresponding audio file from disk.
-   [ ] **Upload validation:** MIME filtering exists, but the supplied
    implementation does not establish that the uploaded bytes genuinely
    match the claimed content type.
-   [ ] **Audio format handling:** The browser may select different
    MediaRecorder MIME types, while the upload filename and server
    response content type are hardcoded to WebM.
-   [ ] **HTTP Range handling:** Basic streaming support exists, but
    malformed and edge-case Range requests need validation and tests.
-   [ ] **Database startup:** The server starts listening without
    awaiting successful database connection readiness.
-   [ ] **Error handling and file cleanup:** Some failure paths can
    leave files behind or remove metadata even when file deletion fails.
-   [ ] **CORS:** An origin allowlist is present, but CORS is not
    authentication or authorization.

### 4.2 Known broken behavior

-   [ ] **Upload/cleanup directory mismatch:** Upload middleware
    resolves files under `server/uploads`, while the static mount and
    hourly cleanup in `server.js` resolve `server/src/uploads`. This
    causes cleanup to target the wrong directory.
-   [ ] **Public static audio exposure:** The current static uploads
    mount should be removed; audio should be accessed only through the
    controlled streaming route.
-   [ ] **Physical-file expiry cleanup:** The TTL index can delete
    MongoDB records without deleting their audio files, leaving orphaned
    files on disk.

### 4.3 Missing capabilities

-   [ ] Atomic backend enforcement of a single independent playback
    session.
-   [ ] Session-bound streaming that permits multiple Range requests
    from the same playback session.
-   [ ] A clearly defined interrupted-playback/resume policy.
-   [ ] Backend-owned and recoverable destruction/lifecycle handling.
-   [ ] Reliable file expiry and orphan-file recovery.
-   [ ] Separate recipient and sender capabilities for anonymous access
    control.
-   [ ] Rate limiting for sensitive API operations.
-   [ ] Stronger content/resource validation, including duration limits.
-   [ ] End-to-end encryption (E2EE). No encryption/decryption
    implementation was found in the supplied source; current
    encryption/zero-knowledge claims are not supported by that
    implementation.
-   [ ] Automated backend, frontend, concurrency, and end-to-end tests.
-   [ ] Production configuration, deployment/operations documentation,
    monitoring, and load testing.
-   [ ] Object storage and multi-instance support, if later justified by
    measured scale.

**Important scope note:** The audit was based on the supplied source
tree. No live runtime, database, network, deployment, or load tests were
performed during that source review.

## 5. Prioritized Implementation Tasks

Complete tasks in the order shown. Each task is intentionally scoped as
a small unit of work. Do not skip ahead to a task whose prerequisites
have not passed.

### Phase 0 --- Preparation and baseline

#### Task 0.1 --- Verify the existing application baseline

**Purpose:** Establish what currently installs, starts, builds, and
works before changing code.

**Files to inspect:** - `package.json` - `client/package.json` -
`server/package.json` - `client/vite.config.js` -
`server/.env.example` - Relevant existing frontend/backend source files.

**Work:** - \[x\] Install dependencies using the project's existing
package setup. - \[x\] Start the frontend and backend. - \[x\] Verify
MongoDB connectivity. - \[x\] Run the existing build and lint commands,
if configured. - \[x\] Exercise a baseline record → preview → upload →
open link → play flow. - \[x\] Record existing errors and behavior
before fixes.

**Testing/verification:** - \[x\] Frontend starts successfully. - \[x\]
Backend starts successfully when MongoDB is available. - \[x\] Existing
build/lint commands complete or their current failures are recorded. -
\[x\] A baseline voice note can be created and played, or the exact
failure is documented.

**Baseline manual verification notes:**
- Verified end-to-end manually: record voice note → preview → upload →
  generate sharing link → open link in Brave (separate browser on the
  same computer) → play recorded audio successfully.
- **Deferred UI bug (non-blocking):** Playback/pipeline animation runs
  smoothly initially but suddenly jumps to the end during approximately
  the final 3 seconds. Actual recording and playback are unaffected;
  deferred until UI polishing.

**Dependencies:** None. This is the starting point.

#### Task 0.2 --- Add backend test infrastructure

**Purpose:** Create an isolated way to test API, database, and file
operations before changing critical backend behavior.

**Files to create:** - `server/tests/setup.js` -
`server/tests/noteRoutes.test.js` - `server/vitest.config.js` (or the
equivalent configuration for the selected test runner).

**Files to modify:** - `server/package.json` - Root `package.json` (only
if a root-level test command is useful).

**Work:** - \[x\] Add the backend test runner and required test
dependencies. - \[x\] Configure an isolated test database. - \[x\]
Configure temporary test storage rather than using real application
uploads. - \[x\] Add an initial API test proving that the test
environment can start and clean up.

**Testing/verification:** - \[x\] Tests run independently of the
development database. - \[x\] Test files and database state are cleaned
up between tests. - \[x\] A basic route test passes.

**Dependencies:** Task 0.1.

### Phase 1 --- Fix critical backend defects

#### Task 1.1 --- Fix upload, serving, and cleanup directory handling

**Purpose:** Ensure every file operation uses the same canonical storage
directory and prevent direct public access to uploaded audio.

**Files to modify:** - `server/src/server.js` -
`server/src/middleware/upload.js` -
`server/src/controllers/noteController.js` (if needed to centralize path
handling).

**Work:** - \[x\] Define and consistently use one canonical upload
directory. - \[x\] Correct the cleanup path so it targets the actual
upload directory. - \[x\] Remove public static serving of uploaded
audio. - \[x\] Keep audio access behind the API streaming endpoint.

**Testing/verification:** - \[x\] Upload creates a file in the canonical
directory. - \[x\] The streaming endpoint can read that file. - \[x\]
Destruction removes the correct file. - \[x\] Cleanup targets the
correct directory. - \[x\] Direct static access to an uploaded audio
file is unavailable.

**Dependencies:** Tasks 0.1 and 0.2.

#### Task 1.2 --- Correct audio MIME type and extension handling

**Purpose:** Preserve the actual audio format selected by the browser
instead of labeling every upload as WebM.

**Files to modify:** - `client/src/pages/Home.jsx` -
`server/src/middleware/upload.js` -
`server/src/controllers/noteController.js` - `server/src/models/Note.js`

**Work:** - \[x\] Send the actual MediaRecorder MIME type with the
upload. - \[x\] Derive or validate the file extension from the accepted
format. - \[x\] Store the audio content type in the note record. - \[x\]
Use the stored content type when streaming. - \[x\] Explicitly define
supported audio formats and reject unsupported formats.

**Testing/verification:** - \[x\] Test supported WebM uploads. - \[x\]
Test other supported browser formats such as OGG or MP4 where
applicable. - \[x\] Confirm stored extension and response content type
match the actual format. - \[x\] Confirm unsupported formats are
rejected.

**Dependencies:** Tasks 0.1, 0.2, and 1.1.

#### Task 1.3 --- Make database readiness a startup requirement

**Purpose:** Prevent the server from accepting note requests before
MongoDB is ready.

**Files to modify:** - `server/src/server.js` -
`server/src/config/db.js`

**Work:** - \[x\] Await the database connection before starting the HTTP
listener. - \[x\] Fail startup clearly when the database connection
cannot be established. - \[x\] Add a readiness check that reflects
database availability. - \[x\] Add graceful shutdown handling for the
server and database connection.

**Testing/verification:** - \[x\] Server starts when the database is
available. - \[x\] Server does not accept normal API traffic before
database readiness. - \[x\] Startup fails clearly when the database is
unavailable. - \[x\] Graceful shutdown closes server/database resources.

**Dependencies:** Tasks 0.1 and 0.2.

#### Task 1.4 --- Harden request, stream, and file-operation error handling

**Purpose:** Make malformed requests and file-system failures
predictable and safe.

**Files to modify:** - `server/src/middleware/upload.js` -
`server/src/controllers/noteController.js` - `server/src/server.js`

**Work:** - \[x\] Validate malformed, negative, and invalid HTTP Range
values. - \[x\] Handle stream errors and client disconnects safely. - \[x\]
Normalize upload errors and unexpected controller errors. - \[x\]
Make file deletion failures visible and recoverable. - \[x\] Avoid
deleting database metadata when doing so would make a failed file
deletion impossible to recover.

**Testing/verification:** - \[x\] Test valid, invalid, malformed, and
unsatisfiable Range requests. - \[x\] Test missing files and stream
failures. - \[x\] Test upload-size and upload-filter errors. - \[x\]
Simulate file deletion failure and verify metadata/recovery behavior. -
\[x\] Verify API error responses are consistent.

**Dependencies:** Tasks 0.2, 1.1, 1.2, and 1.3.

**Phase 1 exit criteria:** - \[x\] Upload, streaming, destruction, and
cleanup use consistent file paths. - \[x\] Audio content types are
accurate. - \[x\] The server starts only after database readiness. - \[x\]
Critical file and request error paths are tested.

**Phase 1 verification notes:**
- Completed Tasks `1.1`–`1.4` on branch `project-completion`.
- `npm test`: `2 passed (2)` test files, `48 passed (48)` tests against
  isolated `vapormic_test` DB and OS temp uploads directory.
- `npm run lint --prefix client`: exited `0` (`0` errors, `8` existing warnings).
- `npm run client:build`: exited `0` (`1948` modules built in `350ms`).

### Phase 2 --- Enforce the note lifecycle on the backend

#### Task 2.1 --- Define the note lifecycle and interruption policy

**Purpose:** Agree on explicit backend states before implementing
single-use playback.

**Files to modify:** - `server/src/models/Note.js` -
`server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js`

**Work:** - \[x\] Define explicit lifecycle states, such as `Available`,
`Reserved`, `Consumed`, `Destroyed`, and `Expired`. - \[x\] Define valid
state transitions. - \[x\] Define how a playback session is reserved and
how long its lease lasts. - \[x\] Define what happens when playback is
interrupted. - \[x\] Define how the same playback session can
resume/seek without allowing a different session to claim the note.

**Recommended policy:** Keep a note reserved for the same playback
session only, with a bounded resume window. Do not silently make a
partially accessed note available to a different recipient if the strict
one-time guarantee matters.

**Confirmed Task 2.1 policy:**
- **First Listener Wins:** Opening/previewing does not claim playback;
  only an explicit Play action (implemented in Task `2.2`) claims a note.
- **Inactivity lease:** 5 minutes (`PLAYBACK_LEASE_MS = 300000`),
  renewed on valid owning-session activity, hard-capped at `expiresAt`,
  never released back to `AVAILABLE`.
- **Expiry:** 24 hours (`NOTE_TTL_MS = 86400000`) via explicit
  `expiresAt`; legacy `createdAt` TTL index remains until Task `2.5`.
- **Future multi-user extensibility:** Session ownership checks live in
  `server/src/config/noteLifecycle.js` so multi-listener support can be
  added later without changing core lifecycle states.

**Testing/verification:** - \[x\] Add tests for permitted and forbidden
lifecycle transitions. - \[x\] Verify that the selected interruption
policy is unambiguous. - \[x\] Verify that expired/consumed/destroyed
notes cannot return to the available state.

**Dependencies:** Phase 1 completion.

#### Task 2.2 --- Implement an atomic playback claim

**Purpose:** Ensure that only one independent recipient session can
claim a note.

**Files to create:** - `server/src/services/playbackService.js`

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `server/src/models/Note.js`

**Work:** - \[x\] Implement an atomic database operation to claim an
available note. - \[x\] Issue a playback-session credential for the
successful claim. - \[x\] Bind subsequent streaming requests to that
session. *(Completed in Task `2.3` via `verifyPlaybackSession()` +
`renewActivePlaybackLease()`.)* - \[x\] Reject independent claims after
a note has been reserved. - \[x\] Keep the session lease and lifecycle
state consistent.

**Testing/verification:** - \[x\] Run simultaneous claim requests and
verify only one independent session succeeds. - \[x\] Verify a different
session is rejected after a successful claim. - \[x\] Verify the owning
session can continue making authorized requests. *(Verified via owner
lease-renewal repeat claim; streaming enforcement tested in Task `2.3`.)*
- \[x\] Verify database state remains consistent under concurrent claims.

**Dependencies:** Task 2.1.

#### Task 2.3 --- Secure streaming for the claimed playback session

**Purpose:** Allow the claimed recipient to stream and seek while
preventing unrelated sessions from accessing the audio.

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `client/src/pages/Listen.jsx`

**Work:** - \[x\] Require a valid playback-session credential for
streaming. - \[x\] Permit valid Range requests from the same session. -
\[x\] Reject streaming requests from other sessions. - \[x\] Update the
recipient page to retain and send its session credential. - \[x\] Handle
expired or invalid playback sessions in the UI.

**Testing/verification:** - \[x\] Valid claimed session can stream. - \[x\]
Same session can issue multiple Range requests for seeking. - \[x\]
Different session cannot stream. - \[x\] Invalid/expired credentials are
rejected. - \[x\] Seeking and playback still work in the browser.

**Manual browser verification notes:**
- Verified manually: metadata loads without claiming playback; explicit
  Play triggers a successful claim (`200`); authorized audio streaming
  succeeds (`206`); `HttpOnly` playback cookie is transmitted and
  refreshed with a 5-minute expiry; `Cache-Control: private, no-store`
  is present; original listener can pause, resume, and seek backwards;
  a second listener in Chrome Incognito is denied while the original
  session remains active.
- Not independently verified manually: manual lease-expiry behavior and
  multiple seek-generated Range requests (covered by automated backend
  tests).
- **Deferred UI improvement:** Replace misleading `"Message burned"`
  wording with a generic unavailable message where appropriate.

**Dependencies:** Task 2.2.

#### Task 2.4 --- Make completion and destruction backend-controlled and recoverable

**Purpose:** Make destruction an idempotent lifecycle operation with
safe file/database ordering.

**Files to create:** - `server/src/services/noteLifecycleService.js`

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `client/src/pages/Listen.jsx`

**Work:** - \[x\] Centralize lifecycle completion/destruction
behavior. - \[x\] Treat the browser's `ended` event as a completion
signal, not as the sole security control. - \[x\] Make repeated
destruction/completion requests safe and idempotent. - \[x\] Ensure file
deletion failures can be retried/recovered. - \[x\] Ensure the database
state and physical file state cannot silently diverge.

**Testing/verification:** - \[x\] Test normal completion. - \[x\] Test
repeated completion/destruction requests. - \[x\] Test missing files and
file deletion failures. - \[x\] Verify that a destroyed note cannot be
streamed. - \[x\] Verify that recovery is possible after a failed
deletion.

**Task 2.4 notes:**
- Automated backend tests pass (`96/96` across `6` test files).
- **Manual browser verification results:**
  - `Burn Note Now` is hidden before claiming and visible after claiming.
  - Natural playback completion returns claim `200` and complete `200`.
  - No recipient `destroy` request is made.
  - Successful completion clears the playback cookie using `Max-Age=0`.
  - Refreshing a consumed note shows `Message Burned or Expired`.
  - Manual `Burn Note Now` returns complete `200`.
  - Simulated offline completion displays `Cleanup Pending` and `Retry Cleanup`.
  - A delayed retry returned `404`, consistent with lease expiry, although
    the exact cause was not independently confirmed.
  - Retrying within the active lease successfully returned complete `200`.
  - Rapid double-click behavior was not independently tested manually.
- `POST /api/notes/:id/destroy` remains unauthenticated until Phase 3
  Tasks `3.1`–`3.2` add sender capability authorization.
- Already-buffered audio or an existing in-flight stream cannot be
  remotely revoked once sent to the client.
- **Identified edge case (to decide before/alongside Task 2.5):**
  Because there is no max recording-duration limit yet (Task `3.4`) and
  browsers can buffer entire >5-minute recordings in one stream request,
  the 5-minute `playbackLeaseExpiresAt` and cookie `Max-Age` can expire
  mid-playback, causing `POST /complete` to return `404`.

**Dependencies:** Tasks 2.1, 2.2, and 2.3.

#### Task 2.4b --- Add authenticated playback heartbeat for long recordings

**Purpose:** Keep the 5-minute playback lease and `HttpOnly` cookie alive
during long (>5-minute) buffered recordings where no additional `/stream`
requests occur.

**Files to create:** - `server/tests/playbackHeartbeat.test.js`

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `client/src/pages/Listen.jsx`

**Work:** - \[x\] Add `POST /api/notes/:id/heartbeat` reusing existing
session verification and atomic `renewActivePlaybackLease()`. - \[x\]
Renew lease to `min(now + 5 minutes, expiresAt)` and refresh the
existing `HttpOnly` cookie without rotating the token. - \[x\] Return
generic `404` for unauthorized, unavailable, terminal, or expired notes.
- \[x\] Send credentialed heartbeats every 60 seconds while actively
playing (including temporary buffering) and immediately on resume. -
\[x\] Stop heartbeat on pause, completion, terminal errors, and unmount;
guard against duplicate timers, overlapping requests, and stale
responses.

**Testing/verification:** - \[x\] Valid owner renewal and cookie refresh
without token rotation. - \[x\] Missing, wrong, and cross-note cookies
rejected (`404`). - \[x\] Expired leases, terminal states, unclaimed
notes, and hard expiry rejected (`404`). - \[x\] 24-hour renewal cap
enforced. - \[x\] Malformed IDs (`400`) and DB unavailability (`503`). -
\[x\] Heartbeat and completion concurrency never reopen a consumed note.
- \[x\] Manual heartbeat, pause, resume, and completion checks.
  *(Continuous playback beyond 5 minutes and background-tab timer
  behavior were not independently verified manually.)*

**Limitations & notes:**
- **Manual browser verification results:** Heartbeat, pause, resume, and
  completion checks passed manually. Continuous playback beyond 5 minutes
  and background-tab timer behavior were **not** manually verified.
- An authorized owning client can simulate playback activity with
  heartbeats to keep its `RESERVED` lease alive up to the 24-hour hard
  `expiresAt` (never beyond 24h, never enabling another listener).
- Browser background-tab timer throttling can delay 60-second heartbeat
  intervals (the 5-minute window provides multiple retry opportunities).
- Include `POST /api/notes/:id/heartbeat` in planned **Task 3.3** rate
  limiting.
- Complete backend test suite (`npm test`) passed **`102/102`** across
  `7` test files after removing leftover manual-test note `EUkDmOs6Fw`
  (`server/uploads/note-1798548576587-qb-upW.webm`).
- **Test-isolation limitation (for later review):** `noteRoutes.test.js`
  currently asserts `server/uploads/` is completely empty
  (`toHaveLength(0)`), so legitimate development recordings in
  `server/uploads/` can cause unrelated backend tests to fail. Comparing
  against a pre-test directory snapshot is a cleaner future improvement.
- No frontend jsdom/RTL runner is installed; frontend timer cleanup and
  pause/resume were checked via code review, `oxlint`, and `vite build`.

**Dependencies:** Tasks 2.3 and 2.4.

#### Task 2.5 --- Implement reliable 24-hour expiry

**Purpose:** Expire notes and delete both metadata and audio files
reliably.

**Files to create:** - `server/src/services/expiryService.js`

**Files to modify:** - `server/src/models/Note.js` -
`server/src/server.js` - Related lifecycle/controller code as needed.

**Work:** - \[x\] Use an explicit `expiresAt` field and index. - \[x\]
Implement an application-managed expiry worker that deletes the audio
file and then handles the database record safely. - \[x\] Add retry
behavior for file deletion failures. - \[x\] Do not rely exclusively on
MongoDB TTL for physical-file cleanup. - \[x\] Remove or migrate the
existing TTL index carefully so it cannot delete metadata before file
cleanup has been handled.

**Testing/verification:** - \[x\] Use short test expiry intervals to
verify expiration. - \[x\] Verify expired notes cannot be played. - \[x\]
Verify both the file and database record are removed. - \[x\]
Simulate deletion failure and verify retry/recovery. - \[x\] Restart the
server and verify overdue expiry work is recovered.

**Task 2.5 notes:**
- Implemented `server/src/services/expiryService.js` (60-second sweep
  interval, bounded batch size `50`, overlap guard via
  `activeSweepPromise`, per-note error isolation, immediate startup sweep,
  graceful timer stop + in-flight sweep drain before `disconnectDB()`).
- Abandoned `RESERVED` sessions (expired `playbackLeaseExpiresAt`) and
  hard-expired `AVAILABLE`/`RESERVED`/legacy notes transition atomically
  to `EXPIRED` before physical deletion. Failed cleanups retain terminal
  status + `cleanupPending: true` and update `cleanupLastAttemptAt` so
  persistently failing records cannot starve other eligible notes.
- Removed `expires: 86400` from `Note.createdAt` (kept as normal non-TTL
  `index: true`), added `cleanupLastAttemptAt` and supporting compound
  indexes, disabled `autoIndex` inside `connectDB()` to prevent
  `IndexOptionsConflict` races, and implemented idempotent
  `migrateLegacyCreatedAtTtlIndex()` (no `syncIndexes()`, fails startup
  on unexpected migration errors).
- Complete automated backend suite passed **`117/117`** across `8` test
  files (`15` new tests in `server/tests/noteExpiry.test.js`, including
  deterministic heartbeat-vs-expiry and complete-vs-expiry races, fresh
  DB startup, TTL migration preserving docs/unrelated indexes, repeated
  idempotent migration, and startup abort on migration failure).
- **Live dev DB migration note:** Because the user's `nodemon` dev
  server was running during file edits, its automatic restart executed
  `migrateLegacyCreatedAtTtlIndex()` against `vapormic.notes`
  (confirmed `createdAt_1` now has no `expireAfterSeconds`, both new
  compound indexes exist, `devCount: 0`, and `/api/health` returns
  `200`). All Vitest runs remained strictly isolated to `vapormic_test`.
- **Known limitation left for Task 2.6:** `cleanupOrphanFiles()` in
  `server/src/server.js` was intentionally not rewritten in Task 2.5. It
  still deletes files in `server/uploads/` purely by age
  (`mtimeMs > 24h`) without consulting MongoDB state.

**Dependencies:** Tasks 1.1, 1.3, 2.1, and 2.4.

#### Task 2.6 --- Add orphan-file recovery

**Purpose:** Clean up files that no longer have a valid note record
without deleting active uploads.

**Files to modify:** - `server/src/services/expiryService.js` -
`server/src/server.js`

**Work:** - \[x\] Scan the canonical upload directory for files not
referenced by valid note records. - \[x\] Apply a grace period to avoid
deleting files belonging to in-progress uploads. - \[x\] Integrate
recovery into a safe scheduled/background process.

**Testing/verification:** - \[x\] An old orphan file is identified and
removed. - \[x\] A valid note's file is preserved. - \[x\] A
recent/in-progress upload is preserved. - \[x\] Recovery remains safe
across server restarts.

**Task 2.6 notes:**
- Replaced the age-only `cleanupOrphanFiles()` body with database-aware
  `runOrphanRecovery()` in `server/src/services/expiryService.js`
  (re-exported as `cleanupOrphanFiles()` from `server/src/server.js`
  for compatibility).
- Uses a 1-hour grace period (`DEFAULT_ORPHAN_GRACE_PERIOD_MS`) and
  1-hour sweep interval (`DEFAULT_ORPHAN_INTERVAL_MS`), with an
  immediate startup sweep, overlap guard (`activeOrphanPromise`), and
  shutdown drain before `disconnectDB()`.
- Preserves every file referenced by any DB record (all lifecycle
  statuses including `cleanupPending: true`), `.gitkeep`, directories,
  symlinks, and files within the grace period. Aborts deletions if
  MongoDB is unavailable, the reference query fails, or a malformed DB
  path yields no extractable basename. Uses consistent platform-specific
  filename normalization across both the initial snapshot and the
  targeted pre-unlink DB recheck (covering legacy `note.webm`,
  `uploads/note.webm`, and `uploads\\note.webm` formats, plus Windows
  case-insensitive matching).
- Added lightweight in-process active-upload tracking in
  `server/src/config/paths.js` (integrated in `upload.js` and
  `noteController.js` with idempotent cleanup on success, error, and
  aborted requests). **Residual limitation:** in-process tracking only
  covers a single Node.js instance; across restarts or multiple
  instances, the 1-hour grace period and targeted DB recheck serve as
  fallback protection (a stalled upload idle past the grace period
  without DB persistence could theoretically still be removed).
- Fixed the `noteRoutes.test.js` test-isolation weakness by comparing
  `server/uploads/` against a `beforeAll` snapshot containing filename,
  type, size, and SHA-256 hash instead of assuming the directory is
  empty.
- Complete automated backend suite passed **`132/132`** across `9` test
  files (`15` new tests in `server/tests/orphanRecovery.test.js`);
  frontend lint (`0` errors, `8` existing warnings) and production build
  passed.

**Dependencies:** Tasks 1.1, 2.4, and 2.5.

**Phase 2 exit criteria:** - \[x\] Playback claims are atomic. - \[x\]
Only the owning playback session can stream or seek. - \[x\]
Completion/destruction is backend-controlled and recoverable. - \[x\]
Expiry removes both metadata and physical audio files. - \[x\] Orphan
recovery is safe.

### Phase 3 --- Anonymous security and authorization

#### Task 3.1 --- Add separate recipient and sender capabilities

**Purpose:** Keep the application anonymous while separating permission
to listen from permission to destroy.

**Files to create:** - `server/src/services/tokenService.js`

**Files to modify:** - `server/src/models/Note.js` -
`server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `client/src/pages/Home.jsx`

**Work:** - \[x\] Use cryptographically secure random capabilities. - \[x\]
Keep the recipient capability separate from the sender destruction
capability. - \[x\] Return the sender destruction secret only when the
note is created. - \[x\] Store hashes of secrets rather than plaintext
secrets. - \[x\] Ensure the recipient link does not contain the sender
destruction secret. - \[x\] Do not introduce mandatory user accounts.

**Testing/verification:** - \[x\] Recipient capability grants only
recipient permissions. - \[x\] Sender capability grants only sender
destruction permission. - \[x\] Plaintext sender secrets are not stored
in MongoDB. - \[x\] Secrets are not exposed in logs or ordinary API
responses. - \[x\] A recipient cannot derive or use the sender
destruction capability.

**Task 3.1 notes:**
- Created `server/src/services/tokenService.js` sharing CSPRNG 32-byte
  base64url token generation, SHA-256 hashing, strict hex-validated
  `crypto.timingSafeEqual` comparison, cookie parsing, trailing-slash
  path scoping (`/api/notes/<id>/`), and `HttpOnly` cookie builders.
- Refactored `server/src/services/playbackService.js` to reuse shared
  helpers while preserving all existing exports, cookie attributes, and
  playback behavior.
- Added `senderTokenHash` (`select: false`, default `null`) to
  `server/src/models/Note.js`. On `POST /api/notes` (only after
  `newNote.save()` succeeds), sets `Cache-Control: no-store` and delivers
  an independent sender token exclusively via the `vapormic_sender`
  `HttpOnly`, `SameSite=Lax`, `Secure`-in-production cookie scoped to
  `/api/notes/<id>/` with `Max-Age` capped at `expiresAt - now`.
- Added `credentials: 'include'` on the `POST /api/notes` upload fetch
  in `client/src/pages/Home.jsx`. No `server/src/routes/noteRoutes.js`
  changes were required in Task 3.1.
- Complete automated backend suite passed **`141/141`** across `10` test
  files (`9` new tests in `server/tests/tokenCapabilities.test.js`);
  frontend lint (`0` errors, `8` existing warnings) and production build
  passed.
- **Security caveats & pending Task 3.2:**
  - `POST /api/notes/:id/destroy` remains **unauthenticated** until
    **Task 3.2** enforces `vapormic_sender` verification and removes the
    current unauthorized destruction vulnerability.
  - `HttpOnly` prevents JavaScript from reading the raw token, but does
    not by itself prevent an XSS payload running in the origin from
    issuing credentialed requests.
  - Unit tests verify hash comparison correctness and rejection of
    malformed inputs, not constant-time execution timing.
  - Same-site / same-origin proxy deployments work with `SameSite=Lax`;
    cross-site deployments require proxy routing or `SameSite=None;
    Secure` evaluation in Task `3.5`.

**Dependencies:** Phase 2 completion.

#### Task 3.2 --- Secure sender-initiated destruction

**Purpose:** Require the sender capability for manual destruction.

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/routes/noteRoutes.js` - `client/src/pages/Home.jsx`

**Work:** - \[x\] Require the sender destruction capability on the
manual-destruction endpoint. - \[x\] Keep sender-initiated destruction
separate from recipient playback completion. - \[x\] Return safe,
consistent responses for invalid, missing, or already-used capabilities.

**Testing/verification:** - \[x\] Correct sender capability can destroy
the note. - \[x\] Wrong or missing capability is rejected. - \[x\]
Recipient capability alone cannot manually destroy the note. - \[x\]
Repeated destruction requests are handled safely.

**Task 3.2 notes:**
- Enforced `vapormic_sender` capability authorization and
  `isValidNoteId()` validation on `POST /api/notes/:id/destroy`
  ([noteController.js](server/src/controllers/noteController.js),
  [noteLifecycleService.js](server/src/services/noteLifecycleService.js)).
- Verifies `senderTokenHash` and hard expiry **before** path
  resolution, filesystem access, or state mutation; rejects missing,
  wrong, empty, malformed, cross-note, playback-only, legacy, expired,
  and already-deleted requests with generic `404` (`Message expired or
  destroyed`).
- Atomic `findOneAndUpdate()` includes `senderTokenHash`, immutable
  `_id`, `isListened: { $ne: true }` (blocking legacy consumed records),
  and shared `buildUnexpiredFilter()` covering both missing and `null`
  `expiresAt`.
- Restricts sender cleanup-only retries strictly to `DESTROYED` records
  with `cleanupPending: true` owned by the sender before hard expiry.
  Retains `vapormic_sender` on recoverable cleanup failures and clears it
  (`Max-Age=0`, trailing-slash path) only after both file and DB
  deletion succeed. Background expiry sweeps periodically retry pending
  cleanup.
- Complete automated backend suite passed **`152/152`** across `11` test
  files (`11` new tests in `server/tests/senderDestruction.test.js`,
  including disallowed-`Origin` CSRF regression check with a valid
  cookie and full DB/filesystem state checks on concurrent races);
  frontend lint (`0` errors, `8` existing warnings) and production build
  passed.
- **Manual browser verification results (fully verified):**
  - Fresh upload issued the `vapormic_sender` cookie with no browser
    cookie warnings.
  - `HttpOnly`, `SameSite=Lax`, and note-specific cookie path
    (`/api/notes/<id>/`) were verified.
  - Unauthorized destruction from Incognito returned `404`.
  - Authorized destruction from the original sender browser returned
    `200`.
  - Refreshing the revoked sharing link displayed `Message Burned`.
  - Cookie clearing and listener-side burning were **not** separately
    rechecked manually (both covered by automated backend tests).
- **Limitations & scope notes:**
  - Sender revocation cannot immediately revoke in-flight streams or
    erase already-buffered, downloaded, or heard audio.
  - Polished sender revocation UI controls remain deferred to Phase 4
    (Task `4.4`). No frontend files were modified in Task 3.2.

**Dependencies:** Task 3.1 and Phase 2 lifecycle implementation.

#### Task 3.3 --- Add rate limiting

**Purpose:** Reduce abuse of upload, lookup, claim, stream, heartbeat,
and destruction endpoints.

**Files to create:** - `server/src/middleware/rateLimit.js`

**Files to modify:** - `server/src/server.js` -
`server/src/routes/noteRoutes.js` - `server/package.json`

**Work:** - \[x\] Add rate limits to upload and note-creation
requests. - \[x\] Add appropriate limits to metadata lookup and
playback-claim requests. - \[x\] Protect streaming, heartbeat
(`POST /api/notes/:id/heartbeat`), and destruction endpoints without
breaking legitimate Range requests. - \[x\] Configure limits through a
maintainable policy.

**Testing/verification:** - \[x\] Repeated abusive requests are
limited. - \[x\] Normal note creation and playback remain functional. -
\[x\] Multiple Range requests from the same authorized playback session
are not incorrectly blocked. - \[x\] Rate-limit responses are handled by
the frontend. *(Metadata `429` screen and retry verified manually;
native audio stream throttling was not separately tested manually.)*

**Task 3.3 notes:**
- Installed `express-rate-limit` `^8.7.6` (using named `{ rateLimit,
  MemoryStore }` exports, default in-memory store, no Redis).
- Created `server/src/middleware/rateLimit.js` with centralized
  `RATE_LIMIT_POLICIES` and reusable `createRateLimiter()` factory
  (`standardHeaders: true`, `legacyHeaders: false`, `Retry-After`,
  default IPv6-aware key generation, consistent JSON `429` responses,
  and `resetRateLimiters()` for isolated test cleanup without weakening
  production defaults).
- Independent per-IP limits attached per route in
  `server/src/routes/noteRoutes.js` (with `uploadLimiter` strictly
  **before** `upload.single('audio')`):
  - Upload (`POST /api/notes`): `10` / `15 min`
  - Metadata (`GET /api/notes/:id`): `60` / `1 min`
  - Claim (`POST /api/notes/:id/claim`): `20` / `1 min`
  - Stream (`GET /api/notes/:id/stream`): `120` / `1 min`
  - Heartbeat (`POST /api/notes/:id/heartbeat`): `15` / `1 min`
  - Complete (`POST /api/notes/:id/complete`): `20` / `1 min`
  - Destroy (`POST /api/notes/:id/destroy`): `20` / `1 min`
  - Health (`GET /api/health`): unthrottled
- Added strict `parseTrustProxySetting()` in `server/src/server.js`
  (defaults to `false`, accepts only `false` or non-negative integer
  hop counts, rejects invalid values). Actual trusted proxy hop count
  **must** be verified against the deployment provider and network
  topology in **Phase 6** — do not assume `TRUST_PROXY=1` is universally
  safe.
- Updated `client/src/pages/Listen.jsx` so metadata HTTP `429` renders
  a retryable `Too Many Requests` state (`Try Again`) instead of falsely
  showing `Message Burned or Expired`, and clarified the audio error
  fallback message so interrupted/throttled streams never falsely mark a
  note consumed or burned.
- Automated verification passed: **`158/158`** backend tests across
  `12` test files (`6` new tests in `server/tests/rateLimit.test.js`),
  frontend lint (`0` errors, `7` existing warnings — reduced from `8`),
  production build (`538ms`), and snapshot-based DB/upload isolation
  (preserving 3 existing manual-test dev recordings untouched).
- **Manual browser verification results (verified):**
  - Deliberately exceeded the metadata rate limit in the browser.
  - `Too Many Requests` screen and `Try Again` button displayed
    correctly.
  - After waiting 60 seconds, clicking `Try Again` restored the normal
    playback screen.
  - Native audio stream throttling was **not** separately tested
    manually.
  - All `158` automated backend tests previously passed.
- **Limitations:**
  - Shared public IPs (NAT, campus/office Wi-Fi) share rate-limit
    buckets.
  - In-memory counters reset on server restart and are not shared across
    multiple instances.
  - IP-based limits do not fully prevent distributed abuse or guarantee
    a total storage cap.
  - Rate limiting complements, and never replaces, authentication or
    authorization.

**Dependencies:** Tasks 1.4, 2.2, 2.3, and 3.1.

#### Task 3.4 --- Strengthen upload validation and resource limits

**Purpose:** Validate accepted audio inputs and prevent excessive
resource use.

**Files to modify:** - `server/src/middleware/upload.js` -
`server/src/controllers/noteController.js` - `client/src/pages/Home.jsx`

**Work:** - \[x\] Define the accepted audio formats explicitly. - \[x\]
Validate file content where practical rather than trusting MIME headers
alone. - \[x\] Retain the existing 25 MB limit initially. - \[x\] Add a
maximum recording-duration policy. - \[x\] Reject empty, unsupported,
spoofed, or oversized uploads with clear errors.

**Testing/verification:** - \[x\] Valid supported audio uploads are
accepted. - \[x\] Spoofed MIME types are rejected where detectable. - \[x\]
Empty files are rejected. - \[x\] Oversized files are rejected. - \[x\]
Recordings over the configured duration are rejected. - \[x\]
Frontend displays validation errors clearly. *(Automated backend tests,
lint, build, and manual 10-minute recording flow verified; fake-file
rejection was verified through automated tests, not manually.)*

**Task 3.4 notes:**
- Centralized `MAX_FILE_SIZE_BYTES` (`25 * 1024 * 1024`),
  `MAX_DURATION_SECONDS` (`600`), and `HEADER_INSPECTION_BYTES` (`64`)
  in `server/src/config/audioFormats.js`; reused `MAX_FILE_SIZE_BYTES`
  in `server/src/middleware/upload.js`.
- Implemented bounded asynchronous container-header inspection (Node.js
  `fs.promises.open` + `read`, handle closed in `finally`, slicing
  strictly to `bytesRead`, zero new dependencies):
  - WebM (`audio/webm`): EBML ID (`1A 45 DF A3`) + VINT child walk
    requiring DocType element (`42 82`) strictly equal to `"webm"`
    (rejects Matroska `.mkv` and arbitrary text containing `"webm"`).
  - Ogg (`audio/ogg`): RFC 3533 27-byte minimum header, `"OggS"` magic,
    version `0x00`, valid flag bits (`(byte5 & 0xF8) === 0`), and
    `page_segments >= 1`.
  - MP4 (`audio/mp4`): ISO BMFF 16-byte minimum `ftyp` box, box size
    `>= 16` and 4-byte aligned, conservative audio/MediaRecorder major
    brand allowlist (`M4A `, `M4B `, `mp41`, `mp42`, `isom`, `iso2`,
    `iso4`, `iso5`, `iso6`, `dash`; excludes `qt  `, `M4V `).
- Enforced validation in `createNote()` **before** DB persistence or
  `vapormic_sender` issuance: `0`-byte files (`400`), finite duration
  `> 600s` (`400`, preserving Task 1.4 sanitization of negative/non-finite
  durations to `0`), mismatched/spoofed headers (`415`), and unexpected
  filesystem read errors (`500`, distinct from `415`), always unlinking
  rejected uploads and releasing active-upload tracking.
- Updated `client/src/pages/Home.jsx` to display the `10:00` cap, track
  actual elapsed time (`Date.now() - recordingStartedAtRef.current`),
  auto-stop cleanly at `600s` with a duplicate-stop guard, clamp rounded
  duration to `<= 600`, clean up timers/tracks, and preserve preview,
  re-record, upload, and error handling.
- Added synthetic container-header fixture helper
  `server/tests/helpers/audioFixtures.js` (clearly documented as NOT
  playable audio) and `8` new tests in
  `server/tests/uploadValidation.test.js`.
- Automated verification passed: **`166/166`** backend tests across
  `13` test files, frontend lint (`0` errors, `7` existing warnings),
  production build (`481ms`), and snapshot-based DB/upload isolation
  (all `4` existing manual-test dev recordings untouched).
- **Manual browser verification results (verified):**
  - The 10-minute recording limit indicator displayed correctly.
  - Normal recording, upload, playback, and automatic burn worked
    successfully.
  - A full 10-minute recording automatically stopped at the maximum
    limit.
  - The maximum recording length notice appeared correctly.
  - The maximum-length recording uploaded successfully and generated a
    sharing link.
  - All `166` automated tests previously passed.
  - Fake-file rejection was verified through automated tests, **not**
    manually.
  - Cross-browser compatibility and actual server-side audio duration
    verification remain documented limitations.
- **Limitations:**
  - Container-header inspection does not prove the entire file is valid,
    audio-only, or uncorrupted.
  - Reported duration is client-controlled and can be spoofed; server-side
    duration parsing is deferred.
  - Frontend recording timers may be affected by browser background
    throttling.
  - Real browser format compatibility must be verified rather than
    assumed.
  - Existing stored notes are not retroactively validated.

**Dependencies:** Tasks 1.2, 1.4, and 4.1.

#### Task 3.5 --- Secure transport and production security configuration

**Purpose:** Ensure production traffic and stored audio access follow
the intended security model.

**Files to modify:** - `server/src/server.js` - `server/.env.example` -
`README.md` - Hosting/reverse-proxy configuration, if present.

**Work:** - \[x\] Require HTTPS in production through the
deployment/reverse-proxy setup. *(App-level production HTTPS guard
implemented; live deployment TLS/proxy enforcement deferred to Phase 6.)*
- \[x\] Configure production CORS origins. - \[x\] Keep audio private
and accessible only through controlled routes. - \[x\] Ensure secrets
and capability values are not logged. - \[x\] Make retention and
security claims match the actual implementation. - \[x\] Do not claim
E2EE or zero-knowledge behavior unless it is implemented and verified.

**Testing/verification:** - \[ \] Production traffic uses HTTPS.
*(App-level `403` guard & HSTS verified in automated tests; live HTTPS,
frontend hosting headers, cookie, and proxy topology verification
deferred to Phase 6.)* - \[x\] Allowed and disallowed CORS origins
behave as configured. - \[x\] Audio is not publicly accessible through a
static path. - \[x\] Logs do not contain raw capabilities or secrets. -
\[x\] README and UI claims accurately describe the security model.
*(Manual UI wording review completed and final corrections applied;
automated scan confirmed 0 unsupported claims across `client/src/` and
`client/index.html`.)*

**Task 3.5 notes:**
- Added zero-dependency security headers middleware in
  `server/src/server.js` (`app.disable('x-powered-by')`,
  `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, `Permissions-Policy:
  microphone=(self), camera=(), geolocation=()`, `Cache-Control:
  no-store` on `/api/notes` responses including errors, and
  `Strict-Transport-Security: max-age=31536000` only on secure
  production requests without `includeSubDomains`).
- Added strict `parseAllowedOrigins()` and `validateProductionConfig()`
  in `server/src/server.js` (runs before DB connect, HTTP listen, or
  worker startup): requires `MONGODB_URI` and valid exact HTTPS
  `CLIENT_URL` origin(s) in production, rejects wildcards/credentials/
  paths/queries/fragments, removes localhost fallbacks in production,
  narrows CORS to `GET,POST,OPTIONS` + `Content-Type,Range`, and never
  leaks credentials in errors.
- Added app-level production HTTPS guard (`403` on plain HTTP API
  requests; exempts `GET /api/health` for internal probes). Spoofed
  `X-Forwarded-Proto` is ignored when `TRUST_PROXY` is `false`.
- Replaced all unsupported E2EE, zero-knowledge, zero-retention, and
  absolute-deletion claims across `client/src/App.jsx`,
  `client/src/components/Header.jsx`, `client/src/pages/Home.jsx`,
  `client/src/pages/Listen.jsx`, `client/index.html`, and `README.md`
  without redesigning UI or adding Phase 4 revocation controls.
- Follow-up manual UI wording review caught and fixed remaining copy:
  - `client/src/pages/Listen.jsx`: replaced `Play-Once Notice` with
    `Single-Listener Notice` explaining server-side removal and that
    previously saved device copies cannot be erased; replaced burned
    badge `Vaporized` with `Unavailable`.
  - `client/src/pages/Home.jsx`: replaced `Vaporizes after listening`
    with `Deleted from server after listening`.
  - `client/index.html`: updated meta description to accurate
    single-listen + 24-hour expiry phrasing.
- Updated `server/.env.example` with all runtime variables and Phase 6
  warnings.
- Automated verification passed: **`171/171`** backend tests across
  `14` test files (`5` new tests in `server/tests/securityConfig.test.js`),
  frontend lint (`0` errors, `7` existing warnings), and production
  build (`454ms` after final text-only corrections).
- **Deferred to Phase 6 (deployment-specific verification):**
  - Live production HTTPS termination, frontend HTML document security
    headers at the hosting layer, production cookie behavior, and exact
    reverse-proxy `TRUST_PROXY` hop count verification (**Phase 6**).
- **Limitations:**
  - API security headers alone do not protect the frontend HTML
    document; equivalent hosting-layer headers are required in Phase 6.
  - App-level HTTPS rejection cannot undo plaintext transmission already
    sent over HTTP; hosting/proxy-layer HTTPS redirection is mandatory.
  - `SameSite=Lax` and CORS alone do not provide complete CSRF
    protection for cross-site deployments; same-origin proxying is
    recommended.

**Dependencies:** Tasks 1.1, 3.1, 3.2, and 3.4.

**Phase 3 exit criteria:** - \[x\] Anonymous access is
capability-controlled. - \[x\] Sender and recipient permissions are
separated. - \[x\] Sensitive endpoints are rate-limited. - \[x\] Upload
and transport security policies are enforced. *(Live production HTTPS &
proxy verification deferred to Phase 6.)* - \[x\] Security and
encryption claims are truthful.

### Phase 4 --- Frontend reliability and lifecycle integration

#### Task 4.1 --- Harden recording and preview behavior

**Purpose:** Make recording reliable across normal, interrupted, and
error conditions.

**Files to modify:** - `client/src/pages/Home.jsx`

**Work:** - \[x\] Handle microphone permission denial. - \[x\] Handle
MediaRecorder errors and stop events. - \[x\] Prevent duplicate
start/stop operations. - \[x\] Release microphone tracks and audio
resources when no longer needed. - \[x\] Revoke temporary object URLs
when appropriate. - \[x\] Keep reset and record-again behavior
consistent.

**Testing/verification:** - \[x\] Test short and normal recordings. - \[x\]
Test repeated record/stop/reset cycles. - \[x\] Test microphone
permission denial. - \[ \] Test browser/MediaRecorder errors.
*(Physical microphone disconnection and simulated hardware failure
testing remain unverified and are deferred to Phase 5.)* - \[x\]
Verify tracks/resources are released.

**Task 4.1 notes:**
- Hardened `client/src/pages/Home.jsx` only (no backend changes, no new
  dependencies, no palette/theme redesign):
  - Added StrictMode-safe `isMountedRef`, monotonic `recordingSessionRef`
    generation guard, `isStartingRef`, `isStoppingRef`, and explicit
    `'starting'` / `'stopping'` transition states with disabled controls.
  - Checked `isMountedRef` and `recordingSessionRef` immediately after
    `await getUserMedia()` and inside async callbacks/`catch`/`finally` so
    cancelled or stale sessions release streams and never clobber a
    newer session.
  - Centralized idempotent `releaseVisualizerAndTimer()`,
    `stopMediaStream()`, and `releaseRecordingResources()` (keeping
    `ondataavailable`/`onstop`/`onerror` attached during normal stops so
    final audio chunks arrive before stream teardown).
  - Separated mount-only cleanup `useEffect(..., [])` from dedicated
    `audioUrl` revocation `useEffect(..., [audioUrl])`.
  - Entered `'preview'` exclusively inside `mediaRecorder.onstop` after
    validating MIME format and non-empty final Blob.
  - Added `track.onended`, `mediaRecorder.onerror`, specific mic error
    messages (`NotAllowedError`, `NotFoundError`, `NotReadableError`,
    `OverconstrainedError`), preview `<audio>` `onError`, visible
    preview playback rejection error, replay-after-end reset, and safe
    `handleSeek` guards.
  - Preserved existing `600s` duration cap, wall-clock elapsed time,
    MIME selection, canonical extension, and `credentials: 'include'`.
  - Fixed the preview progress bar `Infinity`-duration bug (Chromium
    `MediaRecorder` WebM Blobs): added finite positive duration helper
    `getEffectiveDuration()`, kept recorded elapsed `duration` separate
    from browser-reported `previewDuration`, added `onLoadedMetadata` /
    `onDurationChange` guards ignoring `Infinity`/`NaN`, smoothed active
    playback progress via a single cancelled `requestAnimationFrame` loop
    (retaining `timeupdate` fallback), clamped progress to `0..100`, and
    wrapped seeking in `try/catch`.
- **Manual browser verification results (Task 4.1 complete):**
  - Normal recording and preview playback confirmed.
  - Smooth preview progress without sudden jumps confirmed.
  - Pause, resume, seeking, and replay confirmed.
  - Rapid Record and Finish clicks handled correctly.
  - Microphone permission denial shows an appropriate error, and
    recording recovers after permission is restored.
  - Repeated recording and reset cycles work correctly.
  - Microphone indicator disappears after finishing and after
    refreshing during recording.
  - Physical microphone disconnection and simulated hardware failure
    testing remain unverified and are deferred to **Phase 5**.
- Automated checks passed: **`171/171`** backend tests (`14/14` files),
  frontend lint (`0` errors, same `7` existing warnings — zero new
  warnings in `Home.jsx`), production build (`579ms` after preview
  progress fix), and all `6` existing dev recordings untouched.

**Dependencies:** Phase 1 completion; coordinate with Task 3.4 for
duration policy.

#### Task 4.2 --- Improve upload status and error handling

**Purpose:** Make upload progress and failures understandable and
prevent duplicate submissions.

**Files to modify:** - `client/src/pages/Home.jsx`

**Work:** - \[x\] Show upload progress/status. - \[x\] Prevent duplicate
upload submissions. - \[x\] Handle network errors, server errors, and
rate-limit responses. - \[x\] Provide a safe retry path where the note
has not already been created. - \[x\] Preserve clear success behavior
after a note is created.

**Testing/verification:** - \[x\] Test successful upload. - \[x\] Test
network interruption. - \[ \] Test server-side validation errors.
*(Untested in browser for Task 4.2 UI; deferred to **Phase 5**.)* - \[
\] Test rate-limit response. *(Upload `429` UI handling untested in
browser; deferred to **Phase 5**.)* - \[x\] Verify duplicate submissions
do not create unintended duplicate notes.

**Task 4.2 notes:**
- Implemented inside `client/src/pages/Home.jsx` only (no backend
  changes, no new dependencies, no Cancel Upload button, no UI/palette
  redesign):
  - Switched `POST /api/notes` to `XMLHttpRequest` with
    `withCredentials = true` (preserves `FormData` fields and backend
    API contract; note that actual cookie acceptance depends on browser
    policies and deployment configuration).
  - Added synchronous `isUploadingRef`, monotonic `uploadSessionRef`,
    and `uploadXhrRef` abort cleanup on reset and unmount.
  - Pauses preview audio and cancels its `rAF` loop before uploading.
  - Reports genuine byte percentage when `event.lengthComputable` is
    `true` (indeterminate otherwise), then switches to
    `"Waiting for Server Confirmation..."` once `xhr.upload.onload`
    fires (never treats `100%` uploaded bytes as note creation).
  - Added `60_000` ms timeout, safe JSON parsing (`safeParseJson`),
    status-specific handling for `400`, `413`, `415`, `429` (including
    `Retry-After` seconds or HTTP-date when accessible), `500`, `502`,
    `503`, and `504`, advisory `navigator.onLine` hint, and strict `201`
    validation (`success === true`, valid note ID, matching
    `/listen/<id>` URL).
  - Never auto-retries `POST` requests; warns that retrying may create
    a second link whenever server-side creation cannot be ruled out
    (network errors, timeouts, `500`/`502`/`504`, malformed/unexpected
    `2xx` responses).
  - Preserves `audioBlob`, `audioUrl`, `previewDuration`, and recorded
    elapsed `duration` on recoverable failures.
- **Manual browser verification results (Task 4.2 complete for essential flows):**
  - Successful upload and link generation confirmed.
  - Real upload progress observed under 3G throttling.
  - Single upload request observed during duplicate-click testing.
  - Offline error handling confirmed.
  - Recording and preview preserved after upload failure.
  - Successful retry after reconnecting confirmed.
  - Sender authorization verified via HTTP `200` destroy request.
  - Preview playback stops automatically when uploading.
  - Refreshing during an upload returns cleanly to the initial recording
    screen without freezing.
- **Automated checks passed:** **`171/171`** backend tests (`14/14`
  files), frontend lint (`0` errors, same `7` existing warnings), and
  production build (`606ms`).
- **Deferred to Phase 5 (not manually tested in browser):**
  - HTTP `400`, `413`, `415`, `429` (`Retry-After`), `500`, `502`,
    `503`, and `504` upload error screens, `60s` timeout handling, and
    malformed/unexpected `201` responses.
- **Known limitation (future improvement):** Backend `POST /api/notes`
  does not yet support idempotency keys, so retrying after an uncertain
  outcome can create a second note.

**Dependencies:** Tasks 1.2, 1.4, 3.3, and 3.4.

#### Task 4.3 --- Integrate the recipient UI with the playback lifecycle

**Purpose:** Make the recipient experience accurately reflect backend
session and lifecycle states.

**Files to modify:** - `client/src/pages/Listen.jsx`

**Work:** - \[x\] Integrate playback claim and session credential
handling. - \[x\] Handle available, reserved, consumed, destroyed,
expired, and invalid states. - \[x\] Support seeking within the same
authorized session. - \[x\] Display clear errors for rejected or expired
sessions. - \[x\] Coordinate completion signaling with the backend
lifecycle service.

**Testing/verification:** - \[x\] Test first-time recipient flow. - \[x\]
Test second independent recipient attempt. - \[x\] Test same-session
seeking. - \[x\] Test interrupted playback and resume policy. *(Original
listener resume, heartbeat renewal, blocked metadata recovery, and
unmount stop passed manually; rapid resume races, detailed route-change
races, and heartbeat cleanup edge checks remain pending for **Phase
5**.)* - \[ \] Test consumed, destroyed, expired, and invalid note
states. *(Consumed natural completion, manual `Burn Note Now`, and
post-completion refresh → `Voice Note Unavailable` passed manually;
sender-destroyed, expired, invalid note ID, and `429` rate-limit
regression browser checks remain pending for **Phase 5**.)*

**Dependencies:** Tasks 2.1--2.5 and 3.1.

**Task 4.3 notes:**
- Hardened `client/src/pages/Listen.jsx` only (no backend changes, no
  new dependencies, no UI/palette redesign):
  - Adapted the verified Task `4.1` finite-duration helper
    (`getEffectiveDuration`) and single `requestAnimationFrame` progress
    loop (`playbackRafRef`) keeping `serverDuration` separate from
    browser-reported `mediaDuration`, listening to both
    `onLoadedMetadata` and `onDurationChange`, rejecting `Infinity`/`NaN`,
    clamping progress `0..100`, disabling seek until claimed, and
    wrapping seeks in `try/catch`. Progress animation never triggers
    completion.
  - Added synchronous `isClaimingRef` and `isResumingRef` guards plus
    route-specific `noteSessionRef` generation checks and StrictMode-safe
    `isMountedRef` across metadata, claim, resume, heartbeat, and
    complete flows.
  - Keyed `<audio key={id}>` and reset all refs/state on `:id` changes
    and unmount; captured `audioRef.current` in effect cleanup.
  - Guarded `handleAudioError()` with refs (`isCompletingRef`,
    `completionDoneRef`, `hasClaimedRef`, `streamUrlRef`) so completion
    teardown never overwrites `'completion_error'` or `'burned'`.
  - Distinguished retryable metadata load errors (`'load_error'` for
    network/`500`/`503`) and preserved `'rate_limited'` (`429`); kept
    uncertain claim failures retryable without marking notes unavailable.
  - Replaced `"Message Burned or Expired"` heading with neutral
    `"Voice Note Unavailable"` copy (never reveals claim ownership).
  - Resolved all `6` existing `oxlint` warnings in `Listen.jsx` with
    zero rule suppressions.
- **Manual browser verification results (Task 4.3 complete for essential flows):**
  - Metadata loads without claiming playback.
  - Single claim request observed during rapid Play clicks.
  - Smooth playback progress without jumping.
  - Pause, resume, forward and backward seeking confirmed.
  - Successful heartbeat renewal confirmed.
  - Second listener rejected with neutral `Voice Note Unavailable`
    messaging.
  - Original listener can resume and finish playback.
  - Natural completion returns HTTP `200`.
  - Blocked metadata API request displays `Unable to Load Note`.
  - `Try Again` recovers successfully after removing request blocking.
  - Manual `Burn Note Now` returns HTTP `200`.
  - Refresh after completion displays `Voice Note Unavailable`.
  - Navigating away during playback stops audio immediately with no
    console errors.
- **Automated checks passed:** **`171/171`** backend tests (`14/14`
  files, `22.57s`), frontend lint (`0` errors, `1` pre-existing warning
  in `src/App.jsx:22`), and production build (`378ms`).
- **Deferred to Phase 5 (unverified / not marked passed):**
  - Rate-limit (`429`) regression in browser.
  - Rapid resume race conditions.
  - Detailed route-change (`/listen/idA → /listen/idB`) race
    conditions.
  - Heartbeat cleanup edge checks on rapid/error transitions.
  - Browser verification of sender-destroyed, expired, and invalid note
    ID states against the updated Task `4.3` UI.
- **Remaining limitations:**
  - No frontend unit or E2E test suite yet (planned for Phase `5`).
  - Chromium `MediaRecorder` WebM seeking may be unavailable before
    finite metadata resolves.
  - `requestAnimationFrame` pauses in background tabs (`timeupdate`
    fallback remains active).
  - `1` pre-existing `oxlint` warning remains in `src/App.jsx:22`
    (`react(purity)` on `new Date().getFullYear()`).

#### Task 4.4 --- Update sender messaging and security claims

**Purpose:** Explain the sender's capabilities and the actual
privacy/security behavior accurately.

**Files to modify:** - `client/src/pages/Home.jsx` -
`client/src/components/Header.jsx` - `client/src/index.css` - Relevant
README content.

**Work:** - \[x\] Explain the recipient link and separate sender
destruction credential. - \[x\] Explain expiry and playback behavior
accurately. - \[x\] Remove unsupported "Encrypting & Storing Note",
E2EE, or zero-knowledge claims unless the corresponding functionality
has been implemented and verified. - \[x\] Keep the UI consistent with
the actual backend lifecycle.

**Testing/verification:** - \[x\] Verify sender sees the correct
recipient link and destruction credential. - \[x\] Verify no sender
secret is embedded in the recipient link. - \[x\] Verify user-facing
lifecycle/security statements match backend behavior.

**Dependencies:** Tasks 3.1, 3.2, 3.5, and 4.2.

**Task 4.4 notes:**
- Implemented sender revocation controls and accurate wording in
  `client/src/pages/Home.jsx`, `client/src/components/Header.jsx`, and
  `README.md` (zero backend changes, zero new dependencies, existing
  colour palette and layout preserved):
  - Added Option B same-tab `sessionStorage` recovery
    (`vapormic_current_note`) storing **only** the non-secret `id` and
    clamped `duration` (never sender/playback tokens). Validates
    restored data strictly, reconstructs the shareable URL safely from
    `window.location.origin`, handles missing/malformed/inaccessible
    `sessionStorage` gracefully, and clears metadata on `Record Another`
    and confirmed `200` revocation.
  - Implemented inline **Revoke Voice Note** → **Cancel** / **Confirm
    Revoke** flow using credentialed `POST /api/notes/:id/destroy` with
    synchronous `isRevokingRef` double-click protection,
    `AbortController`, `30s` timeout, monotonic `revokeSessionRef`
    generation guards, safe reset/unmount cleanup, manual `Retry
    Revoke` (no auto-retry), and disabled `Record Another` while
    revocation is in progress.
  - Enforced accurate response semantics: `200` (`success === true`)
    confirms server-side revocation; `404` uses neutral wording covering
    both unavailable notes and missing/invalid sender authorization;
    `500` notes possible logical unavailability with pending cleanup;
    network failures, timeouts, malformed `2xx`, and ambiguous gateway
    errors never claim confirmed deletion; retries never promise `200`.
  - Tightened wording across `Home.jsx` (renamed `Test Note in New Tab`
    → `Open Link in New Tab` with preview-vs-Play note, `24-Hour TTL` →
    `24-Hour Expiry`, `Self-Destruct` → `Removal`, disclosed browser-only
    separate sender auth, no tab-close persistence guarantee, no
    guaranteed immediate stream interruption, and no JS verification of
    cookie acceptance/deletion) and `Header.jsx` (`Play-Once Burn` →
    `Single-Listen`, `24h TTL` → `24h Expiry`).
  - Updated `README.md` with implemented sender controls, limitations,
    and deferred Phase `6` cross-origin `Retry-After` verification.
- **Manual browser verification results (Task 4.4 complete for essential flows):**
  - Sender controls appear after successful upload.
  - Same-tab refresh restores the created screen.
  - `sessionStorage` contains only note ID and duration, without private
    tokens.
  - Cancelling revocation keeps the note available.
  - Revoking an unplayed note returns HTTP `200`.
  - Rapid double-click produces only one destroy request.
  - Successful revocation hides sharing controls.
  - Revoked recipient link displays `Voice Note Unavailable`.
  - Revocation during active recipient playback succeeds.
  - Already-buffered audio may continue playing, but refreshing the
    recipient page shows `Voice Note Unavailable`.
  - Revoking an already-consumed note returns HTTP `404` with neutral
    messaging.
  - Offline revocation displays an uncertain-outcome warning.
  - Manual retry after reconnecting succeeds.
  - `Record Another` clears `sessionStorage` and refreshing does not
    restore the previous note.
- **Automated checks passed:** **`171/171`** backend tests (`14/14`
  files, `22.47s`), frontend lint (`0` errors, `1` pre-existing warning
  in `src/App.jsx:22`), production build (`395ms`), and
  `git diff --check`.
- **Deferred / unverified (not marked passed):**
  - Phase `5`: HTTP `400`, `429` (`Retry-After`), `500`
    (cleanup-pending), `502`/`504`, `503`, `30s` timeout, malformed
    `2xx`, corrupted/inaccessible `sessionStorage` fallback, and all
    previously deferred Phase `4` edge cases (Task `4.1` physical mic
    disconnection/hardware failure; Task `4.2` upload HTTP error screens,
    `60s` timeout, malformed `201`; Task `4.3` `429` regression, rapid
    resume races, detailed route-change races, heartbeat cleanup edge
    checks, and sender-destroyed/expired/invalid note ID UI checks).
  - Phase `6`: cross-origin `Retry-After` header exposure
    (`exposedHeaders`) if frontend and API are deployed on separate
    origins, plus hosting-layer security headers and HTTPS enforcement.
- **Future improvements (not deployment blockers):**
  - Immediate recipient playback interruption via real-time revocation
    notifications (e.g., SSE/WebSockets); currently, already-buffered
    audio may keep playing until the next heartbeat/stream/complete
    request or page refresh.
  - Upload idempotency keys on `POST /api/notes` (deferred from Task
    `4.2`).

**Phase 4 exit criteria:** - \[x\] Recording and preview resource
handling is reliable. - \[x\] Upload progress and errors are clear. - \[x\]
Recipient UI follows backend lifecycle states. - \[x\] Sender messaging
reflects the real security model. *(Essential flows verified; deferred
edge cases and HTTP error scenarios tracked in Phases `5` and `6`.)*

### Phase 5 --- Quality assurance

#### Task 5.1 --- Complete backend lifecycle and validation tests

**Files covering Task 5.1 (existing suites reused — no redundant reorganization):**
- `server/tests/noteRoutes.test.js` (upload/metadata/stream/Range/path safety/MIME/CORS/oversized `413`/malformed metadata `404`)
- `server/tests/uploadValidation.test.js` (format headers, empty `400`, missing file `400`, spoofing `415`, `600s` cap, duration sanitization, read error cleanup)
- `server/tests/noteLifecycle.test.js`, `playbackClaim.test.js`, `playbackStream.test.js`, `playbackHeartbeat.test.js`, `noteCompletion.test.js` (recipient lifecycle & playback authorization)
- `server/tests/tokenCapabilities.test.js`, `senderDestruction.test.js` (sender capabilities, authorization & failed-upload cleanup)
- `server/tests/noteExpiry.test.js`, `orphanRecovery.test.js`, `rateLimit.test.js`, `startup.test.js`, `securityConfig.test.js` (expiry, recovery, limits, startup/shutdown, transport config)

**Work:** - \[x\] Cover note creation and metadata. - \[x\] Cover
recipient access and playback session authorization. - \[x\] Cover
sender destruction authorization. - \[x\] Cover expiry and physical file
deletion. - \[x\] Cover upload validation and resource limits.

**Testing/verification:** - \[x\] All backend test suites pass against
an isolated test database and temporary storage. - \[x\] Failure paths
and cleanup are asserted, not just successful responses.

**Task 5.1 notes:**
- Reused all `14` existing backend suites (`171` tests baseline) instead
  of duplicating suites under placeholder filenames; extended `3`
  existing files with zero application code changes:
  - `server/tests/noteRoutes.test.js`: asserted `set-cookie` is absent
    on oversized `> 25 MiB` (`413`) and unexpected-field (`400`)
    uploads; added test verifying malformed metadata IDs on
    `GET /api/notes/:id` return generic `404` (`Message expired or
    destroyed`), preserving existing behavior.
  - `server/tests/uploadValidation.test.js`: added test verifying
    missing audio file (`400`, `'Audio file is required'`) leaves no
    file, DB record, or sender cookie; expanded negative/non-finite
    duration sanitization coverage to include `'-Infinity'` and `'NaN'`.
  - `server/tests/tokenCapabilities.test.js`: added empty temp-uploads
    and zero DB-record assertions on all failed-upload cases (`400`
    missing file, `415` unsupported MIME, `500` DB save failure).
- **Automated checks passed:** **`173/173`** backend tests (`14/14`
  files, `22.85s`, up from `171/171`), frontend lint (`0` errors, `1`
  pre-existing warning in `src/App.jsx:22`), production build
  (`389ms`), and `git diff --check`.
- **Isolation verified:** `vapormic_test` dropped/absent, `vapormic`
  dev DB intact (`10` notes), `server/uploads/` intact (`10` `.webm`
  files + `.gitkeep`), no lingering `*vapormic*` temp directories.

**Dependencies:** Phases 1--4.

#### Task 5.2 --- Add concurrency tests

**Files to create:** - `server/tests/concurrentPlayback.test.js` -
`server/tests/concurrentDestruction.test.js`

**Work:** - \[x\] Test simultaneous playback claims. - \[x\] Test Range
requests from the owning session. - \[x\] Test competing destruction and
completion requests. - \[x\] Test expiry racing with
playback/destruction where applicable.

**Testing/verification:** - \[x\] Only one independent playback session
can claim a note. - \[x\] Same-session Range requests work. - \[x\]
Competing lifecycle operations leave a consistent final state. - \[x\]
No test produces an orphaned or prematurely deleted file.

**Task 5.2 notes:**
- Added `2` dedicated concurrency suites (`+9` tests total, zero
  application code changes, zero bugs discovered):
  - `server/tests/concurrentPlayback.test.js` (`4` tests): `12`
    simultaneous claims (exact `1` winner, intact file, winner-only
    stream), `8` parallel authorized Range requests + `2` unauthorized
    Range probes (exact bytes, headers, non-rotated token), `4` parallel
    Range requests + `4` heartbeats (lease renewed, unchanged token,
    hard `expiresAt` cap), and concurrent streaming vs `/complete`
    (Windows recoverable `EBUSY`/`EPERM` handling, recognized
    stream-abort errors only, cleanup & resurrection checks).
  - `server/tests/concurrentDestruction.test.js` (`5` tests): burst
    `3` `/complete` + `3` `/destroy` (mutually exclusive winning role,
    allowing same-role cleanup-only retries while `cleanupPending:
    true`, `Max-Age=0` clear cookie on `200`, `404` on losing role),
    deterministic `EACCES` unlink race (single terminal state,
    losing-role retry rejected `404`, winning-role retry recovers),
    3-way `claim` + `destroy` + `runExpirySweep()` on both expired and
    unexpired `AVAILABLE` notes, and concurrent streaming vs `/destroy`
    (honors documented in-flight/buffered stream limitation, strict
    post-race `404`, cleanup & resurrection checks).
- **Repeated-run verification:** `3/3` consecutive runs passed (`2/2`
  files, `9/9` tests in `2.51s`, `2.47s`, `2.50s` — zero flakiness).
- **Automated checks passed:** **`182/182`** backend tests (`16/16`
  files, `25.08s`, up from `173/173` across `14` files), frontend lint
  (`0` errors, `1` pre-existing warning in `src/App.jsx:22`), production
  build (`386ms`), and `git diff --check`.
- **Isolation verified:** `vapormic_test` absent, `vapormic` dev DB
  intact (`10` notes), `server/uploads/` intact (`10` `.webm` files +
  `.gitkeep`), `0` lingering `*vapormic*` temp directories.

**Dependencies:** Tasks 2.2--2.6 and 3.2.

#### Task 5.3 --- Add frontend end-to-end tests

**Files/directories created:**
- `client/playwright.config.js`
- `client/tests/e2e/support/e2eEnv.js`
- `client/tests/e2e/globalSetup.js`
- `client/tests/e2e/globalTeardown.js`
- `client/tests/e2e/coreLifecycle.spec.js` (real integration tests)
- `client/tests/e2e/errorStates.spec.js` (mocked UI-only tests)

**Files modified:**
- `package.json`, `client/package.json`, `client/package-lock.json`
- `client/vite.config.js`, `.gitignore`

**Work:** - \[x\] Test sender recording/upload journey. - \[x\] Test
recipient opening and playback journey. - \[x\] Test one-time playback
behavior. - \[x\] Test sender destruction and expiry states. - \[x\]
Test common error states.

**Testing/verification:** - \[x\] Full sender-to-recipient journey
passes in the test environment. - \[x\] Tests verify both visible UI
behavior and expected API interactions.

**Task 5.3 notes:**
- Installed `@playwright/test` (`devDependency` in `client/`) and pinned
  Playwright Chromium. Configured isolated single-worker E2E runner on
  dedicated ports `4175` (frontend) and `5055` (backend) using
  `vapormic_e2e` and an OS temp upload directory with safety guards,
  port-availability checks, exclusive run lock, partial-startup cleanup,
  graceful owned-process-only teardown, and `VITE_E2E_FORCE_PROXY=1`
  overriding `client/.env`'s `VITE_API_BASE_URL` so requests always hit
  the isolated proxy.
- **Real integration tests (`coreLifecycle.spec.js`, `4/4` passing,
  `2` consecutive runs passed):**
  - Journey A: record (fake mic), preview, upload, preview-without-claim,
    `HttpOnly`/`SameSite=Lax`/trailing-slash cookie checks, pause,
    second-recipient `404` rejection, resume, natural completion (`200`),
    DB & physical file cleanup **before teardown**, reload unavailable.
  - Journey B: same-tab refresh restore from non-secret `sessionStorage`
    (`{ id, duration }`), cancel keeps note, revoke (`200`) hides
    controls & clears storage, DB/file cleanup, recipient reload
    unavailable.
  - Journey C: `Record Another` clears `sessionStorage` and refresh
    stays idle while the shared note stays live on server/disk.
  - Journey D: sender revocation after recipient completes returns
    `404` with neutral `Note Unavailable or Unauthorized` heading.
- **Mocked UI-only tests (`errorStates.spec.js`, `6/6` passing; do not
  verify backend behavior):**
  - Upload HTTP `400`/`413`/`415`/`429` (`Retry-After`)/`500`/`502`/`503`/`504`,
    network abort, malformed `201`, preserving preview.
  - Recipient metadata `500`/`503`/`429`/`404` + `Try Again`, claim
    `429`/`500` retryable, stream abort pause, completion `500` →
    `Cleanup Pending` → `Retry Cleanup`.
  - Sender revoke `400`/`429`/`500`/`502`/`503`/`504`/malformed
    `200`/network + `Retry Revoke`, duplicate-click guard (`1` request,
    `Record Another` disabled while revoking), neutral `404`.
  - `sessionStorage` corrupted JSON, invalid ID, negative-duration
    sanitization (`00:00`), and `SecurityError` fallback.
  - True client-side route-change race (`/listen/staleNoteA →
    /listen/freshNoteB` via `pushState` + `popstate`).
- **Automated checks passed:** `10/10` Playwright E2E tests (`33.2s`),
  repeat real E2E run `4/4` (`25.8s`), `182/182` backend tests (`16/16`
  files, `25.03s`), frontend lint (`0` errors, `1` pre-existing warning
  in `src/App.jsx:22` across `12` files), production build (`411ms`),
  and `git diff --check`.
- **Deferred / unverified (not marked passed):**
  - Real wall-clock `60s` XMLHttpRequest upload timeout and `30s` revoke
    timeout (not driven with fake clock because Playwright's clock does
    not reliably control native XHR timers).
  - Continuous `> 5`-minute playback heartbeat soak test and background
    tab timer throttling.
  - Physical microphone disconnection / hardware failure simulation.
  - Cross-browser verification (Chrome, Edge, Brave, Firefox — **Task
    5.4**) and Safari/mobile devices (not installed on host).
  - Server-side `404` for an actually expired (`> 24h`) note via browser
    UI was not separately seeded in E2E (covered thoroughly by backend
    `noteExpiry.test.js` and `concurrentDestruction.test.js`).

**Dependencies:** Tasks 4.1--4.4 and stable backend behavior from Phases
1--3.

#### Task 5.4 --- Cross-browser verification and documentation update

**Files to modify:** - `README.md` - Relevant testing documentation.

**Work:** - \[x\] Verify recording and playback in supported desktop
browsers. - \[x\] Verify supported MediaRecorder formats. - \[x\] Verify
seeking/Range behavior. *(Backend Range handling verified by automated
suites; frontend seeking is conditionally restricted to finite native
`duration` and usable `seekable` ranges — see documented seeking
limitation below.)* - \[x\] Document tested browser support and known
limitations.

**Testing/verification:** - \[x\] Record results for each supported
browser. - \[x\] Confirm documented support matches actual test results.

**Dependency security remediation & Mongoose 9 migration (pre-Task 5.4):**
- **Client updates (`0` vulnerabilities — full and `--omit=dev`):**
  - `react-router-dom` `7.18.4` → `7.18.8` (resolves high
    `react-router` advisories `GHSA-2rq8-3rm6-2w8f` &
    `GHSA-qhgm-jj2j-75wj`).
  - `vite` `8.3.5` → `8.4.6` (resolves critical dev-server RCE
    `GHSA-p4f5-76q4-ffq7`).
  - Moved `@tailwindcss/vite` (`^4.3.3`) from `dependencies` to
    `devDependencies`.
- **Server Mongoose 8 → 9 migration (`0` prod vulnerabilities):**
  - Upgraded `mongoose` `8.24.15` → **`9.14.1`** (resolves `mongodb`
    `6.20.0` → **`7.10.1`**, clearing all `3` driver advisories:
    `GHSA-qmhq-mh7j-xr7c`, `GHSA-77w5-j825-v4qm`,
    `GHSA-c5cf-gf4q-92vj`, plus all `4` Mongoose `8.x` advisories:
    `1251552`, `1251556`, `1254599`, `1255139`).
  - **Minimum Node.js requirement:** **`>=20.19.0`** (verified locally
    on `v22.23.2` with MongoDB server `8.2.3`; must also be enforced on
    production hosts in Phase `6`).
  - **Minimal compatibility edits (`7` `findOneAndUpdate` calls, zero
    schema/API/global changes):**
    - `server/src/services/playbackService.js` (`2` pipeline updates):
      `{ returnDocument: 'after', updatePipeline: true }`.
    - `server/src/services/expiryService.js` (`3` pipeline updates):
      `{ returnDocument: 'after', updatePipeline: true }`.
    - `server/src/services/noteLifecycleService.js` (`2` ordinary
      updates): `{ returnDocument: 'after' }`.
- **Remaining vulnerabilities (dev-only, deferred):**
  - `minimatch@10.2.6` & `semver@7.8.5` (via `nodemon@3.1.14`,
    `server` `devDependencies` only): **`3` moderate**. Not loaded by
    `npm start`; deferred as non-blocking dev tooling.
- **Verified after migration:** `npm audit --omit=dev` shows **`0`**
  vulnerabilities on both `server` and `client`; `182/182` backend
  tests (`28.00s`), `3/3` repeated concurrency runs (`9/9` each in
  `2.75s`, `2.57s`, `2.42s`), `10/10` Playwright E2E tests (`33.1s`),
  frontend lint (`0` errors, `1` pre-existing warning in
  `src/App.jsx:22`), production build (`vite v8.4.6`, `311ms`),
  `git diff --check`, and clean DB/upload/port isolation. Zero new
  Mongoose deprecation warnings. Task `5.4` remains **pending** manual
  browser verification.

**Audio seeking compatibility fix (during Task 5.4 manual testing):**
- **Bugs discovered:**
  - *Bug 1 (Firefox preview):* Firefox `audio/webm;codecs=opus` preview
    reported `duration: 16.8`, `readyState: 4`, `seekable.length: 0`;
    assigning `audio.currentTime` was silently ignored.
  - *Bug 2 (Brave playing Firefox WebM):* `duration: Infinity`,
    `readyState: 1`, stuck `seeking: true` with `paused: false`, and
    repeating `AbortError: The play() request was interrupted by a call
    to pause()` in `Listen.jsx`.
- **Fixes implemented (zero new deps, zero backend changes, no
  transcoding/FFmpeg/WebM metadata repair):**
  - `client/src/pages/Home.jsx` & `client/src/pages/Listen.jsx`: added
    `getSeekableIntervals()`, `findValidSeekTime()`, and
    `hasUsableSeekableRange()` scanning **all** `TimeRanges` intervals
    (never assuming index `0` only); kept seekability synchronized with
    media events; disabled seek bar with concise neutral copy when no
    usable range exists; guarded pending `play()` promises against stale
    results, rapid clicks, route changes, and unmounts; suppressed
    expected `AbortError` only on intentional interruption while keeping
    unexpected errors visible and recoverable.
  - `client/src/pages/Listen.jsx`: synced `onSeeking`, `onSeeked`,
    `onPlaying`, and `onPause` events (ignoring stale events on
    terminal/completion/unavailable states); added bounded `~6s`
    stalled-seek watchdog that pauses playback, stops heartbeat and
    `rAF`, and surfaces **Restart from Beginning** (reloading within
    the **existing** claimed session after heartbeat validation — no
    new `/claim`, no accidental `/complete`, no expired-lease revival);
    kept heartbeat active during brief normal buffering; cleaned up
    watchdog on seeked, route change, completion, error, and unmount.
  - `client/tests/e2e/support/e2eEnv.js`: added `--bypass-lock` on the
    isolated E2E Vite server (`4175`) so E2E runs cleanly alongside an
    active dev server (`5173`) under Vite `8.4.6`'s command lock.
  - `client/tests/e2e/mediaSeeking.spec.js`: added **`7`** automated
    regression tests using simulated media (non-seekable preview &
    listen, multi-interval seek/gap clamping, expected `AbortError` vs.
    genuine error, `~6s` stalled-seek watchdog + session-preserving
    restart without second claim/complete, and watchdog cleanup on
    client-side route change).
- **Follow-up seeking & recovery refinement (Task 5.4 retest):**
  - *Issues found in manual Brave retest of Firefox WebM:* pausing
    exposed partial `seekable = [0, X]` while `audio.duration` remained
    `Infinity` (re-enabling seek and triggering a stall); delayed
    `seeked`/`playing` events after the watchdog wiped `seekStalled`
    back to `false` (hiding **Restart from Beginning**); reassigning
    the same `src` without removing it first failed to reset Brave's
    stalled demuxer pipeline.
  - *Refinements implemented (zero new deps, zero backend changes):*
    - `Home.jsx` & `Listen.jsx`: `hasUsableSeekableRange()` and
      `findValidSeekTime()` now require a **finite positive native
      `audio.duration`** in addition to usable `TimeRanges` intervals.
      (`getEffectiveDuration()` continues using recorded/server
      duration for progress display.)
    - `Listen.jsx`: replaced `needsStreamReloadRef` with a 3-state
      `recoveryStateRef` (`'none' | 'required' | 'in_progress'`) plus
      a bounded `10s` `recoveryPlayTimeoutRef`. Delayed media events
      cannot clear `'required'`, re-enable seeking, restart heartbeat,
      or flip status to `'playing'`; **Restart from Beginning** stays
      visible until recovery succeeds or the session becomes
      unavailable; both normal **Play** and **Restart from Beginning**
      validate via heartbeat, reset the pipeline (`pause →
      removeAttribute('src') → load() → src → load()`), keep recovery
      active on failure, and clear it only once playback resumes.
    - `client/tests/e2e/mediaSeeking.spec.js`: expanded to **`11`**
      simulated-media tests (`+4`: `Infinity`-duration partial-seekable
      after pause, delayed `seeked`/`playing` after watchdog + normal
      Play recovery sequence, failed recovery retaining retry button,
      and expired/revoked `404` session during recovery).
- **Automated verification after refinement:** `182/182` backend tests
  (`28.30s`), **`21/21` Playwright E2E tests** (`4` real + `6` mocked
  UI + `11` simulated-media seeking regressions, `1.2m`), frontend
  lint (`0` errors, `1` pre-existing warning in `src/App.jsx:22` across
  `13` files), production build (`363ms`), `git diff --check`, and
  clean isolation.
- **Ordinary playback stall mitigation (Task 5.4 Brave background-resume retest):**
  - *Confirmed container evidence (`note-1798642245646-ZFG1du.webm`,
    `customId: 9FWqbdokIK`, untouched):* Firefox's `QTMuxingAppLibWebM-0.0.1`
    produced an unfinalized streaming WebM (`Segment` size
    `01ffffffffffffff`, empty `SeekHead`, absent `Cues`, `Duration:
    0.0`). In Brave, pausing + switching away for `~15s` + resuming
    left `duration: Infinity`, `paused: false`, `seeking: false`,
    `readyState: 4`, and `currentTime` frozen at `12.293792`.
  - *Mitigation implemented (`client/src/pages/Listen.jsx` — zero new
    deps, zero backend changes):* added monotonic `performance.now()`
    playback-progress monitoring (`1_000ms` check, `5_000ms` continuous
    no-progress threshold, `2_500ms` timer-gap reset) while
    `document.visibilityState === 'visible'`, `status === 'playing'`,
    `recoveryStateRef === 'none'`, `!paused`, `!seeking`, `!ended`, and
    `readyState >= 3`. Resets on progress, visibility changes, buffering
    (`onWaiting`/`onStalled`), seeking, pause, completion, route
    changes, errors, and unmount; never treats client/server duration
    as natural completion. On stall, reuses `enterRecoveryRequired()`
    (cancels heartbeat & `rAF`, locks recovery state, shows clear
    restart-from-beginning notice, requires explicit user action via
    **Play** or **Restart from Beginning**).
  - *Regression tests (`client/tests/e2e/mediaSeeking.spec.js`):*
    expanded to **`16`** simulated-media tests (`+5`: frozen
    `readyState: 4` stall with explicit `clearInterval` heartbeat
    cancellation check + restart recovery, normal `readyState: 2`
    buffering ignored, advancing playback & pause ignored, hidden tab &
    delayed timer gap reset, and natural `ended` + route-change
    `1_000ms` interval cleanup check).
  - *Latest verification:* `182/182` backend tests (`27.96s`),
    **`26/26` Playwright E2E tests** (`4` real + `6` mocked UI + `16`
    simulated-media regressions, `1.7m`), frontend lint (`0` errors,
    `1` pre-existing warning in `src/App.jsx:22` across `13` files),
    production build (`297ms`), `git diff --check`, and clean
    isolation.
- **Remaining uncertainty & deferred improvements:** The underlying
  Firefox unfinalized WebM container / Brave post-backgrounding
  audio-sink stall is **mitigated, not eliminated**; we have not tested
  whether finalized WebM files avoid the same Brave background-resume
  freeze. Container normalization (`ffmpeg -c copy` remux or EBML
  metadata repair) remains a deferred future enhancement. Simulated
  media tests do **not** replace real browser verification.
- **Firefox initial recording audio loss mitigation (Task 5.4):**
  - *Confirmed Chrome vs. Firefox observations:* Chrome captures
    immediate speech without noticeable loss. Firefox loses roughly the
    first `1–2s` of speech when speaking immediately; the missing speech
    is absent in **both** Firefox local preview **and** Chrome recipient
    playback of that Firefox recording (waiting `~1–2s` before speaking
    mitigates it), indicating recording-side initialization rather than
    preview playback clipping.
  - *Startup weakness identified:* `Home.jsx` previously switched UI
    to `'recording'` and started the timer synchronously right after
    `mediaRecorder.start(200)` without attaching `onstart` or waiting
    for the first audio chunk; the waveform visualizer also exited on
    frame `1` because `updateVisualizer()` ran before `start(200)`
    while `mediaRecorder.state` was still `'inactive'`.
  - *Mitigation implemented (`client/src/pages/Home.jsx` — zero new
    deps, zero backend/constraint changes, zero fixed cross-browser
    delay):*
    - Attaches `onstart`, `ondataavailable`, `onerror`, and `onstop`
      before `mediaRecorder.start(200)`.
    - Keeps UI in `'starting'` (**"Preparing microphone..."** +
      **Cancel** button) until **both** `MediaRecorder.onstart` and the
      first **non-empty** `ondataavailable` chunk arrive (in either
      order), preserving chunk `#1` and supporting silent recordings.
    - Prevents duplicate readiness transitions; switches UI to
      **"Recording — Speak now"** only when ready.
    - Bounded `4_000ms` readiness timeout stops the recorder, releases
      microphone tracks, clears chunks, and displays a recoverable
      error (never falsely enters `'recording'`).
    - Keeps actual capture duration (`recorderCaptureStartedAtRef`, set
      on `onstart`) separate from UI timer start for uploaded duration
      and `600s` auto-stop enforcement.
    - Fixed waveform visualizer ordering so it starts after
      `mediaRecorder.state === 'recording'`.
  - *Regression tests (`client/tests/e2e/recordingStart.spec.js`):*
    **`6`** simulated-`MediaRecorder` tests covering both event orders,
    chunk `#1` preservation, empty chunks ignored, duplicate events,
    `4s` timeout cleanup, cancellation + late callbacks ignored,
    unmount cleanup, and `600s` capture-duration enforcement.
  - *Latest automated verification:* `182/182` backend tests (`24.73s`),
    **`39/39` Playwright E2E tests** (`4` real + `6` mocked UI + `16`
    simulated-media seeking/recovery/stall + `13` simulated-
    `MediaRecorder` readiness/warmup, `1.9m`), frontend lint (`0` errors,
    `1` pre-existing warning in `src/App.jsx:22` across `14` files),
    production build (`271ms`), `git diff --check`, and clean
    isolation.
  - *Experimentally validated Firefox microphone warmup mitigation
    (Task 5.4 follow-up):*
    - *Controlled Firefox DevTools experiment results* (existing
      `echoCancellation`/`noiseSuppression`/`autoGainControl` constraints
      and `onstart` + first non-empty chunk readiness kept unchanged):
      - `0ms` pre-recording warmup: first two spoken numbers missing.
      - `500ms` pre-recording warmup: first spoken number missing.
      - `1000ms` pre-recording warmup: all spoken numbers captured
        correctly.
      - Repeated `1000ms` experiment: all spoken numbers captured
        correctly again.
      - Chrome did not exhibit the original initial speech loss.
    - *Implementation decision (`client/src/pages/Home.jsx` — zero new
      deps, zero backend/constraint/MIME changes):*
      - Added `FIREFOX_MIC_WARMUP_MS = 1_000` and narrowly scoped
        `isFirefoxBrowser()` (`/Firefox\/\d+/i` excluding `Seamonkey/`).
      - Runs the `1_000ms` preparation period **after** `getUserMedia()`
        resolves and **before** `MediaRecorder.start()`, with
        `track.onended` attached before warmup so disconnects during
        warmup are handled cleanly.
      - Preserves Chrome, Brave, Edge, and other browsers with **no**
        additional fixed delay.
      - Keeps UI in `"Preparing microphone..."` with **Cancel** enabled
        throughout warmup; starts the `4_000ms` readiness timeout and
        `onstart` + first non-empty chunk gate only **after** warmup
        completes; excludes warmup time from recorded duration, uploaded
        duration, and the `600s` capture limit; preserves chunk `#1` and
        waveform initialization timing.
      - Tracks warmup timer and cancellation callback via
        `micWarmupTimeoutRef` and `micWarmupCancelRef` cleared in
        `releaseVisualizerAndTimer()`, so cancellation, unmount, track
        termination, and session invalidation clear pending timers,
        release tracks, and block delayed warmup callbacks from starting
        a cancelled recording.
    - *Added regression tests (`client/tests/e2e/recordingStart.spec.js`,
      `6` → `13` tests):* Chromium receives no `1000ms` delay; Firefox
      waits `1000ms` before `MediaRecorder.start()` and registers the
      `4000ms` readiness timeout only after warmup (still withholding
      `"Speak now"` until `onstart` + chunk `#1`); cancellation, unmount,
      and track termination during warmup clear timers, release tracks,
      and block delayed callbacks; warmup time is excluded from
      displayed preview duration, uploaded `FormData` `duration`, and
      the `600s` capture limit.
    - *Limitations:* This is an **experimentally supported mitigation**
      for the tested Firefox environment (`142.0.1` on Windows), **not**
      a universal guarantee across every Firefox version, microphone, or
      operating system. The exact underlying OS, driver, or browser
      audio-processing cause remains unconfirmed. Simulated
      `MediaRecorder` tests do not substitute for real manual browser
      verification.
  - *User-reported manual browser verification results (distinct from automated tests; no screenshots, exact request timestamps, or independent DB audits claimed):*
    - Firefox `1000ms` microphone warmup eliminated the observed initial
      audio loss when speaking immediately after `"Recording — Speak
      now"`.
    - Chrome recording starts quickly without an additional fixed warmup
      and has no observed initial audio loss.
    - Firefox cancellation during microphone preparation works
      correctly.
    - Latest Brave background-resume test passed.
    - Brave-to-Edge and Edge-to-Chrome recording and playback journeys
      passed.
    - Continuous playback of approximately `5` minutes `30` seconds
      succeeded, including expected heartbeat requests, natural
      completion, and subsequent note unavailability.
  - *Manual desktop matrix summary (user-reported; Safari & mobile unverified):*
    - **Chrome (`159.x`):** Immediate recording start (no extra warmup),
      no initial audio loss, preview, upload, and playback passed;
      seeking is conditional (see limitation below).
    - **Brave (`159.x`):** Recording/playback (Brave → Edge) and latest
      background-resume test passed; seeking is conditional; earlier
      intermittent background-resume freeze mitigated via progress-stall
      recovery (not guaranteed eliminated across all recordings).
    - **Edge (`159.x`):** Recording/playback (Brave → Edge, Edge →
      Chrome) passed; seeking is conditional.
    - **Firefox (`142.0.1`):** `1000ms` warmup removed observed initial
      speech loss, cancel-during-preparation passed; local preview
      seeking gracefully disabled when `seekable.length === 0`.
  - *Known limitations & deferred improvements (preserved across phases):*
    - **Conditional seeking regression (Chrome, Brave, Edge — preview &
      recipient):** Stricter `hasFiniteNativeDuration()` safeguards
      added during Task `5.4` prevent the Brave-on-Firefox-WebM seek
      stall, but disable seeking during most of playback on unfinalized
      WebMs where `audio.duration === Infinity` (unlocking toward the
      end once the browser resolves finite duration). Relaxing this
      check without container metadata would reintroduce the confirmed
      Brave-on-Firefox-WebM stall.
    - **WebM container finalization (potential future improvement):**
      Remuxing/finalizing WebM headers (`Duration`/`Cues`) may improve
      seeking and playback stability, though it is not yet implemented
      and is not guaranteed to be a universal fix across all browsers.
    - **Local preview seeking & missing preview watchdog:** `Home.jsx`
      currently has no seek watchdog or stall recovery banner (unlike
      `Listen.jsx`).
    - **Intermittent Brave playback freeze:** Progress-stall monitoring
      and recovery are implemented and the latest manual test passed,
      but the underlying unfinalized-WebM / browser pipeline stall is
      mitigated rather than confirmed eliminated.
    - **Firefox warmup mitigation limits:** Experimentally supported
      for tested Firefox `142.0.1` on Windows; not a universal guarantee
      across all Firefox versions, microphones, or operating systems.
      Underlying OS/driver/APM cause remains unconfirmed.
    - **Safari & mobile browsers:** Not installed/available on the test
      host; compatibility remains unverified.
    - **Background timer throttling:** Heartbeat intervals (`60s`) and
      `rAF` progress animations may be throttled in background tabs
      (5-minute lease provides multiple retry windows; `timeupdate`
      remains fallback).
    - **Previously deferred items retained:** `audio/ogg` and
      `audio/mp4` native browser capture not separately tested manually;
      real wall-clock `60s` XHR upload timeout and `30s` revoke timeout
      not driven in E2E; physical microphone disconnection/hardware
      failure untested; server-side expired-note UI check not separately
      seeded in E2E (covered by backend suites); in-process-only
      rate-limit counters and active-upload tracking; client-reported
      duration / bounded 64-byte header validation; upload idempotency
      keys; real-time revocation push; cross-origin `Retry-After`
      `exposedHeaders` verification (Phase `6`); Node.js `>=20.19.0`
      runtime requirement for Mongoose `9` (Phase `6`); `3` moderate
      dev-only advisories (`minimatch@10.2.6`, `semver@7.8.5` via
      `nodemon@3.1.14`, `server` `devDependencies`).

**Dependencies:** Tasks 1.2, 2.3, and 5.1--5.3.

**Phase 5 exit criteria:** - \[x\] Backend, concurrency, and end-to-end
tests pass. - \[x\] Critical lifecycle and authorization behavior is
covered. - \[x\] Supported browser behavior is documented. *(Essential
exit criteria satisfied with documented limitations; Safari/mobile,
conditional seeking regression, and non-blocking deferred QA items
explicitly retained above.)*

### Phase 6 --- Production readiness

#### Task 6.1 --- Validate production configuration

**Files to modify:** - `package.json` - `package-lock.json` -
`server/package.json` - `server/package-lock.json` -
`client/package.json` - `client/package-lock.json` -
`client/vite.config.js` - `server/src/server.js` -
`server/.env.example` - `README.md`

**Work:** - \[x\] Document required environment variables. - \[x\]
Validate required configuration at startup. - \[ \] Configure production
origins, database, and storage paths. *(Code/validation ready; actual
Atlas URI, public HTTPS origin, `TRUST_PROXY`, and persistent volume
mount path pending hosting provider selection & deployment.)* - \[x\]
Separate development and production settings.

**Testing/verification:** - \[x\] Verify startup with a clean
production-like environment. *(Verified locally against isolated
`vapormic_test` + OS temp `UPLOADS_DIR`, `CLIENT_URL=https://vapormic.example`,
`NODE_ENV=production`.)* - \[x\] Verify missing/invalid required
configuration fails clearly. - \[x\] Verify no secrets are committed to
the repository.

**Task 6.1 notes:**
- **Approved architecture:** Option A (single-service, same-origin Node
  deployment with Express serving `client/dist`, MongoDB Atlas, and a
  mounted persistent disk). Hosting provider selection remains pending;
  Express static serving & SPA fallback belong to **Task 6.2**.
- **Node.js standardization (`^22.12.0`):** Added `"engines": { "node":
  "^22.12.0" }` across root, `server`, and `client` `package.json` and
  synchronized all three lockfiles (zero unrelated version bumps).
- **Removed accidental self-reference:** Removed `"vapormic":
  "file:.."` from `client/package.json` and `client/package-lock.json`
  (confirmed zero imports/references in `client/`). Also avoided an
  `npm 10` `--prefix` quirk where `npm install --package-lock-only
  --prefix` from the parent directory injects `"vapormic": "file:.."`
  into sub-package `package.json`/lockfiles; kept lockfiles surgical and
  clean.
- **Reproducible production scripts (Windows & Linux portable):**
  - `npm run install:server:prod` → `npm ci --omit=dev --prefix server`
  - `npm run install:client:ci` → `npm ci --prefix client`
  - `npm run build:prod` → runs both clean installs and `npm run
    client:build` (includes Vite/Tailwind build deps for client while
    keeping server deps production-only).
  - Updated `client/vite.config.js` so `mode === 'production'` forces
    `'import.meta.env.VITE_API_BASE_URL': JSON.stringify('')` —
    preventing any local `client/.env` URL from leaking into
    `client/dist/` (verified `0` localhost hits in built JS).
- **Startup log & docs:** Fixed misleading production startup log in
  `server/src/server.js` (`Listening on port <port> (production)` +
  validated HTTPS origins count/list). Updated `server/.env.example` and
  `README.md` with all `7` variables (`NODE_ENV`, `PORT`, `MONGODB_URI`,
  `CLIENT_URL`, `TRUST_PROXY`, `UPLOADS_DIR`, `VITE_API_BASE_URL`).
- **Verification results:**
  - `npm run build:prod` passed (`0` prod vulnerabilities on both
    `server` and `client`; `vitest` confirmed absent during prod-only
    install; `client/node_modules/vapormic` junction removed;
    `client/dist/assets/index-BsrmNs2y.js` `328.10 kB`, `0` localhost
    URLs).
  - Isolated production-like startup passed (`/api/health` `200`, plain
    HTTP `/api/notes/:id` `403`, clean shutdown); invalid configs
    (`missing_uri`, `http_origin`, `bad_trust_proxy`) rejected cleanly.
  - `npm run lint --prefix client`: `0` errors, `1` pre-existing
    warning (`src/App.jsx:22`).
  - `npm audit --omit=dev` (`server` & `client`): `0` vulnerabilities.
    *(Note: npm printed a deprecation notice for `multer@1.4.5-lts.2` —
    not upgraded in Task `6.1`.)*
  - `npm test`: **`16/16` files, `182/182` tests passed** (`33.45s`).
  - `npm run test:e2e`: Initial run passed `38/39` (`1` intermittent
    timeout in `mediaSeeking.spec.js:577` waiting `9s` for `Restart
    from Beginning` under load); single-test rerun passed **`1/1`
    (`8.5s`)**, and a subsequent **complete suite rerun passed `39/39`
    (`2.0m`)** with no code changes.
- **Deferred dependency improvement (no upgrade performed):**
  - `multer@1.4.5-lts.2` emitted an npm deprecation warning noting
    `Multer 1.x` vulnerabilities patched in `2.x`. Migration to Multer
    `2.x` should be assessed in a dedicated future task (checking upload
    middleware, error codes, and file-filter compatibility against the
    backend test suite).
- **Remaining hosting-dependent items & budget constraint:**
  - **Strict `₹0` monthly hosting budget approved:** Hosting provider
    and persistent storage solution remain undecided. Do not assume paid
    persistent disk availability or implement a new storage architecture
    until a `₹0`-compatible option is chosen and verified.
  - Pending provider selection: Atlas connection string, exact public
    HTTPS `CLIENT_URL`, verified `TRUST_PROXY` hop count, storage path
    (`UPLOADS_DIR`), edge HTTP→HTTPS redirect, and live hosted
    deployment verification.

**Dependencies:** Phases 1 and 3.

#### Task 6.2 --- Configure HTTPS and private audio delivery

**Files to modify:** - `package.json` - `server/src/server.js` -
`README.md` - `PROJECT_ROADMAP.md`

**Files to create:** - `server/tests/frontendServing.test.js`

**Work:** - \[ \] Configure HTTPS at the hosting/reverse-proxy layer.
*(App-level HTTPS guard and security headers verified locally; live
hosting-layer HTTPS redirect and `TRUST_PROXY` verification remain
pending Railway deployment.)* - \[x\] Ensure audio is delivered through
authorized streaming routes only. - \[x\] Configure appropriate
response/cache headers for private, self-destructing audio and
production frontend serving (`client/dist`).

**Testing/verification:** - \[ \] Verify HTTPS delivery. *(Local prod
HTTPS guard/HSTS tests pass; live Railway HTTPS verification pending
deployment.)* - \[x\] Verify unauthorized direct file access is
blocked. - \[x\] Verify cache behavior does not undermine the intended
privacy/lifecycle behavior.

**Task 6.2 notes:**
- **Approved hosting decisions (not configured or deployed yet):**
  - **Railway free plan** selected for a single service hosting both
    the React frontend (`client/dist`) and Express backend.
  - **MongoDB Atlas** for note metadata.
  - **Railway persistent volume** (targeting `500 MB`) for audio
    recordings; retain existing filesystem-based storage and cleanup
    workers.
  - **Strict `₹0` monthly budget.**
  - **UptimeRobot is not required initially.**
  - Keep **Serverless** enabled where required by the free plan.
  - Existing expiry-worker database traffic may prevent idle sleeping,
    but this requires live verification after deployment.
  - Monthly resource consumption, free-plan eligibility, persistent
    volume availability, proxy topology (`TRUST_PROXY`), and uptime
    require verification during deployment.
  - Future storage expansion or migration to object storage is deferred.
  - **Storage capacity protection and storage health monitoring** are
    scheduled for **Task 6.3**.
- **Implemented changes:**
  - Updated `package.json` `install:client:ci` to `npm ci --include=dev
    --prefix client` so Vite/Tailwind build tooling installs even when
    a hosting provider sets `NODE_ENV=production`.
  - Added `DEFAULT_CLIENT_DIST_DIR`, `assertValidFrontendBuild()`, and
    `createFrontendMiddleware()` in `server/src/server.js`:
    - Production-only static serving strictly from `client/dist` with
      `index: false`, `dotfiles: 'ignore'`, `redirect: false`,
      `fallthrough: true`.
    - Protects `/api` and `/uploads` (case-insensitive, normalized,
      decoded) from both static serving and SPA fallback even if
      matching files exist inside `client/dist`; rejects malformed
      encoding, null bytes, backslash/dot-segment traversal, and
      dotfiles.
    - `Cache-Control: no-cache` on `index.html` (both direct
      `/index.html` and SPA fallback); `public, max-age=31536000,
      immutable` only on fingerprinted `/assets/*` bundles; `public,
      max-age=3600` on other non-fingerprinted static files; API
      `/api/notes` responses remain `no-store` (`private, no-store` on
      streams).
    - `GET`/`HEAD` SPA fallback supports `/` and `/listen/:id` direct
      visits/refreshes; missing assets, file-extension paths, and
      non-`GET`/`HEAD` requests return `404` JSON (never SPA HTML).
    - Validates `client/dist/index.html` is a readable regular file
      (not missing, directory, or symlink) inside `client/dist` before
      listening or starting workers in production; returns controlled
      `503` JSON (`{ error: 'Frontend build unavailable' }`) with
      `Cache-Control: no-store` if `index.html` becomes unavailable
      after startup.
    - `TRUST_PROXY` left unguessed pending live Railway verification.
- **Verification results:**
  - Real `NODE_ENV=production npm run build:prod` passed (`server`
    prod-only `113` packages, `0` vulns; `client` `--include=dev` `50`
    packages, `0` vulns; `vite build` `288ms`, `0` localhost URLs in
    `client/dist/assets/*.js`).
  - `server` devDependencies restored via `npm ci --prefix server`.
  - `npm run lint --prefix client`: `0` errors, `1` pre-existing
    warning (`src/App.jsx:22`).
  - `npm audit --omit=dev` (`server` & `client`): `0` vulnerabilities.
  - `npm test`: **`17/17` files, `191/191` tests passed** (`26.04s`,
    including `9/9` new tests in `server/tests/frontendServing.test.js`).
  - `npm run test:e2e`: Initial run passed `38/39` (`1` timeout in
    `mediaSeeking.spec.js:653`). **Fixed pre-existing test race** in
    `client/tests/e2e/mediaSeeking.spec.js`: added `await
    expect(page.getByTitle('Pause Note')).toBeVisible();` before
    `window.__triggerStalledSeek()` in both `:577` and `:654` (matching
    test `#19`, line `545`). Subsequent verification passed **`6/6`
    (`--repeat-each=3`, `53.0s`)** and the **complete E2E suite passed
    `39/39` (`1.9m`)**.
  - **Code-side Task 6.2 verification is complete** (`191/191` backend
    tests, `39/39` E2E tests, real `NODE_ENV=production` build, lint,
    production audits, `git diff --check`, and isolation all passing).
    **Live Railway deployment verification** (HTTPS redirect, exact
    `TRUST_PROXY` hop count, persistent `500 MB` volume, Serverless
    behavior) remains pending actual deployment.

**Dependencies:** Tasks 1.1 and 3.5.

#### Task 6.3 --- Add basic monitoring and operational health information

**Files to create:** - `server/src/middleware/requestLogger.js` -
`server/src/services/storageService.js` -
`server/src/services/healthService.js` -
`server/tests/monitoringAndStorage.test.js`

**Files to modify:** - `server/src/server.js` -
`server/src/routes/noteRoutes.js` -
`server/src/controllers/noteController.js` -
`server/src/middleware/upload.js` - `server/src/config/db.js` -
`server/src/services/expiryService.js` -
`server/src/services/noteLifecycleService.js` -
`client/src/pages/Home.jsx` - `client/tests/e2e/errorStates.spec.js` -
`server/.env.example` - `README.md`

**Work:** - \[x\] Add structured request/error logging. - \[x\] Avoid
logging raw capabilities, secrets, or sensitive audio information. - \[x\]
Report database and storage health. - \[x\] Monitor errors, storage
usage, and database availability.

**Testing/verification:** - \[x\] Verify useful request/error logs are
emitted. - \[x\] Verify secrets are not present in logs. - \[x\] Verify
health information reflects database/storage availability. - \[x\]
Verify monitoring failures do not expose sensitive details.

**Task 6.3 notes:**
- **Storage readiness (`storageService.js`, `upload.js`, `server.js`):**
  - Removed import-time `fs.mkdirSync` from `server/src/middleware/upload.js`.
  - Added startup `verifyUploadsDir()` in `server/src/server.js` (when
    `NODE_ENV === 'production'` or `REQUIRE_UPLOADS_DIR=true`) with a
    unique temporary write probe (`wx`, unlinked in `finally`).
  - With `REQUIRE_UPLOADS_DIR=true`, missing/non-directory/unwritable
    `UPLOADS_DIR` fails startup and runtime uploads (`503`) without
    silently recreating an ephemeral folder. Local dev and isolated tests
    keep default recursive creation when `REQUIRE_UPLOADS_DIR=false`.
  - *Limitation:* Directory existence and writability alone do not prove
    a persistent volume is mounted; actual Railway volume mounting must
    be verified manually during deployment.
- **Storage capacity protection (`storageService.js`, `noteRoutes.js`, `noteController.js`):**
  - Validated env defaults (all `*_MB` explicitly MiB):
    `STORAGE_BUDGET_MB=400`, `MIN_FREE_DISK_MB=50`,
    `HEALTH_CACHE_TTL_MS=30000`, `REQUIRE_UPLOADS_DIR=false`.
  - Mounted `reserveUploadSpace` strictly between `uploadLimiter` and
    Multer (`handleAudioUpload` wrapper) on `POST /api/notes` only.
  - Performs synchronous atomic budget + `statfs` check and `25 MiB`
    reservation increment with no `await` gap; excludes active uploads
    from directory scans to avoid double-counting while accounting for
    existing recordings, orphan files, and stale partial files.
  - Uses `accountingEpoch` to prevent stale async scans from overwriting
    newer accounting changes; holds reservations while Multer/controller
    can still write; releases exactly once on success, validation error,
    Multer error, DB failure, or abort; invalidates cache after physical
    deletions (`noteLifecycleService.js`, `expiryService.js`).
  - Distinguishes `freeBytes === 0` (`507 full`), genuinely unsupported
    `statfs` (`ENOSYS`/`ENOTSUP`/`EOPNOTSUPP`), and genuine FS errors
    (`503 unavailable`). Handles runtime `ENOSPC`/`EDQUOT` as `507`.
  - Existing playback, completion, revocation, expiry, and orphan
    cleanup remain fully operational when uploads return `507`.
- **Health endpoint (`healthService.js`):**
  - Cached (`HEALTH_CACHE_TTL_MS`), coalesced storage health check using
    the same `evaluateStorageAdmission()` logic as upload admission.
  - Returns `200 ok` (healthy or `>= 80%` capacity warning), `200
    degraded` (`storage.status: 'full'`, including write-probe `ENOSPC`,
    so existing ops keep running without restart loops), or `503
    unavailable` (DB disconnected or storage genuinely unavailable).
  - Public body contains zero paths, exact byte counts, disk sizes,
    credentials, raw errors, or note IDs.
- **Structured, secret-safe logging (`requestLogger.js`, audited files):**
  - Server-generated `requestId`, method, redacted route template
    (`/api/notes/[redacted]`, `/listen/[redacted]`, `/[invalid]`,
    `/[blocked]`, `/[other]`), status, and duration; skips routine
    healthy `/api/health` and `/assets/*` hits.
  - Audited `db.js`, `noteController.js`, `expiryService.js` (removed
    raw `customId`, `entry.name`, and paths; added in-memory last-sweep
    summaries via `getCleanupWorkerStatus()`), `noteLifecycleService.js`,
    and `server.js` global error handler using controlled
    `sanitizeErrorMeta()`.
- **Frontend `507` UX (`client/src/pages/Home.jsx`, `errorStates.spec.js`):**
  - Explicit `507` message preserves the recording in the current tab
    (without claiming persistence across refresh/tab close), does not
    auto-retry, and omits the duplicate-creation warning.
- **Verification results:**
  - Real `NODE_ENV=production npm run build:prod` passed (`server`
    prod-only `113` packages, `0` vulns; `client` `--include=dev` `50`
    packages, `0` vulns; `vite build` `285ms`).
  - `server` devDependencies restored (`npm ci --prefix server`).
  - `npm run lint --prefix client`: `0` errors, `1` pre-existing
    warning (`src/App.jsx:22`).
  - `npm audit --omit=dev` (`server` & `client`): `0` vulnerabilities.
  - `npm test`: **`18/18` files, `201/201` tests passed** (`27.24s`,
    including **`10/10`** new tests in
    `server/tests/monitoringAndStorage.test.js`). *(Initial run caught
    `85 + 25 = 110 > 100 MiB` in the warning-tier test; updated to
    `325 + 25 = 350 <= 400 MiB`.)*
  - `npm run test:e2e`: **`40/40` passed (`1.9m`)**, including new `507`
    no-duplicate-warning + manual retry test.
  - `git diff --check`: exit `0`; isolation verified (`vapormic_test` &
    `vapormic_e2e` absent, `vapormic.notes` `11` docs / `11` `.webm` +
    `.gitkeep`, `0` temp entries, ports `4175`/`5055` free).
- **Pending live Railway verification:** Actual volume mounting at
  `UPLOADS_DIR`, `REQUIRE_UPLOADS_DIR=true`, `statfs` reporting accuracy
  on Railway's mounted filesystem, Railway healthcheck behavior on `200
  degraded`, `TRUST_PROXY` hop count, and Serverless idle-sleep
  interaction with cleanup workers.

**Dependencies:** Tasks 1.3, 3.5, and 6.1.

#### Task 6.4 --- Write deployment and operations documentation

**Files to create:** - `docs/deployment.md` - `docs/operations.md`

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/tests/monitoringAndStorage.test.js` - `README.md` -
`PROJECT_ROADMAP.md`

**Work:** - \[x\] Document clean deployment from required environment
variables. - \[x\] Document database and file-storage requirements. - \[x\]
Document lifecycle/expiry behavior and recovery. - \[x\] Document
health checks, logs, storage monitoring, and operational recovery.

**Testing/verification:** - \[ \] Follow the deployment guide from a
clean environment. *(Pending actual live MongoDB Atlas + Railway
deployment.)* - \[ \] Verify operational instructions against the
running application. *(Code-side verified locally; live deployment
verification pending.)* - \[ \] Confirm documented configuration matches
the actual deployment. *(Pending live deployment.)*

**Task 6.4 notes:**
- **Created documentation:**
  - `docs/deployment.md`: Node `^22.12.0`, Atlas setup (dedicated
    least-privilege credentials), Railway single-service / single-instance
    deployment (`npm run build:prod` / `npm run server:start`), complete
    `11`-variable table, persistent volume mounting & mount verification,
    HTTPS / `TRUST_PROXY` verification without guessing hop count,
    healthcheck config, secret management, and live verification
    checklist. Clearly separates *locally verified* from *pending live
    verification* with no unverified provider/billing guarantees.
  - `docs/operations.md`: single-instance constraints, `400 MiB` budget /
    `50 MiB` free-space `507` behavior, health statuses (`200 ok`, `200
    degraded`, `503 unavailable`), expiry/orphan workers, structured
    secret-safe logs, `₹0` monthly budget safeguards, restart/redeploy/
    rollback procedures, troubleshooting, persistent data safety, and
    deferred maintenance/scaling items.
- **Minor `507` safety correction (`server/src/controllers/noteController.js`):**
  - Added `saveAttempted` tracking and `isAmbiguousSaveError()`
    (`MongoNetworkError`, `MongoNetworkTimeoutError`,
    `MongoWriteConcernError`).
  - Returns **`507`** **only** when `!saveAttempted &&
    isCapacityError(error)` (guaranteed pre-save non-creation).
  - Errors during or after `newNote.save()` always return **`500`** so
    the frontend keeps `DUPLICATE_RISK_WARNING`.
  - Preserves uploaded audio on disk (and accounts `retainedBytes`) on
    post-save failures (`noteSaved === true`) and ambiguous MongoDB
    network/write-concern errors where commit may have succeeded;
    continues cleaning up on confirmed non-commit rejections.
- **Verification results:**
  - Real `NODE_ENV=production npm run build:prod` passed (`server`
    prod-only `113` packages, `0` vulns; `client` `--include=dev` `50`
    packages, `0` vulns; `vite build` `298ms`).
  - `server` devDependencies restored (`npm ci --prefix server`).
  - `npm run lint --prefix client`: `0` errors, `1` pre-existing
    warning (`src/App.jsx:22`).
  - `npm audit --omit=dev` (`server` & `client`): `0` vulnerabilities.
  - Focused regression (`monitoringAndStorage.test.js`): **`1/1` file,
    `11/11` tests passed** (`1.21s`).
  - Complete backend suite (`npm test`): **`18/18` files, `202/202`
    tests passed** (`27.71s`).
  - Complete Playwright E2E (`npm run test:e2e`): **`40/40` passed
    (`2.0m`)**.
  - `git diff --check`: exit `0`; untracked whitespace/secrets audit
    clean; isolation verified (`vapormic_test` & `vapormic_e2e` absent,
    `vapormic.notes` `11` docs / `11` `.webm` + `.gitkeep`, `0` temp
    entries, ports `4175`/`5055` free).
- **Deferred improvements retained:**
  - Optional Task `6.3` test gaps: live aborted TCP socket mid-Multer
    upload test, Multer `LIMIT_FILE_SIZE` (`413`) `reservedBytes === 0`
    test, direct `POST /complete` / `runExpirySweep()` test while at
    `507`, and direct post-`201` `cachedUsedBytes` assertion.
  - `multer@1.4.5-lts.2` → `2.x` migration assessment.
  - WebM container finalization (optional future enhancement for
    conditional seeking & Brave freeze).
  - Upload idempotency keys, real-time revocation push, and Phase `7`
    object storage / multi-instance scaling.
- **Production rate-limit client IP fix (`CLIENT_IP_SOURCE=x-real-ip`, pending live verification):**
  - Earlier live Railway testing (`TRUST_PROXY=1`, TCP proxy disabled)
    showed spoofed `X-Forwarded-For` values opened separate metadata
    rate-limit buckets (`remaining=59` on each within `19s`).
  - Added opt-in `CLIENT_IP_SOURCE=x-real-ip` in
    `server/src/middleware/rateLimit.js` (applied consistently to all
    `7` limiters; default `express` preserves local dev and other
    deployments), validated in `validateProductionConfig()` (rejected
    outside production or when `TRUST_PROXY` is disabled/`0`).
  - Uses `rawHeaders` single-header extraction, Node built-in
    `net.isIP()`, and `express-rate-limit` `ipKeyGenerator()` (IPv4,
    IPv6 `/56`, IPv4-mapped IPv6). Missing, duplicate, or malformed
    `X-Real-IP` never falls back to `req.ip` or `X-Forwarded-For`; it
    uses shared conservative key `invalid-x-real-ip` (documented
    availability trade-off).
  - **Not yet verified in live production:** Must confirm Railway's
    public HTTP edge overwrites client-supplied `X-Real-IP` and blocks
    untrusted direct access (TCP proxy disabled).
- **Production deployment & verification snapshot (`https://vapormic-app-production.up.railway.app/`, latest security commit `dbc7ccb`):**
  - *Completed essential checks:* Railway deployment with MongoDB Atlas & persistent storage, GitHub automatic deployment, recording/upload/sharing/playback, First Listener Wins & session resume, cross-device playback, sender revocation & unauthorized deletion protection, storage persistence across restart/redeploy, abandoned playback session expiry & physical file cleanup, security headers & secure cookie attributes, rate-limit enforcement (prior to trusted-IP fix), `CLIENT_IP_SOURCE=x-real-ip` deployed with controlled IPv4 spoofing test (`59 → 58 → 57 → 56`), and preliminary independent-network client isolation.
  - *Latest automated baseline:* Backend **`206/206`** (`18/18` files), Playwright E2E **`40/40`** *(prior to backend-only IP fix)*, frontend lint `0` errors / `1` pre-existing warning (`src/App.jsx:22`).
  - *Observed Railway metrics:* CPU ~`0.002–0.004` cores, RAM ~`70–82 MB`, disk ~`33 MB`, `259` HTTP requests, avg `126 ms` / median `72.8 ms` / p90 `143 ms` / p99 `981 ms`.
  - *Remaining limitations & deferred operational checks:* Full 24-hour unplayed expiry & orphan cleanup not separately verified live; cross-connection IP counter inconsistency not conclusively explained; phone rate-limit headers not directly inspected; full production `429` enforcement test not repeated after the `CLIENT_IP_SOURCE=x-real-ip` fix; long-term hosting cost & Serverless sleeping behavior require monitoring. Currently on **Railway Trial Plan** (`$5` credits, no payment method) — recurring free hosting eligibility and transition must be confirmed (do not guarantee permanent free hosting).

**Dependencies:** Tasks 6.1--6.3 and Phase 5 completion.

**Phase 6 exit criteria:** - \[x\] Production configuration is
validated. - \[x\] HTTPS and private audio delivery are configured. -
\[x\] Basic monitoring is available. - \[x\] Deployment and operations
procedures are documented and tested. *(Initial deployment and
essential production verification complete; deferred operational checks
and long-term trial-to-free hosting transition remain documented
above.)*

### Phase 7 --- Measurement-driven scaling

#### Task 7.1 --- Measure performance and capacity

**Files/directories to create:** - `server/tests/load/` -
`docs/performance.md`

**Work:** - \[ \] Create load scenarios for note creation, metadata
lookup, playback claims, streaming, and destruction. - \[ \] Test
example concurrency levels of 10, 25, 50, and 100 users. - \[ \] Measure
response times, error rates, CPU, memory, database load, network
throughput, and disk usage. - \[ \] Document bottlenecks and measured
limits; do not treat the example levels as capacity guarantees.

**Testing/verification:** - \[ \] Run repeatable load tests in a
controlled environment. - \[ \] Record results and test environment
details. - \[ \] Identify whether the current local-disk/single-instance
architecture is sufficient for the observed workload.

**Dependencies:** Phase 6 completion.

#### Task 7.2 --- Introduce object storage only if measurements justify it

**Files to create:** - `server/src/services/storageService.js` - A
provider-specific storage adapter, if required.

**Files to modify:** - `server/src/controllers/noteController.js` -
`server/src/services/noteLifecycleService.js` -
`server/src/services/expiryService.js`

**Work:** - \[ \] Introduce a storage abstraction only if measured needs
justify it. - \[ \] Preserve the existing application/API
architecture. - \[ \] Support upload, authorized streaming/Range
requests, deletion, and expiry through the storage service. - \[ \]
Handle provider failures and retry/recovery.

**Testing/verification:** - \[ \] Test upload and playback through the
selected storage provider. - \[ \] Test Range requests. - \[ \] Test
deletion and expiry. - \[ \] Test storage-provider failures and
recovery.

**Dependencies:** Task 7.1 and evidence that local storage is a limiting
factor.

#### Task 7.3 --- Add multi-instance support only if needed

**Files to modify:** - `server/src/server.js` -
Playback/lifecycle/expiry services. - Rate-limit configuration and
storage integration as required.

**Work:** - \[ \] Use shared storage across instances. - \[ \] Ensure
playback claims remain atomic across instances. - \[ \] Ensure
expiry/cleanup work is coordinated across instances. - \[ \] Use
distributed rate limiting if required. - \[ \] Avoid relying on
process-local state for cross-instance correctness.

**Testing/verification:** - \[ \] Run multiple backend instances against
shared infrastructure. - \[ \] Verify a note cannot be claimed
independently on two instances. - \[ \] Verify streaming works
regardless of the serving instance. - \[ \] Verify expiry/cleanup is
coordinated and idempotent. - \[ \] Verify rate limits apply
consistently across instances.

**Dependencies:** Task 7.1 and, where justified, Task 7.2.

**Phase 7 exit criteria:** - \[ \] Scaling changes are justified by
measured bottlenecks. - \[ \] Object storage is added only if needed. -
\[ \] Multi-instance support is added only if needed and verified.

## 6. Task Dependency Summary

The intended implementation order and key dependencies are:

``` text
Phase 0: Baseline and test infrastructure
    |
    v
Phase 1: Critical backend fixes
    |
    v
Phase 2: Backend lifecycle and one-time playback
    |
    v
Phase 3: Anonymous capabilities and security
    |
    v
Phase 4: Frontend reliability and lifecycle integration
    |
    v
Phase 5: QA, concurrency, E2E, and browser verification
    |
    v
Phase 6: Production readiness
    |
    v
Phase 7: Measurement-driven scaling
```

Important task-level dependencies:

-   Task 0.2 provides the test foundation for Phases 1--5.
-   Tasks 1.1--1.4 must be completed before relying on file handling,
    streaming, or lifecycle behavior.
-   Task 2.1 defines lifecycle rules before atomic claims and
    session-bound streaming are implemented.
-   Tasks 2.2 and 2.3 are prerequisites for a reliable one-time playback
    flow.
-   Task 2.4 builds on the lifecycle and playback-session behavior.
-   Task 2.5 depends on safe file operations and lifecycle services;
    Task 2.6 depends on reliable expiry/deletion behavior.
-   Phase 3 capability authorization builds on the backend lifecycle
    from Phase 2.
-   Frontend lifecycle integration in Phase 4 depends on the backend
    contracts from Phases 2 and 3.
-   Phase 5 verifies the integrated system and should be completed
    before production readiness.
-   Phase 7 follows measurement in Task 7.1; object storage and
    multi-instance support are conditional, not automatic.

## 7. Testing Requirements --- Overall

Testing should be added with each task, not postponed until the end.

### Backend/API tests

-   [ ] Note creation, metadata retrieval, and invalid IDs.
-   [ ] Upload size, format, MIME/content validation, and duration
    limits.
-   [ ] File-path consistency and private streaming access.
-   [ ] Valid/invalid HTTP Range requests.
-   [ ] Database startup/readiness and failure handling.
-   [ ] Playback-session claim and session-bound streaming.
-   [ ] Sender-vs-recipient capability authorization.
-   [ ] Idempotent destruction and file deletion recovery.
-   [ ] Expiry and orphan-file recovery.

### Concurrency tests

-   [ ] Simultaneous independent playback claims.
-   [ ] Multiple Range requests from the same session.
-   [ ] Competing completion/destruction requests.
-   [ ] Expiry racing with playback or destruction.
-   [ ] Consistent lifecycle state and physical file state after
    concurrent operations.

### Frontend tests

-   [ ] Microphone permission success and denial.
-   [ ] Recording, stopping, preview, reset, and resource cleanup.
-   [ ] Upload success, progress, duplicate prevention, retry, and
    failure.
-   [ ] Recipient claim, playback, pause, seek, interruption, and
    completion.
-   [ ] Expired, consumed, destroyed, invalid, and rate-limited states.
-   [ ] Sender link and separate destruction credential presentation.

### End-to-end and browser tests

-   [ ] Complete sender-to-recipient journey.
-   [ ] One-time playback and second-session rejection.
-   [ ] Sender manual destruction.
-   [ ] Expiry and physical file deletion.
-   [ ] Supported MediaRecorder formats and playback behavior across
    supported desktop browsers.

### Production/load tests

-   [ ] Clean-environment deployment.
-   [ ] HTTPS and private audio delivery.
-   [ ] Health checks and secret-safe logs.
-   [ ] Load scenarios at example concurrency levels 10, 25, 50, and
    100.
-   [ ] Measurements for response time, errors, CPU, memory, database,
    network, and disk.

## 8. Product Decisions to Confirm Before Lifecycle Implementation

These choices affect the lifecycle design and should be confirmed before
Phase 2 implementation.

### 8.1 Interrupted playback policy

-   [x] **Same session (recommended):** Keep the note reserved for the
    same playback session only, with a bounded resume window. *(Confirmed:
    First Listener Wins, 5-minute inactivity lease renewed by owning
    session activity, hard-capped at `expiresAt`, never returned to
    `AVAILABLE`.)*
-   [ ] **Destroy:** Destroy immediately when playback is interrupted.
-   [ ] **Release:** Make the note available to another recipient after
    a timeout.

A browser tab closing is not reliably detectable by the server. A
bounded session lease is more robust than relying on a close event.
Releasing a partially accessed note to a different recipient weakens a
strict one-time guarantee.

### 8.2 Expiry duration

-   [x] **24 hours (recommended):** Retain the current intended expiry
    duration. *(Confirmed: explicit `expiresAt = createdAt + 24h`; raw
    MongoDB TTL migration deferred to Task `2.5`.)*
-   [ ] **12 hours.**
-   [ ] **Custom duration:** Define the duration before implementation.

### 8.3 End-to-end encryption scope

-   [x] **Later (recommended):** Complete lifecycle and security
    foundations first; evaluate E2EE as a later, separate design phase.
    *(Confirmed: deferred; unsupported security claims to be corrected
    in planned later tasks.)*
-   [ ] **Required for launch:** Treat E2EE as a launch requirement and
    design it before finalizing storage/streaming behavior.
-   [ ] **Remove the claim:** Do not plan E2EE now and remove
    unsupported E2EE/zero-knowledge claims.

E2EE is distinct from HTTPS and encryption at rest. It affects audio
upload, key sharing, preview, range streaming, and the link/session
design. It should not be represented as implemented until the complete
design is built and verified.

## 9. Overall Completion / Release Acceptance Checklist

-   [ ] Application installs, builds, and starts from documented
    instructions.
-   [ ] Sender can record, preview, and upload a supported audio format.
-   [ ] Sender receives a recipient link and a separate destruction
    credential.
-   [ ] Recipient can claim and listen to the note.
-   [ ] Only one independent playback session can claim a note.
-   [ ] The same authorized session can make the Range requests needed
    for seeking.
-   [ ] A second independent session is rejected.
-   [ ] Backend controls completion and destruction.
-   [ ] Sender can manually destroy a note with the correct sender
    capability.
-   [ ] Invalid sender capabilities are rejected.
-   [ ] Expiry blocks playback and deletes both the audio file and
    database record.
-   [ ] Failed file deletion is recoverable.
-   [ ] Orphan-file recovery is safe.
-   [ ] Invalid, unsupported, empty, oversized, and over-duration
    uploads are rejected.
-   [ ] Rate limiting works without breaking legitimate playback.
-   [ ] Audio is not publicly exposed through a static uploads path.
-   [ ] Production traffic uses HTTPS.
-   [ ] Security and encryption claims match implemented behavior.
-   [ ] Backend, lifecycle, authorization, concurrency, and end-to-end
    tests pass.
-   [ ] Monitoring and deployment/operations documentation are
    available.
-   [ ] Load-test results are documented before making capacity claims.

------------------------------------------------------------------------

## 10. Progress Tracker

Use this section as the high-level project tracker. Check a phase only
after its exit criteria are met.

-   [x] **Phase 0 --- Preparation and baseline**
    -   [x] 0.1 Verify existing application baseline
    -   [x] 0.2 Add backend test infrastructure
-   [x] **Phase 1 --- Critical backend defects**
    -   [x] 1.1 Fix upload/serving/cleanup directory handling
    -   [x] 1.2 Correct audio MIME type and extension handling
    -   [x] 1.3 Make database readiness a startup requirement
    -   [x] 1.4 Harden request, stream, and file-operation error
        handling
-   [x] **Phase 2 --- Backend lifecycle**
    -   [x] 2.1 Define lifecycle and interruption policy
    -   [x] 2.2 Implement atomic playback claim
    -   [x] 2.3 Secure streaming for the claimed session
    -   [x] 2.4 Make completion/destruction backend-controlled
    -   [x] 2.4b Add authenticated playback heartbeat
    -   [x] 2.5 Implement reliable 24-hour expiry
    -   [x] 2.6 Add orphan-file recovery
-   [x] **Phase 3 --- Anonymous security and authorization**
    -   [x] 3.1 Add separate recipient and sender capabilities
    -   [x] 3.2 Secure sender-initiated destruction
    -   [x] 3.3 Add rate limiting
    -   [x] 3.4 Strengthen upload validation and resource limits
    -   [x] 3.5 Secure transport and production security configuration
-   [x] **Phase 4 --- Frontend reliability**
    -   [x] 4.1 Harden recording and preview behavior
    -   [x] 4.2 Improve upload status and error handling
    -   [x] 4.3 Integrate recipient UI with playback lifecycle
    -   [x] 4.4 Update sender messaging and security claims
-   [x] **Phase 5 --- Quality assurance**
    -   [x] 5.1 Complete backend lifecycle and validation tests
    -   [x] 5.2 Add concurrency tests
    -   [x] 5.3 Add frontend end-to-end tests
    -   [x] 5.4 Complete cross-browser verification and documentation
-   [x] **Phase 6 --- Production readiness**
    -   [x] 6.1 Validate production configuration
    -   [x] 6.2 Configure HTTPS and private audio delivery
    -   [x] 6.3 Add monitoring and operational health information
    -   [x] 6.4 Write deployment and operations documentation
-   [ ] **Phase 7 --- Measurement-driven scaling**
    -   [ ] 7.1 Measure performance and capacity
    -   [ ] 7.2 Introduce object storage only if measurements justify it
    -   [ ] 7.3 Add multi-instance support only if needed

**Implementation gate:** Do not start implementation until the roadmap
and the product decisions in Section 8 have been approved.
