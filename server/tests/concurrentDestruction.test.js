import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS
} from '../src/config/noteLifecycle.js';
import {
  generateCapabilityToken,
  hashCapabilityToken,
  SENDER_COOKIE_NAME
} from '../src/services/tokenService.js';
import {
  PLAYBACK_COOKIE_NAME
} from '../src/services/playbackService.js';
import {
  runExpirySweep,
  runOrphanRecovery
} from '../src/services/expiryService.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';

const binaryParser = (res, callback) => {
  const chunks = [];
  res.on('data', (chunk) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
  res.on('error', (err) => callback(err));
};

const listTempUploads = () =>
  fs.existsSync(getUploadsDir()) ? fs.readdirSync(getUploadsDir()) : [];

const parseSetCookie = (setCookieHeader) => {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(header).toBeTruthy();
  const [nameValue, ...directives] = header.split(';').map((part) => part.trim());
  const eqIdx = nameValue.indexOf('=');
  const maxAgeDir = directives.find((d) => d.toLowerCase().startsWith('max-age='));
  return {
    raw: header,
    rawCookiePair: nameValue,
    name: nameValue.slice(0, eqIdx),
    value: decodeURIComponent(nameValue.slice(eqIdx + 1)),
    directives,
    maxAge: maxAgeDir ? Number(maxAgeDir.split('=')[1]) : null
  };
};

const RECOGNIZED_STREAM_ABORT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ABORT_ERR',
  'ECONNABORTED'
]);

const isRecognizedStreamAbortError = (err) => {
  if (!err) return false;
  if (typeof err.code === 'string' && RECOGNIZED_STREAM_ABORT_CODES.has(err.code)) {
    return true;
  }
  if (typeof err.message === 'string' && /^(aborted|socket hang up)$/i.test(err.message.trim())) {
    return true;
  }
  return false;
};

const seedNote = async ({ customId, payload = makeSyntheticWebmBuffer('conc-dst-audio'), overrides = {} }) => {
  const filename = `${customId}.webm`;
  const filePath = path.join(getUploadsDir(), filename);
  fs.writeFileSync(filePath, payload);

  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + NOTE_TTL_MS);
  const rawSenderToken = generateCapabilityToken();

  await Note.create({
    customId,
    filePath: path.join('uploads', filename),
    contentType: 'audio/webm',
    duration: 15,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    senderTokenHash: hashCapabilityToken(rawSenderToken),
    createdAt,
    expiresAt,
    ...overrides
  });

  return {
    customId,
    filePath,
    payload,
    senderCookiePair: `${SENDER_COOKIE_NAME}=${encodeURIComponent(rawSenderToken)}`
  };
};

const claimNote = async (customId) => {
  const res = await request(app).post(`/api/notes/${customId}/claim`);
  expect(res.status).toBe(200);
  return parseSetCookie(res.headers['set-cookie']);
};

const assertNoResurrection = async ({ customId, ownerCookiePair, senderCookiePair }) => {
  expect((await request(app).get(`/api/notes/${customId}`)).status).toBe(404);
  expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
  if (ownerCookiePair) {
    expect(
      (
        await request(app)
          .get(`/api/notes/${customId}/stream`)
          .set('Cookie', ownerCookiePair)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/notes/${customId}/heartbeat`)
          .set('Cookie', ownerCookiePair)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/notes/${customId}/complete`)
          .set('Cookie', ownerCookiePair)
      ).status
    ).toBe(404);
  }
  expect(
    (
      await request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair)
    ).status
  ).toBe(404);

  const sweep = await runExpirySweep();
  expect(sweep.failed).toBe(0);
  expect(sweep.expired).toBe(0);
  expect(sweep.abandoned).toBe(0);
  expect(sweep.retried || 0).toBe(0);

  const orphan = await runOrphanRecovery();
  expect(orphan.failed).toBe(0);
  expect(orphan.deleted).toBe(0);

  expect(await Note.countDocuments({ customId })).toBe(0);
  expect(listTempUploads()).toHaveLength(0);
  expect((await request(app).get('/api/health')).status).toBe(200);
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Concurrent destruction and lifecycle races (Task 5.2)', () => {
  it('handles burst contention of 3 /complete + 3 /destroy with mutually exclusive winning role and clean teardown', async () => {
    const { customId, filePath, senderCookiePair } = await seedNote({ customId: 'cd_burst_1' });
    const ownerCookie = await claimNote(customId);

    const completePromises = Array.from({ length: 3 }, () =>
      request(app)
        .post(`/api/notes/${customId}/complete`)
        .set('Cookie', ownerCookie.rawCookiePair)
    );
    const destroyPromises = Array.from({ length: 3 }, () =>
      request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair)
    );

    const results = await Promise.all([...completePromises, ...destroyPromises]);
    const completeResults = results.slice(0, 3);
    const destroyResults = results.slice(3, 6);

    for (const res of results) {
      expect([200, 404]).toContain(res.status);
    }

    // Same-role cleanup-only retries may also return 200 while cleanupPending is true,
    // so assert mutual exclusivity across roles rather than exactly one 200 overall.
    const complete200s = completeResults.filter((r) => r.status === 200);
    const destroy200s = destroyResults.filter((r) => r.status === 200);

    expect(complete200s.length + destroy200s.length).toBeGreaterThanOrEqual(1);
    expect(complete200s.length > 0 && destroy200s.length > 0).toBe(false);

    for (const win of complete200s) {
      expect(win.body).toEqual({ success: true, status: NOTE_STATUS.CONSUMED });
      const cookie = parseSetCookie(win.headers['set-cookie']);
      expect(cookie.name).toBe(PLAYBACK_COOKIE_NAME);
      expect(cookie.maxAge).toBe(0);
    }

    for (const win of destroy200s) {
      expect(win.body).toEqual({ success: true });
      const cookie = parseSetCookie(win.headers['set-cookie']);
      expect(cookie.name).toBe(SENDER_COOKIE_NAME);
      expect(cookie.maxAge).toBe(0);
    }

    for (const loss of results.filter((r) => r.status === 404)) {
      expect(loss.body).toEqual({ error: 'Message expired or destroyed' });
      expect(loss.headers['set-cookie']).toBeUndefined();
    }

    expect(fs.existsSync(filePath)).toBe(false);
    await assertNoResurrection({
      customId,
      ownerCookiePair: ownerCookie.rawCookiePair,
      senderCookiePair
    });
  });

  it('enforces a single terminal state under deterministic EACCES unlink failure, rejects losing-role retry, and recovers on winning-role retry', async () => {
    const { customId, filePath, senderCookiePair } = await seedNote({ customId: 'cd_eacces1' });
    const ownerCookie = await claimNote(customId);

    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async () => {
      const err = new Error('Simulated permission denied');
      err.code = 'EACCES';
      throw err;
    });

    try {
      const [completeRes, destroyRes] = await Promise.all([
        request(app)
          .post(`/api/notes/${customId}/complete`)
          .set('Cookie', ownerCookie.rawCookiePair),
        request(app)
          .post(`/api/notes/${customId}/destroy`)
          .set('Cookie', senderCookiePair)
      ]);

      // Exactly one request transitions into the terminal state and hits EACCES (500);
      // the competing role sees the terminal state and is rejected with 404.
      expect([completeRes.status, destroyRes.status].sort()).toEqual([404, 500]);
      expect(fs.existsSync(filePath)).toBe(true);

      const retained = await Note.findOne({ customId });
      expect(retained).not.toBeNull();
      expect(retained.isListened).toBe(true);
      expect(retained.cleanupPending).toBe(true);
      expect(retained.playbackLeaseExpiresAt).toBeNull();
      expect([NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED]).toContain(retained.status);

      const winnerIsComplete = retained.status === NOTE_STATUS.CONSUMED;
      if (winnerIsComplete) {
        expect(completeRes.status).toBe(500);
        expect(completeRes.headers['set-cookie']).toBeUndefined();
        expect(destroyRes.status).toBe(404);
      } else {
        expect(destroyRes.status).toBe(500);
        expect(destroyRes.headers['set-cookie']).toBeUndefined();
        expect(completeRes.status).toBe(404);
      }

      // Neither reclaiming nor streaming is allowed while retained for cleanup
      expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
      expect(
        (
          await request(app)
            .get(`/api/notes/${customId}/stream`)
            .set('Cookie', ownerCookie.rawCookiePair)
        ).status
      ).toBe(404);

      // Losing role's cleanup retry is strictly rejected and leaves record/file intact
      const losingRetry = winnerIsComplete
        ? await request(app)
            .post(`/api/notes/${customId}/destroy`)
            .set('Cookie', senderCookiePair)
        : await request(app)
            .post(`/api/notes/${customId}/complete`)
            .set('Cookie', ownerCookie.rawCookiePair);
      expect(losingRetry.status).toBe(404);
      expect(losingRetry.headers['set-cookie']).toBeUndefined();
      expect(fs.existsSync(filePath)).toBe(true);
      expect((await Note.findOne({ customId })).status).toBe(retained.status);

      // Restore unlink and verify winning role finishes cleanup cleanly
      unlinkSpy.mockRestore();

      const winningRetry = winnerIsComplete
        ? await request(app)
            .post(`/api/notes/${customId}/complete`)
            .set('Cookie', ownerCookie.rawCookiePair)
        : await request(app)
            .post(`/api/notes/${customId}/destroy`)
            .set('Cookie', senderCookiePair);

      expect(winningRetry.status).toBe(200);
      expect(parseSetCookie(winningRetry.headers['set-cookie']).maxAge).toBe(0);
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      unlinkSpy.mockRestore();
    }

    await assertNoResurrection({
      customId,
      ownerCookiePair: ownerCookie.rawCookiePair,
      senderCookiePair
    });
  });

  it('handles 3-way claim, destroy, and expiry sweep on an already-expired AVAILABLE note', async () => {
    const pastCreatedAt = new Date(Date.now() - NOTE_TTL_MS - 120_000);
    const pastExpiresAt = new Date(Date.now() - 60_000);
    const { customId, filePath, senderCookiePair } = await seedNote({
      customId: 'cd_3way_ex',
      overrides: {
        createdAt: pastCreatedAt,
        expiresAt: pastExpiresAt
      }
    });

    const [claimRes, destroyRes, sweepResult] = await Promise.all([
      request(app).post(`/api/notes/${customId}/claim`),
      request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair),
      runExpirySweep()
    ]);

    expect(claimRes.status).toBe(404);
    expect(claimRes.headers['set-cookie']).toBeUndefined();
    expect(destroyRes.status).toBe(404);
    expect(destroyRes.headers['set-cookie']).toBeUndefined();
    expect(sweepResult.failed).toBe(0);
    expect(fs.existsSync(filePath)).toBe(false);

    await assertNoResurrection({ customId, senderCookiePair });
  });

  it('handles 3-way claim, destroy, and expiry sweep on a valid unexpired AVAILABLE note', async () => {
    const { customId, filePath, senderCookiePair } = await seedNote({
      customId: 'cd_3way_ok'
    });

    const [claimRes, destroyRes, sweepResult] = await Promise.all([
      request(app).post(`/api/notes/${customId}/claim`),
      request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair),
      runExpirySweep()
    ]);

    expect(destroyRes.status).toBe(200);
    expect(destroyRes.body).toEqual({ success: true });
    expect(parseSetCookie(destroyRes.headers['set-cookie']).maxAge).toBe(0);
    expect([200, 404]).toContain(claimRes.status);
    expect(sweepResult.failed).toBe(0);
    expect(fs.existsSync(filePath)).toBe(false);

    const ownerCookiePair =
      claimRes.status === 200 ? parseSetCookie(claimRes.headers['set-cookie']).rawCookiePair : null;
    await assertNoResurrection({ customId, ownerCookiePair, senderCookiePair });
  });

  it('handles concurrent streaming and sender destruction cleanly with full cleanup and no resurrection', async () => {
    const payload = Buffer.alloc(64 * 1024, 0x5a);
    const { customId, filePath, senderCookiePair } = await seedNote({
      customId: 'cd_str_dst',
      payload
    });
    const ownerCookie = await claimNote(customId);

    const streamPromises = [
      'bytes=0-16383',
      'bytes=16384-32767',
      'bytes=32768-65535'
    ].map((range) =>
      request(app)
        .get(`/api/notes/${customId}/stream`)
        .set('Cookie', ownerCookie.rawCookiePair)
        .set('Range', range)
        .buffer(true)
        .parse(binaryParser)
    );

    const destroyPromise = request(app)
      .post(`/api/notes/${customId}/destroy`)
      .set('Cookie', senderCookiePair);

    const [destroySettled, ...streamSettled] = await Promise.allSettled([
      destroyPromise,
      ...streamPromises
    ]);

    expect(destroySettled.status).toBe('fulfilled');
    const destroyRes = destroySettled.value;

    // On Windows an active read handle can rarely trigger recoverable EBUSY/EPERM -> 500
    if (destroyRes.status === 500) {
      const retained = await Note.findOne({ customId });
      expect(retained).not.toBeNull();
      expect(retained.status).toBe(NOTE_STATUS.DESTROYED);
      expect(retained.isListened).toBe(true);
      expect(retained.cleanupPending).toBe(true);
      expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);

      const retryRes = await request(app)
        .post(`/api/notes/${customId}/destroy`)
        .set('Cookie', senderCookiePair);
      expect(retryRes.status).toBe(200);
      expect(parseSetCookie(retryRes.headers['set-cookie']).maxAge).toBe(0);
    } else {
      expect(destroyRes.status).toBe(200);
      expect(destroyRes.body).toEqual({ success: true });
      expect(parseSetCookie(destroyRes.headers['set-cookie']).maxAge).toBe(0);
    }

    // Already-authorized in-flight streams may finish 200/206, lose race with 404,
    // or abort with a recognized stream/socket close error — never 500 or unknown error.
    for (const outcome of streamSettled) {
      if (outcome.status === 'fulfilled') {
        expect([200, 206, 404]).toContain(outcome.value.status);
      } else {
        expect(isRecognizedStreamAbortError(outcome.reason)).toBe(true);
      }
    }

    expect(fs.existsSync(filePath)).toBe(false);
    await assertNoResurrection({
      customId,
      ownerCookiePair: ownerCookie.rawCookiePair,
      senderCookiePair
    });
  });
});
