import crypto from 'crypto';

export const NOTE_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
export const SENDER_COOKIE_NAME = 'vapormic_sender';
const HEX_PATTERN = /^[0-9a-f]+$/i;

/**
 * Validate a note ID against the allowed safe character and length rules.
 */
export const isValidNoteId = (noteId) =>
  typeof noteId === 'string' && NOTE_ID_PATTERN.test(noteId);

/**
 * Generate a cryptographically secure 32-byte capability token
 * encoded as URL-safe base64url.
 */
export const generateCapabilityToken = () =>
  crypto.randomBytes(32).toString('base64url');

/**
 * Compute the SHA-256 hex digest of a raw capability token.
 * Suitable for high-entropy CSPRNG tokens (never store plaintext secrets in MongoDB).
 */
export const hashCapabilityToken = (rawToken) => {
  if (typeof rawToken !== 'string' || rawToken.length === 0) {
    return null;
  }
  return crypto.createHash('sha256').update(rawToken).digest('hex');
};

/**
 * Compare two hex-encoded capability digests using Node's constant-time
 * `crypto.timingSafeEqual` after strict format and length validation.
 */
export const verifyCapabilityHash = (storedHash, candidateHash) => {
  if (
    typeof storedHash !== 'string' ||
    typeof candidateHash !== 'string' ||
    storedHash.length === 0 ||
    storedHash.length !== candidateHash.length ||
    storedHash.length % 2 !== 0 ||
    !HEX_PATTERN.test(storedHash) ||
    !HEX_PATTERN.test(candidateHash)
  ) {
    return false;
  }

  try {
    const storedBuf = Buffer.from(storedHash, 'hex');
    const candidateBuf = Buffer.from(candidateHash, 'hex');
    if (storedBuf.length === 0 || storedBuf.length !== candidateBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(storedBuf, candidateBuf);
  } catch {
    return false;
  }
};

/**
 * Parse a Cookie header string into a key-value map without extra dependencies.
 */
export const parseCookies = (cookieHeader) => {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || cookieHeader.length === 0) {
    return cookies;
  }

  for (const pair of cookieHeader.split(';')) {
    const separatorIndex = pair.indexOf('=');
    if (separatorIndex === -1) continue;

    const name = pair.slice(0, separatorIndex).trim();
    const rawValue = pair.slice(separatorIndex + 1).trim();
    if (!name) continue;

    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }

  return cookies;
};

/**
 * Extract a named token value from an Express request's Cookie header.
 */
export const extractCookieToken = (req, cookieName) => {
  if (!cookieName) return null;
  const cookies = parseCookies(req?.headers?.cookie);
  const token = cookies[cookieName];
  return typeof token === 'string' && token.length > 0 ? token : null;
};

/**
 * Build a note-scoped cookie path ending with a trailing slash so browsers
 * never prefix-match a cookie onto a longer note ID sharing the same prefix.
 */
export const getNoteCookiePath = (noteId) => {
  if (!isValidNoteId(noteId)) {
    throw new Error('Invalid note ID for cookie scope');
  }
  return `/api/notes/${noteId}/`;
};

/**
 * Build an HttpOnly, SameSite=Lax, note-scoped Set-Cookie header with Max-Age
 * capped to the remaining expiry window (`expiresAt - now`).
 *
 * Security note: HttpOnly prevents JavaScript from reading the raw secret,
 * though it does not by itself prevent an XSS payload running in the origin
 * from making credentialed requests.
 */
export const buildScopedCookie = ({
  cookieName,
  noteId,
  token,
  expiresAt,
  now = new Date()
}) => {
  const cookiePath = getNoteCookiePath(noteId);

  const remainingMs = Math.max(0, new Date(expiresAt).getTime() - now.getTime());
  const maxAgeSeconds = Math.floor(remainingMs / 1000);

  const directives = [
    `${cookieName}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${cookiePath}`,
    `Max-Age=${maxAgeSeconds}`
  ];

  if (process.env.NODE_ENV === 'production') {
    directives.push('Secure');
  }

  return directives.join('; ');
};

/**
 * Build a Set-Cookie header that clears a note-scoped cookie using the exact
 * same trailing-slash path and security attributes.
 */
export const buildClearScopedCookie = ({ cookieName, noteId }) => {
  const cookiePath = getNoteCookiePath(noteId);

  const directives = [
    `${cookieName}=`,
    'HttpOnly',
    'SameSite=Lax',
    `Path=${cookiePath}`,
    'Max-Age=0'
  ];

  if (process.env.NODE_ENV === 'production') {
    directives.push('Secure');
  }

  return directives.join('; ');
};

export const extractSenderToken = (req) =>
  extractCookieToken(req, SENDER_COOKIE_NAME);

export const buildSenderCookie = ({
  noteId,
  token,
  expiresAt,
  now = new Date()
}) =>
  buildScopedCookie({
    cookieName: SENDER_COOKIE_NAME,
    noteId,
    token,
    expiresAt,
    now
  });

export const buildClearSenderCookie = (noteId) =>
  buildClearScopedCookie({
    cookieName: SENDER_COOKIE_NAME,
    noteId
  });

/**
 * Verify a raw sender capability token against a note's stored hash.
 * Fails closed for legacy notes missing `senderTokenHash`.
 */
export const verifySenderToken = (note, rawToken) => {
  if (!note?.senderTokenHash) {
    return false;
  }
  const candidateHash = hashCapabilityToken(rawToken);
  if (!candidateHash) {
    return false;
  }
  return verifyCapabilityHash(note.senderTokenHash, candidateHash);
};
