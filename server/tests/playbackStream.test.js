import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import { PLAYBACK_COOKIE_NAME, hashPlaybackToken } from '../src/services/playbackService.js';

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

const binaryParser = (res, cb) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
};

const parseSetCookie = (setCookieHeader) => {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(header).toBeTruthy();
  const [nameValue, ...rest] = header.split(';').map((part) => part.trim());
  const eqIdx = nameValue.indexOf('=');
  const name = nameValue.slice(0, eqIdx);
  const value = decodeURIComponent(nameValue.slice(eqIdx + 1));
  const maxAgeDir = rest.find((d) => d.toLowerCase().startsWith('max-age='));
  const maxAge = maxAgeDir ? Number(maxAgeDir.split('=')[1]) : null;
  return { raw: header, rawCookiePair: nameValue, name, value, directives: rest, maxAge };
};

const seedNote = async (overrides = {}, audioBytes = '0123456789abcdefghij') => {
  const customId = overrides.customId || `str_${Math.random().toString(36).slice(2, 10)}`;
  const filename = `note-${customId}.webm`;
  const filePath = path.join(getUploadsDir(), filename);
  if (audioBytes !== null) {
    fs.writeFileSync(filePath, audioBytes);
  }
  const createdAt = overrides.createdAt || new Date();
  const doc = {
    customId,
    filePath: path.join('uploads', filename),
    contentType: 'audio/webm',
    duration: 10,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + NOTE_TTL_MS),
    ...overrides
  };
  await Note.collection.insertOne(doc);
  return { customId, doc, filePath, buffer: audioBytes !== null ? Buffer.from(audioBytes) : null };
};

const claimNote = async (customId) => {
  const res = await request(app).post(`/api/notes/${customId}/claim`);
  expect(res.status).toBe(200);
  return parseSetCookie(res.headers['set-cookie']);
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Session-bound audio streaming (Task 2.3)', () => {
  it('1. rejects streaming an AVAILABLE, unclaimed note with generic 404', async () => {
    const { customId } = await seedNote({ customId: 'unclaimed1' });

    const res = await request(app).get(`/api/notes/${customId}/stream`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('2. rejects streaming a RESERVED note when cookie is missing', async () => {
    const { customId } = await seedNote({ customId: 'nocookie01' });
    await claimNote(customId);

    const res = await request(app).get(`/api/notes/${customId}/stream`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('3. rejects streaming a RESERVED note with an invalid or forged cookie', async () => {
    const { customId } = await seedNote({ customId: 'forged0001' });
    await claimNote(customId);

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=forged-invalid-token`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('4. prevents a cookie belonging to note A from authorizing streaming note B', async () => {
    const noteA = await seedNote({ customId: 'noteA_0001' });
    const noteB = await seedNote({ customId: 'noteB_0001' });

    const cookieA = await claimNote(noteA.customId);
    await claimNote(noteB.customId);

    const res = await request(app)
      .get(`/api/notes/${noteB.customId}/stream`)
      .set('Cookie', cookieA.rawCookiePair);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('5. rejects expired lease even with the original owning token and does not renew it', async () => {
    const { customId } = await seedNote({ customId: 'explease_s' });
    const ownerCookie = await claimNote(customId);
    const expiredLease = new Date(Date.now() - 1000);

    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: expiredLease } }
    );

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', ownerCookie.rawCookiePair);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();

    const stored = await Note.findOne({ customId });
    expect(stored.playbackLeaseExpiresAt.getTime()).toBe(expiredLease.getTime());
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
  });

  it('6. rejects CONSUMED, DESTROYED, EXPIRED, and hard-expired notes even with matching token', async () => {
    const rawToken = 'matching-secret-token-for-terminal-test';
    const tokenHash = hashPlaybackToken(rawToken);
    const futureLease = new Date(Date.now() + PLAYBACK_LEASE_MS);

    for (const status of [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED]) {
      const id = `trm_${status.toLowerCase()}`;
      await seedNote({
        customId: id,
        status,
        isListened: status === NOTE_STATUS.CONSUMED,
        reservedAt: new Date(),
        playbackLeaseExpiresAt: futureLease,
        playbackSessionHash: tokenHash
      });

      const res = await request(app)
        .get(`/api/notes/${id}/stream`)
        .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Message expired or destroyed' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // Hard-expired note (past expiresAt) even with RESERVED status + future lease + matching hash
    await seedNote({
      customId: 'hardexp_st',
      status: NOTE_STATUS.RESERVED,
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000),
      reservedAt: new Date(Date.now() - 5000),
      playbackLeaseExpiresAt: futureLease,
      playbackSessionHash: tokenHash
    });

    const hardRes = await request(app)
      .get('/api/notes/hardexp_st/stream')
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`);
    expect(hardRes.status).toBe(404);
    expect(hardRes.body).toEqual({ error: 'Message expired or destroyed' });
  });

  it('7 & 13. allows valid owning session to stream 200 with exact bytes and Cache-Control: private, no-store', async () => {
    const { customId, buffer } = await seedNote({ customId: 'ownerok001' }, 'hello-vapormic-audio');
    const ownerCookie = await claimNote(customId);

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', ownerCookie.rawCookiePair)
      .buffer(true)
      .parse(binaryParser);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('audio/webm');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(Buffer.compare(res.body, buffer)).toBe(0);
  });

  it('8, 9 & 13. allows repeated Range requests, includes Cache-Control: private, no-store, and renews lease without rotating token', async () => {
    const { customId } = await seedNote({ customId: 'ownerrng01' }, '0123456789abcdefghij');
    const ownerCookie = await claimNote(customId);

    // Move lease down to 90 seconds remaining so renewal is visibly observable
    const shortLease = new Date(Date.now() + 90_000);
    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: shortLease } }
    );

    const range1 = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', ownerCookie.rawCookiePair)
      .set('Range', 'bytes=0-4')
      .buffer(true)
      .parse(binaryParser);

    expect(range1.status).toBe(206);
    expect(range1.headers['content-range']).toBe('bytes 0-4/20');
    expect(range1.headers['cache-control']).toBe('private, no-store');
    expect(range1.body.toString()).toBe('01234');

    const refreshedCookie = parseSetCookie(range1.headers['set-cookie']);
    expect(refreshedCookie.value).toBe(ownerCookie.value); // never rotated
    expect(refreshedCookie.directives).toContain('HttpOnly');
    expect(refreshedCookie.directives).toContain('SameSite=Lax');
    expect(refreshedCookie.directives).toContain(`Path=/api/notes/${customId}/`);
    expect(refreshedCookie.maxAge).toBeGreaterThan(90);
    expect(refreshedCookie.maxAge).toBeLessThanOrEqual(PLAYBACK_LEASE_MS / 1000);

    const storedAfterRange1 = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(storedAfterRange1.playbackLeaseExpiresAt.getTime()).toBeGreaterThan(
      shortLease.getTime()
    );
    expect(storedAfterRange1.playbackSessionHash).toBe(hashPlaybackToken(ownerCookie.value));

    const range2 = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', refreshedCookie.rawCookiePair)
      .set('Range', 'bytes=15-')
      .buffer(true)
      .parse(binaryParser);

    expect(range2.status).toBe(206);
    expect(range2.headers['content-range']).toBe('bytes 15-19/20');
    expect(range2.headers['cache-control']).toBe('private, no-store');
    expect(range2.body.toString()).toBe('fghij');
  });

  it('10. returns generic 404 (not 416 or file size) for unauthorized Range requests', async () => {
    const { customId } = await seedNote({ customId: 'unauthrng1' }, '0123456789');
    await claimNote(customId);

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Range', 'bytes=9999-');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['content-range']).toBeUndefined();
  });

  it('11. does not delete missing-file DB record when requested by an unauthorized caller', async () => {
    const { customId } = await seedNote(
      {
        customId: 'missunauth',
        status: NOTE_STATUS.RESERVED,
        reservedAt: new Date(),
        playbackLeaseExpiresAt: new Date(Date.now() + 5 * MIN_MS),
        playbackSessionHash: hashPlaybackToken('real-owner-token')
      },
      null
    );

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=wrong-token`);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    // Record must NOT be deleted by an unauthorized request
    expect(await Note.countDocuments({ customId })).toBe(1);
  });

  it('12. returns 400 for malformed note IDs on /stream', async () => {
    for (const badId of ['ab', 'a'.repeat(65), 'bad%20id']) {
      const res = await request(app).get(`/api/notes/${badId}/stream`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid note ID' });
    }
  });

  it('14. aborts streaming if lease expires or note becomes unavailable between verification and atomic renewal', async () => {
    const { customId } = await seedNote({ customId: 'race_ren01' }, 'secret-audio-bytes');
    const ownerCookie = await claimNote(customId);

    const originalFindOneAndUpdate = Note.findOneAndUpdate.bind(Note);
    vi.spyOn(Note, 'findOneAndUpdate').mockImplementationOnce(async (...args) => {
      // Simulate concurrent lease expiry occurring after initial read/verification
      await Note.collection.updateOne(
        { customId },
        { $set: { playbackLeaseExpiresAt: new Date(Date.now() - 1000) } }
      );
      return originalFindOneAndUpdate(...args);
    });

    const res = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
  });
});
