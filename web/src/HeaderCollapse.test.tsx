import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { withBoardPolicy } from './test-policy';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(withBoardPolicy(data)) } as MessageEvent)); }
}

const room = {
  folder: '/Users/me/projects/my-room/',
  board: 'Live',
  active: 'discussions/2026-12-30-live',
  started: true,
  brainstorm: false,
  research: false,
  workbench: false,
  open: [] as object[],
  code: null as object | null,
};
const reply = (status: number, body: unknown = '') => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => typeof body === 'string' ? body : JSON.stringify(body),
  json: async () => body,
});
const setWidth = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
};
const reset = (extra: object = {}) => Source.current.send({ type: 'reset', room, messages: [], worker: [], input: true, workInput: true, ...extra });

let answer: (url: string, init?: RequestInit) => unknown;
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => answer(url, init));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  setWidth(1024);
  answer = (url) => url === '__health' ? new Promise(() => {}) : reply(204);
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

it('starts expanded above 600px and collapsed at 600px or less when nothing is saved', () => {
  setWidth(1024);
  render(<App version="one" refresh={() => {}} />);
  reset();
  let toggle = screen.getByRole('button', { name: 'Collapse header' });
  expect(toggle.textContent).toBe('▴');
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(document.getElementById('header')?.hidden).toBe(false);
  expect(document.querySelector('.app')?.classList.contains('header-collapsed')).toBe(false);
  cleanup();

  setWidth(600);
  render(<App version="one" refresh={() => {}} />);
  reset();
  toggle = screen.getByRole('button', { name: 'Expand header' });
  expect(toggle.textContent).toBe('▾');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(document.getElementById('header')?.hidden).toBe(true);
  expect(document.querySelector('.app')?.classList.contains('header-collapsed')).toBe(true);
  cleanup();

  setWidth(360);
  render(<App version="one" refresh={() => {}} />);
  reset();
  expect(document.getElementById('header')?.hidden).toBe(true);
  expect(screen.getByRole('button', { name: 'Expand header' }).getAttribute('aria-expanded')).toBe('false');
});

it('toggles the header, remembers the choice in localStorage, and works while peeking or with a service open', () => {
  setWidth(1024);
  render(<App version="one" refresh={() => {}} />);
  reset();
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  expect(localStorage.getItem('agent-room:header-collapsed')).toBe('1');
  expect(document.getElementById('header')?.hidden).toBe(true);
  cleanup();

  // Saved collapsed choice wins on wide screen
  setWidth(1200);
  render(<App version="one" refresh={() => {}} />);
  reset();
  expect(document.getElementById('header')?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Expand header' }));
  expect(localStorage.getItem('agent-room:header-collapsed')).toBe('0');
  expect(document.getElementById('header')?.hidden).toBe(false);
  cleanup();

  // Saved expanded choice wins on narrow screen
  setWidth(360);
  render(<App version="one" refresh={() => {}} />);
  reset();
  expect(document.getElementById('header')?.hidden).toBe(false);

  // Works while peeking
  reset({ peek: { name: 'old', title: 'Old', path: 'discussions/archive/old' } });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  expect(document.getElementById('header')?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Expand header' }));
  expect(document.getElementById('header')?.hidden).toBe(false);

  // Works with a service open (open via Menu on narrow screen)
  fireEvent.click(screen.getByRole('button', { name: 'Menu' }));
  fireEvent.click(screen.getByRole('button', { name: /Providers/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  expect(document.getElementById('header')?.hidden).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Expand header' }));
  expect(document.getElementById('header')?.hidden).toBe(false);
});

it('shows an amber warning on the collapsed toggle for failures, unseen errors, provider health, and unreachable peers', async () => {
  vi.useFakeTimers();
  let healthMode: 'up' | 'offline' = 'up';
  answer = (url) => url === '__health'
    ? (healthMode === 'offline' ? Promise.reject(new Error('offline')) : { ok: true, status: 200, json: async () => ({ app: 'agent-room', pid: 10, root: '/r', host: 'mac', startedAt: new Date().toISOString(), board: null, pages: 1 }) })
    : reply(204);

  setWidth(1024);
  render(<App version="one" refresh={() => {}} />);
  reset();
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  // An error arriving while the header is open does NOT trigger the warning when later collapsed
  Source.current.send({ type: 'note', text: 'already seen error', error: true });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  let toggle = document.getElementById('header-toggle') as HTMLButtonElement;
  expect(toggle.textContent).toBe('▾');
  expect(toggle.classList.contains('warning')).toBe(false);

  // An error arriving while collapsed triggers the warning; expanding clears it
  Source.current.send({ type: 'note', text: 'new error while collapsed', error: true });
  expect(toggle.textContent).toBe('⚠');
  expect(toggle.classList.contains('warning')).toBe(true);
  expect(toggle.title).toContain('error message');
  expect(toggle.getAttribute('aria-label')).toContain('error message');
  fireEvent.click(toggle);
  expect(document.getElementById('header')?.hidden).toBe(false);
  fireEvent.click(toggle);
  expect(toggle.textContent).toBe('▾');
  expect(toggle.classList.contains('warning')).toBe(false);

  // Pinned agent failure triggers the warning while collapsed
  Source.current.send({ type: 'agent-failure', agent: 'Claude', error: 'timed out' });
  expect(toggle.textContent).toBe('⚠');
  expect(toggle.classList.contains('warning')).toBe(true);
  expect(toggle.title).toContain('Claude failed');
  // Clicking expands the header; dismissing clears the failure
  fireEvent.click(toggle);
  expect(document.getElementById('header')?.hidden).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss pinned error' }));
  fireEvent.click(toggle);
  expect(toggle.textContent).toBe('▾');

  // Provider health warning triggers the warning while collapsed
  Source.current.send({ type: 'monitor', monitor: { claude: { login: { state: 'out' }, running: 0, leftovers: [], inRoom: true } } });
  expect(toggle.textContent).toBe('⚠');
  expect(toggle.title).toContain('provider health warning');
  Source.current.send({ type: 'monitor', monitor: { claude: { login: { state: 'ok', expiresAt: null }, running: 0, leftovers: [], inRoom: true } } });
  expect(toggle.textContent).toBe('▾');

  // Unreachable peer triggers the warning, and hides when server goes down (reusing peer warning state)
  const replica = {
    node: 'mac',
    addresses: ['127.0.0.1:5566'],
    own: {},
    received: [],
    peers: [{ name: 'linux', address: '10.0.0.2:5566', reachable: false, paired: true }],
  };
  Source.current.send({ type: 'replica', replica });
  expect(toggle.textContent).toBe('⚠');
  expect(toggle.title).toContain('1 peer unreachable');
  healthMode = 'offline';
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(toggle.textContent).toBe('▾');
});

it('keeps the Server menu, #peers dialog, #ask dialog, and busy bar outside the hidden header', async () => {
  const user = userEvent.setup();
  const pending: { resolve?: (value: unknown) => void } = {};
  answer = (url) => {
    if (url === '__health') return new Promise(() => {});
    if (url === '__newroom') return reply(200, { confirm: true, token: 'tok', folder: '/tmp/new-room' });
    if (url === '__say') return new Promise((resolve) => { pending.resolve = resolve; });
    return reply(204);
  };
  vi.spyOn(window, 'open').mockReturnValue(null);

  setWidth(1024);
  render(<App version="one" refresh={() => {}} />);
  reset({ newRoom: true, replicaOff: 'Replication is off: start the room with --node.' });

  const header = document.getElementById('header')!;

  // Open Peers dialog, then collapse header: #peers must not be inside #header or any [hidden] ancestor
  await user.click(screen.getByRole('button', { name: 'Peers…' }));
  const peersDialog = await screen.findByRole('dialog', { name: 'Peers' });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  expect(header.hidden).toBe(true);
  expect(header.contains(peersDialog)).toBe(false);
  expect(peersDialog.closest('[hidden]')).toBeNull();
  await user.click(within(peersDialog).getByRole('button', { name: 'Close' }));

  // Server menu in the left bar is outside #header and works while collapsed
  const serverMenu = document.getElementById('server-menu')!;
  expect(header.contains(serverMenu)).toBe(false);
  expect(serverMenu.closest('[hidden]')).toBeNull();
  expect(within(serverMenu).getByRole('button', { name: 'Reload' })).toBeTruthy();

  // Open #ask dialog via Open room in folder…, then collapse header: #ask must not be inside #header or any [hidden] ancestor
  fireEvent.click(screen.getByRole('button', { name: 'Expand header' }));
  await user.click(screen.getByRole('button', { name: 'Open room in folder…' }));
  const askDialog = await screen.findByRole('dialog', { name: 'Create a room in /tmp/new-room?' });
  fireEvent.click(screen.getByRole('button', { name: 'Collapse header' }));
  expect(header.hidden).toBe(true);
  expect(header.contains(askDialog)).toBe(false);
  expect(askDialog.closest('[hidden]')).toBeNull();
  await user.click(within(askDialog).getByRole('button', { name: 'Cancel' }));

  // Busy bar stays visible outside #header while collapsed
  vi.useFakeTimers();
  fireEvent.click(within(serverMenu).getByRole('button', { name: 'Reload' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(350); });
  const busy = document.getElementById('busy')!;
  expect(busy).toBeTruthy();
  expect(header.contains(busy)).toBe(false);
  expect(busy.closest('[hidden]')).toBeNull();
  expect(busy.classList.contains('header-collapsed-busy')).toBe(true);
  pending.resolve?.(reply(204));
});

it('marks the activity zone empty only when there are no failures, status lines, or busy workers', () => {
  render(<App version="one" refresh={() => {}} />);
  reset();
  const activity = document.getElementById('disc-zone')!;
  expect(activity.classList.contains('disc-zone-empty')).toBe(true);

  Source.current.send({ type: 'note', text: 'Something happened' });
  expect(activity.classList.contains('disc-zone-empty')).toBe(false);
});
