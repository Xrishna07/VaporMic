import multer from 'multer';
import fs from 'fs';
import { nanoid } from 'nanoid';
import { getUploadsDir } from '../config/paths.js';
import {
  getSupportedAudioFormat,
  SUPPORTED_CONTENT_TYPES
} from '../config/audioFormats.js';

const createUnsupportedFormatError = () => {
  const err = new Error(
    `Unsupported audio format. Allowed formats: ${SUPPORTED_CONTENT_TYPES.join(', ')}`
  );
  err.status = 415;
  return err;
};

const ensureUploadsDir = () => {
  const uploadsDir = getUploadsDir();
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
  return uploadsDir;
};

// Ensure uploads directory exists on startup
ensureUploadsDir();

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
    fileSize: 25 * 1024 * 1024 // 25 MB max limit
  }
});

