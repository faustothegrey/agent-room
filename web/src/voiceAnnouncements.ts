import type { CheckpointEvent } from '../../src/contract';

export const VOICE_ENABLED_KEY = 'agent-room:voice-announcements';
export const VOICE_ACTIVE_TAB_KEY = 'agent-room:voice-active-tab';
export const VOICE_CHANNEL_NAME = 'agent-room:voice-announcements';

type ChannelMessage =
  | { type: 'claim'; tabId: string }
  | { type: 'enabled'; enabled: boolean }
  | { type: 'spoken'; id: string };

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
}

export function formatCheckpointSentence(event: CheckpointEvent): string {
  const board = event.board.title || event.board.name || 'this board';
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

export function isSpeechSupported(): boolean {
  return Boolean(getSpeechSynthesis() && getUtteranceCtor());
}

export function createVoiceAnnouncer(options: VoiceAnnouncerOptions = {}): VoiceAnnouncer {
  const tabId = options.tabId ?? makeTabId();
  const supported = isSpeechSupported();
  let enabled = readStorage(VOICE_ENABLED_KEY) === '1';
  let activeTabId = readStorage(VOICE_ACTIVE_TAB_KEY);
  const spokenIds = new Set<string>();

  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(VOICE_CHANNEL_NAME) : null;

  const post = (message: ChannelMessage) => {
    try {
      channel?.postMessage(message);
    } catch {
      // Ignore closed channel errors.
    }
  };

  const cancelSpeech = () => {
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
      if (!next) cancelSpeech();
      return;
    }
    enabled = next;
    if (!next) cancelSpeech();
    options.onEnabledChange?.(next);
  };

  const claimActive = () => {
    activeTabId = tabId;
    writeStorage(VOICE_ACTIVE_TAB_KEY, tabId);
    post({ type: 'claim', tabId });
  };

  const isActiveTab = (): boolean => {
    const stored = readStorage(VOICE_ACTIVE_TAB_KEY);
    if (stored && stored !== activeTabId) {
      handleExternalClaim(stored);
    }
    return activeTabId === tabId;
  };

  const handleExternalClaim = (nextTabId: string | null) => {
    const wasActive = activeTabId === tabId;
    activeTabId = nextTabId;
    if (wasActive && nextTabId && nextTabId !== tabId) {
      cancelSpeech();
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
      if (!enabled) return false;
      if (!isActiveTab()) return false;
      if (spokenIds.has(event.id)) return false;
      const synth = getSpeechSynthesis();
      const Utterance = getUtteranceCtor();
      if (!synth || !Utterance) return false;
      rememberSpoken(event.id);
      post({ type: 'spoken', id: event.id });
      const utterance = new Utterance(formatCheckpointSentence(event));
      if (synth.paused) synth.resume?.();
      synth.speak(utterance);
      return true;
    },
    dispose() {
      channel?.removeEventListener('message', onChannelMessage);
      channel?.close();
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
    },
  };
}
