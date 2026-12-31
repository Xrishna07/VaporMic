import crypto from 'crypto';
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';
import {
  getUploadsDir,
  isActiveUpload
} from '../config/paths.js';
import { MAX_FILE_SIZE_BYTES } from '../config/audioFormats.js';
import { sanitizeErrorMeta } from '../middleware/requestLogger.js';

const MIB = 1024 * 1024;
export const DEFAULT_STORAGE_BUDGET_MB = 400; // MiB (provisional within targeted 500 MB volume)
export const DEFAULT_MIN_FREE_DISK_MB = 50; // MiB
export const DEFAULT_HEALTH_CACHE_TTL_MS = 30_000;
export const STORAGE_WARNING_RATIO = 0.8;
const WRITE_PROBE_PREFIX = '.vapormic-probe-';

const CAPACITY_ERROR_CODES = new Set(['ENOSPC', 'EDQUOT']);
const UNSUPPORTED_STATFS_CODES = new Set(['ENOSYS', 'ENOTSUP', 'EOPNOTSUPP']);

let cachedUsedBytes = null;
let cachedUsedAtMs = 0;
let accountingEpoch = 0;
let activeScanPromise = null;
let reservedBytes = 0;
let statfsUnsupportedWarned = false;
let cacheInvalidationListeners = new Set();

export const onStorageCacheInvalidate = (listener) => {
  if (typeof listener === 'function') {
    cacheInvalidationListeners.add(listener);
  }
  return () => cacheInvalidationListeners.delete(listener);
};

export const invalidateStorageUsageCache = () => {
  accountingEpoch += 1;
  cachedUsedBytes = null;
  cachedUsedAtMs = 0;
  for (const listener of cacheInvalidationListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors during cache invalidation
    }
  }
};

export const recordRetainedUploadBytes = (byteCount) => {
  accountingEpoch += 1;
  if (
    cachedUsedBytes !== null &&
    Number.isFinite(byteCount) &&
    byteCount >= 0
  ) {
    cachedUsedBytes += byteCount;
    cachedUsedAtMs = Date.now();
  } else {
    cachedUsedBytes = null;
    cachedUsedAtMs = 0;
  }
  for (const listener of cacheInvalidationListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors
    }
  }
};

export const getStorageReservationState = () => ({
  reservedBytes,
  cachedUsedBytes,
  cachedUsedAtMs,
  accountingEpoch
});

/**
 * Reset in-memory accounting state (for isolated test suites only).
 */
export const resetStorageServiceState = () => {
  cachedUsedBytes = null;
  cachedUsedAtMs = 0;
  accountingEpoch += 1;
  activeScanPromise = null;
  reservedBytes = 0;
  statfsUnsupportedWarned = false;
  for (const listener of cacheInvalidationListeners) {
    try {
      listener();
    } catch {
      // Ignore listener errors
    }
  }
};

export const isCapacityError = (error) =>
  Boolean(error && typeof error.code === 'string' && CAPACITY_ERROR_CODES.has(error.code));

export const isUploadsDirRequired = (env = process.env) => {
  const raw = env.REQUIRE_UPLOADS_DIR;
  if (raw === undefined || raw === null || raw === '') {
    return false;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(
    'Invalid REQUIRE_UPLOADS_DIR value. Expected "true" or "false".'
  );
};

const parseFiniteNumberEnv = (rawValue, defaultValue, name, { allowZero = false, integer = false } = {}) => {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return defaultValue;
  }
  const trimmed = String(rawValue).trim();
  if (trimmed.length === 0) {
    return defaultValue;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid ${name} value. Expected a finite number.`);
  }
  if (integer && !Number.isInteger(num)) {
    throw new Error(`Invalid ${name} value. Expected an integer.`);
  }
  if (allowZero ? num < 0 : num <= 0) {
    throw new Error(
      allowZero
        ? `Invalid ${name} value. Expected a non-negative number.`
        : `Invalid ${name} value. Expected a positive number.`
    );
  }
  return num;
};

/**
 * Parse and validate storage capacity and health-cache configuration.
 * All *_MB settings are explicitly interpreted as MiB (1024 * 1024 bytes).
 */
export const parseStorageConfig = (env = process.env) => {
  const requireUploadsDir = isUploadsDirRequired(env);
  if (requireUploadsDir) {
    const rawDir = typeof env.UPLOADS_DIR === 'string' ? env.UPLOADS_DIR.trim() : '';
    if (!rawDir) {
      throw new Error(
        'UPLOADS_DIR is required when REQUIRE_UPLOADS_DIR=true.'
      );
    }
  }

  const budgetMiB = parseFiniteNumberEnv(
    env.STORAGE_BUDGET_MB,
    DEFAULT_STORAGE_BUDGET_MB,
    'STORAGE_BUDGET_MB'
  );
  const minFreeMiB = parseFiniteNumberEnv(
    env.MIN_FREE_DISK_MB,
    DEFAULT_MIN_FREE_DISK_MB,
    'MIN_FREE_DISK_MB',
    { allowZero: true }
  );
  const healthCacheTtlMs = parseFiniteNumberEnv(
    env.HEALTH_CACHE_TTL_MS,
    DEFAULT_HEALTH_CACHE_TTL_MS,
    'HEALTH_CACHE_TTL_MS',
    { allowZero: true, integer: true }
  );

  return {
    requireUploadsDir,
    budgetMiB,
    budgetBytes: Math.floor(budgetMiB * MIB),
    minFreeMiB,
    minFreeBytes: Math.floor(minFreeMiB * MIB),
    healthCacheTtlMs,
    maxUploadBytes: MAX_FILE_SIZE_BYTES
  };
};

/**
 * Run a unique temporary write probe inside `uploadsDir`, always unlinking in finally.
 * Distinguishes ENOSPC/EDQUOT ("full") from permission/missing-directory failures ("unavailable").
 */
export const runStorageWriteProbe = async (uploadsDir = getUploadsDir()) => {
  let stat;
  try {
    stat = await fsPromises.lstat(uploadsDir);
  } catch (error) {
    const { code } = sanitizeErrorMeta(error);
    return { writable: false, reason: 'unavailable', code };
  }

  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    return { writable: false, reason: 'unavailable', code: 'NOT_A_DIRECTORY' };
  }

  const probeName = `${WRITE_PROBE_PREFIX}${crypto.randomBytes(8).toString('hex')}`;
  const probePath = path.join(uploadsDir, probeName);
  let handle = null;
  try {
    handle = await fsPromises.open(probePath, 'wx', 0o600);
    await handle.write(Buffer.from('ok'));
    await handle.close();
    handle = null;
    return { writable: true, reason: 'ok', code: null };
  } catch (error) {
    const { code } = sanitizeErrorMeta(error);
    if (isCapacityError(error)) {
      return { writable: false, reason: 'full', code };
    }
    return { writable: false, reason: 'unavailable', code };
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsPromises.unlink(probePath).catch(() => {});
  }
};

/**
 * Validate upload directory readiness during server startup.
 *
 * When REQUIRE_UPLOADS_DIR=true:
 * - Never recreates a missing directory silently.
 * - Fails fast if UPLOADS_DIR is unset, missing, not a regular directory, or unwritable.
 *
 * When REQUIRE_UPLOADS_DIR=false (default for local Windows dev & isolated tests):
 * - Creates the directory recursively if missing, then runs the write probe.
 *
 * Note: Directory existence and writability alone do NOT prove a persistent volume
 * is mounted. Verify actual Railway volume mounting during deployment.
 */
export const verifyUploadsDir = async ({
  env = process.env,
  uploadsDir = getUploadsDir()
} = {}) => {
  const config = parseStorageConfig(env);

  if (config.requireUploadsDir) {
    let stat;
    try {
      stat = await fsPromises.lstat(uploadsDir);
    } catch {
      throw new Error('Required upload directory does not exist or cannot be accessed.');
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Required upload directory path must be a regular directory.');
    }
  } else {
    try {
      fs.mkdirSync(uploadsDir, { recursive: true });
    } catch {
      throw new Error('Failed to prepare upload directory.');
    }
  }

  const probe = await runStorageWriteProbe(uploadsDir);
  if (!probe.writable) {
    if (probe.reason === 'full') {
      throw new Error('Upload directory has no available space for startup write probe.');
    }
    throw new Error('Upload directory is not writable.');
  }

  return { config, probe };
};

/**
 * Scan regular files directly inside `uploadsDir` (including orphan and stale
 * partial files, excluding write-probe files and currently active uploads whose
 * full MAX_FILE_SIZE_BYTES reservation is tracked separately in `reservedBytes`).
 *
 * Coalesces overlapping scans and discards stale results if `accountingEpoch`
 * changed while scanning.
 */
export const getUploadsUsedBytes = async ({
  uploadsDir = getUploadsDir(),
  ttlMs = DEFAULT_HEALTH_CACHE_TTL_MS,
  forceRefresh = false
} = {}) => {
  const nowMs = Date.now();
  if (
    !forceRefresh &&
    cachedUsedBytes !== null &&
    ttlMs > 0 &&
    nowMs - cachedUsedAtMs < ttlMs
  ) {
    return { ok: true, usedBytes: cachedUsedBytes, cached: true, code: null };
  }

  if (activeScanPromise) {
    return activeScanPromise;
  }

  const scanEpoch = accountingEpoch;
  const scanPromise = (async () => {
    let entries;
    try {
      entries = await fsPromises.readdir(uploadsDir, { withFileTypes: true });
    } catch (error) {
      const { code } = sanitizeErrorMeta(error);
      return { ok: false, usedBytes: null, cached: false, code };
    }

    let totalBytes = 0;
    for (const entry of entries) {
      if (entry.name === '.gitkeep' || entry.name.startsWith(WRITE_PROBE_PREFIX)) {
        continue;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }
      // Active uploads are already accounted conservatively at MAX_FILE_SIZE_BYTES
      // in `reservedBytes`, so skip them here to avoid double-counting.
      if (isActiveUpload(entry.name)) {
        continue;
      }

      const filePath = path.join(uploadsDir, entry.name);
      try {
        const stat = await fsPromises.lstat(filePath);
        if (stat.isFile() && !stat.isSymbolicLink()) {
          totalBytes += stat.size;
        }
      } catch (statError) {
        if (statError.code !== 'ENOENT') {
          const { code } = sanitizeErrorMeta(statError);
          return { ok: false, usedBytes: null, cached: false, code };
        }
      }
    }

    // Never overwrite newer accounting updates with a stale scan snapshot
    if (scanEpoch === accountingEpoch) {
      cachedUsedBytes = totalBytes;
      cachedUsedAtMs = Date.now();
    }

    const effectiveBytes = cachedUsedBytes !== null ? cachedUsedBytes : totalBytes;
    return { ok: true, usedBytes: effectiveBytes, cached: false, code: null };
  })();

  activeScanPromise = scanPromise;
  try {
    return await scanPromise;
  } finally {
    if (activeScanPromise === scanPromise) {
      activeScanPromise = null;
    }
  }
};

/**
 * Inspect physical filesystem free space using Node's built-in `fs.promises.statfs()`.
 *
 * Strictly distinguishes:
 * 1. Supported & succeeded (including `freeBytes === 0`, NEVER treated as unsupported!)
 * 2. Genuinely unsupported OS/FS (`ENOSYS`, `ENOTSUP`, `EOPNOTSUPP`, missing API)
 * 3. Genuine filesystem error (returned as `ok: false`, NEVER silently bypassed)
 */
export const checkFilesystemFreeSpace = async (uploadsDir = getUploadsDir()) => {
  if (typeof fsPromises.statfs !== 'function') {
    if (!statfsUnsupportedWarned) {
      statfsUnsupportedWarned = true;
      console.warn('[Storage] fs.promises.statfs is unavailable; relying on STORAGE_BUDGET_MB.');
    }
    return { supported: false, ok: true, freeBytes: null, totalBytes: null, code: 'UNSUPPORTED' };
  }

  try {
    const stats = await fsPromises.statfs(uploadsDir);
    const bsize = Number(stats?.bsize);
    const bavail = Number(stats?.bavail);
    const blocks = Number(stats?.blocks);

    if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(bavail) || bavail < 0) {
      return { supported: true, ok: false, freeBytes: null, totalBytes: null, code: 'INVALID_STATFS' };
    }

    const freeBytes = Math.floor(bavail * bsize);
    const totalBytes = Number.isFinite(blocks) && blocks >= 0 ? Math.floor(blocks * bsize) : null;
    return { supported: true, ok: true, freeBytes, totalBytes, code: null };
  } catch (error) {
    if (error && typeof error.code === 'string' && UNSUPPORTED_STATFS_CODES.has(error.code)) {
      if (!statfsUnsupportedWarned) {
        statfsUnsupportedWarned = true;
        console.warn('[Storage] Filesystem does not support statfs; relying on STORAGE_BUDGET_MB.');
      }
      return { supported: false, ok: true, freeBytes: null, totalBytes: null, code: error.code };
    }

    const { code } = sanitizeErrorMeta(error);
    return { supported: true, ok: false, freeBytes: null, totalBytes: null, code };
  }
};

/**
 * Single source of truth for BOTH upload admission and `/api/health` storage
 * classification so reported status always matches actual admission behavior.
 */
export const evaluateStorageAdmission = ({
  writable = true,
  writeReason = 'ok',
  usageOk = true,
  usedBytes = 0,
  currentReservedBytes = reservedBytes,
  statfsResult,
  config
}) => {
  if (!writable && writeReason === 'unavailable') {
    return { canAdmit: false, httpStatus: 503, status: 'unavailable', capacity: 'unknown' };
  }

  if (!usageOk) {
    return { canAdmit: false, httpStatus: 503, status: 'unavailable', capacity: 'unknown' };
  }

  if (statfsResult && statfsResult.supported && !statfsResult.ok) {
    return { canAdmit: false, httpStatus: 503, status: 'unavailable', capacity: 'unknown' };
  }

  const effectiveUsed = usedBytes + currentReservedBytes;
  const exceedsBudget = effectiveUsed + config.maxUploadBytes > config.budgetBytes;
  const exceedsFreeSpace = Boolean(
    statfsResult &&
      statfsResult.supported &&
      statfsResult.ok &&
      statfsResult.freeBytes - currentReservedBytes < config.maxUploadBytes + config.minFreeBytes
  );
  const probeFull = !writable && writeReason === 'full';

  if (probeFull || exceedsBudget || exceedsFreeSpace) {
    return { canAdmit: false, httpStatus: 507, status: 'full', capacity: 'full' };
  }

  const warningThreshold = config.budgetBytes * STORAGE_WARNING_RATIO;
  const isWarning = effectiveUsed >= warningThreshold;
  return {
    canAdmit: true,
    httpStatus: 200,
    status: isWarning ? 'warning' : 'ok',
    capacity: isWarning ? 'warning' : 'ok'
  };
};

const createUploadReservation = (bytes) => {
  let released = false;
  let writerActive = false;
  let responseClosed = false;

  const doRelease = ({ retainedBytes = null, invalidate = false } = {}) => {
    if (released) return;
    released = true;
    reservedBytes = Math.max(0, reservedBytes - bytes);

    if (retainedBytes !== null) {
      recordRetainedUploadBytes(retainedBytes);
    } else if (invalidate) {
      invalidateStorageUsageCache();
    }
  };

  let pendingFinish = null;

  return {
    bytes,
    isReleased: () => released,
    isWriterActive: () => writerActive,
    beginWrite: () => {
      writerActive = true;
    },
    finishWrite: ({ retainedBytes = null, invalidate = false } = {}) => {
      writerActive = false;
      pendingFinish = { retainedBytes, invalidate };
      doRelease(pendingFinish);
    },
    onResponseClosed: () => {
      responseClosed = true;
      // Never release while Multer or controller code can still write to disk
      if (!writerActive) {
        doRelease(pendingFinish || { invalidate: true });
      }
    },
    forceCheck: () => {
      if (responseClosed && !writerActive) {
        doRelease(pendingFinish || { invalidate: true });
      }
    }
  };
};

/**
 * Express middleware mounted strictly AFTER `uploadLimiter` and BEFORE Multer.
 *
 * Performs async directory-usage / statfs inspection first, then performs the
 * final capacity check and `reservedBytes` increment synchronously with NO
 * `await` gap between them so concurrent uploads cannot exceed the budget.
 */
export const reserveUploadSpace = async (req, res, next) => {
  let config;
  try {
    config = parseStorageConfig(process.env);
  } catch {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).json({ error: 'Storage is currently unavailable.' });
  }

  const uploadsDir = getUploadsDir();
  const [usage, statfsResult] = await Promise.all([
    getUploadsUsedBytes({ uploadsDir, ttlMs: config.healthCacheTtlMs }),
    checkFilesystemFreeSpace(uploadsDir)
  ]);

  // Synchronous atomic check + reservation increment (no await gap!)
  const evaluation = evaluateStorageAdmission({
    writable: true,
    writeReason: 'ok',
    usageOk: usage.ok,
    usedBytes: usage.ok ? usage.usedBytes : 0,
    currentReservedBytes: reservedBytes,
    statfsResult,
    config
  });

  if (!evaluation.canAdmit) {
    res.setHeader('Cache-Control', 'no-store');
    if (evaluation.httpStatus === 507) {
      return res.status(507).json({
        error: 'Storage is temporarily full. Please try again later.'
      });
    }
    return res.status(503).json({
      error: 'Storage is currently unavailable. Please try again shortly.'
    });
  }

  reservedBytes += config.maxUploadBytes;
  const reservation = createUploadReservation(config.maxUploadBytes);
  req.uploadReservation = reservation;

  const handleClose = () => reservation.onResponseClosed();
  res.once('finish', handleClose);
  res.once('close', handleClose);
  req.once('aborted', handleClose);

  return next();
};
