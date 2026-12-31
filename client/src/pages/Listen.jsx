import React, { useState, useEffect, useRef } from 'react';
import { useParams, Link } from 'react-router-dom';
import {
  Play,
  Pause,
  Flame,
  AlertTriangle,
  Clock,
  Mic,
  ShieldAlert,
  Trash2,
  Loader2
} from 'lucide-react';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '';
const HEARTBEAT_INTERVAL_MS = 60_000;
const SEEK_STALL_TIMEOUT_MS = 6_000;
const RECOVERY_PLAY_TIMEOUT_MS = 10_000;
const PROGRESS_CHECK_INTERVAL_MS = 1_000;
const PROGRESS_STALL_TIMEOUT_MS = 5_000;
const MAX_PROGRESS_TICK_GAP_MS = 2_500;
const MIN_PROGRESS_EPSILON_SECONDS = 0.01;

const hasFiniteNativeDuration = (audioEl) =>
  Boolean(audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0);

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

const getEffectiveDuration = (audioEl, mediaDuration, serverDuration) => {
  if (audioEl && Number.isFinite(audioEl.duration) && audioEl.duration > 0) {
    return audioEl.duration;
  }
  if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
    return mediaDuration;
  }
  if (Number.isFinite(serverDuration) && serverDuration > 0) {
    return serverDuration;
  }
  return 0;
};

const formatTime = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
};

export default function Listen() {
  const { id } = useParams();

  // State: 'checking' | 'ready' | 'playing' | 'paused' | 'burned' | 'completion_error' | 'rate_limited' | 'load_error'
  const [status, setStatus] = useState('checking');
  const [errorMessage, setErrorMessage] = useState('');
  const [currentTime, setCurrentTime] = useState(0);
  // Keep server-provided duration separate from browser-reported media metadata
  const [serverDuration, setServerDuration] = useState(0);
  const [mediaDuration, setMediaDuration] = useState(0);
  const [progress, setProgress] = useState(0);
  const [isSeekable, setIsSeekable] = useState(false);
  const [seekStalled, setSeekStalled] = useState(false);
  const [isBurning, setIsBurning] = useState(false);
  const [hasClaimed, setHasClaimed] = useState(false);
  const [isClaiming, setIsClaiming] = useState(false);
  const [verifyAttempt, setVerifyAttempt] = useState(0);
  const [playbackError, setPlaybackError] = useState('');
  const [completionError, setCompletionError] = useState('');

  const audioRef = useRef(null);
  const isMountedRef = useRef(true);
  const noteSessionRef = useRef(0);
  const lastNoteIdRef = useRef(id);
  const isClaimingRef = useRef(false);
  const isResumingRef = useRef(false);
  const isCompletingRef = useRef(false);
  const completionDoneRef = useRef(false);
  const hasClaimedRef = useRef(false);
  const streamUrlRef = useRef('');
  const serverDurationRef = useRef(0);
  const mediaDurationRef = useRef(0);
  const playbackRafRef = useRef(null);
  const seekWatchdogRef = useRef(null);
  const recoveryPlayTimeoutRef = useRef(null);
  const progressStallTimerRef = useRef(null);
  const progressStallAnchorRef = useRef(null);
  const playAttemptRef = useRef(0);
  const intentionalPauseRef = useRef(false);
  // 'none' | 'required' | 'in_progress'
  const recoveryStateRef = useRef('none');
  const heartbeatTimerRef = useRef(null);
  const heartbeatInFlightRef = useRef(false);
  const heartbeatGenerationRef = useRef(0);
  const sendHeartbeatRef = useRef(null);
  const syncPlaybackProgressRef = useRef(null);
  const enterRecoveryRequiredRef = useRef(null);

  useEffect(() => {
    serverDurationRef.current = serverDuration;
  }, [serverDuration]);

  useEffect(() => {
    mediaDurationRef.current = mediaDuration;
  }, [mediaDuration]);

  const stopPlaybackRaf = () => {
    if (playbackRafRef.current !== null) {
      cancelAnimationFrame(playbackRafRef.current);
      playbackRafRef.current = null;
    }
  };

  const clearSeekWatchdog = () => {
    if (seekWatchdogRef.current !== null) {
      clearTimeout(seekWatchdogRef.current);
      seekWatchdogRef.current = null;
    }
  };

  const clearRecoveryPlayTimeout = () => {
    if (recoveryPlayTimeoutRef.current !== null) {
      clearTimeout(recoveryPlayTimeoutRef.current);
      recoveryPlayTimeoutRef.current = null;
    }
  };

  const resetProgressStallWindow = () => {
    progressStallAnchorRef.current = null;
  };

  const stopProgressMonitor = () => {
    if (progressStallTimerRef.current !== null) {
      clearInterval(progressStallTimerRef.current);
      progressStallTimerRef.current = null;
    }
    resetProgressStallWindow();
  };

  const isActivePlaybackSession = () =>
    isMountedRef.current &&
    !isCompletingRef.current &&
    !completionDoneRef.current &&
    hasClaimedRef.current &&
    Boolean(streamUrlRef.current);

  const enterRecoveryRequired = (message) => {
    // Prevent duplicate recovery transitions for the same stall
    if (recoveryStateRef.current === 'required') return;
    clearSeekWatchdog();
    clearRecoveryPlayTimeout();
    stopProgressMonitor();
    intentionalPauseRef.current = true;
    playAttemptRef.current += 1;
    recoveryStateRef.current = 'required';
    stopHeartbeat();
    stopPlaybackRaf();
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch {
        // Ignore pause errors on stalled element
      }
    }
    setSeekStalled(true);
    setIsSeekable(false);
    setPlaybackError(message);
    setStatus('paused');
  };

  const completeRecoveryIfActive = () => {
    if (recoveryStateRef.current !== 'in_progress') return;
    recoveryStateRef.current = 'none';
    clearRecoveryPlayTimeout();
    clearSeekWatchdog();
    setSeekStalled(false);
    setPlaybackError('');
    setStatus('playing');
    syncSeekability();
    syncPlaybackProgress();
  };

  const startRecoveryPlayTimeout = (sessionId, attemptId) => {
    clearRecoveryPlayTimeout();
    recoveryPlayTimeoutRef.current = setTimeout(() => {
      recoveryPlayTimeoutRef.current = null;
      if (
        !isCurrentSession(sessionId) ||
        !isActivePlaybackSession() ||
        playAttemptRef.current !== attemptId ||
        recoveryStateRef.current !== 'in_progress'
      ) {
        return;
      }
      enterRecoveryRequired(
        'Playback restart timed out. Press Play or Restart from Beginning to try again within your session.'
      );
    }, RECOVERY_PLAY_TIMEOUT_MS);
  };

  const syncSeekability = () => {
    const audio = audioRef.current;
    if (
      !audio ||
      !isActivePlaybackSession() ||
      recoveryStateRef.current === 'required'
    ) {
      setIsSeekable(false);
      return false;
    }
    const seekable = hasUsableSeekableRange(audio);
    setIsSeekable(seekable);
    return seekable;
  };

  const startSeekWatchdog = (sessionId) => {
    clearSeekWatchdog();
    seekWatchdogRef.current = setTimeout(() => {
      seekWatchdogRef.current = null;
      if (
        !isCurrentSession(sessionId) ||
        !isActivePlaybackSession() ||
        recoveryStateRef.current !== 'none'
      ) {
        return;
      }
      const audio = audioRef.current;
      if (!audio || !audio.seeking) {
        return;
      }

      // Seeking stayed stuck: pause, stop heartbeat/rAF, and lock into recovery-required state
      enterRecoveryRequired(
        'Seeking timed out for this audio stream. Press Play or Restart from Beginning to continue within your session.'
      );
    }, SEEK_STALL_TIMEOUT_MS);
  };

  const stopHeartbeat = () => {
    heartbeatGenerationRef.current += 1;
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
  };

  const stopAndClearAudio = (audioEl) => {
    if (!audioEl) return;
    try {
      audioEl.pause();
      audioEl.removeAttribute('src');
      audioEl.load();
    } catch {
      // Ignore audio teardown errors on unmounting/detached elements
    }
  };

  const isCurrentSession = (sessionId) =>
    isMountedRef.current && noteSessionRef.current === sessionId;

  const syncPlaybackProgress = () => {
    const audio = audioRef.current;
    if (!audio) return;
    const total = getEffectiveDuration(
      audio,
      mediaDurationRef.current,
      serverDurationRef.current
    );
    const rawCur =
      Number.isFinite(audio.currentTime) && audio.currentTime >= 0
        ? audio.currentTime
        : 0;
    const clampedCur = total > 0 ? Math.min(rawCur, total) : rawCur;
    const nextProgress =
      total > 0 ? Math.max(0, Math.min(100, (clampedCur / total) * 100)) : 0;
    setCurrentTime(clampedCur);
    setProgress(nextProgress);
  };

  const sendHeartbeat = async (expectedSessionId = noteSessionRef.current) => {
    if (
      !isCurrentSession(expectedSessionId) ||
      isCompletingRef.current ||
      completionDoneRef.current ||
      heartbeatInFlightRef.current
    ) {
      return 'skipped';
    }

    const generation = heartbeatGenerationRef.current;
    heartbeatInFlightRef.current = true;

    try {
      const res = await fetch(`${API_BASE}/api/notes/${id}/heartbeat`, {
        method: 'POST',
        credentials: 'include'
      });

      // Ignore stale responses if stopped, paused, completed, route changed, or unmounted
      if (
        !isCurrentSession(expectedSessionId) ||
        generation !== heartbeatGenerationRef.current ||
        isCompletingRef.current ||
        completionDoneRef.current
      ) {
        return 'skipped';
      }

      if (res.status === 404 || res.status === 400) {
        const data = await res.json().catch(() => ({}));
        stopHeartbeat();
        stopPlaybackRaf();
        stopProgressMonitor();
        clearSeekWatchdog();
        clearRecoveryPlayTimeout();
        playAttemptRef.current += 1;
        intentionalPauseRef.current = true;
        recoveryStateRef.current = 'none';
        hasClaimedRef.current = false;
        streamUrlRef.current = '';
        stopAndClearAudio(audioRef.current);
        setHasClaimed(false);
        setIsSeekable(false);
        setSeekStalled(false);
        setErrorMessage(data.error || 'Voice note unavailable');
        setStatus('burned');
        return 'unavailable';
      }

      if (!res.ok) {
        // Transient server error / 429: keep local playback active and retry next tick
        return 'error';
      }

      return 'ok';
    } catch {
      // Transient network error: retry on next scheduled heartbeat
      return 'error';
    } finally {
      if (noteSessionRef.current === expectedSessionId) {
        heartbeatInFlightRef.current = false;
      }
    }
  };

  // Sync latest helper closures outside render for interval/rAF effects
  useEffect(() => {
    syncPlaybackProgressRef.current = syncPlaybackProgress;
    sendHeartbeatRef.current = sendHeartbeat;
    enterRecoveryRequiredRef.current = enterRecoveryRequired;
  });

  // Step 1: Reset state on route change (:id) and fetch read-only note metadata (never claims playback)
  useEffect(() => {
    isMountedRef.current = true;
    const sessionId = ++noteSessionRef.current;
    const audioElAtSetup = audioRef.current;
    const isRouteChange = lastNoteIdRef.current !== id;
    lastNoteIdRef.current = id;

    // Clear all guards/state from any previous note on route change
    isClaimingRef.current = false;
    isResumingRef.current = false;
    isCompletingRef.current = false;
    completionDoneRef.current = false;
    heartbeatInFlightRef.current = false;
    playAttemptRef.current += 1;
    intentionalPauseRef.current = true;
    recoveryStateRef.current = 'none';
    hasClaimedRef.current = false;
    streamUrlRef.current = '';
    clearSeekWatchdog();
    clearRecoveryPlayTimeout();
    stopProgressMonitor();
    stopHeartbeat();
    stopPlaybackRaf();

    if (isRouteChange) {
      serverDurationRef.current = 0;
      mediaDurationRef.current = 0;
      setStatus('checking');
      setErrorMessage('');
      setCurrentTime(0);
      setServerDuration(0);
      setMediaDuration(0);
      setProgress(0);
      setIsSeekable(false);
      setSeekStalled(false);
      setIsBurning(false);
      setHasClaimed(false);
      setIsClaiming(false);
      setPlaybackError('');
      setCompletionError('');
    }

    const verifyNote = async () => {
      try {
        const response = await fetch(`${API_BASE}/api/notes/${id}`);
        const data = await response.json().catch(() => ({}));

        if (!isCurrentSession(sessionId)) return;

        if (response.status === 429) {
          setErrorMessage(
            data.error || 'Too many requests. Please wait a moment and try again.'
          );
          setStatus('rate_limited');
          return;
        }

        if (response.status === 404 || response.status === 400) {
          setErrorMessage(data.error || 'Voice note unavailable');
          setStatus('burned');
          return;
        }

        if (!response.ok) {
          setErrorMessage(
            data.error || 'Unable to reach the server right now. Please try again.'
          );
          setStatus('load_error');
          return;
        }

        const fetchedDuration = Number(data.note?.duration);
        const safeDuration =
          Number.isFinite(fetchedDuration) && fetchedDuration > 0
            ? fetchedDuration
            : 0;
        serverDurationRef.current = safeDuration;
        mediaDurationRef.current = 0;
        setServerDuration(safeDuration);
        setMediaDuration(0);
        setCurrentTime(0);
        setProgress(0);
        setErrorMessage('');
        setStatus('ready');
      } catch (err) {
        if (!isCurrentSession(sessionId)) return;
        console.error('Failed to verify note:', err);
        setErrorMessage(
          'Network error while checking this voice note. Please check your connection and try again.'
        );
        setStatus('load_error');
      }
    };

    verifyNote();

    return () => {
      isMountedRef.current = false;
      noteSessionRef.current += 1;
      playAttemptRef.current += 1;
      intentionalPauseRef.current = true;
      recoveryStateRef.current = 'none';
      isClaimingRef.current = false;
      isResumingRef.current = false;
      isCompletingRef.current = false;
      heartbeatInFlightRef.current = false;
      clearSeekWatchdog();
      clearRecoveryPlayTimeout();
      stopProgressMonitor();
      stopHeartbeat();
      stopPlaybackRaf();
      if (audioElAtSetup) {
        stopAndClearAudio(audioElAtSetup);
      }
    };
  }, [id, verifyAttempt]);

  // Keep the 5-minute lease alive during active playback (including brief normal buffering).
  // Never run heartbeat while locked in stalled-seek recovery ('required').
  useEffect(() => {
    if (
      !hasClaimed ||
      status !== 'playing' ||
      recoveryStateRef.current === 'required' ||
      isCompletingRef.current ||
      completionDoneRef.current
    ) {
      stopHeartbeat();
      return undefined;
    }

    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }

    const sessionId = noteSessionRef.current;
    const activeGeneration = heartbeatGenerationRef.current;
    heartbeatTimerRef.current = setInterval(() => {
      if (
        !isCurrentSession(sessionId) ||
        activeGeneration !== heartbeatGenerationRef.current ||
        isCompletingRef.current ||
        completionDoneRef.current
      ) {
        stopHeartbeat();
        return;
      }
      if (sendHeartbeatRef.current) {
        sendHeartbeatRef.current(sessionId);
      }
    }, HEARTBEAT_INTERVAL_MS);

    return () => {
      stopHeartbeat();
    };
  }, [hasClaimed, status, id]);

  // Smooth requestAnimationFrame progress updates while playing (never triggers completion itself)
  useEffect(() => {
    stopPlaybackRaf();
    if (!hasClaimed || status !== 'playing') {
      return undefined;
    }

    const sessionId = noteSessionRef.current;
    const tick = () => {
      if (!isCurrentSession(sessionId)) {
        playbackRafRef.current = null;
        return;
      }
      const audio = audioRef.current;
      if (!audio || audio.paused || audio.ended) {
        playbackRafRef.current = null;
        return;
      }
      if (syncPlaybackProgressRef.current) {
        syncPlaybackProgressRef.current();
      }
      playbackRafRef.current = requestAnimationFrame(tick);
    };

    playbackRafRef.current = requestAnimationFrame(tick);
    return () => {
      stopPlaybackRaf();
    };
  }, [hasClaimed, status, id]);

  // Monitor actual playback progress while visible and ready (readyState >= 3).
  // Uses monotonic elapsed time and resets on timer gaps, visibility changes,
  // buffering, seeking, pause, completion, route change, error, and unmount.
  useEffect(() => {
    stopProgressMonitor();
    if (
      !hasClaimed ||
      status !== 'playing' ||
      recoveryStateRef.current !== 'none' ||
      isCompletingRef.current ||
      completionDoneRef.current
    ) {
      return undefined;
    }

    const sessionId = noteSessionRef.current;

    const handleVisibilityChange = () => {
      resetProgressStallWindow();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    progressStallTimerRef.current = setInterval(() => {
      if (
        !isCurrentSession(sessionId) ||
        !isActivePlaybackSession() ||
        recoveryStateRef.current !== 'none'
      ) {
        stopProgressMonitor();
        return;
      }

      const audio = audioRef.current;
      if (
        !audio ||
        document.visibilityState !== 'visible' ||
        audio.paused ||
        audio.seeking ||
        audio.ended ||
        audio.readyState < 3
      ) {
        resetProgressStallWindow();
        return;
      }

      const nowMs = performance.now();
      const curTime =
        Number.isFinite(audio.currentTime) && audio.currentTime >= 0
          ? audio.currentTime
          : 0;
      const anchor = progressStallAnchorRef.current;

      if (!anchor) {
        progressStallAnchorRef.current = {
          time: curTime,
          atMs: nowMs,
          lastTickMs: nowMs
        };
        return;
      }

      // Guard against throttled/delayed timer callbacks causing false stall detections
      if (nowMs - anchor.lastTickMs > MAX_PROGRESS_TICK_GAP_MS) {
        progressStallAnchorRef.current = {
          time: curTime,
          atMs: nowMs,
          lastTickMs: nowMs
        };
        return;
      }

      if (Math.abs(curTime - anchor.time) >= MIN_PROGRESS_EPSILON_SECONDS) {
        progressStallAnchorRef.current = {
          time: curTime,
          atMs: nowMs,
          lastTickMs: nowMs
        };
        return;
      }

      anchor.lastTickMs = nowMs;
      if (nowMs - anchor.atMs >= PROGRESS_STALL_TIMEOUT_MS) {
        enterRecoveryRequiredRef.current?.(
          'Playback appears to have stalled. Press Play or Restart from Beginning to restart from the beginning within your session.'
        );
      }
    }, PROGRESS_CHECK_INTERVAL_MS);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      stopProgressMonitor();
    };
  }, [hasClaimed, status, id]);

  // Step 2: Complete claimed playback session via credentialed POST /complete
  const completePlayback = async () => {
    if (isCompletingRef.current || completionDoneRef.current) return;
    const sessionId = noteSessionRef.current;
    isCompletingRef.current = true;
    playAttemptRef.current += 1;
    intentionalPauseRef.current = true;
    recoveryStateRef.current = 'none';
    clearSeekWatchdog();
    clearRecoveryPlayTimeout();
    stopProgressMonitor();
    stopHeartbeat();
    stopPlaybackRaf();
    setIsBurning(true);
    setIsSeekable(false);
    setSeekStalled(false);
    setCompletionError('');

    // Immediately disable local playback so audio cannot be replayed while completing
    streamUrlRef.current = '';
    stopAndClearAudio(audioRef.current);

    try {
      const response = await fetch(`${API_BASE}/api/notes/${id}/complete`, {
        method: 'POST',
        credentials: 'include'
      });
      const data = await response.json().catch(() => ({}));

      if (!isCurrentSession(sessionId)) return;

      if (response.ok) {
        completionDoneRef.current = true;
        hasClaimedRef.current = false;
        setHasClaimed(false);
        setStatus('burned');
        return;
      }

      if (response.status === 404 || response.status === 400) {
        completionDoneRef.current = true;
        hasClaimedRef.current = false;
        setHasClaimed(false);
        setErrorMessage(data.error || 'Voice note unavailable');
        setStatus('burned');
        return;
      }

      // Server cleanup failure (e.g. 500/429): do NOT claim destruction succeeded
      setCompletionError(
        data.error || 'The note was ended, but server cleanup failed. Please retry cleanup.'
      );
      setStatus('completion_error');
    } catch (err) {
      if (!isCurrentSession(sessionId)) return;
      console.error('Failed to complete note on server:', err);
      setCompletionError(
        'Network error while finalizing this note. Local playback has been disabled; please retry cleanup.'
      );
      setStatus('completion_error');
    } finally {
      if (noteSessionRef.current === sessionId) {
        isCompletingRef.current = false;
        setIsBurning(false);
      }
    }
  };

  // Step 3: Claim explicitly on first Play click, then reuse claimed stream for pause/resume/seek
  const handlePlayPause = async () => {
    if (isCompletingRef.current || completionDoneRef.current) return;
    const audio = audioRef.current;
    if (!audio) return;
    const sessionId = noteSessionRef.current;

    if (!hasClaimedRef.current) {
      if (isClaimingRef.current) return;
      isClaimingRef.current = true;
      setIsClaiming(true);
      setPlaybackError('');

      try {
        const claimRes = await fetch(`${API_BASE}/api/notes/${id}/claim`, {
          method: 'POST',
          credentials: 'include'
        });
        const claimData = await claimRes.json().catch(() => ({}));

        if (!isCurrentSession(sessionId)) return;

        if (!claimRes.ok) {
          if (claimRes.status === 404 || claimRes.status === 400) {
            setErrorMessage(claimData.error || 'Voice note unavailable');
            setStatus('burned');
            return;
          }
          // Retryable claim failure (e.g. 429, 500, 503): keep note ready for safe retry
          setPlaybackError(
            claimData.error || 'Unable to start playback right now. Please try again.'
          );
          return;
        }

        const claimedDuration = Number(claimData.note?.duration);
        if (Number.isFinite(claimedDuration) && claimedDuration > 0) {
          serverDurationRef.current = claimedDuration;
          setServerDuration(claimedDuration);
        }

        const nextStreamUrl = `${API_BASE}/api/notes/${id}/stream`;
        hasClaimedRef.current = true;
        streamUrlRef.current = nextStreamUrl;
        recoveryStateRef.current = 'none';
        intentionalPauseRef.current = false;
        const attemptId = ++playAttemptRef.current;
        audio.src = nextStreamUrl;
        setHasClaimed(true);
        setIsSeekable(false);
        setSeekStalled(false);

        try {
          await audio.play();
          if (
            isCurrentSession(sessionId) &&
            playAttemptRef.current === attemptId &&
            !isCompletingRef.current &&
            !completionDoneRef.current
          ) {
            setStatus('playing');
            syncSeekability();
          }
        } catch (playError) {
          if (
            !isCurrentSession(sessionId) ||
            playAttemptRef.current !== attemptId ||
            isCompletingRef.current ||
            completionDoneRef.current
          ) {
            return;
          }
          if (playError?.name === 'AbortError' && intentionalPauseRef.current) {
            return;
          }
          console.error('Audio play error:', playError);
          setPlaybackError('Playback could not start. Press Play to retry.');
          setStatus('paused');
        }
      } catch (err) {
        if (!isCurrentSession(sessionId)) return;
        console.error('Failed to claim note:', err);
        setPlaybackError(
          'Network error while starting playback. Press Play to retry safely.'
        );
      } finally {
        if (noteSessionRef.current === sessionId) {
          isClaimingRef.current = false;
          setIsClaiming(false);
        }
      }
      return;
    }

    const needsRecovery = recoveryStateRef.current === 'required' || seekStalled;
    if (audio.paused || needsRecovery) {
      if (isResumingRef.current) return;
      isResumingRef.current = true;
      setPlaybackError('');
      try {
        // Validate and renew the EXISTING session immediately when resuming/restarting
        // (never creates a new claim or revives an expired lease)
        const hbResult = await sendHeartbeat(sessionId);
        if (
          !isCurrentSession(sessionId) ||
          hbResult === 'unavailable' ||
          isCompletingRef.current ||
          completionDoneRef.current
        ) {
          return;
        }

        if (needsRecovery) {
          if (hbResult !== 'ok' || !streamUrlRef.current) {
            enterRecoveryRequired(
              'Unable to verify your playback session right now. Press Play or Restart from Beginning to try again.'
            );
            return;
          }

          clearSeekWatchdog();
          clearRecoveryPlayTimeout();
          stopPlaybackRaf();
          recoveryStateRef.current = 'in_progress';

          // Full media pipeline reset so Chromium discards the stalled demuxer state
          try {
            audio.pause();
            audio.removeAttribute('src');
            audio.load();
            audio.src = streamUrlRef.current;
            audio.load();
          } catch {
            enterRecoveryRequired(
              'Unable to reload this audio stream. Press Play or Restart from Beginning to try again.'
            );
            return;
          }

          mediaDurationRef.current = 0;
          setMediaDuration(0);
          setCurrentTime(0);
          setProgress(0);
          setIsSeekable(false);
        }

        intentionalPauseRef.current = false;
        const attemptId = ++playAttemptRef.current;
        if (needsRecovery) {
          startRecoveryPlayTimeout(sessionId, attemptId);
        }

        try {
          await audio.play();
          if (
            !isCurrentSession(sessionId) ||
            playAttemptRef.current !== attemptId ||
            isCompletingRef.current ||
            completionDoneRef.current
          ) {
            return;
          }
          if (needsRecovery) {
            completeRecoveryIfActive();
          } else {
            setStatus('playing');
            syncSeekability();
          }
        } catch (e) {
          if (
            !isCurrentSession(sessionId) ||
            playAttemptRef.current !== attemptId ||
            isCompletingRef.current ||
            completionDoneRef.current
          ) {
            return;
          }
          if (e?.name === 'AbortError' && intentionalPauseRef.current) {
            return;
          }
          console.error('Audio play error:', e);
          if (needsRecovery || recoveryStateRef.current === 'in_progress') {
            enterRecoveryRequired(
              'Unable to restart playback right now. Press Play or Restart from Beginning to try again.'
            );
          } else {
            setPlaybackError('Playback could not resume. Please try again.');
            setStatus('paused');
          }
        }
      } finally {
        if (noteSessionRef.current === sessionId) {
          isResumingRef.current = false;
        }
      }
    } else {
      isResumingRef.current = false;
      playAttemptRef.current += 1;
      intentionalPauseRef.current = true;
      clearSeekWatchdog();
      clearRecoveryPlayTimeout();
      stopProgressMonitor();
      stopHeartbeat();
      stopPlaybackRaf();
      audio.pause();
      syncPlaybackProgress();
      syncSeekability();
      setStatus('paused');
    }
  };

  // Explicit recovery button after a stalled seek (reuses existing authorized session only)
  const handleRestartStream = async () => {
    if (!hasClaimedRef.current || isCompletingRef.current || completionDoneRef.current) {
      return;
    }
    recoveryStateRef.current = 'required';
    await handlePlayPause();
  };

  // Accept browser-reported media duration ONLY when finite and positive;
  // never overwrite valid server-provided duration with Infinity or NaN.
  const handleMediaDurationUpdate = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current === 'required') return;
    const audio = audioRef.current;
    if (!audio) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      mediaDurationRef.current = audio.duration;
      setMediaDuration(audio.duration);
    }
    if (recoveryStateRef.current === 'none') {
      syncSeekability();
    }
    syncPlaybackProgress();
  };

  const handleSeekabilityEvent = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') return;
    syncSeekability();
    const audio = audioRef.current;
    if (audio && !audio.seeking) {
      clearSeekWatchdog();
    }
  };

  const handleMediaSeeking = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') return;
    resetProgressStallWindow();
    startSeekWatchdog(noteSessionRef.current);
  };

  const handleMediaSeeked = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') return;
    clearSeekWatchdog();
    resetProgressStallWindow();
    setSeekStalled(false);
    syncSeekability();
    syncPlaybackProgress();
  };

  const handleMediaBuffering = () => {
    if (!isActivePlaybackSession()) return;
    resetProgressStallWindow();
  };

  const handleMediaPlaying = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current === 'required') return;
    if (recoveryStateRef.current === 'in_progress') {
      completeRecoveryIfActive();
      return;
    }
    clearSeekWatchdog();
    resetProgressStallWindow();
    setSeekStalled(false);
    setStatus('playing');
    syncSeekability();
    syncPlaybackProgress();
  };

  const handleMediaPause = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') return;
    const audio = audioRef.current;
    if (audio && audio.ended) return;
    clearSeekWatchdog();
    stopProgressMonitor();
    stopHeartbeat();
    stopPlaybackRaf();
    setStatus('paused');
    syncSeekability();
    syncPlaybackProgress();
  };

  const handleAudioError = () => {
    // Ignore errors triggered during completion teardown, unmount, or before claiming
    if (!isActivePlaybackSession()) {
      return;
    }
    if (recoveryStateRef.current === 'in_progress' || recoveryStateRef.current === 'required') {
      enterRecoveryRequired(
        'Unable to restart playback right now. Press Play or Restart from Beginning to try again.'
      );
      return;
    }
    clearSeekWatchdog();
    clearRecoveryPlayTimeout();
    stopProgressMonitor();
    playAttemptRef.current += 1;
    intentionalPauseRef.current = true;
    stopHeartbeat();
    stopPlaybackRaf();
    if (audioRef.current) {
      audioRef.current.pause();
    }
    setIsSeekable(false);
    setPlaybackError('Playback was interrupted or temporarily unavailable. Please try resuming.');
    setStatus('paused');
  };

  const handleTimeUpdate = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') return;
    syncSeekability();
    syncPlaybackProgress();
  };

  // Completion is strictly triggered by the real audio ended event or manual Burn Note Now
  const handleAudioEnded = () => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') {
      return;
    }
    clearSeekWatchdog();
    clearRecoveryPlayTimeout();
    stopProgressMonitor();
    stopPlaybackRaf();
    const total = getEffectiveDuration(
      audioRef.current,
      mediaDurationRef.current,
      serverDurationRef.current
    );
    if (total > 0) {
      setCurrentTime(total);
    }
    setProgress(100);
    completePlayback();
  };

  const handleSeek = (e) => {
    if (!isActivePlaybackSession() || recoveryStateRef.current !== 'none') {
      return;
    }
    const rawSeek = parseFloat(e.target.value);
    const audio = audioRef.current;
    if (!audio || !Number.isFinite(rawSeek)) return;

    const total = getEffectiveDuration(
      audio,
      mediaDurationRef.current,
      serverDurationRef.current
    );
    if (total <= 0) return;

    const clampedPercent = Math.max(0, Math.min(100, rawSeek));
    const requestedTime = Math.max(0, Math.min(total, (clampedPercent / 100) * total));
    const validTarget = findValidSeekTime(audio, requestedTime);
    if (validTarget === null) {
      setIsSeekable(false);
      return;
    }

    try {
      startSeekWatchdog(noteSessionRef.current);
      audio.currentTime = validTarget;
      setSeekStalled(false);
      setPlaybackError('');
      const actualTime =
        Number.isFinite(audio.currentTime) && audio.currentTime >= 0
          ? Math.min(audio.currentTime, total)
          : validTarget;
      setCurrentTime(actualTime);
      setProgress(Math.max(0, Math.min(100, (actualTime / total) * 100)));
      if (!audio.seeking) {
        clearSeekWatchdog();
      }
    } catch {
      clearSeekWatchdog();
      setIsSeekable(hasUsableSeekableRange(audio));
      setPlaybackError('Seeking is not available until audio metadata finishes loading.');
    }
  };

  const displayDuration = getEffectiveDuration(null, mediaDuration, serverDuration);

  return (
    <div className="flex-1 flex flex-col items-center justify-center p-4 sm:p-8 max-w-xl mx-auto w-full">
      {/* CHECKING / LOADING STATE */}
      {status === 'checking' && (
        <div className="w-full bg-zinc-900/60 border border-zinc-800/90 rounded-3xl p-10 backdrop-blur-xl text-center flex flex-col items-center justify-center">
          <Loader2 className="w-10 h-10 text-rose-500 animate-spin mb-4" />
          <h3 className="text-lg font-semibold text-white">Verifying voice capsule...</h3>
          <p className="text-zinc-400 text-xs sm:text-sm mt-1">
            Checking status with VaporMic vault...
          </p>
        </div>
      )}

      {/* RETRYABLE NETWORK / SERVER LOAD ERROR STATE */}
      {status === 'load_error' && (
        <div className="w-full bg-zinc-900/60 border border-amber-800/70 rounded-3xl p-8 sm:p-10 backdrop-blur-xl text-center flex flex-col items-center relative overflow-hidden shadow-2xl">
          <div className="relative mb-6">
            <div className="w-20 h-20 rounded-2xl bg-zinc-950/80 border border-amber-700/60 flex items-center justify-center text-amber-400 shadow-xl">
              <AlertTriangle className="w-10 h-10" />
            </div>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Unable to Load Note
          </h2>

          <p className="text-zinc-300 text-xs sm:text-sm mt-3 max-w-md leading-relaxed">
            {errorMessage || 'A temporary error occurred while checking this voice note. Please try again.'}
          </p>

          <div className="mt-8 pt-6 border-t border-zinc-800/80 w-full flex flex-col sm:flex-row items-center justify-center gap-3">
            <button
              onClick={() => {
                setStatus('checking');
                setVerifyAttempt((prev) => prev + 1);
              }}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer"
            >
              <span>Try Again</span>
            </button>
          </div>
        </div>
      )}

      {/* RATE LIMITED STATE (retryable; never falsely labeled unavailable) */}
      {status === 'rate_limited' && (
        <div className="w-full bg-zinc-900/60 border border-amber-800/70 rounded-3xl p-8 sm:p-10 backdrop-blur-xl text-center flex flex-col items-center relative overflow-hidden shadow-2xl">
          <div className="relative mb-6">
            <div className="w-20 h-20 rounded-2xl bg-zinc-950/80 border border-amber-700/60 flex items-center justify-center text-amber-400 shadow-xl">
              <AlertTriangle className="w-10 h-10" />
            </div>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Too Many Requests
          </h2>

          <p className="text-zinc-300 text-xs sm:text-sm mt-3 max-w-md leading-relaxed">
            {errorMessage || 'Too many requests. Please wait a moment and try again.'}
          </p>

          <div className="mt-8 pt-6 border-t border-zinc-800/80 w-full flex flex-col sm:flex-row items-center justify-center gap-3">
            <button
              onClick={() => {
                setStatus('checking');
                setVerifyAttempt((prev) => prev + 1);
              }}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer"
            >
              <span>Try Again</span>
            </button>
          </div>
        </div>
      )}

      {/* UNAVAILABLE STATE (neutral messaging; never reveals claim ownership) */}
      {status === 'burned' && (
        <div className="w-full bg-zinc-900/60 border border-zinc-800/90 rounded-3xl p-8 sm:p-10 backdrop-blur-xl text-center flex flex-col items-center relative overflow-hidden shadow-2xl">
          <div className="absolute -top-20 -left-20 w-44 h-44 bg-rose-900/20 rounded-full blur-3xl pointer-events-none"></div>

          <div className="relative mb-6">
            <div className="w-20 h-20 rounded-2xl bg-zinc-950/80 border border-rose-900/50 flex items-center justify-center text-rose-500 shadow-xl shadow-rose-950/60">
              <Flame className="w-10 h-10 animate-pulse" />
            </div>
          </div>

          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-rose-950/40 border border-rose-800/50 text-rose-400 text-xs font-semibold uppercase tracking-wider mb-3">
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Unavailable</span>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Voice Note Unavailable
          </h2>

          <p className="text-zinc-400 text-xs sm:text-sm mt-3 max-w-md leading-relaxed">
            This voice note is no longer available. It may already have been claimed, played, revoked by the sender, or expired after 24 hours. Copies already buffered or saved by a device cannot be erased.
          </p>

          <div className="mt-8 pt-6 border-t border-zinc-800/80 w-full flex flex-col sm:flex-row items-center justify-center gap-3">
            <Link
              to="/"
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-gradient-to-r from-rose-600 to-amber-600 hover:from-rose-500 hover:to-amber-500 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-lg shadow-rose-950/40 transition-all cursor-pointer"
            >
              <Mic className="w-4 h-4" />
              <span>Record a New Voice Note</span>
            </Link>
          </div>
        </div>
      )}

      {/* COMPLETION / CLEANUP ERROR STATE (local playback disabled, retry offered) */}
      {status === 'completion_error' && (
        <div className="w-full bg-zinc-900/60 border border-amber-800/70 rounded-3xl p-8 sm:p-10 backdrop-blur-xl text-center flex flex-col items-center relative overflow-hidden shadow-2xl">
          <div className="relative mb-6">
            <div className="w-20 h-20 rounded-2xl bg-zinc-950/80 border border-amber-700/60 flex items-center justify-center text-amber-400 shadow-xl">
              <AlertTriangle className="w-10 h-10" />
            </div>
          </div>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
            Cleanup Pending
          </h2>

          <p className="text-zinc-300 text-xs sm:text-sm mt-3 max-w-md leading-relaxed">
            {completionError}
          </p>

          <div className="mt-8 pt-6 border-t border-zinc-800/80 w-full flex flex-col sm:flex-row items-center justify-center gap-3">
            <button
              onClick={completePlayback}
              disabled={isBurning}
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-lg transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              <Trash2 className="w-4 h-4" />
              <span>{isBurning ? 'Retrying Cleanup...' : 'Retry Cleanup'}</span>
            </button>

            <Link
              to="/"
              className="w-full sm:w-auto px-6 py-3 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-200 font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 border border-zinc-800 transition-all cursor-pointer"
            >
              <Mic className="w-4 h-4" />
              <span>Record New Note</span>
            </Link>
          </div>
        </div>
      )}

      {/* READY / PLAYING / PAUSED STATE */}
      {(status === 'ready' || status === 'playing' || status === 'paused') && (
        <div className="w-full bg-zinc-900/60 border border-zinc-800/90 rounded-3xl p-6 sm:p-8 backdrop-blur-xl shadow-2xl relative overflow-hidden">
          <div className="absolute -top-24 -right-24 w-52 h-52 bg-rose-600/10 rounded-full blur-3xl pointer-events-none"></div>

          {/* Single-Listener Notice */}
          <div className="mb-6 p-4 rounded-2xl bg-amber-950/30 border border-amber-800/50 text-amber-200/90 text-xs flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold text-amber-300">Single-Listener Notice</p>
              <p className="mt-0.5 text-amber-300/80 leading-relaxed">
                Only one listener can claim this voice note. Once playback finishes, the note becomes unavailable and the server removes its stored copy. Previously saved device copies cannot be erased.
              </p>
            </div>
          </div>

          {/* Audio Element: keyed by note id so route changes never reuse stale media state */}
          <audio
            key={id}
            ref={audioRef}
            crossOrigin="use-credentials"
            onLoadedMetadata={handleMediaDurationUpdate}
            onDurationChange={handleMediaDurationUpdate}
            onCanPlay={handleSeekabilityEvent}
            onProgress={handleSeekabilityEvent}
            onSeeking={handleMediaSeeking}
            onSeeked={handleMediaSeeked}
            onWaiting={handleMediaBuffering}
            onStalled={handleMediaBuffering}
            onPlaying={handleMediaPlaying}
            onPause={handleMediaPause}
            onTimeUpdate={handleTimeUpdate}
            onEnded={handleAudioEnded}
            onError={handleAudioError}
            controlsList="nodownload"
            preload="none"
          />

          {playbackError && (
            <div className="mb-4 p-3 rounded-2xl bg-rose-950/40 border border-rose-800/60 text-rose-300 text-xs flex items-start gap-2.5">
              <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <span>{playbackError}</span>
            </div>
          )}

          {/* Note Info Header */}
          <div className="flex items-center justify-between mb-6 pb-4 border-b border-zinc-800/80">
            <div className="flex items-center gap-2 text-xs text-zinc-400">
              <Clock className="w-4 h-4 text-zinc-500" />
              <span>Note ID: <span className="font-mono text-zinc-300">{id}</span></span>
            </div>
            <div className="flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-rose-950/40 border border-rose-800/50 text-[11px] font-semibold text-rose-400">
              <Flame className="w-3 h-3 text-rose-500" />
              <span>Live Capsule</span>
            </div>
          </div>

          {/* Player Visualizer & Time Display */}
          <div className="flex flex-col items-center my-6">
            <div className="flex items-center justify-center gap-1.5 h-16 w-full max-w-xs mb-6">
              {[30, 45, 65, 85, 50, 75, 40, 60, 90, 45, 30, 55, 70, 40].map((h, i) => (
                <div
                  key={i}
                  className={`w-1.5 rounded-full transition-all duration-200 ${
                    status === 'playing'
                      ? 'bg-gradient-to-t from-rose-500 to-amber-400 animate-pulse'
                      : 'bg-zinc-700'
                  }`}
                  style={{
                    height: status === 'playing' ? `${Math.max(15, (h * (progress + 20)) % 100)}%` : `${h * 0.4}%`
                  }}
                ></div>
              ))}
            </div>

            <div className="text-4xl font-mono font-bold text-white tracking-widest mb-1">
              {formatTime(currentTime)}
            </div>
            <p className="text-xs text-zinc-400 font-mono">
              of {formatTime(displayDuration)}
            </p>
          </div>

          {/* Custom Player Scrubber Bar */}
          <div className="w-full bg-zinc-950/70 border border-zinc-800/90 rounded-2xl p-4 sm:p-5 mb-6">
            <div className="flex items-center gap-4">
              <button
                onClick={handlePlayPause}
                disabled={isClaiming || isBurning}
                className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-rose-600 to-rose-500 hover:from-rose-500 hover:to-rose-400 active:scale-95 text-white flex items-center justify-center shadow-lg shadow-rose-950/60 transition-all cursor-pointer shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
                title={isClaiming ? 'Starting playback...' : status === 'playing' ? 'Pause Note' : 'Play Note'}
              >
                {isClaiming ? (
                  <Loader2 className="w-6 h-6 animate-spin" />
                ) : status === 'playing' ? (
                  <Pause className="w-6 h-6 fill-white" />
                ) : (
                  <Play className="w-6 h-6 fill-white ml-0.5" />
                )}
              </button>

              <div className="flex-1 flex flex-col gap-1.5">
                <div className="flex justify-between text-xs font-mono text-zinc-400">
                  <span className="text-rose-400 font-medium">{formatTime(currentTime)}</span>
                  <span>{formatTime(displayDuration)}</span>
                </div>

                <input
                  type="range"
                  min="0"
                  max="100"
                  step="0.1"
                  value={progress}
                  disabled={!hasClaimed || isBurning || !isSeekable}
                  onChange={handleSeek}
                  aria-label="Playback seek bar"
                  className="w-full h-2.5 bg-zinc-800 rounded-lg appearance-none cursor-pointer accent-rose-500 disabled:opacity-50 disabled:cursor-not-allowed"
                />
              </div>
            </div>
            {hasClaimed && !isSeekable && !seekStalled && (
              <p className="mt-3 text-[11px] text-zinc-400 text-left leading-relaxed">
                Seeking isn&apos;t available for this recording format; playback continues normally.
              </p>
            )}
            {hasClaimed && seekStalled && (
              <div className="mt-3 flex justify-center">
                <button
                  onClick={handleRestartStream}
                  disabled={isBurning}
                  className="px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-semibold text-xs transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Restart from Beginning
                </button>
              </div>
            )}
          </div>

          {/* Footer Controls: Burn Note Now enabled only after claim, routes through /complete */}
          {hasClaimed && (
            <div className="flex items-center justify-between gap-3 pt-2">
              <button
                onClick={completePlayback}
                disabled={isBurning}
                className="w-full py-3 px-4 rounded-xl bg-zinc-950 hover:bg-rose-950/40 text-zinc-400 hover:text-rose-300 font-medium text-xs sm:text-sm flex items-center justify-center gap-2 border border-zinc-800 hover:border-rose-900/50 transition-all cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-4 h-4 text-rose-500" />
                <span>{isBurning ? 'Completing...' : 'Burn Note Now'}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
