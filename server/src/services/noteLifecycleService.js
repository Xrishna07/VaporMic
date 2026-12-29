import fs from 'fs';
import Note from '../models/Note.js';
import { resolveUploadFilePath } from '../config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  TERMINAL_STATUSES,
  isNoteExpired
} from '../config/noteLifecycle.js';
import {
  hashPlaybackToken,
  verifySessionHash
} from './playbackService.js';

/**
 * Safely delete a note's physical audio file asynchronously.
 * Treats ENOENT as already deleted so cleanup stays idempotent.
 * Never exposes filesystem paths in returned error details.
 */
export const deleteNoteFileSafely = async (storedFilePath) => {
  const absolutePath = resolveUploadFilePath(storedFilePath);

  try {
    await fs.promises.unlink(absolutePath);
    return { deleted: true, alreadyMissing: false };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { deleted: true, alreadyMissing: true };
    }
    console.error('[Cleanup] Failed to delete audio file:', err.code || err.message);
    return { deleted: false, errorCode: err.code || 'UNLINK_FAILED' };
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

  const legacyExpiryCutoff = new Date(now.getTime() - NOTE_TTL_MS);

  // 1. Attempt atomic initial transition: RESERVED -> CONSUMED
  let noteToClean = await Note.findOneAndUpdate(
    {
      _id: existingNote._id,
      customId: noteId,
      status: NOTE_STATUS.RESERVED,
      isListened: { $ne: true },
      playbackSessionHash: existingNote.playbackSessionHash,
      playbackLeaseExpiresAt: { $gt: now },
      $or: [
        { expiresAt: { $gt: now } },
        {
          expiresAt: { $exists: false },
          createdAt: { $gt: legacyExpiryCutoff }
        }
      ]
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
    { new: true }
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
 * Destroy a note by ID (manual/legacy destruction endpoint).
 *
 * NOTE: Remains unauthenticated until Phase 3 Tasks 3.1-3.2 implement sender
 * capability authorization. Do not treat Task 2.4 as securing sender auth.
 *
 * - Transitions AVAILABLE or RESERVED to DESTROYED before physical deletion so
 *   failed file deletion never leaves the note claimable or streamable.
 * - Retries cleanup on already-terminal records with cleanupPending: true.
 */
export const destroyNoteById = async ({ noteId, now = new Date() }) => {
  const existingNote = await Note.findOne({ customId: noteId });
  if (!existingNote) {
    return { ok: true, statusCode: 200, body: { success: true } };
  }

  // Validate stored file path before mutating lifecycle state
  resolveUploadFilePath(existingNote.filePath);

  let targetNote = await Note.findOneAndUpdate(
    {
      _id: existingNote._id,
      $or: [
        { status: { $in: [NOTE_STATUS.AVAILABLE, NOTE_STATUS.RESERVED] } },
        { status: { $exists: false } }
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
    { new: true }
  );

  if (!targetNote) {
    targetNote = await Note.findOne({
      _id: existingNote._id,
      status: { $in: TERMINAL_STATUSES },
      cleanupPending: true
    });
  }

  // Already deleted concurrently
  if (!targetNote) {
    return { ok: true, statusCode: 200, body: { success: true } };
  }

  const unlinkResult = await deleteNoteFileSafely(targetNote.filePath);
  if (!unlinkResult.deleted) {
    return {
      ok: false,
      statusCode: 500,
      error: 'Failed to delete audio file; note retained for retry'
    };
  }

  try {
    await deleteTerminalNoteRecord(targetNote, TERMINAL_STATUSES);
  } catch (dbError) {
    console.error('[Destroy] Failed to remove destroyed note record:', dbError.message);
    return {
      ok: false,
      statusCode: 500,
      error: 'Audio deleted; database cleanup pending retry'
    };
  }

  return { ok: true, statusCode: 200, body: { success: true } };
};
