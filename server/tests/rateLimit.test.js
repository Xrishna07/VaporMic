import fs from 'fs';
import path from 'path';
import express from 'express';
import request from 'supertest';
import { describe, it, expect, afterEach } from 'vitest';
import app, { parseTrustProxySetting } from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS } from '../src/config/noteLifecycle.js';
import {
  RATE_LIMIT_POLICIES,
  createRateLimiter,
  resetRateLimiters
} from '../src/middleware/rateLimit.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';

const listTempUploads = () =>
  fs.existsSync(getUploadsDir()) ? fs.readdirSync(getUploadsDir()) : [];

const seedAudioNote = async (customId = 'rl_note_01', bytes = '0123456789abcdefghij') => {
  const filename = `note-${customId}.webm`;
  fs.writeFileSync(path.join(getUploadsDir(), filename), bytes);
  const createdAt = new Date();
  await Note.collection.insertOne({
    customId,
    filePath: path.join('uploads', filename),
    contentType: 'audio/webm',
    duration: 5,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + NOTE_TTL_MS)
  });
  return customId;
};

const assertStandardRateLimitHeaders = (res) => {
  expect(res.headers['ratelimit-limit']).toBeDefined();
  expect(res.headers['ratelimit-remaining']).toBeDefined();
  expect(res.headers['ratelimit-reset']).toBeDefined();
  // Legacy X-RateLimit-* headers MUST be disabled
  expect(res.headers['x-ratelimit-limit']).toBeUndefined();
  expect(res.headers['x-ratelimit-remaining']).toBeUndefined();
  expect(res.headers['x-ratelimit-reset']).toBeUndefined();
};

afterEach(async () => {
  await resetRateLimiters();
});

describe('Rate limiting middleware and route integration (Task 3.3)', () => {
  it('validates TRUST_PROXY configuration strictly', () => {
    expect(parseTrustProxySetting(undefined)).toBe(false);
    expect(parseTrustProxySetting(null)).toBe(false);
    expect(parseTrustProxySetting('')).toBe(false);
    expect(parseTrustProxySetting(false)).toBe(false);
    expect(parseTrustProxySetting('false')).toBe(false);
    expect(parseTrustProxySetting('FALSE')).toBe(false);
    expect(parseTrustProxySetting(0)).toBe(0);
    expect(parseTrustProxySetting('0')).toBe(0);
    expect(parseTrustProxySetting(1)).toBe(1);
    expect(parseTrustProxySetting('2')).toBe(2);

    for (const invalid of ['true', true, -1, '-1', 1.5, '1.5', 'loopback', 'abc']) {
      expect(() => parseTrustProxySetting(invalid)).toThrow(/Invalid TRUST_PROXY/i);
    }
  });

  it('enforces upload limit (10 / 15m) BEFORE Multer so blocked uploads create no files or DB records', async () => {
    const limit = RATE_LIMIT_POLICIES.upload.limit;
    expect(limit).toBe(10);

    for (let i = 0; i < limit; i++) {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', makeSyntheticWebmBuffer(`upload-${i}`), {
          filename: 'voice.webm',
          contentType: 'audio/webm'
        });
      expect(res.status).toBe(201);
      assertStandardRateLimitHeaders(res);
    }

    const filesBefore = listTempUploads().length;
    const countBefore = await Note.countDocuments();

    const blocked = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer('should-be-blocked'), {
        filename: 'blocked.webm',
        contentType: 'audio/webm'
      });

    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toMatch(/too many/i);
    assertStandardRateLimitHeaders(blocked);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);

    // Crucial: blocked upload MUST NOT write a file or DB record
    expect(listTempUploads().length).toBe(filesBefore);
    expect(await Note.countDocuments()).toBe(countBefore);

    // Health endpoint stays unthrottled
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  it('enforces metadata (60/m), claim (20/m), stream (120/m), heartbeat (15/m), complete (20/m), and destroy (20/m) limits independently', async () => {
    const id = 'rl_indep_1';
    const noteId = await seedAudioNote(id);

    // 1. Metadata: 60 allowed, 61st returns 429
    for (let i = 0; i < RATE_LIMIT_POLICIES.metadata.limit; i++) {
      const res = await request(app).get(`/api/notes/${noteId}`);
      expect(res.status).toBe(200);
    }
    const metaBlocked = await request(app).get(`/api/notes/${noteId}`);
    expect(metaBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(metaBlocked);
    expect(Number(metaBlocked.headers['retry-after'])).toBeGreaterThan(0);

    // 2. Claim limiter is independent (still works even after metadata exhausted)
    const claimRes = await request(app).post(`/api/notes/${noteId}/claim`);
    expect(claimRes.status).toBe(200);
    const playbackCookie = claimRes.headers['set-cookie'][0].split(';')[0];
    for (let i = 1; i < RATE_LIMIT_POLICIES.claim.limit; i++) {
      expect((await request(app).post(`/api/notes/${noteId}/claim`)).status).toBe(404);
    }
    const claimBlocked = await request(app).post(`/api/notes/${noteId}/claim`);
    expect(claimBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(claimBlocked);

    // 3. Stream limiter is independent AND allows legitimate Range/seek bursts
    for (let i = 0; i < 30; i++) {
      const rangeRes = await request(app)
        .get(`/api/notes/${noteId}/stream`)
        .set('Cookie', playbackCookie)
        .set('Range', `bytes=${i % 10}-${(i % 10) + 4}`);
      expect(rangeRes.status).toBe(206);
    }
    // Exhaust remaining stream allowance (30 already used of 120)
    for (let i = 30; i < RATE_LIMIT_POLICIES.stream.limit; i++) {
      const r = await request(app)
        .get(`/api/notes/${noteId}/stream`)
        .set('Cookie', playbackCookie)
        .set('Range', 'bytes=0-4');
      expect(r.status).toBe(206);
    }
    const streamBlocked = await request(app)
      .get(`/api/notes/${noteId}/stream`)
      .set('Cookie', playbackCookie)
      .set('Range', 'bytes=0-4');
    expect(streamBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(streamBlocked);

    // 4. Heartbeat limiter is independent (15/m)
    for (let i = 0; i < RATE_LIMIT_POLICIES.heartbeat.limit; i++) {
      const hb = await request(app)
        .post(`/api/notes/${noteId}/heartbeat`)
        .set('Cookie', playbackCookie);
      expect(hb.status).toBe(200);
    }
    const hbBlocked = await request(app)
      .post(`/api/notes/${noteId}/heartbeat`)
      .set('Cookie', playbackCookie);
    expect(hbBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(hbBlocked);

    // 5. Complete limiter is independent (20/m)
    for (let i = 0; i < RATE_LIMIT_POLICIES.complete.limit; i++) {
      const cmp = await request(app).post(`/api/notes/${noteId}/complete`);
      expect(cmp.status).toBe(404);
    }
    const cmpBlocked = await request(app).post(`/api/notes/${noteId}/complete`);
    expect(cmpBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(cmpBlocked);

    // 6. Destroy limiter is independent (20/m)
    for (let i = 0; i < RATE_LIMIT_POLICIES.destroy.limit; i++) {
      const dst = await request(app).post(`/api/notes/${noteId}/destroy`);
      expect(dst.status).toBe(404);
    }
    const dstBlocked = await request(app).post(`/api/notes/${noteId}/destroy`);
    expect(dstBlocked.status).toBe(429);
    assertStandardRateLimitHeaders(dstBlocked);

    // 7. Health endpoint remains unthrottled even after all 6 limiters exhausted
    expect((await request(app).get('/api/health')).status).toBe(200);
  });

  it('prevents spoofed X-Forwarded-For headers from bypassing limits when trust proxy is disabled', async () => {
    const noteId = await seedAudioNote('rl_spoof_1');
    const limit = RATE_LIMIT_POLICIES.claim.limit;

    for (let i = 0; i < limit; i++) {
      const res = await request(app)
        .post(`/api/notes/${noteId}/claim`)
        .set('X-Forwarded-For', `203.0.113.${i + 1}`);
      expect([200, 404]).toContain(res.status);
    }

    const blocked = await request(app)
      .post(`/api/notes/${noteId}/claim`)
      .set('X-Forwarded-For', '198.51.100.99');
    expect(blocked.status).toBe(429);
  });

  it('isolates independent client IP buckets when trust proxy is explicitly configured', async () => {
    const testApp = express();
    testApp.set('trust proxy', 1);
    testApp.use(
      '/limited',
      createRateLimiter({
        windowMs: 60_000,
        limit: 2,
        register: false,
        message: 'Limited'
      }),
      (req, res) => res.json({ ok: true })
    );

    expect((await request(testApp).get('/limited').set('X-Forwarded-For', '203.0.113.10')).status).toBe(200);
    expect((await request(testApp).get('/limited').set('X-Forwarded-For', '203.0.113.10')).status).toBe(200);
    expect((await request(testApp).get('/limited').set('X-Forwarded-For', '203.0.113.10')).status).toBe(429);

    // Different client IP behind the trusted proxy gets its own fresh bucket
    expect((await request(testApp).get('/limited').set('X-Forwarded-For', '203.0.113.20')).status).toBe(200);
  });

  it('resets rate-limit counters after the configured window expires', async () => {
    const testApp = express();
    testApp.use(
      '/short',
      createRateLimiter({
        windowMs: 80,
        limit: 1,
        register: false
      }),
      (req, res) => res.json({ ok: true })
    );

    expect((await request(testApp).get('/short')).status).toBe(200);
    expect((await request(testApp).get('/short')).status).toBe(429);

    await new Promise((resolve) => setTimeout(resolve, 120));

    expect((await request(testApp).get('/short')).status).toBe(200);
  });
});
