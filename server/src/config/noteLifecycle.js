export const NOTE_STATUS = Object.freeze({
  AVAILABLE: 'AVAILABLE',
  RESERVED: 'RESERVED',
  CONSUMED: 'CONSUMED',
  DESTROYED: 'DESTROYED',
  EXPIRED: 'EXPIRED'
});

export const ALL_NOTE_STATUSES = Object.freeze(Object.values(NOTE_STATUS));

export const TERMINAL_STATUSES = Object.freeze([
  NOTE_STATUS.CONSUMED,
  NOTE_STATUS.DESTROYED,
  NOTE_STATUS.EXPIRED
]);

const TERMINAL_STATUS_SET = new Set(TERMINAL_STATUSES);

// Lifetime and inactivity-lease policy constants (First Listener Wins)
export const NOTE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const PLAYBACK_LEASE_MS = 5 * 60 * 1000; // 5 minutes inactivity window

/**
 * Valid lifecycle state transitions.
 * - RESERVED -> RESERVED represents same-session activity/renewal only (never a takeover).
 * - RESERVED never transitions back to AVAILABLE.
 * - Terminal states (CONSUMED, DESTROYED, EXPIRED) cannot transition to any other state.
 *
 * Future multi-user support can extend session-ownership checks in
 * `canSessionAccessReservedNote` and replace the single session hash with
 * a session collection without altering these core lifecycle states.
 */
export const ALLOWED_TRANSITIONS = Object.freeze({
  [NOTE_STATUS.AVAILABLE]: Object.freeze([
    NOTE_STATUS.RESERVED,
    NOTE_STATUS.DESTROYED,
    NOTE_STATUS.EXPIRED
  ]),
  [NOTE_STATUS.RESERVED]: Object.freeze([
    NOTE_STATUS.RESERVED,
    NOTE_STATUS.CONSUMED,
    NOTE_STATUS.DESTROYED,
    NOTE_STATUS.EXPIRED
  ]),
  [NOTE_STATUS.CONSUMED]: Object.freeze([]),
  [NOTE_STATUS.DESTROYED]: Object.freeze([]),
  [NOTE_STATUS.EXPIRED]: Object.freeze([])
});

const toValidDate = (value) => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
};

export const isTerminalStatus = (status) => TERMINAL_STATUS_SET.has(status);

export const canTransition = (fromStatus, toStatus) => {
  if (typeof fromStatus !== 'string' || !Object.hasOwn(ALLOWED_TRANSITIONS, fromStatus)) {
    return false;
  }
  return ALLOWED_TRANSITIONS[fromStatus].includes(toStatus);
};

export const assertValidTransition = (fromStatus, toStatus) => {
  if (!canTransition(fromStatus, toStatus)) {
    throw new Error(`Invalid note lifecycle transition: ${fromStatus} -> ${toStatus}`);
  }
};

/**
 * Compute a note's effective lifecycle status, preserving compatibility with
 * legacy records created before `status` existed.
 */
export const getEffectiveNoteStatus = (note) => {
  if (!note) {
    return null;
  }
  if (typeof note.status === 'string' && Object.hasOwn(ALLOWED_TRANSITIONS, note.status)) {
    // Compatibility guard: if a record is marked listened, never treat it as available.
    if (note.status === NOTE_STATUS.AVAILABLE && note.isListened === true) {
      return NOTE_STATUS.CONSUMED;
    }
    return note.status;
  }
  if (note.isListened === true) {
    return NOTE_STATUS.CONSUMED;
  }
  return NOTE_STATUS.AVAILABLE;
};

/**
 * Compute a note's hard 24-hour expiration timestamp.
 * Falls back to `createdAt + NOTE_TTL_MS` for legacy records lacking `expiresAt`.
 */
export const getEffectiveExpiresAt = (note) => {
  if (!note) {
    return null;
  }
  const explicitExpiry = toValidDate(note.expiresAt);
  if (explicitExpiry) {
    return explicitExpiry;
  }
  const createdAt = toValidDate(note.createdAt);
  if (createdAt) {
    return new Date(createdAt.getTime() + NOTE_TTL_MS);
  }
  return null;
};

export const computeNoteExpiresAt = (createdAt = new Date()) => {
  const baseDate = toValidDate(createdAt);
  if (!baseDate) {
    throw new Error('Invalid createdAt timestamp');
  }
  return new Date(baseDate.getTime() + NOTE_TTL_MS);
};

/**
 * Compute a playback inactivity-lease expiry, always hard-capped at `expiresAt`.
 * Returns null if the note has already reached or passed its hard expiry.
 */
export const computeLeaseExpiry = (now = new Date(), expiresAt, leaseMs = PLAYBACK_LEASE_MS) => {
  const currentTime = toValidDate(now);
  const hardExpiry = toValidDate(expiresAt);

  if (!currentTime) {
    throw new Error('Invalid current timestamp');
  }
  if (!hardExpiry) {
    throw new Error('Invalid expiresAt timestamp');
  }
  if (typeof leaseMs !== 'number' || !Number.isFinite(leaseMs) || leaseMs <= 0) {
    throw new Error('Invalid playback lease duration');
  }
  if (currentTime.getTime() >= hardExpiry.getTime()) {
    return null;
  }

  return new Date(Math.min(currentTime.getTime() + leaseMs, hardExpiry.getTime()));
};

export const isNoteExpired = (note, now = new Date()) => {
  const currentTime = toValidDate(now);
  if (!currentTime) {
    throw new Error('Invalid current timestamp');
  }
  if (getEffectiveNoteStatus(note) === NOTE_STATUS.EXPIRED) {
    return true;
  }
  const expiresAt = getEffectiveExpiresAt(note);
  if (!expiresAt) {
    return false;
  }
  return currentTime.getTime() >= expiresAt.getTime();
};

export const isLeaseExpired = (note, now = new Date()) => {
  const currentTime = toValidDate(now);
  if (!currentTime) {
    throw new Error('Invalid current timestamp');
  }
  const leaseExpiry = toValidDate(note?.playbackLeaseExpiresAt);
  if (!leaseExpiry) {
    return true;
  }
  return currentTime.getTime() >= leaseExpiry.getTime();
};

/**
 * Return true if the note cannot be claimed or played because it is in a
 * terminal state, marked listened (legacy), or past its hard 24-hour expiry.
 */
export const isNoteUnavailable = (note, now = new Date()) => {
  if (!note) {
    return true;
  }
  if (isTerminalStatus(getEffectiveNoteStatus(note))) {
    return true;
  }
  return isNoteExpired(note, now);
};

/**
 * Policy check for same-session access to a RESERVED note (First Listener Wins).
 * - Requires status === RESERVED.
 * - Requires the caller to be the owning session (`sessionMatches === true`).
 * - Requires the note not past its hard 24-hour `expiresAt`.
 * - Requires an active (unexpired) inactivity lease.
 *
 * A different session can never take over or access a reserved note,
 * even after the inactivity lease expires.
 */
export const canSessionAccessReservedNote = (note, sessionMatches, now = new Date()) => {
  if (!note || sessionMatches !== true) {
    return false;
  }
  if (getEffectiveNoteStatus(note) !== NOTE_STATUS.RESERVED) {
    return false;
  }
  if (isNoteExpired(note, now)) {
    return false;
  }
  if (isLeaseExpired(note, now)) {
    return false;
  }
  return true;
};

/**
 * Calculate a renewed inactivity-lease expiry for valid owning-session playback
 * activity, always capped at the note's hard 24-hour `expiresAt`.
 * Returns null if the session is not allowed to renew or the note is expired.
 */
export const renewLeaseForSession = (
  note,
  sessionMatches,
  now = new Date(),
  leaseMs = PLAYBACK_LEASE_MS
) => {
  if (!canSessionAccessReservedNote(note, sessionMatches, now)) {
    return null;
  }
  const expiresAt = getEffectiveExpiresAt(note);
  if (!expiresAt) {
    return null;
  }
  return computeLeaseExpiry(now, expiresAt, leaseMs);
};
