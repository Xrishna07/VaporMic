import fs from 'fs';
import Note from '../models/Note.js';
import { resolveUploadFilePath } from '../config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  isNoteExpired
} from '../config/noteLifecycle.js';
import {
  hashCapabilityToken,
  verifySenderToken
} from './tokenService.js';
import {
  hashPlaybackToken,
  verifySessionHash
} from './playbackService.js';
import { invalidateStorageUsageCache } from './storageService.js';
import { sanitizeErrorMeta } from '../middleware/requestLogger.js';

const buildUnexpiredFilter = (now) => {
  const legacyExpiryCutoff = new Date(now.getTime() - NOTE_TTL_MS);
  return {
    $or: [
      { expiresAt: { $gt: now } },
      {
        $or: [{ expiresAt: { $exists: false } }, { expiresAt: null }],
        createdAt: { $gt: legacyExpiryCutoff }
      }
    ]
  };
};

/**
 * Safely delete a note's physical audio file asynchronously.
 * Treats ENOENT as already deleted so cleanup stays idempotent.
 * Never exposes filesystem paths in returned error details.
 */
export const deleteNoteFileSafely = async (storedFilePath) => {
  const absolutePath = resolveUploadFilePath(storedFilePath);

  try {
    await fs.promises.unlink(absolutePath);
    invalidateStorageUsageCache();
    return { deleted: true, alreadyMissing: false };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { deleted: true, alreadyMissing: true };
    }
    const meta = sanitizeErrorMeta(err);
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'cleanup_unlink_error',
        errorName: meta.name,
        errorCode: meta.code
      })
    );
    return { deleted: false, errorCode: meta.code };
  }
};

/**
 * Delete a terminal note document strictly by its immutable MongoDB _id and
 * allowed terminal status condition.
 */
export const deleteTerminalNoteRecord = async (note, allowedStatuses) => {
  const result = await Note.deleteOne({
    _id: note._id,
    status: { $in: allowedStatuses }
  });
  return result.deletedCount > 0;
};

/**
 * Complete playback for a RESERVED note owned by `rawToken`.
 *
 * - Atomically transitions RESERVED -> CONSUMED before deleting the file,
 *   setting isListened, consumedAt, cleanupPending, and clearing the lease.
 * - If physical deletion or DB deletion fails, retains the terminal CONSUMED
 *   record (never restores playback access) with cleanupPending: true.
 * - Allows cleanup-only retries by the matching original session while the
 *   note has not reached its hard 24-hour expiry (never renews playback).
 * - Returns generic 404 if the record is missing, already deleted, wrong
 *   session, expired, or not claimable for completion.
 */
export const completePlaybackNote = async ({
  noteId,
  rawToken,
  now = new Date()
}) => {
  const candidateHash = hashPlaybackToken(rawToken);
  if (!candidateHash) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  const existingNote = await Note.findOne({ customId: noteId }).select('+playbackSessionHash');
  if (!existingNote) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  if (!verifySessionHash(existingNote.playbackSessionHash, candidateHash)) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  if (isNoteExpired(existingNote, now)) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  // 1. Attempt atomic initial transition: RESERVED -> CONSUMED
  let noteToClean = await Note.findOneAndUpdate(
    {
      _id: existingNote._id,
      customId: noteId,
      status: NOTE_STATUS.RESERVED,
      isListened: { $ne: true },
      playbackSessionHash: existingNote.playbackSessionHash,
      playbackLeaseExpiresAt: { $gt: now },
      ...buildUnexpiredFilter(now)
    },
    {
      $set: {
        status: NOTE_STATUS.CONSUMED,
        isListened: true,
        consumedAt: now,
        playbackLeaseExpiresAt: null,
        cleanupPending: true
      }
    },
    { returnDocument: 'after' }
  );

  // 2. If not newly transitioned, allow cleanup-only retry for the exact owning
  //    session on a CONSUMED record with cleanupPending: true (before hard expiry).
  if (!noteToClean) {
    const latest = await Note.findOne({ _id: existingNote._id }).select('+playbackSessionHash');
    if (
      !latest ||
      isNoteExpired(latest, now) ||
      !verifySessionHash(latest.playbackSessionHash, candidateHash) ||
      latest.status !== NOTE_STATUS.CONSUMED ||
      latest.cleanupPending !== true
    ) {
      return {
        ok: false,
        statusCode: 404,
        error: 'Message expired or destroyed',
        clearCookie: false
      };
    }
    noteToClean = latest;
  }

  // 3. Delete physical file first (ENOENT treated as already deleted)
  const unlinkResult = await deleteNoteFileSafely(noteToClean.filePath);
  if (!unlinkResult.deleted) {
    // Retain terminal CONSUMED record + cookie temporarily for authorized retry.
    return {
      ok: false,
      statusCode: 500,
      error: 'Failed to delete audio file; note consumed and retained for cleanup retry',
      clearCookie: false
    };
  }

  // 4. Delete MongoDB record using immutable _id and terminal-state condition
  try {
    await deleteTerminalNoteRecord(noteToClean, [NOTE_STATUS.CONSUMED]);
  } catch (dbError) {
    console.error('[Complete] Failed to remove consumed note record:', dbError.message);
    return {
      ok: false,
      statusCode: 500,
      error: 'Audio deleted; database cleanup pending retry',
      clearCookie: false
    };
  }

  return {
    ok: true,
    statusCode: 200,
    body: {
      success: true,
      status: NOTE_STATUS.CONSUMED
    },
    clearCookie: true
  };
};

/**
 * Destroy a note by ID on behalf of its authorized sender.
 *
 * - Authenticates `rawSenderToken` against `senderTokenHash` and checks hard
 *   expiry BEFORE any path resolution, filesystem access, or state mutation.
 * - Fails closed for legacy notes missing `senderTokenHash`.
 * - Atomically transitions unlistened AVAILABLE/RESERVED notes to DESTROYED
 *   (including verified `senderTokenHash` and unexpired conditions in the query).
 * - Restricts cleanup-only retries strictly to DESTROYED records with
 *   `cleanupPending: true` owned by the sender before hard expiry.
 * - Returns generic 404 for missing, unauthorized, expired, or already-deleted
 *   notes; retains the sender cookie on recoverable cleanup failures and clears
 *   it only after full file and database deletion.
 */
export const destroyNoteById = async ({
  noteId,
  rawSenderToken,
  now = new Date()
}) => {
  const candidateHash = hashCapabilityToken(rawSenderToken);
  if (!candidateHash) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  const existingNote = await Note.findOne({ customId: noteId }).select('+senderTokenHash');
  if (
    !existingNote ||
    !verifySenderToken(existingNote, rawSenderToken) ||
    isNoteExpired(existingNote, now)
  ) {
    return {
      ok: false,
      statusCode: 404,
      error: 'Message expired or destroyed',
      clearCookie: false
    };
  }

  // Validate stored file path only AFTER sender authorization & expiry verification
  resolveUploadFilePath(existingNote.filePath);

  // 1. Atomic initial transition: AVAILABLE/RESERVED (unlistened) -> DESTROYED
  let targetNote = await Note.findOneAndUpdate(
    {
      _id: existingNote._id,
      customId: noteId,
      senderTokenHash: existingNote.senderTokenHash,
      isListened: { $ne: true },
      $and: [
        {
          $or: [
            { status: { $in: [NOTE_STATUS.AVAILABLE, NOTE_STATUS.RESERVED] } },
            { status: { $exists: false } }
          ]
        },
        buildUnexpiredFilter(now)
      ]
    },
    {
      $set: {
        status: NOTE_STATUS.DESTROYED,
        isListened: true,
        destroyedAt: now,
        playbackLeaseExpiresAt: null,
        cleanupPending: true
      }
    },
    { returnDocument: 'after' }
  );

  // 2. Cleanup-only retry strictly for DESTROYED + cleanupPending: true owned by sender before hard expiry
  if (!targetNote) {
    const latest = await Note.findOne({ _id: existingNote._id }).select('+senderTokenHash');
    if (
      !latest ||
      isNoteExpired(latest, now) ||
      !verifySenderToken(latest, rawSenderToken) ||
      latest.status !== NOTE_STATUS.DESTROYED ||
      latest.cleanupPending !== true
    ) {
      return {
        ok: false,
        statusCode: 404,
        error: 'Message expired or destroyed',
        clearCookie: false
      };
    }
    targetNote = latest;
  }

  // 3. Delete physical file first (ENOENT treated as already deleted)
  const unlinkResult = await deleteNoteFileSafely(targetNote.filePath);
  if (!unlinkResult.deleted) {
    return {
      ok: false,
      statusCode: 500,
      error: 'Failed to delete audio file; note retained for retry',
      clearCookie: false
    };
  }

  // 4. Delete MongoDB record strictly by immutable _id and DESTROYED status
  try {
    await deleteTerminalNoteRecord(targetNote, [NOTE_STATUS.DESTROYED]);
  } catch (dbError) {
    console.error('[Destroy] Failed to remove destroyed note record:', dbError.message);
    return {
      ok: false,
      statusCode: 500,
      error: 'Audio deleted; database cleanup pending retry',
      clearCookie: false
    };
  }

  return { ok: true, statusCode: 200, body: { success: true }, clearCookie: true };
};
