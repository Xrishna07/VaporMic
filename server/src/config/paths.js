import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_UPLOADS_DIR = path.resolve(__dirname, '../../uploads');

export const getUploadsDir = () =>
  process.env.UPLOADS_DIR
    ? path.resolve(process.env.UPLOADS_DIR)
    : DEFAULT_UPLOADS_DIR;

export const normalizeUploadFileName = (
  fileName,
  caseInsensitive = process.platform === 'win32'
) => (caseInsensitive ? fileName.toLowerCase() : fileName);

// Lightweight in-process tracker for files currently being uploaded or saved to MongoDB.
// Protects active single-instance uploads from concurrent orphan recovery; the 1-hour
// grace period remains the fallback across restarts or multiple instances.
const activeUploads = new Map();

export const trackActiveUpload = (fileName) => {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return;
  }
  const key = normalizeUploadFileName(fileName);
  activeUploads.set(key, (activeUploads.get(key) || 0) + 1);
};

export const untrackActiveUpload = (fileName) => {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return;
  }
  const key = normalizeUploadFileName(fileName);
  const current = activeUploads.get(key);
  if (!current) return;
  if (current <= 1) {
    activeUploads.delete(key);
  } else {
    activeUploads.set(key, current - 1);
  }
};

export const isActiveUpload = (
  fileName,
  caseInsensitive = process.platform === 'win32'
) => {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return false;
  }
  return activeUploads.has(normalizeUploadFileName(fileName, caseInsensitive));
};

const normalizeForCompare = (value) =>
  process.platform === 'win32' ? value.toLowerCase() : value;

/**
 * Strictly validate a stored note file path and resolve it directly inside
 * the canonical uploads directory.
 *
 * Accepted formats:
 *   - "uploads/<filename>" (or "uploads\\<filename>")
 *   - "<filename>"
 *
 * Rejects empty/invalid values, null bytes, absolute paths, drive/stream
 * syntax, traversal segments (".." / "."), and nested subdirectories.
 */
export const resolveUploadFilePath = (storedFilePath) => {
  if (typeof storedFilePath !== 'string' || storedFilePath.trim().length === 0) {
    throw new Error('Invalid upload file path');
  }

  if (storedFilePath.includes('\0')) {
    throw new Error('Invalid upload file path');
  }

  if (
    path.isAbsolute(storedFilePath) ||
    storedFilePath.startsWith('/') ||
    storedFilePath.startsWith('\\') ||
    /^[a-zA-Z]:/.test(storedFilePath)
  ) {
    throw new Error('Invalid upload file path');
  }

  const normalized = storedFilePath.replace(/\\/g, '/');
  const segments = normalized.split('/');

  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    throw new Error('Invalid upload file path');
  }

  let fileName;
  if (segments.length === 1) {
    fileName = segments[0];
  } else if (segments.length === 2 && segments[0] === 'uploads') {
    fileName = segments[1];
  } else {
    throw new Error('Invalid upload file path');
  }

  if (fileName.includes(':')) {
    throw new Error('Invalid upload file path');
  }

  const uploadsDir = getUploadsDir();
  const resolved = path.resolve(uploadsDir, fileName);

  const normDir = normalizeForCompare(uploadsDir);
  const normParent = normalizeForCompare(path.dirname(resolved));
  const normResolved = normalizeForCompare(resolved);

  if (normParent !== normDir || !normResolved.startsWith(normDir + path.sep)) {
    throw new Error('Invalid upload file path');
  }

  return resolved;
};
