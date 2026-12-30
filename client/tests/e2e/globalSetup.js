import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  E2E_BACKEND_PORT,
  E2E_BACKEND_URL,
  E2E_DB_URI,
  E2E_FRONTEND_PORT,
  E2E_FRONTEND_URL,
  acquireRunLock,
  assertPortAvailable,
  assertSafeE2eUri,
  assertSafeTempUploadsDir,
  cleanupE2eResources,
  dropE2eDatabaseSafely,
  spawnBackendServer,
  spawnFrontendServer,
  waitForHttpOk,
  writeE2eState
} from './support/e2eEnv.js';

export default async function globalSetup() {
  assertSafeE2eUri(E2E_DB_URI);
  acquireRunLock();

  const state = {
    ownerPid: process.pid,
    tempUploadsDir: null,
    backendPid: null,
    frontendPid: null,
    dbCreated: false
  };

  try {
    // Never reuse or terminate an unrelated existing process on either E2E port
    await assertPortAvailable(E2E_BACKEND_PORT);
    await assertPortAvailable(E2E_FRONTEND_PORT);

    // Ensure a clean starting E2E database before launching the backend
    await dropE2eDatabaseSafely();
    state.dbCreated = true;

    const rawTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vapormic-e2e-uploads-'));
    state.tempUploadsDir = assertSafeTempUploadsDir(rawTempDir);

    const backend = spawnBackendServer(state.tempUploadsDir);
    state.backendPid = backend.pid;

    const backendLogs = [];
    backend.stdout?.on('data', (d) => backendLogs.push(d.toString()));
    backend.stderr?.on('data', (d) => backendLogs.push(d.toString()));

    try {
      await waitForHttpOk(`${E2E_BACKEND_URL}/api/health`, {
        child: backend,
        label: 'E2E backend /api/health'
      });
    } catch (err) {
      throw new Error(`${err.message}\nBackend output:\n${backendLogs.join('').slice(-1500)}`);
    }

    const frontend = spawnFrontendServer();
    state.frontendPid = frontend.pid;

    const frontendLogs = [];
    frontend.stdout?.on('data', (d) => frontendLogs.push(d.toString()));
    frontend.stderr?.on('data', (d) => frontendLogs.push(d.toString()));

    try {
      await waitForHttpOk(E2E_FRONTEND_URL, {
        child: frontend,
        label: 'E2E frontend Vite server'
      });
    } catch (err) {
      throw new Error(`${err.message}\nFrontend output:\n${frontendLogs.join('').slice(-1500)}`);
    }

    writeE2eState(state);
  } catch (err) {
    await cleanupE2eResources(state);
    throw err;
  }
}
