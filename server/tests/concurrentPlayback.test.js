import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  PLAYBACK_LEASE_MS
} from '../src/config/noteLifecycle.js';
import {
  PLAYBACK_COOKIE_NAME,
  hashPlaybackToken
} from '../src/services/playbackService.js';
import {
  generateCapabilityToken,
  hashCapabilityToken,
  SENDER_COOKIE_NAME
} from '../src/services/tokenService.js';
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

const seedNote = async ({ customId, payload = makeSyntheticWebmBuffer('conc-play-audio'), overrides = {} }) => {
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
    duration: 12,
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
    expiresAt,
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

describe('Concurrent playback operations (Task 5.2)', () => {
  it('allows exactly one winner under 12 simultaneous claims with intact file and winner-only stream access', async () => {
    const { customId, filePath, payload } = await seedNote({ customId: 'cp_clm12_1' });

    const responses = await Promise.all(
      Array.from({ length: 12 }, () => request(app).post(`/api/notes/${customId}/claim`))
    );

    const winners = responses.filter((r) => r.status === 200);
    const losers = responses.filter((r) => r.status === 404);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(11);

    const winnerCookie = parseSetCookie(winners[0].headers['set-cookie']);
    for (const loser of losers) {
      expect(loser.body).toEqual({ error: 'Message expired or destroyed' });
      expect(loser.headers['set-cookie']).toBeUndefined();
    }

    // Exactly one DB record and intact file on disk
    expect(await Note.countDocuments({ customId })).toBe(1);
    const stored = await Note.findOne({ customId }).select('+playbackSessionHash');
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(stored.playbackSessionHash).toBe(hashPlaybackToken(winnerCookie.value));
    expect(fs.existsSync(filePath)).toBe(true);

    // Winner can stream exact audio bytes; unauthenticated / forged callers cannot
    const winnerStream = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', winnerCookie.rawCookiePair)
      .buffer(true)
      .parse(binaryParser);
    expect(winnerStream.status).toBe(200);
    expect(Buffer.compare(winnerStream.body, payload)).toBe(0);

    const unauthStream = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=forged-loser-token`);
    expect(unauthStream.status).toBe(404);
    expect(unauthStream.body).toEqual({ error: 'Message expired or destroyed' });
  });

  it('serves 8 parallel authorized Range requests with exact bytes while rejecting 2 unauthorized Range probes', async () => {
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz0123'); // 40 bytes
    const { customId, filePath } = await seedNote({ customId: 'cp_rng8_01', payload });
    const ownerCookie = await claimNote(customId);

    const authorizedRanges = [
      { header: 'bytes=0-4', start: 0, end: 4 },
      { header: 'bytes=5-9', start: 5, end: 9 },
      { header: 'bytes=10-19', start: 10, end: 19 },
      { header: 'bytes=20-29', start: 20, end: 29 },
      { header: 'bytes=-5', start: 35, end: 39 },
      { header: 'bytes=30-', start: 30, end: 39 },
      { header: 'bytes=0-39', start: 0, end: 39 },
      { header: 'bytes=12-24', start: 12, end: 24 }
    ];

    const ownerPromises = authorizedRanges.map((spec) =>
      request(app)
        .get(`/api/notes/${customId}/stream`)
        .set('Cookie', ownerCookie.rawCookiePair)
        .set('Range', spec.header)
        .buffer(true)
        .parse(binaryParser)
        .then((res) => ({ spec, res }))
    );

    const unauthorizedPromises = ['bytes=0-4', 'bytes=9999-'].map((range) =>
      request(app)
        .get(`/api/notes/${customId}/stream`)
        .set('Cookie', `${PLAYBACK_COOKIE_NAME}=wrong-session`)
        .set('Range', range)
    );

    const [ownerResults, unauthorizedResults] = await Promise.all([
      Promise.all(ownerPromises),
      Promise.all(unauthorizedPromises)
    ]);

    for (const { spec, res } of ownerResults) {
      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe(`bytes ${spec.start}-${spec.end}/${payload.length}`);
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-type']).toBe('audio/webm');
      expect(Buffer.compare(res.body, payload.subarray(spec.start, spec.end + 1))).toBe(0);

      const refreshed = parseSetCookie(res.headers['set-cookie']);
      expect(refreshed.value).toBe(ownerCookie.value); // never rotated
    }

    for (const bad of unauthorizedResults) {
      expect(bad.status).toBe(404);
      expect(bad.body).toEqual({ error: 'Message expired or destroyed' });
      expect(bad.headers['content-range']).toBeUndefined();
      expect(bad.headers['set-cookie']).toBeUndefined();
    }

    expect(await Note.countDocuments({ customId })).toBe(1);
    const stored = await Note.findOne({ customId });
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('handles 4 parallel Range requests mixed with 4 heartbeats, preserving token and capping lease at hard expiresAt', async () => {
    const payload = Buffer.from('abcdefghijklmnopqrstuvwxyz0123456789'); // 36 bytes
    const { customId, filePath } = await seedNote({ customId: 'cp_hb_rng1', payload });
    const ownerCookie = await claimNote(customId);

    // Position lease 60s out and hard expiry 120s out so renewal is observable
    // AND strictly capped below PLAYBACK_LEASE_MS (5 minutes)
    const now = Date.now();
    const oldLease = new Date(now + 60_000);
    const hardExpiry = new Date(now + 120_000);
    await Note.collection.updateOne(
      { customId },
      { $set: { playbackLeaseExpiresAt: oldLease, expiresAt: hardExpiry } }
    );

    const streamPromises = [
      { header: 'bytes=0-8', start: 0, end: 8 },
      { header: 'bytes=9-17', start: 9, end: 17 },
      { header: 'bytes=18-26', start: 18, end: 26 },
      { header: 'bytes=27-35', start: 27, end: 35 }
    ].map((spec) =>
      request(app)
        .get(`/api/notes/${customId}/stream`)
        .set('Cookie', ownerCookie.rawCookiePair)
        .set('Range', spec.header)
        .buffer(true)
        .parse(binaryParser)
        .then((res) => ({ spec, res }))
    );

    const heartbeatPromises = Array.from({ length: 4 }, () =>
      request(app)
        .post(`/api/notes/${customId}/heartbeat`)
        .set('Cookie', ownerCookie.rawCookiePair)
    );

    const [streamResults, heartbeatResults] = await Promise.all([
      Promise.all(streamPromises),
      Promise.all(heartbeatPromises)
    ]);

    for (const { spec, res } of streamResults) {
      expect(res.status).toBe(206);
      expect(Buffer.compare(res.body, payload.subarray(spec.start, spec.end + 1))).toBe(0);
      expect(parseSetCookie(res.headers['set-cookie']).value).toBe(ownerCookie.value);
    }

    for (const hb of heartbeatResults) {
      expect(hb.status).toBe(200);
      expect(hb.body.success).toBe(true);
      const cookie = parseSetCookie(hb.headers['set-cookie']);
      expect(cookie.value).toBe(ownerCookie.value);
      expect(cookie.maxAge).toBeLessThanOrEqual(PLAYBACK_LEASE_MS / 1000);

      const leaseMs = new Date(hb.body.playbackLeaseExpiresAt).getTime();
      expect(leaseMs).toBeGreaterThan(oldLease.getTime());
      expect(leaseMs).toBeLessThanOrEqual(hardExpiry.getTime());
    }

    const stored = await Note.findOne({ customId });
    expect(stored.status).toBe(NOTE_STATUS.RESERVED);
    expect(stored.playbackLeaseExpiresAt.getTime()).toBeGreaterThan(oldLease.getTime());
    expect(stored.playbackLeaseExpiresAt.getTime()).toBeLessThanOrEqual(hardExpiry.getTime());
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('handles concurrent streaming and recipient completion cleanly with full cleanup and no resurrection', async () => {
    const payload = Buffer.alloc(64 * 1024, 0x42); // 64 KB to overlap read/unlink realistically
    const { customId, filePath, senderCookiePair } = await seedNote({
      customId: 'cp_str_cmp',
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

    const completePromise = request(app)
      .post(`/api/notes/${customId}/complete`)
      .set('Cookie', ownerCookie.rawCookiePair);

    const [completeSettled, ...streamSettled] = await Promise.allSettled([
      completePromise,
      ...streamPromises
    ]);

    expect(completeSettled.status).toBe('fulfilled');
    const completeRes = completeSettled.value;

    // On Windows an active read handle can rarely trigger recoverable EBUSY/EPERM -> 500
    if (completeRes.status === 500) {
      const retained = await Note.findOne({ customId });
      expect(retained).not.toBeNull();
      expect(retained.status).toBe(NOTE_STATUS.CONSUMED);
      expect(retained.isListened).toBe(true);
      expect(retained.cleanupPending).toBe(true);
      expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);

      const retryRes = await request(app)
        .post(`/api/notes/${customId}/complete`)
        .set('Cookie', ownerCookie.rawCookiePair);
      expect(retryRes.status).toBe(200);
      expect(parseSetCookie(retryRes.headers['set-cookie']).maxAge).toBe(0);
    } else {
      expect(completeRes.status).toBe(200);
      expect(completeRes.body).toEqual({ success: true, status: NOTE_STATUS.CONSUMED });
      expect(parseSetCookie(completeRes.headers['set-cookie']).maxAge).toBe(0);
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
