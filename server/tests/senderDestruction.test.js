import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import {
  SENDER_COOKIE_NAME,
  generateCapabilityToken,
  hashCapabilityToken
} from '../src/services/tokenService.js';
import { PLAYBACK_COOKIE_NAME } from '../src/services/playbackService.js';
import { runExpirySweep } from '../src/services/expiryService.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';

const HOUR_MS = 60 * 60 * 1000;

const parseSetCookie = (setCookieHeader) => {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(header).toBeTruthy();
  const [nameValue, ...rest] = header.split(';').map((part) => part.trim());
  const eqIdx = nameValue.indexOf('=');
  const name = nameValue.slice(0, eqIdx);
  const value = decodeURIComponent(nameValue.slice(eqIdx + 1));
  const pathDir = rest.find((d) => d.toLowerCase().startsWith('path='));
  const maxAgeDir = rest.find((d) => d.toLowerCase().startsWith('max-age='));
  return {
    raw: header,
    rawCookiePair: nameValue,
    name,
    value,
    directives: rest,
    path: pathDir ? pathDir.slice(5) : null,
    maxAge: maxAgeDir ? Number(maxAgeDir.split('=')[1]) : null
  };
};

const uploadNote = async (audioBytes = 'sender-destroy-audio') => {
  const res = await request(app)
    .post('/api/notes')
    .attach('audio', makeSyntheticWebmBuffer(audioBytes), {
      filename: 'voice.webm',
      contentType: 'audio/webm'
    })
    .field('duration', '10');
  expect(res.status).toBe(201);
  const senderCookie = parseSetCookie(res.headers['set-cookie']);
  const doc = await Note.findOne({ customId: res.body.id });
  const filePath = path.join(getUploadsDir(), path.basename(doc.filePath));
  return { noteId: res.body.id, senderCookie, doc, filePath };
};

const claimNote = async (noteId) => {
  const res = await request(app).post(`/api/notes/${noteId}/claim`);
  expect(res.status).toBe(200);
  return parseSetCookie(res.headers['set-cookie']);
};

const seedDirectNote = async (overrides = {}, audioBytes = 'direct-destroy-audio') => {
  const customId = overrides.customId || `sd_${Math.random().toString(36).slice(2, 10)}`;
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
    duration: 9,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    reservedAt: null,
    playbackLeaseExpiresAt: null,
    playbackSessionHash: null,
    senderTokenHash: null,
    consumedAt: null,
    destroyedAt: null,
    cleanupPending: false,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + NOTE_TTL_MS),
    ...overrides
  };
  if (Object.hasOwn(overrides, 'status') && overrides.status === undefined) {
    delete doc.status;
  }
  if (Object.hasOwn(overrides, 'expiresAt') && overrides.expiresAt === undefined) {
    delete doc.expiresAt;
  }
  await Note.collection.insertOne(doc);
  return { customId, filePath, doc };
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Secure sender-initiated destruction (Task 3.2)', () => {
  it('allows the authorized sender to destroy an AVAILABLE note and clears vapormic_sender', async () => {
    const { noteId, senderCookie, filePath } = await uploadNote();

    const destroyRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie.rawCookiePair);

    expect(destroyRes.status).toBe(200);
    expect(destroyRes.body).toEqual({ success: true });

    const clearCookie = parseSetCookie(destroyRes.headers['set-cookie']);
    expect(clearCookie.name).toBe(SENDER_COOKIE_NAME);
    expect(clearCookie.path).toBe(`/api/notes/${noteId}/`);
    expect(clearCookie.maxAge).toBe(0);
    expect(clearCookie.directives).toContain('HttpOnly');
    expect(clearCookie.directives).toContain('SameSite=Lax');

    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: noteId })).toBe(0);

    // Subsequent lookup, claim, and repeated destroy return generic 404
    expect((await request(app).get(`/api/notes/${noteId}`)).status).toBe(404);
    expect((await request(app).post(`/api/notes/${noteId}/claim`)).status).toBe(404);
    const repeatRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie.rawCookiePair);
    expect(repeatRes.status).toBe(404);
    expect(repeatRes.body).toEqual({ error: 'Message expired or destroyed' });
  });

  it('allows the authorized sender to revoke a RESERVED note mid-playback and blocks subsequent listener calls', async () => {
    const { noteId, senderCookie, filePath } = await uploadNote();
    const playbackCookie = await claimNote(noteId);

    const destroyRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie.rawCookiePair);

    expect(destroyRes.status).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: noteId })).toBe(0);

    // Listener can no longer stream, renew via heartbeat, or complete
    expect(
      (
        await request(app)
          .get(`/api/notes/${noteId}/stream`)
          .set('Cookie', playbackCookie.rawCookiePair)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/notes/${noteId}/heartbeat`)
          .set('Cookie', playbackCookie.rawCookiePair)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/notes/${noteId}/complete`)
          .set('Cookie', playbackCookie.rawCookiePair)
      ).status
    ).toBe(404);
  });

  it('rejects missing, wrong, empty, malformed, and cross-note sender cookies with generic 404', async () => {
    const noteA = await uploadNote('audio-a');
    const noteB = await uploadNote('audio-b');

    const badCookies = [
      null,
      `${SENDER_COOKIE_NAME}=`,
      `${SENDER_COOKIE_NAME}=wrong-token`,
      `${SENDER_COOKIE_NAME}=${generateCapabilityToken()}`,
      noteA.senderCookie.rawCookiePair // cross-note cookie
    ];

    for (const cookieHeader of badCookies) {
      const req = request(app).post(`/api/notes/${noteB.noteId}/destroy`);
      if (cookieHeader) req.set('Cookie', cookieHeader);
      const res = await req;
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Message expired or destroyed' });
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    // noteB remains intact
    expect(fs.existsSync(noteB.filePath)).toBe(true);
    expect(await Note.countDocuments({ customId: noteB.noteId })).toBe(1);
  });

  it('rejects playback-only cookie on /destroy while preserving listener /complete mid-playback burn', async () => {
    const { noteId, filePath } = await uploadNote();
    const playbackCookie = await claimNote(noteId);

    // Playback cookie alone cannot destroy
    const denyDestroy = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', playbackCookie.rawCookiePair);
    expect(denyDestroy.status).toBe(404);
    expect(denyDestroy.body).toEqual({ error: 'Message expired or destroyed' });
    expect(fs.existsSync(filePath)).toBe(true);

    // Listener can still burn midway via /complete
    const completeRes = await request(app)
      .post(`/api/notes/${noteId}/complete`)
      .set('Cookie', playbackCookie.rawCookiePair);
    expect(completeRes.status).toBe(200);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: noteId })).toBe(0);
  });

  it('blocks a disallowed Origin from destroying a note even with a valid sender cookie (CSRF defense)', async () => {
    const { noteId, senderCookie, filePath } = await uploadNote();

    const res = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Origin', 'https://attacker.example')
      .set('Cookie', senderCookie.rawCookiePair);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Blocked by CORS policy' });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(await Note.countDocuments({ customId: noteId })).toBe(1);
  });

  it('fails closed on legacy notes without senderTokenHash and prevents legacy consumed notes from entering destruction', async () => {
    const rawToken = generateCapabilityToken();
    const legacy = await seedDirectNote({
      customId: 'sd_legacy1',
      senderTokenHash: null
    });

    const legacyRes = await request(app)
      .post(`/api/notes/${legacy.customId}/destroy`)
      .set('Cookie', `${SENDER_COOKIE_NAME}=${rawToken}`);
    expect(legacyRes.status).toBe(404);
    expect(fs.existsSync(legacy.filePath)).toBe(true);

    // Even if a document had senderTokenHash, status missing + isListened:true must NOT re-enter DESTROYED
    const legacyConsumed = await seedDirectNote({
      customId: 'sd_legcon1',
      status: undefined,
      isListened: true,
      senderTokenHash: hashCapabilityToken(rawToken)
    });
    const consumedRes = await request(app)
      .post(`/api/notes/${legacyConsumed.customId}/destroy`)
      .set('Cookie', `${SENDER_COOKIE_NAME}=${rawToken}`);
    expect(consumedRes.status).toBe(404);
    expect(await Note.countDocuments({ customId: legacyConsumed.customId })).toBe(1);
  });

  it('rejects hard-expired notes (explicit or null expiresAt) even with a matching sender cookie', async () => {
    const rawToken = generateCapabilityToken();
    const senderHash = hashCapabilityToken(rawToken);
    const past = new Date(Date.now() - 25 * HOUR_MS);

    const explicitExpired = await seedDirectNote({
      customId: 'sd_exp_ex1',
      createdAt: past,
      expiresAt: new Date(Date.now() - 1000),
      senderTokenHash: senderHash
    });
    const nullExpired = await seedDirectNote({
      customId: 'sd_exp_nl1',
      createdAt: past,
      expiresAt: null,
      senderTokenHash: senderHash
    });

    for (const note of [explicitExpired, nullExpired]) {
      const res = await request(app)
        .post(`/api/notes/${note.customId}/destroy`)
        .set('Cookie', `${SENDER_COOKIE_NAME}=${rawToken}`);
      expect(res.status).toBe(404);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(await Note.countDocuments({ customId: note.customId })).toBe(1);
    }
  });

  it('returns 400 for malformed note IDs and 404 (not 500) for unauthorized tampered file paths', async () => {
    for (const badId of ['ab', 'a'.repeat(65), 'bad%20id']) {
      const res = await request(app).post(`/api/notes/${badId}/destroy`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid note ID' });
    }

    const tampered = await seedDirectNote(
      {
        customId: 'sd_tamper1',
        filePath: '../outside-secret.webm',
        senderTokenHash: hashCapabilityToken(generateCapabilityToken())
      },
      null
    );
    const unauth = await request(app)
      .post(`/api/notes/${tampered.customId}/destroy`)
      .set('Cookie', `${SENDER_COOKIE_NAME}=wrong-token`);
    expect(unauth.status).toBe(404);
    expect(unauth.body).toEqual({ error: 'Message expired or destroyed' });
  });

  it('retains sender cookie on EACCES and DB deleteOne failures, blocks unauthorized retries, and clears cookie on authorized retry', async () => {
    // EACCES path
    const { noteId, senderCookie, filePath } = await uploadNote();
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      const err = new Error('Permission denied');
      err.code = 'EACCES';
      throw err;
    });

    const failRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie.rawCookiePair);
    expect(failRes.status).toBe(500);
    expect(failRes.headers['set-cookie']).toBeUndefined();
    expect(failRes.body.error).not.toContain(filePath);

    const retained = await Note.findOne({ customId: noteId });
    expect(retained.status).toBe(NOTE_STATUS.DESTROYED);
    expect(retained.cleanupPending).toBe(true);

    // Wrong sender cannot retry cleanup
    expect(
      (
        await request(app)
          .post(`/api/notes/${noteId}/destroy`)
          .set('Cookie', `${SENDER_COOKIE_NAME}=${generateCapabilityToken()}`)
      ).status
    ).toBe(404);

    // Authorized retry succeeds and clears sender cookie
    unlinkSpy.mockRestore();
    const retryRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie.rawCookiePair);
    expect(retryRes.status).toBe(200);
    expect(parseSetCookie(retryRes.headers['set-cookie']).maxAge).toBe(0);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: noteId })).toBe(0);

    // DB deleteOne failure after unlink
    const second = await uploadNote('db-fail-retry');
    const deleteSpy = vi
      .spyOn(Note, 'deleteOne')
      .mockRejectedValueOnce(new Error('Transient delete failure'));
    const dbFailRes = await request(app)
      .post(`/api/notes/${second.noteId}/destroy`)
      .set('Cookie', second.senderCookie.rawCookiePair);
    expect(dbFailRes.status).toBe(500);
    expect(dbFailRes.headers['set-cookie']).toBeUndefined();
    expect(fs.existsSync(second.filePath)).toBe(false);
    expect((await Note.findOne({ customId: second.noteId })).status).toBe(NOTE_STATUS.DESTROYED);

    deleteSpy.mockRestore();
    const dbRetryRes = await request(app)
      .post(`/api/notes/${second.noteId}/destroy`)
      .set('Cookie', second.senderCookie.rawCookiePair);
    expect(dbRetryRes.status).toBe(200);
    expect(parseSetCookie(dbRetryRes.headers['set-cookie']).maxAge).toBe(0);
    expect(await Note.countDocuments({ customId: second.noteId })).toBe(0);
  });

  it('restricts sender cleanup-only retries strictly to DESTROYED records (not CONSUMED pending cleanup)', async () => {
    const rawSender = generateCapabilityToken();
    const consumedPending = await seedDirectNote({
      customId: 'sd_cons_p1',
      status: NOTE_STATUS.CONSUMED,
      isListened: true,
      cleanupPending: true,
      senderTokenHash: hashCapabilityToken(rawSender)
    });

    const res = await request(app)
      .post(`/api/notes/${consumedPending.customId}/destroy`)
      .set('Cookie', `${SENDER_COOKIE_NAME}=${rawSender}`);
    expect(res.status).toBe(404);
    expect(fs.existsSync(consumedPending.filePath)).toBe(true);
    expect((await Note.findOne({ customId: consumedPending.customId })).status).toBe(
      NOTE_STATUS.CONSUMED
    );
  });

  it('handles concurrent /destroy vs /claim, /complete, /heartbeat, and expiry sweep with consistent final DB and FS state', async () => {
    // 1. /destroy vs /claim
    const c1 = await uploadNote('race-claim');
    const [d1, cl1] = await Promise.all([
      request(app)
        .post(`/api/notes/${c1.noteId}/destroy`)
        .set('Cookie', c1.senderCookie.rawCookiePair),
      request(app).post(`/api/notes/${c1.noteId}/claim`)
    ]);
    expect(d1.status).toBe(200);
    expect([200, 404]).toContain(cl1.status);
    expect(fs.existsSync(c1.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: c1.noteId })).toBe(0);

    // 2. /destroy vs /complete
    const c2 = await uploadNote('race-complete');
    const p2 = await claimNote(c2.noteId);
    const [d2, cmp2] = await Promise.all([
      request(app)
        .post(`/api/notes/${c2.noteId}/destroy`)
        .set('Cookie', c2.senderCookie.rawCookiePair),
      request(app)
        .post(`/api/notes/${c2.noteId}/complete`)
        .set('Cookie', p2.rawCookiePair)
    ]);
    expect([d2.status, cmp2.status]).toContain(200);
    expect(fs.existsSync(c2.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: c2.noteId })).toBe(0);

    // 3. /destroy vs /heartbeat
    const c3 = await uploadNote('race-heartbeat');
    const p3 = await claimNote(c3.noteId);
    const [d3, hb3] = await Promise.all([
      request(app)
        .post(`/api/notes/${c3.noteId}/destroy`)
        .set('Cookie', c3.senderCookie.rawCookiePair),
      request(app)
        .post(`/api/notes/${c3.noteId}/heartbeat`)
        .set('Cookie', p3.rawCookiePair)
    ]);
    expect(d3.status).toBe(200);
    expect([200, 404]).toContain(hb3.status);
    expect(fs.existsSync(c3.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: c3.noteId })).toBe(0);
    expect(
      (
        await request(app)
          .post(`/api/notes/${c3.noteId}/heartbeat`)
          .set('Cookie', p3.rawCookiePair)
      ).status
    ).toBe(404);

    // 4. /destroy vs runExpirySweep (abandoned lease)
    const rawSender = generateCapabilityToken();
    const c4 = await seedDirectNote({
      customId: 'sd_race_ex',
      status: NOTE_STATUS.RESERVED,
      reservedAt: new Date(Date.now() - 10 * 60_000),
      playbackLeaseExpiresAt: new Date(Date.now() - 1000),
      playbackSessionHash: hashCapabilityToken(generateCapabilityToken()),
      senderTokenHash: hashCapabilityToken(rawSender)
    });
    const [d4, sweep4] = await Promise.all([
      request(app)
        .post(`/api/notes/${c4.customId}/destroy`)
        .set('Cookie', `${SENDER_COOKIE_NAME}=${rawSender}`),
      runExpirySweep()
    ]);
    expect([200, 404]).toContain(d4.status);
    expect(sweep4.failed).toBe(0);
    expect(fs.existsSync(c4.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: c4.customId })).toBe(0);
  });
});
