import multer from 'multer';
import fs from 'fs';
import { nanoid } from 'nanoid';
import {
  getUploadsDir,
  trackActiveUpload,
  untrackActiveUpload
} from '../config/paths.js';
import {
  MAX_FILE_SIZE_BYTES,
  getSupportedAudioFormat,
  SUPPORTED_CONTENT_TYPES
} from '../config/audioFormats.js';
import { isUploadsDirRequired } from '../services/storageService.js';

const createUnsupportedFormatError = () => {
  const err = new Error(
    `Unsupported audio format. Allowed formats: ${SUPPORTED_CONTENT_TYPES.join(', ')}`
  );
  err.status = 415;
  return err;
};

const ensureUploadsDir = () => {
  const uploadsDir = getUploadsDir();
  if (isUploadsDirRequired(process.env)) {
    // Never silently recreate a missing required production directory
    const stat = fs.lstatSync(uploadsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      const err = new Error('Storage is currently unavailable.');
      err.code = 'ENOTDIR';
      err.status = 503;
      throw err;
    }
    return uploadsDir;
  }
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  return uploadsDir;
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      cb(null, ensureUploadsDir());
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    // Derive extension exclusively from the validated server-side MIME mapping
    const format = file.audioFormat || getSupportedAudioFormat(file.mimetype);
    if (!format) {
      return cb(createUnsupportedFormatError());
    }
    const uniqueName = `note-${Date.now()}-${nanoid(6)}${format.extension}`;
    trackActiveUpload(uniqueName);

    let released = false;
    const releaseUploadTracking = () => {
      if (released) return;
      released = true;
      untrackActiveUpload(uniqueName);
    };

    file.releaseUploadTracking = releaseUploadTracking;

    // Ensure tracking is cleared on normal completion, error responses, or aborted uploads
    if (req.res && typeof req.res.once === 'function') {
      req.res.once('finish', releaseUploadTracking);
      req.res.once('close', releaseUploadTracking);
    }
    if (typeof req.once === 'function') {
      req.once('aborted', releaseUploadTracking);
    }

    cb(null, uniqueName);
  }
});

const fileFilter = (req, file, cb) => {
  const format = getSupportedAudioFormat(file.mimetype);
  if (format) {
    file.audioFormat = format;
    cb(null, true);
  } else {
    cb(createUnsupportedFormatError(), false);
  }
};

export const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES // Centralized 25 MB limit
  }
});

