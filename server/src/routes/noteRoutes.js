import express from 'express';
import { upload } from '../middleware/upload.js';
import {
  uploadLimiter,
  metadataLimiter,
  claimLimiter,
  streamLimiter,
  heartbeatLimiter,
  completeLimiter,
  destroyLimiter
} from '../middleware/rateLimit.js';
import {
  createNote,
  getNote,
  claimNote,
  streamNote,
  heartbeatNote,
  completeNote,
  destroyNote
} from '../controllers/noteController.js';

const router = express.Router();

// Upload audio note (rate limit strictly BEFORE Multer so blocked requests never write files)
router.post('/notes', uploadLimiter, upload.single('audio'), createNote);

// Get note metadata / status (read-only; never claims playback)
router.get('/notes/:id', metadataLimiter, getNote);

// Atomically claim note for playback (First Listener Wins)
router.post('/notes/:id/claim', claimLimiter, claimNote);

// Stream raw audio (generous limit to allow Range/seek bursts)
router.get('/notes/:id/stream', streamLimiter, streamNote);

// Renew active playback lease during long/buffered playback (requires owning cookie)
router.post('/notes/:id/heartbeat', heartbeatLimiter, heartbeatNote);

// Complete a claimed playback session (requires owning playback cookie)
router.post('/notes/:id/complete', completeLimiter, completeNote);

// Manually revoke/destroy note (requires owning sender cookie)
router.post('/notes/:id/destroy', destroyLimiter, destroyNote);

export default router;

