import path from 'path';

export const SUPPORTED_AUDIO_FORMATS = Object.freeze({
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.mp4'
});

export const SUPPORTED_CONTENT_TYPES = Object.freeze(
  Object.keys(SUPPORTED_AUDIO_FORMATS)
);

const EXTENSION_TO_CONTENT_TYPE = Object.freeze(
  Object.fromEntries(
    Object.entries(SUPPORTED_AUDIO_FORMATS).map(([mime, ext]) => [ext, mime])
  )
);

/**
 * Normalize a MIME type header by stripping codec/parameters, trimming
 * whitespace, and lowercasing.
 */
export const normalizeAudioMimeType = (rawMimeType) => {
  if (typeof rawMimeType !== 'string') {
    return '';
  }
  return rawMimeType.split(';')[0].trim().toLowerCase();
};

/**
 * Validate a MIME type against the explicit server allowlist and return its
 * canonical content type and file extension, or null if unsupported.
 */
export const getSupportedAudioFormat = (rawMimeType) => {
  const contentType = normalizeAudioMimeType(rawMimeType);
  if (!Object.hasOwn(SUPPORTED_AUDIO_FORMATS, contentType)) {
    return null;
  }
  return {
    contentType,
    extension: SUPPORTED_AUDIO_FORMATS[contentType]
  };
};

/**
 * Determine a note's canonical streaming Content-Type.
 * For legacy notes without a stored contentType, infer from a recognized file
 * extension. Returns null instead of silently assuming WebM for unknown files.
 */
export const getContentTypeForNote = (note) => {
  if (!note) {
    return null;
  }

  if (note.contentType) {
    const format = getSupportedAudioFormat(note.contentType);
    return format ? format.contentType : null;
  }

  if (typeof note.filePath === 'string') {
    const ext = path.extname(note.filePath).toLowerCase();
    if (Object.hasOwn(EXTENSION_TO_CONTENT_TYPE, ext)) {
      return EXTENSION_TO_CONTENT_TYPE[ext];
    }
  }

  return null;
};
