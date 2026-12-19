import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CheckpointEvent, VoiceLanguage } from '../../src/contract';
import { App } from './App';
import {
  VOICE_ACTIVE_TAB_KEY,
  VOICE_ENABLED_KEY,
  createVoiceAnnouncer,
  formatCheckpointSentence,
} from './voiceAnnouncements';

class FakeUtterance {
  text: string;
  lang = '';
  constructor(text = '') {
    this.text = text;
  }
}

class FakeSpeechSynthesis {
  spoken: { text: string; lang: string }[] = [];
  cancelled = 0;
  paused = false;
  resumed = 0;
  speak = vi.fn((u: FakeUtterance) => {
    this.spoken.push({ text: u.text, lang: u.lang });
  });
  cancel = vi.fn(() => {
    this.cancelled++;
  });
  resume = vi.fn(() => {
    this.resumed++;
    this.paused = false;
  });
}

class FakeAudio {
  static instances: FakeAudio[] = [];
  static autoEnd = true;
  static failPlay = false;
  src: string;
  paused = false;
  played = false;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(src = '') {
    this.src = src;
    FakeAudio.instances.push(this);
  }
  play = vi.fn(() => {
    if (FakeAudio.failPlay) return Promise.reject(new Error('play blocked'));
    this.played = true;
    if (FakeAudio.autoEnd) {
      queueMicrotask(() => {
        if (!this.paused) this.onended?.();
      });
    }
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
}

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  private listeners = new Set<(event: MessageEvent) => void>();
  closed = false;
  constructor(public name: string) {
    let group = FakeBroadcastChannel.channels.get(name);
    if (!group) {
      group = new Set();
      FakeBroadcastChannel.channels.set(name, group);
    }
    group.add(this);
  }
  addEventListener(type: string, fn: (event: MessageEvent) => void) {
    if (type === 'message') this.listeners.add(fn);
  }
  removeEventListener(type: string, fn: (event: MessageEvent) => void) {
    if (type === 'message') this.listeners.delete(fn);
  }
  postMessage(data: unknown) {
    if (this.closed) return;
    const group = FakeBroadcastChannel.channels.get(this.name);
    if (!group) return;
    for (const peer of group) {
      if (peer === this || peer.closed) continue;
      for (const fn of peer.listeners) fn({ data } as MessageEvent);
    }
  }
  close() {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

class FakeEvents {
  static latest: FakeEvents;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
  constructor(public url: string) {
    FakeEvents.latest = this;
  }
  send(data: unknown) {
    act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent));
  }
}

const checkpoint = (
  id: string,
  kind: CheckpointEvent['kind'],
  title = 'Alpha sprint',
  lang: VoiceLanguage = 'en',
): CheckpointEvent => ({
  type: 'checkpoint',
  id,
  kind,
  lang,
  board: { name: '2026-12-19-alpha', title },
});

const flush = () => new Promise<void>((r) => setTimeout(r, 10));

let synth: FakeSpeechSynthesis;
let createdUrls: string[];
let revokedUrls: string[];

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

beforeEach(() => {
  localStorage.clear();
  FakeBroadcastChannel.channels.clear();
  FakeAudio.instances = [];
  FakeAudio.autoEnd = true;
  FakeAudio.failPlay = false;
  synth = new FakeSpeechSynthesis();
  createdUrls = [];
  revokedUrls = [];
  setVisibility('visible');
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  vi.stubGlobal('EventSource', FakeEvents);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503 })));
  URL.createObjectURL = vi.fn(() => {
    const u = `blob:voice-${createdUrls.length + 1}`;
    createdUrls.push(u);
    return u;
  });
  URL.revokeObjectURL = vi.fn((u: string) => {
    revokedUrls.push(u);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  FakeBroadcastChannel.channels.clear();
});

describe('formatCheckpointSentence', () => {
  it('formats every checkpoint kind in English and Italian with the board title', () => {
    expect(formatCheckpointSentence(checkpoint('1', 'worker-started', 'Voice', 'en'))).toBe('The worker has started on Voice.');
    expect(formatCheckpointSentence(checkpoint('2', 'worker-finished', 'Voice', 'en'))).toBe('The worker has finished on Voice.');
    expect(formatCheckpointSentence(checkpoint('3', 'worker-failed', 'Voice', 'en'))).toBe('The worker failed on Voice.');
    expect(formatCheckpointSentence(checkpoint('4', 'worker-failed-auto-dev-paused', 'Voice', 'en'))).toBe('The worker failed on Voice. Auto dev is paused.');
    expect(formatCheckpointSentence(checkpoint('5', 'waiting-for-input', 'Voice', 'en'))).toBe('Voice is waiting for your input.');
    expect(formatCheckpointSentence(checkpoint('6', 'ready-for-auto-dev', 'Voice', 'en'))).toBe('Voice is ready for auto dev.');
    expect(formatCheckpointSentence(checkpoint('7', 'auto-dev-paused', 'Voice', 'en'))).toBe('Auto dev is paused on Voice.');
    expect(formatCheckpointSentence(checkpoint('8', 'sprint-finished', 'Voice', 'en'))).toBe('The sprint is finished on Voice.');

    expect(formatCheckpointSentence(checkpoint('1i', 'worker-started', 'Voice', 'it'))).toBe('Il worker ha iniziato su Voice.');
    expect(formatCheckpointSentence(checkpoint('2i', 'worker-finished', 'Voice', 'it'))).toBe('Il worker ha finito su Voice.');
    expect(formatCheckpointSentence(checkpoint('3i', 'worker-failed', 'Voice', 'it'))).toBe('Il worker ha fallito su Voice.');
    expect(formatCheckpointSentence(checkpoint('4i', 'worker-failed-auto-dev-paused', 'Voice', 'it'))).toBe('Il worker ha fallito su Voice. Auto dev è in pausa.');
    expect(formatCheckpointSentence(checkpoint('5i', 'waiting-for-input', 'Voice', 'it'))).toBe('Voice aspetta il tuo input.');
    expect(formatCheckpointSentence(checkpoint('6i', 'ready-for-auto-dev', 'Voice', 'it'))).toBe('Voice è pronto per auto dev.');
    expect(formatCheckpointSentence(checkpoint('7i', 'auto-dev-paused', 'Voice', 'it'))).toBe('Auto dev è in pausa su Voice.');
    expect(formatCheckpointSentence(checkpoint('8i', 'sprint-finished', 'Voice', 'it'))).toBe('Lo sprint è terminato su Voice.');
  });
});

describe('createVoiceAnnouncer', () => {
  it('is off by default, requests clips only when enabled and owning, and falls back to speechSynthesis with lang', async () => {
    const fetchClip = vi.fn(async (_text: string, _lang: VoiceLanguage, _signal: AbortSignal): Promise<Blob | null> => null);
    const a = createVoiceAnnouncer({ tabId: 'tab-1', fetchClip });
    expect(a.isEnabled()).toBe(false);
    expect(a.announce(checkpoint('c1', 'worker-started'))).toBe(false);
    expect(fetchClip).not.toHaveBeenCalled();

    a.setEnabled(true);
    expect(localStorage.getItem(VOICE_ENABLED_KEY)).toBe('1');
    expect(a.announce(checkpoint('c2', 'worker-started', 'Alpha sprint', 'it'))).toBe(true);
    await flush();
    expect(fetchClip).toHaveBeenCalledOnce();
    expect(fetchClip.mock.calls[0][0]).toBe('Il worker ha iniziato su Alpha sprint.');
    expect(fetchClip.mock.calls[0][1]).toBe('it');
    expect(synth.spoken).toEqual([{ text: 'Il worker ha iniziato su Alpha sprint.', lang: 'it' }]);

    a.setEnabled(false);
    expect(localStorage.getItem(VOICE_ENABLED_KEY)).toBe('0');
    expect(synth.cancelled).toBe(1);
    expect(a.announce(checkpoint('c3', 'worker-finished'))).toBe(false);
    expect(fetchClip).toHaveBeenCalledOnce();
    a.dispose();
  });

  it('plays server audio clips without calling speechSynthesis, and falls back when audio playback fails', async () => {
    const wavBlob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/wav' });
    const fetchClip = vi.fn(async () => wavBlob);
    const a = createVoiceAnnouncer({ tabId: 'tab-1', fetchClip });
    a.setEnabled(true);

    expect(a.announce(checkpoint('clip-ok', 'worker-started', 'Voice', 'en'))).toBe(true);
    await flush();
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].played).toBe(true);
    expect(revokedUrls).toEqual(['blob:voice-1']);
    expect(synth.spoken).toEqual([]);

    // If Audio.play() rejects, fall back to speechSynthesis with lang.
    FakeAudio.failPlay = true;
    expect(a.announce(checkpoint('clip-fail', 'sprint-finished', 'Voice', 'it'))).toBe(true);
    await flush();
    expect(synth.spoken).toEqual([{ text: 'Lo sprint è terminato su Voice.', lang: 'it' }]);
    a.dispose();
  });

  it('invalidates a delayed clip response after disabling Voice so it neither plays nor falls back', async () => {
    let resolveClip!: (blob: Blob | null) => void;
    let capturedSignal: AbortSignal | null = null;
    const fetchClip = vi.fn((_text: string, _lang: VoiceLanguage, signal: AbortSignal) => {
      capturedSignal = signal;
      return new Promise<Blob | null>((r) => { resolveClip = r; });
    });
    const a = createVoiceAnnouncer({ tabId: 'tab-1', fetchClip });
    a.setEnabled(true);

    expect(a.announce(checkpoint('late-off', 'worker-started', 'Voice', 'en'))).toBe(true);
    expect(fetchClip).toHaveBeenCalledOnce();

    // Disable Voice while clip fetch is still in flight.
    a.setEnabled(false);
    expect(capturedSignal!.aborted).toBe(true);

    // Late clip response arrives (even with a valid blob): must neither play nor fall back.
    resolveClip(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }));
    await flush();
    expect(FakeAudio.instances).toHaveLength(0);
    expect(synth.spoken).toEqual([]);
    a.dispose();
  });

  it('honors Voice-off written to localStorage by another tab before notifications arrive, both for delayed responses and new checkpoints', async () => {
    let resolveClip!: (blob: Blob | null) => void;
    const onEnabledChange = vi.fn();
    const fetchClip = vi.fn(() => new Promise<Blob | null>((r) => { resolveClip = r; }));
    const a = createVoiceAnnouncer({ tabId: 'tab-1', onEnabledChange, fetchClip });
    a.setEnabled(true);

    // 1. In-flight clip when another tab writes VOICE_ENABLED_KEY = '0' directly to localStorage.
    expect(a.announce(checkpoint('late-storage-off', 'worker-started', 'Voice', 'en'))).toBe(true);
    expect(fetchClip).toHaveBeenCalledOnce();
    localStorage.setItem(VOICE_ENABLED_KEY, '0');

    // Delayed clip response resolves with a valid WAV blob: must neither play nor trigger fallback.
    resolveClip(new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }));
    await flush();
    expect(FakeAudio.instances).toHaveLength(0);
    expect(synth.spoken).toEqual([]);
    expect(a.isEnabled()).toBe(false);
    expect(onEnabledChange).toHaveBeenCalledWith(false);

    // 2. Re-enable, then another tab writes '0' before a new checkpoint arrives (no notification yet).
    a.setEnabled(true);
    localStorage.setItem(VOICE_ENABLED_KEY, '0');
    expect(a.announce(checkpoint('after-storage-off', 'worker-finished', 'Voice', 'en'))).toBe(false);
    await flush();
    expect(fetchClip).toHaveBeenCalledOnce();
    expect(FakeAudio.instances).toHaveLength(0);
    expect(synth.spoken).toEqual([]);
    a.dispose();
  });

  it('invalidates a delayed clip response and stops active/queued audio after handoff to another tab', async () => {
    FakeAudio.autoEnd = false;
    const resolvers: Array<(blob: Blob | null) => void> = [];
    const signals: AbortSignal[] = [];
    const fetchClip = vi.fn((_text: string, _lang: VoiceLanguage, signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<Blob | null>((r) => { resolvers.push(r); });
    });
    const oldTab = createVoiceAnnouncer({ tabId: 'room-a', fetchClip });
    oldTab.setEnabled(true);

    // Queue two checkpoints: first starts playing audio, second stays in flight.
    expect(oldTab.announce(checkpoint('c1', 'worker-started', 'Board A'))).toBe(true);
    expect(oldTab.announce(checkpoint('c2', 'worker-finished', 'Board A'))).toBe(true);
    resolvers[0](new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/wav' }));
    await flush();
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0].played).toBe(true);

    // Another room tab takes over: active audio pauses and in-flight clip is aborted/invalidated.
    const newTab = createVoiceAnnouncer({ tabId: 'room-b', fetchClip: vi.fn(async () => null) });
    expect(FakeAudio.instances[0].pause).toHaveBeenCalled();
    expect(signals[1].aborted).toBe(true);

    // Late response for the 2nd clip arrives (returning null, which would otherwise trigger fallback):
    resolvers[1](null);
    await flush();
    expect(FakeAudio.instances).toHaveLength(1);
    expect(synth.spoken).toEqual([]);

    oldTab.dispose();
    newTab.dispose();
  });

  it('keeps the last active room tab speaking when switching to another app', async () => {
    const a = createVoiceAnnouncer({ tabId: 'tab-1', fetchClip: async () => null });
    a.setEnabled(true);
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('tab-1');
    expect(a.announce(checkpoint('c1', 'waiting-for-input'))).toBe(true);
    await flush();
    expect(synth.spoken).toEqual([{ text: 'Alpha sprint is waiting for your input.', lang: 'en' }]);
    a.dispose();
  });

  it('coordinates two tabs so only the owning tab requests clips and switching rooms hands over', async () => {
    const fetch1 = vi.fn(async () => null);
    const fetch2 = vi.fn(async () => null);
    const fetchB = vi.fn(async () => null);
    const tab1 = createVoiceAnnouncer({ tabId: 'room-a-1', fetchClip: fetch1 });
    tab1.setEnabled(true);

    const tab2 = createVoiceAnnouncer({ tabId: 'room-a-2', fetchClip: fetch2 });
    const ev = checkpoint('same-id', 'worker-finished', 'Board A');
    expect(tab1.announce(ev)).toBe(false);
    expect(tab2.announce(ev)).toBe(true);
    await flush();
    expect(fetch1).not.toHaveBeenCalled();
    expect(fetch2).toHaveBeenCalledOnce();
    expect(synth.spoken).toEqual([{ text: 'The worker has finished on Board A.', lang: 'en' }]);

    const roomB = createVoiceAnnouncer({ tabId: 'room-b-1', fetchClip: fetchB });
    expect(tab1.announce(checkpoint('a-next', 'ready-for-auto-dev', 'Board A'))).toBe(false);
    expect(tab2.announce(checkpoint('a-next', 'ready-for-auto-dev', 'Board A'))).toBe(false);
    expect(roomB.announce(checkpoint('b-next', 'sprint-finished', 'Board B'))).toBe(true);
    await flush();
    expect(fetch1).not.toHaveBeenCalled();
    expect(fetch2).toHaveBeenCalledOnce();
    expect(fetchB).toHaveBeenCalledOnce();
    expect(synth.spoken).toEqual([
      { text: 'The worker has finished on Board A.', lang: 'en' },
      { text: 'The sprint is finished on Board B.', lang: 'en' },
    ]);

    tab1.dispose();
    tab2.dispose();
    roomB.dispose();
  });

  it('cancels speech immediately when observing a new owner in localStorage during a checkpoint before ownership notifications arrive', async () => {
    const oldTab = createVoiceAnnouncer({ tabId: 'room-a', fetchClip: async () => null });
    oldTab.setEnabled(true);
    expect(oldTab.announce(checkpoint('c1', 'worker-started', 'Board A'))).toBe(true);
    await flush();
    expect(synth.cancelled).toBe(0);

    localStorage.setItem(VOICE_ACTIVE_TAB_KEY, 'room-b');
    expect(oldTab.announce(checkpoint('c2', 'worker-finished', 'Board A'))).toBe(false);
    expect(synth.cancelled).toBe(1);

    const peerChannel = new FakeBroadcastChannel('agent-room:voice-announcements');
    peerChannel.postMessage({ type: 'claim', tabId: 'room-b' });
    window.dispatchEvent(new StorageEvent('storage', {
      key: VOICE_ACTIVE_TAB_KEY,
      oldValue: 'room-a',
      newValue: 'room-b',
    }));
    expect(synth.cancelled).toBe(1);

    peerChannel.close();
    oldTab.dispose();
  });

  it('does not let a visible tab in an unfocused window claim ownership on load, reload, or visibilitychange, and preserves ownership when switching apps', async () => {
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const activeTab = createVoiceAnnouncer({ tabId: 'focused-room', fetchClip: async () => null });
    activeTab.setEnabled(true);

    hasFocusSpy.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('focused-room');
    expect(activeTab.announce(checkpoint('app-switch', 'worker-started', 'Focused Board'))).toBe(true);

    setVisibility('visible');
    const unfocusedTab = createVoiceAnnouncer({ tabId: 'unfocused-window-tab', fetchClip: async () => null });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('focused-room');
    expect(unfocusedTab.announce(checkpoint('c-unfocused', 'ready-for-auto-dev', 'Other Board'))).toBe(false);
    expect(activeTab.announce(checkpoint('c-still-focused', 'worker-finished', 'Focused Board'))).toBe(true);

    const cancelsBeforeFocus = synth.cancelled;
    hasFocusSpy.mockReturnValue(true);
    unfocusedTab.claimActive();
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('unfocused-window-tab');
    expect(synth.cancelled).toBe(cancelsBeforeFocus + 1);
    expect(unfocusedTab.announce(checkpoint('c-now-focused', 'ready-for-auto-dev', 'Other Board'))).toBe(true);
    await flush();

    activeTab.dispose();
    unfocusedTab.dispose();
    hasFocusSpy.mockRestore();
  });
});

describe('room page voice switch', () => {
  it('defaults off, toggles on, speaks live checkpoint events, and never replays on reset', async () => {
    const user = userEvent.setup();
    render(<App version="one" refresh={vi.fn()} />);
    const source = FakeEvents.latest;
    source.send({ type: 'reset', webVersion: 'one', room: { board: 'A room', folder: '/tmp/room-a' }, messages: [] });

    const toggle = screen.getByRole('switch', { name: 'Voice announcements' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    source.send(checkpoint('before-on', 'worker-started', 'Sprint 1'));
    await flush();
    expect(synth.spoken).toEqual([]);

    await user.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    source.send(checkpoint('live-1', 'worker-failed-auto-dev-paused', 'Sprint 1', 'en'));
    await flush();
    expect(synth.spoken).toEqual([{ text: 'The worker failed on Sprint 1. Auto dev is paused.', lang: 'en' }]);

    source.send({ type: 'reset', webVersion: 'one', room: { board: 'A room', folder: '/tmp/room-a' }, messages: [] });
    await flush();
    expect(synth.spoken).toEqual([{ text: 'The worker failed on Sprint 1. Auto dev is paused.', lang: 'en' }]);

    await user.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(synth.cancelled).toBeGreaterThanOrEqual(1);
    source.send(checkpoint('after-off', 'worker-finished', 'Sprint 1'));
    await flush();
    expect(synth.spoken).toEqual([{ text: 'The worker failed on Sprint 1. Auto dev is paused.', lang: 'en' }]);
  });
});
