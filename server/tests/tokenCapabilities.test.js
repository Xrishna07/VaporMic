import fs from 'fs';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import { NOTE_TTL_MS } from '../src/config/noteLifecycle.js';
import {
  SENDER_COOKIE_NAME,
  generateCapabilityToken,
  hashCapabilityToken,
  verifyCapabilityHash,
  extractSenderToken,
  getNoteCookiePath,
  buildSenderCookie,
  buildClearSenderCookie,
  verifySenderToken
} from '../src/services/tokenService.js';
import {
  PLAYBACK_COOKIE_NAME,
  buildClearPlaybackCookie,
  verifyPlaybackSession
} from '../src/services/playbackService.js';
import { makeSyntheticWebmBuffer } from './helpers/audioFixtures.js';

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

const uploadSampleNote = async () =>
  request(app)
    .post('/api/notes')
    .attach('audio', makeSyntheticWebmBuffer('capability-test-audio-bytes'), {
      filename: 'sample.webm',
      contentType: 'audio/webm'
    })
    .field('duration', '12');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Separate recipient and sender capabilities (Task 3.1)', () => {
  it('generates unique 32-byte base64url tokens and hashes deterministically with SHA-256', () => {
    const tokenA = generateCapabilityToken();
    const tokenB = generateCapabilityToken();

    expect(tokenA).not.toBe(tokenB);
    expect(Buffer.from(tokenA, 'base64url')).toHaveLength(32);
    expect(Buffer.from(tokenB, 'base64url')).toHaveLength(32);

    const hashA1 = hashCapabilityToken(tokenA);
    const hashA2 = hashCapabilityToken(tokenA);
    const hashB = hashCapabilityToken(tokenB);

    expect(hashA1).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA1).toBe(hashA2);
    expect(hashA1).not.toBe(hashB);
    expect(hashA1).not.toBe(tokenA);

    expect(hashCapabilityToken('')).toBeNull();
    expect(hashCapabilityToken(null)).toBeNull();
    expect(hashCapabilityToken(undefined)).toBeNull();
    expect(hashCapabilityToken(12345)).toBeNull();
  });

  // Note: Unit tests verify correctness and rejection of malformed inputs, not constant-time execution timing.
  it('verifies matching hashes and rejects malformed inputs cleanly', () => {
    const token = generateCapabilityToken();
    const validHash = hashCapabilityToken(token);
    const otherHash = hashCapabilityToken(generateCapabilityToken());

    expect(verifyCapabilityHash(validHash, validHash)).toBe(true);
    expect(verifyCapabilityHash(validHash, otherHash)).toBe(false);

    // Malformed inputs
    expect(verifyCapabilityHash(null, validHash)).toBe(false);
    expect(verifyCapabilityHash(validHash, null)).toBe(false);
    expect(verifyCapabilityHash('', '')).toBe(false);
    expect(verifyCapabilityHash(validHash, validHash.slice(0, -2))).toBe(false);
    expect(verifyCapabilityHash('abc', 'abc')).toBe(false); // odd length
    expect(verifyCapabilityHash('zz'.repeat(32), 'zz'.repeat(32))).toBe(false); // non-hex
    expect(verifyCapabilityHash(123, 123)).toBe(false);
  });

  it('validates note IDs before constructing trailing-slash cookie paths', () => {
    expect(getNoteCookiePath('abc1234567')).toBe('/api/notes/abc1234567/');

    for (const badId of ['', 'ab', '../evil', 'a/b', 'id with spaces', 'a'.repeat(65)]) {
      expect(() => getNoteCookiePath(badId)).toThrow('Invalid note ID for cookie scope');
      expect(() =>
        buildSenderCookie({
          noteId: badId,
          token: 'tok',
          expiresAt: new Date(Date.now() + 60_000)
        })
      ).toThrow('Invalid note ID for cookie scope');
      expect(() => buildClearSenderCookie(badId)).toThrow('Invalid note ID for cookie scope');
    }
  });

  it('issues HttpOnly vapormic_sender cookie on POST /api/notes, hides secrets from JSON/URL/DB defaults, and sets Cache-Control: no-store', async () => {
    const res = await uploadSampleNote();
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');

    const senderCookie = parseSetCookie(res.headers['set-cookie']);
    expect(senderCookie.name).toBe(SENDER_COOKIE_NAME);
    expect(Buffer.from(senderCookie.value, 'base64url')).toHaveLength(32);
    expect(senderCookie.directives).toContain('HttpOnly');
    expect(senderCookie.directives).toContain('SameSite=Lax');
    expect(senderCookie.path).toBe(`/api/notes/${res.body.id}/`);
    expect(senderCookie.path.endsWith('/')).toBe(true);
    expect(senderCookie.maxAge).toBeGreaterThan(0);
    expect(senderCookie.maxAge).toBeLessThanOrEqual(NOTE_TTL_MS / 1000);

    const expectedHash = hashCapabilityToken(senderCookie.value);

    // Response JSON and recipient URL must never expose token or hash
    const bodyText = JSON.stringify(res.body);
    expect(bodyText).not.toContain(senderCookie.value);
    expect(bodyText).not.toContain(expectedHash);
    expect(res.body.url).toBe(`/listen/${res.body.id}`);
    expect(Object.keys(res.body).sort()).toEqual(['id', 'success', 'url']);

    // Default Mongoose queries exclude senderTokenHash
    const defaultDoc = await Note.findOne({ customId: res.body.id });
    expect(defaultDoc.senderTokenHash).toBeUndefined();

    // Explicit query confirms only the SHA-256 hash is persisted
    const docWithHash = await Note.findOne({ customId: res.body.id }).select('+senderTokenHash');
    expect(docWithHash.senderTokenHash).toBe(expectedHash);
    expect(docWithHash.senderTokenHash).not.toBe(senderCookie.value);
  });

  it('adds Secure attribute to sender cookies in production', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const setCookie = buildSenderCookie({
        noteId: 'prod_note1',
        token: 'sample-token',
        expiresAt: new Date(Date.now() + 60_000)
      });
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Path=/api/notes/prod_note1/');
      expect(setCookie).toContain('Secure');

      const clearCookie = buildClearSenderCookie('prod_note1');
      expect(clearCookie).toContain('HttpOnly');
      expect(clearCookie).toContain('SameSite=Lax');
      expect(clearCookie).toContain('Path=/api/notes/prod_note1/');
      expect(clearCookie).toContain('Max-Age=0');
      expect(clearCookie).toContain('Secure');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it('does not issue sender credentials on failed uploads (400, 415, 500)', async () => {
    const listTempUploads = () =>
      fs.existsSync(getUploadsDir()) ? fs.readdirSync(getUploadsDir()) : [];

    // 400: missing file
    const missingRes = await request(app).post('/api/notes').field('duration', '5');
    expect(missingRes.status).toBe(400);
    expect(missingRes.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);

    // 415: unsupported MIME type
    const badMimeRes = await request(app)
      .post('/api/notes')
      .attach('audio', Buffer.from('bytes'), {
        filename: 'bad.txt',
        contentType: 'text/plain'
      });
    expect(badMimeRes.status).toBe(415);
    expect(badMimeRes.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);

    // 500: DB persistence failure after Multer writes file
    vi.spyOn(Note.prototype, 'save').mockRejectedValueOnce(new Error('Simulated save failure'));
    const saveFailRes = await uploadSampleNote();
    expect(saveFailRes.status).toBe(500);
    expect(saveFailRes.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
  });

  it('never leaks or overwrites sender capability on GET metadata or POST claim, and keeps sender and playback capabilities independent', async () => {
    const createRes = await uploadSampleNote();
    expect(createRes.status).toBe(201);
    const noteId = createRes.body.id;
    const senderCookie = parseSetCookie(createRes.headers['set-cookie']);

    // GET metadata never returns senderTokenHash or sets cookies
    const getRes = await request(app).get(`/api/notes/${noteId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers['set-cookie']).toBeUndefined();
    expect(JSON.stringify(getRes.body)).not.toContain(senderCookie.value);
    expect(getRes.body.note.senderTokenHash).toBeUndefined();

    // Claiming sets only vapormic_playback (distinct name, independent random token)
    const claimRes = await request(app)
      .post(`/api/notes/${noteId}/claim`)
      .set('Cookie', senderCookie.rawCookiePair);
    expect(claimRes.status).toBe(200);
    const playbackCookie = parseSetCookie(claimRes.headers['set-cookie']);
    expect(playbackCookie.name).toBe(PLAYBACK_COOKIE_NAME);
    expect(playbackCookie.value).not.toBe(senderCookie.value);
    expect(JSON.stringify(claimRes.body)).not.toContain(senderCookie.value);
    expect(claimRes.body.note.senderTokenHash).toBeUndefined();

    // Clearing playback cookie targets vapormic_playback only
    expect(buildClearPlaybackCookie(noteId)).toContain(`${PLAYBACK_COOKIE_NAME}=;`);
    expect(buildClearPlaybackCookie(noteId)).not.toContain(SENDER_COOKIE_NAME);

    const stored = await Note.findOne({ customId: noteId }).select(
      '+senderTokenHash +playbackSessionHash'
    );
    expect(stored.senderTokenHash).not.toBe(stored.playbackSessionHash);

    // Cross-verification must fail in both directions
    expect(verifySenderToken(stored, senderCookie.value)).toBe(true);
    expect(verifySenderToken(stored, playbackCookie.value)).toBe(false);
    expect(verifyPlaybackSession(stored, playbackCookie.value)).toBe(true);
    expect(verifyPlaybackSession(stored, senderCookie.value)).toBe(false);

    // Sender token alone cannot stream the claimed note
    const unauthorizedStream = await request(app)
      .get(`/api/notes/${noteId}/stream`)
      .set('Cookie', senderCookie.rawCookiePair);
    expect(unauthorizedStream.status).toBe(404);
  });

  it('extracts sender cookie independently from playback cookie and fails closed for legacy/missing/wrong tokens', async () => {
    const token = generateCapabilityToken();
    const extracted = extractSenderToken({
      headers: {
        cookie: `${PLAYBACK_COOKIE_NAME}=play_tok; ${SENDER_COOKIE_NAME}=${encodeURIComponent(token)}`
      }
    });
    expect(extracted).toBe(token);
    expect(extractSenderToken({ headers: { cookie: `${PLAYBACK_COOKIE_NAME}=only_play` } })).toBeNull();

    const stored = { senderTokenHash: hashCapabilityToken(token) };
    expect(verifySenderToken(stored, token)).toBe(true);
    expect(verifySenderToken(stored, '')).toBe(false);
    expect(verifySenderToken(stored, null)).toBe(false);
    expect(verifySenderToken(stored, generateCapabilityToken())).toBe(false);

    // Legacy notes missing senderTokenHash MUST fail closed
    expect(verifySenderToken({ senderTokenHash: null }, token)).toBe(false);
    expect(verifySenderToken({}, token)).toBe(false);
    expect(verifySenderToken(null, token)).toBe(false);
  });

  it('scopes vapormic_sender cookie path with trailing slash so it does not prefix-match longer note IDs', () => {
    const shortId = 'noteA';
    const longerId = 'noteABC';
    const cookie = parseSetCookie(
      buildSenderCookie({
        noteId: shortId,
        token: 'sender-token-short',
        expiresAt: new Date(Date.now() + 60_000)
      })
    );

    expect(cookie.path).toBe(`/api/notes/${shortId}/`);
    expect(`/api/notes/${shortId}/destroy`.startsWith(cookie.path)).toBe(true);
    expect(`/api/notes/${longerId}/destroy`.startsWith(cookie.path)).toBe(false);
  });
});
