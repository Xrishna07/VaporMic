import mongoose from 'mongoose';
import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app, { startServer, shutdown } from '../src/server.js';
import { connectDB, disconnectDB, isDatabaseReady } from '../src/config/db.js';

const TEST_DB_URI = process.env.MONGODB_URI;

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
  await ensureTestDbConnected();
});

describe('Database readiness, startup, and graceful shutdown (Task 1.3)', () => {
  it('returns 200 and database: connected on GET /api/health when connected', async () => {
    const res = await request(app).get('/api/health');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
    expect(res.body.app).toBe('VaporMic API');
    expect(res.body.database).toBe('connected');
  });

  it('returns 503 on GET /api/health and /api/notes routes when MongoDB is disconnected', async () => {
    await disconnectDB();

    try {
      const healthRes = await request(app).get('/api/health');
      expect(healthRes.status).toBe(503);
      expect(healthRes.body.status).toBe('unavailable');
      expect(healthRes.body.database).toBe('disconnected');

      const getNoteRes = await request(app).get('/api/notes/some-id');
      expect(getNoteRes.status).toBe(503);
      expect(getNoteRes.body.error).toMatch(/Database is currently unavailable/i);

      const streamRes = await request(app).get('/api/notes/some-id/stream');
      expect(streamRes.status).toBe(503);

      const destroyRes = await request(app).post('/api/notes/some-id/destroy');
      expect(destroyRes.status).toBe(503);

      const uploadRes = await request(app)
        .post('/api/notes')
        .attach('audio', Buffer.from('bytes'), {
          filename: 'note.webm',
          contentType: 'audio/webm'
        });
      expect(uploadRes.status).toBe(503);

      // Unrelated non-database route should not be blocked with 503
      const unknownRes = await request(app).get('/not-a-note-route');
      expect(unknownRes.status).toBe(404);
    } finally {
      await ensureTestDbConnected();
    }
  });

  it('fails startup clearly without starting HTTP listener or cleanup timer when MongoDB is unavailable', async () => {
    await disconnectDB();

    const listenSpy = vi.spyOn(app, 'listen');
    const intervalSpy = vi.spyOn(global, 'setInterval');

    try {
      await expect(
        startServer({
          port: 0,
          uri: 'mongodb://127.0.0.1:27099/vapormic_test'
        })
      ).rejects.toThrow();

      expect(listenSpy).not.toHaveBeenCalled();
      expect(intervalSpy).not.toHaveBeenCalled();
      expect(isDatabaseReady()).toBe(false);
    } finally {
      await ensureTestDbConnected();
    }
  }, 15000);

  it('connects to MongoDB before listening, clears timer, closes server, disconnects DB, and makes shutdown idempotent', async () => {
    await disconnectDB();

    let dbReadyWhenListenCalled = false;
    const originalListen = app.listen.bind(app);
    vi.spyOn(app, 'listen').mockImplementation((...args) => {
      dbReadyWhenListenCalled = isDatabaseReady();
      return originalListen(...args);
    });
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');

    try {
      const { server, cleanupTimer } = await startServer({
        port: 0,
        uri: TEST_DB_URI
      });

      expect(dbReadyWhenListenCalled).toBe(true);
      expect(server.listening).toBe(true);
      expect(isDatabaseReady()).toBe(true);
      expect(cleanupTimer).toBeTruthy();

      const address = server.address();
      const healthRes = await fetch(`http://127.0.0.1:${address.port}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = await healthRes.json();
      expect(healthJson.database).toBe('connected');

      // Graceful shutdown + repeated idempotent call
      const firstShutdown = shutdown({ signal: 'SIGTERM' });
      const secondShutdown = shutdown({ signal: 'SIGINT' });
      expect(secondShutdown).toBe(firstShutdown);
      await Promise.all([firstShutdown, secondShutdown]);

      expect(clearIntervalSpy).toHaveBeenCalledWith(cleanupTimer);
      expect(server.listening).toBe(false);
      expect(isDatabaseReady()).toBe(false);
    } finally {
      await ensureTestDbConnected();
    }
  });
});
