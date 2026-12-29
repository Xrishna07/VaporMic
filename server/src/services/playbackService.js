import crypto from 'crypto';
import Note from '../models/Note.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  PLAYBACK_LEASE_MS,
  canSessionAccessReservedNote,
  isNoteUnavailable
} from '../config/noteLifecycle.js';

export const PLAYBACK_COOKIE_NAME = 'vapormic_playback';
export const NOTE_ID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;

/**
 * Validate a note ID against the allowed safe character and length rules.
 */
export const isValidNoteId = (noteId) =>
  typeof noteId === 'string' && NOTE_ID_PATTERN.test(noteId);

/**
 * Generate a cryptographically secure 32-byte playback session token
 * encoded as URL-safe base64url.
 */
export const generatePlaybackToken = () =>
  crypto.randomBytes(32).toString('base64url');

/**
 * Compute the SHA-256 hex digest of a raw playback session token.
 * Suitable for high-entropy CSPRNG tokens (never store raw tokens in MongoDB).
 */
export const hashPlaybackToken = (rawToken) => {
  if (typeof rawToken !== 'string' || rawToken.length === 0) {
    return null;
  }
  return crypto.createHash('sha256').update(rawToken).digest('hex');
};

/**
 * Compare two hex-encoded SHA-256 digests using constant-time comparison.
 */
export const verifySessionHash = (storedHash, candidateHash) => {
  if (
    typeof storedHash !== 'string' ||
    typeof candidateHash !== 'string' ||
    storedHash.length === 0 ||
    storedHash.length !== candidateHash.length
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
 * Extract the raw playback session token from an Express request's Cookie header.
 */
export const extractPlaybackToken = (req) => {
  const cookies = parseCookies(req?.headers?.cookie);
  const token = cookies[PLAYBACK_COOKIE_NAME];
  return typeof token === 'string' && token.length > 0 ? token : null;
};

export const getPlaybackCookiePath = (noteId) => {
  if (!isValidNoteId(noteId)) {
    throw new Error('Invalid note ID for cookie scope');
  }
  return `/api/notes/${noteId}/`;
};

/**
 * Build an HttpOnly Set-Cookie header scoped to the specific note path,
 * with a trailing slash to prevent prefix matching longer note IDs and
 * Max-Age never exceeding the remaining playback lease.
 */
export const buildPlaybackCookie = ({
  noteId,
  token,
  leaseExpiresAt,
  now = new Date()
}) => {
  const cookiePath = getPlaybackCookiePath(noteId);

  const remainingMs = Math.max(0, new Date(leaseExpiresAt).getTime() - now.getTime());
  const maxAgeSeconds = Math.floor(remainingMs / 1000);

  const directives = [
    `${PLAYBACK_COOKIE_NAME}=${encodeURIComponent(token)}`,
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
 * Build a Set-Cookie header that clears the playback session cookie using the
 * exact same trailing-slash path and security attributes.
 */
export const buildClearPlaybackCookie = (noteId) => {
  const cookiePath = getPlaybackCookiePath(noteId);

  const directives = [
    `${PLAYBACK_COOKIE_NAME}=`,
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

/**
 * Verify whether a raw token matches the owning session of a RESERVED note
 * with an active inactivity lease and unexpired 24-hour lifetime.
 * (Prepared for Task 2.3 session-bound streaming and extensible for future
 * multi-user session arrays/collections.)
 */
export const verifyPlaybackSession = (note, rawToken, now = new Date()) => {
  const candidateHash = hashPlaybackToken(rawToken);
  if (!candidateHash || !note?.playbackSessionHash) {
    return false;
  }
  const sessionMatches = verifySessionHash(note.playbackSessionHash, candidateHash);
  return canSessionAccessReservedNote(note, sessionMatches, now);
};

/**
 * Build the MongoDB aggregation-pipeline update that sets `expiresAt`
 * (materializing createdAt + 24h for legacy records) and caps the 5-minute
 * playback inactivity lease strictly at `expiresAt`.
 */
const buildLeaseUpdateFields = (now, extraFields = {}) => {
  const rawLeaseExpiry = new Date(now.getTime() + PLAYBACK_LEASE_MS);
  const effectiveExpiresAt = {
    $ifNull: ['$expiresAt', { $add: ['$createdAt', NOTE_TTL_MS] }]
  };

  return [
    {
      $set: {
        ...extraFields,
        expiresAt: effectiveExpiresAt,
        playbackLeaseExpiresAt: {
          $min: [rawLeaseExpiry, effectiveExpiresAt]
        }
      }
    }
  ];
};

/**
 * Atomically renew the active inactivity lease for an already-claimed
 * RESERVED note owned by `rawToken`.
 *
 * Rechecks all authorization conditions inside the database update itself so
 * concurrent expiry, consumption, or destruction cannot authorize a stream.
 * Never rotates the session token and never extends past `expiresAt`.
 *
 * Returns the renewed Note document, or null if renewal/authorization fails.
 */
export const renewActivePlaybackLease = async ({
  noteId,
  existingNote = null,
  rawToken,
  now = new Date()
}) => {
  const candidateHash = hashPlaybackToken(rawToken);
  if (!candidateHash) {
    return null;
  }

  const note =
    existingNote ||
    (await Note.findOne({ customId: noteId }).select('+playbackSessionHash'));

  if (!note || isNoteUnavailable(note, now)) {
    return null;
  }

  const sessionMatches = verifySessionHash(note.playbackSessionHash, candidateHash);
  if (!canSessionAccessReservedNote(note, sessionMatches, now)) {
    return null;
  }

  const legacyExpiryCutoff = new Date(now.getTime() - NOTE_TTL_MS);

  const renewedNote = await Note.findOneAndUpdate(
    {
      customId: noteId,
      status: NOTE_STATUS.RESERVED,
      isListened: { $ne: true },
      playbackSessionHash: note.playbackSessionHash,
      playbackLeaseExpiresAt: { $gt: now },
      $or: [
        { expiresAt: { $gt: now } },
        {
          expiresAt: { $exists: false },
          createdAt: { $gt: legacyExpiryCutoff }
        }
      ]
    },
    buildLeaseUpdateFields(now),
    { new: true }
  );

  return renewedNote || null;
};

/**
 * Atomically claim an AVAILABLE note for playback (First Listener Wins), or
 * allow the original owning session to renew an active unexpired lease without
 * rotating its session token.
 *
 * Returns:
 *   - { claimed: true, renewed: false, note, token }  (initial claim winner)
 *   - { claimed: true, renewed: true, note, token }   (valid owner renewal)
 *   - { claimed: false, reason: 'unavailable' }       (missing/expired/terminal/other owner)
 */
export const claimNoteForPlayback = async ({
  noteId,
  existingToken = null,
  now = new Date()
}) => {
  const legacyExpiryCutoff = new Date(now.getTime() - NOTE_TTL_MS);

  // 1. Atomic initial claim: only succeeds if AVAILABLE (or legacy unlistened) and unexpired.
  const newToken = generatePlaybackToken();
  const newTokenHash = hashPlaybackToken(newToken);

  const claimedNote = await Note.findOneAndUpdate(
    {
      customId: noteId,
      isListened: { $ne: true },
      $and: [
        {
          $or: [
            { status: NOTE_STATUS.AVAILABLE },
            { status: { $exists: false } }
          ]
        },
        {
          $or: [
            { expiresAt: { $gt: now } },
            {
              expiresAt: { $exists: false },
              createdAt: { $gt: legacyExpiryCutoff }
            }
          ]
        }
      ]
    },
    buildLeaseUpdateFields(now, {
      status: NOTE_STATUS.RESERVED,
      reservedAt: now,
      playbackSessionHash: newTokenHash
    }),
    { new: true }
  );

  if (claimedNote) {
    return {
      claimed: true,
      renewed: false,
      note: claimedNote,
      token: newToken
    };
  }

  // 2. If not claimed, check whether the caller is the original owning session renewing an active lease.
  if (!existingToken) {
    return { claimed: false, reason: 'unavailable' };
  }

  const renewedNote = await renewActivePlaybackLease({
    noteId,
    rawToken: existingToken,
    now
  });

  if (!renewedNote) {
    return { claimed: false, reason: 'unavailable' };
  }

  // Reuse original token; never rotate on repeat claims.
  return {
    claimed: true,
    renewed: true,
    note: renewedNote,
    token: existingToken
  };
};
