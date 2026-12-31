# VaporMic

> **Temporary, Single-Listen Voice Notes**
> Record a short voice note anonymously, share a one-time link, and let the server remove its stored copy after playback, sender revocation, or 24-hour expiry.

---

## Features

- **Single-Listener Playback (First Listener Wins):** Opening a link previews metadata without claiming playback. The first explicit `Play` request atomically claims the note (`AVAILABLE → RESERVED`) and issues a note-scoped `HttpOnly` playback session cookie (`vapormic_playback`). Other listeners cannot take over the session.
- **5-Minute Inactivity Lease + Heartbeat Renewal:** Active playback renews the 5-minute lease on streaming Range requests and via a 60-second authenticated `POST /api/notes/:id/heartbeat` call, always capped at the note's 24-hour hard expiry (`expiresAt`).
- **Authorized Completion & Sender Revocation:**
  - The claiming listener completes playback (or clicks **Burn Note Now**) via `POST /api/notes/:id/complete` using `vapormic_playback` (`RESERVED → CONSUMED`).
  - On upload (`POST /api/notes`), the server issues a separate `HttpOnly` sender capability cookie (`vapormic_sender`) so the original uploading browser can revoke an `AVAILABLE` or `RESERVED` note via `POST /api/notes/:id/destroy` (`→ DESTROYED`). The created-note screen provides an inline **Revoke Voice Note** flow with confirmation, credentialed request guards, manual retry, and same-tab `sessionStorage` recovery for the non-secret note ID and duration only (no tokens stored).
- **Application-Managed Expiry & Orphan Recovery:**
  - `expiryService.js` runs periodic DB-driven expiry sweeps (every 60s, batch size 50) to expire overdue notes and abandoned `RESERVED` leases, delete physical audio files first, and retry failed cleanups (`cleanupPending: true`).
  - Legacy MongoDB TTL indexes on `createdAt` are automatically migrated to a normal non-TTL index on startup (no `syncIndexes()`).
  - Database-aware orphan-file recovery scans the canonical uploads directory (1-hour grace period, 1-hour interval), preserves any file referenced by MongoDB or active in-process uploads, and aborts safely if the DB is unavailable.
- **Upload Validation & Rate Limiting:**
  - Supports `audio/webm` (`.webm`), `audio/ogg` (`.ogg`), and `audio/mp4` (`.mp4`) with bounded 64-byte leading container-header inspection (zero external media binaries).
  - Enforces `25 MB` max file size, `0`-byte rejection, and `600s` (10-minute) max duration.
  - Per-IP rate limiting via `express-rate-limit` (default in-memory store):
    - `POST /api/notes`: `10 / 15 min` (applied before Multer)
    - `GET /api/notes/:id`: `60 / min`
    - `POST /api/notes/:id/claim`: `20 / min`
    - `GET /api/notes/:id/stream`: `120 / min`
    - `POST /api/notes/:id/heartbeat`: `15 / min`
    - `POST /api/notes/:id/complete`: `20 / min`
    - `POST /api/notes/:id/destroy`: `20 / min`
    - `GET /api/health`: unthrottled

---

## Tech Stack

- **Frontend:** React (Vite), Tailwind CSS v4, Lucide React, React Router DOM
- **Backend:** Node.js (ESM), Express, Mongoose, Multer, Nanoid, CORS, Dotenv, `express-rate-limit`
- **Database:** MongoDB (explicit `expiresAt` field; legacy `createdAt` TTL migrated away on startup; Mongoose 9)
- **Testing:** Vitest + Supertest (isolated `vapormic_test` database and temp upload directory) and Playwright (isolated `vapormic_e2e` database, ports `4175`/`5055`, and OS temp upload directory)

---

## Project Structure

```text
VaporMic/
├── client/
│   ├── playwright.config.js        # Single-worker isolated E2E config
│   ├── src/
│   │   ├── components/Header.jsx
│   │   ├── pages/Home.jsx          # Recorder (10:00 cap), Firefox warmup, preview & upload
│   │   ├── pages/Listen.jsx        # Preview, claim-on-play, heartbeat, recovery & completion
│   │   ├── App.jsx
│   │   └── main.jsx
│   ├── tests/e2e/                  # Playwright real, mocked UI & simulated-media specs
│   └── vite.config.js              # /api dev proxy & E2E proxy override
├── server/
│   ├── src/
│   │   ├── config/
│   │   │   ├── audioFormats.js     # Allowlist, limits & 64-byte header validation
│   │   │   ├── db.js               # Awaitable MongoDB connection (autoIndex: false)
│   │   │   ├── noteLifecycle.js    # States, TTL/lease constants & transition helpers
│   │   │   └── paths.js            # Canonical uploads path safety & active-upload tracker
│   │   ├── controllers/noteController.js
│   │   ├── middleware/
│   │   │   ├── rateLimit.js        # Centralized per-IP rate limiters
│   │   │   └── upload.js           # Multer disk storage & MIME filter
│   │   ├── models/Note.js
│   │   ├── routes/noteRoutes.js
│   │   ├── services/
│   │   │   ├── expiryService.js        # TTL migration, expiry worker & orphan recovery
│   │   │   ├── noteLifecycleService.js # Atomic complete/destroy & recoverable cleanup
│   │   │   ├── playbackService.js      # Atomic claim & lease renewal
│   │   │   └── tokenService.js         # Shared CSPRNG token, SHA-256 hash & cookie helpers
│   │   └── server.js               # Security headers, HTTPS guard, CORS, startup/shutdown
│   ├── tests/                      # Isolated Vitest + Supertest suites
│   ├── uploads/                    # Canonical audio storage (ignored by Git except .gitkeep)
│   ├── .env.example
│   └── package.json
└── package.json
```

---

## Getting Started

### Prerequisites
- Node.js `>=20.19.0` (required by Mongoose 9; verified locally on `v22.23.2`)
- MongoDB running locally on `127.0.0.1:27017` (or set `MONGODB_URI`; verified locally on `8.2.3`)

### Install Dependencies
```bash
npm run install:all
```

### Environment Configuration
Copy `server/.env.example` to `server/.env`:
```env
NODE_ENV=development
PORT=5000
MONGODB_URI=mongodb://localhost:27017/vapormic
CLIENT_URL=http://localhost:5173
TRUST_PROXY=false
```

### Run Development Servers & Tests
```bash
# Run frontend + backend concurrently
npm run dev

# Or independently
npm run server
npm run client

# Backend tests (uses isolated vapormic_test DB and OS temp uploads dir)
npm test

# Frontend E2E & regression tests (Playwright; isolated vapormic_e2e DB, ports 4175/5055)
npm run test:e2e

# Frontend lint and production build
npm run lint --prefix client
npm run client:build
```

---

## Production Configuration & Deployment Requirements

When `NODE_ENV=production`:
- **`MONGODB_URI`** is required (no `localhost` fallback).
- **`CLIENT_URL`** is required and must contain exact `https://` origin(s) (single origin or comma-separated list; no wildcards, paths, queries, fragments, embedded credentials, or `localhost` fallbacks).
- **HTTPS** is required on all API routes except `GET /api/health` (insecure requests return `403`). HTTPS must **also** be enforced at the hosting/reverse-proxy layer — app-level rejection cannot undo plaintext transmission that already happened.
- **`TRUST_PROXY`** defaults to `false` and accepts only `false` or a non-negative integer hop count. Verify the exact hop count against your deployment provider and network topology before enabling (do not assume `TRUST_PROXY=1` is universally safe).
- **Same-origin deployment** (serving frontend and proxying `/api` from the same origin) is strongly recommended so `HttpOnly`, `SameSite=Lax` cookies work reliably without cross-site cookie issues.
- **Security headers:** The API disables `X-Powered-By` and sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: microphone=(self), camera=(), geolocation=()`, `Cache-Control: no-store` on `/api/notes` responses (and `private, no-store` on streams), and `Strict-Transport-Security: max-age=31536000` on secure production responses (no `includeSubDomains` until verified for the deployment domain). Equivalent headers for the frontend HTML document must be configured and verified at the hosting layer.

---

## Security Model & Known Limitations

- **No end-to-end encryption (E2EE) or zero-knowledge storage:** Audio files are stored unencrypted on server disk until played, revoked, or expired. Use transport TLS (HTTPS) and host/disk encryption in production where needed.
- **Client-side copies cannot be erased:** Once audio bytes are streamed to a listener's browser, previously buffered, downloaded, recorded, or heard audio cannot be remotely revoked or deleted. Revocation blocks future authorized access to the stored note, but does not guarantee immediate interruption of an already active stream.
- **Sender controls & browser limitations:** Revocation uses the separate `HttpOnly` `vapormic_sender` cookie in the original authorized browser (never included in the recipient link or stored in Web Storage). Only the non-secret current note ID and duration are saved in `sessionStorage` so refreshing the same tab keeps the in-page controls when available; persistence after closing the tab is not guaranteed, and starting another recording drops in-page access to the previous note's controls. Because the cookie is `HttpOnly`, frontend JavaScript cannot verify cookie acceptance or deletion. On `POST /api/notes/:id/destroy`, HTTP `404` is neutral and may reflect either an unavailable note or missing/invalid sender authorization.
- **Cross-origin `Retry-After` exposure:** Same-origin deployments expose `Retry-After` naturally; verifying cross-origin exposure (`exposedHeaders`) is deferred to Phase 6 if frontend and API are deployed on separate origins.
- **Capability cookies & anonymous access:** Raw `vapormic_sender` and `vapormic_playback` tokens are never stored in MongoDB (only SHA-256 hashes with `select: false`) and are scoped to `/api/notes/<id>/`. `HttpOnly` prevents JS from reading the tokens, though it does not by itself prevent same-origin XSS from making credentialed requests. `SameSite=Lax` and CORS alone are not complete CSRF protection if cross-site deployments are used.
- **Bounded upload validation:** Leading 64-byte container-header inspection blocks obvious spoofing and mismatches, but does not prove the entire file is uncorrupted, audio-only, or free of trailing data.
- **Client-reported duration:** Reported duration is checked against `600s` server-side, but can be spoofed by a modified client; server-side media duration parsing is not implemented.
- **Single-instance in-memory rate limits & upload tracking:** Rate-limit counters reset on restart and are not shared across multiple instances; shared public IPs (NAT/campus Wi-Fi) share buckets.
- **Browser compatibility & timers:** Frontend recording/heartbeat timers and `requestAnimationFrame` progress updates may be throttled in background tabs (`timeupdate` remains fallback; the 5-minute lease provides multiple heartbeat retry windows).
- **Existing notes:** Stored notes created before Task 3.4 are not retroactively validated. Legacy notes missing `senderTokenHash` fail closed on `/destroy` and rely on playback completion or automatic 24-hour expiry.
- **Development-only dependency advisories:** Production dependency audits (`npm audit --omit=dev`) report `0` vulnerabilities for both `server` and `client`. `server` retains `3` moderate dev-only advisories (`minimatch@10.2.6` and `semver@7.8.5` via `nodemon@3.1.14`, not loaded by `npm start`).

---

## Browser Compatibility & Verification Status

Results below distinguish **user-reported manual testing** (performed on Windows desktop browsers; no Safari or mobile devices tested) from **automated suites**.

| Browser | Status (Manual) | Observed Recording / Playback Behavior | Seeking Behavior |
|---|---|---|---|
| **Chrome** (desktop `159.x`) | Passed | Fast recording start (no added fixed warmup), no observed initial audio loss; Edge → Chrome playback passed. | **Conditional** — see seeking limitation below. |
| **Brave** (desktop `159.x`) | Passed (with caveat) | Brave → Edge recording/playback and latest background-resume test passed; earlier intermittent background-resume freeze is mitigated by stall recovery, not confirmed eliminated across all recordings. | **Conditional** — see seeking limitation below. |
| **Edge** (desktop `159.x`) | Passed | Brave → Edge and Edge → Chrome recording/playback passed. | **Conditional** — see seeking limitation below. |
| **Firefox** (desktop `142.0.1`) | Passed (with mitigation) | `1000ms` Firefox-only microphone preparation eliminated observed initial audio loss; cancel during preparation passed. | Local preview seeking is disabled when `seekable.length === 0`; playback continues normally. |
| **Safari & Mobile** | Unverified | Not available on the test host; compatibility is unverified. | Unverified. |

**Additional manual & automated test coverage:**
- **Manual continuous playback (user-reported):** ~5 minutes 30 seconds of continuous playback completed cleanly with expected heartbeat renewals, natural completion, and subsequent note unavailability.
- **Automated test suites:** Backend Vitest/Supertest suites cover lifecycle, authorization, concurrency, expiry, orphan recovery, rate limits, and upload validation (`182/182` across `16` files); Playwright E2E covers `4` real integration journeys, `6` mocked UI error-state tests, `16` simulated-media seeking/recovery/stall tests, and `13` simulated-`MediaRecorder` readiness/warmup tests (`39/39`). Simulated-media tests do not substitute for real browser verification.

**Audio / browser known limitations & deferred improvements:**
- **Conditional seeking regression (Chrome, Brave, Edge):** Stricter finite-native-duration checks in `Home.jsx` and `Listen.jsx` prevent the confirmed Brave-on-Firefox-WebM seek stall, but disable seeking during most of playback on unfinalized WebMs where `audio.duration === Infinity` (unlocking toward the end once finite duration resolves). This affects both local preview and recipient playback.
- **WebM container finalization (deferred candidate):** Finalizing/remuxing WebM headers (`Duration`/`Cues`) is a potential future improvement, not yet implemented and not guaranteed to be a universal fix across all browsers.
- **Local preview seeking & watchdog:** `Home.jsx` currently lacks a stalled-seek watchdog and restart-recovery banner (present in `Listen.jsx`).
- **Firefox warmup mitigation limits:** Experimentally supported on tested Firefox `142.0.1` (Windows) only; not a universal guarantee across every Firefox version, microphone, or operating system. The underlying OS, driver, or browser audio-processing cause remains unconfirmed.
- **Other unverified/deferred items:** `audio/ogg` and `audio/mp4` browser capture not separately tested manually; real wall-clock `60s` XHR upload timeout and `30s` revoke timeout not driven in E2E; physical microphone disconnection/hardware failure untested; upload idempotency keys and real-time revocation push deferred.
