import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { connectDB, disconnectDB, isDatabaseReady } from '../src/config/db.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import { PLAYBACK_COOKIE_NAME, hashPlaybackToken } from '../src/services/playbackService.js';

const HOUR_MS = 60 * 60 * 1000;
const TEST_DB_URI = process.env.MONGODB_URI;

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

const seedNote = async (overrides = {}, audioBytes = 'heartbeat-test-audio') => {
  const customId = overrides.customId || `hb_${Math.random().toString(36).slice(2, 10)}`;
  const filename = `note-${customId}.webm`;
  const filePath = path.join(getUploadsDir(), filename);
  fs.writeFileSync(filePath, audioBytes);

  const createdAt = overrides.createdAt || new Date();
  const doc = {
    customId,
    filePath: path.join('uploads', filename),
    contentType: 'audio/webm',
    duration: 420, // 7-minute long recording
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    consumedAt: null,
    destroyedAt: null,
    cleanupPending: false,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + NOTE_TTL_MS),
    ...overrides
  };

  await Note.collection.insertOne(doc);
  return { customId, doc, filePath };
};

const claimNote = async (customId) => {
  const res = await request(app).post(`/api/notes/${customId}/claim`);
  expect(res.status).toBe(200);
  return parseSetCookie(res.headers['set-cookie']);
};

const ensureTestDbConnected = async () => {
  if (!isDatabaseReady()) {
    await connectDB(TEST_DB_URI);
  }
  if (mongoose.connection.name !== 'vapormic_test') {
    throw new Error(
      `[Test Safety] Expected vapormic_test, connected to "${mongoose.connection.name}"`
    );
  }
};

afterEach(async () => {
  vi.restoreAllMocks();
  await ensureTestDbConnected();
});

describe('Authenticated playback heartbeat (Task 2.4b)', () => {
  it('renews an active owning session lease and refreshes HttpOnly cookie without rotating token', async () => {
    const { customId } = await seedNote({ customId: 'hb_ok00001' });
    const ownerCookie = await claimNote(customId);

    // Move lease down to 60 seconds remaining
    const shortLease = new Date(Date.now() + 60_000);
    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: shortLease } }
    );

    const res = await request(app)
      .post(`/api/notes/${customId}/heartbeat`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(new Date(res.body.playbackLeaseExpiresAt).getTime()).toBeGreaterThan(
      shortLease.getTime()
    );

    const refreshed = parseSetCookie(res.headers['set-cookie']);
    expect(refreshed.name).toBe(PLAYBACK_COOKIE_NAME);
    expect(refreshed.value).toBe(ownerCookie.value); // never rotated
    expect(refreshed.directives).toContain('HttpOnly');
    expect(refreshed.directives).toContain('SameSite=Lax');
    expect(refreshed.directives).toContain(`Path=/api/notes/${customId}/`);
    expect(refreshed.maxAge).toBeGreaterThan(60);
    expect(refreshed.maxAge).toBeLessThanOrEqual(PLAYBACK_LEASE_MS / 1000);

    const stored = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(stored.playbackSessionHash).toBe(hashPlaybackToken(ownerCookie.value));
  });

  it('caps renewed lease strictly at the 24-hour hard expiresAt', async () => {
    const createdAt = new Date(Date.now() - (NOTE_TTL_MS - 120_000));
    const expiresAt = new Date(createdAt.getTime() + NOTE_TTL_MS);
    const { customId } = await seedNote({
      customId: 'hb_cap0001',
      createdAt,
      expiresAt
    });
    const ownerCookie = await claimNote(customId);

    const res = await request(app)
      .post(`/api/notes/${customId}/heartbeat`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(res.status).toBe(200);
    expect(new Date(res.body.playbackLeaseExpiresAt).getTime()).toBe(expiresAt.getTime());
    const refreshed = parseSetCookie(res.headers['set-cookie']);
    expect(refreshed.maxAge).toBeLessThanOrEqual(120);
  });

  it('rejects missing, wrong, and cross-note cookies with generic 404', async () => {
    const noteA = await seedNote({ customId: 'hb_noteA01' });
    const noteB = await seedNote({ customId: 'hb_noteB01' });
    const cookieA = await claimNote(noteA.customId);
    await claimNote(noteB.customId);

    const shortLease = new Date(Date.now() + 60_000);
    await Note.collection.updateOne(
      { customId: noteB.customId },
      { $set: { playbackLeaseExpiresAt: shortLease } }
    );

    const missing = await request(app).post(`/api/notes/${noteB.customId}/heartbeat`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Message expired or destroyed' });
    expect(missing.headers['set-cookie']).toBeUndefined();

    const wrong = await request(app)
      .post(`/api/notes/${noteB.customId}/heartbeat`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=forged-token`);
    expect(wrong.status).toBe(404);
    expect(wrong.body).toEqual({ error: 'Message expired or destroyed' });
    expect(wrong.headers['set-cookie']).toBeUndefined();

    const cross = await request(app)
      .post(`/api/notes/${noteB.customId}/heartbeat`)
      .set('Cookie', cookieA.rawCookiePair);
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual({ error: 'Message expired or destroyed' });
    expect(cross.headers['set-cookie']).toBeUndefined();

    // Ensure noteB lease was not modified by unauthorized attempts
    const storedB = await Note.findOne({ customId: noteB.customId });
    expect(storedB.playbackLeaseExpiresAt.getTime()).toBe(shortLease.getTime());
  });

  it('rejects unclaimed AVAILABLE notes, expired leases, terminal states, and hard-expired notes', async () => {
    // Unclaimed AVAILABLE
    const avail = await seedNote({ customId: 'hb_avail01' });
    expect((await request(app).post(`/api/notes/${avail.customId}/heartbeat`)).status).toBe(404);

    // Expired lease (even with owning token)
    const expLease = await seedNote({ customId: 'hb_expls01' });
    const leaseCookie = await claimNote(expLease.customId);
    const expiredAt = new Date(Date.now() - 1000);
    await Note.collection.updateOne(
      { customId: expLease.customId },
      { $set: { playbackLeaseExpiresAt: expiredAt } }
    );

    const expRes = await request(app)
      .post(`/api/notes/${expLease.customId}/heartbeat`)
      .set('Cookie', leaseCookie.rawCookiePair);
    expect(expRes.status).toBe(404);
    expect(expRes.headers['set-cookie']).toBeUndefined();
    expect((await Note.findOne({ customId: expLease.customId })).playbackLeaseExpiresAt.getTime()).toBe(
      expiredAt.getTime()
    );

    // Terminal states with matching token + future lease
    const rawToken = 'matching-heartbeat-terminal-token';
    const tokenHash = hashPlaybackToken(rawToken);
    for (const status of [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED]) {
      const id = `hb_t_${status.toLowerCase()}`;
      await seedNote({
        customId: id,
        status,
        isListened: status === NOTE_STATUS.CONSUMED,
        reservedAt: new Date(),
        playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
        playbackSessionHash: tokenHash
      });
      const res = await request(app)
        .post(`/api/notes/${id}/heartbeat`)
        .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`);
      expect(res.status).toBe(404);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // Hard-expired note even with RESERVED status + future lease + matching hash
    await seedNote({
      customId: 'hb_hardex1',
      status: NOTE_STATUS.RESERVED,
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000),
      reservedAt: new Date(Date.now() - 5000),
      playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
      playbackSessionHash: tokenHash
    });
    const hardRes = await request(app)
      .post('/api/notes/hb_hardex1/heartbeat')
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`);
    expect(hardRes.status).toBe(404);
    expect(hardRes.headers['set-cookie']).toBeUndefined();
  });

  it('returns 400 for malformed note IDs and 503 when MongoDB is unavailable', async () => {
    for (const badId of ['ab', 'a'.repeat(65), 'bad%20id']) {
      const res = await request(app).post(`/api/notes/${badId}/heartbeat`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid note ID' });
    }

    await disconnectDB();
    try {
      const res = await request(app).post('/api/notes/valid_id01/heartbeat');
      expect(res.status).toBe(503);
      expect(res.body.error).toMatch(/Database is currently unavailable/i);
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('never reopens a consumed note under concurrent heartbeat and completion requests', async () => {
    const { customId, filePath } = await seedNote({ customId: 'hb_vs_cmp1' });
    const ownerCookie = await claimNote(customId);

    const [hbRes, completeRes] = await Promise.all([
      request(app)
        .post(`/api/notes/${customId}/heartbeat`)
        .set('Cookie', ownerCookie.rawCookiePair),
      request(app)
        .post(`/api/notes/${customId}/complete`)
        .set('Cookie', ownerCookie.rawCookiePair)
    ]);

    expect([200, 404]).toContain(hbRes.status);
    expect(completeRes.status).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);

    // Subsequent heartbeat, claim, and stream MUST all return 404
    expect(
      (
        await request(app)
          .post(`/api/notes/${customId}/heartbeat`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);
    expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);
  });
});
