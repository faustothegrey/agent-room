import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { App } from './App';
import { withBoardPolicy } from './test-policy';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(withBoardPolicy(data)) } as MessageEvent)); }
}

const folder = '/Users/me/projects/my-room/';
const room = {
  folder,
  board: 'Live',
  active: 'discussions/2026-12-30-live',
  started: true,
  brainstorm: false,
  research: false,
  workbench: false,
  open: [] as object[],
  code: null as object | null,
};
const layoutKey = (board: string) => 'agent-room:board-layout:' + JSON.stringify([folder, board]);
const reply = (status: number, body: unknown = '') => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  json: async () => body,
});
const setWidth = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  act(() => { window.dispatchEvent(new Event('resize')); });
};
const reset = (extra: object = {}) => Source.current.send({ type: 'reset', room, messages: [], worker: [], input: true, workInput: true, ...extra });

let answer: (url: string, init?: RequestInit) => unknown;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init));
const posts = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path).map(([, init]) => JSON.parse(String(init?.body)));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  answer = (url) => {
    if (url === '__health') return new Promise(() => {});
    if (url.includes('detail=1')) return reply(200, { files: ['discussions/2026-12-30-live/notes.md'], unviewable: [] });
    if (url.startsWith('__files')) return reply(200, ['discussions/2026-12-30-live/notes.md']);
    return reply(204);
  };
  fetchMock.mockClear();
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('starts on the conversation at <= 600px and opens/closes the Side pane without losing the draft', () => {
  render(<App version="one" refresh={() => {}} />);
  reset({ messages: [{ speaker: 'Ada', html: '<span class="ref" data-ref="D4">D4</span>' }], doc: 'notes.md' });

  const app = document.querySelector('.app')!;
  expect(app.classList.contains('phone')).toBe(true);
  expect(app.classList.contains('phone-chat')).toBe(true);
  expect(document.getElementById('right')?.hidden).toBe(true);
  expect(document.getElementById('list-panel')?.hidden).toBe(true);
  expect(document.getElementById('control-bar')?.hidden).toBe(true);
  expect(document.getElementById('list-split')).toBeNull();

  // Type a draft, open Side pane via button, close it, and verify draft stays
  const box = document.getElementById('box') as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: 'draft in progress' } });
  fireEvent.click(screen.getByRole('button', { name: 'Open side pane' }));
  expect(app.classList.contains('phone-side')).toBe(true);
  expect(document.getElementById('right')?.hidden).toBe(false);
  expect(document.getElementById('left')?.hasAttribute('inert')).toBe(true);

  fireEvent.click(screen.getByTitle('Close side pane'));
  expect(app.classList.contains('phone-chat')).toBe(true);
  expect(document.getElementById('right')?.hidden).toBe(true);
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('draft in progress');

  // Clicking a [[D4]] reference opens the Side pane
  fireEvent.click(screen.getByText('D4'));
  expect(app.classList.contains('phone-side')).toBe(true);
  expect(document.getElementById('right')?.hidden).toBe(false);
});

it('opens the full-width menu with server status dot, Boards, and services, and returns to conversation', async () => {
  vi.useFakeTimers();
  let healthMode: 'up' | 'down' = 'up';
  answer = (url) => {
    if (url === '__health') {
      return healthMode === 'up'
        ? reply(200, { app: 'agent-room', pid: 10, root: '/r', host: 'mac', startedAt: new Date().toISOString(), board: null, pages: 1 })
        : Promise.reject(new Error('offline'));
    }
    if (url.includes('detail=1')) return reply(200, { files: [], unviewable: [] });
    return reply(204);
  };

  render(<App version="one" refresh={() => {}} />);
  reset();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  const app = document.querySelector('.app')!;
  const menuBtn = document.getElementById('phone-menu-toggle') as HTMLButtonElement;
  expect(menuBtn.getAttribute('aria-label')).toBe('Menu');
  expect(menuBtn.getAttribute('aria-expanded')).toBe('false');
  expect(menuBtn.getAttribute('data-server-state')).toBe('up');

  // Open menu and close it again by tapping ☰
  fireEvent.click(menuBtn);
  expect(app.classList.contains('phone-menu')).toBe(true);
  expect(menuBtn.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById('control-bar')?.hidden).toBe(false);
  fireEvent.click(menuBtn);
  expect(app.classList.contains('phone-chat')).toBe(true);

  // Open Boards from menu, then close Boards to return to conversation
  fireEvent.click(menuBtn);
  fireEvent.click(screen.getByRole('button', { name: /Boards/ }));
  expect(app.classList.contains('phone-boards')).toBe(true);
  expect(document.getElementById('list-panel')?.hidden).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Close boards list' }));
  expect(app.classList.contains('phone-chat')).toBe(true);

  // Open Providers from menu while header is collapsed, expand header, then close Providers
  fireEvent.click(menuBtn);
  fireEvent.click(screen.getByRole('button', { name: /Providers/ }));
  expect(app.classList.contains('phone-service')).toBe(true);
  expect(document.getElementById('services-panel')?.hidden).toBe(false);
  expect(document.getElementById('header')?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Expand header' }));
  expect(document.getElementById('header')?.hidden).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Close services panel' }));
  expect(app.classList.contains('phone-chat')).toBe(true);

  // Server status dot turns down when heartbeat fails
  healthMode = 'down';
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(menuBtn.getAttribute('data-server-state')).toBe('down');
});

it('shows Send button on phones for Discussion and Worker (matching Enter disabled states) and hides it above 600px', async () => {
  // Desktop: no Send button
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  render(<App version="one" refresh={() => {}} />);
  reset();
  expect(document.getElementById('send')).toBeNull();
  expect(document.getElementById('wsend')).toBeNull();

  // Narrow to phone: Discussion has Attach + textarea + Send on one row
  setWidth(360);
  const discRow = document.querySelector('#composer .composer-row')!;
  expect(within(discRow as HTMLElement).getByRole('button', { name: 'Attach files' })).toBeTruthy();
  const sendBtn = document.getElementById('send') as HTMLButtonElement;
  expect(sendBtn.disabled).toBe(true);
  fireEvent.change(document.getElementById('box')!, { target: { value: 'hello agents' } });
  expect(sendBtn.disabled).toBe(false);
  fireEvent.click(sendBtn);
  await act(async () => { await Promise.resolve(); });
  expect(posts('__say')).toEqual([{ text: 'hello agents' }]);

  // Worker tab on a sprint: textarea + Send, NO Attach button
  fireEvent.click(screen.getByRole('tab', { name: /Worker/ }));
  const workRow = document.querySelector('#wcomposer .composer-row')!;
  expect(within(workRow as HTMLElement).queryByRole('button', { name: 'Attach files' })).toBeNull();
  const wsendBtn = document.getElementById('wsend') as HTMLButtonElement;
  expect(wsendBtn.disabled).toBe(true);
  fireEvent.change(document.getElementById('wbox')!, { target: { value: 'run task' } });
  expect(wsendBtn.disabled).toBe(false);
  fireEvent.click(wsendBtn);
  await act(async () => { await Promise.resolve(); });
  expect(posts('__work')).toEqual([{ text: 'run task' }]);

  // Workbench: Worker composer DOES have Attach + textarea + Send
  reset({ room: { ...room, workbench: true } });
  const wbRow = document.querySelector('#wcomposer .composer-row')!;
  expect(within(wbRow as HTMLElement).getByRole('button', { name: 'Attach files' })).toBeTruthy();
  expect(document.getElementById('wsend')).toBeTruthy();
});

it('preserves saved desktop split and open/closed choices across 1280 -> 360 -> 1280 without losing the draft', () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  const savedBoardLayout = { stacked: false, sideClosed: false, left: 620, top: 300 };
  localStorage.setItem(layoutKey('2026-12-30-live'), JSON.stringify(savedBoardLayout));
  localStorage.setItem('agent-room:list-width', '300');
  localStorage.setItem('agent-room:list-collapsed', '0');

  render(<App version="one" refresh={() => {}} />);
  reset();

  const mainPanel = document.getElementById('main-panel')!;
  const app = document.querySelector('.app') as HTMLElement;
  expect(mainPanel.style.getPropertyValue('--left')).toBe('620px');
  expect(app.style.getPropertyValue('--list')).toBe('300px');
  expect(document.getElementById('right')?.hidden).toBe(false);

  // Type a draft before narrowing
  fireEvent.change(document.getElementById('box')!, { target: { value: 'keep this draft' } });

  // Narrow to 360px and switch panes
  setWidth(360);
  expect(app.classList.contains('phone-chat')).toBe(true);
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('keep this draft');
  fireEvent.click(screen.getByRole('button', { name: 'Open side pane' }));
  fireEvent.click(screen.getByTitle('Close side pane'));
  fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  fireEvent.click(screen.getByRole('button', { name: /Boards/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Close boards list' }));
  fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  fireEvent.click(screen.getByRole('button', { name: /Providers/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Close services panel' }));

  // Saved desktop layout and list choices were never overwritten
  expect(JSON.parse(localStorage.getItem(layoutKey('2026-12-30-live'))!)).toEqual(savedBoardLayout);
  expect(localStorage.getItem('agent-room:list-width')).toBe('300');
  expect(localStorage.getItem('agent-room:list-collapsed')).toBe('0');
  expect(localStorage.getItem('agent-room:side-closed')).toBeNull();

  // Widen back to 1280px: desktop split, Boards, Side pane, and draft are all restored
  setWidth(1280);
  expect(app.classList.contains('phone')).toBe(false);
  expect(mainPanel.style.getPropertyValue('--left')).toBe('620px');
  expect(app.style.getPropertyValue('--list')).toBe('300px');
  expect(app.classList.contains('list-collapsed')).toBe(false);
  expect(document.getElementById('right')?.hidden).toBe(false);
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('keep this draft');
});

it('restores desktop Boards open state when Providers was opened on desktop, switched to Boards on phone, then widened', () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
  localStorage.setItem('agent-room:list-collapsed', '0');

  render(<App version="one" refresh={() => {}} />);
  reset();

  const app = document.querySelector('.app') as HTMLElement;
  expect(app.classList.contains('list-collapsed')).toBe(false);

  // Open Providers on desktop (folds Boards temporarily)
  fireEvent.click(screen.getByRole('button', { name: /Providers/ }));
  expect(app.classList.contains('list-collapsed')).toBe(true);

  // Narrow to 360px, open Menu -> Boards
  setWidth(360);
  fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  fireEvent.click(screen.getByRole('button', { name: /Boards/ }));
  expect(app.classList.contains('phone-boards')).toBe(true);

  // Widen back to 1280px: Boards list is restored open
  setWidth(1280);
  expect(app.classList.contains('phone')).toBe(false);
  expect(app.classList.contains('list-collapsed')).toBe(false);
});

it('keeps phone title row to one status+autodev line, hides follow-up pill, and moves Continued from into Actions', () => {
  const navigate = vi.fn();
  const richRoom = {
    ...room,
    allowScheduledFollowUp: true,
    autoDev: { status: 'running', cycle: 1, max: 3, waiting: false },
    continuedFrom: { from: 'discussions/2026-12-20-origin', ref: 'discussions/2026-12-20-origin', kind: 'sprint', title: 'Origin board', status: 'open', url: '/r/my-room/origin/__room' },
  };
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  render(<App version="one" refresh={() => {}} navigate={navigate} />);
  reset({ room: richRoom });

  // Status + auto dev share one #disc-meta line; follow-up pill is absent from title row
  const meta = document.getElementById('disc-meta')!;
  expect(meta).toBeTruthy();
  expect(meta.contains(document.getElementById('disc-status'))).toBe(true);
  expect(meta.contains(document.getElementById('disc-autodev'))).toBe(true);
  expect(document.getElementById('disc-followup')).toBeNull();

  // Continued from lives inside Actions menu and reuses the same handler
  const actionsMenu = document.getElementById('actions-menu')!;
  const discInfo = document.getElementById('disc-info')!;
  const cfLink = document.getElementById('disc-continued-from')!;
  expect(actionsMenu.contains(cfLink)).toBe(true);
  expect(discInfo.contains(cfLink)).toBe(false);
  expect(cfLink.textContent).toBe('Continued from Origin board');
  fireEvent.click(cfLink);
  expect(navigate).toHaveBeenCalledWith('/r/my-room/origin/__room');

  // Above 600px: follow-up pill and Continued from return to #disc-info
  setWidth(1280);
  expect(document.getElementById('disc-meta')).toBeNull();
  expect(document.getElementById('disc-followup')).toBeTruthy();
  expect(discInfo.contains(document.getElementById('disc-continued-from'))).toBe(true);
});

it('keeps Focus mode unchanged at <= 600px (Document and Preview) and preserves the draft', () => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 360 });
  render(<App version="one" refresh={() => {}} />);
  reset({ doc: 'discussions/2026-12-30-live/notes.md' });

  const app = document.querySelector('.app')!;
  fireEvent.change(document.getElementById('box')!, { target: { value: 'draft during focus' } });

  // Open Side pane -> Document -> Focus
  fireEvent.click(screen.getByRole('button', { name: 'Open side pane' }));
  fireEvent.click(screen.getByRole('button', { name: 'Document' }));
  fireEvent.click(document.getElementById('doc-focus')!);

  expect(app.classList.contains('focus-mode')).toBe(true);
  expect(app.classList.contains('phone')).toBe(false);
  expect(document.getElementById('right')?.hidden).toBe(false);
  expect(document.getElementById('send')).toBeNull();
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('draft during focus');

  // Exit Document Focus: back to phone layout with draft kept
  fireEvent.click(document.getElementById('focus-toggle')!);
  expect(app.classList.contains('focus-mode')).toBe(false);
  expect(app.classList.contains('phone')).toBe(true);
  expect(document.getElementById('send')).toBeTruthy();
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('draft during focus');

  // Preview Focus at 360px
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const urlInput = screen.getByLabelText('App address');
  fireEvent.change(urlInput, { target: { value: 'http://localhost:3000' } });
  fireEvent.submit(urlInput.closest('form')!);
  fireEvent.click(screen.getByRole('button', { name: /Focus/ }));

  expect(app.classList.contains('focus-mode')).toBe(true);
  expect(app.classList.contains('focus-preview')).toBe(true);
  expect(app.classList.contains('phone')).toBe(false);
  expect(document.getElementById('right')?.hidden).toBe(false);
  expect(document.getElementById('send')).toBeNull();
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('draft during focus');

  // Exit Preview Focus: draft still kept
  fireEvent.click(document.getElementById('focus-toggle')!);
  expect(app.classList.contains('focus-mode')).toBe(false);
  expect(app.classList.contains('phone')).toBe(true);
  expect((document.getElementById('box') as HTMLTextAreaElement).value).toBe('draft during focus');
});
