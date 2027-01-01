import { useEffect, useRef, useState } from 'react';

const MIN_HOLD_MS = 300;
const MAX_HOLD_MS = 120_000;
const ERROR_DISPLAY_MS = 4500;
const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/ogg',
  'audio/mp4',
];

export type VoicePhase = 'idle' | 'starting' | 'recording' | 'transcribing';

interface HoldSession {
  id: number;
  boardKey: string;
  trigger: 'pointer' | 'keyboard';
  pointerId: number | null;
  startedAt: number;
  state: 'starting' | 'recording' | 'stopping' | 'transcribing' | 'cancelled' | 'done';
  stream: MediaStream | null;
  recorder: MediaRecorder | null;
  mimeType: string;
  maxTimer: ReturnType<typeof setTimeout> | null;
}

export function isVoiceInputSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function' &&
    typeof MediaRecorder !== 'undefined'
  );
}

// Inserts spoken text into `draft` at `pos` with natural spacing, preserving all existing,
// selected, and newly typed text.
export function insertTranscript(draft: string, pos: number, spoken: string): { value: string; cursor: number } {
  const clean = spoken.trim();
  const at = Math.max(0, Math.min(pos, draft.length));
  if (!clean) return { value: draft, cursor: at };
  const before = draft.slice(0, at);
  const after = draft.slice(at);
  const needBefore = before.length > 0 && !/\s$/.test(before);
  const needAfter = after.length > 0 && !/^\s/.test(after);
  const inserted = (needBefore ? ' ' : '') + clean + (needAfter ? ' ' : '');
  const value = before + inserted + after;
  const cursor = before.length + (needBefore ? 1 : 0) + clean.length;
  return { value, cursor };
}

function stopStream(stream: MediaStream | null) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try { track.stop(); } catch {}
  }
}

function pickMimeType(): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    try {
      if (MediaRecorder.isTypeSupported(candidate)) return candidate;
    } catch {}
  }
  return '';
}

function permissionErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') return 'Microphone permission denied.';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') return 'No microphone found.';
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return 'Could not access microphone.';
}

export interface VoiceInputButtonProps {
  id?: string;
  disabled: boolean;
  boardKey: string;
  compact?: boolean;
  onInsert: (text: string) => void;
}

export function VoiceInputButton({ id, disabled, boardKey, compact = false, onInsert }: VoiceInputButtonProps) {
  const supported = isVoiceInputSupported();
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [error, setError] = useState<string | null>(null);

  const nextHoldIdRef = useRef(0);
  const activeHoldRef = useRef<HoldSession | null>(null);
  const unmountedRef = useRef(false);
  const boardKeyRef = useRef(boardKey);
  boardKeyRef.current = boardKey;
  const onInsertRef = useRef(onInsert);
  onInsertRef.current = onInsert;
  const errorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearError = () => {
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    setError(null);
  };

  const showError = (message: string) => {
    if (unmountedRef.current) return;
    if (errorTimerRef.current) clearTimeout(errorTimerRef.current);
    setError(message);
    errorTimerRef.current = setTimeout(() => {
      errorTimerRef.current = null;
      if (!unmountedRef.current) setError(null);
    }, ERROR_DISPLAY_MS);
  };

  const cancelHold = (hold: HoldSession) => {
    if (hold.maxTimer) {
      clearTimeout(hold.maxTimer);
      hold.maxTimer = null;
    }
    hold.state = 'cancelled';
    if (activeHoldRef.current === hold) activeHoldRef.current = null;
    const recorder = hold.recorder;
    hold.recorder = null;
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.stop(); } catch {}
    }
    stopStream(hold.stream);
    hold.stream = null;
    if (!unmountedRef.current) setPhase('idle');
  };

  const uploadAudio = async (hold: HoldSession, blob: Blob, mimeType: string) => {
    try {
      const response = await fetch('__transcribe', {
        method: 'POST',
        headers: { 'content-type': mimeType },
        body: blob,
      });
      if (unmountedRef.current || hold.state !== 'transcribing') return;
      if (boardKeyRef.current !== hold.boardKey) {
        hold.state = 'cancelled';
        if (activeHoldRef.current === hold) activeHoldRef.current = null;
        setPhase('idle');
        return;
      }
      if (!response.ok) {
        const reason = (await response.text()).trim() || 'Transcription failed.';
        if (unmountedRef.current || hold.state !== 'transcribing' || boardKeyRef.current !== hold.boardKey) return;
        hold.state = 'done';
        if (activeHoldRef.current === hold) activeHoldRef.current = null;
        setPhase('idle');
        showError(reason);
        return;
      }
      const data = await response.json() as { text?: unknown };
      if (unmountedRef.current || hold.state !== 'transcribing' || boardKeyRef.current !== hold.boardKey) return;
      hold.state = 'done';
      if (activeHoldRef.current === hold) activeHoldRef.current = null;
      setPhase('idle');
      const transcript = typeof data?.text === 'string' ? data.text.trim() : '';
      if (!transcript) {
        showError('No speech detected.');
        return;
      }
      onInsertRef.current(transcript);
    } catch (err) {
      if (unmountedRef.current || hold.state !== 'transcribing') return;
      if (boardKeyRef.current !== hold.boardKey) {
        hold.state = 'cancelled';
        if (activeHoldRef.current === hold) activeHoldRef.current = null;
        setPhase('idle');
        return;
      }
      hold.state = 'done';
      if (activeHoldRef.current === hold) activeHoldRef.current = null;
      setPhase('idle');
      showError(err instanceof Error && err.message.trim() ? err.message.trim() : 'Transcription failed.');
    }
  };

  const finishHold = (hold: HoldSession) => {
    if (hold.maxTimer) {
      clearTimeout(hold.maxTimer);
      hold.maxTimer = null;
    }
    if (hold.state === 'starting') {
      // Released before MediaRecorder actually started (permission pending or before `start` event):
      // discard the hold and stop any recorder/tracks.
      cancelHold(hold);
      return;
    }
    if (hold.state !== 'recording') return;
    if (Date.now() - hold.startedAt < MIN_HOLD_MS) {
      cancelHold(hold);
      return;
    }
    hold.state = 'stopping';
    if (!unmountedRef.current) setPhase('transcribing');
    const recorder = hold.recorder;
    if (!recorder || recorder.state === 'inactive') {
      cancelHold(hold);
      return;
    }
    try {
      recorder.stop();
    } catch {
      cancelHold(hold);
      showError('Recording failed.');
    }
  };

  const startHold = (trigger: 'pointer' | 'keyboard', pointerId: number | null) => {
    if (disabled || !isVoiceInputSupported()) return;
    if (activeHoldRef.current) return;
    clearError();
    const hold: HoldSession = {
      id: ++nextHoldIdRef.current,
      boardKey: boardKeyRef.current,
      trigger,
      pointerId,
      startedAt: 0,
      state: 'starting',
      stream: null,
      recorder: null,
      mimeType: '',
      maxTimer: null,
    };
    activeHoldRef.current = hold;
    setPhase('starting');

    void navigator.mediaDevices.getUserMedia({ audio: true }).then(
      (stream) => {
        if (unmountedRef.current || hold.state !== 'starting' || activeHoldRef.current !== hold) {
          stopStream(stream);
          return;
        }
        hold.stream = stream;
        const chosenMime = pickMimeType();
        let recorder: MediaRecorder;
        try {
          recorder = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
        } catch (err) {
          cancelHold(hold);
          showError(err instanceof Error && err.message.trim() ? err.message.trim() : 'Could not start recording.');
          return;
        }
        hold.recorder = recorder;
        hold.mimeType = recorder.mimeType || chosenMime || 'audio/webm';
        const chunks: Blob[] = [];
        recorder.onstart = () => {
          if (unmountedRef.current || hold.state !== 'starting' || activeHoldRef.current !== hold) {
            if (recorder.state !== 'inactive') {
              try { recorder.stop(); } catch {}
            }
            stopStream(hold.stream);
            hold.stream = null;
            return;
          }
          hold.state = 'recording';
          hold.startedAt = Date.now();
          setPhase('recording');
          hold.maxTimer = setTimeout(() => {
            if (hold.state === 'recording' && activeHoldRef.current === hold) {
              finishHold(hold);
            }
          }, MAX_HOLD_MS);
        };
        recorder.ondataavailable = (ev: BlobEvent) => {
          if (hold.state === 'cancelled') return;
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onerror = () => {
          if (hold.state === 'cancelled' || hold.state === 'done') return;
          const wasActive = hold.state === 'starting' || hold.state === 'recording' || hold.state === 'stopping';
          cancelHold(hold);
          if (wasActive && !unmountedRef.current) showError('Recording failed.');
        };
        recorder.onstop = () => {
          stopStream(hold.stream);
          hold.stream = null;
          if (hold.state !== 'stopping' || unmountedRef.current) return;
          if (boardKeyRef.current !== hold.boardKey) {
            hold.state = 'cancelled';
            if (activeHoldRef.current === hold) activeHoldRef.current = null;
            setPhase('idle');
            return;
          }
          const mimeType = recorder.mimeType || hold.mimeType || chunks[0]?.type || 'audio/webm';
          const blob = new Blob(chunks, { type: mimeType });
          if (blob.size === 0) {
            hold.state = 'done';
            if (activeHoldRef.current === hold) activeHoldRef.current = null;
            setPhase('idle');
            showError('No speech detected.');
            return;
          }
          hold.state = 'transcribing';
          void uploadAudio(hold, blob, mimeType);
        };

        try {
          recorder.start();
        } catch (err) {
          cancelHold(hold);
          showError(err instanceof Error && err.message.trim() ? err.message.trim() : 'Could not start recording.');
          return;
        }
      },
      (err) => {
        if (unmountedRef.current || hold.state !== 'starting' || activeHoldRef.current !== hold) return;
        hold.state = 'cancelled';
        activeHoldRef.current = null;
        setPhase('idle');
        showError(permissionErrorMessage(err));
      },
    );
  };

  // Discard an active recording on window blur or Escape. After normal release (stopping/transcribing),
  // blur and Escape have no effect.
  useEffect(() => {
    const onBlur = () => {
      const hold = activeHoldRef.current;
      if (hold && (hold.state === 'starting' || hold.state === 'recording')) {
        cancelHold(hold);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const hold = activeHoldRef.current;
      if (hold && (hold.state === 'starting' || hold.state === 'recording')) {
        event.preventDefault();
        cancelHold(hold);
      }
    };
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  // Discard on board switch.
  const previousBoardRef = useRef(boardKey);
  useEffect(() => {
    if (previousBoardRef.current !== boardKey) {
      previousBoardRef.current = boardKey;
      clearError();
      const hold = activeHoldRef.current;
      if (hold) cancelHold(hold);
    }
  }, [boardKey]);

  // Cancel an active recording if the box becomes disabled.
  useEffect(() => {
    if (disabled) {
      const hold = activeHoldRef.current;
      if (hold && (hold.state === 'starting' || hold.state === 'recording')) {
        cancelHold(hold);
      }
    }
  }, [disabled]);

  // Always stop microphone tracks and clean up timers on unmount.
  useEffect(() => () => {
    unmountedRef.current = true;
    if (errorTimerRef.current) {
      clearTimeout(errorTimerRef.current);
      errorTimerRef.current = null;
    }
    const hold = activeHoldRef.current;
    if (hold) {
      if (hold.maxTimer) clearTimeout(hold.maxTimer);
      hold.state = 'cancelled';
      activeHoldRef.current = null;
      if (hold.recorder && hold.recorder.state !== 'inactive') {
        try { hold.recorder.stop(); } catch {}
      }
      stopStream(hold.stream);
      hold.stream = null;
    }
  }, []);

  if (!supported) return null;

  const label = phase === 'starting'
    ? 'Starting microphone…'
    : phase === 'recording'
      ? 'Recording — release to transcribe'
      : phase === 'transcribing'
        ? 'Transcribing audio'
        : 'Hold to talk';

  const buttonText = compact
    ? (phase === 'starting' ? '◌' : phase === 'recording' ? '●' : phase === 'transcribing' ? '…' : '🎤')
    : (phase === 'starting' ? '◌ Starting…' : phase === 'recording' ? '● Recording…' : phase === 'transcribing' ? '… Transcribing…' : '🎤 Hold to talk');

  return (
    <span className={'voice-wrap' + (compact ? ' compact' : '')}>
      <button
        type="button"
        id={id}
        className={'voice-btn' + (compact ? ' compact' : '') + (phase !== 'idle' ? ` ${phase}` : '')}
        data-state={phase}
        aria-label={label}
        aria-pressed={phase === 'recording'}
        title={label}
        disabled={disabled}
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          if (event.button !== 0 || disabled) return;
          event.preventDefault();
          try { event.currentTarget.setPointerCapture?.(event.pointerId); } catch {}
          startHold('pointer', event.pointerId);
        }}
        onPointerUp={(event) => {
          const hold = activeHoldRef.current;
          if (!hold || hold.trigger !== 'pointer' || hold.pointerId !== event.pointerId) return;
          if (hold.state === 'starting' || hold.state === 'recording') {
            finishHold(hold);
          }
          try { event.currentTarget.releasePointerCapture?.(event.pointerId); } catch {}
        }}
        onPointerCancel={(event) => {
          const hold = activeHoldRef.current;
          if (!hold || hold.trigger !== 'pointer' || hold.pointerId !== event.pointerId) return;
          if (hold.state === 'starting' || hold.state === 'recording') {
            cancelHold(hold);
          }
        }}
        onLostPointerCapture={(event) => {
          const hold = activeHoldRef.current;
          if (!hold || hold.trigger !== 'pointer' || hold.pointerId !== event.pointerId) return;
          // Unexpected capture loss while starting or recording discards; after normal release it has no effect.
          if (hold.state === 'starting' || hold.state === 'recording') {
            cancelHold(hold);
          }
        }}
        onBlur={() => {
          const hold = activeHoldRef.current;
          if (!hold || hold.trigger !== 'keyboard') return;
          if (hold.state === 'starting' || hold.state === 'recording') {
            cancelHold(hold);
          }
        }}
        onKeyDown={(event) => {
          if (event.key !== ' ' && event.key !== 'Enter') return;
          event.preventDefault();
          if (event.repeat || disabled) return;
          startHold('keyboard', null);
        }}
        onKeyUp={(event) => {
          if (event.key !== ' ' && event.key !== 'Enter') return;
          const hold = activeHoldRef.current;
          if (!hold || hold.trigger !== 'keyboard') return;
          event.preventDefault();
          if (hold.state === 'starting' || hold.state === 'recording') {
            finishHold(hold);
          }
        }}
      >
        {buttonText}
      </button>
      {error && <span className="voice-error" role="alert">{error}</span>}
    </span>
  );
}
