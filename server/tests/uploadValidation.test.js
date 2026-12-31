import fs from 'fs';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app from '../src/server.js';
import Note from '../src/models/Note.js';
import { getUploadsDir } from '../src/config/paths.js';
import {
  MAX_FILE_SIZE_BYTES,
  MAX_DURATION_SECONDS,
  isValidWebmHeader,
  isValidOggHeader,
  isValidMp4Header
} from '../src/config/audioFormats.js';
import {
  makeSyntheticWebmBuffer,
  makeSyntheticMatroskaBuffer,
  makeSyntheticOggBuffer,
  makeSyntheticMp4Buffer
} from './helpers/audioFixtures.js';

const listTempUploads = () =>
  fs.existsSync(getUploadsDir()) ? fs.readdirSync(getUploadsDir()) : [];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Upload validation and container-header inspection (Task 3.4)', () => {
  it('accepts valid synthetic WebM, Ogg, and MP4 container headers', async () => {
    const cases = [
      { mime: 'audio/webm', ext: '.webm', buffer: makeSyntheticWebmBuffer() },
      { mime: 'audio/ogg', ext: '.ogg', buffer: makeSyntheticOggBuffer() },
      { mime: 'audio/mp4', ext: '.mp4', buffer: makeSyntheticMp4Buffer('mp42') },
      { mime: 'audio/mp4', ext: '.mp4', buffer: makeSyntheticMp4Buffer('M4A ') },
      { mime: 'audio/mp4', ext: '.mp4', buffer: makeSyntheticMp4Buffer('isom') }
    ];

    for (const item of cases) {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', item.buffer, {
          filename: `valid${item.ext}`,
          contentType: item.mime
        })
        .field('duration', '12');

      expect(res.status).toBe(201);
      expect(res.headers['set-cookie']).toBeDefined();
    }
    expect(await Note.countDocuments()).toBe(cases.length);
  });

  it('rejects upload without an audio file with HTTP 400 and leaves no file, DB record, or sender cookie', async () => {
    const res = await request(app)
      .post('/api/notes')
      .field('duration', '10');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'Audio file is required' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
  });

  it('rejects empty (0-byte) files with HTTP 400 and leaves no file, DB record, or sender cookie', async () => {
    const res = await request(app)
      .post('/api/notes')
      .attach('audio', Buffer.alloc(0), {
        filename: 'empty.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '1');

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/empty/i);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
  });

  it('rejects spoofed MIME types (text, HTML, PNG, Matroska MKV) with HTTP 415 and cleans up', async () => {
    const spoofedCases = [
      { mime: 'audio/webm', body: Buffer.from('plain text masquerading as webm') },
      { mime: 'audio/webm', body: Buffer.from('<html>webm substring is NOT a DocType!</html>') },
      { mime: 'audio/webm', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }, // PNG
      { mime: 'audio/webm', body: makeSyntheticMatroskaBuffer() }, // MKV, not WebM
      { mime: 'audio/ogg', body: Buffer.from('not really ogg') },
      { mime: 'audio/mp4', body: Buffer.from('not really mp4') }
    ];

    for (const item of spoofedCases) {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', item.body, {
          filename: 'spoof.webm',
          contentType: item.mime
        });

      expect(res.status).toBe(415);
      expect(res.body.error).toMatch(/does not match a supported audio format/i);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
  });

  it('rejects mismatched containers (declared MIME differs from header signature)', async () => {
    const mismatches = [
      { declared: 'audio/webm', body: makeSyntheticOggBuffer() },
      { declared: 'audio/webm', body: makeSyntheticMp4Buffer('mp42') },
      { declared: 'audio/ogg', body: makeSyntheticWebmBuffer() },
      { declared: 'audio/mp4', body: makeSyntheticOggBuffer() }
    ];

    for (const item of mismatches) {
      const res = await request(app)
        .post('/api/notes')
        .attach('audio', item.body, {
          filename: 'mismatch.bin',
          contentType: item.declared
        });

      expect(res.status).toBe(415);
      expect(res.headers['set-cookie']).toBeUndefined();
    }

    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
  });

  it('rejects truncated and malformed container headers cleanly', () => {
    // Truncated headers
    expect(isValidWebmHeader(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))).toBe(false);
    expect(isValidOggHeader(Buffer.from('OggS\x00\x02'))).toBe(false);
    expect(isValidMp4Header(Buffer.from([0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70]))).toBe(false);

    // WebM with EBML magic but missing DocType / wrong DocType
    expect(isValidWebmHeader(makeSyntheticMatroskaBuffer())).toBe(false);
    expect(
      isValidWebmHeader(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x86, 0x81, 0x01]), Buffer.from('webm')]))
    ).toBe(false);

    // Ogg with wrong version or invalid flag bits or 0 segments
    const badOggVersion = makeSyntheticOggBuffer();
    badOggVersion[4] = 0x01;
    expect(isValidOggHeader(badOggVersion)).toBe(false);

    const badOggFlags = makeSyntheticOggBuffer();
    badOggFlags[5] = 0x80;
    expect(isValidOggHeader(badOggFlags)).toBe(false);

    const zeroSegmentsOgg = makeSyntheticOggBuffer();
    zeroSegmentsOgg[26] = 0x00;
    expect(isValidOggHeader(zeroSegmentsOgg)).toBe(false);

    // MP4 with invalid box size, unaligned box size, or excluded brand ('qt  ', 'M4V ')
    const tinyMp4 = makeSyntheticMp4Buffer('mp42');
    tinyMp4.writeUInt32BE(12, 0);
    expect(isValidMp4Header(tinyMp4)).toBe(false);

    const unalignedMp4 = makeSyntheticMp4Buffer('mp42');
    unalignedMp4.writeUInt32BE(21, 0);
    expect(isValidMp4Header(unalignedMp4)).toBe(false);

    expect(isValidMp4Header(makeSyntheticMp4Buffer('qt  '))).toBe(false);
    expect(isValidMp4Header(makeSyntheticMp4Buffer('M4V '))).toBe(false);
  });

  it('rejects reported finite durations above 600s, accepts exactly 600s, and preserves legacy sanitization', async () => {
    expect(MAX_DURATION_SECONDS).toBe(600);
    expect(MAX_FILE_SIZE_BYTES).toBe(25 * 1024 * 1024);

    // Over limit -> 400 + no file/DB/cookie
    const overRes = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'long.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '601');

    expect(overRes.status).toBe(400);
    expect(overRes.body.error).toMatch(/600/);
    expect(overRes.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);

    // Exactly at limit -> 201
    const exactRes = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'exact.webm',
        contentType: 'audio/webm'
      })
      .field('duration', '600');
    expect(exactRes.status).toBe(201);
    expect((await Note.findOne({ customId: exactRes.body.id })).duration).toBe(600);

    // Existing negative/non-finite sanitization preserved
    for (const badDuration of ['-5', 'Infinity', '-Infinity', 'NaN', 'not-a-number']) {
      const sanRes = await request(app)
        .post('/api/notes')
        .attach('audio', makeSyntheticWebmBuffer(), {
          filename: 'san.webm',
          contentType: 'audio/webm'
        })
        .field('duration', badDuration);
      expect(sanRes.status).toBe(201);
      expect((await Note.findOne({ customId: sanRes.body.id })).duration).toBe(0);
    }
  });

  it('distinguishes unexpected filesystem read errors (500) from invalid content (415) and cleans up uploaded file', async () => {
    const openSpy = vi
      .spyOn(fs.promises, 'open')
      .mockRejectedValueOnce(Object.assign(new Error('Simulated disk I/O error'), { code: 'EIO' }));

    const res = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'iofail.webm',
        contentType: 'audio/webm'
      });

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Server error while creating voice note');
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
    openSpy.mockRestore();
  });

  it('closes file handle cleanly even when header reading throws', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);
    const openSpy = vi.spyOn(fs.promises, 'open').mockResolvedValueOnce({
      read: vi.fn().mockRejectedValueOnce(new Error('Read failure')),
      close: closeSpy
    });

    const res = await request(app)
      .post('/api/notes')
      .attach('audio', makeSyntheticWebmBuffer(), {
        filename: 'readfail.webm',
        contentType: 'audio/webm'
      });

    expect(res.status).toBe(500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(listTempUploads()).toHaveLength(0);
    expect(await Note.countDocuments()).toBe(0);
    openSpy.mockRestore();
  });
});
