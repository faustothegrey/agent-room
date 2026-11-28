import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}

const room = { folder: '/room/ScienceClick2', active: 'discussions/add-hint-button', started: true };
const reset = (extra: object = {}) => Source.current.send({ type: 'reset', room, input: true, messages: [], doc: null, peek: null, ...extra });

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
