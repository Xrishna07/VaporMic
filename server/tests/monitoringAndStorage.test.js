import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import app, { startServer } from '../src/server.js';
import Note from '../src/models/Note.js';
import { connectDB, isDatabaseReady } from '../src/config/db.js';
import { resetRateLimiters } from '../src/middleware/rateLimit.js';
import {
  classifyLogRoute,
  sanitizeErrorMeta
} from '../src/middleware/requestLogger.js';
import {
  checkFilesystemFreeSpace,
  evaluateStorageAdmission,
  getStorageReservationState,
  getUploadsUsedBytes,
  invalidateStorageUsageCache,
  parseStorageConfig,
  resetStorageServiceState,
  verifyUploadsDir
} from '../src/services/storageService.js';
import {
  getHealthReport,
  resetHealthServiceState
} from '../src/services/healthService.js';
import {
  runExpirySweep,
  runOrphanRecovery,
  getCleanupWorkerStatus
} from '../src/services/expiryService.js';
import { MAX_FILE_SIZE_BYTES } from '../src/config/audioFormats.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';

const MIB = 1024 * 1024;
const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  MONGODB_URI: process.env.MONGODB_URI,
  UPLOADS_DIR: process.env.UPLOADS_DIR,
  REQUIRE_UPLOADS_DIR: process.env.REQUIRE_UPLOADS_DIR,
  STORAGE_BUDGET_MB: process.env.STORAGE_BUDGET_MB,
  MIN_FREE_DISK_MB: process.env.MIN_FREE_DISK_MB,
  HEALTH_CACHE_TTL_MS: process.env.HEALTH_CACHE_TTL_MS,
  CLIENT_URL: process.env.CLIENT_URL
};

const tempDirs = [];
const makeTempDir = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vapormic-mon-test-'));
  tempDirs.push(dir);
  return dir;
};

const restoreEnvAndState = async () => {
  for (const [key, val] of Object.entries(ORIGINAL_ENV)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  vi.restoreAllMocks();
  resetStorageServiceState();
  resetHealthServiceState();
  await resetRateLimiters();
  if (!isDatabaseReady() && ORIGINAL_ENV.MONGODB_URI) {
    await connectDB(ORIGINAL_ENV.MONGODB_URI);
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
};

beforeEach(async () => {
  vi.restoreAllMocks();
  resetStorageServiceState();
  resetHealthServiceState();
  await resetRateLimiters();
});

afterEach(restoreEnvAndState);

describe('Task 6.3 — Monitoring, storage readiness, capacity protection, and health checks', () => {
  it('redacts note IDs, /listen/:id, encoded/malformed paths, and strips sensitive error properties', () => {
    expect(classifyLogRoute('/api/notes/SecretNote123?foo=bar')).toBe('/api/notes/[redacted]');
    expect(classifyLogRoute('/api/notes/SecretNote123/stream?x=1')).toBe('/api/notes/[redacted]/stream');
    expect(classifyLogRoute('/api/notes/SecretNote123/destroy')).toBe('/api/notes/[redacted]/destroy');
    expect(classifyLogRoute('/listen/PrivateShare99?ref=dm')).toBe('/listen/[redacted]');
    expect(classifyLogRoute('/%61pi/notes/EncodedId12/claim')).toBe('/api/notes/[redacted]/claim');
    expect(classifyLogRoute('/%6cisten/EncodedShare99')).toBe('/listen/[redacted]');
    expect(classifyLogRoute('/random/user/secret/path')).toBe('/[other]');
    expect(classifyLogRoute('/malformed%E0%A4%A')).toBe('/[invalid]');
    expect(classifyLogRoute('/..%2fserver/.env')).toBe('/[blocked]');
    expect(classifyLogRoute('/uploads/note-123.webm')).toBe('/uploads/[blocked]');
    expect(classifyLogRoute('/api/health')).toBe('/api/health');

    const dangerousError = new Error('mongodb+srv://user:pass@cluster/db at C:\\secret\\file.webm');
    dangerousError.name = 'Bad Name With Spaces; Drop';
    dangerousError.code = 'invalid-code-with-secret-path';
    dangerousError.path = 'C:\\secret\\uploads\\note.webm';
    expect(sanitizeErrorMeta(dangerousError)).toEqual({ name: 'Error', code: 'UNKNOWN' });

    const fsErr = new Error('ENOSPC: no space left on device /secret/mount');
    fsErr.code = 'ENOSPC';
    expect(sanitizeErrorMeta(fsErr)).toEqual({ name: 'Error', code: 'ENOSPC' });

    const mongoErr = new Error('duplicate key');
    mongoErr.name = 'MongoServerError';
    mongoErr.code = 11000;
    expect(sanitizeErrorMeta(mongoErr)).toEqual({ name: 'MongoServerError', code: 'CODE_11000' });
  });

  it('validates storage config values and interprets MB settings explicitly as MiB', () => {
    const defaults = parseStorageConfig({});
    expect(defaults.requireUploadsDir).toBe(false);
    expect(defaults.budgetMiB).toBe(400);
    expect(defaults.budgetBytes).toBe(400 * MIB);
    expect(defaults.minFreeMiB).toBe(50);
    expect(defaults.minFreeBytes).toBe(50 * MIB);
    expect(defaults.healthCacheTtlMs).toBe(30_000);

    expect(() => parseStorageConfig({ REQUIRE_UPLOADS_DIR: 'yes' })).toThrow(/REQUIRE_UPLOADS_DIR/);
    expect(() => parseStorageConfig({ REQUIRE_UPLOADS_DIR: 'true', UPLOADS_DIR: '' })).toThrow(/UPLOADS_DIR/);
    expect(() => parseStorageConfig({ STORAGE_BUDGET_MB: '0' })).toThrow(/STORAGE_BUDGET_MB/);
    expect(() => parseStorageConfig({ STORAGE_BUDGET_MB: '-10' })).toThrow(/STORAGE_BUDGET_MB/);
    expect(() => parseStorageConfig({ MIN_FREE_DISK_MB: '-1' })).toThrow(/MIN_FREE_DISK_MB/);
    expect(() => parseStorageConfig({ HEALTH_CACHE_TTL_MS: '1.5' })).toThrow(/HEALTH_CACHE_TTL_MS/);
  });

  it('enforces REQUIRE_UPLOADS_DIR=true without silently recreating missing directories', async () => {
    const missingDir = path.join(makeTempDir(), 'does-not-exist');
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    process.env.UPLOADS_DIR = missingDir;

    await expect(verifyUploadsDir({ env: process.env, uploadsDir: missingDir })).rejects.toThrow(
      /does not exist/i
    );
    expect(fs.existsSync(missingDir)).toBe(false);

    // File instead of directory rejected
    const filePath = path.join(makeTempDir(), 'not-a-dir');
    fs.writeFileSync(filePath, 'x');
    process.env.UPLOADS_DIR = filePath;
    await expect(verifyUploadsDir({ env: process.env, uploadsDir: filePath })).rejects.toThrow(
      /regular directory/i
    );

    // Writable real directory passes and leaves zero probe files behind
    const realDir = makeTempDir();
    process.env.UPLOADS_DIR = realDir;
    const result = await verifyUploadsDir({ env: process.env, uploadsDir: realDir });
    expect(result.probe.writable).toBe(true);
    expect(fs.readdirSync(realDir)).toHaveLength(0);

    // Runtime missing required directory returns 503 and never recreates it
    const goneDir = path.join(makeTempDir(), 'gone-at-runtime');
    process.env.UPLOADS_DIR = goneDir;
    resetStorageServiceState();
    const uploadRes = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'test.webm',
        contentType: 'audio/webm'
      });
    expect(uploadRes.status).toBe(503);
    expect(fs.existsSync(goneDir)).toBe(false);
    expect(getStorageReservationState().reservedBytes).toBe(0);
  });

  it('fails fast in startServer() when REQUIRE_UPLOADS_DIR=true and directory is missing', async () => {
    const missingDir = path.join(makeTempDir(), 'missing-volume');
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    process.env.UPLOADS_DIR = missingDir;

    const listenSpy = vi.spyOn(app, 'listen');
    await expect(
      startServer({ port: 0, uri: ORIGINAL_ENV.MONGODB_URI, uploadsDir: missingDir })
    ).rejects.toThrow(/does not exist/i);
    expect(listenSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(missingDir)).toBe(false);
  });

  it('distinguishes zero free space, unsupported statfs, and genuine filesystem errors', async () => {
    const dir = makeTempDir();

    // 1. Zero free space MUST be treated as supported + ok with freeBytes=0 (NEVER unsupported!)
    vi.spyOn(fsPromises, 'statfs').mockResolvedValueOnce({
      bsize: 4096,
      bavail: 0,
      blocks: 1000
    });
    const zeroResult = await checkFilesystemFreeSpace(dir);
    expect(zeroResult).toEqual({
      supported: true,
      ok: true,
      freeBytes: 0,
      totalBytes: 4096000,
      code: null
    });
    const zeroEval = evaluateStorageAdmission({
      writable: true,
      writeReason: 'ok',
      usageOk: true,
      usedBytes: 0,
      currentReservedBytes: 0,
      statfsResult: zeroResult,
      config: parseStorageConfig({})
    });
    expect(zeroEval.httpStatus).toBe(507);
    expect(zeroEval.status).toBe('full');

    // 2. Genuine filesystem error MUST NOT be silently bypassed
    const ioErr = new Error('I/O failure');
    ioErr.code = 'EIO';
    vi.spyOn(fsPromises, 'statfs').mockRejectedValueOnce(ioErr);
    const ioResult = await checkFilesystemFreeSpace(dir);
    expect(ioResult).toEqual({
      supported: true,
      ok: false,
      freeBytes: null,
      totalBytes: null,
      code: 'EIO'
    });
    const ioEval = evaluateStorageAdmission({
      writable: true,
      writeReason: 'ok',
      usageOk: true,
      usedBytes: 0,
      currentReservedBytes: 0,
      statfsResult: ioResult,
      config: parseStorageConfig({})
    });
    expect(ioEval.httpStatus).toBe(503);
    expect(ioEval.status).toBe('unavailable');

    // 3. Genuinely unsupported OS/FS degrades cleanly to budget-only
    const unsupErr = new Error('Not supported');
    unsupErr.code = 'ENOTSUP';
    vi.spyOn(fsPromises, 'statfs').mockRejectedValueOnce(unsupErr);
    const unsupResult = await checkFilesystemFreeSpace(dir);
    expect(unsupResult.supported).toBe(false);
    expect(unsupResult.ok).toBe(true);
  });

  it('rejects concurrent uploads atomically past budget with 507, releases reservations on errors, and keeps existing lifecycle routes working', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    // 25 MiB budget fits EXACTLY 1 concurrent 25 MiB upload reservation!
    process.env.STORAGE_BUDGET_MB = String(MAX_FILE_SIZE_BYTES / MIB);
    process.env.MIN_FREE_DISK_MB = '0';
    process.env.HEALTH_CACHE_TTL_MS = '30000';
    resetStorageServiceState();

    // Seed an existing note BEFORE filling storage
    const existingRes = await request(app)
      .post('/api/notes')
      .field('duration', '2')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'existing.webm',
        contentType: 'audio/webm'
      });
    expect(existingRes.status).toBe(201);
    const existingId = existingRes.body.id;
    const senderCookie = existingRes.headers['set-cookie'];

    // Now test concurrent race when budget allows strictly 1 slot (25 MiB + existing bytes)
    const existingFiles = fs.readdirSync(dir);
    const existingSize = fs.statSync(path.join(dir, existingFiles[0])).size;
    process.env.STORAGE_BUDGET_MB = String((existingSize + MAX_FILE_SIZE_BYTES) / MIB);
    resetStorageServiceState();

    const [r1, r2, r3] = await Promise.all([
      request(app)
        .post('/api/notes')
        .field('duration', '1')
        .attach('audio', makeSyntheticWebmBuffer(), {
          filename: 'c1.webm',
          contentType: 'audio/webm'
        }),
      request(app)
        .post('/api/notes')
        .field('duration', '1')
        .attach('audio', makeSyntheticWebmBuffer(), {
          filename: 'c2.webm',
          contentType: 'audio/webm'
        }),
      request(app)
        .post('/api/notes')
        .field('duration', '1')
        .attach('audio', makeSyntheticWebmBuffer(), {
          filename: 'c3.webm',
          contentType: 'audio/webm'
        })
    ]);

    const statuses = [r1.status, r2.status, r3.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 507, 507]);
    expect(getStorageReservationState().reservedBytes).toBe(0);

    // Budget is now full for another 25 MiB upload: health reports 200 degraded (NOT 503!)
    const healthFull = await request(app).get('/api/health');
    expect(healthFull.status).toBe(200);
    expect(healthFull.body.status).toBe('degraded');
    expect(healthFull.body.storage).toEqual({
      status: 'full',
      writable: true,
      capacity: 'full'
    });
    // Ensure safe public response contains NO paths, exact byte counts, or note IDs
    const bodyStr = JSON.stringify(healthFull.body);
    expect(bodyStr).not.toContain(dir);
    expect(bodyStr).not.toContain(existingId);
    expect(bodyStr).not.toContain('bytes');

    // New upload rejected with 507 and no duplicate-risk side effects
    const blockedUpload = await request(app)
      .post('/api/notes')
      .field('duration', '1')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'blocked.webm',
        contentType: 'audio/webm'
      });
    expect(blockedUpload.status).toBe(507);
    expect(blockedUpload.headers['cache-control']).toBe('no-store');
    expect(blockedUpload.headers['set-cookie']).toBeUndefined();

    // Existing note MUST remain readable, claimable, streamable, and revocable while full
    const metaRes = await request(app).get(`/api/notes/${existingId}`);
    expect(metaRes.status).toBe(200);

    const claimRes = await request(app).post(`/api/notes/${existingId}/claim`);
    expect(claimRes.status).toBe(200);
    const playbackCookie = claimRes.headers['set-cookie'];

    const streamRes = await request(app)
      .get(`/api/notes/${existingId}/stream`)
      .set('Cookie', playbackCookie);
    expect(streamRes.status).toBe(200);

    const destroyRes = await request(app)
      .post(`/api/notes/${existingId}/destroy`)
      .set('Cookie', senderCookie);
    expect(destroyRes.status).toBe(200);

    // After deletion, storage cache is invalidated cleanly and reservation remains 0
    expect(getStorageReservationState().reservedBytes).toBe(0);
    expect(getStorageReservationState().cachedUsedBytes).toBeNull();
  });

  it('releases reservation cleanly on rejected/failed uploads and does not double-count or overwrite newer accounting during scans', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    process.env.STORAGE_BUDGET_MB = '100';
    process.env.MIN_FREE_DISK_MB = '0';
    resetStorageServiceState();

    // Invalid MIME rejection (Multer filter error) releases reservation
    const badMimeRes = await request(app)
      .post('/api/notes')
      .attach('audio', Buffer.from('not-audio'), {
        filename: 'bad.txt',
        contentType: 'text/plain'
      });
    expect(badMimeRes.status).toBe(415);
    expect(getStorageReservationState().reservedBytes).toBe(0);

    // Missing audio file (400) releases reservation
    const missingFileRes = await request(app)
      .post('/api/notes')
      .field('duration', '1');
    expect(missingFileRes.status).toBe(400);
    expect(getStorageReservationState().reservedBytes).toBe(0);

    // DB save failure (500) cleans file & releases reservation
    vi.spyOn(Note.prototype, 'save').mockRejectedValueOnce(new Error('DB write boom'));
    const dbFailRes = await request(app)
      .post('/api/notes')
      .field('duration', '1')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'dbfail.webm',
        contentType: 'audio/webm'
      });
    expect(dbFailRes.status).toBe(500);
    expect(getStorageReservationState().reservedBytes).toBe(0);
    expect(fs.readdirSync(dir)).toHaveLength(0);

    // Stale scan must NOT overwrite newer invalidation/accounting epoch
    const scanPromise = getUploadsUsedBytes({ uploadsDir: dir, forceRefresh: true });
    invalidateStorageUsageCache();
    await scanPromise;
    expect(getStorageReservationState().cachedUsedBytes).toBeNull();
  });

  it('reports health statuses accurately (ok, warning, full via write-probe ENOSPC, unavailable) and caches repeated checks', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    process.env.STORAGE_BUDGET_MB = '100';
    process.env.MIN_FREE_DISK_MB = '0';
    process.env.HEALTH_CACHE_TTL_MS = '30000';
    resetStorageServiceState();
    resetHealthServiceState();

    // Healthy (< 80%)
    const okReport = await getHealthReport({ env: process.env, uploadsDir: dir, forceRefresh: true });
    expect(okReport.httpStatus).toBe(200);
    expect(okReport.body.status).toBe('ok');
    expect(okReport.body.storage.status).toBe('ok');

    // Warning (>= 80% while still able to admit one 25 MiB upload: 325 + 25 = 350 <= 400 MiB)
    const warningEval = evaluateStorageAdmission({
      writable: true,
      writeReason: 'ok',
      usageOk: true,
      usedBytes: 325 * MIB,
      currentReservedBytes: 0,
      statfsResult: { supported: true, ok: true, freeBytes: 200 * MIB },
      config: parseStorageConfig({ STORAGE_BUDGET_MB: '400', MIN_FREE_DISK_MB: '0' })
    });
    expect(warningEval.httpStatus).toBe(200);
    expect(warningEval.status).toBe('warning');
    expect(warningEval.capacity).toBe('warning');

    // Write-probe ENOSPC maps to degraded 200 (full), NOT 503 unavailable!
    const enospcErr = new Error('No space left on device');
    enospcErr.code = 'ENOSPC';
    vi.spyOn(fsPromises, 'open').mockRejectedValueOnce(enospcErr);
    const fullProbeReport = await getHealthReport({ env: process.env, uploadsDir: dir, forceRefresh: true });
    expect(fullProbeReport.httpStatus).toBe(200);
    expect(fullProbeReport.body.status).toBe('degraded');
    expect(fullProbeReport.body.storage).toEqual({
      status: 'full',
      writable: false,
      capacity: 'full'
    });

    // Unavailable directory maps to 503 unavailable
    const missingDir = path.join(makeTempDir(), 'unavailable');
    const unavailReport = await getHealthReport({ env: process.env, uploadsDir: missingDir, forceRefresh: true });
    expect(unavailReport.httpStatus).toBe(503);
    expect(unavailReport.body.status).toBe('unavailable');
    expect(unavailReport.body.storage.status).toBe('unavailable');

    // Cached health avoids repeated directory scans
    const readdirSpy = vi.spyOn(fsPromises, 'readdir');
    await getHealthReport({ env: process.env, uploadsDir: dir });
    expect(readdirSpy).not.toHaveBeenCalled();
  });

  it('redacts customId, filenames, and paths from cleanup-worker logs while tracking summaries', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    const secretFileName = 'note-12345-secretFile.webm';
    const secretFilePath = path.join(dir, secretFileName);
    fs.writeFileSync(secretFilePath, makeSyntheticWebmBuffer());
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(secretFilePath, oldTime, oldTime);

    const logLines = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logLines.push(String(msg)));
    vi.spyOn(console, 'error').mockImplementation((msg) => logLines.push(String(msg)));

    const orphanSummary = await runOrphanRecovery({ gracePeriodMs: 60 * 60 * 1000 });
    expect(orphanSummary.deleted).toBe(1);

    const expirySummary = await runExpirySweep();
    expect(typeof expirySummary.scanned).toBe('number');

    const workerStatus = getCleanupWorkerStatus();
    expect(workerStatus.orphanRecovery.status).toBe('ok');
    expect(workerStatus.expiry.status).toBe('ok');

    const joined = logLines.join('\n');
    expect(joined).not.toContain(secretFileName);
    expect(joined).not.toContain(dir);
  });

  it('excludes active partial uploads from directory scans and refuses premature reservation release while writing', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    const { trackActiveUpload, untrackActiveUpload } = await import('../src/config/paths.js');
    const { reserveUploadSpace } = await import('../src/services/storageService.js');

    // Create 1 finalized file (1000 bytes) + 1 active partial file (5000 bytes)
    fs.writeFileSync(path.join(dir, 'final.webm'), Buffer.alloc(1000));
    const partialName = 'active-partial.webm';
    fs.writeFileSync(path.join(dir, partialName), Buffer.alloc(5000));
    trackActiveUpload(partialName);
    try {
      const scan = await getUploadsUsedBytes({ uploadsDir: dir, forceRefresh: true });
      expect(scan.ok).toBe(true);
      expect(scan.usedBytes).toBe(1000); // Active partial skipped (covered by reservedBytes)
    } finally {
      untrackActiveUpload(partialName);
    }

    // Verify reservation stays held when response closes while writer is active
    process.env.STORAGE_BUDGET_MB = '100';
    process.env.MIN_FREE_DISK_MB = '0';
    resetStorageServiceState();
    const EventEmitter = (await import('events')).default;
    const req = new EventEmitter();
    const res = new EventEmitter();
    res.setHeader = () => {};
    let nextCalled = false;
    await reserveUploadSpace(req, res, () => {
      nextCalled = true;
    });
    expect(nextCalled).toBe(true);
    expect(getStorageReservationState().reservedBytes).toBe(MAX_FILE_SIZE_BYTES);

    req.uploadReservation.beginWrite();
    res.emit('close');
    req.emit('aborted');
    // Must STILL be reserved while writerActive === true!
    expect(getStorageReservationState().reservedBytes).toBe(MAX_FILE_SIZE_BYTES);

    req.uploadReservation.finishWrite({ invalidate: true });
    expect(getStorageReservationState().reservedBytes).toBe(0);
    // Double finish/release must not drive reservedBytes negative
    req.uploadReservation.finishWrite({ invalidate: true });
    expect(getStorageReservationState().reservedBytes).toBe(0);
  });

  it('returns 507 only for confirmed pre-save capacity errors, returns 500 on save-time ENOSPC, and preserves audio on ambiguous or post-save failures', async () => {
    const dir = makeTempDir();
    process.env.UPLOADS_DIR = dir;
    process.env.REQUIRE_UPLOADS_DIR = 'true';
    process.env.STORAGE_BUDGET_MB = '100';
    process.env.MIN_FREE_DISK_MB = '0';
    resetStorageServiceState();

    const audioFormats = await import('../src/config/audioFormats.js');

    // 1. Confirmed pre-save ENOSPC -> 507, file cleaned, no DB doc, reservation released
    const preSaveEnospc = new Error('Disk full before save');
    preSaveEnospc.code = 'ENOSPC';
    vi.spyOn(audioFormats, 'validateUploadedAudioFile').mockRejectedValueOnce(preSaveEnospc);
    const preSaveRes = await request(app)
      .post('/api/notes')
      .field('duration', '1')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'presave.webm',
        contentType: 'audio/webm'
      });
    expect(preSaveRes.status).toBe(507);
    expect(preSaveRes.headers['cache-control']).toBe('no-store');
    expect(preSaveRes.headers['set-cookie']).toBeUndefined();
    expect(fs.readdirSync(dir)).toHaveLength(0);
    expect(getStorageReservationState().reservedBytes).toBe(0);
    expect(await Note.countDocuments()).toBe(0);

    // 2. Capacity-coded error DURING attempted save -> 500 (NOT 507), reservation released
    const saveTimeEnospc = new Error('Save error carrying ENOSPC');
    saveTimeEnospc.code = 'ENOSPC';
    vi.spyOn(Note.prototype, 'save').mockRejectedValueOnce(saveTimeEnospc);
    const saveEnospcRes = await request(app)
      .post('/api/notes')
      .field('duration', '1')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'save-enospc.webm',
        contentType: 'audio/webm'
      });
    expect(saveEnospcRes.status).toBe(500);
    expect(saveEnospcRes.headers['set-cookie']).toBeUndefined();
    expect(fs.readdirSync(dir)).toHaveLength(0);
    expect(getStorageReservationState().reservedBytes).toBe(0);

    // 3. Ambiguous MongoDB save outcome (MongoNetworkError after DB commit) -> 500, audio PRESERVED, retained bytes accounted
    const origSave = Note.prototype.save;
    let committedId = null;
    vi.spyOn(Note.prototype, 'save').mockImplementationOnce(async function saveThenDrop() {
      const savedDoc = await origSave.call(this);
      committedId = savedDoc.customId;
      const netErr = new Error('Connection dropped after commit');
      netErr.name = 'MongoNetworkError';
      throw netErr;
    });
    const ambigRes = await request(app)
      .post('/api/notes')
      .field('duration', '2')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'ambig.webm',
        contentType: 'audio/webm'
      });
    expect(ambigRes.status).toBe(500);
    expect(committedId).not.toBeNull();
    const ambigFiles = fs.readdirSync(dir);
    expect(ambigFiles).toHaveLength(1);
    const ambigSize = fs.statSync(path.join(dir, ambigFiles[0])).size;
    expect(getStorageReservationState().reservedBytes).toBe(0);
    expect(getStorageReservationState().cachedUsedBytes).toBe(ambigSize);
    expect(await Note.countDocuments({ customId: committedId })).toBe(1);

    // 4. Post-save response failure (setHeader throws after save resolved) -> 500, audio PRESERVED
    const tokenService = await import('../src/services/tokenService.js');
    vi.spyOn(tokenService, 'buildSenderCookie').mockImplementationOnce(() => {
      throw new Error('Header build failure after commit');
    });
    const postSaveRes = await request(app)
      .post('/api/notes')
      .field('duration', '3')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'postsave.webm',
        contentType: 'audio/webm'
      });
    expect(postSaveRes.status).toBe(500);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(getStorageReservationState().reservedBytes).toBe(0);
    const totalOnDisk = fs
      .readdirSync(dir)
      .reduce((acc, name) => acc + fs.statSync(path.join(dir, name)).size, 0);
    expect(getStorageReservationState().cachedUsedBytes).toBe(totalOnDisk);
  });
});
