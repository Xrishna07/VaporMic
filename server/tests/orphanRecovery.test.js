import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { startServer, shutdown, cleanupOrphanFiles } from '../src/server.js';
import Note from '../src/models/Note.js';
import { connectDB, disconnectDB, isDatabaseReady } from '../src/config/db.js';
import {
  getUploadsDir,
  trackActiveUpload,
  untrackActiveUpload,
  isActiveUpload
} from '../src/config/paths.js';
import { NOTE_STATUS, NOTE_TTL_MS, PLAYBACK_LEASE_MS } from '../src/config/noteLifecycle.js';
import {
  DEFAULT_ORPHAN_GRACE_PERIOD_MS,
  runOrphanRecovery,
  startOrphanRecoveryWorker,
  stopOrphanRecoveryWorker
} from '../src/services/expiryService.js';

const HOUR_MS = 60 * 60 * 1000;
const TEST_DB_URI = process.env.MONGODB_URI;

const writeAgedFile = (name, ageMs, content = 'orphan-test-audio') => {
  const filePath = path.join(getUploadsDir(), name);
  fs.writeFileSync(filePath, content);
  const ts = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, ts, ts);
  return filePath;
};

const seedNoteRecord = async (overrides = {}) => {
  const customId = overrides.customId || `or_${Math.random().toString(36).slice(2, 10)}`;
  const createdAt = overrides.createdAt || new Date();
  const doc = {
    customId,
    filePath: `uploads/note-${customId}.webm`,
    contentType: 'audio/webm',
    duration: 10,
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
  await Note.collection.insertOne(doc);
  return doc;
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
  await stopOrphanRecoveryWorker();
  await ensureTestDbConnected();
});

describe('Reliable orphan-file recovery (Task 2.6)', () => {
  it('1. removes an old unreferenced orphan file beyond the 1-hour grace period', async () => {
    const oldOrphan = writeAgedFile('old-orphan.webm', 2 * HOUR_MS);

    const summary = await cleanupOrphanFiles();
    expect(summary.skipped).toBe(false);
    expect(summary.deleted).toBe(1);
    expect(summary.failed).toBe(0);
    expect(fs.existsSync(oldOrphan)).toBe(false);
  });

  it('2. preserves files referenced by AVAILABLE and RESERVED notes even when older than 24h', async () => {
    const availFile = writeAgedFile('note-avail-old.webm', 30 * HOUR_MS);
    const reservedFile = writeAgedFile('note-reserved-old.webm', 30 * HOUR_MS);

    await seedNoteRecord({
      customId: 'or_avail_1',
      filePath: 'uploads/note-avail-old.webm',
      status: NOTE_STATUS.AVAILABLE
    });
    await seedNoteRecord({
      customId: 'or_resrv_1',
      filePath: 'uploads/note-reserved-old.webm',
      status: NOTE_STATUS.RESERVED,
      reservedAt: new Date(),
      playbackLeaseExpiresAt: new Date(Date.now() + PLAYBACK_LEASE_MS)
    });

    const summary = await runOrphanRecovery();
    expect(summary.skipped).toBe(false);
    expect(summary.deleted).toBe(0);
    expect(summary.preserved).toBe(2);
    expect(fs.existsSync(availFile)).toBe(true);
    expect(fs.existsSync(reservedFile)).toBe(true);
  });

  it('3. preserves files referenced by terminal notes (CONSUMED, DESTROYED, EXPIRED) awaiting cleanup', async () => {
    const paths = [];
    for (const status of [NOTE_STATUS.CONSUMED, NOTE_STATUS.DESTROYED, NOTE_STATUS.EXPIRED]) {
      const name = `note-term-${status.toLowerCase()}.webm`;
      paths.push(writeAgedFile(name, 48 * HOUR_MS));
      await seedNoteRecord({
        customId: `or_term_${status.slice(0, 3).toLowerCase()}`,
        filePath: `uploads/${name}`,
        status,
        isListened: true,
        cleanupPending: true
      });
    }

    const summary = await runOrphanRecovery();
    expect(summary.deleted).toBe(0);
    expect(summary.preserved).toBe(3);
    for (const filePath of paths) {
      expect(fs.existsSync(filePath)).toBe(true);
    }
  });

  it('4. preserves recent unreferenced files within the 1-hour grace period', async () => {
    const recent = writeAgedFile('recent-upload.webm', 15 * 60 * 1000);
    const summary = await runOrphanRecovery({ gracePeriodMs: DEFAULT_ORPHAN_GRACE_PERIOD_MS });
    expect(summary.deleted).toBe(0);
    expect(summary.preserved).toBe(1);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it('5. preserves .gitkeep, subdirectories (and nested files), and symlinks', async () => {
    const uploadsDir = getUploadsDir();
    const gitkeep = writeAgedFile('.gitkeep', 48 * HOUR_MS, '');
    const nestedDir = path.join(uploadsDir, 'subdir');
    fs.mkdirSync(nestedDir, { recursive: true });
    const nestedFile = path.join(nestedDir, 'nested-old.webm');
    fs.writeFileSync(nestedFile, 'nested');
    const oldTime = new Date(Date.now() - 48 * HOUR_MS);
    fs.utimesSync(nestedFile, oldTime, oldTime);

    // Mock lstat for one entry to verify symlink defense reliably even without elevated Windows symlink privileges
    const fakeSymlink = writeAgedFile('fake-symlink.webm', 48 * HOUR_MS, 'sym');
    const realLstat = fs.promises.lstat.bind(fs.promises);
    vi.spyOn(fs.promises, 'lstat').mockImplementation(async (target) => {
      const stats = await realLstat(target);
      if (path.resolve(String(target)) === path.resolve(fakeSymlink)) {
        return {
          ...stats,
          isFile: () => false,
          isSymbolicLink: () => true,
          mtimeMs: stats.mtimeMs
        };
      }
      return stats;
    });

    const summary = await runOrphanRecovery();
    expect(summary.deleted).toBe(0);
    expect(fs.existsSync(gitkeep)).toBe(true);
    expect(fs.existsSync(nestedFile)).toBe(true);
    expect(fs.existsSync(fakeSymlink)).toBe(true);
  });

  it('6. handles malformed DB paths conservatively (protects extractable filename, cleans unrelated orphan, aborts on unresolvable path)', async () => {
    const potentiallyReferenced = writeAgedFile('keep-bad-path.webm', 48 * HOUR_MS);
    const unrelatedOrphan = writeAgedFile('unrelated-orphan.webm', 48 * HOUR_MS);

    await seedNoteRecord({
      customId: 'or_badpth1',
      filePath: '../keep-bad-path.webm'
    });

    const s1 = await runOrphanRecovery();
    expect(s1.skipped).toBe(false);
    expect(fs.existsSync(potentiallyReferenced)).toBe(true);
    expect(fs.existsSync(unrelatedOrphan)).toBe(false);
    expect(s1.deleted).toBe(1);

    // Now insert an unresolvable path (empty string) -> must conservatively skip ALL deletions
    const secondOrphan = writeAgedFile('second-orphan.webm', 48 * HOUR_MS);
    await seedNoteRecord({
      customId: 'or_empty_1',
      filePath: '   '
    });

    const s2 = await runOrphanRecovery();
    expect(s2.skipped).toBe(true);
    expect(s2.reason).toBe('unresolvable_reference');
    expect(s2.deleted).toBe(0);
    expect(fs.existsSync(secondOrphan)).toBe(true);
  });

  it('7. aborts without deleting any file when MongoDB is disconnected or reference query fails', async () => {
    const orphan = writeAgedFile('db-down-orphan.webm', 48 * HOUR_MS);

    // Case A: query throws
    vi.spyOn(Note, 'find').mockImplementationOnce(() => ({
      lean: () => Promise.reject(new Error('Simulated DB query failure'))
    }));
    const sQueryFail = await runOrphanRecovery();
    expect(sQueryFail.skipped).toBe(true);
    expect(sQueryFail.reason).toBe('db_error');
    expect(sQueryFail.deleted).toBe(0);
    expect(fs.existsSync(orphan)).toBe(true);

    // Case B: disconnected
    await disconnectDB();
    try {
      const sDisconnected = await runOrphanRecovery();
      expect(sDisconnected.skipped).toBe(true);
      expect(sDisconnected.reason).toBe('db_unavailable');
      expect(sDisconnected.deleted).toBe(0);
      expect(fs.existsSync(orphan)).toBe(true);
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('8. isolates per-file EACCES unlink failures so other orphans are still removed', async () => {
    const failing = writeAgedFile('fail-unlink.webm', 48 * HOUR_MS);
    const healthy = writeAgedFile('ok-unlink.webm', 48 * HOUR_MS);

    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (path.resolve(String(target)) === path.resolve(failing)) {
        const err = new Error('Permission denied');
        err.code = 'EACCES';
        throw err;
      }
      return realUnlink(target);
    });

    const summary = await runOrphanRecovery();
    expect(summary.failed).toBe(1);
    expect(summary.deleted).toBe(1);
    expect(fs.existsSync(failing)).toBe(true);
    expect(fs.existsSync(healthy)).toBe(false);
  });

  it('9. treats ENOENT during unlink or lstat as benign without counting a failure', async () => {
    const vanishing = writeAgedFile('vanishing.webm', 48 * HOUR_MS);

    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementationOnce(async (target) => {
      await realUnlink(target);
      const err = new Error('Already gone');
      err.code = 'ENOENT';
      throw err;
    });

    const summary = await runOrphanRecovery();
    expect(summary.failed).toBe(0);
    expect(fs.existsSync(vanishing)).toBe(false);
  });

  it('10. preserves a file whose DB record appears between initial scan and targeted recheck, and preserves on recheck DB error', async () => {
    const savedMidScan = writeAgedFile('race-saved.webm', 48 * HOUR_MS);
    const recheckFail = writeAgedFile('recheck-fail.webm', 48 * HOUR_MS);

    // Simulate initial Note.find() snapshot returning empty (before save committed)
    vi.spyOn(Note, 'find').mockImplementationOnce(() => ({
      lean: () => Promise.resolve([])
    }));

    // Real DB already has the record for savedMidScan when targeted recheck runs
    await seedNoteRecord({
      customId: 'or_race_01',
      filePath: 'uploads/race-saved.webm'
    });

    // Fail the targeted DB recheck specifically for recheckFail
    const realFindOne = Note.findOne.bind(Note);
    vi.spyOn(Note, 'findOne').mockImplementation((filter, projection) => {
      const regex = filter?.filePath?.$regex;
      if (regex instanceof RegExp && regex.test('recheck-fail.webm')) {
        return { lean: () => Promise.reject(new Error('Targeted recheck DB error')) };
      }
      return realFindOne(filter, projection);
    });

    const summary = await runOrphanRecovery();
    expect(summary.deleted).toBe(0);
    expect(summary.preserved).toBe(1);
    expect(summary.failed).toBe(1);
    expect(fs.existsSync(savedMidScan)).toBe(true);
    expect(fs.existsSync(recheckFail)).toBe(true);
  });

  it('11. skips overlapping orphan-recovery runs', async () => {
    const orphan = writeAgedFile('overlap-orphan.webm', 48 * HOUR_MS);

    let releaseUnlink;
    const gate = new Promise((resolve) => {
      releaseUnlink = resolve;
    });
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      await gate;
      return realUnlink(target);
    });

    const first = runOrphanRecovery();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await runOrphanRecovery();

    expect(second.skipped).toBe(true);
    expect(second.reason).toBe('overlap');

    releaseUnlink();
    const firstResult = await first;
    expect(firstResult.deleted).toBe(1);
    expect(fs.existsSync(orphan)).toBe(false);
  });

  it('12. recovers old orphans on server startup and awaits in-flight orphan recovery before disconnecting DB on shutdown', async () => {
    const orphan = writeAgedFile('startup-orphan.webm', 48 * HOUR_MS);

    let releaseUnlink;
    const gate = new Promise((resolve) => {
      releaseUnlink = resolve;
    });
    let unlinkStarted;
    const startedPromise = new Promise((resolve) => {
      unlinkStarted = resolve;
    });
    const realUnlink = fs.promises.unlink.bind(fs.promises);
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (target) => {
      if (path.resolve(String(target)) === path.resolve(orphan)) {
        unlinkStarted();
        await gate;
      }
      return realUnlink(target);
    });

    await disconnectDB();
    try {
      const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
      const { cleanupTimer } = await startServer({
        port: 0,
        uri: TEST_DB_URI,
        cleanupIntervalMs: HOUR_MS,
        orphanGracePeriodMs: DEFAULT_ORPHAN_GRACE_PERIOD_MS
      });

      await startedPromise;

      let shutdownDone = false;
      const shutdownPromise = shutdown({ signal: 'SIGTERM' }).then(() => {
        shutdownDone = true;
      });

      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(shutdownDone).toBe(false);
      expect(isDatabaseReady()).toBe(true);
      expect(clearIntervalSpy).toHaveBeenCalledWith(cleanupTimer);

      releaseUnlink();
      await shutdownPromise;

      expect(shutdownDone).toBe(true);
      expect(isDatabaseReady()).toBe(false);
      expect(fs.existsSync(orphan)).toBe(false);
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('13. matches legacy path formats and applies platform-specific case sensitivity consistently', async () => {
    // Seed legacy formats
    const bareFile = writeAgedFile('legacy-bare.webm', 48 * HOUR_MS);
    const backslashFile = writeAgedFile('legacy-bs.webm', 48 * HOUR_MS);
    const mixedCaseFile = writeAgedFile('MixedCase.webm', 48 * HOUR_MS);

    await seedNoteRecord({
      customId: 'or_leg_b1',
      filePath: 'legacy-bare.webm'
    });
    await seedNoteRecord({
      customId: 'or_leg_s1',
      filePath: 'uploads\\legacy-bs.webm'
    });
    await seedNoteRecord({
      customId: 'or_leg_c1',
      filePath: 'uploads/mixedcase.webm'
    });

    // Windows mode (caseInsensitive: true) preserves all three
    const winSummary = await runOrphanRecovery({ caseInsensitive: true });
    expect(winSummary.deleted).toBe(0);
    expect(winSummary.preserved).toBe(3);
    expect(fs.existsSync(bareFile)).toBe(true);
    expect(fs.existsSync(backslashFile)).toBe(true);
    expect(fs.existsSync(mixedCaseFile)).toBe(true);

    // POSIX mode (caseInsensitive: false) preserves exact-case matches (bare + backslash)
    // and treats different-case MixedCase.webm as unreferenced
    const posixSummary = await runOrphanRecovery({ caseInsensitive: false });
    expect(posixSummary.preserved).toBe(2);
    expect(posixSummary.deleted).toBe(1);
    expect(fs.existsSync(bareFile)).toBe(true);
    expect(fs.existsSync(backslashFile)).toBe(true);
    expect(fs.existsSync(mixedCaseFile)).toBe(false);
  });

  it('preserves files actively tracked as in-process uploads even if mtime is old', async () => {
    const activeFile = writeAgedFile('active-in-progress.webm', 48 * HOUR_MS);
    trackActiveUpload('active-in-progress.webm');
    expect(isActiveUpload('active-in-progress.webm')).toBe(true);

    try {
      const s1 = await runOrphanRecovery();
      expect(s1.deleted).toBe(0);
      expect(s1.preserved).toBe(1);
      expect(fs.existsSync(activeFile)).toBe(true);
    } finally {
      untrackActiveUpload('active-in-progress.webm');
    }

    expect(isActiveUpload('active-in-progress.webm')).toBe(false);
    const s2 = await runOrphanRecovery();
    expect(s2.deleted).toBe(1);
    expect(fs.existsSync(activeFile)).toBe(false);
  });

  it('clears its timer cleanly via stopOrphanRecoveryWorker()', async () => {
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');
    const timer = startOrphanRecoveryWorker({ intervalMs: HOUR_MS });
    expect(timer).toBeTruthy();
    await stopOrphanRecoveryWorker(timer);
    expect(clearIntervalSpy).toHaveBeenCalledWith(timer);
  });
});
