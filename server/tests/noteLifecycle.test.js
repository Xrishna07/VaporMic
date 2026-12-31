import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';
import { getUploadsDir } from '../src/config/paths.js';
import {
  NOTE_STATUS,
  ALL_NOTE_STATUSES,
  TERMINAL_STATUSES,
  NOTE_TTL_MS,
  PLAYBACK_LEASE_MS,
  isTerminalStatus,
  canTransition,
  assertValidTransition,
  getEffectiveNoteStatus,
  getEffectiveExpiresAt,
  computeNoteExpiresAt,
  computeLeaseExpiry,
  isNoteExpired,
  isLeaseExpired,
  isNoteUnavailable,
  canSessionAccessReservedNote,
  renewLeaseForSession
} from '../src/config/noteLifecycle.js';

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

describe('Note lifecycle policy constants and transitions (Task 2.1)', () => {
  it('defines expected statuses, terminal states, and timing constants', () => {
    expect(ALL_NOTE_STATUSES).toEqual([
      'AVAILABLE',
      'RESERVED',
      'CONSUMED',
      'DESTROYED',
      'EXPIRED'
    ]);
    expect(TERMINAL_STATUSES).toEqual(['CONSUMED', 'DESTROYED', 'EXPIRED']);
    expect(NOTE_TTL_MS).toBe(24 * HOUR_MS);
    expect(PLAYBACK_LEASE_MS).toBe(5 * MIN_MS);

    expect(isTerminalStatus(NOTE_STATUS.AVAILABLE)).toBe(false);
    expect(isTerminalStatus(NOTE_STATUS.RESERVED)).toBe(false);
    expect(isTerminalStatus(NOTE_STATUS.CONSUMED)).toBe(true);
    expect(isTerminalStatus(NOTE_STATUS.DESTROYED)).toBe(true);
    expect(isTerminalStatus(NOTE_STATUS.EXPIRED)).toBe(true);
  });

  it('permits valid lifecycle transitions', () => {
    const allowed = [
      [NOTE_STATUS.AVAILABLE, NOTE_STATUS.RESERVED],
      [NOTE_STATUS.AVAILABLE, NOTE_STATUS.DESTROYED],
      [NOTE_STATUS.AVAILABLE, NOTE_STATUS.EXPIRED],
      [NOTE_STATUS.RESERVED, NOTE_STATUS.RESERVED],
      [NOTE_STATUS.RESERVED, NOTE_STATUS.CONSUMED],
      [NOTE_STATUS.RESERVED, NOTE_STATUS.DESTROYED],
      [NOTE_STATUS.RESERVED, NOTE_STATUS.EXPIRED]
    ];

    for (const [from, to] of allowed) {
      expect(canTransition(from, to)).toBe(true);
      expect(() => assertValidTransition(from, to)).not.toThrow();
    }
  });

  it('forbids releasing RESERVED notes, reactivating terminal states, and invalid transitions', () => {
    const forbidden = [
      [NOTE_STATUS.RESERVED, NOTE_STATUS.AVAILABLE],
      [NOTE_STATUS.AVAILABLE, NOTE_STATUS.CONSUMED],
      [NOTE_STATUS.AVAILABLE, NOTE_STATUS.AVAILABLE],
      [NOTE_STATUS.CONSUMED, NOTE_STATUS.AVAILABLE],
      [NOTE_STATUS.CONSUMED, NOTE_STATUS.RESERVED],
      [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED],
      [NOTE_STATUS.CONSUMED, NOTE_STATUS.EXPIRED],
      [NOTE_STATUS.DESTROYED, NOTE_STATUS.AVAILABLE],
      [NOTE_STATUS.DESTROYED, NOTE_STATUS.RESERVED],
      [NOTE_STATUS.DESTROYED, NOTE_STATUS.CONSUMED],
      [NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED],
      [NOTE_STATUS.EXPIRED, NOTE_STATUS.AVAILABLE],
      [NOTE_STATUS.EXPIRED, NOTE_STATUS.RESERVED],
      [NOTE_STATUS.EXPIRED, NOTE_STATUS.CONSUMED],
      [NOTE_STATUS.EXPIRED, NOTE_STATUS.DESTROYED],
      ['UNKNOWN', NOTE_STATUS.AVAILABLE],
      ['toString', NOTE_STATUS.AVAILABLE],
      [null, NOTE_STATUS.AVAILABLE]
    ];

    for (const [from, to] of forbidden) {
      expect(canTransition(from, to)).toBe(false);
      expect(() => assertValidTransition(from, to)).toThrow(/Invalid note lifecycle transition/);
    }
  });
});

describe('Expiry, inactivity lease, and session access policy (Task 2.1)', () => {
  it('computes 24-hour note expiry and caps the 5-minute lease at expiresAt', () => {
    const createdAt = new Date('2026-12-29T00:00:00.000Z');
    const expiresAt = computeNoteExpiresAt(createdAt);
    expect(expiresAt.getTime()).toBe(createdAt.getTime() + NOTE_TTL_MS);

    // Normal claim well before 24-hour expiry gets full 5-minute lease
    const earlyClaim = new Date(createdAt.getTime() + HOUR_MS);
    expect(computeLeaseExpiry(earlyClaim, expiresAt).getTime()).toBe(
      earlyClaim.getTime() + PLAYBACK_LEASE_MS
    );

    // Late claim 2 minutes before expiry is hard-capped at expiresAt
    const lateClaim = new Date(expiresAt.getTime() - 2 * MIN_MS);
    expect(computeLeaseExpiry(lateClaim, expiresAt).getTime()).toBe(expiresAt.getTime());

    // Claim at or past expiresAt returns null
    expect(computeLeaseExpiry(expiresAt, expiresAt)).toBeNull();
    expect(computeLeaseExpiry(new Date(expiresAt.getTime() + 1000), expiresAt)).toBeNull();

    // Invalid inputs throw clearly
    expect(() => computeNoteExpiresAt('not-a-date')).toThrow(/Invalid createdAt/);
    expect(() => computeLeaseExpiry('bad', expiresAt)).toThrow(/Invalid current/);
    expect(() => computeLeaseExpiry(earlyClaim, 'bad')).toThrow(/Invalid expiresAt/);
    expect(() => computeLeaseExpiry(earlyClaim, expiresAt, 0)).toThrow(/Invalid playback lease/);
  });

  it('allows only the owning session within an active lease and renews up to expiresAt', () => {
    const createdAt = new Date('2026-12-29T00:00:00.000Z');
    const expiresAt = computeNoteExpiresAt(createdAt);
    const reservedAt = new Date(createdAt.getTime() + 10 * MIN_MS);
    const leaseExpiresAt = computeLeaseExpiry(reservedAt, expiresAt);

    const reservedNote = {
      status: NOTE_STATUS.RESERVED,
      isListened: false,
      createdAt,
      expiresAt,
      reservedAt,
      playbackLeaseExpiresAt: leaseExpiresAt
    };

    const duringLease = new Date(reservedAt.getTime() + 3 * MIN_MS);
    expect(canSessionAccessReservedNote(reservedNote, true, duringLease)).toBe(true);
    expect(canSessionAccessReservedNote(reservedNote, false, duringLease)).toBe(false);
    expect(canSessionAccessReservedNote(reservedNote, undefined, duringLease)).toBe(false);

    // Valid owning-session activity renews the 5-minute lease
    const renewed = renewLeaseForSession(reservedNote, true, duringLease);
    expect(renewed.getTime()).toBe(duringLease.getTime() + PLAYBACK_LEASE_MS);
    expect(renewLeaseForSession(reservedNote, false, duringLease)).toBeNull();

    // Once the lease expires, neither owning session nor another session can access
    const afterLease = new Date(leaseExpiresAt.getTime());
    expect(isLeaseExpired(reservedNote, afterLease)).toBe(true);
    expect(canSessionAccessReservedNote(reservedNote, true, afterLease)).toBe(false);
    expect(canSessionAccessReservedNote(reservedNote, false, afterLease)).toBe(false);
    expect(renewLeaseForSession(reservedNote, true, afterLease)).toBeNull();

    // Renewal near the 24-hour hard expiry caps at expiresAt
    const nearExpiry = new Date(expiresAt.getTime() - MIN_MS);
    const nearExpiryNote = {
      ...reservedNote,
      playbackLeaseExpiresAt: new Date(expiresAt.getTime() + 10 * MIN_MS) // even if lease exceeded
    };
    // Hard expiry overrides lease once reached
    expect(canSessionAccessReservedNote(nearExpiryNote, true, expiresAt)).toBe(false);
    expect(renewLeaseForSession(nearExpiryNote, true, nearExpiry).getTime()).toBe(
      expiresAt.getTime()
    );

    // Non-RESERVED states cannot use reserved-session access
    expect(
      canSessionAccessReservedNote({ ...reservedNote, status: NOTE_STATUS.AVAILABLE }, true, duringLease)
    ).toBe(false);
    expect(
      canSessionAccessReservedNote({ ...reservedNote, status: NOTE_STATUS.CONSUMED }, true, duringLease)
    ).toBe(false);
  });

  it('handles legacy records without status or expiresAt safely', () => {
    const now = new Date('2026-12-29T12:00:00.000Z');
    const recentCreatedAt = new Date(now.getTime() - 2 * HOUR_MS);
    const oldCreatedAt = new Date(now.getTime() - 25 * HOUR_MS);

    // Recent legacy available note
    const recentLegacy = { isListened: false, createdAt: recentCreatedAt };
    expect(getEffectiveNoteStatus(recentLegacy)).toBe(NOTE_STATUS.AVAILABLE);
    expect(getEffectiveExpiresAt(recentLegacy).getTime()).toBe(
      recentCreatedAt.getTime() + NOTE_TTL_MS
    );
    expect(isNoteExpired(recentLegacy, now)).toBe(false);
    expect(isNoteUnavailable(recentLegacy, now)).toBe(false);

    // Old legacy note without expiresAt MUST be treated as expired (no fresh 24h window)
    const oldLegacy = { isListened: false, createdAt: oldCreatedAt };
    expect(isNoteExpired(oldLegacy, now)).toBe(true);
    expect(isNoteUnavailable(oldLegacy, now)).toBe(true);

    // Legacy listened note without status MUST be treated as CONSUMED / unavailable
    const listenedLegacy = { isListened: true, createdAt: recentCreatedAt };
    expect(getEffectiveNoteStatus(listenedLegacy)).toBe(NOTE_STATUS.CONSUMED);
    expect(isNoteUnavailable(listenedLegacy, now)).toBe(true);

    // Even if status says AVAILABLE, legacy isListened: true blocks access
    const inconsistentLegacy = {
      status: NOTE_STATUS.AVAILABLE,
      isListened: true,
      createdAt: recentCreatedAt
    };
    expect(getEffectiveNoteStatus(inconsistentLegacy)).toBe(NOTE_STATUS.CONSUMED);
    expect(isNoteUnavailable(inconsistentLegacy, now)).toBe(true);
  });
});

describe('Lifecycle integration with API and MongoDB (Task 2.1)', () => {
  const seedRawNote = async (doc, audioContent = 'lifecycle-test-audio') => {
    const filename = path.basename(doc.filePath);
    fs.writeFileSync(path.join(getUploadsDir(), filename), audioContent);
    await Note.collection.insertOne(doc);
  };

  it('creates new notes in AVAILABLE state with explicit 24-hour expiresAt and session placeholders', async () => {
    const before = Date.now();
    const createRes = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer('test-audio-bytes'), {
        filename: 'note.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '4.2');
    const after = Date.now();

    expect(createRes.status).toBe(201);
    const noteId = createRes.body.id;

    const saved = await Note.findOne({ customId: noteId });
    expect(saved.status).toBe(NOTE_STATUS.AVAILABLE);
    expect(saved.isListened).toBe(false);
    expect(saved.reservedAt).toBeNull();
    expect(saved.playbackLeaseExpiresAt).toBeNull();
    // playbackSessionHash must not be selected by default
    expect(saved.playbackSessionHash).toBeUndefined();
    expect(saved.expiresAt).toBeInstanceOf(Date);
    expect(saved.expiresAt.getTime()).toBe(saved.createdAt.getTime() + NOTE_TTL_MS);
    expect(saved.createdAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(saved.createdAt.getTime()).toBeLessThanOrEqual(after);

    const getRes = await request(app).get(`/api/notes/${noteId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.note.status).toBe(NOTE_STATUS.AVAILABLE);
    expect(new Date(getRes.body.note.expiresAt).getTime()).toBe(saved.expiresAt.getTime());
    expect(getRes.body.note.isListened).toBe(false);
    expect(getRes.body.note.playbackSessionHash).toBeUndefined();
  });

  it.each(TERMINAL_STATUSES)(
    'rejects metadata and streaming requests for notes in terminal state %s',
    async (terminalStatus) => {
      const id = `term${terminalStatus.slice(0, 6).toLowerCase()}`;
      await seedRawNote({
        customId: id,
        filePath: path.join('uploads', `${id}.webm`),
        contentType: 'audio/webm',
        duration: 3,
        status: terminalStatus,
        isListened: terminalStatus === NOTE_STATUS.CONSUMED,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + HOUR_MS)
      });

      const getRes = await request(app).get(`/api/notes/${id}`);
      expect(getRes.status).toBe(404);
      expect(getRes.body).toEqual({ error: 'Message expired or destroyed' });

      const streamRes = await request(app).get(`/api/notes/${id}/stream`);
      expect(streamRes.status).toBe(404);
      expect(streamRes.body).toEqual({ error: 'Message expired or destroyed' });
    }
  );

  it('rejects metadata and streaming requests for notes past explicit expiresAt', async () => {
    await seedRawNote({
      customId: 'pastexp001',
      filePath: path.join('uploads', 'pastexp001.webm'),
      contentType: 'audio/webm',
      duration: 3,
      status: NOTE_STATUS.AVAILABLE,
      isListened: false,
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000)
    });

    expect((await request(app).get('/api/notes/pastexp001')).status).toBe(404);
    expect((await request(app).get('/api/notes/pastexp001/stream')).status).toBe(404);
  });

  it('rejects legacy records that are listened or older than 24 hours without status/expiresAt', async () => {
    await seedRawNote({
      customId: 'legold0001',
      filePath: path.join('uploads', 'legold0001.webm'),
      contentType: 'audio/webm',
      duration: 2,
      isListened: false,
      createdAt: new Date(Date.now() - 25 * HOUR_MS)
    });

    expect((await request(app).get('/api/notes/legold0001')).status).toBe(404);
    expect((await request(app).get('/api/notes/legold0001/stream')).status).toBe(404);

    await seedRawNote({
      customId: 'leglst0001',
      filePath: path.join('uploads', 'leglst0001.webm'),
      contentType: 'audio/webm',
      duration: 2,
      isListened: true,
      createdAt: new Date()
    });

    expect((await request(app).get('/api/notes/leglst0001')).status).toBe(404);
    expect((await request(app).get('/api/notes/leglst0001/stream')).status).toBe(404);
  });

  it('keeps legacy recent unlistened notes without status or expiresAt accessible', async () => {
    await seedRawNote({
      customId: 'legrec0001',
      filePath: path.join('uploads', 'legrec0001.webm'),
      contentType: 'audio/webm',
      duration: 2,
      isListened: false,
      createdAt: new Date(Date.now() - HOUR_MS)
    });

    const getRes = await request(app).get('/api/notes/legrec0001');
    expect(getRes.status).toBe(200);
    expect(getRes.body.note.status).toBe(NOTE_STATUS.AVAILABLE);
    expect(getRes.body.note.expiresAt).toBeTruthy();

    const claimRes = await request(app).post('/api/notes/legrec0001/claim');
    expect(claimRes.status).toBe(200);
    const cookiePair = claimRes.headers['set-cookie'][0].split(';')[0];

    const streamRes = await request(app)
      .get('/api/notes/legrec0001/stream')
      .set('Cookie', cookiePair);
    expect(streamRes.status).toBe(200);
  });
});
