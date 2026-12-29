import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import {
  PLAYBACK_COOKIE_NAME,
  getPlaybackCookiePath,
  hashPlaybackToken,
  verifySessionHash,
  extractPlaybackToken,
  buildPlaybackCookie,
  isValidNoteId
} from '../src/services/playbackService.js';

const HOUR_MS = 60 * 60 * 1000;
const MIN_MS = 60 * 1000;

const parseSetCookie = (setCookieHeader) => {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(header).toBeTruthy();
  const [nameValue, ...rest] = header.split(';').map((part) => part.trim());
  const eqIdx = nameValue.indexOf('=');
  const name = nameValue.slice(0, eqIdx);
  const value = decodeURIComponent(nameValue.slice(eqIdx + 1));
  const rawCookiePair = nameValue;
  const maxAgeDir = rest.find((d) => d.toLowerCase().startsWith('max-age='));
  const maxAge = maxAgeDir ? Number(maxAgeDir.split('=')[1]) : null;
  return { raw: header, rawCookiePair, name, value, directives: rest, maxAge };
};

const seedAvailableNote = async (overrides = {}, audioBytes = 'claim-test-audio') => {
  const customId = overrides.customId || `clm_${Math.random().toString(36).slice(2, 10)}`;
  const filename = `note-${customId}.webm`;
  fs.writeFileSync(path.join(getUploadsDir(), filename), audioBytes);

  const createdAt = overrides.createdAt || new Date();
  const doc = {
    customId,
    filePath: path.join('uploads', filename),
    contentType: 'audio/webm',
    duration: 12,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + NOTE_TTL_MS),
    ...overrides
  };

  await Note.collection.insertOne(doc);
  return { customId, doc, filePath: path.join(getUploadsDir(), filename) };
};

describe('Atomic playback claim service & endpoint (Task 2.2)', () => {
  it('validates note IDs and builds HttpOnly scoped cookies with safe Max-Age', () => {
    expect(isValidNoteId('Abc_123-xy')).toBe(true);
    expect(isValidNoteId('legrec0001')).toBe(true);
    expect(isValidNoteId('abc')).toBe(false); // too short
    expect(isValidNoteId('a'.repeat(65))).toBe(false); // too long
    expect(isValidNoteId('bad/id')).toBe(false);
    expect(isValidNoteId('bad id')).toBe(false);
    expect(isValidNoteId('bad;id')).toBe(false);
    expect(isValidNoteId('$where')).toBe(false);

    const now = new Date('2026-12-29T00:00:00.000Z');
    const cookie = buildPlaybackCookie({
      noteId: 'claim_1234',
      token: 'tok_abc',
      leaseExpiresAt: new Date(now.getTime() + 90_500),
      now
    });

    expect(cookie).toContain(`${PLAYBACK_COOKIE_NAME}=tok_abc`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/api/notes/claim_1234/');
    expect(cookie).toContain('Max-Age=90');

    expect(extractPlaybackToken({ headers: { cookie: `${PLAYBACK_COOKIE_NAME}=tok_abc; other=1` } })).toBe('tok_abc');
    expect(verifySessionHash(hashPlaybackToken('tok_abc'), hashPlaybackToken('tok_abc'))).toBe(true);
    expect(verifySessionHash(hashPlaybackToken('tok_abc'), hashPlaybackToken('tok_xyz'))).toBe(false);
  });

  it('prevents cookie path prefix collisions across note IDs sharing a prefix (RFC 6265)', () => {
    // RFC 6265 Section 5.1.4 path-match rule
    const rfc6265PathMatches = (requestPath, cookiePath) => {
      if (requestPath === cookiePath) return true;
      if (requestPath.startsWith(cookiePath)) {
        if (cookiePath.endsWith('/')) return true;
        if (requestPath[cookiePath.length] === '/') return true;
      }
      return false;
    };

    const noteId = 'abc123';
    const cookiePath = getPlaybackCookiePath(noteId);
    expect(cookiePath).toBe('/api/notes/abc123/');
    expect(cookiePath.endsWith('/')).toBe(true);

    // Covers the owning note's sub-routes
    expect(rfc6265PathMatches('/api/notes/abc123/claim', cookiePath)).toBe(true);
    expect(rfc6265PathMatches('/api/notes/abc123/stream', cookiePath)).toBe(true);

    // Does NOT prefix-match longer note IDs sharing the same prefix
    expect(rfc6265PathMatches('/api/notes/abc1234/claim', cookiePath)).toBe(false);
    expect(rfc6265PathMatches('/api/notes/abc1234/stream', cookiePath)).toBe(false);
    expect(rfc6265PathMatches('/api/notes/abc123_other/stream', cookiePath)).toBe(false);
  });

  it('first claim succeeds, stores only SHA-256 hash, sets HttpOnly cookie, and hides secrets', async () => {
    const { customId } = await seedAvailableNote({ customId: 'firstclm01' });

    const res = await request(app).post(`/api/notes/${customId}/claim`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.note.id).toBe(customId);
    expect(res.body.note.status).toBe(NOTE_STATUS.RESERVED);
    expect(res.body.note.playbackSessionHash).toBeUndefined();

    const parsed = parseSetCookie(res.headers['set-cookie']);
    expect(parsed.name).toBe(PLAYBACK_COOKIE_NAME);
    expect(parsed.value.length).toBeGreaterThanOrEqual(43); // 32 bytes base64url
    expect(parsed.directives).toContain('HttpOnly');
    expect(parsed.directives).toContain('SameSite=Lax');
    expect(parsed.directives).toContain(`Path=/api/notes/${customId}/`);
    expect(parsed.maxAge).toBeGreaterThan(0);
    expect(parsed.maxAge).toBeLessThanOrEqual(PLAYBACK_LEASE_MS / 1000);

    // Raw token must never appear in response body
    expect(JSON.stringify(res.body)).not.toContain(parsed.value);

    // Verify DB stores ONLY SHA-256 hash, never raw token
    const stored = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(stored.reservedAt).toBeInstanceOf(Date);
    expect(stored.playbackLeaseExpiresAt).toBeInstanceOf(Date);
    expect(stored.playbackSessionHash).not.toBe(parsed.value);
    expect(stored.playbackSessionHash).toBe(hashPlaybackToken(parsed.value));

    // Default projection keeps playbackSessionHash hidden
    const defaultProj = await Note.findOne({ customId });
    expect(defaultProj.playbackSessionHash).toBeUndefined();
  });

  it('rejects a second independent claim with generic 404 and preserves owner hash', async () => {
    const { customId } = await seedAvailableNote({ customId: 'secondclm1' });

    const firstRes = await request(app).post(`/api/notes/${customId}/claim`);
    expect(firstRes.status).toBe(200);
    const firstCookie = parseSetCookie(firstRes.headers['set-cookie']);
    const firstStored = await Note.findOne({ customId }).select('+playbackSessionHash');

    // No cookie
    const secondRes = await request(app).post(`/api/notes/${customId}/claim`);
    expect(secondRes.status).toBe(404);
    expect(secondRes.body).toEqual({ error: 'Message expired or destroyed' });
    expect(secondRes.headers['set-cookie']).toBeUndefined();

    // Wrong cookie
    const wrongCookieRes = await request(app)
      .post(`/api/notes/${customId}/claim`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=wrong-session-token`);
    expect(wrongCookieRes.status).toBe(404);
    expect(wrongCookieRes.body).toEqual({ error: 'Message expired or destroyed' });
    expect(wrongCookieRes.headers['set-cookie']).toBeUndefined();

    const after = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(after.playbackSessionHash).toBe(firstStored.playbackSessionHash);
    expect(after.playbackSessionHash).toBe(hashPlaybackToken(firstCookie.value));
  });

  it('allows exactly one winner under 10 simultaneous competing claims', async () => {
    const { customId } = await seedAvailableNote({ customId: 'raceclm001' });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => request(app).post(`/api/notes/${customId}/claim`))
    );

    const winners = responses.filter((r) => r.status === 200);
    const losers = responses.filter((r) => r.status === 404);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(9);

    const winnerCookie = parseSetCookie(winners[0].headers['set-cookie']);
    for (const loser of losers) {
      expect(loser.body).toEqual({ error: 'Message expired or destroyed' });
      expect(loser.headers['set-cookie']).toBeUndefined();
    }

    const stored = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(stored.playbackSessionHash).toBe(hashPlaybackToken(winnerCookie.value));
  });

  it('allows the original listener to renew an active lease without rotating the token', async () => {
    const { customId } = await seedAvailableNote({ customId: 'ownerren01' });

    const initialRes = await request(app).post(`/api/notes/${customId}/claim`);
    expect(initialRes.status).toBe(200);
    const initialCookie = parseSetCookie(initialRes.headers['set-cookie']);

    // Simulate 3 minutes elapsed (2 minutes remaining on the 5-minute lease)
    const oldLease = new Date(Date.now() + 2 * MIN_MS);
    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: oldLease } }
    );

    const renewRes = await request(app)
      .post(`/api/notes/${customId}/claim`)
      .set('Cookie', initialCookie.rawCookiePair);

    expect(renewRes.status).toBe(200);
    const renewedCookie = parseSetCookie(renewRes.headers['set-cookie']);

    // Token must be reused, not rotated
    expect(renewedCookie.value).toBe(initialCookie.value);
    expect(new Date(renewRes.body.note.playbackLeaseExpiresAt).getTime()).toBeGreaterThan(
      oldLease.getTime()
    );
  });

  it('never renews an expired lease and never lets another listener take it over', async () => {
    const { customId } = await seedAvailableNote({ customId: 'explease01' });

    const initialRes = await request(app).post(`/api/notes/${customId}/claim`);
    expect(initialRes.status).toBe(200);
    const ownerCookie = parseSetCookie(initialRes.headers['set-cookie']);

    // Expire the inactivity lease while keeping note within 24h TTL
    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: new Date(Date.now() - 1000) } }
    );

    // Original owner cannot renew expired lease
    const ownerRetry = await request(app)
      .post(`/api/notes/${customId}/claim`)
      .set('Cookie', ownerCookie.rawCookiePair);
    expect(ownerRetry.status).toBe(404);
    expect(ownerRetry.headers['set-cookie']).toBeUndefined();

    // Another listener cannot take over expired reservation
    const otherAttempt = await request(app).post(`/api/notes/${customId}/claim`);
    expect(otherAttempt.status).toBe(404);
    expect(otherAttempt.headers['set-cookie']).toBeUndefined();

    // Status remains RESERVED (never reverts to AVAILABLE)
    const stored = await Note.findOne({ customId });
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
  });

  it('caps lease expiry at the 24-hour hard expiresAt and rejects expired/terminal notes', async () => {
    const nearExpiryCreatedAt = new Date(Date.now() - (NOTE_TTL_MS - 90_000));
    const nearExpiry = new Date(nearExpiryCreatedAt.getTime() + NOTE_TTL_MS);
    await seedAvailableNote({
      customId: 'capexp0001',
      createdAt: nearExpiryCreatedAt,
      expiresAt: nearExpiry
    });

    const capRes = await request(app).post('/api/notes/capexp0001/claim');
    expect(capRes.status).toBe(200);
    const capCookie = parseSetCookie(capRes.headers['set-cookie']);
    expect(new Date(capRes.body.note.playbackLeaseExpiresAt).getTime()).toBe(nearExpiry.getTime());
    expect(capCookie.maxAge).toBeLessThanOrEqual(90);

    // Expired note cannot be claimed
    await seedAvailableNote({
      customId: 'expired001',
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000)
    });
    expect((await request(app).post('/api/notes/expired001/claim')).status).toBe(404);

    // Terminal states cannot be claimed
    for (const status of [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED]) {
      const id = `term_${status.toLowerCase()}`;
      await seedAvailableNote({ customId: id, status });
      const res = await request(app).post(`/api/notes/${id}/claim`);
      expect(res.status).toBe(404);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // Legacy listened note cannot be claimed
    await Note.collection.insertOne({
      customId: 'leglst_clm',
      filePath: path.join('uploads', 'leglst_clm.webm'),
      contentType: 'audio/webm',
      duration: 3,
      isListened: true,
      createdAt: new Date()
    });
    expect((await request(app).post('/api/notes/leglst_clm/claim')).status).toBe(404);
  });

  it('supports claiming a recent legacy note without status or expiresAt', async () => {
    const filename = 'legavail_clm.webm';
    fs.writeFileSync(path.join(getUploadsDir(), filename), 'legacy-audio');
    const createdAt = new Date(Date.now() - HOUR_MS);
    await Note.collection.insertOne({
      customId: 'legavail01',
      filePath: path.join('uploads', filename),
      contentType: 'audio/webm',
      duration: 3,
      isListened: false,
      createdAt
    });

    const res = await request(app).post('/api/notes/legavail01/claim');
    expect(res.status).toBe(200);
    expect(res.body.note.status).toBe(NOTE_STATUS.RESERVED);
    expect(new Date(res.body.note.expiresAt).getTime()).toBe(createdAt.getTime() + NOTE_TTL_MS);
    expect(res.headers['set-cookie']).toBeTruthy();
  });

  it('keeps GET /api/notes/:id strictly read-only (never claims playback)', async () => {
    const { customId } = await seedAvailableNote({ customId: 'getno_clm1' });

    const getRes1 = await request(app).get(`/api/notes/${customId}`);
    const getRes2 = await request(app).get(`/api/notes/${customId}`);
    expect(getRes1.status).toBe(200);
    expect(getRes2.status).toBe(200);
    expect(getRes1.headers['set-cookie']).toBeUndefined();
    expect(getRes1.body.note.status).toBe(NOTE_STATUS.AVAILABLE);

    const stored = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(stored.status).toBe(NOTE_STATUS.AVAILABLE);
    expect(stored.reservedAt).toBeNull();
    expect(stored.playbackLeaseExpiresAt).toBeNull();
    expect(stored.playbackSessionHash).toBeNull();
  });

  it('does not issue playback credentials when the audio file is missing on disk', async () => {
    await Note.collection.insertOne({
      customId: 'missfile01',
      filePath: path.join('uploads', 'no-such-file.webm'),
      contentType: 'audio/webm',
      duration: 3,
      status: NOTE_STATUS.AVAILABLE,
      isListened: false,
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + HOUR_MS)
    });

    const res = await request(app).post('/api/notes/missfile01/claim');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await Note.countDocuments({ customId: 'missfile01' })).toBe(0);
  });

  it('rejects malformed note IDs with 400 and malformed JSON bodies with 400', async () => {
    for (const badId of ['ab', 'a'.repeat(65), 'bad%20id']) {
      const res = await request(app).post(`/api/notes/${badId}/claim`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid note ID' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    const badJson = await request(app)
      .post('/api/notes/valid_id01/claim')
      .set('Content-Type', 'application/json')
      .send('{"bad": }');
    expect(badJson.status).toBe(400);
    expect(badJson.body).toEqual({ error: 'Invalid JSON payload' });
  });
});
