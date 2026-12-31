# VaporMic — Operations Runbook

This runbook covers day-to-day operation of VaporMic's **single-instance Railway + MongoDB Atlas + persistent volume** deployment, using built-in health checks, structured logs, and cleanup workers (no external monitoring SaaS required).

---

## 1. Single-Instance Architecture Constraints

VaporMic is intentionally designed for **1 running backend replica**:
- **Rate limiting** (`express-rate-limit` `MemoryStore`) resets on restart and is not shared across instances.
  - Under `CLIENT_IP_SOURCE=x-real-ip` (opt-in Railway public HTTP edge mode), all `7` limiters trust `X-Real-IP` only when validated by `net.isIP()` and present once. **Trust boundary requirement (verify live):** Railway's edge must overwrite client-supplied `X-Real-IP` and untrusted direct access must be blocked (TCP proxy disabled).
  - **Fallback availability trade-off:** If `X-Real-IP` is missing, duplicated, or malformed in `x-real-ip` mode, requests never fall back to `req.ip` or `X-Forwarded-For`; they share one conservative fallback bucket (`invalid-x-real-ip`), failing closed against spoofing at the cost of temporarily throttling affected clients together until edge headers are fixed.
- **Active upload tracking** (`activeUploads` in `paths.js`) is process-local.
- **Storage reservations** (`reservedBytes` in `storageService.js`, `25 MiB` per active upload) are atomic within a single Node.js process only.
- **Audio files** live on a single mounted persistent volume (`UPLOADS_DIR`).
- **Cleanup workers** (`expiryService.js`) run inside the Node.js process.

Do **not** scale horizontally without migrating to shared storage, distributed rate limits, and coordinated locking (Phase `7`).

---

## 2. Storage Capacity Monitoring & `507` Behavior

- **Defaults (explicitly MiB = `1024 × 1024` bytes):**
  - `STORAGE_BUDGET_MB=400` (provisional within a targeted `500 MB` volume)
  - `MIN_FREE_DISK_MB=50` (checked live via `fs.promises.statfs()`)
  - `HEALTH_CACHE_TTL_MS=30000` (caches directory scans and write probes)
  - `MAX_FILE_SIZE_BYTES=25 MiB` (reserved atomically before Multer writes any bytes)
- **Warning state (`>= 80%` of budget):** `/api/health` returns `200`, `status: "ok"`, `storage: { status: "warning", writable: true, capacity: "warning" }`. New uploads are still admitted while space remains.
- **Full state (`507 Insufficient Storage`):**
  - Triggered when `usedBytes + reservedBytes + 25 MiB > budgetBytes`, OS free space minus reservations falls below `25 MiB + MIN_FREE_DISK_MB`, or the write probe hits `ENOSPC`/`EDQUOT`.
  - `/api/health` returns **`200`, `status: "degraded"`**, `storage: { status: "full", writable: true/false, capacity: "full" }` so the service stays up.
  - **Existing notes keep working:** metadata (`GET`), claims, Range streaming, heartbeats, natural completion, sender revocation, expiry sweeps, and orphan recovery are **never** blocked by `507`.
  - Frontend preserves the user's recording in the current tab (without implying persistence across refresh/tab close) and shows **no** duplicate-creation warning for confirmed pre-upload `507` responses.
- **If capacity stays `full`:** Check Railway volume usage, confirm expiry/orphan workers are completing without repeated `failed` counts, and wait for old notes (24-hour max lifetime) to expire or free up.

---

## 3. Database & Storage Health Statuses (`GET /api/health`)

The public health endpoint returns **no** filesystem paths, exact byte counts, disk sizes, credentials, raw error messages, or note IDs:

| HTTP Status | `status` | `database` | `storage.status` | Action |
|---|---|---|---|---|
| `200` | `"ok"` | `"connected"` | `"ok"` or `"warning"` | Normal operation (monitor usage if `"warning"`). |
| `200` | `"degraded"` | `"connected"` | `"full"` | Uploads paused (`507`); playback & cleanup running. Inspect volume usage and cleanup logs. |
| `503` | `"unavailable"` | non-`"connected"` or any | `"unavailable"` or any | Check Atlas connectivity/credentials or Railway volume mount/permissions. |

---

## 4. Expiry & Orphan Cleanup Workers

- **Expiry worker (`60s` interval, batch size `50`, immediate startup sweep):**
  - Transitions abandoned `RESERVED` leases (past `5 min` inactivity) and hard-expired notes (`24h` `expiresAt`) atomically to `EXPIRED`.
  - Deletes physical audio files **first**; treats `ENOENT` as already cleaned.
  - Retains terminal records with `cleanupPending: true` on deletion failure and rotates `cleanupLastAttemptAt` so failing records cannot starve other notes.
- **Orphan recovery worker (`1h` interval, `1h` grace period, immediate startup sweep):**
  - Removes regular files inside `UPLOADS_DIR` that have no MongoDB record (any lifecycle status) and are older than `1h`.
  - Aborts safely if MongoDB is unavailable, reference queries fail, or malformed DB paths appear.
  - Preserves `.gitkeep`, directories, symlinks, active in-process uploads, and recent files.
- **Cache sync:** Every successful physical unlink invalidates the storage usage and health cache so reclaimed bytes become available immediately.

---

## 5. Structured, Secret-Safe Logging

VaporMic logs compact single-line JSON events to stdout/stderr (viewable in Railway **Deploy Logs**):
- **`http_request`:** `{ level, event, requestId, method, route, status, durationMs }`
  - Redacts note IDs (`/api/notes/[redacted]`, `/listen/[redacted]`) and blocks malformed/traversal paths (`/[invalid]`, `/[blocked]`, `/[other]`).
  - Skips routine healthy `/api/health` and `/assets/*` hits to reduce noise.
  - Never logs cookies, tokens, query strings, request bodies, headers, credentials, or filesystem paths.
- **`db_connected` / `db_connect_error`:** Connection state and sanitized `{ errorName, errorCode }` only.
- **`expiry_sweep` / `orphan_recovery`:** Summary counts logged only when items are expired, deleted, or failed (never logs `customId` or filenames).
- **Error events:** `note_create_error`, `note_claim_error`, `note_stream_error`, `multer_upload_error`, `storage_capacity_error`, `storage_unavailable_error`, `unhandled_error` — all carry `requestId`, `errorName`, and `errorCode`.

---

## 6. Monthly Resource Monitoring & Strict `₹0` Budget Safeguards

### Observed Initial Railway Metrics (`https://vapormic-app-production.up.railway.app/`)
- **Typical CPU:** ~`0.002–0.004` cores
- **Typical RAM:** ~`70–82 MB`
- **Disk usage:** ~`33 MB`
- **HTTP requests observed:** `259`
- **Response times:** avg `126 ms`, median `72.8 ms`, p90 `143 ms`, p99 `981 ms`

### Plan & Ongoing Monitoring
- **Current plan:** Railway **Trial Plan** with `$5` credits and no payment method. Recurring free hosting eligibility and post-trial transition must be confirmed; permanent free hosting is **not** guaranteed.
- **Railway & Atlas dashboards:** Track compute hours/CPU/RAM, outbound egress, volume usage, Atlas storage/connections, and whether the `60s` expiry worker prevents Serverless idle sleeping.
- **Quick guardrails:** Keep `MAX_FILE_SIZE_BYTES` (`25 MiB`), `MAX_DURATION_SECONDS` (`600s`), `24h` expiry, and `uploadLimiter` (`10 / 15 min` per IP) unchanged. Avoid leaving large test files in production.
- **Deferred live checks:** Full 24-hour unplayed expiry & orphan cleanup live verification, full post-fix production `429` exhaustion repeat, phone rate-limit header inspection, and cross-connection IP counter inconsistency investigation.

---

## 7. Restart, Redeployment & Rollback Procedures

- **Normal restart / redeploy:**
  - `SIGTERM` / `SIGINT` drains active HTTP connections and waits for in-flight expiry and orphan sweeps before disconnecting MongoDB.
  - On startup, VaporMic validates env config, `client/dist/index.html`, and `UPLOADS_DIR` (`REQUIRE_UPLOADS_DIR=true`), connects to Atlas, checks index migration, and runs immediate startup sweeps.
  - Notes and audio files stored on the persistent volume survive restarts/redeploys.
- **Rollback:**
  1. In Railway, redeploy the previous known-good deployment (or revert the commit on `main` and push).
  2. Never delete the persistent volume or drop Atlas collections during an app rollback.
  3. Re-check `GET /api/health` and run a single smoke upload/play/revoke test after rollback.

---

## 8. Troubleshooting Common Production Errors

| Symptom | Likely Cause | Check / Fix |
|---|---|---|
| `403 { error: 'HTTPS is required in production' }` on `GET /` or `/api/*` | Plain HTTP request or `TRUST_PROXY` too low (`false` behind proxy). | Enable edge HTTP→HTTPS redirect; verify Railway's exact proxy hop count for `TRUST_PROXY`. |
| Startup fails: `Required upload directory does not exist` | Persistent volume missing or `UPLOADS_DIR` path mismatch with `REQUIRE_UPLOADS_DIR=true`. | Check Railway volume mount path and exact `UPLOADS_DIR` variable; confirm runtime permissions. |
| Startup fails: `Production frontend build is missing` | Build step skipped or failed (`NODE_ENV=production` dropped Vite deps). | Ensure build command is `npm run build:prod` (`--include=dev` for `client`). |
| `GET /api/health` returns `503` | Atlas unreachable, invalid `MONGODB_URI`, or unwritable/missing `UPLOADS_DIR`. | Inspect `db_connect_error` / storage logs; check Atlas Network Access and volume mount. |
| `507` on new uploads (`200 degraded` on `/api/health`) | `400 MiB` budget full, OS free space `< 50 MiB + 25 MiB`, or `ENOSPC` probe. | Check volume usage and `expiry_sweep` / `orphan_recovery` `failed` counts; do not restart-loop. |
| `500` on upload with duplicate-risk warning | Error occurred during/after `newNote.save()` (uncertain DB commit or post-save failure). | Inspect `note_create_error` by `requestId` (`errorName`/`errorCode`); ambiguous network errors preserve audio safely for `orphanRecovery` if uncommitted. |
| `429` Too Many Requests | Per-IP rate limit hit (note: shared NAT/Wi-Fi IPs share buckets). | Confirm `TRUST_PROXY` is accurate so all users aren't collapsed onto one proxy IP; wait for `Retry-After`. |

---

## 9. Persistent Data Safety

- Never run `syncIndexes()`, `dropDatabase()`, or manual deletes against production Atlas collections without a backup/export check.
- Never manually wipe `UPLOADS_DIR` while live notes exist in Atlas.
- If a note is in `cleanupPending: true` after a transient unlink error, the expiry worker retries automatically every `60s`.

---

## 10. Deferred Maintenance & Scaling Improvements

- **Multer `1.x` → `2.x` migration assessment:** `multer@1.4.5-lts.2` logs a deprecation warning; evaluate `2.x` in a dedicated task with full upload test verification.
- **WebM container finalization:** Optional future enhancement addressing conditional seeking in Chrome/Brave/Edge and previously observed intermittent Brave background-resume freeze (not guaranteed to be a universal fix).
- **Optional Task `6.3` test hardening:** Live aborted TCP socket mid-Multer upload test, Multer `413` `reservedBytes === 0` test, `POST /complete` / expiry-sweep test while storage is `507`, and direct `cachedUsedBytes` assertion after `201`.
- **Upload idempotency keys & real-time revocation push:** Future UX improvements; not required for single-instance deployment.
- **Object storage / multi-instance scaling (Phase `7`):** Only consider if usage exceeds the `500 MB` free volume target or single-instance limits.
