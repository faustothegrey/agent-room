import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { withBoardPolicy } from './test-policy';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(value: object) { act(() => this.onmessage?.({ data: JSON.stringify(withBoardPolicy(value)) } as MessageEvent)); }
}

const baseRoom = {
  folder: '/project',
  active: 'discussions/2026-12-13-follow-sprint',
  board: 'Follow sprint',
  started: true,
  workbenches: [],
  researches: [],
  closedBoards: ['2026-12-10-closed-src'],
  checkpoints: [],
  open: [{ active: 'discussions/2026-12-10-open-src', current: false, title: 'Open Source', url: '/r/src/__room' }],
  autoDev: { status: null },
};

const fetchMock = vi.fn();
const navigateMock = vi.fn();

beforeEach(() => {
  localStorage.clear();
  fetchMock.mockReset();
  navigateMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => ({
    ok: true,
    text: async () => '',
    json: async () => (url.includes('detail=1') ? { files: [], unviewable: [], branch: null } : []),
  }));
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders "Continued from <title>" and navigates to url when the source board is open', async () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      continuedFrom: {
        status: 'available',
        from: 'discussions/2026-12-10-open-src',
        ref: 'discussions/2026-12-10-open-src',
        title: 'Open Source',
        kind: 'sprint',
        url: '/r/src/__room',
        peekRef: '2026-12-10-open-src',
      },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const link = screen.getByRole('link', { name: 'Continued from Open Source' });
  expect(link.getAttribute('href')).toBe('/r/src/__room');
  await userEvent.setup().click(link);
  expect(navigateMock).toHaveBeenCalledWith('/r/src/__room');
  expect(fetchMock.mock.calls.some(([url]) => url === '__say')).toBe(false);
});

it('uses the Continue (/resume) action for a paused active source with no open page', async () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      continuedFrom: {
        status: 'available',
        from: 'discussions/2026-12-10-paused-src',
        ref: 'discussions/2026-12-10-paused-src',
        title: 'Paused Sprint',
        kind: 'sprint',
        url: null,
        peekRef: '2026-12-10-paused-src',
      },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const button = screen.getByRole('button', { name: 'Continued from Paused Sprint' });
  await userEvent.setup().click(button);
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(init.body).text === '/resume 2026-12-10-paused-src'),
  ).toBe(true));
  expect(navigateMock).not.toHaveBeenCalled();
});

it('peeks closed and archived sources via /peek <peekRef> (including on workbenches)', async () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      workbench: true,
      board: 'Follow workbench',
      continuedFrom: {
        status: 'available',
        from: 'brainstorms/2026-12-10-idea',
        ref: 'brainstorms/archive/2026-12-10-idea',
        title: 'Archived Idea',
        kind: 'brainstorm',
        url: null,
        peekRef: 'brainstorms/archive/2026-12-10-idea',
      },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const button = screen.getByRole('button', { name: 'Continued from Archived Idea' });
  await userEvent.setup().click(button);
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(init.body).text === '/peek brainstorms/archive/2026-12-10-idea'),
  ).toBe(true));
});

it('renders non-clickable "Source unavailable" with from tooltip when status is unavailable', () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      continuedFrom: {
        status: 'unavailable',
        from: 'brainstorms/2026-12-10-gone',
      },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const badge = screen.getByText('Source unavailable');
  expect(badge.tagName).toBe('SPAN');
  expect(badge.getAttribute('title')).toContain('brainstorms/2026-12-10-gone');
  expect(screen.queryByRole('button', { name: /Source unavailable/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /Source unavailable/ })).toBeNull();
});

it('renders nothing when continuedFrom is absent or null', () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: { ...baseRoom, continuedFrom: null },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  expect(document.getElementById('disc-continued-from')).toBeNull();
});
