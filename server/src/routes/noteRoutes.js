import express from 'express';
import { upload } from '../middleware/upload.js';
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

// Upload audio note
router.post('/notes', upload.single('audio'), createNote);

// Get note metadata / status (read-only; never claims playback)
router.get('/notes/:id', getNote);

// Atomically claim note for playback (First Listener Wins)
router.post('/notes/:id/claim', claimNote);

// Stream raw audio
router.get('/notes/:id/stream', streamNote);

// Renew active playback lease during long/buffered playback (requires owning cookie)
router.post('/notes/:id/heartbeat', heartbeatNote);

// Complete a claimed playback session (requires owning playback cookie)
router.post('/notes/:id/complete', completeNote);

// Manually / trigger destroy note (sender capability auth added in Phase 3 Tasks 3.1-3.2)
router.post('/notes/:id/destroy', destroyNote);

export default router;

