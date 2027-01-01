import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { VoiceInputButton, insertTranscript } from './VoiceInputButton';
import { withBoardPolicy } from './test-policy';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(event: object) { act(() => this.onmessage?.({ data: JSON.stringify(withBoardPolicy(event)) } as MessageEvent)); }
}

interface MockTrack {
  stop: ReturnType<typeof vi.fn>;
}

class MockMediaRecorder {
  static instances: MockMediaRecorder[] = [];
  static isTypeSupported = vi.fn((type: string) => type === 'audio/webm;codecs=opus' || type === 'audio/webm');
  static deferStop = false;
  state: 'inactive' | 'recording' = 'inactive';
  mimeType: string;
  stream: MediaStream;
  ondataavailable: ((ev: BlobEvent) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    const finish = () => {
      this.ondataavailable?.({ data: new Blob(['audio-bytes'], { type: this.mimeType }) } as BlobEvent);
      this.onstop?.();
    };
    if (!MockMediaRecorder.deferStop) finish();
    else this.flushStop = finish;
  });
  flushStop: (() => void) | null = null;

  constructor(stream: MediaStream, opts?: MediaRecorderOptions) {
    this.stream = stream;
    this.mimeType = opts?.mimeType || 'audio/webm';
    MockMediaRecorder.instances.push(this);
  }
}

function makeMockStream() {
  const track: MockTrack = { stop: vi.fn() };
  const stream = { getTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

function installVoiceMocks(getUserMediaImpl?: () => Promise<MediaStream>) {
  MockMediaRecorder.instances = [];
  MockMediaRecorder.deferStop = false;
  const tracks: MockTrack[] = [];
  const getUserMedia = vi.fn(getUserMediaImpl ?? (async () => {
    const { stream, track } = makeMockStream();
    tracks.push(track);
    return stream;
  }));
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });
  vi.stubGlobal('MediaRecorder', MockMediaRecorder);
  return { getUserMedia, tracks };
}

function removeVoiceMocks() {
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: undefined,
  });
  vi.stubGlobal('MediaRecorder', undefined);
}

const room = { board: 'Discussion', started: true, active: 'discussions/example', autoDev: { status: null } };
const jsonReply = (data: unknown, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
  text: async () => JSON.stringify(data),
});
const textReply = (status: number, text = '') => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => text,
  json: async () => ({}),
});

const fetchMock = vi.fn();

function setupApp(input = true, active: string | null = room.active, extra: Record<string, unknown> = {}) {
  render(<App version="one" refresh={() => {}} />);
  Source.current.send({ type: 'reset', input, workInput: true, room: { ...room, active, ...extra }, messages: [], busy: false });
}

beforeEach(() => {
  sessionStorage.clear();
  fetchMock.mockReset();
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', (...args: unknown[]) => args[0] === '__health' ? new Promise(() => {}) : fetchMock(...args));
});

afterEach(() => {
  cleanup();
  removeVoiceMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('insertTranscript adds natural spacing and preserves existing and selected text', () => {
  expect(insertTranscript('', 0, 'hello')).toEqual({ value: 'hello', cursor: 5 });
  expect(insertTranscript('hello', 5, 'world')).toEqual({ value: 'hello world', cursor: 11 });
  expect(insertTranscript('hello ', 6, 'world')).toEqual({ value: 'hello world', cursor: 11 });
  expect(insertTranscript('hello world', 5, 'dear')).toEqual({ value: 'hello dear world', cursor: 10 });
  expect(insertTranscript('hello world', 6, 'dear')).toEqual({ value: 'hello dear world', cursor: 10 });
  expect(insertTranscript('alpha\n', 6, 'beta')).toEqual({ value: 'alpha\nbeta', cursor: 10 });
});

it('hides the button when navigator.mediaDevices or MediaRecorder is unavailable', () => {
  removeVoiceMocks();
  setupApp();
  expect(screen.queryByRole('button', { name: 'Hold to talk' })).toBeNull();

  // Only mediaDevices without MediaRecorder -> still hidden.
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: vi.fn() } });
  cleanup();
  setupApp();
  expect(screen.queryByRole('button', { name: 'Hold to talk' })).toBeNull();
});

it('records on hold, transcribes on release, inserts at cursor without sending, and preserves selected/newly typed text', async () => {
  const { tracks } = installVoiceMocks();
  let resolveTranscribe!: (r: unknown) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === '__transcribe') return new Promise((r) => { resolveTranscribe = r; });
    return Promise.resolve(textReply(204));
  });

  setupApp();
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to the agents' });
  const btn = screen.getByRole('button', { name: 'Hold to talk' });

  // Existing text with "hello" selected (selectionStart=0, selectionEnd=5) -> keeps selected text.
  fireEvent.change(box, { target: { value: 'hello world' } });
  box.setSelectionRange(0, 5);

  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  expect(btn.getAttribute('data-state')).toBe('recording');

  now += 500;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(btn.getAttribute('data-state')).toBe('transcribing'));
  expect(tracks[0].stop).toHaveBeenCalledTimes(1);

  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('__transcribe', expect.objectContaining({ method: 'POST' })));
  // Still not sent automatically.
  expect(fetchMock.mock.calls.filter(([u]) => u === '__say')).toHaveLength(0);

  await act(async () => { resolveTranscribe(jsonReply({ text: 'kind' })); });
  await waitFor(() => expect(box.value).toBe('hello kind world'));
  expect(btn.getAttribute('data-state')).toBe('idle');
  expect(fetchMock.mock.calls.filter(([u]) => u === '__say')).toHaveLength(0);
});

it('discards presses under 300 ms and stops automatically at 2 minutes to transcribe', async () => {
  vi.useFakeTimers();
  const { tracks } = installVoiceMocks();
  fetchMock.mockResolvedValue(jsonReply({ text: 'long clip' }));
  const onInsert = vi.fn();
  render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });

  // Short tap (150ms) -> discarded, no fetch.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await act(async () => { await Promise.resolve(); });
  expect(MockMediaRecorder.instances).toHaveLength(1);
  act(() => { vi.advanceTimersByTime(150); });
  fireEvent.pointerUp(btn, { button: 0, pointerId: 1 });
  expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();

  // 2-minute auto-stop -> transcribes automatically.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
  await act(async () => { await Promise.resolve(); });
  expect(MockMediaRecorder.instances).toHaveLength(2);
  await act(async () => {
    vi.advanceTimersByTime(120_000);
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fetchMock).toHaveBeenCalledWith('__transcribe', expect.objectContaining({ method: 'POST' }));
  expect(onInsert).toHaveBeenCalledWith('long clip');
});

it('release before microphone permission records nothing and stops tracks granted later', async () => {
  let grantPermission!: (stream: MediaStream) => void;
  const { stream, track } = makeMockStream();
  installVoiceMocks(() => new Promise((r) => { grantPermission = r; }));
  const onInsert = vi.fn();
  render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });

  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  expect(btn.getAttribute('data-state')).toBe('recording');

  // Release before permission resolves.
  fireEvent.pointerUp(btn, { button: 0, pointerId: 1 });
  expect(btn.getAttribute('data-state')).toBe('idle');

  // Permission resolves later: tracks must be stopped immediately, no MediaRecorder created.
  await act(async () => { grantPermission(stream); await Promise.resolve(); });
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(MockMediaRecorder.instances).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onInsert).not.toHaveBeenCalled();
});

it('cancels active recording on pointercancel, Escape, and unexpected capture loss, and ignores late events', async () => {
  const { tracks } = installVoiceMocks();
  const onInsert = vi.fn();
  render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  // 1. pointercancel with deferred stop (late ondataavailable/onstop must not upload).
  MockMediaRecorder.deferStop = true;
  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 500;
  fireEvent.pointerCancel(btn, { pointerId: 1 });
  expect(btn.getAttribute('data-state')).toBe('idle');
  expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  MockMediaRecorder.instances[0].flushStop?.();
  expect(fetchMock).not.toHaveBeenCalled();

  // 2. Escape cancels active recording.
  MockMediaRecorder.deferStop = false;
  fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(2));
  now += 500;
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(btn.getAttribute('data-state')).toBe('idle');
  expect(tracks[1].stop).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();

  // 3. Unexpected capture loss while recording cancels.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 3 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(3));
  now += 500;
  fireEvent(btn, new Event('lostpointercapture', { bubbles: true }));
  // Also test with matching pointerId.
  const lpc = new Event('lostpointercapture', { bubbles: true }) as PointerEvent;
  Object.defineProperty(lpc, 'pointerId', { value: 3 });
  fireEvent(btn, lpc);
  expect(btn.getAttribute('data-state')).toBe('idle');
  expect(tracks[2].stop).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(onInsert).not.toHaveBeenCalled();
});

it('discards on blur while recording, but ignores blur and capture loss after normal release while transcribing', async () => {
  const { tracks } = installVoiceMocks();
  let resolveTranscribe!: (r: unknown) => void;
  fetchMock.mockImplementation(() => new Promise((r) => { resolveTranscribe = r; }));
  const onInsert = vi.fn();
  render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  // Blur while recording -> cancels.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 500;
  fireEvent.blur(window);
  expect(btn.getAttribute('data-state')).toBe('idle');
  expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();

  // Normal release -> transcribing -> blur AND lostpointercapture must have NO effect.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(2));
  now += 500;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(btn.getAttribute('data-state')).toBe('transcribing'));

  fireEvent.blur(window);
  const lpc = new Event('lostpointercapture', { bubbles: true }) as PointerEvent;
  Object.defineProperty(lpc, 'pointerId', { value: 2 });
  fireEvent(btn, lpc);

  expect(btn.getAttribute('data-state')).toBe('transcribing');
  await act(async () => { resolveTranscribe(jsonReply({ text: 'kept after blur' })); });
  await waitFor(() => expect(onInsert).toHaveBeenCalledWith('kept after blur'));
});

it('supports Space/Enter keyboard hold, ignores key repeat, and stops tracks on unmount', async () => {
  const { tracks } = installVoiceMocks();
  fetchMock.mockResolvedValue(jsonReply({ text: 'from keyboard' }));
  const onInsert = vi.fn();
  const { unmount } = render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  fireEvent.keyDown(btn, { key: ' ', repeat: true });
  expect(MockMediaRecorder.instances).toHaveLength(0);

  fireEvent.keyDown(btn, { key: ' ', repeat: false });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  fireEvent.keyDown(btn, { key: ' ', repeat: true });
  expect(MockMediaRecorder.instances).toHaveLength(1);
  now += 400;
  fireEvent.keyUp(btn, { key: ' ' });
  await waitFor(() => expect(onInsert).toHaveBeenCalledWith('from keyboard'));

  // Start another recording and unmount while active -> tracks stopped.
  fireEvent.keyDown(btn, { key: 'Enter', repeat: false });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(2));
  unmount();
  expect(tracks[1].stop).toHaveBeenCalledTimes(1);
});

it('inserts transcript after a send into both an empty and an already-started new draft', async () => {
  installVoiceMocks();
  let resolveTranscribe!: (r: unknown) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === '__transcribe') return new Promise((r) => { resolveTranscribe = r; });
    return Promise.resolve(textReply(204));
  });

  setupApp();
  const user = userEvent.setup();
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to the agents' });
  const btn = screen.getByRole('button', { name: 'Hold to talk' });
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  // Case 1: Send while transcribing -> box is empty -> transcript lands in empty new draft.
  await user.type(box, 'first message');
  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 400;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(btn.getAttribute('data-state')).toBe('transcribing'));

  await user.type(box, '{Enter}');
  await waitFor(() => expect(box.value).toBe(''));

  await act(async () => { resolveTranscribe(jsonReply({ text: 'second thought' })); });
  await waitFor(() => expect(box.value).toBe('second thought'));

  // Case 2: Send while transcribing, then start typing a new draft -> transcript inserts with spacing.
  fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(2));
  now += 400;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(btn.getAttribute('data-state')).toBe('transcribing'));

  await user.type(box, '{Enter}');
  await waitFor(() => expect(box.value).toBe(''));
  await user.type(box, 'also');

  await act(async () => { resolveTranscribe(jsonReply({ text: 'remember this' })); });
  await waitFor(() => expect(box.value).toBe('also remember this'));
});

it('discards an in-flight transcript when the board changes', async () => {
  installVoiceMocks();
  let resolveTranscribe!: (r: unknown) => void;
  fetchMock.mockImplementation((url: string) => {
    if (url === '__transcribe') return new Promise((r) => { resolveTranscribe = r; });
    return Promise.resolve(textReply(204));
  });

  setupApp();
  const box = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Message to the agents' });
  const btn = screen.getByRole('button', { name: 'Hold to talk' });
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);

  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 400;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(btn.getAttribute('data-state')).toBe('transcribing'));

  // Switch to another board before transcription returns.
  Source.current.send({ type: 'reset', input: true, workInput: true, room: { ...room, active: 'discussions/other' }, messages: [], busy: false });
  expect(btn.getAttribute('data-state')).toBe('idle');

  await act(async () => { resolveTranscribe(jsonReply({ text: 'stale transcript' })); });
  expect(box.value).toBe('');
});

it('shows brief errors for permission denied, no speech, and server reason', async () => {
  // 1. Permission denied.
  installVoiceMocks(() => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })));
  const onInsert = vi.fn();
  const { rerender } = render(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);
  const btn = screen.getByRole('button', { name: 'Hold to talk' });

  fireEvent.pointerDown(btn, { button: 0, pointerId: 1 });
  await screen.findByRole('alert');
  expect(screen.getByRole('alert').textContent).toMatch(/permission denied/i);

  // 2. No speech.
  installVoiceMocks();
  fetchMock.mockResolvedValueOnce(jsonReply({ text: '' }));
  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  rerender(<VoiceInputButton disabled={false} boardKey="b1" onInsert={onInsert} />);

  fireEvent.pointerDown(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 400;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 2 });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/no speech/i));

  // 3. Server reason (503).
  fetchMock.mockResolvedValueOnce(textReply(503, 'LocalTTS is not available.'));
  fireEvent.pointerDown(btn, { button: 0, pointerId: 3 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(2));
  now += 400;
  fireEvent.pointerUp(btn, { button: 0, pointerId: 3 });
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('LocalTTS is not available.'));
  expect(onInsert).not.toHaveBeenCalled();
});

it('renders beside both Discussion and Worker boxes and disables when its box is disabled', async () => {
  installVoiceMocks();
  fetchMock.mockResolvedValue(jsonReply({ text: 'worker task' }));
  setupApp();

  // Discussion box has the button enabled.
  const talkBtn = document.getElementById('talk-voice') as HTMLButtonElement;
  expect(talkBtn).toBeTruthy();
  expect(talkBtn.disabled).toBe(false);

  // Switch to Worker tab: Worker box has the button enabled and inserts into #wbox.
  fireEvent.click(screen.getByRole('tab', { name: 'Worker' }));
  const workBtn = document.getElementById('work-voice') as HTMLButtonElement;
  const wbox = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Instruction to the worker' });
  expect(workBtn).toBeTruthy();
  expect(workBtn.disabled).toBe(false);

  let now = 10_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  fireEvent.pointerDown(workBtn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(MockMediaRecorder.instances).toHaveLength(1));
  now += 400;
  fireEvent.pointerUp(workBtn, { button: 0, pointerId: 1 });
  await waitFor(() => expect(wbox.value).toBe('worker task'));

  // When room ends, both boxes and both voice buttons are disabled.
  Source.current.send({ type: 'ended' });
  expect((document.getElementById('work-voice') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('tab', { name: 'Discussion' }));
  expect((document.getElementById('talk-voice') as HTMLButtonElement).disabled).toBe(true);
});

it('renders compact hold-to-talk buttons beside Discussion and Worker boxes in phone layout', () => {
  installVoiceMocks();
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn((query: string) => ({
    matches: query.includes('max-width: 600px'),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
  try {
    setupApp();
    const talkBtn = document.getElementById('talk-voice');
    expect(talkBtn?.classList.contains('compact')).toBe(true);
    fireEvent.click(screen.getByRole('tab', { name: 'Worker' }));
    const workBtn = document.getElementById('work-voice');
    expect(workBtn?.classList.contains('compact')).toBe(true);
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
