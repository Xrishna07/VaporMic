import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import {
  PLAYBACK_COOKIE_NAME,
  hashPlaybackToken,
  buildClearPlaybackCookie
} from '../src/services/playbackService.js';
import { SENDER_COOKIE_NAME, hashCapabilityToken } from '../src/services/tokenService.js';

const HOUR_MS = 60 * 60 * 1000;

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

const seedNote = async (overrides = {}, audioBytes = 'completion-test-audio') => {
  const customId = overrides.customId || `cmp_${Math.random().toString(36).slice(2, 10)}`;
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
    duration: 8,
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Secure playback completion and recoverable cleanup (Task 2.4)', () => {
  it('builds clear cookie with exact trailing-slash path and security attributes', () => {
    const devCookie = buildClearPlaybackCookie('clear_id01');
    expect(devCookie).toContain(`${PLAYBACK_COOKIE_NAME}=`);
    expect(devCookie).toContain('HttpOnly');
    expect(devCookie).toContain('SameSite=Lax');
    expect(devCookie).toContain('Path=/api/notes/clear_id01/');
    expect(devCookie).toContain('Max-Age=0');

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const prodCookie = buildClearPlaybackCookie('clear_id01');
      expect(prodCookie).toContain('Secure');
      expect(prodCookie).toContain('Path=/api/notes/clear_id01/');
      expect(prodCookie).toContain('Max-Age=0');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('completes a valid owning session, deletes file and DB record, clears cookie, and blocks reuse', async () => {
    const { customId, filePath } = await seedNote({ customId: 'comp_ok001' });
    const ownerCookie = await claimNote(customId);

    const completeRes = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(completeRes.status).toBe(200);
    expect(completeRes.body).toEqual({ success: true, status: NOTE_STATUS.CONSUMED });

    const clearCookie = parseSetCookie(completeRes.headers['set-cookie']);
    expect(clearCookie.name).toBe(PLAYBACK_COOKIE_NAME);
    expect(clearCookie.value).toBe('');
    expect(clearCookie.maxAge).toBe(0);
    expect(clearCookie.directives).toContain('HttpOnly');
    expect(clearCookie.directives).toContain('SameSite=Lax');
    expect(clearCookie.directives).toContain(`Path=/api/notes/${customId}/`);

    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);

    // Subsequent claim, stream, and repeated completion return generic 404
    expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/notes/${customId}/complete`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);
  });

  it('rejects missing, wrong, and cross-note cookies without affecting the owning session', async () => {
    const noteA = await seedNote({ customId: 'cmp_noteA1' });
    const noteB = await seedNote({ customId: 'cmp_noteB1' });
    const cookieA = await claimNote(noteA.customId);
    const cookieB = await claimNote(noteB.customId);

    // Missing cookie
    const missing = await request(app).post(`/api/notes/${noteB.customId}/complete`);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Message expired or destroyed' });

    // Wrong cookie
    const wrong = await request(app)
      .post(`/api/notes/${noteB.customId}/complete`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=wrong-session-token`);
    expect(wrong.status).toBe(404);
    expect(wrong.body).toEqual({ error: 'Message expired or destroyed' });

    // Cross-note cookie
    const cross = await request(app)
      .post(`/api/notes/${noteB.customId}/complete`)
      .set('Cookie', cookieA.rawCookiePair);
    expect(cross.status).toBe(404);
    expect(cross.body).toEqual({ error: 'Message expired or destroyed' });

    // Note B must still be RESERVED and streamable by owner B
    expect(fs.existsSync(noteB.filePath)).toBe(true);
    const storedB = await Note.findOne({ customId: noteB.customId });
    expect(storedB.status).toBe(NOTE_STATUS.RESERVED);
    const streamB = await request(app)
      .get(`/api/notes/${noteB.customId}/stream`)
      .set('Cookie', cookieB.rawCookiePair);
    expect(streamB.status).toBe(200);
  });

  it('rejects unclaimed AVAILABLE notes, expired leases, and hard-expired notes on /complete', async () => {
    const avail = await seedNote({ customId: 'cmp_avail1' });
    expect((await request(app).post(`/api/notes/${avail.customId}/complete`)).status).toBe(404);
    expect(fs.existsSync(avail.filePath)).toBe(true);

    // Expired lease
    const expLease = await seedNote({ customId: 'cmp_expls1' });
    const leaseCookie = await claimNote(expLease.customId);
    await Note.collection.updateOne(
      { customId: expLease.customId },
      { $set: { playbackLeaseExpiresAt: new Date(Date.now() - 1000) } }
    );
    expect(
      (
        await request(app)
          .post(`/api/notes/${expLease.customId}/complete`)
          .set('Cookie', leaseCookie.rawCookiePair)
      ).status
    ).toBe(404);
    expect((await Note.findOne({ customId: expLease.customId })).status).toBe(NOTE_STATUS.RESERVED);

    // Hard-expired note (even with future lease + matching hash)
    const rawToken = 'hard-expired-complete-token';
    await seedNote({
      customId: 'cmp_hardex',
      status: NOTE_STATUS.RESERVED,
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000),
      reservedAt: new Date(Date.now() - 5000),
      playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
      playbackSessionHash: hashPlaybackToken(rawToken)
    });
    expect(
      (
        await request(app)
          .post('/api/notes/cmp_hardex/complete')
          .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`)
      ).status
    ).toBe(404);
  });

  it('handles concurrent completion requests safely without orphans or crashes', async () => {
    const { customId, filePath } = await seedNote({ customId: 'cmp_race01' });
    const ownerCookie = await claimNote(customId);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/notes/${customId}/complete`)
          .set('Cookie', ownerCookie.rawCookiePair)
      )
    );

    const statuses = responses.map((r) => r.status);
    expect(statuses.every((s) => s === 200 || s === 404)).toBe(true);
    expect(statuses).toContain(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('marks CONSUMED immediately on unlink failure, blocks playback, retains cookie, and allows cleanup-only retry even after lease expiry', async () => {
    const { customId, filePath } = await seedNote({ customId: 'cmp_eacces' });
    const ownerCookie = await claimNote(customId);

    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      const err = new Error('Permission denied');
      err.code = 'EACCES';
      throw err;
    });

    const failRes = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(failRes.status).toBe(500);
    expect(failRes.body.error).not.toContain(filePath);
    // Cookie retained temporarily for cleanup retry
    expect(failRes.headers['set-cookie']).toBeUndefined();

    // Terminal state enforced immediately: NEVER claimable or streamable again
    const retained = await Note.findOne({ customId });
    expect(retained.status).toBe(NOTE_STATUS.CONSUMED);
    expect(retained.isListened).toBe(true);
    expect(retained.consumedAt).toBeInstanceOf(Date);
    expect(retained.playbackLeaseExpiresAt).toBeNull();
    expect(retained.cleanupPending).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);

    expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);

    // Wrong cookie cannot trigger cleanup retry
    expect(
      (
        await request(app)
          .post(`/api/notes/${customId}/complete`)
          .set('Cookie', `${PLAYBACK_COOKIE_NAME}=other-session`)
      ).status
    ).toBe(404);

    // Authorized cleanup-only retry succeeds (even though lease is null/expired)
    unlinkSpy.mockRestore();
    const retryRes = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(retryRes.status).toBe(200);
    expect(retryRes.body).toEqual({ success: true, status: NOTE_STATUS.CONSUMED });
    expect(parseSetCookie(retryRes.headers['set-cookie']).maxAge).toBe(0);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('recovers cleanly when MongoDB deleteOne fails after physical file unlink succeeds', async () => {
    const { customId, filePath } = await seedNote({ customId: 'cmp_dbfail' });
    const ownerCookie = await claimNote(customId);

    const deleteSpy = vi.spyOn(Note, 'deleteOne').mockRejectedValueOnce(new Error('DB write error'));

    const failRes = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(failRes.status).toBe(500);
    expect(failRes.headers['set-cookie']).toBeUndefined();
    expect(fs.existsSync(filePath)).toBe(false);

    const retained = await Note.findOne({ customId });
    expect(retained.status).toBe(NOTE_STATUS.CONSUMED);
    expect(retained.cleanupPending).toBe(true);
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);

    // Retry sees ENOENT and completes DB deletion cleanly
    deleteSpy.mockRestore();
    const retryRes = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(retryRes.status).toBe(200);
    expect(parseSetCookie(retryRes.headers['set-cookie']).maxAge).toBe(0);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('treats ENOENT during /complete as already deleted and clears cookie', async () => {
    const { customId, filePath } = await seedNote({ customId: 'cmp_enoent' });
    const ownerCookie = await claimNote(customId);
    fs.unlinkSync(filePath);

    const res = await request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, status: NOTE_STATUS.CONSUMED });
    expect(parseSetCookie(res.headers['set-cookie']).maxAge).toBe(0);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('transitions /destroy to DESTROYED before unlink so failed deletion leaves note inaccessible', async () => {
    const rawSenderToken = 'sender-token-eacces-test';
    const senderCookiePair = `${SENDER_COOKIE_NAME}=${rawSenderToken}`;
    const { customId, filePath } = await seedNote({
      customId: 'dst_eacces',
      senderTokenHash: hashCapabilityToken(rawSenderToken)
    });
    const ownerCookie = await claimNote(customId);

    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      const err = new Error('Permission denied');
      err.code = 'EACCES';
      throw err;
    });

    const failRes = await request(app)
      .post(`/api/notes/${customId}/destroy`)
      .set('Cookie', senderCookiePair);
    expect(failRes.status).toBe(500);
    expect(failRes.body.error).not.toContain(filePath);

    const retained = await Note.findOne({ customId });
    expect(retained.status).toBe(NOTE_STATUS.DESTROYED);
    expect(retained.isListened).toBe(true);
    expect(retained.destroyedAt).toBeInstanceOf(Date);
    expect(retained.cleanupPending).toBe(true);
    expect(fs.existsSync(filePath)).toBe(true);

    // Must be permanently inaccessible to claim and stream
    expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookie.rawCookiePair)
      ).status
    ).toBe(404);

    // Retry clears both file and record
    unlinkSpy.mockRestore();
    const retryRes = await request(app)
      .post(`/api/notes/${customId}/destroy`)
      .set('Cookie', senderCookiePair);
    expect(retryRes.status).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('handles concurrent /complete and /destroy consistently without orphans', async () => {
    const rawSenderToken = 'sender-token-concurrent-test';
    const senderCookiePair = `${SENDER_COOKIE_NAME}=${rawSenderToken}`;
    const { customId, filePath } = await seedNote({
      customId: 'cmp_vs_dst',
      senderTokenHash: hashCapabilityToken(rawSenderToken)
    });
    const ownerCookie = await claimNote(customId);

    const [completeRes, destroyRes] = await Promise.all([
      request(app)
        .post(`/api/notes/${customId}/complete`)
        .set('Cookie', ownerCookie.rawCookiePair),
      request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair)
    ]);

    expect([200, 404]).toContain(completeRes.status);
    expect([200, 404]).toContain(destroyRes.status);
    expect([completeRes.status, destroyRes.status]).toContain(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('returns 400 for malformed note IDs on /complete', async () => {
    for (const badId of ['ab', 'a'.repeat(65), 'bad%20id']) {
      const res = await request(app).post(`/api/notes/${badId}/complete`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid note ID' });
    }
  });
});
