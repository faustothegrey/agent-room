import type { CheckpointEvent, VoiceLanguage } from '../../src/contract';

export const VOICE_ENABLED_KEY = 'agent-room:voice-announcements';
export const VOICE_ACTIVE_TAB_KEY = 'agent-room:voice-active-tab';
export const VOICE_CHANNEL_NAME = 'agent-room:voice-announcements';

type ChannelMessage =
  | { type: 'claim'; tabId: string }
  | { type: 'enabled'; enabled: boolean }
  | { type: 'spoken'; id: string };

interface QueuedAnnouncement {
  epoch: number;
  text: string;
  lang: VoiceLanguage;
  controller: AbortController;
  fetchPromise: Promise<Blob | null>;
}

export interface VoiceAnnouncer {
  readonly tabId: string;
  readonly supported: boolean;
  isEnabled(): boolean;
  setEnabled(next: boolean): void;
  claimActive(): void;
  announce(event: CheckpointEvent): boolean;
  dispose(): void;
}

export interface VoiceAnnouncerOptions {
  tabId?: string;
  onEnabledChange?: (enabled: boolean) => void;
  fetchClip?: (text: string, lang: VoiceLanguage, signal: AbortSignal) => Promise<Blob | null>;
}

export function formatCheckpointSentence(event: CheckpointEvent): string {
  const board = event.board.title || event.board.name || 'this board';
  const lang: VoiceLanguage = event.lang === 'it' ? 'it' : 'en';
  if (lang === 'it') {
    switch (event.kind) {
      case 'worker-started':
        return `Il worker ha iniziato su ${board}.`;
      case 'worker-finished':
        return `Il worker ha finito su ${board}.`;
      case 'worker-failed':
        return `Il worker ha fallito su ${board}.`;
      case 'worker-failed-auto-dev-paused':
        return `Il worker ha fallito su ${board}. Auto dev è in pausa.`;
      case 'waiting-for-input':
        return `${board} aspetta il tuo input.`;
      case 'ready-for-auto-dev':
        return `${board} è pronto per auto dev.`;
      case 'auto-dev-paused':
        return `Auto dev è in pausa su ${board}.`;
      case 'sprint-finished':
        return `Lo sprint è terminato su ${board}.`;
    }
  }
  switch (event.kind) {
    case 'worker-started':
      return `The worker has started on ${board}.`;
    case 'worker-finished':
      return `The worker has finished on ${board}.`;
    case 'worker-failed':
      return `The worker failed on ${board}.`;
    case 'worker-failed-auto-dev-paused':
      return `The worker failed on ${board}. Auto dev is paused.`;
    case 'waiting-for-input':
      return `${board} is waiting for your input.`;
    case 'ready-for-auto-dev':
      return `${board} is ready for auto dev.`;
    case 'auto-dev-paused':
      return `Auto dev is paused on ${board}.`;
    case 'sprint-finished':
      return `The sprint is finished on ${board}.`;
  }
}

function makeTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore storage errors (private mode / restricted context).
  }
}

function getSpeechSynthesis(): SpeechSynthesis | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window) || !window.speechSynthesis) {
    return null;
  }
  return window.speechSynthesis;
}

function getUtteranceCtor(): (new (text?: string) => SpeechSynthesisUtterance) | null {
  if (typeof window === 'undefined' || typeof window.SpeechSynthesisUtterance !== 'function') {
    return null;
  }
  return window.SpeechSynthesisUtterance;
}

function isAudioSupported(): boolean {
  return typeof window !== 'undefined' && typeof Audio === 'function' && typeof fetch === 'function'
    && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
}

export function isSpeechSupported(): boolean {
  return Boolean((getSpeechSynthesis() && getUtteranceCtor()) || isAudioSupported());
}

async function defaultFetchClip(text: string, lang: VoiceLanguage, signal: AbortSignal): Promise<Blob | null> {
  if (typeof fetch !== 'function') return null;
  try {
    const res = await fetch('__voice', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, lang }),
      signal,
    });
    if (!res || !res.ok || typeof res.blob !== 'function') return null;
    const blob = await res.blob();
    return blob && blob.size > 0 ? blob : null;
  } catch {
    return null;
  }
}

export function createVoiceAnnouncer(options: VoiceAnnouncerOptions = {}): VoiceAnnouncer {
  const tabId = options.tabId ?? makeTabId();
  const supported = isSpeechSupported();
  const fetchClip = options.fetchClip ?? defaultFetchClip;
  let enabled = readStorage(VOICE_ENABLED_KEY) === '1';
  let activeTabId = readStorage(VOICE_ACTIVE_TAB_KEY);
  const spokenIds = new Set<string>();

  let playbackEpoch = 0;
  let pumping = false;
  const queue: QueuedAnnouncement[] = [];
  const activeControllers = new Set<AbortController>();
  let activeStopper: (() => void) | null = null;

  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(VOICE_CHANNEL_NAME) : null;

  const post = (message: ChannelMessage) => {
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed channel errors.
    }
  };

  const stopAllPlayback = () => {
    playbackEpoch++;
    queue.length = 0;
    for (const controller of activeControllers) {
      try { controller.abort(); } catch {}
    }
    activeControllers.clear();
    const stop = activeStopper;
    activeStopper = null;
    try { stop?.(); } catch {}
    try {
      getSpeechSynthesis()?.cancel();
    } catch {
      // Ignore speechSynthesis errors.
    }
  };

  const rememberSpoken = (id: string) => {
    spokenIds.add(id);
    if (spokenIds.size > 200) {
      const oldest = spokenIds.values().next().value;
      if (oldest !== undefined) spokenIds.delete(oldest);
    }
  };

  const applyEnabled = (next: boolean) => {
    if (enabled === next) {
      if (!next) stopAllPlayback();
      return;
    }
    enabled = next;
    if (!next) stopAllPlayback();
    options.onEnabledChange?.(next);
  };

  const claimActive = () => {
    activeTabId = tabId;
    writeStorage(VOICE_ACTIVE_TAB_KEY, tabId);
    post({ type: 'claim', tabId });
  };

  const handleExternalClaim = (nextTabId: string | null) => {
    const wasActive = activeTabId === tabId;
    activeTabId = nextTabId;
    if (wasActive && nextTabId && nextTabId !== tabId) {
      stopAllPlayback();
    }
  };

  const isEnabledNow = (): boolean => {
    const stored = readStorage(VOICE_ENABLED_KEY);
    if (stored !== null) {
      const storedEnabled = stored === '1';
      if (storedEnabled !== enabled) {
        applyEnabled(storedEnabled);
      }
    }
    return enabled;
  };

  const isActiveTab = (): boolean => {
    const stored = readStorage(VOICE_ACTIVE_TAB_KEY);
    if (stored && stored !== activeTabId) {
      handleExternalClaim(stored);
    }
    return activeTabId === tabId;
  };

  const isStillCurrent = (epoch: number): boolean => epoch === playbackEpoch && isEnabledNow() && isActiveTab();

  const playAudioBlob = (blob: Blob, epoch: number): Promise<boolean> => {
    if (!isStillCurrent(epoch) || !isAudioSupported()) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const url = URL.createObjectURL(blob);
      const audio = new Audio(url);
      const cleanup = (played: boolean) => {
        if (settled) return;
        settled = true;
        if (activeStopper === stop) activeStopper = null;
        audio.onended = null;
        audio.onerror = null;
        try { audio.pause(); } catch {}
        try { audio.src = ''; } catch {}
        try { URL.revokeObjectURL(url); } catch {}
        resolve(played);
      };
      const stop = () => cleanup(false);
      activeStopper = stop;
      audio.onended = () => cleanup(true);
      audio.onerror = () => cleanup(false);
      try {
        const playResult = audio.play();
        if (playResult && typeof playResult.then === 'function') {
          playResult.catch(() => cleanup(false));
        }
      } catch {
        cleanup(false);
      }
    });
  };

  const speakWithSynthesis = (text: string, lang: VoiceLanguage, epoch: number): Promise<boolean> => {
    if (!isStillCurrent(epoch)) return Promise.resolve(false);
    const synth = getSpeechSynthesis();
    const Utterance = getUtteranceCtor();
    if (!synth || !Utterance) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const utterance = new Utterance(text);
      utterance.lang = lang;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (activeStopper === stop) activeStopper = null;
        resolve(ok);
      };
      const stop = () => done(false);
      activeStopper = stop;
      if (typeof utterance.addEventListener === 'function') {
        utterance.addEventListener('end', () => done(true), { once: true });
        utterance.addEventListener('error', () => done(false), { once: true });
      }
      if (synth.paused) synth.resume?.();
      synth.speak(utterance);
      if (typeof utterance.addEventListener !== 'function') done(true);
    });
  };

  const pumpQueue = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (!isStillCurrent(item.epoch)) {
          activeControllers.delete(item.controller);
          continue;
        }
        const blob = await item.fetchPromise;
        activeControllers.delete(item.controller);
        if (!isStillCurrent(item.epoch)) continue;
        if (blob) {
          const played = await playAudioBlob(blob, item.epoch);
          if (!isStillCurrent(item.epoch)) continue;
          if (played) continue;
        }
        await speakWithSynthesis(item.text, item.lang, item.epoch);
      }
    } finally {
      pumping = false;
      if (queue.length > 0 && isEnabledNow() && isActiveTab()) {
        void pumpQueue();
      }
    }
  };

  const canAutoClaim = (): boolean => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return false;
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  };

  const onChannelMessage = (event: MessageEvent<ChannelMessage>) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'claim' && typeof data.tabId === 'string') {
      handleExternalClaim(data.tabId);
    } else if (data.type === 'enabled' && typeof data.enabled === 'boolean') {
      applyEnabled(data.enabled);
    } else if (data.type === 'spoken' && typeof data.id === 'string') {
      rememberSpoken(data.id);
    }
  };

  const onStorage = (event: StorageEvent) => {
    if (event.key === VOICE_ACTIVE_TAB_KEY) {
      handleExternalClaim(event.newValue);
    } else if (event.key === VOICE_ENABLED_KEY) {
      applyEnabled(event.newValue === '1');
    }
  };

  const onVisibilityChange = () => {
    if (canAutoClaim()) claimActive();
  };

  const onFocus = () => {
    claimActive();
  };

  channel?.addEventListener('message', onChannelMessage);
  window.addEventListener('storage', onStorage);
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('focus', onFocus);

  // Claim active only when this tab is both visible and in a focused window.
  if (canAutoClaim()) {
    claimActive();
  }

  return {
    tabId,
    supported,
    isEnabled: () => enabled,
    setEnabled(next: boolean) {
      writeStorage(VOICE_ENABLED_KEY, next ? '1' : '0');
      applyEnabled(next);
      post({ type: 'enabled', enabled: next });
      if (next) claimActive();
    },
    claimActive,
    announce(event: CheckpointEvent): boolean {
      if (!isEnabledNow()) return false;
      if (!isActiveTab()) return false;
      if (spokenIds.has(event.id)) return false;
      rememberSpoken(event.id);
      post({ type: 'spoken', id: event.id });
      const lang: VoiceLanguage = event.lang === 'it' ? 'it' : 'en';
      const text = formatCheckpointSentence(event);
      const epoch = playbackEpoch;
      const controller = new AbortController();
      activeControllers.add(controller);
      const fetchPromise = fetchClip(text, lang, controller.signal).catch(() => null);
      queue.push({ epoch, text, lang, controller, fetchPromise });
      void pumpQueue();
      return true;
    },
    dispose() {
      stopAllPlayback();
      channel?.removeEventListener('message', onChannelMessage);
      channel?.close();
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
    },
  };
}
