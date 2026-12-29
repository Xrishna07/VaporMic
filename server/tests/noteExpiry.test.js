import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app, { startServer, shutdown } from '../src/server.js';
import Note from '../src/models/Note.js';
import { connectDB, disconnectDB, isDatabaseReady } from '../src/config/db.js';
import { getUploadsDir } from '../src/config/paths.js';
import {
  NOTE_STATUS,
  NOTE_TTL_MS,
  PLAYBACK_LEASE_MS
} from '../src/config/noteLifecycle.js';
import {
  PLAYBACK_COOKIE_NAME,
  hashPlaybackToken,
  renewActivePlaybackLease
} from '../src/services/playbackService.js';
import {
  migrateLegacyCreatedAtTtlIndex,
  runExpirySweep,
  startExpiryWorker,
  stopExpiryWorker
} from '../src/services/expiryService.js';

const HOUR_MS = 60 * 60 * 1000;
const TEST_DB_URI = process.env.MONGODB_URI;

const parseSetCookie = (setCookieHeader) => {
  const header = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  expect(header).toBeTruthy();
  const [nameValue] = header.split(';').map((part) => part.trim());
  const eqIdx = nameValue.indexOf('=');
  return {
    raw: header,
    rawCookiePair: nameValue,
    name: nameValue.slice(0, eqIdx),
    value: decodeURIComponent(nameValue.slice(eqIdx + 1))
  };
};

const seedNote = async (overrides = {}, audioBytes = 'expiry-test-audio') => {
  const customId = overrides.customId || `ex_${Math.random().toString(36).slice(2, 10)}`;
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
    duration: 15,
    status: NOTE_STATUS.AVAILABLE,
    isListened: false,
    reservedAt: null,
    playbackLeaseExpiresAt: null,
    playbackSessionHash: null,
    consumedAt: null,
    destroyedAt: null,
    cleanupPending: false,
    cleanupLastAttemptAt: null,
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
  return { customId, doc, filePath };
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
  await stopExpiryWorker();
  await ensureTestDbConnected();
});

describe('Reliable 24-hour expiry and cleanup worker (Task 2.5)', () => {
  it('1. expires AVAILABLE notes past expiresAt, deletes file and DB doc, and blocks playback', async () => {
    const past = new Date(Date.now() - 25 * HOUR_MS);
    const { customId, filePath } = await seedNote({
      customId: 'exp_avail01',
      createdAt: past,
      expiresAt: new Date(Date.now() - 1000)
    });

    const summary = await runExpirySweep();
    expect(summary.skipped).toBe(false);
    expect(summary.expired).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(summary.failed).toBe(0);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);

    expect((await request(app).get(`/api/notes/${customId}`)).status).toBe(404);
    expect((await request(app).post(`/api/notes/${customId}/claim`)).status).toBe(404);
  });

  it('2. expires legacy AVAILABLE notes missing expiresAt when createdAt is older than 24h', async () => {
    const oldCreatedAt = new Date(Date.now() - (NOTE_TTL_MS + 5000));
    const { customId, filePath } = await seedNote({
      customId: 'exp_leg_av1',
      status: undefined,
      expiresAt: undefined,
      createdAt: oldCreatedAt
    });

    const summary = await runExpirySweep();
    expect(summary.expired).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('3. leaves recent AVAILABLE notes and active-lease RESERVED notes untouched', async () => {
    const fresh = await seedNote({ customId: 'exp_fresh01' });
    const active = await seedNote({
      customId: 'exp_active1',
      status: NOTE_STATUS.RESERVED,
      reservedAt: new Date(),
      playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
      playbackSessionHash: hashPlaybackToken('active-owner-token')
    });
    // Legacy RESERVED missing playbackLeaseExpiresAt within 24h must NOT be prematurely expired
    const legacyReserved = await seedNote({
      customId: 'exp_legres1',
      status: NOTE_STATUS.RESERVED,
      reservedAt: new Date(),
      playbackLeaseExpiresAt: null
    });

    const summary = await runExpirySweep();
    expect(summary.scanned).toBe(0);
    expect(summary.deleted).toBe(0);

    for (const item of [fresh, active, legacyReserved]) {
      expect(fs.existsSync(item.filePath)).toBe(true);
      expect(await Note.countDocuments({ customId: item.customId })).toBe(1);
    }
  });

  it('4. transitions abandoned RESERVED notes (expired lease) to EXPIRED and removes file + doc', async () => {
    const { customId, filePath } = await seedNote({
      customId: 'exp_aband01',
      status: NOTE_STATUS.RESERVED,
      reservedAt: new Date(Date.now() - 10 * 60_000),
      playbackLeaseExpiresAt: new Date(Date.now() - 1000),
      playbackSessionHash: hashPlaybackToken('abandoned-token')
    });

    const summary = await runExpirySweep();
    expect(summary.abandoned).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('5. expires RESERVED notes past hard expiresAt even when playback lease is still in the future', async () => {
    const rawToken = 'hard-expired-owner-token';
    const { customId, filePath } = await seedNote({
      customId: 'exp_hardrs1',
      status: NOTE_STATUS.RESERVED,
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000),
      reservedAt: new Date(Date.now() - 10_000),
      playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS),
      playbackSessionHash: hashPlaybackToken(rawToken)
    });

    const summary = await runExpirySweep();
    expect(summary.expired).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);

    const streamRes = await request(app)
      .get(`/api/notes/${customId}/stream`)
      .set('Cookie', `${PLAYBACK_COOKIE_NAME}=${rawToken}`);
    expect(streamRes.status).toBe(404);
  });

  it('6. cleans up legacy isListened:true records missing status', async () => {
    const { customId, filePath } = await seedNote({
      customId: 'exp_leglis1',
      status: undefined,
      expiresAt: undefined,
      isListened: true
    });

    const summary = await runExpirySweep();
    expect(summary.retried).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('7. retries terminal notes (CONSUMED, DESTROYED, EXPIRED) with cleanupPending:true even past 24h', async () => {
    const past = new Date(Date.now() - 48 * HOUR_MS);
    const items = [];
    for (const status of [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED]) {
      items.push(
        await seedNote({
          customId: `exp_pend_${status.slice(0, 3).toLowerCase()}`,
          status,
          isListened: status !== NOTE_STATUS.AVAILABLE,
          cleanupPending: true,
          createdAt: past,
          expiresAt: new Date(past.getTime() + NOTE_TTL_MS)
        })
      );
    }

    const summary = await runExpirySweep();
    expect(summary.retried).toBe(3);
    expect(summary.deleted).toBe(3);
    expect(summary.failed).toBe(0);

    for (const item of items) {
      expect(fs.existsSync(item.filePath)).toBe(false);
      expect(await Note.countDocuments({ customId: item.customId })).toBe(0);
    }
  });

  it('8. retains EXPIRED + cleanupPending on EACCES, avoids starving newer notes, and recovers on retry', async () => {
    const oldest = new Date(Date.now() - 30 * HOUR_MS);
    const newer = new Date(Date.now() - 26 * HOUR_MS);

    const failing = await seedNote({
      customId: 'exp_fail001',
      createdAt: oldest,
      expiresAt: new Date(oldest.getTime() + NOTE_TTL_MS)
    });
    const healthy = await seedNote({
      customId: 'exp_ok_0002',
      createdAt: newer,
      expiresAt: new Date(newer.getTime() + NOTE_TTL_MS)
    });

    const realUnlink = fs.promises.unlink.bind(fs.promises);
    const unlinkSpy = vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (path.resolve(String(target)) === path.resolve(failing.filePath)) {
        const err = new Error('Permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return realUnlink(target);
    });

    // Sweep 1 (batchSize: 1) picks failing note, marks cleanupLastAttemptAt, keeps EXPIRED + cleanupPending
    const t1 = new Date();
    const s1 = await runExpirySweep({ now: t1, batchSize: 1 });
    expect(s1.scanned).toBe(1);
    expect(s1.expired).toBe(1);
    expect(s1.failed).toBe(1);
    expect(s1.deleted).toBe(0);

    const retained = await Note.findOne({ customId: failing.customId });
    expect(retained).not.toBeNull();
    expect(retained.status).toBe(NOTE_STATUS.EXPIRED);
    expect(retained.isListened).toBe(true);
    expect(retained.cleanupPending).toBe(true);
    expect(retained.cleanupLastAttemptAt).not.toBeNull();
    expect(fs.existsSync(failing.filePath)).toBe(true);

    // Sweep 2 (batchSize: 1) MUST NOT starve the healthy note (cleanupLastAttemptAt: null sorts first!)
    const t2 = new Date(t1.getTime() + 1000);
    const s2 = await runExpirySweep({ now: t2, batchSize: 1 });
    expect(s2.scanned).toBe(1);
    expect(s2.expired).toBe(1);
    expect(s2.deleted).toBe(1);
    expect(s2.failed).toBe(0);
    expect(fs.existsSync(healthy.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: healthy.customId })).toBe(0);

    // Restore unlink and verify failing note recovers cleanly on retry
    unlinkSpy.mockRestore();
    const t3 = new Date(t2.getTime() + 1000);
    const s3 = await runExpirySweep({ now: t3, batchSize: 1 });
    expect(s3.retried).toBe(1);
    expect(s3.deleted).toBe(1);
    expect(s3.failed).toBe(0);
    expect(fs.existsSync(failing.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: failing.customId })).toBe(0);
  });

  it('9. retains recoverable terminal record if DB deletion fails after unlink, then cleans up on retry', async () => {
    const { customId, filePath } = await seedNote({
      customId: 'exp_dbfail1',
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000)
    });

    const realDeleteOne = Note.deleteOne.bind(Note);
    const deleteSpy = vi
      .spyOn(Note, 'deleteOne')
      .mockRejectedValueOnce(new Error('Transient DB write error'));

    const s1 = await runExpirySweep();
    expect(s1.expired).toBe(1);
    expect(s1.failed).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false); // physical file already gone

    const retained = await Note.findOne({ customId });
    expect(retained).not.toBeNull();
    expect(retained.status).toBe(NOTE_STATUS.EXPIRED);
    expect(retained.cleanupPending).toBe(true);

    deleteSpy.mockImplementation(realDeleteOne);
    const s2 = await runExpirySweep();
    expect(s2.retried).toBe(1);
    expect(s2.deleted).toBe(1); // ENOENT treated as already deleted
    expect(s2.failed).toBe(0);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('10. recovers overdue expired notes automatically on server restart via startServer() and handles ENOENT', async () => {
    const overdue = await seedNote(
      {
        customId: 'exp_rstrt01',
        createdAt: new Date(Date.now() - 26 * HOUR_MS),
        expiresAt: new Date(Date.now() - 2 * HOUR_MS)
      },
      null // missing audio file -> ENOENT should still finish cleanup
    );

    await disconnectDB();
    try {
      const { server } = await startServer({
        port: 0,
        uri: TEST_DB_URI,
        expiryIntervalMs: 60_000
      });
      expect(server.listening).toBe(true);

      // Wait for immediate startup sweep to complete
      await stopExpiryWorker();

      expect(await Note.countDocuments({ customId: overdue.customId })).toBe(0);
      await shutdown({ signal: 'SIGTERM' });
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('11. skips overlapping sweeps while a sweep is already running', async () => {
    const { customId, filePath } = await seedNote({
      customId: 'exp_ovlp001',
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000)
    });

    let releaseUnlink;
    const unlinkGate = new Promise((resolve) => {
      releaseUnlink = resolve;
    });
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      await unlinkGate;
      return realUnlink(target);
    });

    const firstSweep = runExpirySweep();
    // Wait until the first sweep enters unlink
    await new Promise((resolve) => setTimeout(resolve, 20));
    const secondSweep = await runExpirySweep();

    expect(secondSweep.skipped).toBe(true);
    expect(secondSweep.scanned).toBe(0);

    releaseUnlink();
    const firstResult = await firstSweep;
    expect(firstResult.skipped).toBe(false);
    expect(firstResult.deleted).toBe(1);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('12. handles deterministic races: active heartbeat renewal vs expiry, and complete vs expiry', async () => {
    // Race A: heartbeat renews lease right before expiry's atomic transition
    const noteA = await seedNote({ customId: 'exp_race_hb' });
    const claimA = await request(app).post(`/api/notes/${noteA.customId}/claim`);
    const cookieA = parseSetCookie(claimA.headers['set-cookie']);

    // Expire lease to 500ms in future, then advance sweep "now" past it ONLY AFTER heartbeat runs
    const now = new Date();
    const soonLease = new Date(now.getTime() + 500);
    await Note.collection.updateOne(
      { customId: noteA.customId },
      { $set: { playbackLeaseExpiresAt: soonLease } }
    );

    const renewed = await renewActivePlaybackLease({
      noteId: noteA.customId,
      rawToken: cookieA.value,
      now
    });
    expect(renewed).not.toBeNull();

    // Sweep runs slightly after the old lease timestamp -> MUST NOT expire renewed session
    const sweepAfterRenewal = await runExpirySweep({ now: new Date(now.getTime() + 1000) });
    expect(sweepAfterRenewal.expired).toBe(0);
    expect(sweepAfterRenewal.abandoned).toBe(0);
    expect(fs.existsSync(noteA.filePath)).toBe(true);
    const stillReserved = await Note.findOne({ customId: noteA.customId });
    expect(stillReserved.status).toBe(NOTE_STATUS.RESERVED);

    // Race B: concurrent complete vs expiry sweep leaves consistent deleted state with no errors
    const noteB = await seedNote({ customId: 'exp_race_cp' });
    const claimB = await request(app).post(`/api/notes/${noteB.customId}/claim`);
    const cookieB = parseSetCookie(claimB.headers['set-cookie']);
    await Note.collection.updateOne(
      { customId: noteB.customId },
      { $set: { playbackLeaseExpiresAt: new Date(Date.now() - 1000) } }
    );

    const [completeRes, sweepRes] = await Promise.all([
      request(app)
        .post(`/api/notes/${noteB.customId}/complete`)
        .set('Cookie', cookieB.rawCookiePair),
      runExpirySweep()
    ]);

    expect([200, 404]).toContain(completeRes.status);
    expect(sweepRes.failed).toBe(0);
    expect(fs.existsSync(noteB.filePath)).toBe(false);
    expect(await Note.countDocuments({ customId: noteB.customId })).toBe(0);
  });

  it('13. migrates legacy TTL index safely (fresh DB, existing TTL + docs/indexes, idempotent, and aborts startup on failure)', async () => {
    const db = mongoose.connection.db;
    const collectionName = Note.collection.name;

    // 13a. Fresh DB where notes collection does not exist yet
    await db.dropCollection(collectionName).catch(() => {});
    const freshResult = await migrateLegacyCreatedAtTtlIndex();
    expect(freshResult.migrated).toBe(false);
    expect(freshResult.droppedIndexes).toEqual([]);
    const freshIndexes = await Note.collection.indexes();
    const freshCreatedAt = freshIndexes.find((i) => i.name === 'createdAt_1');
    expect(freshCreatedAt).toBeDefined();
    expect(freshCreatedAt.expireAfterSeconds).toBeUndefined();

    // 13b. Existing legacy TTL index + unrelated index + existing document
    await Note.collection.dropIndex('createdAt_1');
    await Note.collection.createIndex({ createdAt: 1 }, { name: 'createdAt_1', expireAfterSeconds: 86400 });
    await Note.collection.createIndex({ duration: 1 }, { name: 'custom_duration_idx' });
    const preserved = await seedNote({ customId: 'mig_keep001' });

    const migratedResult = await migrateLegacyCreatedAtTtlIndex();
    expect(migratedResult.migrated).toBe(true);
    expect(migratedResult.droppedIndexes).toEqual(['createdAt_1']);

    const afterIndexes = await Note.collection.indexes();
    const afterCreatedAt = afterIndexes.find((i) => i.name === 'createdAt_1');
    expect(afterCreatedAt).toBeDefined();
    expect(afterCreatedAt.expireAfterSeconds).toBeUndefined();
    expect(afterIndexes.some((i) => i.name === 'custom_duration_idx')).toBe(true);
    expect(await Note.countDocuments({ customId: preserved.customId })).toBe(1);

    // 13c. Repeated migration is idempotent
    const secondResult = await migrateLegacyCreatedAtTtlIndex();
    expect(secondResult.migrated).toBe(false);
    expect(secondResult.droppedIndexes).toEqual([]);

    // 13d. Migration failure aborts startServer() without opening HTTP listener or timers
    await disconnectDB();
    const listenSpy = vi.spyOn(app, 'listen');
    const intervalSpy = vi.spyOn(global, 'setInterval');
    vi.spyOn(Note, 'createIndexes').mockRejectedValueOnce(new Error('Simulated index migration failure'));

    try {
      await expect(
        startServer({ port: 0, uri: TEST_DB_URI })
      ).rejects.toThrow(/Simulated index migration failure/i);
      expect(listenSpy).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(isDatabaseReady()).toBe(false);
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('14. clears expiry timer and awaits in-flight sweep before disconnecting DB during shutdown', async () => {
    const { customId, filePath } = await seedNote({
      customId: 'exp_shutdn1',
      createdAt: new Date(Date.now() - 25 * HOUR_MS),
      expiresAt: new Date(Date.now() - 1000)
    });

    let releaseUnlink;
    const unlinkGate = new Promise((resolve) => {
      releaseUnlink = resolve;
    });
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    let unlinkStarted;
    const unlinkStartedPromise = new Promise((resolve) => {
      unlinkStarted = resolve;
    });

    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      unlinkStarted();
      await unlinkGate;
      return realUnlink(target);
    });

    await disconnectDB();
    try {
      const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
      const { expiryTimer } = await startServer({
        port: 0,
        uri: TEST_DB_URI,
        expiryIntervalMs: 60_000
      });

      await unlinkStartedPromise;

      // Initiate shutdown while sweep is mid-flight -> DB must stay connected until sweep finishes
      let shutdownResolved = false;
      const shutdownPromise = shutdown({ signal: 'SIGTERM' }).then(() => {
        shutdownResolved = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(shutdownResolved).toBe(false);
      expect(isDatabaseReady()).toBe(true);
      expect(clearIntervalSpy).toHaveBeenCalledWith(expiryTimer);

      releaseUnlink();
      await shutdownPromise;

      expect(shutdownResolved).toBe(true);
      expect(isDatabaseReady()).toBe(false);
      expect(fs.existsSync(filePath)).toBe(false);
    } finally {
      await ensureTestDbConnected();
    }

    expect(await Note.countDocuments({ customId })).toBe(0);
  });

  it('keeps startExpiryWorker() clean and clears its timer on stopExpiryWorker()', async () => {
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
    const timer = startExpiryWorker({ intervalMs: 60_000 });
    expect(timer).toBeTruthy();
    await stopExpiryWorker(timer);
    expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
  });
});
