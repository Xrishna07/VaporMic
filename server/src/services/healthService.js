import { isDatabaseReady, getDatabaseStatus } from '../config/db.js';
import { getUploadsDir } from '../config/paths.js';
import {
  DEFAULT_HEALTH_CACHE_TTL_MS,
  checkFilesystemFreeSpace,
  evaluateStorageAdmission,
  getUploadsUsedBytes,
  onStorageCacheInvalidate,
  parseStorageConfig,
  runStorageWriteProbe
} from './storageService.js';

let cachedStorageHealth = null;
let cachedStorageHealthAtMs = 0;
let activeHealthPromise = null;

export const invalidateHealthCache = () => {
  cachedStorageHealth = null;
  cachedStorageHealthAtMs = 0;
};

// Automatically clear health snapshot whenever storage accounting changes
onStorageCacheInvalidate(invalidateHealthCache);

export const resetHealthServiceState = () => {
  cachedStorageHealth = null;
  cachedStorageHealthAtMs = 0;
  activeHealthPromise = null;
};

/**
 * Retrieve a cached, coalesced storage health snapshot without exposing paths,
 * exact byte counts, disk sizes, or raw error details.
 */
export const getCachedStorageHealth = async ({
  env = process.env,
  uploadsDir = getUploadsDir(),
  forceRefresh = false
} = {}) => {
  let config;
  try {
    config = parseStorageConfig(env);
  } catch {
    return {
      status: 'unavailable',
      writable: false,
      capacity: 'unknown'
    };
  }

  const ttlMs =
    typeof config.healthCacheTtlMs === 'number'
      ? config.healthCacheTtlMs
      : DEFAULT_HEALTH_CACHE_TTL_MS;
  const nowMs = Date.now();

  if (
    !forceRefresh &&
    cachedStorageHealth &&
    ttlMs > 0 &&
    nowMs - cachedStorageHealthAtMs < ttlMs
  ) {
    return cachedStorageHealth;
  }

  if (activeHealthPromise) {
    return activeHealthPromise;
  }

  const probePromise = (async () => {
    const [probe, usage, statfsResult] = await Promise.all([
      runStorageWriteProbe(uploadsDir),
      getUploadsUsedBytes({ uploadsDir, ttlMs, forceRefresh }),
      checkFilesystemFreeSpace(uploadsDir)
    ]);

    const evaluation = evaluateStorageAdmission({
      writable: probe.writable,
      writeReason: probe.reason,
      usageOk: usage.ok,
      usedBytes: usage.ok ? usage.usedBytes : 0,
      statfsResult,
      config
    });

    const snapshot = {
      status: evaluation.status,
      writable: probe.writable,
      capacity: evaluation.capacity
    };

    cachedStorageHealth = snapshot;
    cachedStorageHealthAtMs = Date.now();
    return snapshot;
  })();

  activeHealthPromise = probePromise;
  try {
    return await probePromise;
  } finally {
    if (activeHealthPromise === probePromise) {
      activeHealthPromise = null;
    }
  }
};

/**
 * Compute the safe public health report for GET /api/health.
 *
 * HTTP status semantics:
 * - 503 unavailable: database disconnected OR storage genuinely unavailable/unwritable
 * - 200 degraded: database connected & storage writable, but capacity limits reject new uploads
 * - 200 ok: database connected & storage healthy (or capacity warning)
 */
export const getHealthReport = async ({
  env = process.env,
  uploadsDir = getUploadsDir(),
  forceRefresh = false
} = {}) => {
  const dbReady = isDatabaseReady();
  const database = getDatabaseStatus();
  const storage = await getCachedStorageHealth({ env, uploadsDir, forceRefresh });

  let httpStatus = 200;
  let status = 'ok';

  if (!dbReady || storage.status === 'unavailable') {
    httpStatus = 503;
    status = 'unavailable';
  } else if (storage.status === 'full') {
    httpStatus = 200;
    status = 'degraded';
  }

  return {
    httpStatus,
    body: {
      status,
      app: 'VaporMic API',
      database,
      storage,
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    }
  };
};
