import fs from 'fs/promises';
import path from 'path';
import mongoose from 'mongoose';
import Note from '../models/Note.js';
import { isDatabaseReady } from '../config/db.js';
import {
  getUploadsDir,
  resolveUploadFilePath,
  normalizeUploadFileName,
  isActiveUpload
} from '../config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  TERMINAL_STATUSES
} from '../config/noteLifecycle.js';
import {
  deleteNoteFileSafely,
  deleteTerminalNoteRecord
} from './noteLifecycleService.js';
import { invalidateStorageUsageCache } from './storageService.js';
import { sanitizeErrorMeta } from '../middleware/requestLogger.js';

export const DEFAULT_EXPIRY_INTERVAL_MS = 60 * 1000; // 60 seconds
export const DEFAULT_EXPIRY_BATCH_SIZE = 50;
export const DEFAULT_ORPHAN_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_ORPHAN_GRACE_PERIOD_MS = 60 * 60 * 1000; // 1 hour

let activeSweepPromise = null;
let activeExpiryTimer = null;
let activeOrphanPromise = null;
let activeOrphanTimer = null;
let lastExpiryWorkerStatus = null;
let lastOrphanWorkerStatus = null;

export const getCleanupWorkerStatus = () => ({
  expiry: lastExpiryWorkerStatus,
  orphanRecovery: lastOrphanWorkerStatus
});

/**
 * Check if a MongoDB index is a single-field TTL index on `createdAt`.
 */
const isLegacyCreatedAtTtlIndex = (indexDef) => {
  if (!indexDef || !indexDef.key) return false;
  const keys = Object.keys(indexDef.key);
  return (
    keys.length === 1 &&
    indexDef.key.createdAt === 1 &&
    indexDef.expireAfterSeconds !== undefined
  );
};

/**
 * Safely migrate any legacy MongoDB TTL index on `notes.createdAt` to the
 * normal non-TTL schema index without deleting documents or unrelated indexes.
 *
 * - Handles fresh databases where the `notes` collection does not exist yet.
 * - Idempotent across repeated startups.
 * - Does not use destructive `syncIndexes()`.
 * - Rethrows unexpected errors so server startup fails rather than running
 *   with the old TTL index still active.
 */
export const migrateLegacyCreatedAtTtlIndex = async () => {
  const db = mongoose.connection?.db;
  if (!db) {
    throw new Error('Database connection is not ready for TTL index migration');
  }

  const collectionName = Note.collection.name;
  const droppedIndexes = [];

  const existingCollections = await db
    .listCollections({ name: collectionName }, { nameOnly: true })
    .toArray();

  if (existingCollections.length > 0) {
    let indexes = [];
    try {
      indexes = await Note.collection.indexes();
    } catch (error) {
      if (error.code !== 26 && error.codeName !== 'NamespaceNotFound') {
        throw error;
      }
    }

    for (const indexDef of indexes) {
      if (!isLegacyCreatedAtTtlIndex(indexDef)) continue;

      try {
        await Note.collection.dropIndex(indexDef.name);
        droppedIndexes.push(indexDef.name);
        console.log(
          `[Migration] Dropped legacy TTL index "${indexDef.name}" from ${collectionName}`
        );
      } catch (error) {
        if (error.code !== 27 && error.codeName !== 'IndexNotFound') {
          throw error;
        }
      }
    }
  }

  // Ensure schema indexes (including non-TTL createdAt_1) exist without dropping unrelated indexes
  await Note.createIndexes();

  return {
    migrated: droppedIndexes.length > 0,
    droppedIndexes
  };
};

const buildLegacyExpiryUpdate = (extraFields = {}) => [
  {
    $set: {
      ...extraFields,
      expiresAt: {
        $ifNull: ['$expiresAt', { $add: ['$createdAt', NOTE_TTL_MS] }]
      }
    }
  }
];

const recordCleanupAttemptFailure = async (noteId, attemptTime) => {
  try {
    await Note.updateOne(
      {
        _id: noteId,
        status: { $in: TERMINAL_STATUSES }
      },
      {
        $set: {
          cleanupLastAttemptAt: attemptTime
        }
      }
    );
  } catch (error) {
    const meta = sanitizeErrorMeta(error);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'expiry_attempt_update_error',
        errorName: meta.name,
        errorCode: meta.code
      })
    );
  }
};

const buildNonTerminalOrLegacyStatusFilter = () => ({
  $or: [
    { status: { $in: [NOTE_STATUS.AVAILABLE, NOTE_STATUS.RESERVED] } },
    { status: { $exists: false } }
  ]
});

const buildHardExpiredFilter = (now, legacyExpiryCutoff) => ({
  $or: [
    { expiresAt: { $lte: now } },
    {
      $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }],
      createdAt: { $lte: legacyExpiryCutoff }
    }
  ]
});

/**
 * Atomically claim an eligible note for terminal transition / cleanup retry.
 * Returns `{ note, action }` or `null` if another operation won the race.
 */
const transitionOrSelectForCleanup = async (candidate, now, legacyExpiryCutoff) => {
  // 1. Terminal record waiting on failed/interrupted cleanup (no expiresAt cap)
  if (
    TERMINAL_STATUSES.includes(candidate.status) &&
    candidate.cleanupPending === true
  ) {
    const terminalNote = await Note.findOne({
      _id: candidate._id,
      status: { $in: TERMINAL_STATUSES },
      cleanupPending: true
    });
    return terminalNote ? { note: terminalNote, action: 'retried' } : null;
  }

  // 2. Legacy record marked listened without lifecycle status
  if (candidate.status === undefined && candidate.isListened === true) {
    const migrated = await Note.findOneAndUpdate(
      {
        _id: candidate._id,
        status: { $exists: false },
        isListened: true
      },
      buildLegacyExpiryUpdate({
        status: NOTE_STATUS.CONSUMED,
        isListened: true,
        consumedAt: now,
        playbackLeaseExpiresAt: null,
        cleanupPending: true
      }),
      { returnDocument: 'after', updatePipeline: true }
    );
    return migrated ? { note: migrated, action: 'retried' } : null;
  }

  // 3. Hard-expired AVAILABLE, RESERVED, or legacy record (always expires even if lease is active)
  const hardExpired = await Note.findOneAndUpdate(
    {
      _id: candidate._id,
      $and: [
        buildNonTerminalOrLegacyStatusFilter(),
        buildHardExpiredFilter(now, legacyExpiryCutoff)
      ]
    },
    buildLegacyExpiryUpdate({
      status: NOTE_STATUS.EXPIRED,
      isListened: true,
      playbackLeaseExpiresAt: null,
      cleanupPending: true
    }),
    { returnDocument: 'after', updatePipeline: true }
  );
  if (hardExpired) {
    return { note: hardExpired, action: 'expired' };
  }

  // 4. Abandoned RESERVED session whose inactivity lease has expired
  if (candidate.status === NOTE_STATUS.RESERVED) {
    const abandoned = await Note.findOneAndUpdate(
      {
        _id: candidate._id,
        status: NOTE_STATUS.RESERVED,
        playbackLeaseExpiresAt: { $ne: null, $lte: now }
      },
      buildLegacyExpiryUpdate({
        status: NOTE_STATUS.EXPIRED,
        isListened: true,
        playbackLeaseExpiresAt: null,
        cleanupPending: true
      }),
      { returnDocument: 'after', updatePipeline: true }
    );
    if (abandoned) {
      return { note: abandoned, action: 'abandoned' };
    }
  }

  return null;
};

/**
 * Execute one bounded, strictly database-driven expiry and cleanup sweep.
 *
 * - Prevents overlapping runs using `activeSweepPromise`.
 * - Isolates errors per note so a single failure never aborts the sweep.
 * - Moves failed records behind unattempted records via `cleanupLastAttemptAt`
 *   so persistently failing files cannot starve other eligible notes.
 * - Deletes physical files only after confirming terminal database state.
 */
export const runExpirySweep = async ({
  now = new Date(),
  batchSize = DEFAULT_EXPIRY_BATCH_SIZE
} = {}) => {
  if (activeSweepPromise) {
    return {
      skipped: true,
      scanned: 0,
      expired: 0,
      abandoned: 0,
      retried: 0,
      deleted: 0,
      failed: 0
    };
  }

  const sweepPromise = (async () => {
    const summary = {
      skipped: false,
      scanned: 0,
      expired: 0,
      abandoned: 0,
      retried: 0,
      deleted: 0,
      failed: 0
    };

    const effectiveBatchSize =
      Number.isInteger(batchSize) && batchSize > 0
        ? batchSize
        : DEFAULT_EXPIRY_BATCH_SIZE;
    const legacyExpiryCutoff = new Date(now.getTime() - NOTE_TTL_MS);

    const eligibleFilter = {
      $or: [
        {
          status: { $in: TERMINAL_STATUSES },
          cleanupPending: true
        },
        {
          status: { $exists: false },
          isListened: true
        },
        {
          $and: [
            buildNonTerminalOrLegacyStatusFilter(),
            buildHardExpiredFilter(now, legacyExpiryCutoff)
          ]
        },
        {
          status: NOTE_STATUS.RESERVED,
          playbackLeaseExpiresAt: { $ne: null, $lte: now }
        }
      ]
    };

    // Use .lean() so Mongoose schema defaults do not mask legacy documents missing `status`
    const candidates = await Note.find(eligibleFilter)
      .sort({ cleanupLastAttemptAt: 1, expiresAt: 1, createdAt: 1 })
      .limit(effectiveBatchSize)
      .lean();

    summary.scanned = candidates.length;

    for (const candidate of candidates) {
      let targetNote = null;
      try {
        const transition = await transitionOrSelectForCleanup(
          candidate,
          now,
          legacyExpiryCutoff
        );

        if (!transition) {
          continue;
        }

        targetNote = transition.note;
        summary[transition.action] += 1;

        const unlinkResult = await deleteNoteFileSafely(targetNote.filePath);
        if (!unlinkResult.deleted) {
          await recordCleanupAttemptFailure(targetNote._id, now);
          summary.failed += 1;
          continue;
        }

        await deleteTerminalNoteRecord(targetNote, TERMINAL_STATUSES);
        summary.deleted += 1;
      } catch (error) {
        const meta = sanitizeErrorMeta(error);
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'expiry_note_cleanup_error',
            errorName: meta.name,
            errorCode: meta.code
          })
        );
        if (targetNote?._id) {
          await recordCleanupAttemptFailure(targetNote._id, now);
        }
        summary.failed += 1;
      }
    }

    lastExpiryWorkerStatus = {
      lastRunAt: new Date().toISOString(),
      status: summary.failed > 0 ? 'partial_failure' : 'ok',
      summary: { ...summary }
    };
    if (summary.deleted > 0 || summary.failed > 0 || summary.expired > 0) {
      console.log(
        JSON.stringify({
          level: summary.failed > 0 ? 'warn' : 'info',
          event: 'expiry_sweep',
          ...summary
        })
      );
    }

    return summary;
  })();

  activeSweepPromise = sweepPromise;
  try {
    return await sweepPromise;
  } finally {
    if (activeSweepPromise === sweepPromise) {
      activeSweepPromise = null;
    }
  }
};

/**
 * Start the background expiry worker with an immediate startup sweep.
 */
export const startExpiryWorker = ({
  intervalMs = DEFAULT_EXPIRY_INTERVAL_MS,
  batchSize = DEFAULT_EXPIRY_BATCH_SIZE
} = {}) => {
  if (activeExpiryTimer) {
    clearInterval(activeExpiryTimer);
    activeExpiryTimer = null;
  }

  const triggerSweep = () => {
    runExpirySweep({ batchSize }).catch((error) => {
      const meta = sanitizeErrorMeta(error);
      lastExpiryWorkerStatus = {
        lastRunAt: new Date().toISOString(),
        status: 'error',
        errorCode: meta.code
      };
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'expiry_sweep_error',
          errorName: meta.name,
          errorCode: meta.code
        })
      );
    });
  };

  triggerSweep();

  const timer = setInterval(triggerSweep, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  activeExpiryTimer = timer;
  return timer;
};

/**
 * Stop the expiry worker interval and wait for any in-flight sweep to finish
 * before MongoDB is disconnected.
 */
export const stopExpiryWorker = async (timer = activeExpiryTimer) => {
  if (timer) {
    clearInterval(timer);
    if (timer === activeExpiryTimer) {
      activeExpiryTimer = null;
    }
  }

  if (activeSweepPromise) {
    await activeSweepPromise.catch((error) => {
      console.error('[Expiry] Error while awaiting in-flight sweep:', error.message);
    });
  }
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Conservatively extract a filename candidate from a malformed stored path
 * so orphan recovery never deletes a potentially referenced file.
 * Returns null if the value cannot safely identify any filename.
 */
const extractConservativeFileName = (storedFilePath) => {
  if (typeof storedFilePath !== 'string') {
    return null;
  }
  const trimmed = storedFilePath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) {
    return null;
  }

  const segments = trimmed
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.');

  if (segments.length === 0) {
    return null;
  }

  const last = segments[segments.length - 1];
  if (last === '..') {
    return null;
  }

  // Strip Windows alternate data stream suffixes if present (e.g., "note.webm:ads")
  const streamSepIdx = last.indexOf(':');
  const candidate = streamSepIdx > 0 ? last.slice(0, streamSepIdx) : last;
  if (!candidate || candidate === '.' || candidate === '..') {
    return null;
  }

  return candidate;
};

/**
 * Build the normalized set of basenames referenced by every MongoDB note
 * document (regardless of lifecycle status).
 * Returns `{ referencedFiles, unresolvableCount }`. If any malformed DB path
 * yields no extractable filename, `unresolvableCount > 0` signals the caller
 * to abort deletions conservatively.
 */
const buildReferencedFilesSet = (notes, caseInsensitive) => {
  const referencedFiles = new Set();
  let unresolvableCount = 0;

  for (const note of notes) {
    const rawPath = note?.filePath;
    try {
      const resolved = resolveUploadFilePath(rawPath);
      referencedFiles.add(
        normalizeUploadFileName(path.basename(resolved), caseInsensitive)
      );
    } catch {
      console.warn('[Orphan Recovery] Encountered malformed stored filePath in database record.');
      const conservativeName = extractConservativeFileName(rawPath);
      if (conservativeName) {
        referencedFiles.add(
          normalizeUploadFileName(conservativeName, caseInsensitive)
        );
      } else {
        unresolvableCount += 1;
      }
    }
  }

  return { referencedFiles, unresolvableCount };
};

/**
 * Targeted MongoDB reference recheck immediately prior to deleting an old
 * unreferenced file candidate, using the same platform-specific case rule
 * and covering canonical + legacy relative path formats.
 */
const hasDatabaseReferenceForFile = async (fileName, caseInsensitive) => {
  const escaped = escapeRegExp(fileName);
  const flags = caseInsensitive ? 'i' : '';
  const pattern = new RegExp(`^(?:uploads[\\\\/])?${escaped}$`, flags);
  const match = await Note.findOne(
    { filePath: { $regex: pattern } },
    { _id: 1 }
  ).lean();
  return Boolean(match);
};

/**
 * Execute one database-aware orphan-file recovery sweep against the canonical
 * uploads directory.
 *
 * - Aborts without deleting if MongoDB is disconnected, the reference query
 *   fails, or a malformed DB record cannot be conservatively mapped.
 * - Preserves every file referenced by any DB record (all lifecycle statuses),
 *   active in-process uploads, `.gitkeep`, directories, symlinks, and files
 *   younger than `gracePeriodMs`.
 * - Rechecks DB readiness, active-upload state, DB references, and `lstat` age
 *   immediately before unlinking.
 * - Isolates per-file filesystem errors and treats `ENOENT` as benign.
 * - Prevents overlapping runs via `activeOrphanPromise`.
 */
export const runOrphanRecovery = async ({
  now = new Date(),
  gracePeriodMs = DEFAULT_ORPHAN_GRACE_PERIOD_MS,
  caseInsensitive = process.platform === 'win32'
} = {}) => {
  if (activeOrphanPromise) {
    return {
      skipped: true,
      reason: 'overlap',
      scanned: 0,
      preserved: 0,
      deleted: 0,
      failed: 0
    };
  }

  const recoveryPromise = (async () => {
    const summary = {
      skipped: false,
      reason: null,
      scanned: 0,
      preserved: 0,
      deleted: 0,
      failed: 0
    };

    if (!isDatabaseReady()) {
      summary.skipped = true;
      summary.reason = 'db_unavailable';
      return summary;
    }

    let notes;
    try {
      notes = await Note.find({}, { filePath: 1, _id: 0 }).lean();
    } catch (error) {
      console.error('[Orphan Recovery] Failed to query DB references:', error.message);
      summary.skipped = true;
      summary.reason = 'db_error';
      return summary;
    }

    const { referencedFiles, unresolvableCount } = buildReferencedFilesSet(
      notes,
      caseInsensitive
    );

    if (unresolvableCount > 0) {
      console.warn(
        `[Orphan Recovery] Skipping deletions due to ${unresolvableCount} unresolvable DB path(s).`
      );
      summary.skipped = true;
      summary.reason = 'unresolvable_reference';
      return summary;
    }

    const uploadsDir = getUploadsDir();
    let entries;
    try {
      entries = await fs.readdir(uploadsDir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') {
        return summary;
      }
      console.error('[Orphan Recovery] Failed to read uploads directory:', error.code || error.message);
      summary.skipped = true;
      summary.reason = 'fs_error';
      return summary;
    }

    const effectiveGraceMs =
      typeof gracePeriodMs === 'number' && Number.isFinite(gracePeriodMs) && gracePeriodMs >= 0
        ? gracePeriodMs
        : DEFAULT_ORPHAN_GRACE_PERIOD_MS;
    const nowMs = now.getTime();

    for (const entry of entries) {
      if (entry.name === '.gitkeep' || !entry.isFile() || entry.isSymbolicLink()) {
        continue;
      }

      summary.scanned += 1;

      try {
        const filePath = resolveUploadFilePath(entry.name);
        const normalizedName = normalizeUploadFileName(entry.name, caseInsensitive);

        if (
          referencedFiles.has(normalizedName) ||
          isActiveUpload(entry.name, caseInsensitive)
        ) {
          summary.preserved += 1;
          continue;
        }

        let stats;
        try {
          stats = await fs.lstat(filePath);
        } catch (lstatError) {
          if (lstatError.code === 'ENOENT') continue;
          throw lstatError;
        }

        if (!stats.isFile() || stats.isSymbolicLink()) {
          summary.preserved += 1;
          continue;
        }

        if (nowMs - stats.mtimeMs <= effectiveGraceMs) {
          summary.preserved += 1;
          continue;
        }

        // Recheck DB readiness, active-upload tracking, and DB references right before unlinking
        if (!isDatabaseReady()) {
          summary.skipped = true;
          summary.reason = 'db_unavailable';
          return summary;
        }

        if (isActiveUpload(entry.name, caseInsensitive)) {
          summary.preserved += 1;
          continue;
        }

        let stillReferenced;
        try {
          stillReferenced = await hasDatabaseReferenceForFile(entry.name, caseInsensitive);
        } catch (recheckError) {
          console.error(
            '[Orphan Recovery] Targeted DB recheck failed; preserving file:',
            recheckError.message
          );
          summary.failed += 1;
          continue;
        }

        if (stillReferenced) {
          summary.preserved += 1;
          continue;
        }

        // Final lstat guard immediately prior to unlink
        let finalStats;
        try {
          finalStats = await fs.lstat(filePath);
        } catch (finalStatError) {
          if (finalStatError.code === 'ENOENT') continue;
          throw finalStatError;
        }

        if (
          !finalStats.isFile() ||
          finalStats.isSymbolicLink() ||
          nowMs - finalStats.mtimeMs <= effectiveGraceMs
        ) {
          summary.preserved += 1;
          continue;
        }

        try {
          await fs.unlink(filePath);
          invalidateStorageUsageCache();
          summary.deleted += 1;
        } catch (unlinkError) {
          if (unlinkError.code === 'ENOENT') continue;
          throw unlinkError;
        }
      } catch (fileError) {
        const meta = sanitizeErrorMeta(fileError);
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'orphan_file_error',
            errorName: meta.name,
            errorCode: meta.code
          })
        );
        summary.failed += 1;
      }
    }

    lastOrphanWorkerStatus = {
      lastRunAt: new Date().toISOString(),
      status: summary.failed > 0 ? 'partial_failure' : 'ok',
      summary: { ...summary }
    };
    if (summary.deleted > 0 || summary.failed > 0) {
      console.log(
        JSON.stringify({
          level: summary.failed > 0 ? 'warn' : 'info',
          event: 'orphan_recovery',
          ...summary
        })
      );
    }

    return summary;
  })();

  activeOrphanPromise = recoveryPromise;
  try {
    return await recoveryPromise;
  } finally {
    if (activeOrphanPromise === recoveryPromise) {
      activeOrphanPromise = null;
    }
  }
};

/**
 * Start the background orphan-file recovery worker with an immediate startup sweep.
 */
export const startOrphanRecoveryWorker = ({
  intervalMs = DEFAULT_ORPHAN_INTERVAL_MS,
  gracePeriodMs = DEFAULT_ORPHAN_GRACE_PERIOD_MS
} = {}) => {
  if (activeOrphanTimer) {
    clearInterval(activeOrphanTimer);
    activeOrphanTimer = null;
  }

  const triggerRecovery = () => {
    runOrphanRecovery({ gracePeriodMs }).catch((error) => {
      const meta = sanitizeErrorMeta(error);
      lastOrphanWorkerStatus = {
        lastRunAt: new Date().toISOString(),
        status: 'error',
        errorCode: meta.code
      };
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'orphan_sweep_error',
          errorName: meta.name,
          errorCode: meta.code
        })
      );
    });
  };

  triggerRecovery();

  const timer = setInterval(triggerRecovery, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  activeOrphanTimer = timer;
  return timer;
};

/**
 * Stop the orphan recovery interval and wait for any in-flight run to finish
 * before MongoDB is disconnected.
 */
export const stopOrphanRecoveryWorker = async (timer = activeOrphanTimer) => {
  if (timer) {
    clearInterval(timer);
    if (timer === activeOrphanTimer) {
      activeOrphanTimer = null;
    }
  }

  if (activeOrphanPromise) {
    await activeOrphanPromise.catch((error) => {
      console.error('[Orphan Recovery] Error while awaiting in-flight sweep:', error.message);
    });
  }
};
