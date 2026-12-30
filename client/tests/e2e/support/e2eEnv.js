import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import { execFileSync, spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const SERVER_DIR = path.join(REPO_ROOT, 'server');
export const CLIENT_DIR = path.join(REPO_ROOT, 'client');
export const REAL_UPLOADS_DIR = path.join(SERVER_DIR, 'uploads');

export const E2E_DB_NAME = 'vapormic_e2e';
export const E2E_DB_URI = `mongodb://127.0.0.1:27017/${E2E_DB_NAME}`;
export const E2E_HOST = '127.0.0.1';
export const E2E_BACKEND_PORT = 5055;
export const E2E_FRONTEND_PORT = 4175;
export const E2E_BACKEND_URL = `http://${E2E_HOST}:${E2E_BACKEND_PORT}`;
export const E2E_FRONTEND_URL = `http://${E2E_HOST}:${E2E_FRONTEND_PORT}`;

export const LOCK_FILE_PATH = path.join(os.tmpdir(), 'vapormic-e2e-runner.lock');
export const STATE_FILE_PATH = path.join(os.tmpdir(), 'vapormic-e2e-state.json');

export const assertSafeE2eUri = (uri) => {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new Error('[E2E Safety] Missing E2E MongoDB URI. Aborting.');
  }
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`[E2E Safety] Invalid E2E MongoDB URI "${uri}". Aborting.`);
  }
  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (dbName !== E2E_DB_NAME) {
    throw new Error(
      `[E2E Safety] Refusing database "${dbName}". Only "${E2E_DB_NAME}" is allowed.`
    );
  }
};

export const assertSafeTempUploadsDir = (dirPath) => {
  if (typeof dirPath !== 'string' || dirPath.trim().length === 0) {
    throw new Error('[E2E Safety] Missing temporary uploads directory. Aborting.');
  }
  const resolved = path.resolve(dirPath);
  const realResolved = path.resolve(REAL_UPLOADS_DIR);
  const cmp = (v) => (process.platform === 'win32' ? v.toLowerCase() : v);

  if (cmp(resolved) === cmp(realResolved)) {
    throw new Error(
      `[E2E Safety] Refusing to use real uploads directory "${realResolved}".`
    );
  }
  const tmpRoot = path.resolve(os.tmpdir());
  if (!cmp(resolved).startsWith(cmp(tmpRoot + path.sep))) {
    throw new Error(
      `[E2E Safety] Temporary uploads directory "${resolved}" must reside inside "${tmpRoot}".`
    );
  }
  return resolved;
};

export const assertPortAvailable = (port, host = E2E_HOST) =>
  new Promise((resolve, reject) => {
    const tester = net.createServer();
    tester.unref();
    tester.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `[E2E Safety] Port ${host}:${port} is already in use. Refusing to reuse or terminate an existing server.`
          )
        );
      } else {
        reject(err);
      }
    });
    tester.once('listening', () => {
      tester.close((closeErr) => (closeErr ? reject(closeErr) : resolve()));
    });
    tester.listen(port, host);
  });

const isPidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};

export const acquireRunLock = () => {
  const payload = JSON.stringify({
    pid: process.pid,
    createdAt: new Date().toISOString()
  });

  try {
    const fd = fs.openSync(LOCK_FILE_PATH, 'wx');
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') {
      throw err;
    }
    let existing = null;
    try {
      existing = JSON.parse(fs.readFileSync(LOCK_FILE_PATH, 'utf8'));
    } catch {
      existing = null;
    }
    if (existing && isPidAlive(existing.pid)) {
      throw new Error(
        `[E2E Safety] Another E2E run appears active (PID ${existing.pid}, lock: ${LOCK_FILE_PATH}). Aborting to prevent resource collisions.`
      );
    }
    // Stale lock from a crashed process — remove and retry once
    fs.rmSync(LOCK_FILE_PATH, { force: true });
    const fd = fs.openSync(LOCK_FILE_PATH, 'wx');
    fs.writeFileSync(fd, payload, 'utf8');
    fs.closeSync(fd);
    return true;
  }
};

export const releaseRunLock = () => {
  try {
    if (!fs.existsSync(LOCK_FILE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(LOCK_FILE_PATH, 'utf8'));
    if (raw?.pid === process.pid) {
      fs.rmSync(LOCK_FILE_PATH, { force: true });
    }
  } catch {
    // Do not force-remove a lock we cannot verify ownership of
  }
};

export const loadServerMongoose = async () => {
  const mongooseEntry = pathToFileURL(
    path.join(SERVER_DIR, 'node_modules/mongoose/index.js')
  ).href;
  const mod = await import(mongooseEntry);
  return mod.default || mod;
};

export const connectE2eDatabase = async () => {
  assertSafeE2eUri(E2E_DB_URI);
  const mongoose = await loadServerMongoose();
  const conn = await mongoose.createConnection(E2E_DB_URI, {
    serverSelectionTimeoutMS: 5000,
    autoIndex: false
  }).asPromise();

  if (conn.name !== E2E_DB_NAME) {
    await conn.close();
    throw new Error(
      `[E2E Safety] Connected database "${conn.name}" !== "${E2E_DB_NAME}". Aborting.`
    );
  }
  return conn;
};

export const dropE2eDatabaseSafely = async () => {
  const conn = await connectE2eDatabase();
  try {
    if (conn.name !== E2E_DB_NAME) {
      throw new Error(
        `[E2E Safety] Refusing dropDatabase on "${conn.name}".`
      );
    }
    await conn.dropDatabase();
  } finally {
    await conn.close();
  }
};

export const readE2eState = () => {
  if (!fs.existsSync(STATE_FILE_PATH)) return null;
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE_PATH, 'utf8'));
  } catch {
    return null;
  }
};

export const writeE2eState = (state) => {
  fs.writeFileSync(STATE_FILE_PATH, JSON.stringify(state, null, 2), 'utf8');
};

export const waitForHttpOk = async (url, { timeoutMs = 20_000, intervalMs = 200, child = null, label = url } = {}) => {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;

  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`[E2E Startup] ${label} exited prematurely with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.status >= 200 && res.status < 300) {
        return;
      }
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  throw new Error(
    `[E2E Startup] Timed out waiting for ${label} (${lastError?.message || 'no response'})`
  );
};

export const spawnBackendServer = (tempUploadsDir) => {
  assertSafeE2eUri(E2E_DB_URI);
  assertSafeTempUploadsDir(tempUploadsDir);

  return spawn(process.execPath, ['src/server.js'], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(E2E_BACKEND_PORT),
      MONGODB_URI: E2E_DB_URI,
      CLIENT_URL: E2E_FRONTEND_URL,
      UPLOADS_DIR: tempUploadsDir,
      TRUST_PROXY: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
};

export const spawnFrontendServer = () => {
  const viteBin = path.join(CLIENT_DIR, 'node_modules/vite/bin/vite.js');
  return spawn(
    process.execPath,
    [viteBin, '--host', E2E_HOST, '--port', String(E2E_FRONTEND_PORT), '--strictPort', '--bypass-lock'],
    {
      cwd: CLIENT_DIR,
      env: {
        ...process.env,
        VITE_DEV_PORT: String(E2E_FRONTEND_PORT),
        VITE_API_PROXY_TARGET: E2E_BACKEND_URL,
        VITE_E2E_FORCE_PROXY: '1',
        VITE_API_BASE_URL: ''
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
};

export const terminateOwnedPid = async (pid, { graceMs = 4_000 } = {}) => {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return;
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Process may already be gone
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore'
      });
    } catch {
      // Process may have exited between check and taskkill
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already exited
    }
  }
};

export const cleanupE2eResources = async (state) => {
  const errors = [];

  if (state?.frontendPid) {
    await terminateOwnedPid(state.frontendPid).catch((e) => errors.push(e));
  }
  if (state?.backendPid) {
    await terminateOwnedPid(state.backendPid).catch((e) => errors.push(e));
  }

  if (state?.dbCreated) {
    try {
      await dropE2eDatabaseSafely();
    } catch (err) {
      errors.push(err);
    }
  }

  if (state?.tempUploadsDir) {
    try {
      const safeDir = assertSafeTempUploadsDir(state.tempUploadsDir);
      if (fs.existsSync(safeDir)) {
        fs.rmSync(safeDir, { recursive: true, force: true });
      }
    } catch (err) {
      errors.push(err);
    }
  }

  try {
    fs.rmSync(STATE_FILE_PATH, { force: true });
  } catch {
    // Best effort
  }

  releaseRunLock();

  if (errors.length > 0) {
    console.error('[E2E Cleanup] Encountered errors:', errors.map((e) => e.message).join('; '));
  }
};

export const listTempUploads = (dirPath) => {
  const safeDir = assertSafeTempUploadsDir(dirPath);
  if (!fs.existsSync(safeDir)) return [];
  return fs.readdirSync(safeDir);
};

export const getE2eNoteCount = async (filter = {}) => {
  const conn = await connectE2eDatabase();
  try {
    return await conn.collection('notes').countDocuments(filter);
  } finally {
    await conn.close();
  }
};
