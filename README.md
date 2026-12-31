# VaporMic

> **Temporary, Single-Listen Voice Notes**
> Record a short voice note anonymously, share a one-time link, and let the server remove its stored copy after playback, sender revocation, or 24-hour expiry.
>
> **Live Deployment:** https://vapormic-app-production.up.railway.app/ *(Single-service Railway deployment with MongoDB Atlas and persistent storage; latest security commit: `dbc7ccb`.)*

---

## Production Status & Verification Snapshot

- **Verified live:** Railway deployment with MongoDB Atlas & persistent volume, GitHub automatic deployment, recording/upload/share/playback, First Listener Wins & session resume, cross-device playback, sender revocation & unauthorized deletion protection, storage persistence across restart/redeploy, abandoned playback session expiry & physical file cleanup, security headers & secure cookies, rate-limit enforcement (prior to trusted-IP fix), `CLIENT_IP_SOURCE=x-real-ip` deployed with controlled IPv4 spoofing test (`remaining`: `59 → 58 → 57 → 56`), and preliminary independent-network client isolation.
- **Latest automated tests:** Backend **`206/206`** (`18/18` files), Playwright E2E **`40/40`** *(prior to `CLIENT_IP_SOURCE` backend-only change)*, frontend lint `0` errors / `1` pre-existing warning (`src/App.jsx:22`).
- **Observed Railway metrics snapshot:** CPU ~`0.002–0.004` cores, RAM ~`70–82 MB`, disk ~`33 MB`, `259` HTTP requests, latency avg `126 ms` / median `72.8 ms` / p90 `143 ms` / p99 `981 ms`.
- **Plan & remaining caveats:** Currently on **Railway Trial Plan** (`$5` credits, no payment method) — recurring free hosting eligibility and transition must be confirmed (permanent free hosting is **not** guaranteed). Full 24-hour unplayed expiry/orphan cleanup, cross-connection IP counter inconsistency, phone rate-limit headers, full post-fix production rate-limit exhaustion test, and long-term cost / Serverless sleeping behavior remain unverified or under monitoring. See [docs/deployment.md](docs/deployment.md) and [docs/operations.md](docs/operations.md).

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
- Node.js `^22.12.0` (enforced via `engines` in root, `server`, and `client` `package.json`; verified locally on `v22.23.2`)
- MongoDB running locally on `127.0.0.1:27017` (or MongoDB Atlas via `MONGODB_URI`; verified locally on `8.2.3`)

### Install Dependencies
```bash
npm run install:all
```

### Environment Configuration
Copy `server/.env.example` to `server/.env` (development only — never commit real `.env` files):

| Variable | Side | Required in Prod? | Purpose |
|---|---|---|---|
| `NODE_ENV` | Server | **Yes** (`production`) | Enables strict prod config validation, HTTPS guard, `Secure` cookies, and HSTS. |
| `PORT` | Server | Optional (`5000`) | HTTP listen port (hosting providers typically inject `PORT`). |
| `MONGODB_URI` | Server | **Yes** | MongoDB URI (`mongodb://` or `mongodb+srv://` for Atlas). No `localhost` fallback in prod. |
| `CLIENT_URL` | Server | **Yes** | Exact HTTPS origin(s), comma-separated; no wildcards, paths, queries, fragments, or credentials. |
| `TRUST_PROXY` | Server | Optional (`false`) | `false` or non-negative integer hop count. Verify against your hosting provider before enabling. |
| `UPLOADS_DIR` | Server | Optional (`server/uploads`) | Canonical audio storage directory; point to a writable persistent disk mounted before Node starts. |
| `REQUIRE_UPLOADS_DIR` | Server | Optional (`false`) | Set to `true` on Railway so startup fails fast if `UPLOADS_DIR` is unset/missing instead of recreating an ephemeral folder. |
| `STORAGE_BUDGET_MB` | Server | Optional (`400` MiB) | Max audio storage budget in **MiB** (`1024 × 1024` bytes) before rejecting new uploads with `507`. |
| `MIN_FREE_DISK_MB` | Server | Optional (`50` MiB) | Minimum OS free space (via `fs.promises.statfs`) in **MiB** required after reserving a `25 MiB` upload slot. |
| `HEALTH_CACHE_TTL_MS` | Server | Optional (`30000` ms) | Cache TTL for storage usage and write-probe snapshots used by `GET /api/health` and upload checks. |
| `VITE_API_BASE_URL` | Client (build-time) | Optional (`""`) | Dev-only API origin in `client/.env`. Production builds (`vite build`) force `""` for same-origin `/api` calls. |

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

## Documentation & Deployment Guides

- **[Deployment Guide (`docs/deployment.md`)](docs/deployment.md)** — Node.js `^22.12.0`, MongoDB Atlas setup, Railway single-service deployment (`npm run build:prod` / `npm run server:start`), environment variables, persistent volume mount verification, HTTPS / `TRUST_PROXY`, healthchecks, and live verification checklist.
- **[Operations Runbook (`docs/operations.md`)](docs/operations.md)** — Single-instance constraints, storage capacity (`507` / `200 degraded`), cleanup workers, structured secret-safe logging, `₹0` monthly budget safeguards, rollback, and troubleshooting.

## Production Configuration & Build Commands

VaporMic targets **Option A**: a single-service, same-origin Node.js deployment where Express serves the built React app (`client/dist`) and `/api` from the same origin, backed by MongoDB Atlas and a persistent volume. *(Planned target under a strict `₹0` monthly budget: Railway free plan with a `500 MB` target persistent volume; hosting setup, eligibility, proxy topology, and live verification remain pending.)*

### Reproducible Production Commands (Windows & Linux)
```bash
# Install production-only backend dependencies from server/package-lock.json
npm run install:server:prod

# Install client dependencies (uses --include=dev so Vite/Tailwind build even if NODE_ENV=production)
npm run install:client:ci

# Run both clean installs above and build client/dist (forces same-origin VITE_API_BASE_URL="")
npm run build:prod

# Start backend API + production frontend serving (requires NODE_ENV=production and env vars below)
npm run server:start
```

When `NODE_ENV=production`:
- **`MONGODB_URI`** is required (no `localhost` fallback; supports `mongodb+srv://` for Atlas).
- **`CLIENT_URL`** is required and must contain exact `https://` origin(s) (single origin or comma-separated list; no wildcards, paths, queries, fragments, embedded credentials, or `localhost` fallbacks).
- **`UPLOADS_DIR` & storage protection:** Point `UPLOADS_DIR` to a **persistent disk** mounted and writable before Node starts, and set `REQUIRE_UPLOADS_DIR=true` on Railway so startup fails fast if the mount is missing (note: directory existence/writability alone cannot prove a persistent volume is mounted — verify manually after deploy). New uploads reserve `25 MiB` atomically against `STORAGE_BUDGET_MB` (default `400 MiB`) and `MIN_FREE_DISK_MB` (default `50 MiB` via `fs.promises.statfs`), returning `507` when full without blocking existing playback, completion, revocation, or cleanup. `GET /api/health` returns `200 ok`, `200 degraded` (capacity full, existing ops healthy), or `503 unavailable` (DB or storage unavailable) with no paths, byte counts, or note IDs.
- **Structured, secret-safe logging:** Request logs emit server-generated request IDs, redacted route templates (`/api/notes/[redacted]`, `/listen/[redacted]`), status, and duration — skipping routine healthy `/api/health` and `/assets/*` hits, and never logging cookies, tokens, query strings, credentials, raw error messages, or filesystem paths.
- **`TRUST_PROXY`** defaults to `false` and accepts only `false` or a non-negative integer hop count. Verify the exact hop count against your deployment provider and network topology before enabling (do not guess `TRUST_PROXY=1`).
- **`VITE_API_BASE_URL`** is forced to `""` during `vite build` (`mode === 'production'`) so a local `client/.env` URL cannot accidentally leak into `client/dist/`.
- **HTTPS** is required on all API routes except `GET /api/health` (insecure requests return `403`). HTTPS must **also** be enforced with HTTP→HTTPS redirection at the hosting/reverse-proxy layer — app-level rejection cannot undo plaintext transmission that already happened.
- **Same-origin deployment & frontend caching:** When `NODE_ENV=production`, Express validates that `client/dist/index.html` is a readable regular file before listening, serves static files strictly from `client/dist/` (blocking `/api`, `/uploads`, dotfiles, and traversal), serves `GET`/`HEAD` SPA fallback for `/listen/:id`, sets `Cache-Control: no-cache` on `index.html`, and sets `public, max-age=31536000, immutable` only on fingerprinted `/assets/*` bundles. Missing assets and non-`GET`/`HEAD` requests never receive SPA HTML. This keeps `HttpOnly`, `SameSite=Lax` cookies working reliably without cross-site cookie or `Retry-After` CORS issues.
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
