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

const app = express();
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

// CORS configuration
const allowedOrigins = [
  process.env.CLIENT_URL,
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:3000'
].filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or Postman)
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        const corsError = new Error('Blocked by CORS policy');
        corsError.status = 403;
        callback(corsError);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Range']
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

