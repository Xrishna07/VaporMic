import mongoose from 'mongoose';
import { SUPPORTED_CONTENT_TYPES } from '../config/audioFormats.js';
import { ALL_NOTE_STATUSES, NOTE_STATUS } from '../config/noteLifecycle.js';

const noteSchema = new mongoose.Schema({
  customId: {
    type: String,
    required: true,
    unique: true,
    index: true,
    trim: true
  },
  filePath: {
    type: String,
    required: true
  },
  contentType: {
    type: String,
    required: true,
    enum: SUPPORTED_CONTENT_TYPES
  },
  duration: {
    type: Number,
    default: 0
  },
  status: {
    type: String,
    required: true,
    enum: ALL_NOTE_STATUSES,
    default: NOTE_STATUS.AVAILABLE,
    index: true
  },
  // Legacy compatibility field retained temporarily until Tasks 2.2-2.4 complete
  isListened: {
    type: Boolean,
    default: false
  },
  // Placeholder fields for upcoming single-session claim enforcement (Task 2.2)
  reservedAt: {
    type: Date,
    default: null
  },
  playbackLeaseExpiresAt: {
    type: Date,
    default: null
  },
  playbackSessionHash: {
    type: String,
    default: null,
    select: false
  },
  // Hashed sender revocation capability (never returned in default queries)
  senderTokenHash: {
    type: String,
    default: null,
    select: false
  },
  consumedAt: {
    type: Date,
    default: null
  },
  destroyedAt: {
    type: Date,
    default: null
  },
  cleanupPending: {
    type: Boolean,
    default: false
  },
  // Tracks last failed/attempted cleanup so persistently failing records cannot starve other notes
  cleanupLastAttemptAt: {
    type: Date,
    default: null
  },
  // Explicit 24-hour expiry timestamp (no default so legacy records infer createdAt + 24h)
  expiresAt: {
    type: Date,
    index: true
  },
  // Retained as a normal non-TTL index; physical + metadata expiry is managed by expiryService.js
  createdAt: {
    type: Date,
    default: Date.now,
    index: true
  }
});

noteSchema.index({ cleanupPending: 1, status: 1, cleanupLastAttemptAt: 1 });
noteSchema.index({ status: 1, playbackLeaseExpiresAt: 1 });

const Note = mongoose.model('Note', noteSchema);

export default Note;

