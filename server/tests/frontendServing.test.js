import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import request from 'supertest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import app, {
  DEFAULT_CLIENT_DIST_DIR,
  assertValidFrontendBuild,
  createFrontendMiddleware,
  startServer
} from '../src/server.js';
import { connectDB, isDatabaseReady } from '../src/config/db.js';

const ORIGINAL_ENV = {
  NODE_ENV: process.env.NODE_ENV,
  CLIENT_URL: process.env.CLIENT_URL,
  MONGODB_URI: process.env.MONGODB_URI,
  TRUST_PROXY: process.env.TRUST_PROXY
};
const ORIGINAL_TRUST_PROXY = app.get('trust proxy');

const tempDirs = [];

const createTempDistFixture = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vapormic-dist-test-'));
  tempDirs.push(dir);
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return dir;
};

const createIsolatedFrontendApp = (distDir) => {
  const testApp = express();
  testApp.use(createFrontendMiddleware(distDir));
  testApp.use((req, res) => {
    res.status(404).json({ error: 'Endpoint not found' });
  });
  return testApp;
};

const restoreRuntimeState = async () => {
  for (const [key, val] of Object.entries(ORIGINAL_ENV)) {
    if (val === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = val;
    }
  }
  app.set('trust proxy', ORIGINAL_TRUST_PROXY);
  vi.restoreAllMocks();
  if (!isDatabaseReady() && ORIGINAL_ENV.MONGODB_URI) {
    await connectDB(ORIGINAL_ENV.MONGODB_URI);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

beforeEach(() => {
  process.env.NODE_ENV = 'production';
  process.env.CLIENT_URL = 'https://vapormic.example';
});

afterEach(restoreRuntimeState);

describe('Production frontend static serving and SPA fallback (Task 6.2)', () => {
  it('serves GET /, HEAD /, direct /index.html, and /listen/:id with Cache-Control: no-cache', async () => {
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html><body>VaporMic SPA</body></html>',
      'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const rootRes = await request(testApp).get('/');
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers['content-type']).toContain('text/html');
    expect(rootRes.headers['cache-control']).toBe('no-cache');
    expect(rootRes.text).toContain('VaporMic SPA');

    const headRes = await request(testApp).head('/listen/note123456');
    expect(headRes.status).toBe(200);
    expect(headRes.headers['content-type']).toContain('text/html');
    expect(headRes.headers['cache-control']).toBe('no-cache');

    const directIndexRes = await request(testApp).get('/index.html');
    expect(directIndexRes.status).toBe(200);
    expect(directIndexRes.headers['content-type']).toContain('text/html');
    expect(directIndexRes.headers['cache-control']).toBe('no-cache');

    const listenRes = await request(testApp).get('/listen/abcDEF1234?ref=share');
    expect(listenRes.status).toBe(200);
    expect(listenRes.headers['content-type']).toContain('text/html');
    expect(listenRes.headers['cache-control']).toBe('no-cache');
    expect(listenRes.text).toContain('VaporMic SPA');
  });

  it('applies immutable caching only to fingerprinted /assets/* bundles and shorter cache to unhashed files', async () => {
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html></html>',
      'assets/index-AbCd1234.js': 'console.log("fingerprinted");',
      'assets/index-XyZ98765.css': 'body{color:#fff;}',
      'assets/plain.js': 'console.log("unhashed");',
      'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const hashedJs = await request(testApp).get('/assets/index-AbCd1234.js');
    expect(hashedJs.status).toBe(200);
    expect(hashedJs.headers['content-type']).toContain('javascript');
    expect(hashedJs.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const hashedCss = await request(testApp).get('/assets/index-XyZ98765.css');
    expect(hashedCss.status).toBe(200);
    expect(hashedCss.headers['content-type']).toContain('css');
    expect(hashedCss.headers['cache-control']).toBe('public, max-age=31536000, immutable');

    const unhashedJs = await request(testApp).get('/assets/plain.js');
    expect(unhashedJs.status).toBe(200);
    expect(unhashedJs.headers['cache-control']).toBe('public, max-age=3600');
    expect(unhashedJs.headers['cache-control']).not.toContain('immutable');

    const favicon = await request(testApp).get('/favicon.svg');
    expect(favicon.status).toBe(200);
    expect(favicon.headers['cache-control']).toBe('public, max-age=3600');
    expect(favicon.headers['cache-control']).not.toContain('immutable');
  });

  it('blocks /api, /uploads, case variations, encoded paths, traversal, and dotfiles even if matching files exist inside distDir', async () => {
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html><body>SPA</body></html>',
      'api/secret.txt': 'SHOULD_NOT_BE_SERVED',
      'API/upper.txt': 'SHOULD_NOT_BE_SERVED',
      'uploads/leak.webm': 'FAKE_AUDIO_BYTES',
      'UPLOADS/upper.webm': 'FAKE_AUDIO_BYTES',
      '.env': 'SECRET_VALUE=1',
      'assets/.hidden.js': 'HIDDEN_ASSET'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const blockedPaths = [
      '/api/secret.txt',
      '/API/upper.txt',
      '/api/unknown',
      '/%61pi/secret.txt',
      '/%2561pi/secret.txt',
      '/uploads/leak.webm',
      '/UPLOADS/upper.webm',
      '/%75ploads/leak.webm',
      '/%2575ploads/leak.webm',
      '/uploads',
      '/api',
      '/.env',
      '/%2eenv',
      '/assets/.hidden.js',
      '/..%2fpackage.json',
      '/..%5cserver%5c.env',
      '/assets/..%2findex.html',
      '/malformed%E0%A4%A'
    ];

    for (const p of blockedPaths) {
      const res = await request(testApp).get(p);
      expect(res.status, `Expected 404 for ${p}`).toBe(404);
      expect(res.body, `Expected JSON 404 for ${p}`).toEqual({ error: 'Endpoint not found' });
      expect(res.text).not.toContain('SHOULD_NOT_BE_SERVED');
      expect(res.text).not.toContain('FAKE_AUDIO_BYTES');
      expect(res.text).not.toContain('SECRET_VALUE');
      expect(res.text).not.toContain('HIDDEN_ASSET');
      expect(res.text).not.toContain('VaporMic SPA');
    }
  });

  it('returns 404 (never SPA HTML) for missing assets, file-extension paths, and non-GET/HEAD requests', async () => {
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html><body>SPA</body></html>'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const missingAssetPaths = [
      '/assets/missing-AbCd1234.js',
      '/assets/missing-XyZ98765.css',
      '/assets',
      '/missing.css',
      '/missing.js',
      '/robots.txt'
    ];

    for (const p of missingAssetPaths) {
      const res = await request(testApp).get(p);
      expect(res.status, `Expected 404 for ${p}`).toBe(404);
      expect(res.body).toEqual({ error: 'Endpoint not found' });
    }

    for (const method of ['post', 'put', 'patch', 'delete']) {
      const res = await request(testApp)[method]('/listen/note123456');
      expect(res.status, `Expected 404 for ${method.toUpperCase()} /listen/note123456`).toBe(404);
      expect(res.body).toEqual({ error: 'Endpoint not found' });
    }
  });

  it('returns controlled 503 JSON when index.html disappears after startup without leaking paths', async () => {
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html><body>SPA</body></html>'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const okRes = await request(testApp).get('/listen/note123456');
    expect(okRes.status).toBe(200);

    // Simulate index.html becoming unavailable after startup
    fs.unlinkSync(path.join(distDir, 'index.html'));

    const missingRes = await request(testApp).get('/listen/note123456');
    expect(missingRes.status).toBe(503);
    expect(missingRes.headers['cache-control']).toBe('no-store');
    expect(missingRes.body).toEqual({ error: 'Frontend build unavailable' });
    expect(JSON.stringify(missingRes.body)).not.toContain(distDir);

    const missingDirectIndex = await request(testApp).get('/index.html');
    expect(missingDirectIndex.status).toBe(503);
    expect(missingDirectIndex.body).toEqual({ error: 'Frontend build unavailable' });
  });

  it('validates that index.html is a readable regular file (rejects missing, directory, and symlink)', () => {
    const emptyDir = createTempDistFixture({});
    expect(() => assertValidFrontendBuild(emptyDir)).toThrow(/missing/i);

    const dirAsIndex = createTempDistFixture({});
    fs.mkdirSync(path.join(dirAsIndex, 'index.html'));
    expect(() => assertValidFrontendBuild(dirAsIndex)).toThrow(/regular file/i);

    const outsideDir = createTempDistFixture({
      'real-index.html': '<!doctype html><html></html>'
    });
    const symlinkDist = createTempDistFixture({});
    const symlinkPath = path.join(symlinkDist, 'index.html');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outsideDir, 'real-index.html'), symlinkPath, 'file');
      symlinkCreated = true;
    } catch {
      // Windows non-elevated accounts may disallow file symlinks; skip only the symlink assertion
    }
    if (symlinkCreated) {
      expect(() => assertValidFrontendBuild(symlinkDist)).toThrow(/regular file/i);
    }
  });

  it('fails fast in startServer() when production index.html is missing without listening or starting workers', async () => {
    const missingDist = createTempDistFixture({});
    const listenSpy = vi.spyOn(app, 'listen');
    const intervalSpy = vi.spyOn(global, 'setInterval');

    await expect(
      startServer({
        port: 0,
        uri: ORIGINAL_ENV.MONGODB_URI,
        clientDistDir: missingDist
      })
    ).rejects.toThrow(/missing/i);

    expect(listenSpy).not.toHaveBeenCalled();
    expect(intervalSpy).not.toHaveBeenCalled();
  });

  it('does not serve frontend files when NODE_ENV is not production', async () => {
    process.env.NODE_ENV = 'development';
    const distDir = createTempDistFixture({
      'index.html': '<!doctype html><html><body>DEV SPA</body></html>'
    });
    const testApp = createIsolatedFrontendApp(distDir);

    const res = await request(testApp).get('/');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Endpoint not found' });

    const realAppRes = await request(app).get('/listen/note123456');
    expect(realAppRes.status).toBe(404);
    expect(realAppRes.body).toEqual({ error: 'Endpoint not found' });
  });

  it('enforces HTTPS guard, security headers, HSTS, API JSON 404, and blocked /uploads on the real app in production', async () => {
    app.set('trust proxy', 1);

    // Plain HTTP request to / and /listen/:id rejected by HTTPS guard
    const insecureRoot = await request(app).get('/');
    expect(insecureRoot.status).toBe(403);
    expect(insecureRoot.body).toEqual({ error: 'HTTPS is required in production' });

    const insecureListen = await request(app).get('/listen/abc12345');
    expect(insecureListen.status).toBe(403);

    // Health check stays exempt even over HTTP
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);

    // Over HTTPS: real / and /listen/:id serve SPA only if client/dist/index.html exists
    const realIndexExists = fs.existsSync(path.join(DEFAULT_CLIENT_DIST_DIR, 'index.html'));
    const secureListen = await request(app)
      .get('/listen/abc12345')
      .set('X-Forwarded-Proto', 'https');
    if (realIndexExists) {
      expect(secureListen.status).toBe(200);
      expect(secureListen.headers['content-type']).toContain('text/html');
      expect(secureListen.headers['cache-control']).toBe('no-cache');
    } else {
      expect(secureListen.status).toBe(503);
    }
    expect(secureListen.headers['x-powered-by']).toBeUndefined();
    expect(secureListen.headers['x-content-type-options']).toBe('nosniff');
    expect(secureListen.headers['x-frame-options']).toBe('DENY');
    expect(secureListen.headers['referrer-policy']).toBe('no-referrer');
    expect(secureListen.headers['permissions-policy']).toBe(
      'microphone=(self), camera=(), geolocation=()'
    );
    expect(secureListen.headers['strict-transport-security']).toBe('max-age=31536000');

    // Unknown API and /uploads routes remain JSON 404 over HTTPS
    const unknownApi = await request(app)
      .get('/api/does-not-exist')
      .set('X-Forwarded-Proto', 'https');
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body).toEqual({ error: 'Endpoint not found' });

    const uploadsRes = await request(app)
      .get('/uploads/anything.webm')
      .set('X-Forwarded-Proto', 'https');
    expect(uploadsRes.status).toBe(404);
    expect(uploadsRes.body).toEqual({ error: 'Endpoint not found' });
  });
});
