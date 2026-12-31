import request from 'supertest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import app, {
  parseAllowedOrigins,
  validateProductionConfig,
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
};

afterEach(restoreRuntimeState);

describe('Secure transport and production security configuration (Task 3.5)', () => {
  it('sets required security headers, disables X-Powered-By, and applies no-store on note API responses including errors', async () => {
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['x-powered-by']).toBeUndefined();
    expect(healthRes.headers['x-content-type-options']).toBe('nosniff');
    expect(healthRes.headers['x-frame-options']).toBe('DENY');
    expect(healthRes.headers['referrer-policy']).toBe('no-referrer');
    expect(healthRes.headers['permissions-policy']).toBe(
      'microphone=(self), camera=(), geolocation=()'
    );
    // HSTS must NOT be emitted in non-production / HTTP
    expect(healthRes.headers['strict-transport-security']).toBeUndefined();

    // Error response under /api/notes still carries Cache-Control: no-store
    const noteErrRes = await request(app).get('/api/notes/does-not-exist');
    expect(noteErrRes.status).toBe(404);
    expect(noteErrRes.headers['cache-control']).toBe('no-store');
    expect(noteErrRes.headers['x-content-type-options']).toBe('nosniff');
  });

  it('validates allowed origins strictly (comma-separated, no wildcards, no credentials, no paths/queries/fragments, no localhost in prod)', () => {
    // Production accepts single or multiple exact HTTPS origins with NO localhost fallback
    expect(
      parseAllowedOrigins({
        nodeEnv: 'production',
        clientUrl: 'https://vapormic.example, https://www.vapormic.example'
      })
    ).toEqual(['https://vapormic.example', 'https://www.vapormic.example']);

    // Production rejects missing, HTTP, wildcard, malformed, creds, path, query, fragment
    const badProdValues = [
      undefined,
      '',
      '*',
      'http://vapormic.example',
      'not-a-url',
      'https://user:pass@vapormic.example',
      'https://vapormic.example/app',
      'https://vapormic.example?a=1',
      'https://vapormic.example#hash'
    ];
    for (const bad of badProdValues) {
      expect(() =>
        parseAllowedOrigins({ nodeEnv: 'production', clientUrl: bad })
      ).toThrow();
    }

    // Error must never leak embedded credentials
    try {
      parseAllowedOrigins({
        nodeEnv: 'production',
        clientUrl: 'https://supersecretuser:supersecretpass@vapormic.example'
      });
      throw new Error('Expected parseAllowedOrigins to throw');
    } catch (error) {
      expect(error.message).not.toContain('supersecretuser');
      expect(error.message).not.toContain('supersecretpass');
    }

    // Non-production preserves localhost defaults alongside configured URL
    const devOrigins = parseAllowedOrigins({
      nodeEnv: 'development',
      clientUrl: 'http://localhost:4173'
    });
    expect(devOrigins).toContain('http://localhost:4173');
    expect(devOrigins).toContain('http://localhost:5173');
    expect(devOrigins).toContain('http://127.0.0.1:5173');
    expect(devOrigins).toContain('http://localhost:3000');
  });

  it('fails production startup validation before connecting to MongoDB, listening, or starting workers', async () => {
    const connectSpy = vi.spyOn(app, 'listen');
    const intervalSpy = vi.spyOn(global, 'setInterval');

    expect(() =>
      validateProductionConfig({
        NODE_ENV: 'production',
        CLIENT_URL: 'https://vapormic.example',
        MONGODB_URI: ''
      })
    ).toThrow(/MONGODB_URI/i);

    expect(() =>
      validateProductionConfig({
        NODE_ENV: 'production',
        CLIENT_URL: 'http://vapormic.example',
        MONGODB_URI: 'mongodb+srv://user:secretpass@cluster.example/vapormic'
      })
    ).toThrow(/HTTPS/i);

    // Ensure raw URI credentials are never leaked in error message
    try {
      validateProductionConfig({
        NODE_ENV: 'production',
        CLIENT_URL: 'https://vapormic.example',
        MONGODB_URI: 'http://user:leakcheck@invalid.example/db'
      });
      throw new Error('Expected validateProductionConfig to throw');
    } catch (error) {
      expect(error.message).not.toContain('leakcheck');
    }

    process.env.NODE_ENV = 'production';
    process.env.CLIENT_URL = 'http://insecure.example';
    await expect(startServer({ port: 0, uri: ORIGINAL_ENV.MONGODB_URI })).rejects.toThrow(
      /HTTPS/i
    );
    expect(connectSpy).not.toHaveBeenCalled();
    expect(intervalSpy).not.toHaveBeenCalled();
  });

  it('enforces HTTPS in production (403 on plain HTTP API), exempts /api/health, and ignores spoofed X-Forwarded-Proto when TRUST_PROXY is false', async () => {
    process.env.NODE_ENV = 'production';
    process.env.CLIENT_URL = 'https://vapormic.example';
    app.set('trust proxy', false);

    // Plain HTTP API request rejected with 403
    const insecureRes = await request(app).get('/api/notes/some-note-id');
    expect(insecureRes.status).toBe(403);
    expect(insecureRes.body).toEqual({ error: 'HTTPS is required in production' });
    expect(insecureRes.headers['strict-transport-security']).toBeUndefined();

    // Spoofed X-Forwarded-Proto must NOT bypass HTTPS check when trust proxy is false
    const spoofedRes = await request(app)
      .get('/api/notes/some-note-id')
      .set('X-Forwarded-Proto', 'https');
    expect(spoofedRes.status).toBe(403);
    expect(spoofedRes.headers['strict-transport-security']).toBeUndefined();

    // GET /api/health remains exempt so internal load-balancer probes keep working
    const healthRes = await request(app).get('/api/health');
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers['strict-transport-security']).toBeUndefined();
  });

  it('emits HSTS (without includeSubDomains) and enforces strict production CORS + credentialed Range preflight when TRUST_PROXY is enabled', async () => {
    process.env.NODE_ENV = 'production';
    process.env.CLIENT_URL = 'https://vapormic.example,https://app.vapormic.example';
    app.set('trust proxy', 1);

    // Secure request via trusted proxy emits HSTS without includeSubDomains
    const secureRes = await request(app)
      .get('/api/health')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://vapormic.example');
    expect(secureRes.status).toBe(200);
    expect(secureRes.headers['strict-transport-security']).toBe('max-age=31536000');
    expect(secureRes.headers['strict-transport-security']).not.toContain('includeSubDomains');
    expect(secureRes.headers['access-control-allow-origin']).toBe('https://vapormic.example');
    expect(secureRes.headers['access-control-allow-credentials']).toBe('true');

    // Localhost origin MUST be rejected in production
    const localhostRes = await request(app)
      .get('/api/health')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'http://localhost:5173');
    expect(localhostRes.status).toBe(403);
    expect(localhostRes.body).toEqual({ error: 'Blocked by CORS policy' });

    // Credentialed CORS preflight allows GET/POST/OPTIONS + Content-Type/Range only
    const preflightRes = await request(app)
      .options('/api/notes/sample1234/stream')
      .set('X-Forwarded-Proto', 'https')
      .set('Origin', 'https://app.vapormic.example')
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'Range, Content-Type');
    expect(preflightRes.status).toBe(204);
    expect(preflightRes.headers['access-control-allow-origin']).toBe('https://app.vapormic.example');
    expect(preflightRes.headers['access-control-allow-credentials']).toBe('true');
    expect(preflightRes.headers['access-control-allow-methods']).toBe('GET,POST,OPTIONS');
    expect(preflightRes.headers['access-control-allow-headers']).toBe('Content-Type,Range');

    // Static /uploads path remains unavailable in production
    const staticRes = await request(app)
      .get('/uploads/anything.webm')
      .set('X-Forwarded-Proto', 'https');
    expect(staticRes.status).toBe(404);
  });
});
