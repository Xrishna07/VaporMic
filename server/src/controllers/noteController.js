import path from 'path';
import fs from 'fs';
import { nanoid } from 'nanoid';
import Note from '../models/Note.js';
import { resolveUploadFilePath } from '../config/paths.js';
import {
  getSupportedAudioFormat,
  getContentTypeForNote,
  SUPPORTED_CONTENT_TYPES
} from '../config/audioFormats.js';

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

    const customId = nanoid(10);
    // Relative path to uploaded file in uploads/
    const relativeFilePath = path.join('uploads', req.file.filename);
    const rawDuration = Number(req.body.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : 0;

    const newNote = new Note({
      customId,
      filePath: relativeFilePath,
      contentType: format.contentType,
      duration,
      isListened: false,
      createdAt: new Date()
    });

    await newNote.save();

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

    if (!note || note.isListened === true) {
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
        createdAt: note.createdAt,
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
 * @desc    Stream the raw audio file from disk
 */
export const streamNote = async (req, res) => {
  try {
    const { id } = req.params;
    const note = await Note.findOne({ customId: id });

    if (!note || note.isListened === true) {
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const absolutePath = resolveUploadFilePath(note.filePath);

    if (!fs.existsSync(absolutePath)) {
      await Note.deleteOne({ customId: id });
      return res.status(404).json({ error: 'Message expired or destroyed' });
    }

    const contentType = getContentTypeForNote(note);
    if (!contentType) {
      return res.status(415).json({ error: 'Unsupported audio format' });
    }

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
          'Content-Type': contentType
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
          'Content-Type': contentType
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
 * @route   POST /api/notes/:id/destroy
 * @desc    Permanently delete audio file and remove note document
 */
export const destroyNote = async (req, res) => {
  try {
    const { id } = req.params;
    const note = await Note.findOne({ customId: id });

    if (note) {
      const absolutePath = resolveUploadFilePath(note.filePath);

      // Delete physical file before removing metadata so failures stay recoverable
      try {
        fs.unlinkSync(absolutePath);
      } catch (err) {
        if (err.code !== 'ENOENT') {
          console.error('[Destroy] Failed to delete audio file:', err.code || err.message);
          return res.status(500).json({
            error: 'Failed to delete audio file; note retained for retry'
          });
        }
      }

      await Note.deleteOne({ customId: id });
    }

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('[Destroy] Error destroying note:', error);
    return res.status(500).json({ error: 'Server error while destroying note' });
  }
};

