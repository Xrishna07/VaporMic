import Note from '../models/Note.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  PLAYBACK_LEASE_MS,
  canSessionAccessReservedNote,
  isNoteUnavailable
} from '../config/noteLifecycle.js';
import {
  NOTE_ID_PATTERN,
  isValidNoteId,
  generateCapabilityToken,
  hashCapabilityToken,
  verifyCapabilityHash,
  parseCookies,
  extractCookieToken,
  getNoteCookiePath,
  buildScopedCookie,
  buildClearScopedCookie
} from './tokenService.js';

export const PLAYBACK_COOKIE_NAME = 'vapormic_playback';
export { NOTE_ID_PATTERN, isValidNoteId, parseCookies };

/**
 * Generate a cryptographically secure 32-byte playback session token
 * encoded as URL-safe base64url.
 */
export const generatePlaybackToken = generateCapabilityToken;

/**
 * Compute the SHA-256 hex digest of a raw playback session token.
 * Suitable for high-entropy CSPRNG tokens (never store raw tokens in MongoDB).
 */
export const hashPlaybackToken = hashCapabilityToken;

/**
 * Compare two hex-encoded SHA-256 digests using constant-time comparison.
 */
export const verifySessionHash = verifyCapabilityHash;

/**
 * Extract the raw playback session token from an Express request's Cookie header.
 */
export const extractPlaybackToken = (req) =>
  extractCookieToken(req, PLAYBACK_COOKIE_NAME);

export const getPlaybackCookiePath = getNoteCookiePath;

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
}) =>
  buildScopedCookie({
    cookieName: PLAYBACK_COOKIE_NAME,
    noteId,
    token,
    expiresAt: leaseExpiresAt,
    now
  });

/**
 * Build a Set-Cookie header that clears the playback session cookie using the
 * exact same trailing-slash path and security attributes.
 */
export const buildClearPlaybackCookie = (noteId) =>
  buildClearScopedCookie({
    cookieName: PLAYBACK_COOKIE_NAME,
    noteId
  });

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
    { returnDocument: 'after', updatePipeline: true }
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
    { returnDocument: 'after', updatePipeline: true }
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
