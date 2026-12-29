import path from 'path';
import fs from 'fs';
import { nanoid } from 'nanoid';
import Note from '../models/Note.js';
import { resolveUploadFilePath } from '../config/paths.js';
import {
  MAX_DURATION_SECONDS,
  getSupportedAudioFormat,
  getContentTypeForNote,
  validateUploadedAudioFile,
  SUPPORTED_CONTENT_TYPES
} from '../config/audioFormats.js';
import {
  NOTE_STATUS,
  computeNoteExpiresAt,
  getEffectiveNoteStatus,
  getEffectiveExpiresAt,
  isNoteUnavailable
} from '../config/noteLifecycle.js';
import {
  generateCapabilityToken,
  hashCapabilityToken,
  extractSenderToken,
  buildSenderCookie,
  buildClearSenderCookie
} from '../services/tokenService.js';
import {
  isValidNoteId,
  extractPlaybackToken,
  buildPlaybackCookie,
  buildClearPlaybackCookie,
  verifyPlaybackSession,
  renewActivePlaybackLease,
  claimNoteForPlayback
} from '../services/playbackService.js';
import {
  completePlaybackNote,
  destroyNoteById
} from '../services/noteLifecycleService.js';

const safeCleanupUploadedFile = (filePath) => {
  if (!filePath) return;
  try {
    fs.unlinkSync(filePath);
  } catch (unlinkError) {
    if (unlinkError.code !== 'ENOENT') {
      console.error(
        '[Upload Cleanup] Failed to remove uploaded file:',
        unlinkError.code || unlinkError.message
      );
    }
  }
};

/**
 * Strictly parse an HTTP byte Range header against a known file size.
 * Supports closed (bytes=0-4), open-ended (bytes=5-), and suffix (bytes=-5)
 * ranges, clamping oversized valid end offsets to fileSize - 1.
 * Returns { start, end } or null if malformed/unsatisfiable.
 */
export const parseByteRange = (rangeHeader, fileSize) => {
  if (
    typeof rangeHeader !== 'string' ||
    !Number.isSafeInteger(fileSize) ||
    fileSize <= 0
  ) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
  if (!match) {
    return null;
  }

  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    return null;
  }

  // Suffix range: bytes=-N (last N bytes)
  if (startStr === '') {
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return null;
    }
    return {
      start: Math.max(0, fileSize - suffixLength),
      end: fileSize - 1
    };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= fileSize) {
    return null;
  }

  // Open-ended range: bytes=M-
  if (endStr === '') {
    return { start, end: fileSize - 1 };
  }

  // Closed range: bytes=M-N
  const requestedEnd = Number(endStr);
  if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return null;
  }

  return {
    start,
    end: Math.min(requestedEnd, fileSize - 1)
  };
};

/**
 * Safely stream an audio file to the HTTP response with immediate error
 * handling, deferred header writes (on open), and disconnect cleanup.
 */
const pipeAudioStream = ({ absolutePath, rangeOptions, statusCode, headers, res }) => {
  const fileStream = rangeOptions
    ? fs.createReadStream(absolutePath, rangeOptions)
    : fs.createReadStream(absolutePath);

  let streamClosed = false;
  let errorHandled = false;

  const destroyStream = () => {
    if (!streamClosed) {
      streamClosed = true;
      fileStream.destroy();
    }
  };

  fileStream.on('error', (error) => {
    destroyStream();
    if (errorHandled) return;
    errorHandled = true;

    console.error('[Stream] Audio file stream error:', error.code || error.message);

    if (!res.headersSent) {
      if (error.code === 'ENOENT') {
        res.status(404).json({ error: 'Message expired or destroyed' });
      } else {
        res.status(500).json({ error: 'Failed to stream audio' });
      }
    } else if (!res.writableEnded) {
      res.destroy(error);
    }
  });

  // Destroy unfinished file streams when the client disconnects early
  res.once('close', () => {
    if (!res.writableEnded) {
      destroyStream();
    }
  });

  fileStream.once('open', () => {
    if (res.writableEnded || res.destroyed) {
      destroyStream();
      return;
    }
    res.writeHead(statusCode, headers);
    fileStream.pipe(res);
  });

  return fileStream;
};

/**
 * @route   POST /api/notes
 * @desc    Upload an ephemeral audio note
 */
export const createNote = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Audio file is required' });
    }

    const format = req.file.audioFormat || getSupportedAudioFormat(req.file.mimetype);
    if (!format) {
      safeCleanupUploadedFile(req.file.path);
      return res.status(415).json({
        error: `Unsupported audio format. Allowed formats: ${SUPPORTED_CONTENT_TYPES.join(', ')}`
      });
    }

    if (req.file.size === 0) {
      safeCleanupUploadedFile(req.file.path);
      return res.status(400).json({ error: 'Audio file cannot be empty' });
    }

    const customId = nanoid(10);
    // Relative path to uploaded file in uploads/
    const relativeFilePath = path.join('uploads', req.file.filename);
    const rawDuration = Number(req.body.duration);
    if (Number.isFinite(rawDuration) && rawDuration > MAX_DURATION_SECONDS) {
      safeCleanupUploadedFile(req.file.path);
      return res.status(400).json({
        error: `Recording exceeds maximum allowed duration of ${MAX_DURATION_SECONDS} seconds`
      });
    }
    const duration = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : 0;

    // Validate bounded leading container header against declared MIME type.
    // Unexpected filesystem errors propagate to the outer catch (500), distinct from 415.
    const headerValidation = await validateUploadedAudioFile(
      req.file.path,
      format.contentType
    );
    if (!headerValidation.valid) {
      safeCleanupUploadedFile(req.file.path);
      return res.status(415).json({
        error: 'Uploaded file content does not match a supported audio format'
      });
    }

    const createdAt = new Date();
    const expiresAt = computeNoteExpiresAt(createdAt);
    const senderToken = generateCapabilityToken();
    const senderTokenHash = hashCapabilityToken(senderToken);

    const newNote = new Note({
      customId,
      filePath: relativeFilePath,
      contentType: format.contentType,
      duration,
      status: NOTE_STATUS.AVAILABLE,
      isListened: false,
      senderTokenHash,
      createdAt,
      expiresAt
    });

    await newNote.save();

    // Deliver the raw sender capability exclusively via an HttpOnly note-scoped cookie
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Set-Cookie',
      buildSenderCookie({
        noteId: customId,
        token: senderToken,
        expiresAt,
        now: createdAt
      })
    );

    return res.status(201).json({
      success: true,
      id: customId,
      url: `/listen/${customId}`
    });
  } catch (error) {
    console.error('Error creating note:', error);
    // Clean up uploaded file if DB save fails
    if (req.file) {
      safeCleanupUploadedFile(req.file.path);
    }
    return res.status(500).json({ error: 'Server error while creating voice note' });
  } finally {
    if (req.file && typeof req.file.releaseUploadTracking === 'function') {
      req.file.releaseUploadTracking();
    }
  }
};

/**
 * @route   POST /api/notes/:id/claim
 * @desc    Atomically claim an AVAILABLE note for playback (First Listener Wins),
 *          or allow the original owning session to renew an active lease.
 */
export const claimNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidNoteId(id)) {
      return res.status(400).json({ error: 'Invalid note ID' });
    }

    const existingToken = extractPlaybackToken(req);
    const now = new Date();
    const result = await claimNoteForPlayback({
      noteId: id,
      existingToken,
      now
    });

    if (!result.claimed) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const { note, token } = result;
    const absolutePath = resolveUploadFilePath(note.filePath);

    if (!fs.existsSync(absolutePath)) {
      // Do not issue playback credentials for a note whose audio file is missing
      await Note.deleteOne({ customId: id });
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    res.setHeader(
      'Set-Cookie',
      buildPlaybackCookie({
        noteId: note.customId,
        token,
        leaseExpiresAt: note.playbackLeaseExpiresAt,
        now
      })
    );

    return res.status(200).json({
      success: true,
      note: {
        id: note.customId,
        duration: note.duration,
        contentType: getContentTypeForNote(note),
        status: getEffectiveNoteStatus(note),
        expiresAt: getEffectiveExpiresAt(note),
        playbackLeaseExpiresAt: note.playbackLeaseExpiresAt
      }
    });
  } catch (error) {
    console.error('[Claim] Error claiming note:', error);
    return res.status(500).json({ error: 'Server error while claiming note' });
  }
};

/**
 * @route   GET /api/notes/:id
 * @desc    Fetch note metadata; checks expiration / listen state
 */
export const getNote = async (req, res) => {
  try {
    const { id } = req.params;
    const note = await Note.findOne({ customId: id });

    if (!note || isNoteUnavailable(note)) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    // Verify file still exists on disk
    const absolutePath = resolveUploadFilePath(note.filePath);
    if (!fs.existsSync(absolutePath)) {
      // Auto-cleanup stale DB record if file missing
      await Note.deleteOne({ customId: id });
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    return res.status(200).json({
      success: true,
      note: {
        id: note.customId,
        duration: note.duration,
        contentType: getContentTypeForNote(note),
        status: getEffectiveNoteStatus(note),
        createdAt: note.createdAt,
        expiresAt: getEffectiveExpiresAt(note),
        isListened: note.isListened
      }
    });
  } catch (error) {
    console.error('Error fetching note:', error);
    return res.status(500).json({ error: 'Server error while checking note' });
  }
};

/**
 * @route   GET /api/notes/:id/stream
 * @desc    Stream the raw audio file from disk (requires active claimed session)
 */
export const streamNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidNoteId(id)) {
      return res.status(400).json({ error: 'Invalid note ID' });
    }

    const note = await Note.findOne({ customId: id }).select('+playbackSessionHash');
    const rawToken = extractPlaybackToken(req);
    const now = new Date();

    // Critical security ordering: authorize session AND atomically renew lease
    // before touching the filesystem, checking content type, or parsing Range headers.
    if (!note || isNoteUnavailable(note, now) || !verifyPlaybackSession(note, rawToken, now)) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const renewedNote = await renewActivePlaybackLease({
      noteId: id,
      existingNote: note,
      rawToken,
      now
    });

    if (!renewedNote) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const absolutePath = resolveUploadFilePath(renewedNote.filePath);

    if (!fs.existsSync(absolutePath)) {
      await Note.deleteOne({ customId: id });
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const contentType = getContentTypeForNote(renewedNote);
    if (!contentType) {
      return res.status(415).json({ error: 'Unsupported audio format' });
    }

    // Refresh cookie Max-Age using the original token (never rotated)
    res.setHeader(
      'Set-Cookie',
      buildPlaybackCookie({
        noteId: renewedNote.customId,
        token: rawToken,
        leaseExpiresAt: renewedNote.playbackLeaseExpiresAt,
        now
      })
    );

    const stat = fs.statSync(absolutePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    if (range) {
      const parsedRange = parseByteRange(range, fileSize);
      if (!parsedRange) {
        res.set({
          'Content-Range': `bytes */${fileSize}`,
          'Accept-Ranges': 'bytes'
        });
        return res.status(416).json({ error: 'Requested range not satisfiable' });
      }

      const { start, end } = parsedRange;
      const chunkSize = end - start + 1;

      pipeAudioStream({
        absolutePath,
        rangeOptions: { start, end },
        statusCode: 206,
        headers: {
          'Content-Range': `bytes ${start}-${end}/${fileSize}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Type': contentType,
          'Cache-Control': 'private, no-store'
        },
        res
      });
    } else {
      pipeAudioStream({
        absolutePath,
        statusCode: 200,
        headers: {
          'Content-Length': fileSize,
          'Accept-Ranges': 'bytes',
          'Content-Type': contentType,
          'Cache-Control': 'private, no-store'
        },
        res
      });
    }
  } catch (error) {
    console.error('Error streaming audio:', error);
    if (!res.headersSent) {
      return res.status(500).json({ error: 'Failed to stream audio' });
    }
    if (!res.writableEnded) {
      res.destroy(error);
    }
  }
};

/**
 * @route   POST /api/notes/:id/heartbeat
 * @desc    Atomically renew the active inactivity lease for a claimed playback session.
 *          Prevents premature lease/cookie expiry during long (>5 min) buffered playback.
 */
export const heartbeatNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidNoteId(id)) {
      return res.status(400).json({ error: 'Invalid note ID' });
    }

    const note = await Note.findOne({ customId: id }).select('+playbackSessionHash');
    const rawToken = extractPlaybackToken(req);
    const now = new Date();

    if (!note || isNoteUnavailable(note, now) || !verifyPlaybackSession(note, rawToken, now)) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const renewedNote = await renewActivePlaybackLease({
      noteId: id,
      existingNote: note,
      rawToken,
      now
    });

    if (!renewedNote) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    // Refresh the existing HttpOnly cookie without rotating the token
    res.setHeader(
      'Set-Cookie',
      buildPlaybackCookie({
        noteId: renewedNote.customId,
        token: rawToken,
        leaseExpiresAt: renewedNote.playbackLeaseExpiresAt,
        now
      })
    );

    return res.status(200).json({
      success: true,
      playbackLeaseExpiresAt: renewedNote.playbackLeaseExpiresAt
    });
  } catch (error) {
    console.error('[Heartbeat] Error renewing playback lease:', error);
    return res.status(500).json({ error: 'Server error while renewing playback lease' });
  }
};

/**
 * @route   POST /api/notes/:id/complete
 * @desc    Mark a claimed playback session CONSUMED and clean up audio/metadata.
 *          Requires the owning HttpOnly playback cookie.
 */
export const completeNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidNoteId(id)) {
      return res.status(400).json({ error: 'Invalid note ID' });
    }

    const rawToken = extractPlaybackToken(req);
    const result = await completePlaybackNote({
      noteId: id,
      rawToken,
      now: new Date()
    });

    if (result.clearCookie) {
      res.setHeader('Set-Cookie', buildClearPlaybackCookie(id));
    }

    return res
      .status(result.statusCode)
      .json(result.ok ? result.body : { error: result.error });
  } catch (error) {
    console.error('[Complete] Error completing note:', error);
    return res.status(500).json({ error: 'Server error while completing note' });
  }
};

/**
 * @route   POST /api/notes/:id/destroy
 * @desc    Permanently destroy a note and remove audio/metadata.
 *          Requires the owning sender's HttpOnly `vapormic_sender` cookie.
 */
export const destroyNote = async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidNoteId(id)) {
      return res.status(400).json({ error: 'Invalid note ID' });
    }

    const rawSenderToken = extractSenderToken(req);
    const result = await destroyNoteById({
      noteId: id,
      rawSenderToken,
      now: new Date()
    });

    if (result.clearCookie) {
      res.setHeader('Set-Cookie', buildClearSenderCookie(id));
    }

    return res
      .status(result.statusCode)
      .json(result.ok ? result.body : { error: result.error });
  } catch (error) {
    console.error('[Destroy] Error destroying note:', error);
    return res.status(500).json({ error: 'Server error while destroying note' });
  }
};

