import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import app, { cleanupOrphanFiles } from '../src/server.js';
import { parseByteRange } from '../src/controllers/noteController.js';
import { getUploadsDir, resolveUploadFilePath } from '../src/config/paths.js';
import {
  normalizeAudioMimeType,
  getSupportedAudioFormat,
  getContentTypeForNote
} from '../src/config/audioFormats.js';
import { NOTE_STATUS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import { PLAYBACK_COOKIE_NAME, hashPlaybackToken } from '../src/services/playbackService.js';
import { SENDER_COOKIE_NAME, hashCapabilityToken } from '../src/services/tokenService.js';
import {
  makeSyntheticWebmBuffer,
  makeSyntheticBufferForMime
} from './helpers/audioFixtures.js';
import Note from '../src/models/Note.js';

const extractSetCookiePair = (headers, cookieName) => {
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const match = list.find((entry) => entry.startsWith(`${cookieName}=`));
  return match ? match.split(';')[0] : null;
};

const makeDirectSenderSession = (rawToken = 'test-sender-session-token') => ({
  senderTokenHash: hashCapabilityToken(rawToken),
  senderCookiePair: `${SENDER_COOKIE_NAME}=${rawToken}`
});

const claimStreamCookie = async (noteId) => {
  const res = await request(app).post(`/api/notes/${noteId}/claim`);
  expect(res.status).toBe(200);
  const header = Array.isArray(res.headers['set-cookie'])
    ? res.headers['set-cookie'][0]
    : res.headers['set-cookie'];
  return header.split(';')[0];
};

const makeDirectReservedSession = (rawToken = 'test-stream-session-token') => ({
  status: NOTE_STATUS.RESERVED,
  reservedAt: new Date(),
  playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
  playbackSessionHash: hashPlaybackToken(rawToken),
  cookiePair: `${PLAYBACK_COOKIE_NAME}=${rawToken}`
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const realUploadsDir = path.resolve(__dirname, '../uploads');

const snapshotRealUploads = () =>
  fs
    .readdirSync(realUploadsDir, { withFileTypes: true })
    .filter((entry) => entry.name !== '.gitkeep')
    .map((entry) => {
      const fullPath = path.join(realUploadsDir, entry.name);
      if (entry.isFile() && !entry.isSymbolicLink()) {
        const content = fs.readFileSync(fullPath);
        return {
          name: entry.name,
          type: 'file',
          size: content.length,
          sha256: crypto.createHash('sha256').update(content).digest('hex')
        };
      }
      return {
        name: entry.name,
        type: entry.isSymbolicLink() ? 'symlink' : 'other'
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

let initialRealUploadsSnapshot = [];
beforeAll(() => {
  initialRealUploadsSnapshot = snapshotRealUploads();
});

const listTempUploads = () =>
  fs.existsSync(process.env.UPLOADS_DIR)
    ? fs.readdirSync(process.env.UPLOADS_DIR)
    : [];

describe('Backend test infrastructure smoke tests', () => {
  it('uses isolated vapormic_test database and temporary uploads directory', () => {
    expect(process.env.NODE_ENV).toBe('test');
    expect(mongoose.connection.name).toBe('vapormic_test');
    expect(process.env.UPLOADS_DIR).toBeTruthy();
    expect(path.resolve(process.env.UPLOADS_DIR)).not.toBe(realUploadsDir);
    expect(getUploadsDir()).toBe(path.resolve(process.env.UPLOADS_DIR));
  });

  it('responds to GET /api/health', async () => {
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.app).toBe('VaporMic API');
  });

  it('returns 404 for a nonexistent note ID', async () => {
    const res = await request(app).get('/api/notes/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Message expired or destroyed' });
  });

  it('uploads, streams, retrieves, and destroys a note using isolated canonical storage', async () => {
    const dummyAudio = makeSyntheticWebmBuffer('dummy-vapormic-test-audio-bytes');

    const createRes = await request(app)
      .post('/api/notes')
      .attach('audio', dummyAudio, {
        filename: 'test-note.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '5.5');

    expect(createRes.status).toBe(201);
    expect(createRes.body.success).toBe(true);
    expect(createRes.body.id).toHaveLength(10);
    expect(createRes.body.url).toBe(`/listen/${createRes.body.id}`);

    const noteId = createRes.body.id;
    const senderCookie = extractSetCookiePair(createRes.headers, SENDER_COOKIE_NAME);
    expect(senderCookie).toBeTruthy();

    // Verify file landed in the temporary canonical directory, not server/uploads
    const tempFiles = listTempUploads();
    expect(tempFiles).toHaveLength(1);
    expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);

    // Verify DB preserves existing "uploads/<filename>" format
    const savedDoc = await Note.findOne({ customId: noteId });
    expect(savedDoc.filePath).toBe(path.join('uploads', tempFiles[0]));

    const getRes = await request(app).get(`/api/notes/${noteId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.note.id).toBe(noteId);
    expect(getRes.body.note.duration).toBe(5.5);

    // Verify streaming endpoint reads the canonical file for an authorized session
    const streamCookie = await claimStreamCookie(noteId);
    const streamRes = await request(app)
      .get(`/api/notes/${noteId}/stream`)
      .set('Cookie', streamCookie)
      .buffer(true)
      .parse((res, cb) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers['content-type']).toBe('audio/webm');
    expect(Buffer.compare(streamRes.body, dummyAudio)).toBe(0);

    // Verify public static /uploads route is removed even while the file exists
    const staticRes = await request(app).get(`/uploads/${tempFiles[0]}`);
    expect(staticRes.status).toBe(404);
    expect(staticRes.body).toEqual({ error: 'Endpoint not found' });

    const destroyRes = await request(app)
      .post(`/api/notes/${noteId}/destroy`)
      .set('Cookie', senderCookie);
    expect(destroyRes.status).toBe(200);
    expect(destroyRes.body).toEqual({ success: true });

    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);

    const afterDestroyRes = await request(app).get(`/api/notes/${noteId}`);
    expect(afterDestroyRes.status).toBe(404);
  });

  it('leaves state behind in one test for afterEach cleanup verification (create)', async () => {
    const dummyAudio = makeSyntheticWebmBuffer('cleanup-verification-audio');

    const res = await request(app)
      .post('/api/notes')
      .attach('audio', dummyAudio, {
        filename: 'cleanup-check.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '2');

    expect(res.status).toBe(201);
    expect(await Note.countDocuments()).toBe(1);
    expect(listTempUploads()).toHaveLength(1);
    expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);
  });

  it('starts the next test with a clean database and empty temporary uploads directory', async () => {
    expect(await Note.countDocuments()).toBe(0);
    expect(listTempUploads()).toHaveLength(0);
    expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);
  });
});

describe('Canonical upload path handling and security (Task 1.1)', () => {
  it('resolves valid relative upload paths inside the canonical directory', () => {
    const expected = path.resolve(getUploadsDir(), 'note-123-abc.webm');

    expect(resolveUploadFilePath('uploads/note-123-abc.webm')).toBe(expected);
    expect(resolveUploadFilePath('uploads\\note-123-abc.webm')).toBe(expected);
    expect(resolveUploadFilePath('note-123-abc.webm')).toBe(expected);
  });

  it('rejects absolute paths, traversal attempts, nested paths, and invalid values', () => {
    const invalidPaths = [
      '',
      '   ',
      null,
      undefined,
      123,
      '.',
      '..',
      'uploads/',
      'uploads/.',
      'uploads/..',
      '../secret.webm',
      '..\\secret.webm',
      'uploads/../secret.webm',
      'uploads/../../etc/passwd',
      'uploads/nested/file.webm',
      'other/file.webm',
      'uploads//file.webm',
      '/etc/passwd',
      '\\Windows\\System32\\config',
      'C:\\Windows\\win.ini',
      'C:/Windows/win.ini',
      '\\\\server\\share\\file.webm',
      'note\0.webm',
      'note.webm:ads'
    ];

    for (const invalidPath of invalidPaths) {
      expect(() => resolveUploadFilePath(invalidPath)).toThrow('Invalid upload file path');
    }
  });

  it('prevents API routes from accessing files referenced by tampered DB paths', async () => {
    const session = makeDirectReservedSession('tampered-session-token');
    const sender = makeDirectSenderSession('tampered-sender-token');
    await Note.create({
      customId: 'tampered01',
      filePath: '../outside.webm',
      contentType: 'audio/webm',
      duration: 1,
      status: session.status,
      reservedAt: session.reservedAt,
      playbackLeaseExpiresAt: session.playbackLeaseExpiresAt,
      playbackSessionHash: session.playbackSessionHash,
      senderTokenHash: sender.senderTokenHash
    });

    const getRes = await request(app).get('/api/notes/tampered01');
    expect(getRes.status).toBe(500);

    const streamRes = await request(app)
      .get('/api/notes/tampered01/stream')
      .set('Cookie', session.cookiePair);
    expect(streamRes.status).toBe(500);

    // Unauthorized caller never reaches path resolution
    const unauthDestroyRes = await request(app).post('/api/notes/tampered01/destroy');
    expect(unauthDestroyRes.status).toBe(404);

    // Authorized sender still hits safe path rejection without deleting the DB record
    const destroyRes = await request(app)
      .post('/api/notes/tampered01/destroy')
      .set('Cookie', sender.senderCookiePair);
    expect(destroyRes.status).toBe(500);

    // Record must remain untouched because invalid path threw before deletion
    expect(await Note.countDocuments({ customId: 'tampered01' })).toBe(1);
    expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);
  });

  it('cleans up only expired regular files directly inside the canonical uploads directory', async () => {
    const uploadsDir = getUploadsDir();
    const expiredFile = path.join(uploadsDir, 'expired-note.webm');
    const recentFile = path.join(uploadsDir, 'recent-note.webm');
    const gitkeepFile = path.join(uploadsDir, '.gitkeep');
    const nestedDir = path.join(uploadsDir, 'nested');
    const nestedExpiredFile = path.join(nestedDir, 'nested-expired.webm');

    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(expiredFile, 'old');
    fs.writeFileSync(recentFile, 'new');
    fs.writeFileSync(gitkeepFile, '');
    fs.writeFileSync(nestedExpiredFile, 'nested-old');

    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    fs.utimesSync(expiredFile, oldTime, oldTime);
    fs.utimesSync(gitkeepFile, oldTime, oldTime);
    fs.utimesSync(nestedExpiredFile, oldTime, oldTime);

    await cleanupOrphanFiles();

    expect(fs.existsSync(expiredFile)).toBe(false);
    expect(fs.existsSync(recentFile)).toBe(true);
    expect(fs.existsSync(gitkeepFile)).toBe(true);
    expect(fs.existsSync(nestedExpiredFile)).toBe(true);
    expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);
  });

  it('never serves /uploads publicly even for direct directory requests', async () => {
    const res = await request(app).get('/uploads/nonexistent.webm');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Endpoint not found' });
  });
});

describe('Audio MIME type and extension handling (Task 1.2)', () => {
  const binaryParser = (res, cb) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  it('normalizes MIME types for case, whitespace, and codec parameters', () => {
    expect(normalizeAudioMimeType('AUDIO/WEBM; codecs=opus')).toBe('audio/webm');
    expect(normalizeAudioMimeType('  audio/Ogg ;codecs=opus  ')).toBe('audio/ogg');
    expect(normalizeAudioMimeType('Audio/MP4; codecs="mp4a.40.2"')).toBe('audio/mp4');
    expect(normalizeAudioMimeType('')).toBe('');
    expect(normalizeAudioMimeType(null)).toBe('');

    expect(getSupportedAudioFormat('  AUDIO/OGG ; codecs=opus ')).toEqual({
      contentType: 'audio/ogg',
      extension: '.ogg'
    });
    expect(getSupportedAudioFormat('video/webm')).toBeNull();
    expect(getSupportedAudioFormat('application/octet-stream')).toBeNull();
    expect(getSupportedAudioFormat('audio/x-unknown')).toBeNull();
    expect(getSupportedAudioFormat('toString')).toBeNull();
  });

  it('infers legacy note content type from recognized extensions without assuming WebM for unknown files', () => {
    expect(getContentTypeForNote({ filePath: 'uploads/old.webm' })).toBe('audio/webm');
    expect(getContentTypeForNote({ filePath: 'uploads/old.ogg' })).toBe('audio/ogg');
    expect(getContentTypeForNote({ filePath: 'uploads/old.mp4' })).toBe('audio/mp4');
    expect(getContentTypeForNote({ filePath: 'uploads/old.bin' })).toBeNull();
    expect(getContentTypeForNote({ filePath: 'uploads/old' })).toBeNull();
    expect(getContentTypeForNote({ filePath: 'uploads/old.webm', contentType: 'audio/ogg' })).toBe(
      'audio/ogg'
    );
    expect(getContentTypeForNote({ filePath: 'uploads/old.webm', contentType: 'text/plain' })).toBeNull();
  });

  it.each([
    {
      label: 'plain WebM',
      uploadedMime: 'audio/webm',
      uploadedName: 'note.webm',
      expectedMime: 'audio/webm',
      expectedExt: '.webm'
    },
    {
      label: 'WebM with codec parameter',
      uploadedMime: 'audio/webm;codecs=opus',
      uploadedName: 'note.webm',
      expectedMime: 'audio/webm',
      expectedExt: '.webm'
    },
    {
      label: 'OGG with codec parameter and misleading filename',
      uploadedMime: 'audio/ogg; codecs=opus',
      uploadedName: 'evil.html',
      expectedMime: 'audio/ogg',
      expectedExt: '.ogg'
    },
    {
      label: 'MP4 with uppercase, whitespace, codec parameter, and misleading .webm filename',
      uploadedMime: ' AUDIO/MP4 ; codecs=mp4a.40.2 ',
      uploadedName: 'voice.webm',
      expectedMime: 'audio/mp4',
      expectedExt: '.mp4'
    }
  ])(
    'stores canonical extension/contentType and streams full & Range responses for $label',
    async ({ uploadedMime, uploadedName, expectedMime, expectedExt }) => {
      const dummyAudio = makeSyntheticBufferForMime(expectedMime, '0123456789-sample-audio-bytes');

      const createRes = await request(app)
        .post('/api/notes')
        .attach('audio', dummyAudio, {
          filename: uploadedName,
          contentType: uploadedMime
        })
        .field('duration', '3.5');

      expect(createRes.status).toBe(201);
      const noteId = createRes.body.id;

      const files = listTempUploads();
      expect(files).toHaveLength(1);
      expect(path.extname(files[0])).toBe(expectedExt);
      expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);

      const savedDoc = await Note.findOne({ customId: noteId });
      expect(savedDoc.contentType).toBe(expectedMime);
      expect(path.extname(savedDoc.filePath)).toBe(expectedExt);

      // Metadata includes canonical contentType
      const getRes = await request(app).get(`/api/notes/${noteId}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.note.contentType).toBe(expectedMime);

      // Full stream returns canonical Content-Type for authorized session
      const streamCookie = await claimStreamCookie(noteId);
      const streamRes = await request(app)
        .get(`/api/notes/${noteId}/stream`)
        .set('Cookie', streamCookie)
        .buffer(true)
        .parse(binaryParser);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers['content-type']).toBe(expectedMime);
      expect(Buffer.compare(streamRes.body, dummyAudio)).toBe(0);

      // Range stream (206) returns canonical Content-Type
      const rangeRes = await request(app)
        .get(`/api/notes/${noteId}/stream`)
        .set('Cookie', streamCookie)
        .set('Range', 'bytes=0-4')
        .buffer(true)
        .parse(binaryParser);
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers['content-type']).toBe(expectedMime);
      expect(Buffer.compare(rangeRes.body, dummyAudio.subarray(0, 5))).toBe(0);
    }
  );

  it.each([
    'video/webm',
    'application/octet-stream',
    'audio/x-unknown',
    'audio/wav',
    'audio/mpeg',
    'text/plain',
    'image/png',
    'video/mp4'
  ])(
    'rejects unsupported MIME type "%s" with HTTP 415 and writes no file or DB record',
    async (badMime) => {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', Buffer.from('not-allowed'), {
          filename: 'bad.webm',
          contentType: badMime
        })
        .field('duration', '1');

      expect(res.status).toBe(415);
      expect(res.body.error).toContain('Unsupported audio format');
      expect(listTempUploads()).toHaveLength(0);
      expect(await Note.countDocuments()).toBe(0);
      expect(snapshotRealUploads()).toEqual(initialRealUploadsSnapshot);
    }
  );

  it('supports legacy notes missing contentType by inferring from file extension', async () => {
    const legacyFilename = 'legacy-note.ogg';
    const legacyBytes = Buffer.from('legacy-ogg-bytes');
    fs.writeFileSync(path.join(getUploadsDir(), legacyFilename), legacyBytes);

    // Insert directly via collection to bypass schema defaults, simulating pre-1.2 records
    await Note.collection.insertOne({
      customId: 'legacyogg1',
      filePath: path.join('uploads', legacyFilename),
      duration: 4,
      isListened: false,
      createdAt: new Date()
    });

    const getRes = await request(app).get('/api/notes/legacyogg1');
    expect(getRes.status).toBe(200);
    expect(getRes.body.note.contentType).toBe('audio/ogg');

    const streamCookie = await claimStreamCookie('legacyogg1');
    const streamRes = await request(app)
      .get('/api/notes/legacyogg1/stream')
      .set('Cookie', streamCookie)
      .buffer(true)
      .parse(binaryParser);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers['content-type']).toBe('audio/ogg');
    expect(Buffer.compare(streamRes.body, legacyBytes)).toBe(0);
  });

  it('still streams legacy WebM notes missing contentType as audio/webm', async () => {
    const legacyFilename = 'legacy-note.webm';
    const legacyBytes = Buffer.from('legacy-webm-bytes');
    fs.writeFileSync(path.join(getUploadsDir(), legacyFilename), legacyBytes);

    await Note.collection.insertOne({
      customId: 'legacywbm1',
      filePath: path.join('uploads', legacyFilename),
      duration: 2,
      isListened: false,
      createdAt: new Date()
    });

    const streamCookie = await claimStreamCookie('legacywbm1');
    const streamRes = await request(app)
      .get('/api/notes/legacywbm1/stream')
      .set('Cookie', streamCookie)
      .buffer(true)
      .parse(binaryParser);
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers['content-type']).toBe('audio/webm');
    expect(Buffer.compare(streamRes.body, legacyBytes)).toBe(0);
  });

  it('does not silently label an unknown legacy file extension as audio/webm', async () => {
    const legacyFilename = 'legacy-note.bin';
    fs.writeFileSync(path.join(getUploadsDir(), legacyFilename), Buffer.from('unknown-bytes'));

    await Note.collection.insertOne({
      customId: 'legacyunk1',
      filePath: path.join('uploads', legacyFilename),
      duration: 2,
      isListened: false,
      createdAt: new Date()
    });

    const streamCookie = await claimStreamCookie('legacyunk1');
    const streamRes = await request(app)
      .get('/api/notes/legacyunk1/stream')
      .set('Cookie', streamCookie);
    expect(streamRes.status).toBe(415);
    expect(streamRes.body.error).toBe('Unsupported audio format');
  });
});

describe('Request, stream, and file-operation error handling (Task 1.4)', () => {
  const binaryParser = (res, cb) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const seedNote = async (customId, content = '0123456789abcdefghij', ext = '.webm', contentType = 'audio/webm') => {
    const filename = `note-${customId}${ext}`;
    const absPath = path.join(getUploadsDir(), filename);
    fs.writeFileSync(absPath, content);
    const sender = makeDirectSenderSession(`sender-${customId}`);
    await Note.create({
      customId,
      filePath: path.join('uploads', filename),
      contentType,
      duration: 3,
      senderTokenHash: sender.senderTokenHash
    });
    return {
      absPath,
      filename,
      buffer: Buffer.from(content),
      senderCookiePair: sender.senderCookiePair
    };
  };

  it('parses valid closed, open-ended, suffix, and clamped byte ranges', () => {
    expect(parseByteRange('bytes=0-4', 20)).toEqual({ start: 0, end: 4 });
    expect(parseByteRange('bytes=5-', 20)).toEqual({ start: 5, end: 19 });
    expect(parseByteRange('bytes=-5', 20)).toEqual({ start: 15, end: 19 });
    expect(parseByteRange('bytes=-999', 20)).toEqual({ start: 0, end: 19 });
    expect(parseByteRange('bytes=5-9999', 20)).toEqual({ start: 5, end: 19 });
    expect(parseByteRange('  bytes=2-6  ', 20)).toEqual({ start: 2, end: 6 });
  });

  it('rejects malformed, negative, decimal, multi-range, empty, unsafe, and zero-byte ranges', () => {
    const invalidRanges = [
      '',
      'items=0-5',
      'bytes=',
      'bytes=-',
      'bytes=-0',
      'bytes=-5-10',
      'bytes=0-10-20',
      'bytes=0-1, 2-3',
      'bytes=abc-def',
      'bytes=0-abc',
      'bytes=1.5-3.2',
      'bytes=10-5',
      'bytes=20-',
      'bytes=999999999999999999999-',
      'bytes=0-999999999999999999999',
      null,
      undefined
    ];

    for (const header of invalidRanges) {
      expect(parseByteRange(header, 20)).toBeNull();
    }

    // Zero-byte file cannot satisfy any byte range
    expect(parseByteRange('bytes=0-0', 0)).toBeNull();
    expect(parseByteRange('bytes=0-', 0)).toBeNull();
    expect(parseByteRange('bytes=-1', 0)).toBeNull();
  });

  it('returns accurate 206 responses and headers for closed, open-ended, suffix, and clamped ranges', async () => {
    await seedNote('rangeok001', '0123456789abcdefghij');
    const streamCookie = await claimStreamCookie('rangeok001');

    const cases = [
      { header: 'bytes=0-4', contentRange: 'bytes 0-4/20', body: '01234', length: '5' },
      { header: 'bytes=15-', contentRange: 'bytes 15-19/20', body: 'fghij', length: '5' },
      { header: 'bytes=-5', contentRange: 'bytes 15-19/20', body: 'fghij', length: '5' },
      { header: 'bytes=17-9999', contentRange: 'bytes 17-19/20', body: 'hij', length: '3' }
    ];

    for (const c of cases) {
      const res = await request(app)
        .get('/api/notes/rangeok001/stream')
        .set('Cookie', streamCookie)
        .set('Range', c.header)
        .buffer(true)
        .parse(binaryParser);

      expect(res.status).toBe(206);
      expect(res.headers['content-range']).toBe(c.contentRange);
      expect(res.headers['content-length']).toBe(c.length);
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-type']).toBe('audio/webm');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.body.toString()).toBe(c.body);
    }
  });

  it('returns 416 with Content-Range for malformed, unsatisfiable, and zero-byte ranges', async () => {
    await seedNote('rangebad01', '0123456789');
    const badStreamCookie = await claimStreamCookie('rangebad01');

    for (const badRange of [
      'bytes=9999-',
      'bytes=5-2',
      'bytes=abc-def',
      'bytes=-',
      'bytes=-5-10',
      'bytes=0-1,2-3',
      'items=0-5',
      'bytes=1.5-3.2',
      'bytes=-0'
    ]) {
      const res = await request(app)
        .get('/api/notes/rangebad01/stream')
        .set('Cookie', badStreamCookie)
        .set('Range', badRange);

      expect(res.status).toBe(416);
      expect(res.headers['content-range']).toBe('bytes */10');
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.body).toEqual({ error: 'Requested range not satisfiable' });
    }

    await seedNote('rangezero1', '');
    const zeroStreamCookie = await claimStreamCookie('rangezero1');
    const zeroRes = await request(app)
      .get('/api/notes/rangezero1/stream')
      .set('Cookie', zeroStreamCookie)
      .set('Range', 'bytes=0-0');
    expect(zeroRes.status).toBe(416);
    expect(zeroRes.headers['content-range']).toBe('bytes */0');
    expect(zeroRes.headers['accept-ranges']).toBe('bytes');
  });

  it('returns 404 and cleans up stale DB records when the audio file is missing', async () => {
    await Note.create({
      customId: 'missing001',
      filePath: path.join('uploads', 'missing-file.webm'),
      contentType: 'audio/webm',
      duration: 2
    });

    const getRes = await request(app).get('/api/notes/missing001');
    expect(getRes.status).toBe(404);
    expect(await Note.countDocuments({ customId: 'missing001' })).toBe(0);

    const session = makeDirectReservedSession('missing-stream-token');
    await Note.create({
      customId: 'missing002',
      filePath: path.join('uploads', 'missing-file-2.webm'),
      contentType: 'audio/webm',
      duration: 2,
      status: session.status,
      reservedAt: session.reservedAt,
      playbackLeaseExpiresAt: session.playbackLeaseExpiresAt,
      playbackSessionHash: session.playbackSessionHash
    });

    const streamRes = await request(app)
      .get('/api/notes/missing002/stream')
      .set('Cookie', session.cookiePair);
    expect(streamRes.status).toBe(404);
    expect(await Note.countDocuments({ customId: 'missing002' })).toBe(0);
  });

  it('returns clean 404/500 JSON when stream emits an error before opening', async () => {
    await seedNote('streamerr1', 'hello-world');
    const streamCookie = await claimStreamCookie('streamerr1');

    const makeFailingStream = (code) => {
      const fake = new EventEmitter();
      fake.destroy = vi.fn();
      fake.pipe = vi.fn();
      process.nextTick(() => {
        const err = new Error(`Simulated ${code}`);
        err.code = code;
        fake.emit('error', err);
      });
      return fake;
    };

    vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => makeFailingStream('ENOENT'));
    const enoentRes = await request(app)
      .get('/api/notes/streamerr1/stream')
      .set('Cookie', streamCookie);
    expect(enoentRes.status).toBe(404);
    expect(enoentRes.body).toEqual({ error: 'Message expired or destroyed' });

    vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => makeFailingStream('EACCES'));
    const eaccesRes = await request(app)
      .get('/api/notes/streamerr1/stream')
      .set('Cookie', streamCookie);
    expect(eaccesRes.status).toBe(500);
    expect(eaccesRes.body).toEqual({ error: 'Failed to stream audio' });
  });

  it('destroys response safely without crashing when stream errors after headers are sent', async () => {
    await seedNote('streammid1', '0123456789abcdefghij');
    const streamCookie = await claimStreamCookie('streammid1');

    const fake = new EventEmitter();
    fake.destroy = vi.fn();
    fake.pipe = vi.fn((res) => {
      res.write('01234');
      setTimeout(() => {
        const err = new Error('Simulated mid-stream EIO');
        err.code = 'EIO';
        fake.emit('error', err);
      }, 20);
    });

    vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      process.nextTick(() => fake.emit('open'));
      return fake;
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const { port } = server.address();
      const outcome = await new Promise((resolve) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/notes/streammid1/stream`,
          { headers: { Cookie: streamCookie } },
          (res) => {
          const status = res.statusCode;
          res.on('error', (err) => resolve({ status, aborted: true, message: err.message }));
          res.on('aborted', () => resolve({ status, aborted: true }));
          res.on('end', () => resolve({ status, aborted: false }));
          res.resume();
        });
        req.on('error', (err) => resolve({ aborted: true, message: err.message }));
      });

      expect(outcome.status).toBe(200);
      expect(outcome.aborted).toBe(true);
      expect(fake.destroy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('destroys unfinished stream on early client disconnect', async () => {
    await seedNote('streamdsc1', '0123456789abcdefghij');
    const streamCookie = await claimStreamCookie('streamdsc1');

    let streamDestroyed = false;
    const fake = new EventEmitter();
    fake.destroy = vi.fn(() => {
      streamDestroyed = true;
    });
    fake.pipe = vi.fn((res) => {
      // Keep response open without ending to simulate an active transfer
      res.write('01234');
    });

    vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => {
      process.nextTick(() => fake.emit('open'));
      return fake;
    });

    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const { port } = server.address();
      await new Promise((resolve) => {
        const req = http.get(
          `http://127.0.0.1:${port}/api/notes/streamdsc1/stream`,
          { headers: { Cookie: streamCookie } },
          (res) => {
          res.once('data', () => {
            req.destroy();
            setTimeout(resolve, 50);
          });
        });
        req.on('error', () => {});
      });

      expect(streamDestroyed).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects oversized uploads (>25 MB) with HTTP 413 without buffering 25 MB in memory', async () => {
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });

    try {
      const { port } = server.address();
      const boundary = '----VaporMicTestBoundary';
      const head =
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="audio"; filename="big.webm"\r\n' +
        'Content-Type: audio/webm\r\n\r\n';
      const tail = `\r\n--${boundary}--\r\n`;
      const chunk = Buffer.alloc(64 * 1024, 0x61); // single reusable 64 KB buffer
      const totalChunks = 401; // 25 MB + 64 KB

      const response = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/notes',
            method: 'POST',
            headers: {
              'Content-Type': `multipart/form-data; boundary=${boundary}`
            }
          },
          (res) => {
            let raw = '';
            res.on('data', (d) => {
              raw += d.toString();
            });
            res.on('end', () => {
              let json = {};
              try {
                json = JSON.parse(raw);
              } catch {
                // leave empty
              }
              resolve({ status: res.statusCode, headers: res.headers, body: json });
            });
          }
        );

        req.on('error', (err) => {
          // Ignore write-after-reject socket reset once server responds 413
          if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') {
            reject(err);
          }
        });

        req.write(head);
        let sent = 0;
        const writeNext = () => {
          while (sent < totalChunks) {
            sent += 1;
            if (!req.write(chunk)) {
              req.once('drain', writeNext);
              return;
            }
          }
          req.end(tail);
        };
        writeNext();
      });

      expect(response.status).toBe(413);
      expect(response.body.error).toMatch(/File too large/i);
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(await Note.countDocuments()).toBe(0);
      expect(listTempUploads()).toHaveLength(0);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('rejects unexpected upload field names with HTTP 400', async () => {
    const res = await request(app)
      .post('/api/notes')
      .attach('wrongField', Buffer.from('bytes'), {
        filename: 'note.webm',
        contentType: 'audio/webm'
      });

    expect(res.status).toBe(400);
    expect(res.body.error).toBeTruthy();
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await Note.countDocuments()).toBe(0);
    expect(listTempUploads()).toHaveLength(0);
  });

  it('sanitizes negative and non-finite duration values to 0', async () => {
    for (const badDuration of ['-5', 'Infinity', 'not-a-number']) {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', makeSyntheticWebmBuffer('valid-bytes'), {
          filename: 'note.webm',
          contentType: 'audio/webm'
        })
        .field('duration', badDuration);

      expect(res.status).toBe(201);
      const doc = await Note.findOne({ customId: res.body.id });
      expect(doc.duration).toBe(0);
    }
  });

  it('retains DB metadata on EACCES deletion failure and succeeds on retry', async () => {
    const { absPath, senderCookiePair } = await seedNote('delerr0001', 'keep-me-until-deleted');

    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      const err = new Error('Permission denied');
      err.code = 'EACCES';
      throw err;
    });

    const failRes = await request(app)
      .post('/api/notes/delerr0001/destroy')
      .set('Cookie', senderCookiePair);
    expect(failRes.status).toBe(500);
    expect(failRes.body.error).toBe('Failed to delete audio file; note retained for retry');
    expect(failRes.body.error).not.toContain(absPath);
    expect(await Note.countDocuments({ customId: 'delerr0001' })).toBe(1);
    expect(fs.existsSync(absPath)).toBe(true);

    // Retry succeeds once filesystem error clears
    unlinkSpy.mockRestore();
    const retryRes = await request(app)
      .post('/api/notes/delerr0001/destroy')
      .set('Cookie', senderCookiePair);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body).toEqual({ success: true });
    expect(await Note.countDocuments({ customId: 'delerr0001' })).toBe(0);
    expect(fs.existsSync(absPath)).toBe(false);
  });

  it('treats ENOENT during destroyNote unlink as already deleted', async () => {
    const { senderCookiePair } = await seedNote('delenoent1', 'vanishing-file');

    vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async () => {
      const err = new Error('File already gone');
      err.code = 'ENOENT';
      throw err;
    });

    const res = await request(app)
      .post('/api/notes/delenoent1/destroy')
      .set('Cookie', senderCookiePair);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(await Note.countDocuments({ customId: 'delenoent1' })).toBe(0);
  });

  it('returns HTTP 403 for disallowed CORS origins', async () => {
    const res = await request(app)
      .get('/api/health')
      .set('Origin', 'https://disallowed.example');

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: 'Blocked by CORS policy' });
  });

  it('returns HTTP 400 with safe message for malformed JSON payloads', async () => {
    const res = await request(app)
      .post('/api/notes/any-id/destroy')
      .set('Content-Type', 'application/json')
      .send('{"invalid": }');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Invalid JSON payload' });
  });

  it('returns generic 404 for malformed note IDs on GET /api/notes/:id', async () => {
    for (const badId of ['bad!', 'ab', 'a'.repeat(65), 'foo$bar']) {
      const res = await request(app).get(`/api/notes/${encodeURIComponent(badId)}`);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'Message expired or destroyed' });
    }
  });

  it('returns a generic 500 error without leaking internal details on unexpected errors', async () => {
    // Reject origin middleware is 403; use a custom middleware-triggering error via Multer filter spy?
    // Even simpler: trigger an unexpected error passed to next(err) via CORS callback with generic Error
    // Check getNote invalid path returns safe generic error message (no internal path)
    await Note.create({
      customId: 'safeerr001',
      filePath: '../secret-internal-path.webm',
      contentType: 'audio/webm',
      duration: 1
    });

    const res = await request(app).get('/api/notes/safeerr001');
    expect(res.status).toBe(500);
    expect(res.body.error).not.toContain('secret-internal-path');
    expect(res.body.error).not.toContain(getUploadsDir());
  });
});
