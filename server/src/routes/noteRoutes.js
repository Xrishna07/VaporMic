import express from 'express';
import { upload } from '../middleware/upload.js';
import { reserveUploadSpace } from '../services/storageService.js';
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

// Wrap Multer so the storage reservation stays active until Multer finishes writing
// and is released exactly once on Multer errors or missing-file requests.
const handleAudioUpload = (req, res, next) => {
  req.uploadReservation?.beginWrite();
  upload.single('audio')(req, res, (err) => {
    if (err) {
      req.uploadReservation?.finishWrite({ invalidate: true });
      return next(err);
    }
    if (!req.file) {
      req.uploadReservation?.finishWrite({ retainedBytes: 0 });
    }
    return next();
  });
};

// Upload audio note (rate limit -> storage capacity reservation -> Multer -> controller)
router.post('/notes', uploadLimiter, reserveUploadSpace, handleAudioUpload, createNote);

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

