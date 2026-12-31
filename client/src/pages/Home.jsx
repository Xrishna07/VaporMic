import React, { useState, useRef, useEffect } from 'react';
import {
  Mic,
  Square,
  Play,
  Pause,
  RotateCcw,
  Send,
  Copy, 
  Check,
  Flame,
  Volume2,
  AlertCircle,
  ExternalLink,
  ShieldCheck,
  Clock,
  Sparkles,
  Trash2,
  Loader2,
  AlertTriangle
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '';
const MAX_DURATION_SECONDS = 600; // 10 minutes (matches server policy)
const RECORDING_READINESS_TIMEOUT_MS = 4_000;
// Controlled Firefox DevTools experiments showed initial speech loss at 0ms (first two
// spoken numbers missing) and 500ms (first spoken number missing), while 1000ms captured
// all spoken numbers consistently (2/2 runs). Chrome did not show this issue, so warmup
// stays narrowly scoped to Firefox to preserve instant recording start on other browsers.
const FIREFOX_MIC_WARMUP_MS = 1_000;
const UPLOAD_TIMEOUT_MS = 60_000;
const REVOKE_TIMEOUT_MS = 30_000;
const CREATED_NOTE_STORAGE_KEY = 'vapormic_current_note';
const NOTE_ID_FORMAT = /^[A-Za-z0-9_-]{4,64}$/;
const DUPLICATE_RISK_WARNING =
  ' The server may still have created this note — retrying could create a second link.';
const REVOKE_UNCERTAIN_WARNING =
  ' Outcome could not be confirmed. Retrying revocation is safe, though a repeated request may return 404 instead of 200 if the note was already removed or is no longer authorized.';

const safeParseJson = (rawText) => {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return null;
  }
  try {
    return JSON.parse(rawText);
  } catch {
    return null;
  }
};

const formatRetryAfterHint = (headerValue) => {
  if (typeof headerValue !== 'string' || headerValue.trim().length === 0) {
    return '';
  }
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds > 0) {
      return ` Please wait about ${seconds} second${seconds === 1 ? '' : 's'} before retrying.`;
    }
    return '';
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const waitSeconds = Math.ceil((parsedDateMs - Date.now()) / 1000);
    if (waitSeconds > 0) {
      return ` Please wait about ${waitSeconds} second${waitSeconds === 1 ? '' : 's'} before retrying.`;
    }
  }
  return '';
};

const getUploadErrorMessage = (statusCode, data, retryAfterHeader) => {
  const serverError =
    data && typeof data.error === 'string' && data.error.trim().length > 0
      ? data.error.trim()
      : '';

  if (statusCode === 400) {
    return serverError || 'Upload was rejected. Please check your recording and try again.';
  }
  if (statusCode === 413) {
    return serverError || 'Recording is too large. Maximum allowed size is 25 MB.';
  }
  if (statusCode === 415) {
    return (
      serverError ||
      'Unsupported or invalid audio format. Allowed formats: WebM, OGG, MP4.'
    );
  }
  if (statusCode === 429) {
    const base = serverError || 'Too many upload requests. Please slow down and try again.';
    return `${base}${formatRetryAfterHint(retryAfterHeader)}`;
  }
  if (statusCode === 503) {
    return (
      serverError ||
      'Service is temporarily unavailable. Your recording is still saved locally — please retry shortly.'
    );
  }
  if (statusCode === 507) {
    return (
      serverError ||
      'Storage is temporarily full. Keep this tab open and try uploading again later.'
    );
  }
  if (statusCode === 502 || statusCode === 504) {
    return `Gateway error (${statusCode}) while uploading your note.${DUPLICATE_RISK_WARNING}`;
  }
  if (statusCode === 500) {
    return `${serverError || 'Server error while saving your note.'}${DUPLICATE_RISK_WARNING}`;
  }
  if (statusCode >= 500) {
    return `${serverError || `Server error (${statusCode}) while uploading your note.`}${DUPLICATE_RISK_WARNING}`;
  }
  return serverError || `Failed to upload voice note (HTTP ${statusCode}).`;
};

const getRevokeErrorMessage = (statusCode, data, retryAfterHeader) => {
  const serverError =
    data && typeof data.error === 'string' && data.error.trim().length > 0
      ? data.error.trim()
      : '';

  if (statusCode === 400) {
    return {
      message: serverError || 'Invalid note ID. Revocation request was rejected.',
      uncertain: false
    };
  }
  if (statusCode === 429) {
    const base =
      serverError || 'Too many revocation requests. Please wait a moment and try again.';
    return {
      message: `${base}${formatRetryAfterHint(retryAfterHeader)}`,
      uncertain: false
    };
  }
  if (statusCode === 503) {
    return {
      message:
        serverError ||
        'Database is temporarily unavailable. Please wait a moment and retry revocation.',
      uncertain: false
    };
  }
  if (statusCode === 500) {
    return {
      message: `${
        serverError || 'Server error while revoking this voice note.'
      } The note may already be logically unavailable while server-side cleanup is pending.${REVOKE_UNCERTAIN_WARNING}`,
      uncertain: true
    };
  }
  if (statusCode === 502 || statusCode === 504) {
    return {
      message: `Gateway error (${statusCode}) while revoking this voice note.${REVOKE_UNCERTAIN_WARNING}`,
      uncertain: true
    };
  }
  return {
    message: `${
      serverError || `Unexpected server response (${statusCode}) while revoking this note.`
    }${REVOKE_UNCERTAIN_WARNING}`,
    uncertain: true
  };
};

// Persist ONLY the non-secret current note ID and minimal display metadata
// for same-tab refresh recovery. Never stores sender or playback tokens.
const readStoredCreatedNote = () => {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return null;
    }
    const raw = window.sessionStorage.getItem(CREATED_NOTE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = safeParseJson(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      typeof parsed.id !== 'string' ||
      !NOTE_ID_FORMAT.test(parsed.id)
    ) {
      window.sessionStorage.removeItem(CREATED_NOTE_STORAGE_KEY);
      return null;
    }
    const parsedDuration = Number(parsed.duration);
    const safeDuration =
      Number.isFinite(parsedDuration) && parsedDuration >= 0
        ? Math.min(MAX_DURATION_SECONDS, parsedDuration)
        : 0;
    return {
      id: parsed.id,
      duration: safeDuration,
      shareableUrl: `${window.location.origin}/listen/${parsed.id}`
    };
  } catch {
    return null;
  }
};

const writeStoredCreatedNote = ({ id, duration }) => {
  if (typeof id !== 'string' || !NOTE_ID_FORMAT.test(id)) return;
  const safeDuration =
    Number.isFinite(duration) && duration >= 0
      ? Math.min(MAX_DURATION_SECONDS, duration)
      : 0;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    window.sessionStorage.setItem(
      CREATED_NOTE_STORAGE_KEY,
      JSON.stringify({ id, duration: safeDuration })
    );
  } catch {
    // Ignore missing, disabled, or full sessionStorage
  }
};

const clearStoredCreatedNote = () => {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    window.sessionStorage.removeItem(CREATED_NOTE_STORAGE_KEY);
  } catch {
    // Ignore missing, disabled, or full sessionStorage
  }
};

const RECORDING_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4'
];

const AUDIO_FORMAT_EXTENSIONS = {
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mp4': '.mp4'
};

const normalizeMimeType = (mimeType) =>
  typeof mimeType === 'string' ? mimeType.split(';')[0].trim().toLowerCase() : '';

const stopMediaStream = (stream) => {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    track.onended = null;
    try {
      track.stop();
    } catch {
      // Track may already be stopped by the browser
    }
  });
};

const isFirefoxBrowser = () => {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /Firefox\/\d+/i.test(ua) && !/Seamonkey\/\d+/i.test(ua);
};

const getMicrophoneErrorMessage = (err) => {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. Please allow microphone access in your browser settings and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found. Please connect a microphone and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is busy or could not be started. Close other apps using it and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'Your microphone does not support the requested audio settings.';
  }
  return err?.message || 'Unable to start recording. Please check your microphone and browser support.';
};

const getEffectiveDuration = (audioEl, previewDuration, recordedDuration) => {
  if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    return audioEl.duration;
  }
  if (Number.isFinite(previewDuration) && previewDuration > 0) {
    return previewDuration;
  }
  if (Number.isFinite(recordedDuration) && recordedDuration > 0) {
    return recordedDuration;
  }
  return 0;
};

const getSeekableIntervals = (audioEl) => {
  const seekable = audioEl?.seekable;
  if (!seekable || !Number.isInteger(seekable.length) || seekable.length <= 0) {
    return [];
  }
  const intervals = [];
  for (let i = 0; i < seekable.length; i += 1) {
    const start = seekable.start(i);
    const end = seekable.end(i);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && end > 0) {
      intervals.push({ start: Math.max(0, start), end });
    }
  }
  return intervals;
};

const hasFiniteNativeDuration = (audioEl) =>
  Boolean(audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0);

const findValidSeekTime = (audioEl, targetTime) => {
  if (!hasFiniteNativeDuration(audioEl) || !Number.isFinite(targetTime) || targetTime < 0) {
    return null;
  }
  const intervals = getSeekableIntervals(audioEl);
  if (intervals.length === 0) return null;

  for (const interval of intervals) {
    if (targetTime >= interval.start && targetTime <= interval.end) {
      return targetTime;
    }
  }

  let nearest = intervals[0].start;
  let bestDist = Math.abs(targetTime - nearest);
  for (const interval of intervals) {
    for (const edge of [interval.start, interval.end]) {
      const dist = Math.abs(targetTime - edge);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = edge;
      }
    }
  }
  return nearest;
};

const hasUsableSeekableRange = (audioEl) =>
  hasFiniteNativeDuration(audioEl) && getSeekableIntervals(audioEl).length > 0;

export default function Home() {
  const [initialCreatedNote] = useState(() => readStoredCreatedNote());

  // State: 'idle' | 'starting' | 'recording' | 'stopping' | 'preview' | 'uploading' | 'created'
  const [status, setStatus] = useState(initialCreatedNote ? 'created' : 'idle');
  const [recordingTime, setRecordingTime] = useState(0);
  const [audioUrl, setAudioUrl] = useState(null);
  const [audioBlob, setAudioBlob] = useState(null);
  // Original recorded elapsed duration (kept separate from browser-reported preview metadata for uploads)
  const [duration, setDuration] = useState(initialCreatedNote ? initialCreatedNote.duration : 0);
  const [previewDuration, setPreviewDuration] = useState(0);
  const [isPlayingPreview, setIsPlayingPreview] = useState(false);
  const [previewProgress, setPreviewProgress] = useState(0);
  const [previewCurrentTime, setPreviewCurrentTime] = useState(0);
  const [isPreviewSeekable, setIsPreviewSeekable] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [copied, setCopied] = useState(false);
  const [shareableUrl, setShareableUrl] = useState(
    initialCreatedNote ? initialCreatedNote.shareableUrl : ''
  );
  const [noteId, setNoteId] = useState(initialCreatedNote ? initialCreatedNote.id : '');
  const [restoredFromSession, setRestoredFromSession] = useState(Boolean(initialCreatedNote));
  // Revoke state: 'idle' | 'confirming' | 'revoking' | 'revoked' | 'unavailable' | 'error'
  const [revokeStatus, setRevokeStatus] = useState('idle');
  const [revokeError, setRevokeError] = useState('');
  const [revokeUncertain, setRevokeUncertain] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [limitNotice, setLimitNotice] = useState('');
  const [uploadPhase, setUploadPhase] = useState('idle'); // 'idle' | 'uploading' | 'processing'
  const [uploadProgress, setUploadProgress] = useState(null); // 0..100 or null (indeterminate)
  const [audioVisualBars, setAudioVisualBars] = useState([20, 30, 45, 60, 40, 25, 35, 50]);

  // Refs
  const isMountedRef = useRef(true);
  const recordingSessionRef = useRef(0);
  const isStartingRef = useRef(false);
  const isStoppingRef = useRef(false);
  const isUploadingRef = useRef(false);
  const uploadSessionRef = useRef(0);
  const uploadXhrRef = useRef(null);
  const isRevokingRef = useRef(false);
  const revokeSessionRef = useRef(0);
  const revokeAbortRef = useRef(null);
  const revokeTimeoutRef = useRef(null);
  const mediaRecorderRef = useRef(null);
  const audioChunksRef = useRef([]);
  const timerIntervalRef = useRef(null);
  const readinessTimeoutRef = useRef(null);
  const micWarmupTimeoutRef = useRef(null);
  const micWarmupCancelRef = useRef(null);
  const recordingStartedAtRef = useRef(null);
  const recorderCaptureStartedAtRef = useRef(null);
  const previewAudioRef = useRef(null);
  const previewRafRef = useRef(null);
  const previewPlayAttemptRef = useRef(0);
  const previewIntentionalPauseRef = useRef(false);
  const durationRef = useRef(initialCreatedNote ? initialCreatedNote.duration : 0);
  const previewDurationRef = useRef(0);
  const audioContextRef = useRef(null);
  const analyserRef = useRef(null);
  const animationFrameRef = useRef(null);
  const streamRef = useRef(null);

  const stopPreviewRaf = () => {
    if (previewRafRef.current !== null) {
      cancelAnimationFrame(previewRafRef.current);
      previewRafRef.current = null;
    }
  };

  useEffect(() => {
    durationRef.current = duration;
  }, [duration]);

  useEffect(() => {
    previewDurationRef.current = previewDuration;
  }, [previewDuration]);

  // Format seconds to mm:ss
  const formatTime = (seconds) => {
    if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const clearReadinessTimeout = () => {
    if (readinessTimeoutRef.current !== null) {
      clearTimeout(readinessTimeoutRef.current);
      readinessTimeoutRef.current = null;
    }
  };

  const clearMicWarmupTimeout = () => {
    if (micWarmupTimeoutRef.current !== null) {
      clearTimeout(micWarmupTimeoutRef.current);
      micWarmupTimeoutRef.current = null;
    }
    if (micWarmupCancelRef.current) {
      const cancel = micWarmupCancelRef.current;
      micWarmupCancelRef.current = null;
      cancel();
    }
  };

  // Stop timer, warmup/readiness timeouts, visualizer, and AudioContext safely (idempotent)
  const releaseVisualizerAndTimer = () => {
    clearMicWarmupTimeout();
    clearReadinessTimeout();
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current);
      timerIntervalRef.current = null;
    }
    if (animationFrameRef.current) {
      cancelAnimationFrame(animationFrameRef.current);
      animationFrameRef.current = null;
    }
    recordingStartedAtRef.current = null;
    recorderCaptureStartedAtRef.current = null;
    analyserRef.current = null;
    if (audioContextRef.current) {
      const ctx = audioContextRef.current;
      audioContextRef.current = null;
      if (ctx.state !== 'closed') {
        ctx.close().catch(() => {});
      }
    }
  };

  // Full idempotent cleanup for active/pending recording resources.
  // Pass stopRecorder=false during a normal stop so ondataavailable/onstop still deliver the final chunk.
  const releaseRecordingResources = ({ stopRecorder = true, clearChunks = true } = {}) => {
    releaseVisualizerAndTimer();

    if (stopRecorder) {
      const recorder = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (recorder) {
        recorder.onstart = null;
        recorder.ondataavailable = null;
        recorder.onstop = null;
        recorder.onerror = null;
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // Recorder may already have transitioned to inactive
          }
        }
      }

      if (streamRef.current) {
        const stream = streamRef.current;
        streamRef.current = null;
        stopMediaStream(stream);
      }
    }

    if (clearChunks) {
      audioChunksRef.current = [];
    }
  };

  // Idempotently abort any active upload XHR and invalidate stale callbacks
  const abortActiveUpload = () => {
    uploadSessionRef.current += 1;
    isUploadingRef.current = false;
    const xhr = uploadXhrRef.current;
    uploadXhrRef.current = null;
    if (xhr) {
      xhr.onload = null;
      xhr.onerror = null;
      xhr.ontimeout = null;
      xhr.onabort = null;
      if (xhr.upload) {
        xhr.upload.onprogress = null;
        xhr.upload.onload = null;
      }
      try {
        xhr.abort();
      } catch {
        // Ignore if XHR is already completed or aborted
      }
    }
  };

  // Idempotently abort any active revoke request and invalidate stale callbacks
  const abortActiveRevoke = () => {
    revokeSessionRef.current += 1;
    isRevokingRef.current = false;
    if (revokeTimeoutRef.current) {
      clearTimeout(revokeTimeoutRef.current);
      revokeTimeoutRef.current = null;
    }
    const controller = revokeAbortRef.current;
    revokeAbortRef.current = null;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // Ignore if controller already aborted
      }
    }
  };

  // StrictMode-safe mount-only lifecycle cleanup for timers, streams, recorder, uploads, and revokes
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      recordingSessionRef.current += 1;
      previewPlayAttemptRef.current += 1;
      previewIntentionalPauseRef.current = true;
      isStartingRef.current = false;
      isStoppingRef.current = false;
      abortActiveUpload();
      abortActiveRevoke();
      stopPreviewRaf();
      releaseRecordingResources({ stopRecorder: true, clearChunks: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Dedicated object URL cleanup (never tears down active recording resources)
  useEffect(() => {
    return () => {
      if (audioUrl) {
        URL.revokeObjectURL(audioUrl);
      }
    };
  }, [audioUrl]);

  // Synchronize preview time/progress using finite duration fallback (avoids Chromium WebM Infinity bug)
  const syncPreviewProgress = () => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    const total = getEffectiveDuration(audio, previewDurationRef.current, durationRef.current);
    const rawCur = Number.isFinite(audio.currentTime) && audio.currentTime >= 0 ? audio.currentTime : 0;
    const clampedCur = total > 0 ? Math.min(rawCur, total) : rawCur;
    const nextProgress = total > 0 ? Math.max(0, Math.min(100, (clampedCur / total) * 100)) : 0;
    setPreviewCurrentTime(clampedCur);
    setPreviewProgress(nextProgress);
  };

  // Single requestAnimationFrame loop while preview is actively playing (timeupdate remains fallback)
  useEffect(() => {
    stopPreviewRaf();
    if (!isPlayingPreview || status !== 'preview') {
      return undefined;
    }

    const tick = () => {
      if (!isMountedRef.current) {
        previewRafRef.current = null;
        return;
      }
      const audio = previewAudioRef.current;
      if (!audio || audio.paused || audio.ended) {
        previewRafRef.current = null;
        return;
      }
      syncPreviewProgress();
      previewRafRef.current = requestAnimationFrame(tick);
    };

    previewRafRef.current = requestAnimationFrame(tick);
    return () => {
      stopPreviewRaf();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlayingPreview, status]);

  // Stop recording (guarded against duplicate stop calls; preserves final chunk delivery until onstop)
  const stopRecording = (reachedLimit = false) => {
    if (isStoppingRef.current) return;
    const recorder = mediaRecorderRef.current;
    if (!recorder) return;

    const sessionId = recordingSessionRef.current;
    isStoppingRef.current = true;

    // Keep uploaded duration aligned with actual capture start when available
    const startedAt = recorderCaptureStartedAtRef.current || recordingStartedAtRef.current;
    const rawElapsed = startedAt
      ? Math.max(0, (Date.now() - startedAt) / 1000)
      : recordingTime;
    const clampedDuration = Math.min(
      MAX_DURATION_SECONDS,
      Math.round(rawElapsed * 100) / 100
    );

    releaseVisualizerAndTimer();
    setRecordingTime(Math.floor(clampedDuration));
    setDuration(clampedDuration);
    if (reachedLimit) {
      setLimitNotice('Maximum recording length (10:00) reached. Recording stopped automatically.');
    }

    if (recorder.state === 'inactive') {
      // Recorder already stopped unexpectedly; finalize cleanly without leaving tracks open
      if (recordingSessionRef.current !== sessionId || !isMountedRef.current) return;
      isStoppingRef.current = false;
      releaseRecordingResources({ stopRecorder: true, clearChunks: true });
      setErrorMsg('Recording ended unexpectedly. Please try again.');
      setStatus('idle');
      return;
    }

    // Enter 'stopping' and wait for mediaRecorder.onstop before showing preview
    setStatus('stopping');
    try {
      recorder.stop();
    } catch (err) {
      if (recordingSessionRef.current !== sessionId || !isMountedRef.current) return;
      console.error('Failed to stop MediaRecorder:', err);
      recordingSessionRef.current += 1;
      isStoppingRef.current = false;
      releaseRecordingResources({ stopRecorder: true, clearChunks: true });
      setErrorMsg('Unable to finalize the recording. Please try again.');
      setStatus('idle');
    }
  };

  // Start audio recording (guarded against duplicates, StrictMode, and stale async grants)
  const startRecording = async () => {
    if (
      isStartingRef.current ||
      isStoppingRef.current ||
      status === 'starting' ||
      status === 'recording' ||
      status === 'stopping'
    ) {
      return;
    }

    const sessionId = ++recordingSessionRef.current;
    isStartingRef.current = true;
    isStoppingRef.current = false;
    setErrorMsg('');
    setLimitNotice('');
    setPreviewError('');
    setStatus('starting');

    let acquiredStream = null;
    let awaitingReadiness = false;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Audio recording is not supported in this browser.');
      }
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('Audio recording is not supported in this browser.');
      }

      // Check format support before requesting microphone permission
      const selectedMimeType =
        typeof MediaRecorder.isTypeSupported === 'function'
          ? RECORDING_MIME_CANDIDATES.find((type) => MediaRecorder.isTypeSupported(type))
          : null;

      if (!selectedMimeType) {
        throw new Error(
          'Your browser does not support recording in a compatible audio format (WebM, OGG, or MP4).'
        );
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true
        }
      });
      acquiredStream = stream;

      // Release immediately if component unmounted or session was reset/superseded during permission prompt
      if (!isMountedRef.current || recordingSessionRef.current !== sessionId) {
        stopMediaStream(stream);
        return;
      }

      streamRef.current = stream;

      // Handle unexpected microphone disconnect or permission revocation during warmup or recording
      stream.getTracks().forEach((track) => {
        track.onended = () => {
          if (!isMountedRef.current || recordingSessionRef.current !== sessionId) return;
          if (isStoppingRef.current) return;
          recordingSessionRef.current += 1;
          isStartingRef.current = false;
          isStoppingRef.current = false;
          releaseRecordingResources({ stopRecorder: true, clearChunks: true });
          setAudioBlob(null);
          setAudioUrl(null);
          setErrorMsg('Microphone was disconnected or access was revoked during recording.');
          setStatus('idle');
        };
      });

      // Experimentally validated Firefox-only preparation period after getUserMedia resolves
      // and before MediaRecorder.start(). Keeps UI in "Preparing microphone..." with Cancel
      // enabled; readiness timeout and capture-duration accounting do not start until after warmup.
      if (isFirefoxBrowser()) {
        const warmupCompleted = await new Promise((resolve) => {
          let settled = false;
          const finish = (completed) => {
            if (settled) return;
            settled = true;
            if (micWarmupTimeoutRef.current !== null) {
              clearTimeout(micWarmupTimeoutRef.current);
              micWarmupTimeoutRef.current = null;
            }
            if (micWarmupCancelRef.current === cancel) {
              micWarmupCancelRef.current = null;
            }
            resolve(completed);
          };
          const cancel = () => finish(false);
          micWarmupCancelRef.current = cancel;
          micWarmupTimeoutRef.current = setTimeout(() => finish(true), FIREFOX_MIC_WARMUP_MS);
        });

        if (
          !warmupCompleted ||
          !isMountedRef.current ||
          recordingSessionRef.current !== sessionId ||
          isStoppingRef.current
        ) {
          stopMediaStream(stream);
          if (streamRef.current === stream) {
            streamRef.current = null;
          }
          return;
        }
      }

      const mediaRecorder = new MediaRecorder(stream, { mimeType: selectedMimeType });
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      // Evidence-based readiness: stay in 'starting' ("Preparing microphone...") until
      // BOTH MediaRecorder.onstart AND the first non-empty ondataavailable chunk arrive
      // (in either order). Preserves every chunk including chunk #1 and supports silent audio.
      let hasStarted = false;
      let hasFirstChunk = false;
      let readinessCompleted = false;

      const startWaveformVisualizer = () => {
        try {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          if (!AudioContextClass) return;
          const audioCtx = new AudioContextClass();
          audioContextRef.current = audioCtx;
          const analyser = audioCtx.createAnalyser();
          analyser.fftSize = 64;
          analyserRef.current = analyser;

          const source = audioCtx.createMediaStreamSource(stream);
          source.connect(analyser);

          const dataArray = new Uint8Array(analyser.frequencyBinCount);
          const updateVisualizer = () => {
            if (
              !isMountedRef.current ||
              recordingSessionRef.current !== sessionId ||
              mediaRecorder.state !== 'recording'
            ) {
              return;
            }
            analyser.getByteFrequencyData(dataArray);
            const bars = [];
            const step = Math.floor(dataArray.length / 12) || 1;
            for (let i = 0; i < 12; i++) {
              const val = dataArray[i * step] || 0;
              const heightPercent = Math.max(12, Math.min(100, (val / 255) * 100 * 1.5));
              bars.push(heightPercent);
            }
            setAudioVisualBars(bars);
            animationFrameRef.current = requestAnimationFrame(updateVisualizer);
          };
          updateVisualizer();
        } catch (audioErr) {
          console.warn('Audio visualization unavailable:', audioErr);
        }
      };

      const completeReadinessIfReady = () => {
        if (
          readinessCompleted ||
          !hasStarted ||
          !hasFirstChunk ||
          !isMountedRef.current ||
          recordingSessionRef.current !== sessionId ||
          isStoppingRef.current
        ) {
          return;
        }
        readinessCompleted = true;
        clearReadinessTimeout();
        isStartingRef.current = false;

        if (!recorderCaptureStartedAtRef.current) {
          recorderCaptureStartedAtRef.current = Date.now();
        }
        recordingStartedAtRef.current = Date.now();
        setStatus('recording');
        setRecordingTime(0);

        startWaveformVisualizer();

        timerIntervalRef.current = setInterval(() => {
          if (
            !isMountedRef.current ||
            recordingSessionRef.current !== sessionId ||
            !recordingStartedAtRef.current
          ) {
            return;
          }
          const captureStart = recorderCaptureStartedAtRef.current || recordingStartedAtRef.current;
          const captureElapsed = Math.floor((Date.now() - captureStart) / 1000);
          const uiElapsed = Math.floor((Date.now() - recordingStartedAtRef.current) / 1000);
          const clampedUi = Math.min(MAX_DURATION_SECONDS, Math.max(0, uiElapsed));
          setRecordingTime(clampedUi);
          if (captureElapsed >= MAX_DURATION_SECONDS) {
            stopRecording(true);
          }
        }, 250);
      };

      mediaRecorder.onstart = () => {
        if (!isMountedRef.current || recordingSessionRef.current !== sessionId || isStoppingRef.current) {
          return;
        }
        if (hasStarted) return;
        hasStarted = true;
        recorderCaptureStartedAtRef.current = Date.now();
        completeReadinessIfReady();
      };

      mediaRecorder.ondataavailable = (event) => {
        if (!isMountedRef.current || recordingSessionRef.current !== sessionId) return;
        if (event.data && event.data.size > 0) {
          // Always preserve every non-empty chunk, including the very first chunk
          audioChunksRef.current.push(event.data);
          if (!hasFirstChunk) {
            hasFirstChunk = true;
            completeReadinessIfReady();
          }
        }
      };

      mediaRecorder.onerror = (event) => {
        if (!isMountedRef.current || recordingSessionRef.current !== sessionId) return;
        console.error('MediaRecorder error:', event?.error || event);
        recordingSessionRef.current += 1;
        isStartingRef.current = false;
        isStoppingRef.current = false;
        releaseRecordingResources({ stopRecorder: true, clearChunks: true });
        setAudioBlob(null);
        setAudioUrl(null);
        const errName = event?.error?.name ? ` (${event.error.name})` : '';
        setErrorMsg(`Recording failed due to a browser audio error${errName}. Please try again.`);
        setStatus('idle');
      };

      mediaRecorder.onstop = () => {
        // Always release the stream owned by this recorder once onstop fires
        if (streamRef.current === stream) {
          streamRef.current = null;
        }
        stopMediaStream(stream);

        if (!isMountedRef.current || recordingSessionRef.current !== sessionId) {
          return;
        }

        mediaRecorderRef.current = null;
        releaseVisualizerAndTimer();
        isStartingRef.current = false;
        isStoppingRef.current = false;

        const chunks = audioChunksRef.current;
        audioChunksRef.current = [];

        // Use MediaRecorder's actual mimeType as the source of truth
        const actualMimeType =
          mediaRecorder.mimeType ||
          (chunks[0] && chunks[0].type) ||
          selectedMimeType;
        const baseMimeType = normalizeMimeType(actualMimeType);

        if (!Object.hasOwn(AUDIO_FORMAT_EXTENSIONS, baseMimeType)) {
          setAudioBlob(null);
          setAudioUrl(null);
          setErrorMsg(
            'Recorded audio format is not supported. Allowed formats: WebM, OGG, MP4.'
          );
          setStatus('idle');
          return;
        }

        const finalBlob = new Blob(chunks, { type: actualMimeType });
        if (chunks.length === 0 || finalBlob.size === 0) {
          setAudioBlob(null);
          setAudioUrl(null);
          setLimitNotice('');
          setErrorMsg('Recording was too short or empty. Please try recording again.');
          setStatus('idle');
          return;
        }

        setAudioBlob(finalBlob);
        setAudioUrl(URL.createObjectURL(finalBlob));
        setPreviewDuration(0);
        previewDurationRef.current = 0;
        setIsPlayingPreview(false);
        setPreviewProgress(0);
        setPreviewCurrentTime(0);
        setIsPreviewSeekable(false);
        setPreviewError('');
        setStatus('preview');
      };

      // Attach all handlers above BEFORE calling start(). Keep status 'starting' until
      // readiness completes; bounded timeout prevents stalling forever without falsely recording.
      awaitingReadiness = true;
      clearReadinessTimeout();
      readinessTimeoutRef.current = setTimeout(() => {
        readinessTimeoutRef.current = null;
        if (
          readinessCompleted ||
          !isMountedRef.current ||
          recordingSessionRef.current !== sessionId ||
          isStoppingRef.current
        ) {
          return;
        }
        recordingSessionRef.current += 1;
        isStartingRef.current = false;
        isStoppingRef.current = false;
        releaseRecordingResources({ stopRecorder: true, clearChunks: true });
        setAudioBlob(null);
        setAudioUrl(null);
        setErrorMsg(
          'Microphone did not become ready in time. Please check your microphone and try recording again.'
        );
        setStatus('idle');
      }, RECORDING_READINESS_TIMEOUT_MS);

      mediaRecorder.start(200); // 200ms slice chunks
    } catch (err) {
      awaitingReadiness = false;
      if (acquiredStream && recordingSessionRef.current === sessionId) {
        stopMediaStream(acquiredStream);
        if (streamRef.current === acquiredStream) {
          streamRef.current = null;
        }
      }
      if (!isMountedRef.current || recordingSessionRef.current !== sessionId) {
        return;
      }
      console.error('Microphone access failed:', err);
      releaseRecordingResources({ stopRecorder: true, clearChunks: true });
      setErrorMsg(getMicrophoneErrorMessage(err));
      setStatus('idle');
    } finally {
      if (recordingSessionRef.current === sessionId && !awaitingReadiness) {
        isStartingRef.current = false;
      }
    }
  };

  // Discard and re-record cleanly (invalidates any in-flight recording/upload/revoke session)
  const handleReset = () => {
    recordingSessionRef.current += 1;
    isStartingRef.current = false;
    isStoppingRef.current = false;
    abortActiveUpload();
    abortActiveRevoke();
    clearStoredCreatedNote();
    previewPlayAttemptRef.current += 1;
    previewIntentionalPauseRef.current = true;
    stopPreviewRaf();
    releaseRecordingResources({ stopRecorder: true, clearChunks: true });
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    setAudioUrl(null);
    setAudioBlob(null);
    setRecordingTime(0);
    setDuration(0);
    durationRef.current = 0;
    setPreviewDuration(0);
    previewDurationRef.current = 0;
    setIsPlayingPreview(false);
    setPreviewProgress(0);
    setPreviewCurrentTime(0);
    setIsPreviewSeekable(false);
    setPreviewError('');
    setCopied(false);
    setNoteId('');
    setShareableUrl('');
    setRestoredFromSession(false);
    setRevokeStatus('idle');
    setRevokeError('');
    setRevokeUncertain(false);
    setUploadPhase('idle');
    setUploadProgress(null);
    setErrorMsg('');
    setLimitNotice('');
    setStatus('idle');
  };

  const syncPreviewSeekability = () => {
    const audio = previewAudioRef.current;
    if (!audio) {
      setIsPreviewSeekable(false);
      return false;
    }
    const seekable = hasUsableSeekableRange(audio);
    setIsPreviewSeekable(seekable);
    return seekable;
  };

  // Preview Playback Controls
  const togglePreviewPlay = () => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    setPreviewError('');
    if (isPlayingPreview) {
      previewPlayAttemptRef.current += 1;
      previewIntentionalPauseRef.current = true;
      stopPreviewRaf();
      audio.pause();
      setIsPlayingPreview(false);
      syncPreviewProgress();
      syncPreviewSeekability();
    } else {
      previewIntentionalPauseRef.current = false;
      const attemptId = ++previewPlayAttemptRef.current;

      if (audio.ended || previewProgress >= 100) {
        const replayStart = findValidSeekTime(audio, 0);
        if (replayStart !== null) {
          try {
            audio.currentTime = replayStart;
          } catch {
            // Ignore if browser rejects seek before metadata resolves
          }
        } else {
          try {
            audio.load();
          } catch {
            // Ignore load reset error on detached element
          }
        }
        setPreviewCurrentTime(0);
        setPreviewProgress(0);
      }

      audio.play().then(() => {
        if (
          !isMountedRef.current ||
          previewPlayAttemptRef.current !== attemptId
        ) {
          return;
        }
        setIsPlayingPreview(true);
        syncPreviewSeekability();
      }).catch((e) => {
        if (
          !isMountedRef.current ||
          previewPlayAttemptRef.current !== attemptId
        ) {
          return;
        }
        if (e?.name === 'AbortError' && previewIntentionalPauseRef.current) {
          return;
        }
        console.error('Preview playback failed:', e);
        stopPreviewRaf();
        setIsPlayingPreview(false);
        setPreviewError('Unable to play this preview recording. Please re-record and try again.');
      });
    }
  };

  // Accept browser-reported preview duration ONLY when finite and positive;
  // never overwrite the original recorded elapsed duration sent on upload.
  const handlePreviewMetadataOrDuration = () => {
    const audio = previewAudioRef.current;
    if (!audio) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      previewDurationRef.current = audio.duration;
      setPreviewDuration(audio.duration);
    }
    syncPreviewSeekability();
    syncPreviewProgress();
  };

  const handleAudioTimeUpdate = () => {
    syncPreviewSeekability();
    syncPreviewProgress();
  };

  const handlePreviewSeekabilityEvent = () => {
    syncPreviewSeekability();
  };

  const handlePreviewPlaying = () => {
    if (!isMountedRef.current) return;
    setIsPlayingPreview(true);
    syncPreviewSeekability();
    syncPreviewProgress();
  };

  const handlePreviewPause = () => {
    if (!isMountedRef.current) return;
    stopPreviewRaf();
    setIsPlayingPreview(false);
    syncPreviewSeekability();
    syncPreviewProgress();
  };

  const handleAudioEnded = () => {
    previewPlayAttemptRef.current += 1;
    previewIntentionalPauseRef.current = true;
    stopPreviewRaf();
    setIsPlayingPreview(false);
    const total = getEffectiveDuration(
      previewAudioRef.current,
      previewDurationRef.current,
      durationRef.current
    );
    if (total > 0) {
      setPreviewCurrentTime(total);
    }
    setPreviewProgress(100);
  };

  const handlePreviewError = () => {
    previewPlayAttemptRef.current += 1;
    stopPreviewRaf();
    setIsPlayingPreview(false);
    setIsPreviewSeekable(false);
    setPreviewError('Unable to play this preview recording. Please re-record and try again.');
  };

  const handleSeek = (e) => {
    const rawSeek = parseFloat(e.target.value);
    const audio = previewAudioRef.current;
    if (!audio || !Number.isFinite(rawSeek)) return;

    const total = getEffectiveDuration(audio, previewDurationRef.current, durationRef.current);
    if (total <= 0) return;

    const clampedPercent = Math.max(0, Math.min(100, rawSeek));
    const requestedTime = Math.max(0, Math.min(total, (clampedPercent / 100) * total));
    const validTarget = findValidSeekTime(audio, requestedTime);
    if (validTarget === null) {
      setIsPreviewSeekable(false);
      return;
    }

    try {
      audio.currentTime = validTarget;
      setPreviewError('');
      const actualTime =
        Number.isFinite(audio.currentTime) && audio.currentTime >= 0
          ? Math.min(audio.currentTime, total)
          : validTarget;
      setPreviewCurrentTime(actualTime);
      setPreviewProgress(Math.max(0, Math.min(100, (actualTime / total) * 100)));
    } catch {
      setIsPreviewSeekable(hasUsableSeekableRange(audio));
      setPreviewError('Seeking is not available until audio metadata finishes loading.');
    }
  };

  // Upload Audio Note to Backend via XMLHttpRequest for genuine upload progress.
  // Note: Never auto-retries POST requests and preserves recorded audio on failure.
  const handleCreateNote = () => {
    if (isUploadingRef.current || status !== 'preview') {
      return;
    }

    if (!audioBlob) {
      setErrorMsg('No audio note recorded.');
      return;
    }

    const baseMimeType = normalizeMimeType(audioBlob.type);
    const extension = Object.hasOwn(AUDIO_FORMAT_EXTENSIONS, baseMimeType)
      ? AUDIO_FORMAT_EXTENSIONS[baseMimeType]
      : null;

    if (!extension) {
      setErrorMsg(
        'Recorded audio format is not supported. Allowed formats: WebM, OGG, MP4.'
      );
      return;
    }

    // Pause preview playback and stop its animation loop before uploading
    previewPlayAttemptRef.current += 1;
    previewIntentionalPauseRef.current = true;
    stopPreviewRaf();
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
    }
    setIsPlayingPreview(false);

    const uploadId = ++uploadSessionRef.current;
    isUploadingRef.current = true;
    setErrorMsg('');
    setUploadPhase('uploading');
    setUploadProgress(null);
    setStatus('uploading');

    const formData = new FormData();
    formData.append('audio', audioBlob, `voicenote${extension}`);
    formData.append('duration', duration || recordingTime);

    const xhr = new XMLHttpRequest();
    uploadXhrRef.current = xhr;

    const isCurrentUpload = () =>
      isMountedRef.current && uploadSessionRef.current === uploadId;

    const releaseUploadGuard = () => {
      if (uploadXhrRef.current === xhr) {
        uploadXhrRef.current = null;
      }
      if (uploadSessionRef.current === uploadId) {
        isUploadingRef.current = false;
      }
    };

    const failUpload = (message) => {
      releaseUploadGuard();
      if (!isCurrentUpload()) return;
      setUploadPhase('idle');
      setUploadProgress(null);
      setErrorMsg(message);
      setStatus('preview');
    };

    xhr.open('POST', `${API_BASE}/api/notes`, true);
    xhr.withCredentials = true;
    xhr.timeout = UPLOAD_TIMEOUT_MS;

    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (!isCurrentUpload()) return;
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.max(
            0,
            Math.min(100, Math.round((event.loaded / event.total) * 100))
          );
          setUploadProgress(pct);
        } else {
          setUploadProgress(null);
        }
      };

      // Bytes finished leaving browser; still awaiting server validation & persistence
      xhr.upload.onload = () => {
        if (!isCurrentUpload()) return;
        setUploadPhase('processing');
      };
    }

    xhr.onload = () => {
      releaseUploadGuard();
      if (!isCurrentUpload()) return;

      const data = safeParseJson(xhr.responseText);

      if (xhr.status === 201) {
        if (
          data?.success === true &&
          typeof data?.id === 'string' &&
          NOTE_ID_FORMAT.test(data.id) &&
          data?.url === `/listen/${data.id}`
        ) {
          const createdDuration = Number.isFinite(durationRef.current) && durationRef.current > 0
            ? durationRef.current
            : Math.max(0, Math.min(MAX_DURATION_SECONDS, Number(recordingTime) || 0));
          writeStoredCreatedNote({ id: data.id, duration: createdDuration });
          setNoteId(data.id);
          setShareableUrl(`${window.location.origin}${data.url}`);
          setRestoredFromSession(false);
          setCopied(false);
          setRevokeStatus('idle');
          setRevokeError('');
          setRevokeUncertain(false);
          setUploadPhase('idle');
          setUploadProgress(null);
          setStatus('created');
          return;
        }

        // Unexpected/malformed 201 body: server likely created the note
        setUploadPhase('idle');
        setUploadProgress(null);
        setErrorMsg(
          `Received an unexpected confirmation from the server.${DUPLICATE_RISK_WARNING}`
        );
        setStatus('preview');
        return;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        setUploadPhase('idle');
        setUploadProgress(null);
        setErrorMsg(
          `Unexpected response status (${xhr.status}) while creating note.${DUPLICATE_RISK_WARNING}`
        );
        setStatus('preview');
        return;
      }

      let retryAfterHeader = '';
      try {
        retryAfterHeader = xhr.getResponseHeader('Retry-After') || '';
      } catch {
        retryAfterHeader = '';
      }

      setUploadPhase('idle');
      setUploadProgress(null);
      setErrorMsg(getUploadErrorMessage(xhr.status, data, retryAfterHeader));
      setStatus('preview');
    };

    xhr.onerror = () => {
      const offlineHint =
        typeof navigator !== 'undefined' && navigator.onLine === false
          ? ' You appear to be offline (connectivity status is advisory).'
          : '';
      failUpload(
        `Network error while uploading your voice note.${offlineHint}${DUPLICATE_RISK_WARNING}`
      );
    };

    xhr.ontimeout = () => {
      failUpload(
        `Upload timed out after ${UPLOAD_TIMEOUT_MS / 1000} seconds.${DUPLICATE_RISK_WARNING}`
      );
    };

    xhr.onabort = () => {
      releaseUploadGuard();
    };

    try {
      xhr.send(formData);
    } catch (err) {
      console.error('Upload failed to start:', err);
      failUpload('Unable to start the upload request. Please try again.');
    }
  };

  // Sender-initiated revocation via credentialed POST /api/notes/:id/destroy.
  // Never auto-retries and never treats 404 or ambiguous errors as confirmed deletion.
  const handleRevokeNote = async () => {
    if (
      isRevokingRef.current ||
      status !== 'created' ||
      !noteId ||
      !NOTE_ID_FORMAT.test(noteId) ||
      revokeStatus === 'revoked'
    ) {
      return;
    }

    const reqSession = ++revokeSessionRef.current;
    isRevokingRef.current = true;
    setRevokeError('');
    setRevokeUncertain(false);
    setRevokeStatus('revoking');

    const controller = new AbortController();
    revokeAbortRef.current = controller;
    let timedOut = false;

    const timeoutId = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort();
      } catch {
        // Ignore abort errors on timeout
      }
    }, REVOKE_TIMEOUT_MS);
    revokeTimeoutRef.current = timeoutId;

    const isCurrentRevoke = () =>
      isMountedRef.current && revokeSessionRef.current === reqSession;

    try {
      const response = await fetch(`${API_BASE}/api/notes/${noteId}/destroy`, {
        method: 'POST',
        credentials: 'include',
        signal: controller.signal
      });

      if (!isCurrentRevoke()) return;

      const rawText = await response.text().catch(() => '');
      if (!isCurrentRevoke()) return;

      const data = safeParseJson(rawText);

      if (response.status === 200) {
        if (data?.success === true) {
          clearStoredCreatedNote();
          setCopied(false);
          setRevokeError('');
          setRevokeUncertain(false);
          setRevokeStatus('revoked');
          return;
        }

        // Malformed/unexpected 200 body: do NOT present as confirmed deletion
        setRevokeError(
          `Received an unexpected confirmation from the server.${REVOKE_UNCERTAIN_WARNING}`
        );
        setRevokeUncertain(true);
        setRevokeStatus('error');
        return;
      }

      if (response.status === 404) {
        // 404 covers both unavailable notes and missing/invalid sender authorization
        setRevokeError(
          'This voice note could not be revoked. It may already have been played, revoked, or expired after 24 hours — or this browser may not hold valid sender authorization for it.'
        );
        setRevokeUncertain(false);
        setRevokeStatus('unavailable');
        return;
      }

      let retryAfterHeader = '';
      try {
        retryAfterHeader = response.headers.get('Retry-After') || '';
      } catch {
        retryAfterHeader = '';
      }

      const { message, uncertain } = getRevokeErrorMessage(
        response.status,
        data,
        retryAfterHeader
      );
      setRevokeError(message);
      setRevokeUncertain(uncertain);
      setRevokeStatus('error');
    } catch (err) {
      if (!isCurrentRevoke()) return;
      if (timedOut) {
        setRevokeError(
          `Revocation request timed out after ${REVOKE_TIMEOUT_MS / 1000} seconds.${REVOKE_UNCERTAIN_WARNING}`
        );
        setRevokeUncertain(true);
        setRevokeStatus('error');
        return;
      }
      if (err?.name === 'AbortError') {
        return;
      }
      const offlineHint =
        typeof navigator !== 'undefined' && navigator.onLine === false
          ? ' You appear to be offline (connectivity status is advisory).'
          : '';
      setRevokeError(
        `Network error while revoking this voice note.${offlineHint}${REVOKE_UNCERTAIN_WARNING}`
      );
      setRevokeUncertain(true);
      setRevokeStatus('error');
    } finally {
      clearTimeout(timeoutId);
      if (revokeTimeoutRef.current === timeoutId) {
        revokeTimeoutRef.current = null;
      }
      if (revokeAbortRef.current === controller) {
        revokeAbortRef.current = null;
      }
      if (revokeSessionRef.current === reqSession) {
        isRevokingRef.current = false;
      }
    }
  };

  // Copy shareable link to clipboard
  const handleCopyLink = async () => {
    if (!shareableUrl) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareableUrl);
      } else {
        // Fallback for older browsers
        const textArea = document.createElement('textarea');
        textArea.value = shareableUrl;
        document.body.appendChild(textArea);
        textArea.select();
        document.execCommand('copy');
        document.body.removeChild(textArea);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch (err) {
      console.error('Failed to copy link:', err);
    }
  };

  return (
    <div className="flex-1 flex flex-col items-center justify-center p-4 sm:p-8 max-w-xl mx-auto w-full">
      {/* Top Banner Tag */}
      <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-zinc-900 border border-zinc-800 text-xs text-zinc-300 mb-8 shadow-inner">
        <Flame className="w-3.5 h-3.5 text-rose-500 animate-pulse" />
        <span className="font-medium">One-Time Playback</span>
        <span className="text-zinc-600">•</span>
        <span className="text-zinc-400">Deleted from server after listening</span>
      </div>

      {/* Main Glass Card */}
      <div className="w-full bg-zinc-900/60 border border-zinc-800/90 rounded-3xl p-6 sm:p-8 backdrop-blur-xl shadow-2xl relative overflow-hidden">
        {/* Subtle Ambient Background Glow */}
        <div className="absolute -top-24 -left-24 w-52 h-52 bg-rose-600/10 rounded-full blur-3xl pointer-events-none"></div>
        <div className="absolute -bottom-24 -right-24 w-52 h-52 bg-amber-500/10 rounded-full blur-3xl pointer-events-none"></div>

        {errorMsg && (
          <div className="mb-6 p-4 rounded-2xl bg-rose-950/40 border border-rose-800/60 text-rose-300 text-xs sm:text-sm flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-rose-400 shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="font-semibold text-rose-200">Unable to Proceed</p>
              <p className="mt-0.5">{errorMsg}</p>
            </div>
          </div>
        )}

        {/* STATE: IDLE / STARTING */}
        {(status === 'idle' || status === 'starting') && (
          <div className="flex flex-col items-center text-center py-6">
            <div className="relative group mb-8">
              {/* Outer Glow Ring */}
              <div className="absolute -inset-4 bg-gradient-to-r from-rose-600 to-amber-600 rounded-full opacity-30 group-hover:opacity-75 blur-xl transition duration-500 group-hover:scale-105"></div>
              
              <button
                onClick={startRecording}
                disabled={status === 'starting'}
                className="relative w-28 h-28 sm:w-32 sm:h-32 rounded-full bg-gradient-to-b from-rose-500 to-rose-700 text-white flex flex-col items-center justify-center shadow-xl shadow-rose-950/70 hover:scale-105 active:scale-95 transition-all duration-200 focus:outline-none focus:ring-4 focus:ring-rose-500/40 cursor-pointer disabled:opacity-70 disabled:cursor-not-allowed disabled:hover:scale-100"
                title={status === 'starting' ? 'Preparing microphone...' : 'Tap to record voice note'}
              >
                <Mic className="w-10 h-10 sm:w-12 sm:h-12" />
                <span className="text-[11px] font-semibold tracking-wider uppercase mt-1 text-rose-100">
                  {status === 'starting' ? 'Preparing...' : 'Record'}
                </span>
              </button>
            </div>

            {status === 'starting' && (
              <div className="mb-4 flex flex-col items-center gap-2">
                <p className="text-xs text-amber-300 font-medium">
                  Preparing microphone...
                </p>
                <button
                  onClick={handleReset}
                  className="px-3.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium border border-zinc-700/60 transition-all cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            )}

            <h2 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
              Ready to record your note?
            </h2>
            <p className="text-zinc-400 text-xs sm:text-sm mt-2 max-w-sm">
              Share a temporary voice note. Once the recipient finishes listening, the server deletes its stored copy. Notes also expire automatically after 24 hours.
            </p>

            <div className="mt-8 grid grid-cols-2 gap-3 w-full max-w-sm text-left">
              <div className="p-3.5 rounded-2xl bg-zinc-950/60 border border-zinc-800/60 flex items-start gap-2.5">
                <Flame className="w-4 h-4 text-rose-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs font-semibold text-zinc-200">Single-Listen</p>
                  <p className="text-[11px] text-zinc-400">Server copy is deleted after playback finishes.</p>
                </div>
              </div>
              <div className="p-3.5 rounded-2xl bg-zinc-950/60 border border-zinc-800/60 flex items-start gap-2.5">
                <Clock className="w-4 h-4 text-amber-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs font-semibold text-zinc-200">24-Hour Expiry</p>
                  <p className="text-[11px] text-zinc-400">Unlistened notes auto-expire after 24 hrs.</p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* STATE: RECORDING / STOPPING */}
        {(status === 'recording' || status === 'stopping') && (
          <div className="flex flex-col items-center text-center py-6">
            {/* Pulsing Recording Indicator */}
            <div className="relative mb-6">
              <div className="absolute -inset-3 rounded-full bg-rose-500/20 animate-vapor-pulse"></div>
              <div className="relative w-24 h-24 rounded-full bg-rose-600 text-white flex items-center justify-center shadow-lg shadow-rose-900/60">
                <Mic className={`w-10 h-10 ${status === 'recording' ? 'animate-bounce' : ''}`} />
              </div>
            </div>

            {/* Live Audio Visualizer Bars */}
            <div className="flex items-center justify-center gap-1.5 h-14 w-full max-w-xs mb-4">
              {audioVisualBars.map((height, i) => (
                <div
                  key={i}
                  className="w-2 bg-gradient-to-t from-rose-600 via-rose-400 to-amber-400 rounded-full transition-all duration-75"
                  style={{ height: `${height}%` }}
                ></div>
              ))}
            </div>

            {/* Live Timer with 10-minute cap */}
            <div className="text-3xl sm:text-4xl font-mono font-bold text-white tracking-widest mb-1">
              {formatTime(recordingTime)}
              <span className="text-lg sm:text-xl text-zinc-500 font-medium">
                {' '}/ {formatTime(MAX_DURATION_SECONDS)}
              </span>
            </div>
            <p className="text-xs text-rose-400 font-medium flex items-center gap-1.5 mb-8">
              <span className="w-2 h-2 rounded-full bg-rose-500 animate-ping"></span>
              {status === 'stopping'
                ? 'Finalizing recording...'
                : 'Recording — Speak now'}
            </p>

            {/* Stop Button */}
            <button
              onClick={() => stopRecording(false)}
              disabled={status === 'stopping'}
              className="px-8 py-3.5 rounded-2xl bg-zinc-800 hover:bg-zinc-700 active:bg-zinc-600 text-white font-semibold flex items-center gap-2.5 shadow-xl transition-all cursor-pointer border border-zinc-700/60 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <Square className="w-4 h-4 fill-rose-500 text-rose-500" />
              <span>{status === 'stopping' ? 'Finalizing...' : 'Finish Recording'}</span>
            </button>
          </div>
        )}

        {/* STATE: PREVIEW */}
        {status === 'preview' && (
          <div className="flex flex-col items-center text-center py-4">
            <div className="w-12 h-12 rounded-2xl bg-zinc-800/80 border border-zinc-700/80 flex items-center justify-center text-rose-400 mb-4 shadow-inner">
              <Volume2 className="w-6 h-6" />
            </div>

            <h3 className="text-xl font-bold text-white tracking-tight">Review Your Voice Note</h3>
            <p className="text-zinc-400 text-xs sm:text-sm mt-1 mb-6">
              Listen to the preview or re-record before generating your secret link.
            </p>

            {limitNotice && (
              <div className="w-full mb-4 p-3 rounded-xl bg-amber-950/40 border border-amber-800/60 text-amber-200 text-xs">
                {limitNotice}
              </div>
            )}

            {previewError && (
              <div className="w-full mb-4 p-3 rounded-xl bg-rose-950/40 border border-rose-800/60 text-rose-200 text-xs">
                {previewError}
              </div>
            )}

            {/* Hidden Native Audio Element for Preview */}
            {audioUrl && (
              <audio
                ref={previewAudioRef}
                src={audioUrl}
                onLoadedMetadata={handlePreviewMetadataOrDuration}
                onDurationChange={handlePreviewMetadataOrDuration}
                onCanPlay={handlePreviewSeekabilityEvent}
                onProgress={handlePreviewSeekabilityEvent}
                onSeeked={handlePreviewSeekabilityEvent}
                onPlaying={handlePreviewPlaying}
                onPause={handlePreviewPause}
                onTimeUpdate={handleAudioTimeUpdate}
                onEnded={handleAudioEnded}
                onError={handlePreviewError}
              />
            )}

            {/* Custom Audio Preview Player Card */}
            <div className="w-full bg-zinc-950/70 border border-zinc-800/90 rounded-2xl p-4 sm:p-5 mb-6">
              <div className="flex items-center gap-4">
                <button
                  onClick={togglePreviewPlay}
                  className="w-12 h-12 rounded-xl bg-rose-600 hover:bg-rose-500 active:scale-95 text-white flex items-center justify-center shadow-lg shadow-rose-950/50 transition-all cursor-pointer shrink-0"
                  title={isPlayingPreview ? 'Pause' : 'Play'}
                >
                  {isPlayingPreview ? (
                    <Pause className="w-5 h-5 fill-white" />
                  ) : (
                    <Play className="w-5 h-5 fill-white ml-0.5" />
                  )}
                </button>

                <div className="flex-1 flex flex-col gap-1.5">
                  <div className="flex justify-between text-xs font-mono text-zinc-400">
                    <span>{formatTime(previewCurrentTime)}</span>
                    <span>{formatTime(getEffectiveDuration(null, previewDuration, duration))}</span>
                  </div>

                  <input
                    type="range"
                    min="0"
                    max="100"
                    step="0.1"
                    value={previewProgress}
                    disabled={!isPreviewSeekable}
                    onChange={handleSeek}
                    aria-label="Preview seek bar"
                    className="w-full h-2 bg-zinc-800 rounded-lg appearance-none cursor-pointer accent-rose-500 disabled:opacity-50 disabled:cursor-not-allowed"
                  />
                </div>
              </div>
              {!isPreviewSeekable && audioUrl && (
                <p className="mt-3 text-[11px] text-zinc-400 text-left leading-relaxed">
                  Seeking isn&apos;t available for this recording format; playback and upload still work.
                </p>
              )}
            </div>

            {/* Action Buttons */}
            <div className="flex items-center gap-3 w-full">
              <button
                onClick={handleReset}
                className="flex-1 py-3 px-4 rounded-xl bg-zinc-800/80 hover:bg-zinc-700/80 text-zinc-300 hover:text-white font-medium text-xs sm:text-sm flex items-center justify-center gap-2 border border-zinc-700/50 transition-all cursor-pointer"
              >
                <RotateCcw className="w-4 h-4 text-zinc-400" />
                <span>Re-record</span>
              </button>

              <button
                onClick={handleCreateNote}
                className="flex-[2] py-3 px-5 rounded-xl bg-gradient-to-r from-rose-600 to-amber-600 hover:from-rose-500 hover:to-amber-500 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-lg shadow-rose-950/50 transition-all cursor-pointer"
              >
                <Send className="w-4 h-4" />
                <span>Create Secret Link</span>
              </button>
            </div>
          </div>
        )}

        {/* STATE: UPLOADING */}
        {status === 'uploading' && (
          <div className="flex flex-col items-center text-center py-12">
            <div className="relative mb-6">
              <div className="w-16 h-16 rounded-full border-4 border-zinc-800 border-t-rose-500 animate-spin"></div>
              <Sparkles className="w-6 h-6 text-rose-400 absolute inset-0 m-auto animate-pulse" />
            </div>
            <h3 className="text-lg font-bold text-white">
              {uploadPhase === 'processing'
                ? 'Waiting for Server Confirmation...'
                : 'Uploading Voice Note'}
            </h3>
            <p className="text-zinc-400 text-xs sm:text-sm mt-1 max-w-xs">
              {uploadPhase === 'processing'
                ? 'Audio uploaded. Validating and storing your note on the server...'
                : uploadProgress !== null
                  ? `Uploading audio bytes (${uploadProgress}%)...`
                  : 'Sending audio to server...'}
            </p>
            {uploadPhase === 'uploading' && uploadProgress !== null && (
              <div className="w-full max-w-xs mt-5 h-2 bg-zinc-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-gradient-to-r from-rose-600 to-amber-500 transition-all duration-150"
                  style={{ width: `${uploadProgress}%` }}
                ></div>
              </div>
            )}
          </div>
        )}

        {/* STATE: CREATED (SUCCESS LINK & SENDER CONTROLS) */}
        {status === 'created' && (
          <div className="flex flex-col items-center text-center py-4">
            <div
              className={`w-14 h-14 rounded-2xl flex items-center justify-center mb-4 shadow-lg ${
                revokeStatus === 'revoked'
                  ? 'bg-emerald-950/60 border border-emerald-700/60 text-emerald-400 shadow-emerald-950/40'
                  : revokeStatus === 'unavailable'
                    ? 'bg-amber-950/50 border border-amber-700/60 text-amber-400 shadow-amber-950/30'
                    : 'bg-emerald-950/60 border border-emerald-700/60 text-emerald-400 shadow-emerald-950/40'
              }`}
            >
              {revokeStatus === 'unavailable' ? (
                <AlertTriangle className="w-8 h-8" />
              ) : (
                <ShieldCheck className="w-8 h-8" />
              )}
            </div>

            <h3 className="text-xl sm:text-2xl font-bold text-white tracking-tight">
              {revokeStatus === 'revoked'
                ? 'Voice Note Revoked'
                : revokeStatus === 'unavailable'
                  ? 'Note Unavailable or Unauthorized'
                  : 'Voice Note Link Ready'}
            </h3>
            <p className="text-zinc-400 text-xs sm:text-sm mt-1 mb-5 max-w-sm">
              {revokeStatus === 'revoked'
                ? 'The server confirmed revocation and removed its stored copy. Previously buffered, downloaded, or externally recorded audio cannot be erased.'
                : revokeStatus === 'unavailable'
                  ? revokeError
                  : 'Share this single-listen link. Once playback finishes, the server removes its stored copy. Notes also expire automatically after 24 hours.'}
            </p>

            {restoredFromSession && revokeStatus !== 'revoked' && (
              <div className="w-full mb-4 px-3.5 py-2.5 rounded-xl bg-zinc-950/60 border border-zinc-800/80 text-zinc-400 text-[11px] leading-relaxed text-left">
                Restored your current note for this browser tab. This only stores the non-secret note ID and duration in <span className="font-mono text-zinc-300">sessionStorage</span> — persistence after closing the tab is not guaranteed.
              </div>
            )}

            {/* Link Box with Copy Button (hidden once revocation is confirmed) */}
            {revokeStatus !== 'revoked' && (
              <div className="w-full bg-zinc-950/90 border border-zinc-800/90 rounded-2xl p-2.5 sm:p-3 mb-4 flex items-center gap-2">
                <input
                  type="text"
                  readOnly
                  value={shareableUrl}
                  aria-label="Shareable recipient link"
                  className="bg-transparent text-xs sm:text-sm text-zinc-200 font-mono flex-1 px-2.5 py-1.5 focus:outline-none select-all truncate"
                />
                <button
                  onClick={handleCopyLink}
                  className={`px-4 py-2 rounded-xl font-medium text-xs sm:text-sm flex items-center gap-1.5 shrink-0 transition-all cursor-pointer ${
                    copied
                      ? 'bg-emerald-600 text-white'
                      : 'bg-rose-600 hover:bg-rose-500 text-white shadow-md shadow-rose-950/40'
                  }`}
                >
                  {copied ? (
                    <>
                      <Check className="w-4 h-4" />
                      <span>Copied!</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4" />
                      <span>Copy Link</span>
                    </>
                  )}
                </button>
              </div>
            )}

            {/* Note Details Pill */}
            <div className="w-full bg-zinc-950/40 border border-zinc-800/50 rounded-xl p-3 mb-5 flex items-center justify-around text-xs text-zinc-400">
              <div>
                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider font-semibold">ID</span>
                <span className="font-mono text-zinc-300 font-medium">{noteId}</span>
              </div>
              <div className="h-6 w-px bg-zinc-800"></div>
              <div>
                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider font-semibold">Duration</span>
                <span className="font-mono text-zinc-300 font-medium">{formatTime(duration)}</span>
              </div>
              <div className="h-6 w-px bg-zinc-800"></div>
              <div>
                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider font-semibold">Removal</span>
                <span className="text-rose-400 font-medium flex items-center gap-1">
                  <Flame className="w-3 h-3" /> {revokeStatus === 'revoked' ? 'Revoked' : 'After Play'}
                </span>
              </div>
            </div>

            {/* Sender Controls Section */}
            {revokeStatus !== 'revoked' && revokeStatus !== 'unavailable' && (
              <div className="w-full bg-zinc-950/50 border border-zinc-800/70 rounded-2xl p-4 mb-5 text-left">
                <div className="flex items-start justify-between gap-3 mb-2">
                  <div>
                    <p className="text-xs font-semibold text-zinc-200">Sender Controls</p>
                    <p className="text-[11px] text-zinc-400 mt-0.5 leading-relaxed">
                      Sender authorization is separate from the recipient link and requires the original authorized browser. Refreshing this tab keeps these controls while <span className="font-mono text-zinc-300">sessionStorage</span> is available; starting another recording removes access to them here. Closing this tab may clear them.
                    </p>
                  </div>
                </div>

                <p className="text-[11px] text-zinc-500 mb-3 leading-relaxed">
                  Revocation blocks future authorized access to the stored note, but does not guarantee immediate interruption of an active stream and cannot erase buffered, downloaded, or externally recorded audio.
                </p>

                {revokeStatus === 'error' && revokeError && (
                  <div className="mb-3 p-3 rounded-xl bg-amber-950/40 border border-amber-800/60 text-amber-200 text-xs flex items-start gap-2.5">
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <div className="flex-1 leading-relaxed">
                      <p className="font-semibold text-amber-300">
                        {revokeUncertain ? 'Revocation Outcome Unconfirmed' : 'Unable to Revoke Note'}
                      </p>
                      <p className="mt-0.5">{revokeError}</p>
                    </div>
                  </div>
                )}

                {revokeStatus === 'idle' && (
                  <button
                    onClick={() => {
                      setRevokeError('');
                      setRevokeUncertain(false);
                      setRevokeStatus('confirming');
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-zinc-900 hover:bg-rose-950/40 text-zinc-300 hover:text-rose-200 font-medium text-xs flex items-center justify-center gap-2 border border-zinc-800 hover:border-rose-900/60 transition-all cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5 text-rose-500" />
                    <span>Revoke Voice Note</span>
                  </button>
                )}

                {revokeStatus === 'confirming' && (
                  <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-800/60">
                    <p className="text-xs text-rose-200 leading-relaxed mb-3">
                      Revoke this voice note? This stops future authorized access and requests permanent removal of the server&apos;s stored copy. Previously buffered, downloaded, or recorded audio cannot be erased.
                    </p>
                    <div className="flex items-center gap-2.5">
                      <button
                        onClick={() => setRevokeStatus('idle')}
                        className="flex-1 py-2 px-3 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-medium text-xs transition-all cursor-pointer border border-zinc-700/60"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={handleRevokeNote}
                        className="flex-1 py-2 px-3 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-md shadow-rose-950/40"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        <span>Confirm Revoke</span>
                      </button>
                    </div>
                  </div>
                )}

                {revokeStatus === 'revoking' && (
                  <button
                    disabled
                    className="w-full py-2.5 px-4 rounded-xl bg-rose-950/40 text-rose-200 font-medium text-xs flex items-center justify-center gap-2 border border-rose-900/60 opacity-80 cursor-not-allowed"
                  >
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-rose-400" />
                    <span>Revoking...</span>
                  </button>
                )}

                {revokeStatus === 'error' && (
                  <div className="flex items-center gap-2.5">
                    <button
                      onClick={() => {
                        setRevokeError('');
                        setRevokeUncertain(false);
                        setRevokeStatus('idle');
                      }}
                      className="flex-1 py-2.5 px-3 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 font-medium text-xs border border-zinc-800 transition-all cursor-pointer"
                    >
                      Dismiss
                    </button>
                    <button
                      onClick={handleRevokeNote}
                      className="flex-[2] py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer shadow-md"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Retry Revoke</span>
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Helper note for opening link */}
            {revokeStatus !== 'revoked' && (
              <p className="text-[11px] text-zinc-500 mb-4 max-w-sm leading-relaxed">
                Opening the link previews metadata only and does not claim playback — pressing <span className="text-zinc-300 font-medium">Play</span> claims the single listen.
              </p>
            )}

            {/* Navigation / Next actions */}
            <div className="flex flex-col sm:flex-row items-center gap-3 w-full">
              {revokeStatus !== 'revoked' && (
                <a
                  href={shareableUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="w-full sm:flex-1 py-3 px-4 rounded-xl bg-zinc-800/80 hover:bg-zinc-700/80 text-zinc-300 hover:text-white font-medium text-xs sm:text-sm flex items-center justify-center gap-2 border border-zinc-700/50 transition-all cursor-pointer"
                >
                  <span>Open Link in New Tab</span>
                  <ExternalLink className="w-3.5 h-3.5 text-zinc-400" />
                </a>
              )}

              <button
                onClick={handleReset}
                disabled={revokeStatus === 'revoking'}
                className="w-full sm:flex-1 py-3 px-4 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 hover:text-white font-medium text-xs sm:text-sm flex items-center justify-center gap-2 border border-zinc-800 transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Mic className="w-4 h-4 text-rose-500" />
                <span>Record Another</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Security notice footer */}
      <div className="mt-8 text-center text-xs text-zinc-500 max-w-sm flex items-center justify-center gap-1.5">
        <ShieldCheck className="w-4 h-4 text-zinc-400" />
        <span>Temporary server-side storage with single-listener playback and 24-hour expiry.</span>
      </div>
    </div>
  );
}

