# VaporMic — Production Deployment Guide

This guide covers deploying VaporMic as a **single-service, same-origin Node.js application** (Option A) with **Express serving the built React frontend (`client/dist`) and `/api`**, **MongoDB Atlas** for note metadata, and a **persistent volume** for audio recordings.

> **Status & Verification Notice**
> - Steps marked **[Locally verified]** have been tested in the local repository (`main`, Node `v22.23.2`, MongoDB `8.2.3`, Vitest `201/201`+, Playwright E2E).
> - Steps marked **[Pending live verification]** require confirmation against your live MongoDB Atlas cluster and Railway service. Do not assume free-plan credits, volume limits, Serverless requirements, billing terms, or restart/healthcheck behavior without verifying directly in the provider dashboards.

---

## 1. Architecture & Prerequisites

```text
Browser (HTTPS)
   │
   ▼
Hosting edge / TLS proxy (HTTP → HTTPS redirect)
   │
   ▼
Single VaporMic Node.js service (1 replica)
   ├── Serves client/dist (React/Vite SPA)
   ├── Serves /api/* (Express API, rate limiting, cookies, Range streaming)
   ├── Expiry worker (60s) & orphan recovery worker (1h)
   ├── MongoDB Atlas (metadata & lifecycle state)
   └── Persistent volume mounted at UPLOADS_DIR (audio files)
```

### Prerequisites
- GitHub repository containing the VaporMic `main` branch.
- **Node.js `^22.12.0`** **[Locally verified]** — declared in `engines` across root, `client`, and `server` `package.json` and lockfiles (tested locally on `v22.23.2`).
- MongoDB Atlas account/project (check current free-tier eligibility and limits directly in Atlas).
- Railway account connected to GitHub (target: strict `₹0` monthly budget — verify free-plan eligibility, credits, persistent volume availability, and Serverless requirements in Railway before deploying).
- **Single instance only:** VaporMic uses in-memory rate limits (`MemoryStore`), in-process `activeUploads` tracking, in-memory `25 MiB` upload reservations, background cleanup timers, and local filesystem audio storage. Do **not** scale above `1` replica.

---

## 2. MongoDB Atlas Setup **[Pending live verification]**

1. Create a cluster in a region close to your Railway service (to keep latency low and stay comfortably inside `serverSelectionTimeoutMS: 5000`).
2. Under **Database Access**, create a **dedicated least-privilege database user** scoped only to your VaporMic database (e.g., `readWrite` on `vapormic`). Never use an admin/root account or reuse development credentials.
3. Under **Network Access**, allow connections from your Railway service according to your security needs (do not leave temporary debug rules open longer than necessary).
4. Copy the `mongodb+srv://` connection string, replace placeholders with the dedicated user's password, and store it **only** as the `MONGODB_URI` environment variable in Railway — never commit it to Git or paste it into logs.
5. On startup, VaporMic connects with `autoIndex: false`, automatically runs idempotent `migrateLegacyCreatedAtTtlIndex()`, and creates required schema indexes without using destructive `syncIndexes()`.

---

## 3. Railway Single-Service Deployment **[Pending live verification]**

1. Create a **new Railway project** and deploy from your GitHub repository (`main` branch).
2. Configure **1 replica / single instance** (required for in-memory rate limits, upload reservations, and local volume correctness).
3. Verify the runtime uses **Node.js `^22.12.0`** (`engines` is set in all three `package.json` files).
4. Set exact **Build** and **Start** commands **[Locally verified]**:
   - **Build Command:**
     ```bash
     npm run build:prod
     ```
     Runs:
     - `npm ci --omit=dev --prefix server` *(production-only backend deps)*
     - `npm ci --include=dev --prefix client` *(includes Vite/Tailwind build tooling even when `NODE_ENV=production` is set)*
     - `npm run client:build` *(forces `VITE_API_BASE_URL=""` for same-origin `/api` requests and outputs `client/dist/`)*
   - **Start Command:**
     ```bash
     npm run server:start
     ```
     Runs `npm start --prefix server` (`node src/server.js`).
5. **Serverless / sleep note:** Keep Serverless enabled only if required by your Railway plan terms. Because the built-in expiry worker queries MongoDB every `60s`, verify during live testing whether it affects idle sleeping or monthly usage credits.

---

## 4. Environment Variables

Configure these in the Railway service's **Variables** tab. **Never commit real values.**

| Variable | Side | Required in Prod? | Default | Purpose / Validation |
|---|---|---|---|---|
| `NODE_ENV` | Server | **Yes** (`production`) | `development` | Enables strict config validation, HTTPS guard, `Secure` cookies, HSTS, and Express serving of `client/dist`. |
| `PORT` | Server | Optional | `5000` | HTTP listen port (Railway injects this automatically — keep default unless overridden by Railway). |
| `MONGODB_URI` | Server | **Yes** | `localhost` *(dev only)* | `mongodb://` or `mongodb+srv://` (Atlas). No `localhost` fallback in production. |
| `CLIENT_URL` | Server | **Yes** | `localhost:5173` *(dev only)* | Exact public `https://` origin (e.g., `https://your-app.example`), comma-separated if multiple. No wildcards, paths, queries, fragments, or credentials. |
| `TRUST_PROXY` | Server | Optional | `false` | Accepts only `false` or a non-negative integer hop count. **Do not guess** — verify Railway's actual proxy hop count (Section 6). |
| `CLIENT_IP_SOURCE` | Server | Optional | `express` | Rate-limit client IP source: `express` (default `req.ip`) or `x-real-ip` (opt-in Railway public HTTP edge mode; requires `NODE_ENV=production` and positive `TRUST_PROXY`). |
| `UPLOADS_DIR` | Server | **Yes** *(when `REQUIRE_UPLOADS_DIR=true`)* | `server/uploads` | Exact mount path of the Railway persistent volume (e.g., set to the path shown by Railway's volume settings). |
| `REQUIRE_UPLOADS_DIR` | Server | Recommended (`true` on Railway) | `false` | Fails startup if `UPLOADS_DIR` is unset, missing, a symlink/file, or unwritable instead of silently creating an ephemeral folder. |
| `STORAGE_BUDGET_MB` | Server | Optional | `400` (**MiB**) | Max total audio storage budget in **MiB** (`1024 × 1024` bytes/MiB) before rejecting new uploads with `507`. |
| `MIN_FREE_DISK_MB` | Server | Optional | `50` (**MiB**) | Minimum OS free space (via `fs.promises.statfs`) in **MiB** required after reserving a `25 MiB` upload slot. |
| `HEALTH_CACHE_TTL_MS` | Server | Optional | `30000` (ms) | Cache TTL for storage usage and write-probe snapshots used by `GET /api/health` and upload checks. |
| `VITE_API_BASE_URL` | Client (build-time) | Optional | `""` | Dev-only setting in `client/.env`. Forced to `""` during `vite build` (`mode=production`). |

> **Important:** `STORAGE_BUDGET_MB` and `MIN_FREE_DISK_MB` are **MiB** (`1024 × 1024` bytes), not decimal MB. Adjust `STORAGE_BUDGET_MB` downward if your actual mounted volume is smaller than `500 MB`.

---

## 5. Persistent Volume Configuration & Mount Verification

1. Attach a Railway persistent volume targeting **500 MB** (subject to plan availability and budget verification) and mount it to a dedicated directory matching `UPLOADS_DIR`.
2. Ensure the runtime process user has read/write permissions on the mounted directory.
3. Set `REQUIRE_UPLOADS_DIR=true` so startup fails fast if the volume path is missing or unwritable instead of writing silently into ephemeral container storage.
4. **Why startup writability alone is not enough:** A writable container root filesystem also passes directory existence and write-probe checks. You **must** verify actual mount persistence manually:
   - Upload a short test voice note.
   - Trigger a service **restart / redeploy**.
   - Open the shared link again and confirm metadata (`200`) and playback still succeed.
   - Also check that `fs.promises.statfs(UPLOADS_DIR)` reports capacity consistent with your attached volume (not the host root filesystem).

---

## 6. HTTPS, `TRUST_PROXY`, Cookies & Domain Verification

- **Same-origin domain:** Set `CLIENT_URL` to your exact public HTTPS domain (no trailing slash). Because Express serves both `client/dist` and `/api`, `HttpOnly`, `SameSite=Lax`, `Secure` cookies (`vapormic_sender`, `vapormic_playback`) scoped to `/api/notes/<id>/` work natively without cross-site cookie blocking or `Retry-After` CORS issues.
- **App-level HTTPS guard **[Locally verified]**:** In production, Express returns `403 { error: 'HTTPS is required in production' }` for every non-`/api/health` request where `!req.secure`.
  - Edge/proxy **HTTP → HTTPS redirection** must be enabled on Railway so browser visitors on `http://` are redirected instead of receiving `403 JSON`.
- **`TRUST_PROXY` verification **[Pending live verification]**:** Do **not** blindly set `TRUST_PROXY=1`.
  - If `TRUST_PROXY` is too low (e.g., `false` behind a proxy), `req.secure` stays `false` and **all** public traffic (including `GET /`) returns `403`.
  - If `TRUST_PROXY` is too high, spoofed `X-Forwarded-For` / `X-Forwarded-Proto` headers can bypass per-IP rate limiting or the HTTPS guard.
  - Determine the exact proxy hop count from your live Railway deployment and verify both `GET /` (`200` over HTTPS with `Strict-Transport-Security`) and `req.ip` rate-limit behavior.
- **Rate-limit client IP identification (`CLIENT_IP_SOURCE=x-real-ip`) **[Pending live verification]**:**
  - In earlier live Railway testing with `TRUST_PROXY=1` and default `express` key generation, spoofed `X-Forwarded-For` values opened fresh rate-limit buckets.
  - Opt-in `CLIENT_IP_SOURCE=x-real-ip` (requires `NODE_ENV=production` and positive `TRUST_PROXY`, e.g., `1`) reads **only** a single `net.isIP()`-validated `X-Real-IP` header normalized via `ipKeyGenerator()` (`IPv6 /56` + `::ffff:` IPv4-mapped).
  - **Trust boundary requirement:** Relying on `X-Real-IP` depends strictly on Railway's public HTTP edge overwriting any client-supplied `X-Real-IP` header and preventing untrusted direct access to the container (keep TCP proxy disabled and avoid untrusted private-network callers).
  - **Fallback trade-off:** Missing, duplicate, or malformed `X-Real-IP` values never fall back to `req.ip` or `X-Forwarded-For`; they share one conservative bucket (`invalid-x-real-ip`).
  - **Do not treat this as verified until live production testing passes:** send sequential requests with different spoofed `X-Forwarded-For` values **and** a spoofed `X-Real-IP`, confirming `ratelimit-remaining` decrements on a single bucket (`59 → 58 → 57 → 56`).

---

## 7. Healthcheck Configuration

Configure the service healthcheck path to **`GET /api/health`**.

| Response | Meaning | Intended Action |
|---|---|---|
| `200`, `status: "ok"` | DB connected, storage writable, capacity `ok` or `warning` (`>= 80%`). | Healthy. |
| `200`, `status: "degraded"` | DB connected & storage writable, but capacity is `full` (new uploads return `507`). | Keep running so playback, revocation, completion, and cleanup keep freeing space — **do not restart-loop**. |
| `503`, `status: "unavailable"` | DB disconnected **or** storage genuinely unavailable/unwritable. | Unhealthy / investigate DB or volume mount. |

Verify in Railway's dashboard how it interprets HTTP `200` / `503` healthchecks and whether it monitors runtime health continuously or only at deploy time.

---

## 8. Secret Management

- Store `MONGODB_URI` and any other sensitive settings exclusively in Railway environment variables.
- Never commit `.env` files, `server/uploads/*.webm`, or `client/dist/` (all excluded by `.gitignore`).
- Structured logs emit only server-generated `requestId`, method, redacted route templates (`/api/notes/[redacted]`, `/listen/[redacted]`), status, duration, and sanitized error names/codes — never cookies, tokens, query strings, credentials, or filesystem paths.

---

## 9. Live Deployment Verification Checklist **[Pending live verification]**

Run every item below after your first live Railway deployment:

- [ ] Build succeeds via `npm run build:prod` with `NODE_ENV=production` and Node `^22.12.0`.
- [ ] Startup logs confirm `Listening on port <port> (production)` (no `http://localhost:`), Atlas connection succeeded, and no missing-build/storage errors.
- [ ] `GET /api/health` returns `200` with `database: "connected"` and `storage: { status: "ok", writable: true, capacity: "ok" }`.
- [ ] Direct HTTP request redirects to HTTPS (or verify edge redirect); HTTPS `GET /` and direct `GET /listen/<id>` return `200` HTML with `Cache-Control: no-cache`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: microphone=(self), camera=(), geolocation=()`, and `Strict-Transport-Security: max-age=31536000`.
- [ ] Fingerprinted `/assets/*.js` and `.css` return `Cache-Control: public, max-age=31536000, immutable`; missing assets and `/uploads/*` return JSON `404`.
- [ ] Recording, preview, and upload succeed over HTTPS on Chrome, Edge, Brave, and Firefox (confirm `1000ms` Firefox warmup captures immediate speech).
- [ ] Share link opens directly and refreshes cleanly on another device/network.
- [ ] DevTools confirms `vapormic_sender` and `vapormic_playback` cookies have `HttpOnly`, `Secure`, `SameSite=Lax`, and trailing-slash `Path=/api/notes/<id>/`.
- [ ] Second independent listener is rejected with neutral `Voice Note Unavailable`.
- [ ] Sender revocation succeeds (`200`) from the original browser and fails (`404`) from another browser.
- [ ] Persistent volume survival: upload a note, restart/redeploy Railway, confirm the note still loads and plays.
- [ ] `GET /api/health` and logs confirm zero leaked tokens, cookies, note IDs, DB URIs, or filesystem paths.
- [ ] Confirm monthly resource consumption, Railway free-plan eligibility, volume usage, and Serverless idle-sleep behavior match your `₹0` monthly budget.
