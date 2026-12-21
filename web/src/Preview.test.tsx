import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App, computePreviewCrop } from './App';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}

const room = { folder: '/room/ScienceClick2', active: 'discussions/add-hint-button', started: true };
const reset = (extra: object = {}) => Source.current.send({ type: 'reset', room, input: true, messages: [], doc: null, peek: null, ...extra });

const pointerDown = (el: HTMLElement, x: number, y: number) => { const e = new MouseEvent('pointerdown', { bubbles: true, clientX: x, clientY: y }); Object.defineProperty(e, 'pointerId', { value: 1 }); fireEvent(el, e); };
const pointerDrag = (target: HTMLElement, x: number, y: number) => { const e = new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: y }); Object.defineProperty(e, 'pointerId', { value: 1 }); fireEvent(target, e); };
const pointerUp = (target: HTMLElement, x: number, y: number) => { const e = new MouseEvent('pointerup', { bubbles: true, clientX: x, clientY: y }); Object.defineProperty(e, 'pointerId', { value: 1 }); fireEvent(target, e); };
// Render into preview Focus mode with an optional seeded panel geometry, and return the panel,
// its resize handle, and a geometry reader.
function enterPreviewFocus(seed?: { x: number; y: number; w: number; h: number }) {
  if (seed) localStorage.setItem('agent-room:focus-panel', JSON.stringify(seed));
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));
  const left = document.querySelector('#left') as HTMLElement;
  Object.assign(left, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
  const handle = document.querySelector('#focus-panel-resize') as HTMLElement;
  const geom = () => ({
    x: parseInt(left.style.left, 10), y: parseInt(left.style.top, 10),
    w: parseInt(left.style.width, 10), h: parseInt(left.style.height, 10),
  });
  return { left, handle, geom };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.includes('detail=1') ? { files: [], unviewable: [] } : [],
    text: async () => '',
  })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('keeps normal layout as default, validates preview URLs, and shows the exact script line', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  const main = document.querySelector('main.app') as HTMLElement;
  expect(main.classList.contains('focus-mode')).toBe(false);
  expect(document.querySelector('#preview')?.hasAttribute('hidden')).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(document.querySelector('#preview')?.hasAttribute('hidden')).toBe(false);
  expect(document.querySelector('#preview-script-code')?.textContent).toBe(`<script src="${window.location.origin}/__preview-picker.js"></script>`);

  const input = screen.getByLabelText('App address');
  fireEvent.change(input, { target: { value: 'javascript:alert(1)' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(screen.getByRole('alert').textContent).toMatch(/Only http:\/\/ and https:\/\//);
  expect(document.querySelector('#preview-frame')).toBeNull();

  fireEvent.change(input, { target: { value: 'localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  const frame = screen.getByTitle('App preview frame') as HTMLIFrameElement;
  expect(frame.getAttribute('src')).toBe('http://localhost:3000/');
  expect(localStorage.getItem('agent-room:preview-url:/room/ScienceClick2')).toBe('http://localhost:3000/');

  // Clicking Load again on the same URL forces the iframe to reload (e.g. after the dev server starts).
  const srcSpy = vi.spyOn(frame, 'src', 'set');
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(srcSpy).toHaveBeenCalledWith('http://localhost:3000/');
  expect(screen.getByTitle('App preview frame')).toBe(frame);
  srcSpy.mockRestore();
});

it('shows the room\'s launch command before Load, copies it verbatim, and follows the room shown', async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  const command = 'cd app && PORT=3000 npm run dev -- --host 127.0.0.1 "$@" <in.txt';
  render(<App version="one" refresh={() => {}} />);
  reset({ room: { ...room, previewCommand: command } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(document.querySelector('#preview-frame')).toBeNull();
  expect(document.querySelector('#preview-command-code')?.textContent).toBe(command);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy launch command' })); });
  expect(writeText).toHaveBeenCalledWith(command);
  expect(screen.getByRole('button', { name: 'Copy launch command' }).textContent).toBe('Copied');

  // Another room, without a command: no control. Then a room with its own command.
  reset({ room: { ...room, folder: '/room/Other' } });
  expect(document.querySelector('#preview-command')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Copy launch command' })).toBeNull();
  reset({ room: { ...room, folder: '/room/Third', previewCommand: 'npm start' } });
  expect(document.querySelector('#preview-command-code')?.textContent).toBe('npm start');
});

it('shows Copied only after the clipboard accepts the launch command, and asks for a manual copy otherwise', async () => {
  const command = 'npm run dev';
  render(<App version="one" refresh={() => {}} />);
  reset({ room: { ...room, previewCommand: command } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const copy = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy launch command' })); });
  const manual = /select the command and copy it yourself/;

  // No clipboard API.
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  await copy();
  expect(screen.getByRole('button', { name: 'Copy launch command' }).textContent).toBe('Copy');
  expect(screen.getByRole('status').textContent).toMatch(manual);

  // The write is rejected.
  const rejected = vi.fn(async () => { throw new DOMException('denied', 'NotAllowedError'); });
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: rejected }, configurable: true });
  await copy();
  expect(rejected).toHaveBeenCalledWith(command);
  expect(screen.getByRole('button', { name: 'Copy launch command' }).textContent).toBe('Copy');
  expect(screen.getByRole('status').textContent).toMatch(manual);

  // The write succeeds: Copied, and the manual-copy notice goes away.
  const accepted = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: accepted }, configurable: true });
  await copy();
  expect(accepted).toHaveBeenCalledWith(command);
  expect(screen.getByRole('button', { name: 'Copy launch command' }).textContent).toBe('Copied');
  expect(document.querySelector('#preview-command-error')).toBeNull();
});

it('switches Focus mode on/off without remounting the iframe and collapses/reopens the panel', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000/scenes' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  const frameBefore = screen.getByTitle('App preview frame');

  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));
  const main = document.querySelector('main.app') as HTMLElement;
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(main.classList.contains('focus-collapsed')).toBe(false);
  expect(screen.getByTitle('App preview frame')).toBe(frameBefore);
  expect(document.querySelector('#focus-route')?.textContent).toBe('localhost:3000 · /scenes');

  // Collapse floating panel to edge tab; incoming agent messages count as unread.
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  expect(main.classList.contains('focus-collapsed')).toBe(true);
  const tab = screen.getByRole('button', { name: /Reopen room panel/ });
  Source.current.send({ type: 'message', message: { speaker: 'Claude', html: '<p>Hi</p>' } });
  expect(tab.textContent).toContain('1 new');

  // Click edge tab to reopen; unread count resets.
  fireEvent.click(tab);
  expect(main.classList.contains('focus-collapsed')).toBe(false);

  // Collapse again and reopen via Escape while focus is in the room window.
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  expect(main.classList.contains('focus-collapsed')).toBe(true);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(main.classList.contains('focus-collapsed')).toBe(false);

  // Exit Focus mode returns to normal layout keeping the same iframe instance.
  fireEvent.click(screen.getByRole('button', { name: /Focus \(on\)/ }));
  expect(main.classList.contains('focus-mode')).toBe(false);
  expect(screen.getByTitle('App preview frame')).toBe(frameBefore);
});

it('moves and resizes the floating panel, clamps it to the viewport, and persists it', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  const left = document.querySelector('#left') as HTMLElement;
  Object.assign(left, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
  const bar = document.querySelector('#focus-panel-bar') as HTMLElement;
  const handle = document.querySelector('#focus-panel-resize') as HTMLElement;
  const geom = () => ({ x: parseInt(left.style.left, 10), y: parseInt(left.style.top, 10), w: parseInt(left.style.width, 10), h: parseInt(left.style.height, 10) });
  const saved = () => JSON.parse(localStorage.getItem('agent-room:focus-panel')!);
  const pointer = (type: string, el: HTMLElement, x: number, y: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    fireEvent(el, event);
  };

  // Default geometry sits below the 34px focus bar and left/bottom by the 16px margin.
  const initial = geom();
  expect(initial.x).toBe(16);
  expect(initial.w).toBe(440);
  expect(initial.h).toBe(560);
  expect(initial.y).toBeGreaterThanOrEqual(50);

  // Collapsing must not move the panel (the Collapse button is not a drag start).
  const before = geom();
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  fireEvent.click(screen.getByRole('button', { name: /Reopen room panel/ }));
  expect(geom()).toEqual(before);

  // Dragging by the header bar moves the panel and shields the iframe.
  pointer('pointerdown', bar, 200, 120);
  expect(document.querySelector('main.app')?.classList.contains('panel-dragging')).toBe(true);
  pointer('pointermove', left, 260, 100);
  pointer('pointerup', left, 260, 100);
  expect(document.querySelector('main.app')?.classList.contains('panel-dragging')).toBe(false);
  const moved = geom();
  expect(moved.x).toBe(initial.x + 60);
  expect(moved.y).toBe(initial.y - 20);
  expect(saved()).toEqual(moved);

  // Resizing by the corner handle grows the panel (the handle sits top-right, anchored bottom-left).
  pointer('pointerdown', handle, 500, 500);
  pointer('pointermove', left, 560, 420);
  pointer('pointerup', left, 560, 420);
  const resized = geom();
  expect(resized.w).toBe(moved.w + 60);
  expect(resized.h).toBe(moved.h + 80);
  expect(saved()).toEqual(resized);

  // A viewport smaller than the minimum size takes precedence, keeping the header reachable.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 200 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 200 });
  act(() => window.dispatchEvent(new Event('resize')));
  const tiny = geom();
  expect(tiny.w).toBeLessThan(260);
  expect(tiny.w).toBe(200 - 32);
  expect(tiny.x).toBe(16);
  expect(tiny.y).toBeGreaterThanOrEqual(50);
  expect(saved()).toEqual(tiny);

  // Restore the viewport so later tests see the default 1024×768.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
});

it('drags the floating panel in Document focus mode too', () => {
  render(<App version="one" refresh={() => {}} />);
  reset({ doc: 'notes.md' });
  fireEvent.click(screen.getByRole('button', { name: 'Document' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));
  expect(document.querySelector('main.app')?.classList.contains('focus-document')).toBe(true);

  const left = document.querySelector('#left') as HTMLElement;
  Object.assign(left, { setPointerCapture: vi.fn(), hasPointerCapture: () => true, releasePointerCapture: vi.fn() });
  const bar = document.querySelector('#focus-panel-bar') as HTMLElement;
  const geom = () => ({ x: parseInt(left.style.left, 10), y: parseInt(left.style.top, 10) });
  const before = geom();
  const dispatch = (type: string, el: HTMLElement, x: number, y: number) => {
    const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    fireEvent(el, event);
  };
  dispatch('pointerdown', bar, 100, 100);
  dispatch('pointermove', left, 140, 70);
  dispatch('pointerup', left, 140, 70);
  const after = geom();
  expect(after.x).toBe(before.x + 40);
  expect(after.y).toBe(before.y - 30);
});

it('keeps the bottom-left anchor when resizing below the minimum height', () => {
  const { left, handle, geom } = enterPreviewFocus({ x: 16, y: 100, w: 300, h: 300 });
  const bottom = 100 + 300; // left edge stays 16; bottom edge stays 400
  pointerDown(handle, 0, 0);
  pointerDrag(left, 0, 900); // drag the handle far down: shrink height well below the minimum
  pointerUp(left, 0, 900);
  const g = geom();
  expect(g.x).toBe(16);               // left anchored
  expect(g.h).toBe(180);              // clamped to the minimum height
  expect(g.y + g.h).toBe(bottom);     // bottom anchored (not slid down)
});

it('keeps the bottom-left anchor when growing past the top edge', () => {
  const { left, handle, geom } = enterPreviewFocus({ x: 16, y: 100, w: 300, h: 300 });
  const bottom = 100 + 300;
  pointerDown(handle, 0, 0);
  pointerDrag(left, 0, -10000); // drag the handle far up: grow height past the top edge
  pointerUp(left, 0, -10000);
  const g = geom();
  expect(g.x).toBe(16);
  expect(g.y).toBe(50);               // top clamped to FOCUS_PANEL_TOP
  expect(g.y + g.h).toBe(bottom);     // bottom anchored (not pushed down)
});

it('keeps the bottom-left anchor when growing past the right edge', () => {
  const { left, handle, geom } = enterPreviewFocus({ x: 16, y: 100, w: 300, h: 300 });
  const bottom = 100 + 300;
  pointerDown(handle, 0, 0);
  pointerDrag(left, 10000, 0); // drag the handle far right: grow width past the right edge
  pointerUp(left, 10000, 0);
  const g = geom();
  expect(g.x).toBe(16);                       // left anchored (not slid left)
  expect(g.x + g.w).toBe(1024 - 16);          // right edge clamped to viewport minus margin
  expect(g.y + g.h).toBe(bottom);             // bottom anchored
});

it('re-clamps the panel when entering Focus mode after the window shrank outside Focus', () => {
  localStorage.setItem('agent-room:focus-panel', JSON.stringify({ x: 16, y: 100, w: 900, h: 600 }));
  render(<App version="one" refresh={() => {}} />);
  reset();
  // The window shrinks while Focus mode is off (no resize listener), leaving a stale off-screen geometry.
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 500 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 400 });
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));
  const left = document.querySelector('#left') as HTMLElement;
  const g = { x: parseInt(left.style.left, 10), y: parseInt(left.style.top, 10), w: parseInt(left.style.width, 10), h: parseInt(left.style.height, 10) };
  expect(g.x).toBe(16);
  expect(g.y).toBe(50);
  expect(g.w).toBe(500 - 32);
  expect(g.h).toBe(400 - 50 - 16);
  expect(g.x + g.w).toBeLessThanOrEqual(500);
  expect(g.y + g.h).toBeLessThanOrEqual(400);
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: 768 });
});

it('accepts route updates only from the configured app origin and active preview frame', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  const frame = screen.getByTitle('App preview frame') as HTMLIFrameElement;
  const fakeOtherWindow = {} as Window;

  // Wrong origin with matching source: ignored.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://evil.example:3000',
      source: frame.contentWindow,
      data: { type: 'agent-room:preview-route', route: '/hijacked' },
    }));
  });
  expect(document.querySelector('#focus-route')?.textContent).toBe('localhost:3000 · /');

  // Matching origin with wrong source: ignored.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://localhost:3000',
      source: fakeOtherWindow,
      data: { type: 'agent-room:preview-route', route: '/spoofed' },
    }));
  });
  expect(document.querySelector('#focus-route')?.textContent).toBe('localhost:3000 · /');

  // Matching origin and active preview frame: accepted.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://localhost:3000',
      source: frame.contentWindow,
      data: { type: 'agent-room:preview-route', route: '/scenes/solar-system?mode=play' },
    }));
  });
  expect(document.querySelector('#focus-route')?.textContent).toBe('localhost:3000 · /scenes/solar-system?mode=play');
});

it('answers the extension readiness message only from the configured app origin and active preview frame', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  const frame = screen.getByTitle('App preview frame') as HTMLIFrameElement;
  const postSpy = vi.spyOn(frame.contentWindow!, 'postMessage');
  const ready = (origin: string, source: Window | null) => act(() => {
    window.dispatchEvent(new MessageEvent('message', { origin, source, data: { type: 'agent-room:preview-ready', nonce: 'n1' } }));
  });
  ready('http://evil.example:3000', frame.contentWindow);
  ready('http://localhost:3000', {} as Window);
  expect(postSpy).not.toHaveBeenCalled();
  ready('http://localhost:3000', frame.contentWindow);
  expect(postSpy).toHaveBeenCalledTimes(1);
  expect(postSpy).toHaveBeenCalledWith({ type: 'agent-room:preview-ready-ok', nonce: 'n1' }, 'http://localhost:3000');
});

it('computes aligned padded crops across browser zoom and viewport edges', () => {
  // 125% zoom on 2x display: viewport 1000x600 CSS px -> 2500x1500 captured frame pixels (scale = 2.5)
  const crop = computePreviewCrop({ x: 800, y: 120, width: 160, height: 100 }, { width: 1000, height: 600 }, 2500, 1500);
  expect(crop.cropX).toBe(1700); // minW=800 shifts crop left when clamped at right edge 2500
  expect(crop.cropY).toBe(100);
  expect(crop.cropW).toBe(800);
  expect(crop.cropH).toBe(650);
  expect(crop.highlightX).toBe(300);
  expect(crop.highlightY).toBe(200);
  expect(crop.highlightW).toBe(400);
  expect(crop.highlightH).toBe(250);
});

it('arms Point, verifies self-tab capture, reuses stream, attaches marked crop + pointing line, and sends on Send', async () => {
  const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () => url.includes('detail=1') ? { files: [], unviewable: [] } : [],
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchSpy);

  const stopTrack = vi.fn();
  const cropTo = vi.fn(async () => {});
  const track = { readyState: 'live', stop: stopTrack, cropTo, addEventListener: vi.fn() };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  const getDisplayMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia }, configurable: true });
  vi.stubGlobal('CropTarget', { fromElement: vi.fn(async () => ({ id: 'target' })) });
  let edgeTabDuringGrab: Element | null = document.body;
  let collapsedDuringGrab = false;
  const grabFrame = vi.fn(async () => {
    edgeTabDuringGrab = document.querySelector('#focus-edge-tab');
    collapsedDuringGrab = (document.querySelector('main.app') as HTMLElement).classList.contains('focus-collapsed');
    return { width: 2400, height: 1400, close: vi.fn() };
  });
  vi.stubGlobal('ImageCapture', class { grabFrame = grabFrame; });

  const drawImage = vi.fn();
  const strokeRect = vi.fn();
  const fillRect = vi.fn();
  const origCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const el = origCreateElement(tag);
    if (tag === 'canvas') {
      (el as HTMLCanvasElement).getContext = (() => ({ drawImage, strokeRect, fillRect, fillStyle: '', strokeStyle: '', lineWidth: 0 })) as unknown as HTMLCanvasElement['getContext'];
      (el as HTMLCanvasElement).toBlob = (cb) => cb(new Blob(['png-bytes'], { type: 'image/png' }));
    }
    if (tag === 'video') {
      (el as HTMLVideoElement).play = vi.fn(async () => {});
    }
    return el;
  }) as typeof document.createElement);

  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  const frame = screen.getByTitle('App preview frame') as HTMLIFrameElement;
  const postSpy = vi.spyOn(frame.contentWindow!, 'postMessage');
  const main = document.querySelector('main.app') as HTMLElement;

  const pointBtn = () => document.querySelector('#focus-point') as HTMLButtonElement;
  await act(async () => { fireEvent.click(pointBtn()); });
  expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  expect(cropTo).toHaveBeenCalledTimes(1);
  expect(main.classList.contains('focus-collapsed')).toBe(true);
  expect(document.querySelector('#focus-edge-tab')).not.toBeNull();
  expect(postSpy).toHaveBeenCalledWith({ type: 'agent-room:preview-point-start' }, 'http://localhost:3000');

  // Update route via preview-route first, then pick without a route field to verify previewRouteRef is used.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://localhost:3000',
      source: frame.contentWindow,
      data: { type: 'agent-room:preview-route', route: '/scenes/solar-system' },
    }));
  });

  // Simulate pick from the app frame: grabs crop while both panel and edge tab are hidden, attaches image + pointing chip, reopens panel.
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://localhost:3000',
      source: frame.contentWindow,
      data: {
        type: 'agent-room:preview-picked',
        selector: '#term-bank',
        tag: 'div',
        text: 'Term Bank',
        rect: { x: 960, y: 140, width: 220, height: 200 },
        viewport: { width: 1200, height: 700, dpr: 2 },
      },
    }));
  });

  await waitFor(() => expect(main.classList.contains('focus-collapsed')).toBe(false));
  expect(grabFrame).toHaveBeenCalledTimes(1);
  expect(collapsedDuringGrab).toBe(true);
  expect(edgeTabDuringGrab).toBeNull();
  expect(drawImage).toHaveBeenCalledTimes(1);
  expect(strokeRect).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/preview-term-bank\.png/)).toBeTruthy();
  expect(screen.getByTitle('element div "Term Bank" (#term-bank) at /scenes/solar-system')).toBeTruthy();
  // Nothing was sent yet.
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__say'))).toBe(false);

  // Clicking Point a second time reuses the live verified stream without re-prompting.
  await act(async () => { fireEvent.click(pointBtn()); });
  expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  expect(main.classList.contains('focus-collapsed')).toBe(true);

  // Clicking the collapsed edge tab while Point is armed cancels Point and reopens the Focus panel.
  postSpy.mockClear();
  await act(async () => { fireEvent.click(document.querySelector('#focus-edge-tab') as HTMLButtonElement); });
  expect(postSpy).toHaveBeenCalledWith({ type: 'agent-room:preview-point-cancel' }, 'http://localhost:3000');
  expect(pointBtn().getAttribute('aria-pressed')).toBe('false');
  expect(main.classList.contains('focus-collapsed')).toBe(false);

  // Pressing Enter in the message box sends the pointing line + attachment.
  const box = screen.getByLabelText('Message to the agents');
  fireEvent.change(box, { target: { value: 'Add a Hint button here.' } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  await waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__say'))).toBe(true));
  const sayCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('__say'))!;
  const body = JSON.parse((sayCall[1] as RequestInit).body as string);
  expect(body.text).toBe('Add a Hint button here.\n[pointing at: element div "Term Bank" (#term-bank) at /scenes/solar-system]');
  expect(body.files).toHaveLength(1);
  expect(body.files[0].name).toBe('preview-term-bank.png');

  vi.restoreAllMocks();
});

it('stops sharing and falls back to text-only with a notice when another tab is chosen', async () => {
  const stopTrack = vi.fn();
  const cropTo = vi.fn(async () => { throw new DOMException('Wrong tab', 'NotAllowedError'); });
  const track = { readyState: 'live', stop: stopTrack, cropTo, addEventListener: vi.fn() };
  const stream = { getVideoTracks: () => [track], getTracks: () => [track] };
  Object.defineProperty(navigator, 'mediaDevices', { value: { getDisplayMedia: vi.fn(async () => stream) }, configurable: true });
  vi.stubGlobal('CropTarget', { fromElement: vi.fn(async () => ({ id: 'target' })) });

  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  const frame = screen.getByTitle('App preview frame') as HTMLIFrameElement;
  await act(async () => { fireEvent.click(document.querySelector('#focus-point') as HTMLButtonElement); });
  expect(stopTrack).toHaveBeenCalledTimes(1);

  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: 'http://localhost:3000',
      source: frame.contentWindow,
      data: {
        type: 'agent-room:preview-picked',
        selector: '#term-bank',
        tag: 'div',
        text: 'Term Bank',
        rect: { x: 10, y: 10, width: 100, height: 50 },
        viewport: { width: 1200, height: 700, dpr: 1 },
        route: '/scenes',
      },
    }));
  });

  await waitFor(() => expect(screen.getByTitle('element div "Term Bank" (#term-bank) at /scenes')).toBeTruthy());
  expect(screen.queryByText(/preview-term-bank\.png/)).toBeNull();
  expect(screen.getByRole('status').textContent).toMatch(/No image attached: Another tab or screen was selected/);
});

it('keeps Focus mode when Follow mentions is on and an agent names a file, until explicitly clicked', async () => {
  const fetchSpy = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.includes('detail=1') ? { files: ['discussions/add-hint-button/notes.md'], unviewable: [] } : ['discussions/add-hint-button/notes.md'],
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchSpy);
  localStorage.setItem('agent-room.followMentions', '1');

  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  fireEvent.change(screen.getByLabelText('App address'), { target: { value: 'http://localhost:3000' } });
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  const main = document.querySelector('main.app') as HTMLElement;
  expect(main.classList.contains('focus-mode')).toBe(true);

  await act(async () => {
    Source.current.send({ type: 'message', message: { speaker: 'Claude', html: '<p>See notes.md for details.</p>' } });
  });

  // Still in Focus mode; offer button is shown instead of jumping to Document.
  await waitFor(() => expect(screen.getByRole('button', { name: /Show notes\.md/ })).toBeTruthy());
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__show'))).toBe(false);

  // Explicit click on the offer button exits Focus mode and requests __show.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show notes\.md/ })); });
  expect(main.classList.contains('focus-mode')).toBe(false);
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__show'))).toBe(true);
});

it('switches Document Focus on/off without remounting the document iframe, collapses/reopens, and leaves when no document is shown', () => {
  render(<App version="one" refresh={() => {}} />);
  reset({ doc: 'discussions/add-hint-button/notes.md' });
  const frameBefore = screen.getByTitle('Document viewer');
  const main = document.querySelector('main.app') as HTMLElement;

  fireEvent.click(document.querySelector('#doc-focus') as HTMLButtonElement);
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(main.classList.contains('focus-document')).toBe(true);
  expect(main.classList.contains('focus-preview')).toBe(false);
  expect(main.classList.contains('focus-collapsed')).toBe(false);
  expect(screen.getByTitle('Document viewer')).toBe(frameBefore);
  expect(document.querySelector('#focus-route')?.textContent).toBe('discussions/add-hint-button/notes.md');
  expect(document.querySelector('#focus-point')).toBeNull();

  // Collapse floating panel to edge tab; incoming agent messages count as unread.
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  expect(main.classList.contains('focus-collapsed')).toBe(true);
  const tab = screen.getByRole('button', { name: /Reopen room panel/ });
  Source.current.send({ type: 'message', message: { speaker: 'Claude', html: '<p>Updated section 2.</p>' } });
  expect(tab.textContent).toContain('1 new');

  // Reopen via edge tab, collapse again, and reopen via Escape in the room window.
  fireEvent.click(tab);
  expect(main.classList.contains('focus-collapsed')).toBe(false);
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  expect(main.classList.contains('focus-collapsed')).toBe(true);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(main.classList.contains('focus-collapsed')).toBe(false);

  // Exit Document Focus returns to normal layout keeping the same document iframe instance.
  fireEvent.click(screen.getByRole('button', { name: /Focus \(on\)/ }));
  expect(main.classList.contains('focus-mode')).toBe(false);
  expect(main.classList.contains('focus-document')).toBe(false);
  expect(screen.getByTitle('Document viewer')).toBe(frameBefore);

  // Switching to a board with no document shown leaves Document Focus.
  fireEvent.click(document.querySelector('#doc-focus') as HTMLButtonElement);
  expect(main.classList.contains('focus-mode')).toBe(true);
  reset({ doc: null });
  expect(main.classList.contains('focus-mode')).toBe(false);
  expect(main.classList.contains('focus-document')).toBe(false);
});

it('keeps Document Focus on for chat references and file clicks while Follow mentions keeps offering', async () => {
  const fetchSpy = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.includes('detail=1')
      ? { files: ['discussions/add-hint-button/notes.md', 'discussions/add-hint-button/other.md'], unviewable: [] }
      : ['discussions/add-hint-button/notes.md', 'discussions/add-hint-button/other.md'],
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchSpy);
  localStorage.setItem('agent-room.followMentions', '1');

  render(<App version="one" refresh={() => {}} />);
  reset({
    doc: 'discussions/add-hint-button/notes.md',
    messages: [{ speaker: 'Ada', html: '<p>See <span class="ref" data-ref="runs!D4">runs!D4</span></p>' }],
  });
  const main = document.querySelector('main.app') as HTMLElement;
  const frame = screen.getByTitle('Document viewer') as HTMLIFrameElement;
  const postSpy = vi.spyOn(frame.contentWindow!, 'postMessage');

  fireEvent.click(document.querySelector('#doc-focus') as HTMLButtonElement);
  expect(main.classList.contains('focus-document')).toBe(true);

  // Clicking a [[ref]] highlights the document and stays in Document Focus.
  postSpy.mockClear();
  fireEvent.click(screen.getByText('runs!D4'));
  expect(postSpy).toHaveBeenCalledWith({ type: 'agent-room:highlight', ref: 'runs!D4', on: true }, location.origin);
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(main.classList.contains('focus-document')).toBe(true);

  // With Follow mentions on, another file named by an agent is offered without switching.
  await act(async () => {
    Source.current.send({ type: 'message', message: { speaker: 'Claude', html: '<p>Check other.md too.</p>' } });
  });
  await waitFor(() => expect(screen.getByRole('button', { name: /Show other\.md/ })).toBeTruthy());
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__show'))).toBe(false);

  // Clicking the file offer switches the document and stays in Document Focus.
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Show other\.md/ })); });
  expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__show'))).toBe(true);
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(main.classList.contains('focus-document')).toBe(true);

  Source.current.send({ type: 'doc', file: 'discussions/add-hint-button/other.md' });
  expect(main.classList.contains('focus-mode')).toBe(true);
  expect(main.classList.contains('focus-document')).toBe(true);
  expect(document.querySelector('#focus-route')?.textContent).toBe('discussions/add-hint-button/other.md');
});

it('keeps the panel collapsed when pointing in Document Focus and keeps the point in the draft on reopen', async () => {
  const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => ({
    ok: true,
    json: async () => url.includes('detail=1') ? { files: [], unviewable: [] } : [],
    text: async () => '',
  }));
  vi.stubGlobal('fetch', fetchSpy);

  render(<App version="one" refresh={() => {}} />);
  reset({ doc: 'discussions/add-hint-button/notes.md' });
  const main = document.querySelector('main.app') as HTMLElement;
  const frame = screen.getByTitle('Document viewer') as HTMLIFrameElement;

  fireEvent.click(document.querySelector('#doc-focus') as HTMLButtonElement);
  fireEvent.click(screen.getByTitle('Collapse room panel to edge tab'));
  expect(main.classList.contains('focus-collapsed')).toBe(true);

  // Point from the document iframe while collapsed: stays collapsed and records the point.
  act(() => {
    window.dispatchEvent(new MessageEvent('message', {
      origin: location.origin,
      source: frame.contentWindow,
      data: { type: 'agent-room:point', label: '↳ runs!D4', text: 'table cell runs!D4 = 5' },
    }));
  });
  expect(main.classList.contains('focus-collapsed')).toBe(true);

  // Reopen the panel: pointing chip is in the draft and sent on Enter.
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(main.classList.contains('focus-collapsed')).toBe(false);
  expect(screen.getByTitle('table cell runs!D4 = 5')).toBeTruthy();

  const box = screen.getByLabelText('Message to the agents');
  fireEvent.change(box, { target: { value: 'Check this cell.' } });
  await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
  await waitFor(() => expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('__say'))).toBe(true));
  const sayCall = fetchSpy.mock.calls.find(([u]) => String(u).includes('__say'))!;
  const body = JSON.parse((sayCall[1] as RequestInit).body as string);
  expect(body.text).toBe('Check this cell.\n[pointing at: table cell runs!D4 = 5]');
});
