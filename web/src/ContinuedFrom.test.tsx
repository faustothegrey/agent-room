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
    room: { ...baseRoom, continuedFrom: null, trail: null },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  expect(document.getElementById('disc-continued-from')).toBeNull();
  expect(document.getElementById('disc-trail')).toBeNull();
});

it('shows the trail control for both directions, puts later changes first and marked, renders unavailable links muted, and treats titles/reasons as plain text', async () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      trail: {
        earlier: [
          {
            status: 'available',
            verb: 'builds on',
            reason: 'reuses <b>parser</b>',
            from: 'discussions/2026-12-01-parser',
            ref: 'discussions/archive/2026-12-01-parser',
            title: 'Parser <img src=x onerror=alert(1)>',
            kind: 'sprint',
            url: null,
            peekRef: 'archive/2026-12-01-parser',
          },
          {
            status: 'unavailable',
            verb: 'builds on',
            reason: 'old notes',
            from: 'discussions/2026-11-20-deleted',
          },
        ],
        later: [
          {
            status: 'available',
            verb: 'builds on',
            reason: 'reuses the toggle',
            from: 'discussions/2026-12-13-follow-sprint',
            ref: 'discussions/2026-12-20-shortcuts',
            title: 'Keyboard shortcuts',
            kind: 'sprint',
            url: '/r/shortcuts/__room',
            peekRef: '2026-12-20-shortcuts',
          },
          {
            status: 'available',
            verb: 'changes',
            reason: 'default from <hidden> to shown',
            from: 'discussions/2026-12-13-follow-sprint',
            ref: 'discussions/2026-12-21-default',
            title: 'Marks default',
            kind: 'sprint',
            url: null,
            peekRef: '2026-12-21-default',
          },
        ],
      },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const trail = document.getElementById('disc-trail') as HTMLDetailsElement;
  expect(trail).not.toBeNull();
  const summary = trail.querySelector('summary')!;
  expect(summary.textContent).toBe('Trail: 2 earlier · ⚠ changed by 1 of 2 later');

  // Later group comes first (since it has a change), with `changes` entry first and marked.
  const groups = [...trail.querySelectorAll('.trail-group')];
  expect(groups.map((g) => g.getAttribute('data-trail-group'))).toEqual(['later', 'earlier']);
  const laterItems = [...groups[0].querySelectorAll('.trail-item')];
  expect(laterItems[0].classList.contains('changed')).toBe(true);
  expect(laterItems[0].textContent).toContain('⚠ Marks default');
  expect(laterItems[0].textContent).toContain('changes — default from <hidden> to shown');
  expect(laterItems[1].classList.contains('changed')).toBe(false);
  expect(laterItems[1].textContent).toContain('Keyboard shortcuts');

  // Unavailable link is muted non-clickable span with original path on hover.
  const unavailable = groups[1].querySelector('.trail-item.unavailable')!;
  expect(unavailable.tagName).toBe('SPAN');
  expect(unavailable.getAttribute('title')).toBe('discussions/2026-11-20-deleted');

  // Titles and reasons are plain text, never HTML.
  expect(trail.querySelector('img')).toBeNull();
  expect(trail.querySelector('b')).toBeNull();
  expect(groups[1].textContent).toContain('Parser <img src=x onerror=alert(1)>');
  expect(groups[1].textContent).toContain('reuses <b>parser</b>');
});

it('hides Trail when a live board only has the generic Continued from source, but shows it in Peek where Continued from is hidden', () => {
  const genericSource = {
    status: 'available' as const,
    verb: 'continued from' as const,
    reason: null,
    from: 'brainstorms/2026-12-10-idea',
    ref: 'brainstorms/archive/2026-12-10-idea',
    title: 'Archived Idea',
    kind: 'brainstorm' as const,
    url: null,
    peekRef: 'brainstorms/archive/2026-12-10-idea',
  };

  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      continuedFrom: {
        status: 'available',
        from: genericSource.from,
        ref: genericSource.ref,
        title: genericSource.title,
        kind: genericSource.kind,
        url: genericSource.url,
        peekRef: genericSource.peekRef,
      },
      trail: { earlier: [genericSource], later: [] },
    },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  // Live header: Continued from stays visible, Trail is hidden.
  expect(document.getElementById('disc-continued-from')).not.toBeNull();
  expect(document.getElementById('disc-trail')).toBeNull();

  // Peek: Continued from is hidden, Trail shows that source.
  Source.current.send({
    type: 'reset',
    room: { ...baseRoom, continuedFrom: null, trail: null },
    input: true,
    messages: [],
    peek: {
      name: '2026-12-13-follow-sprint',
      ref: 'archive/2026-12-13-follow-sprint',
      path: 'discussions/archive/2026-12-13-follow-sprint',
      kind: 'sprint',
      title: 'Follow sprint',
      messages: [],
      doc: null,
      trail: { earlier: [genericSource], later: [] },
    },
    doc: null,
  });

  expect(document.getElementById('disc-continued-from')).toBeNull();
  const trail = document.getElementById('disc-trail')!;
  expect(trail).not.toBeNull();
  expect(trail.querySelector('summary')!.textContent).toBe('Trail: 1 earlier');
  expect(trail.textContent).toContain('Archived Idea');
});

it('follows a later link from an archived board Peek to the later board target ref (not from)', async () => {
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      closedBoards: ['2026-12-10-archived-origin', '2026-12-21-later-board'],
    },
    input: true,
    messages: [],
    peek: {
      name: '2026-12-10-archived-origin',
      ref: 'archive/2026-12-10-archived-origin',
      path: 'discussions/archive/2026-12-10-archived-origin',
      kind: 'sprint',
      title: 'Archived Origin',
      messages: [],
      doc: null,
      trail: {
        earlier: [],
        later: [
          {
            status: 'available',
            verb: 'changes',
            reason: 'changed the default',
            from: 'discussions/2026-12-10-archived-origin',
            ref: 'discussions/archive/2026-12-21-later-board',
            title: 'Later Board',
            kind: 'sprint',
            url: null,
            peekRef: 'archive/2026-12-21-later-board',
          },
        ],
      },
    },
    doc: null,
  });

  const user = userEvent.setup();
  const trail = document.getElementById('disc-trail') as HTMLDetailsElement;
  expect(trail.querySelector('summary')!.textContent).toBe('Trail: ⚠ changed by 1 later');
  await user.click(trail.querySelector('summary')!);
  const btn = screen.getByRole('button', { name: /Later Board/ });
  await user.click(btn);
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(init.body).text === '/peek archive/2026-12-21-later-board'),
  ).toBe(true));
});

it('puts the trail in Actions menu on phones, including during Peek when regular board actions are hidden', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 600px'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));

  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: {
      ...baseRoom,
      closedBoards: ['2026-12-10-archived-origin', '2026-12-21-later-board'],
    },
    input: true,
    messages: [],
    peek: {
      name: '2026-12-10-archived-origin',
      ref: 'archive/2026-12-10-archived-origin',
      path: 'discussions/archive/2026-12-10-archived-origin',
      kind: 'sprint',
      title: 'Archived Origin',
      messages: [],
      doc: null,
      trail: {
        earlier: [],
        later: [
          {
            status: 'available',
            verb: 'changes',
            reason: 'changed the default',
            from: 'discussions/2026-12-10-archived-origin',
            ref: 'discussions/2026-12-21-later-board',
            title: 'Later Board',
            kind: 'sprint',
            url: null,
            peekRef: '2026-12-21-later-board',
          },
        ],
      },
    },
    doc: null,
  });

  const actions = document.getElementById('actions-menu') as HTMLDetailsElement;
  expect(actions).not.toBeNull();
  const discInfo = document.getElementById('disc-info')!;
  const trail = document.getElementById('disc-trail')!;
  expect(discInfo.contains(trail)).toBe(false);
  expect(actions.contains(trail)).toBe(true);

  const user = userEvent.setup();
  await user.click(actions.querySelector('summary')!);
  await user.click(screen.getByRole('button', { name: /Later Board/ }));
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(init.body).text === '/peek 2026-12-21-later-board'),
  ).toBe(true));
});

it('displays "continues this board" for queue-started boards under Later and keeps "continued from" under Earlier (desktop and phone)', () => {
  const trail = {
    earlier: [
      {
        status: 'available' as const,
        verb: 'continued from' as const,
        reason: null,
        from: 'brainstorms/2026-12-10-origin',
        ref: 'brainstorms/archive/2026-12-10-origin',
        title: 'Earlier Origin',
        kind: 'brainstorm' as const,
        url: null,
        peekRef: 'brainstorms/archive/2026-12-10-origin',
      },
    ],
    later: [
      {
        status: 'available' as const,
        verb: 'continued from' as const,
        reason: null,
        from: 'discussions/2026-12-13-follow-sprint',
        ref: 'discussions/2026-12-15-child',
        title: 'Later Child',
        kind: 'sprint' as const,
        url: null,
        peekRef: '2026-12-15-child',
      },
    ],
  };

  // Desktop
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: { ...baseRoom, trail },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const desktopTrail = document.getElementById('disc-trail')!;
  const desktopEarlier = desktopTrail.querySelector('[data-trail-group="earlier"]')!;
  const desktopLater = desktopTrail.querySelector('[data-trail-group="later"]')!;
  expect(desktopEarlier.querySelector('.trail-verb')?.textContent).toBe('continued from');
  expect(desktopLater.querySelector('.trail-verb')?.textContent).toBe('continues this board');
  cleanup();

  // Phone menu
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 600px'),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  render(<App version="one" refresh={() => {}} navigate={navigateMock} />);
  Source.current.send({
    type: 'reset',
    room: { ...baseRoom, trail },
    input: true,
    messages: [],
    peek: null,
    doc: null,
  });

  const phoneTrail = document.getElementById('disc-trail')!;
  expect(document.getElementById('actions-menu')!.contains(phoneTrail)).toBe(true);
  expect(phoneTrail.querySelector('[data-trail-group="earlier"] .trail-verb')?.textContent).toBe('continued from');
  expect(phoneTrail.querySelector('[data-trail-group="later"] .trail-verb')?.textContent).toBe('continues this board');
});
