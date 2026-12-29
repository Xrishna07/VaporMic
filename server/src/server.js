import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  connectDB,
  disconnectDB,
  getDatabaseStatus,
  isDatabaseReady
} from './config/db.js';
import {
  DEFAULT_EXPIRY_BATCH_SIZE,
  DEFAULT_EXPIRY_INTERVAL_MS,
  DEFAULT_ORPHAN_GRACE_PERIOD_MS,
  DEFAULT_ORPHAN_INTERVAL_MS,
  migrateLegacyCreatedAtTtlIndex,
  runOrphanRecovery,
  startExpiryWorker,
  startOrphanRecoveryWorker,
  stopExpiryWorker,
  stopOrphanRecoveryWorker
} from './services/expiryService.js';
import noteRoutes from './routes/noteRoutes.js';


dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Parse and strictly validate TRUST_PROXY configuration.
 * Accepts only `false` (default) or a non-negative integer hop count.
 * Actual trusted proxy hop count must be verified against the deployment
 * provider and network topology in Phase 6 — never blindly enable trust proxy.
 */
export const parseTrustProxySetting = (rawValue = process.env.TRUST_PROXY) => {
  if (rawValue === undefined || rawValue === null || rawValue === '') {
    return false;
  }
  if (rawValue === false) {
    return false;
  }
  if (typeof rawValue === 'number') {
    if (Number.isInteger(rawValue) && rawValue >= 0) {
      return rawValue;
    }
    throw new Error(
      `Invalid TRUST_PROXY value "${rawValue}". Expected "false" or a non-negative integer hop count.`
    );
  }
  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'false') {
      return false;
    }
    if (/^\d+$/.test(trimmed)) {
      const hops = Number(trimmed);
      if (Number.isSafeInteger(hops) && hops >= 0) {
        return hops;
      }
    }
  }
  throw new Error(
    `Invalid TRUST_PROXY value "${rawValue}". Expected "false" or a non-negative integer hop count.`
  );
};

/**
 * Strictly parse and validate CORS allowed origins from CLIENT_URL.
 * - Accepts a single origin or comma-separated list of exact origins.
 * - Rejects wildcards (*), malformed URLs, embedded credentials, paths, queries,
 *   and fragments without leaking raw secret-bearing values.
 * - In production, requires at least one valid HTTPS origin and omits localhost
 *   development fallbacks.
 */
export const parseAllowedOrigins = ({
  clientUrl = process.env.CLIENT_URL,
  nodeEnv = process.env.NODE_ENV
} = {}) => {
  const isProduction = nodeEnv === 'production';
  const rawEntries =
    typeof clientUrl === 'string'
      ? clientUrl
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : [];

  const parsedOrigins = [];
  for (const entry of rawEntries) {
    if (entry === '*') {
      throw new Error('Invalid CLIENT_URL: wildcard origins are not allowed.');
    }

    let parsed;
    try {
      parsed = new URL(entry);
    } catch {
      throw new Error('Invalid CLIENT_URL: must contain valid origin URL(s).');
    }

    if (parsed.username || parsed.password) {
      throw new Error('Invalid CLIENT_URL: embedded credentials are not allowed.');
    }
    if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
      throw new Error(
        'Invalid CLIENT_URL: origins must not include paths, query strings, or fragments.'
      );
    }
    if (isProduction) {
      if (parsed.protocol !== 'https:') {
        throw new Error('Invalid CLIENT_URL: production origins must use HTTPS.');
      }
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Invalid CLIENT_URL: origins must use http or https.');
    }

    parsedOrigins.push(parsed.origin);
  }

  if (isProduction && parsedOrigins.length === 0) {
    throw new Error('CLIENT_URL is required in production and must use HTTPS.');
  }

  if (!isProduction) {
    parsedOrigins.push(
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:3000'
    );
  }

  return [...new Set(parsedOrigins)];
};

/**
 * Validate required runtime configuration before DB connect, HTTP listen, or
 * worker startup in production. Never includes secret values in error messages.
 */
export const validateProductionConfig = (env = process.env) => {
  const trustProxy = parseTrustProxySetting(env.TRUST_PROXY);
  const allowedOrigins = parseAllowedOrigins({
    clientUrl: env.CLIENT_URL,
    nodeEnv: env.NODE_ENV
  });

  if (env.NODE_ENV === 'production') {
    const uri = typeof env.MONGODB_URI === 'string' ? env.MONGODB_URI.trim() : '';
    if (!uri || (!uri.startsWith('mongodb://') && !uri.startsWith('mongodb+srv://'))) {
      throw new Error(
        'MONGODB_URI is required and must be a valid MongoDB URI in production.'
      );
    }
  }

  return { trustProxy, allowedOrigins };
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', parseTrustProxySetting(process.env.TRUST_PROXY));
const PORT = process.env.PORT || 5000;
const CLIENT_URL = process.env.CLIENT_URL || 'http://localhost:5173';

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? entry.toLowerCase() === __filename.toLowerCase()
    : entry === __filename;
})();

let activeServer = null;
let activeCleanupTimer = null;
let activeExpiryTimer = null;
let shutdownPromise = null;

// Zero-dependency API security headers middleware.
// Note: Equivalent headers for the frontend HTML document must be configured
// and verified at the hosting / reverse-proxy layer in Phase 6.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');

  // Ensure sensitive note API responses (including errors) are not cached
  if (req.path.startsWith('/api/notes')) {
    res.setHeader('Cache-Control', 'no-store');
  }

  // Emit HSTS only on secure production requests (no includeSubDomains until verified in Phase 6)
  if (process.env.NODE_ENV === 'production' && req.secure) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  }

  next();
});

// Application-level HTTPS guard for production API traffic (exempts /api/health).
// Note: HTTPS must also be enforced at the hosting/reverse-proxy layer; app-level
// rejection cannot undo plaintext bytes already sent over HTTP.
app.use((req, res, next) => {
  if (
    process.env.NODE_ENV === 'production' &&
    req.path !== '/api/health' &&
    !req.secure
  ) {
    return res.status(403).json({ error: 'HTTPS is required in production' });
  }
  return next();
});

// CORS configuration (strict exact origins; no localhost fallbacks in production)
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or server-to-server calls)
      if (!origin) {
        return callback(null, true);
      }

      let allowedOrigins;
      try {
        allowedOrigins = parseAllowedOrigins({
          clientUrl: process.env.CLIENT_URL,
          nodeEnv: process.env.NODE_ENV
        });
      } catch {
        const configError = new Error('Blocked by CORS policy');
        configError.status = 403;
        return callback(configError);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      const corsError = new Error('Blocked by CORS policy');
      corsError.status = 403;
      return callback(corsError);
    },
    credentials: true,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Range']
  })
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const requireDatabaseReady = (req, res, next) => {
  if (!isDatabaseReady()) {
    return res.status(503).json({
      error: 'Database is currently unavailable. Please try again shortly.'
    });
  }
  return next();
};

// API Routes (protect /api/notes routes when MongoDB is unavailable)
app.use('/api/notes', requireDatabaseReady);
app.use('/api', noteRoutes);

// Health / readiness check endpoint (accessible even when MongoDB is unavailable)
app.get('/api/health', (req, res) => {
  const ready = isDatabaseReady();
  const statusCode = ready ? 200 : 503;

  res.status(statusCode).json({
    status: ready ? 'ok' : 'unavailable',
    app: 'VaporMic API',
    database: getDatabaseStatus(),
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Endpoint not found' });
});

// Global error handler
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }

  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? 'File too large. Maximum allowed size is 25 MB.'
        : err.message || 'Invalid file upload request';
    console.warn(`[Upload Error] ${status}: ${message}`);
    return res.status(status).json({ error: message });
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    console.warn('[Request Error] 400: Invalid JSON payload');
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  const status = Number.isInteger(err.status) ? err.status : 500;
  if (status >= 400 && status < 500) {
    console.warn(`[Client Error] ${status}: ${err.message || 'Request rejected'}`);
    return res.status(status).json({
      error: err.message || 'Bad Request'
    });
  }

  console.error('[Unhandled Error]', err);
  return res.status(500).json({
    error: 'Internal Server Error'
  });
});

// Compatibility export for database-aware orphan-file recovery (Task 2.6)
export const cleanupOrphanFiles = (options) => runOrphanRecovery(options);

export const startServer = async ({
  port = PORT,
  uri,
  cleanupIntervalMs = DEFAULT_ORPHAN_INTERVAL_MS,
  orphanGracePeriodMs = DEFAULT_ORPHAN_GRACE_PERIOD_MS,
  expiryIntervalMs = DEFAULT_EXPIRY_INTERVAL_MS,
  expiryBatchSize = DEFAULT_EXPIRY_BATCH_SIZE
} = {}) => {
  // Validate production configuration BEFORE connecting to MongoDB, listening, or starting workers
  validateProductionConfig({
    ...process.env,
    ...(uri !== undefined ? { MONGODB_URI: uri } : {})
  });

  // Ensure MongoDB is connected and legacy TTL index is migrated before listening or starting workers
  await connectDB(uri);
  try {
    await migrateLegacyCreatedAtTtlIndex();
  } catch (error) {
    await disconnectDB().catch(() => {});
    throw error;
  }

  let server;
  try {
    server = await new Promise((resolve, reject) => {
      const httpServer = app.listen(port);
      const onListening = () => {
        httpServer.off('error', onError);
        resolve(httpServer);
      };
      const onError = (err) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      httpServer.once('listening', onListening);
      httpServer.once('error', onError);
    });
  } catch (error) {
    await disconnectDB().catch(() => {});
    throw error;
  }

  // Start DB-driven expiry worker and DB-aware orphan-file recovery after startup succeeds
  const expiryTimer = startExpiryWorker({
    intervalMs: expiryIntervalMs,
    batchSize: expiryBatchSize
  });
  const cleanupTimer = startOrphanRecoveryWorker({
    intervalMs: cleanupIntervalMs,
    gracePeriodMs: orphanGracePeriodMs
  });

  activeServer = server;
  activeCleanupTimer = cleanupTimer;
  activeExpiryTimer = expiryTimer;
  shutdownPromise = null;

  const address = server.address();
  const boundPort = typeof address === 'object' && address ? address.port : port;
  console.log(`[VaporMic Server] Running on http://localhost:${boundPort}`);
  console.log(`[VaporMic Server] Allowed Client URL: ${CLIENT_URL}`);

  return { server, cleanupTimer, expiryTimer };
};

export const shutdown = ({
  signal = 'shutdown',
  server = activeServer,
  cleanupTimer = activeCleanupTimer,
  expiryTimer = activeExpiryTimer,
  timeoutMs = 10000
} = {}) => {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    console.log(`[VaporMic Server] Received ${signal}. Shutting down gracefully...`);

    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      if (cleanupTimer === activeCleanupTimer) {
        activeCleanupTimer = null;
      }
    }

    if (expiryTimer) {
      clearInterval(expiryTimer);
      if (expiryTimer === activeExpiryTimer) {
        activeExpiryTimer = null;
      }
    }

    let safetyTimer = null;
    let closeError = null;

    if (server && server.listening) {
      safetyTimer = setTimeout(() => {
        console.warn('[VaporMic Server] Forcing close of lingering HTTP connections.');
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      }, timeoutMs);
      if (typeof safetyTimer.unref === 'function') {
        safetyTimer.unref();
      }

      try {
        await new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
          if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
          }
        });
      } catch (err) {
        closeError = err;
      }
    }

    try {
      // Wait for any in-flight expiry and orphan-recovery sweeps before disconnecting MongoDB
      await Promise.all([
        stopExpiryWorker(expiryTimer),
        stopOrphanRecoveryWorker(cleanupTimer)
      ]);
      await disconnectDB();
    } finally {
      if (safetyTimer) {
        clearTimeout(safetyTimer);
      }
      if (server === activeServer) {
        activeServer = null;
      }
    }

    if (closeError) {
      throw closeError;
    }
  })();

  return shutdownPromise;
};

if (isMainModule) {
  const handleSignal = (signal) => {
    shutdown({ signal })
      .then(() => process.exit(0))
      .catch((error) => {
        console.error('[VaporMic Server] Error during shutdown:', error.message);
        process.exit(1);
      });
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  startServer().catch((error) => {
    console.error('[VaporMic Server] Startup failed:', error.message);
    process.exit(1);
  });
}

export default app;

