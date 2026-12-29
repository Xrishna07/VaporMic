import fs from 'fs/promises';
import path from 'path';

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_DURATION_SECONDS = 600; // 10 minutes
export const HEADER_INSPECTION_BYTES = 64;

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

// Conservative allowlist of major brands emitted by audio recorders / browsers for audio/mp4.
// Intentionally excludes QuickTime ('qt  ') and unrelated video-only brands.
const MP4_ALLOWED_MAJOR_BRANDS = new Set([
  'M4A ',
  'M4B ',
  'mp41',
  'mp42',
  'isom',
  'iso2',
  'iso4',
  'iso5',
  'iso6',
  'dash'
]);

/**
 * Read at most `maxBytes` from the start of a file, closing the file handle
 * reliably even on errors. Returns a Buffer sliced strictly to `bytesRead`.
 */
export const readFileHeader = async (filePath, maxBytes = HEADER_INSPECTION_BYTES) => {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
};

/**
 * Read a bounded EBML variable-length integer (VINT) from `buf` at `offset`.
 * Returns `{ value, length }` or null if malformed/truncated.
 */
const readEbmlVint = (buf, offset, maskMarker) => {
  if (offset >= buf.length) return null;
  const firstByte = buf[offset];
  if (firstByte === 0) return null;

  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (firstByte & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > buf.length) return null;

  // Reject unknown-size / all-1s data size markers when reading element lengths
  let value = maskMarker ? firstByte & (mask - 1) : firstByte;
  let allOnes = maskMarker && value === mask - 1;
  for (let i = 1; i < length; i++) {
    const byte = buf[offset + i];
    if (maskMarker && byte !== 0xff) {
      allOnes = false;
    }
    value = value * 256 + byte;
  }

  if (maskMarker && allOnes) return null;
  return { value, length };
};

/**
 * Conservative WebM header validation:
 * - Verifies EBML header ID (`1A 45 DF A3`).
 * - Parses EBML child elements strictly within the inspected header bytes.
 * - Requires the DocType element (`42 82`) to equal `"webm"` (rejects Matroska/MKV
 *   and arbitrary bytes merely containing the substring `"webm"`).
 *
 * Limitation: Does not parse Matroska Tracks or verify the file is audio-only.
 */
export const isValidWebmHeader = (header) => {
  if (!Buffer.isBuffer(header) || header.length < 12) {
    return false;
  }
  if (
    header[0] !== 0x1a ||
    header[1] !== 0x45 ||
    header[2] !== 0xdf ||
    header[3] !== 0xa3
  ) {
    return false;
  }

  const headerSize = readEbmlVint(header, 4, true);
  if (!headerSize || headerSize.value === 0) {
    return false;
  }

  let cursor = 4 + headerSize.length;
  const searchEnd = Math.min(header.length, cursor + headerSize.value);

  while (cursor < searchEnd) {
    const elemId = readEbmlVint(header, cursor, false);
    if (!elemId) return false;
    cursor += elemId.length;

    const elemSize = readEbmlVint(header, cursor, true);
    if (!elemSize) return false;
    cursor += elemSize.length;

    if (cursor + elemSize.value > searchEnd) {
      return false;
    }

    // EBML DocType element ID is 0x42 0x82
    if (elemId.length === 2 && header[cursor - elemSize.length - 2] === 0x42 && header[cursor - elemSize.length - 1] === 0x82) {
      const rawDocType = header
        .subarray(cursor, cursor + elemSize.value)
        .toString('ascii')
        .replace(/\0+$/, '');
      return rawDocType === 'webm';
    }

    cursor += elemSize.value;
  }

  return false;
};

/**
 * Conservative Ogg header validation (RFC 3533):
 * - Requires at least the 27-byte minimum page header.
 * - Verifies `"OggS"` capture pattern, version `0x00`, and valid flag bits.
 * - Requires at least 1 segment entry on the initial page.
 *
 * Limitation: Does not decode codec frames or prove the Ogg stream is audio-only.
 */
export const isValidOggHeader = (header) => {
  if (!Buffer.isBuffer(header) || header.length < 27) {
    return false;
  }
  if (
    header[0] !== 0x4f || // 'O'
    header[1] !== 0x67 || // 'g'
    header[2] !== 0x67 || // 'g'
    header[3] !== 0x53    // 'S'
  ) {
    return false;
  }
  // Stream structure version must be 0
  if (header[4] !== 0x00) {
    return false;
  }
  // RFC 3533: only continuation (0x01), BOS (0x02), and EOS (0x04) bits are defined
  if ((header[5] & 0xf8) !== 0) {
    return false;
  }
  const pageSegments = header[26];
  if (pageSegments < 1) {
    return false;
  }
  return true;
};

/**
 * Conservative MP4 (`ftyp`) header validation (ISO BMFF):
 * - Requires at least the 16-byte minimum `ftyp` box.
 * - Validates box type `"ftyp"`, box size `>= 16`, and 4-byte brand alignment.
 * - Requires major brand to be in `MP4_ALLOWED_MAJOR_BRANDS`.
 *
 * Limitation: Does not parse `moov`/`trak` boxes or prove the MP4 is audio-only.
 */
export const isValidMp4Header = (header) => {
  if (!Buffer.isBuffer(header) || header.length < 16) {
    return false;
  }
  const boxSize = header.readUInt32BE(0);
  if (boxSize < 16 || (boxSize - 16) % 4 !== 0) {
    return false;
  }
  if (header.subarray(4, 8).toString('ascii') !== 'ftyp') {
    return false;
  }
  const majorBrand = header.subarray(8, 12).toString('ascii');
  return MP4_ALLOWED_MAJOR_BRANDS.has(majorBrand);
};

/**
 * Detect a supported container MIME type strictly from the leading header bytes.
 * Returns null if no supported container signature matches.
 */
export const detectAudioFormatFromHeader = (header) => {
  if (!Buffer.isBuffer(header) || header.length === 0) {
    return null;
  }
  if (isValidWebmHeader(header)) return 'audio/webm';
  if (isValidOggHeader(header)) return 'audio/ogg';
  if (isValidMp4Header(header)) return 'audio/mp4';
  return null;
};

/**
 * Validate an uploaded file's leading container bytes against its declared
 * canonical MIME type. Lets unexpected filesystem errors propagate so callers
 * can distinguish invalid content (415) from server I/O errors (500).
 */
export const validateUploadedAudioFile = async (filePath, expectedContentType) => {
  const header = await readFileHeader(filePath, HEADER_INSPECTION_BYTES);
  const detectedContentType = detectAudioFormatFromHeader(header);
  return {
    valid: Boolean(detectedContentType && detectedContentType === expectedContentType),
    detectedContentType,
    bytesRead: header.length
  };
};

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
