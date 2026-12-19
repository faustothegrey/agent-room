import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CheckpointEvent } from '../../src/contract';
import { App } from './App';
import {
  VOICE_ACTIVE_TAB_KEY,
  VOICE_ENABLED_KEY,
  createVoiceAnnouncer,
  formatCheckpointSentence,
} from './voiceAnnouncements';

class FakeUtterance {
  text: string;
  constructor(text = '') {
    this.text = text;
  }
}

class FakeSpeechSynthesis {
  spoken: string[] = [];
  cancelled = 0;
  paused = false;
  resumed = 0;
  speak = vi.fn((u: FakeUtterance) => {
    this.spoken.push(u.text);
  });
  cancel = vi.fn(() => {
    this.cancelled++;
  });
  resume = vi.fn(() => {
    this.resumed++;
    this.paused = false;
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

const checkpoint = (id: string, kind: CheckpointEvent['kind'], title = 'Alpha sprint'): CheckpointEvent => ({
  type: 'checkpoint',
  id,
  kind,
  board: { name: '2026-12-19-alpha', title },
});

let synth: FakeSpeechSynthesis;

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

beforeEach(() => {
  localStorage.clear();
  FakeBroadcastChannel.channels.clear();
  synth = new FakeSpeechSynthesis();
  setVisibility('visible');
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  vi.stubGlobal('EventSource', FakeEvents);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  FakeBroadcastChannel.channels.clear();
});

describe('formatCheckpointSentence', () => {
  it('formats every checkpoint kind with the board title', () => {
    expect(formatCheckpointSentence(checkpoint('1', 'worker-started', 'Voice'))).toBe('The worker has started on Voice.');
    expect(formatCheckpointSentence(checkpoint('2', 'worker-finished', 'Voice'))).toBe('The worker has finished on Voice.');
    expect(formatCheckpointSentence(checkpoint('3', 'worker-failed', 'Voice'))).toBe('The worker failed on Voice.');
    expect(formatCheckpointSentence(checkpoint('4', 'worker-failed-auto-dev-paused', 'Voice'))).toBe('The worker failed on Voice. Auto dev is paused.');
    expect(formatCheckpointSentence(checkpoint('5', 'waiting-for-input', 'Voice'))).toBe('Voice is waiting for your input.');
    expect(formatCheckpointSentence(checkpoint('6', 'ready-for-auto-dev', 'Voice'))).toBe('Voice is ready for auto dev.');
    expect(formatCheckpointSentence(checkpoint('7', 'auto-dev-paused', 'Voice'))).toBe('Auto dev is paused on Voice.');
    expect(formatCheckpointSentence(checkpoint('8', 'sprint-finished', 'Voice'))).toBe('The sprint is finished on Voice.');
  });
});

describe('createVoiceAnnouncer', () => {
  it('is off by default, persists to localStorage, and cancels speech when turned off', () => {
    const a = createVoiceAnnouncer({ tabId: 'tab-1' });
    expect(a.isEnabled()).toBe(false);
    expect(a.announce(checkpoint('c1', 'worker-started'))).toBe(false);
    expect(synth.spoken).toEqual([]);

    a.setEnabled(true);
    expect(localStorage.getItem(VOICE_ENABLED_KEY)).toBe('1');
    expect(a.announce(checkpoint('c2', 'worker-started'))).toBe(true);
    expect(synth.spoken).toEqual(['The worker has started on Alpha sprint.']);

    a.setEnabled(false);
    expect(localStorage.getItem(VOICE_ENABLED_KEY)).toBe('0');
    expect(synth.cancelled).toBe(1);
    expect(a.announce(checkpoint('c3', 'worker-finished'))).toBe(false);
    expect(synth.spoken).toEqual(['The worker has started on Alpha sprint.']);
    a.dispose();
  });

  it('keeps the last active room tab speaking when switching to another app', () => {
    const a = createVoiceAnnouncer({ tabId: 'tab-1' });
    a.setEnabled(true);
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('tab-1');
    expect(a.announce(checkpoint('c1', 'waiting-for-input'))).toBe(true);
    expect(synth.spoken).toEqual(['Alpha sprint is waiting for your input.']);
    a.dispose();
  });

  it('coordinates two tabs so only the last focused tab speaks once and switching rooms hands over', () => {
    const tab1 = createVoiceAnnouncer({ tabId: 'room-a-1' });
    tab1.setEnabled(true);

    // Second tab opens in foreground and claims active.
    const tab2 = createVoiceAnnouncer({ tabId: 'room-a-2' });
    const ev = checkpoint('same-id', 'worker-finished', 'Board A');
    expect(tab1.announce(ev)).toBe(false);
    expect(tab2.announce(ev)).toBe(true);
    expect(synth.spoken).toEqual(['The worker has finished on Board A.']);

    // Switching to another room's tab hands over.
    const roomB = createVoiceAnnouncer({ tabId: 'room-b-1' });
    expect(tab1.announce(checkpoint('a-next', 'ready-for-auto-dev', 'Board A'))).toBe(false);
    expect(tab2.announce(checkpoint('a-next', 'ready-for-auto-dev', 'Board A'))).toBe(false);
    expect(roomB.announce(checkpoint('b-next', 'sprint-finished', 'Board B'))).toBe(true);
    expect(synth.spoken).toEqual([
      'The worker has finished on Board A.',
      'The sprint is finished on Board B.',
    ]);

    // Turning off in one tab syncs to the others and cancels speech.
    const onChange = vi.fn();
    const tab3 = createVoiceAnnouncer({ tabId: 'room-b-2', onEnabledChange: onChange });
    roomB.setEnabled(false);
    expect(tab3.isEnabled()).toBe(false);
    expect(onChange).toHaveBeenCalledWith(false);
    expect(synth.cancelled).toBeGreaterThanOrEqual(1);

    tab1.dispose();
    tab2.dispose();
    roomB.dispose();
    tab3.dispose();
  });

  it('cancels active or queued speech in the old tab when another room tab takes over', () => {
    const oldTab = createVoiceAnnouncer({ tabId: 'room-a' });
    oldTab.setEnabled(true);
    expect(oldTab.announce(checkpoint('c1', 'worker-started', 'Board A'))).toBe(true);
    expect(synth.cancelled).toBe(0);

    // Another room tab takes over -> old tab cancels its active/queued speech.
    const newTab = createVoiceAnnouncer({ tabId: 'room-b' });
    expect(synth.cancelled).toBe(1);
    expect(oldTab.announce(checkpoint('c2', 'worker-finished', 'Board A'))).toBe(false);
    expect(newTab.announce(checkpoint('c3', 'worker-started', 'Board B'))).toBe(true);

    oldTab.dispose();
    newTab.dispose();
  });

  it('cancels speech immediately when observing a new owner in localStorage during a checkpoint before ownership notifications arrive', () => {
    const oldTab = createVoiceAnnouncer({ tabId: 'room-a' });
    oldTab.setEnabled(true);
    expect(oldTab.announce(checkpoint('c1', 'worker-started', 'Board A'))).toBe(true);
    expect(synth.cancelled).toBe(0);

    // Another tab writes its claim to localStorage before BroadcastChannel/storage notifications arrive.
    localStorage.setItem(VOICE_ACTIVE_TAB_KEY, 'room-b');
    expect(oldTab.announce(checkpoint('c2', 'worker-finished', 'Board A'))).toBe(false);
    expect(synth.cancelled).toBe(1);

    // Delivering the ownership notifications afterward does not cancel a second time.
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

  it('does not let a visible tab in an unfocused window claim ownership on load, reload, or visibilitychange, and preserves ownership when switching apps', () => {
    const hasFocusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const activeTab = createVoiceAnnouncer({ tabId: 'focused-room' });
    activeTab.setEnabled(true);

    // Switch to another app: blur + unfocused + hidden preserves ownership on activeTab.
    hasFocusSpy.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    setVisibility('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('focused-room');
    expect(activeTab.announce(checkpoint('app-switch', 'worker-started', 'Focused Board'))).toBe(true);

    // Another Chrome window is visible on screen, but unfocused (hasFocus() === false).
    setVisibility('visible');
    const unfocusedTab = createVoiceAnnouncer({ tabId: 'unfocused-window-tab' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('focused-room');
    expect(unfocusedTab.announce(checkpoint('c-unfocused', 'ready-for-auto-dev', 'Other Board'))).toBe(false);
    expect(activeTab.announce(checkpoint('c-still-focused', 'worker-finished', 'Focused Board'))).toBe(true);

    // Focusing that window claims ownership and cancels speech in the old tab.
    const cancelsBeforeFocus = synth.cancelled;
    hasFocusSpy.mockReturnValue(true);
    unfocusedTab.claimActive();
    expect(localStorage.getItem(VOICE_ACTIVE_TAB_KEY)).toBe('unfocused-window-tab');
    expect(synth.cancelled).toBe(cancelsBeforeFocus + 1);
    expect(unfocusedTab.announce(checkpoint('c-now-focused', 'ready-for-auto-dev', 'Other Board'))).toBe(true);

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
    expect(synth.spoken).toEqual([]);

    await user.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    source.send(checkpoint('live-1', 'worker-failed-auto-dev-paused', 'Sprint 1'));
    expect(synth.spoken).toEqual(['The worker failed on Sprint 1. Auto dev is paused.']);

    // Reconnect/reload reset never replays earlier checkpoints.
    source.send({ type: 'reset', webVersion: 'one', room: { board: 'A room', folder: '/tmp/room-a' }, messages: [] });
    expect(synth.spoken).toEqual(['The worker failed on Sprint 1. Auto dev is paused.']);

    // Turning off cancels queued/active speech and stays silent.
    await user.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(synth.cancelled).toBeGreaterThanOrEqual(1);
    source.send(checkpoint('after-off', 'worker-finished', 'Sprint 1'));
    expect(synth.spoken).toEqual(['The worker failed on Sprint 1. Auto dev is paused.']);
  });
});
