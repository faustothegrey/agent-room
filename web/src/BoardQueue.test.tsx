import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { withBoardPolicy } from './test-policy';
import type { QueuedBoard } from '../../src/contract';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}

const folder = '/room';
const alpha = '2026-12-12-alpha';

let queuedBoards: QueuedBoard[];
let queuePosts: { action: string; [k: string]: unknown }[];
let startError: string | null;

const makeQueuedBoard = (overrides: Partial<QueuedBoard>): QueuedBoard => ({
  id: '2026-12-12-board.md',
  kind: 'sprint',
  title: 'Follow-up sprint',
  why: 'Keep scope small',
  from: 'discussions/2026-12-12-alpha',
  by: 'Claude',
  date: '2026-12-12',
  researchKind: { deep: false, theoretical: false },
  body: 'Implement step two cleanly.',
  pendingBoard: null,
  pendingStatus: null,
  starting: false,
  ...overrides,
});

function setup(roomOverrides: Record<string, unknown> = {}) {
  const navigate = vi.fn();
  render(<App version="one" refresh={() => {}} navigate={navigate} />);
  Source.current.send(withBoardPolicy({
    type: 'reset',
    room: {
      folder,
      roomType: 'app',
      active: `discussions/${alpha}`,
      board: 'Alpha',
      started: true,
      workbenches: [],
      researches: [],
      analyses: [],
      closedBoards: [],
      checkpoints: [],
      open: [],
      autoDev: { status: null },
      ...roomOverrides,
    },
    messages: [],
    input: true,
    doc: null,
  }));
  return { navigate };
}

beforeEach(() => {
  localStorage.clear();
  queuePosts = [];
  startError = null;
  queuedBoards = [
    makeQueuedBoard({ id: 'a.md', kind: 'sprint', title: 'First sprint', why: 'Why first', body: 'First exact prompt' }),
    makeQueuedBoard({ id: 'b.md', kind: 'research', title: 'Second research', why: 'Why second', researchKind: { deep: true, theoretical: false }, body: 'Second exact prompt' }),
  ];
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '__queue' && (!init?.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ queuedBoards }), text: async () => JSON.stringify({ queuedBoards }) };
    }
    if (url === '__queue' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      queuePosts.push(body);
      if (body.action === 'reorder') {
        const byId = new Map(queuedBoards.map((b) => [b.id, b]));
        queuedBoards = (body.order as string[]).map((id) => byId.get(id)!).filter(Boolean);
        return { ok: true, status: 200, json: async () => ({ queuedBoards }), text: async () => '' };
      }
      if (body.action === 'add') {
        const added = makeQueuedBoard({
          id: 'added.md',
          kind: body.kind,
          title: body.title,
          why: body.why ?? '',
          from: body.from ?? '',
          researchKind: body.researchKind ?? { deep: false, theoretical: false },
          body: body.body,
        });
        queuedBoards = [...queuedBoards, added];
        return { ok: true, status: 200, json: async () => ({ id: added.id, queuedBoards }), text: async () => '' };
      }
      if (body.action === 'edit') {
        queuedBoards = queuedBoards.map((b) => (b.id === body.id ? { ...b, kind: body.kind, title: body.title, why: body.why ?? '', from: body.from ?? '', researchKind: body.researchKind ?? { deep: false, theoretical: false }, body: body.body } : b));
        return { ok: true, status: 200, json: async () => ({ queuedBoards }), text: async () => '' };
      }
      if (body.action === 'drop') {
        queuedBoards = queuedBoards.filter((b) => b.id !== body.id);
        return { ok: true, status: 200, json: async () => ({ queuedBoards }), text: async () => '' };
      }
      if (body.action === 'start') {
        const current = queuedBoards.find((b) => b.id === body.id);
        if (current && body.expectedBody !== current.body) {
          const payload = {
            changed: true,
            queuedBoard: current,
            queuedBoards,
            error: 'This queued board changed since you opened Start. Review the updated text below and confirm again.',
          };
          return { ok: false, status: 409, text: async () => JSON.stringify(payload), json: async () => payload };
        }
        if (current && current.pendingStatus === 'sending' && !body.forceResend) {
          const payload = {
            ambiguous: true,
            boardRef: current.pendingBoard,
            queuedBoard: current,
            queuedBoards,
            error: 'This may already have been sent. Check the board before sending again.',
          };
          return { ok: false, status: 409, text: async () => JSON.stringify(payload), json: async () => payload };
        }
        if (startError) {
          queuedBoards = queuedBoards.map((b) => (b.id === body.id ? { ...b, pendingBoard: 'discussions/2026-12-12-first-sprint', pendingStatus: 'created' } : b));
          return { ok: false, status: 400, text: async () => startError, json: async () => ({}) };
        }
        queuedBoards = queuedBoards.filter((b) => b.id !== body.id);
        return { ok: true, status: 200, json: async () => ({ ok: true, boardRef: current?.pendingBoard ?? 'discussions/2026-12-12-first-sprint', url: '/r/new/__room', queuedBoards }), text: async () => '' };
      }
    }
    const files = [`discussions/${alpha}/notes.md`, 'discussions/queue/a.md', 'discussions/queue/b.md'];
    return {
      ok: true,
      status: 200,
      json: async () => (url.includes('detail=1') ? { files, unviewable: [], branch: null } : files),
      text: async () => '',
    };
  }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows Queue section with kind icons, source board, hover/expand details, and never lists discussions/queue as a board', async () => {
  setup();
  const firstBtn = await screen.findByRole('button', { name: /First sprint/ });
  expect(firstBtn.getAttribute('title')).toContain('Why first');
  expect(firstBtn.getAttribute('title')).toContain('First exact prompt');

  // Each queue row renders its kind icon exactly once (and does not carry the .sprint/.research CSS ::before icon class).
  expect(firstBtn.textContent).toBe('🏃 First sprint');
  expect(firstBtn.classList.contains('sprint')).toBe(false);
  expect(firstBtn.getAttribute('data-kind')).toBe('sprint');
  const secondBtn = screen.getByRole('button', { name: /Second research/ });
  expect(secondBtn.textContent).toBe('🔬 Second research');
  expect(secondBtn.classList.contains('research')).toBe(false);
  expect(secondBtn.getAttribute('data-kind')).toBe('research');

  // discussions/queue/ never appears in Sprints.
  const sprintsSection = screen.getByText('Sprints (1)').closest('details')!;
  expect(within(sprintsSection).queryByText(/queue/i)).toBeNull();

  // Click expands why and opening text.
  const user = userEvent.setup();
  await user.click(firstBtn);
  expect(screen.getByText('Why first')).toBeTruthy();
  expect(screen.getByText('First exact prompt')).toBeTruthy();

  // SSE queue event refreshes automatically.
  queuedBoards = [...queuedBoards, makeQueuedBoard({ id: 'c.md', kind: 'workbench', title: 'Agent added board', body: 'Run fix' })];
  Source.current.send({ type: 'queue' });
  await screen.findByRole('button', { name: /Agent added board/ });
});

it('supports Move up/down, drag reorder, Drop, and + Add / Edit using room-type creation rules', async () => {
  setup();
  await screen.findByLabelText('Queue actions for First sprint');
  const user = userEvent.setup();

  // Move down via row menu.
  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Move First sprint down' }));
  await waitFor(() => expect(queuePosts[0]).toEqual({ action: 'reorder', order: ['b.md', 'a.md'] }));

  // Drag reorder back.
  const handle = screen.getByLabelText('Drag First sprint to reorder');
  const target = screen.getByRole('button', { name: /Second research/ }).closest('.queue-row')!;
  target.getBoundingClientRect = () => ({ top: 0, height: 100 } as DOMRect);
  const data = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: () => 'a.md' };
  const drag = (node: Element, type: string, y: number) => {
    const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientY: y });
    Object.defineProperty(ev, 'dataTransfer', { value: data });
    fireEvent(node, ev);
  };
  drag(handle, 'dragstart', 0);
  drag(target, 'dragover', 10);
  drag(target, 'drop', 10);
  await waitFor(() => expect(queuePosts[1]).toEqual({ action: 'reorder', order: ['a.md', 'b.md'] }));

  // + Add opens form with app room kinds and research Deep/Theoretical toggles (default Feasibility).
  await user.click(screen.getByRole('button', { name: 'Add queued board' }));
  const dialog = screen.getByRole('dialog', { name: 'Add queued board' });
  const kindSelect = within(dialog).getByLabelText('Board kind') as HTMLSelectElement;
  expect([...kindSelect.options].map((o) => o.value)).toEqual(['sprint', 'workbench', 'research', 'brainstorm']);
  await user.selectOptions(kindSelect, 'research');
  const deepCheck = within(dialog).getByLabelText('Deep') as HTMLInputElement;
  const theoryCheck = within(dialog).getByLabelText('Theoretical') as HTMLInputElement;
  expect(deepCheck.checked).toBe(false);
  expect(theoryCheck.checked).toBe(false);
  await user.click(deepCheck);
  await user.type(within(dialog).getByLabelText('Title'), 'New research board');
  await user.type(within(dialog).getByLabelText('Opening message'), 'Investigate queue UX.');
  await user.click(within(dialog).getByRole('button', { name: 'Add queued board' }));
  await waitFor(() => expect(queuePosts.at(-1)).toMatchObject({
    action: 'add',
    kind: 'research',
    title: 'New research board',
    researchKind: { deep: true, theoretical: false },
    body: 'Investigate queue UX.',
  }));

  // Edit opens the same form pre-filled with the queued board's fields.
  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  const editDialog = screen.getByRole('dialog', { name: 'Edit queued board' });
  const titleInput = within(editDialog).getByLabelText('Title') as HTMLInputElement;
  expect(titleInput.value).toBe('First sprint');
  await user.clear(titleInput);
  await user.type(titleInput, 'Edited sprint');
  await user.click(within(editDialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(queuePosts.at(-1)).toMatchObject({
    action: 'edit',
    id: 'a.md',
    title: 'Edited sprint',
  }));

  // Drop removes a queued board.
  await user.click(screen.getByLabelText('Queue actions for New research board'));
  await user.click(screen.getByRole('button', { name: 'Drop' }));
  await waitFor(() => expect(queuePosts.at(-1)).toEqual({ action: 'drop', id: 'added.md' }));
});

it('Start shows the exact text to send, keeps the queued board on failure, and navigates on acceptance', async () => {
  const { navigate } = setup();
  await screen.findByLabelText('Queue actions for First sprint');
  const user = userEvent.setup();

  startError = 'Send failed';
  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Start' }));

  const dialog = screen.getByRole('dialog', { name: 'Start First sprint' });
  expect(within(dialog).getByText('First exact prompt')).toBeTruthy();

  await user.click(within(dialog).getByRole('button', { name: 'Start and send' }));
  await within(dialog).findByText('Send failed');
  expect(navigate).not.toHaveBeenCalled();

  // Retry succeeds and navigates to the created board.
  startError = null;
  await user.click(within(dialog).getByRole('button', { name: 'Start and send' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/r/new/__room'));
  expect(queuePosts.at(-1)).toEqual({ action: 'start', id: 'a.md', expectedBody: 'First exact prompt' });
});

it('Start refreshes the dialog and asks to confirm again when the queued board text changed since preview', async () => {
  const { navigate } = setup();
  await screen.findByLabelText('Queue actions for First sprint');
  const user = userEvent.setup();

  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Start' }));
  const dialog = screen.getByRole('dialog', { name: 'Start First sprint' });
  expect(within(dialog).getByText('First exact prompt')).toBeTruthy();

  // Simulate the queued board file changing on disk before confirmation.
  queuedBoards = queuedBoards.map((b) => (b.id === 'a.md' ? { ...b, body: 'Changed prompt on disk' } : b));
  await user.click(within(dialog).getByRole('button', { name: 'Start and send' }));

  await within(dialog).findByText(/changed since you opened Start/i);
  expect(within(dialog).getByText('Changed prompt on disk')).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();

  // Confirming the updated text succeeds.
  await user.click(within(dialog).getByRole('button', { name: 'Start and send' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/r/new/__room'));
  expect(queuePosts.at(-1)).toEqual({ action: 'start', id: 'a.md', expectedBody: 'Changed prompt on disk' });
});

it('unresolved sending shows "This may already have been sent", links to the board, sends nothing on Start, and requires explicit Send again', async () => {
  queuedBoards = [
    makeQueuedBoard({
      id: 'ambig.md',
      kind: 'sprint',
      title: 'Ambiguous sprint',
      body: 'Send me once.',
      pendingBoard: 'discussions/2026-12-12-ambiguous',
      pendingStatus: 'sending',
    }),
  ];
  const { navigate } = setup();
  await screen.findByText(/This may already have been sent/);
  const rowLink = screen.getByRole('link', { name: 'discussions/2026-12-12-ambiguous' });
  expect(rowLink).toBeTruthy();

  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Queue actions for Ambiguous sprint'));
  await user.click(screen.getByRole('button', { name: 'Start (retry)' }));

  // First Start click opens confirmation without sending anything.
  expect(queuePosts).toEqual([]);
  const dialog = screen.getByRole('dialog', { name: 'Start Ambiguous sprint' });
  expect(within(dialog).getByText(/This may already have been sent/i)).toBeTruthy();
  expect(within(dialog).getByRole('link', { name: 'discussions/2026-12-12-ambiguous' })).toBeTruthy();

  // Clicking Send again sends once with forceResend: true.
  await user.click(within(dialog).getByRole('button', { name: 'Send again' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith('/r/new/__room'));
  expect(queuePosts).toEqual([{ action: 'start', id: 'ambig.md', expectedBody: 'Send me once.', forceResend: true }]);
});

it('offers data-analysis room kinds in + Add for data-analysis rooms', async () => {
  setup({ roomType: 'data-analysis', analysis: true });
  await screen.findByRole('button', { name: 'Add queued board' });
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Add queued board' }));
  const dialog = screen.getByRole('dialog', { name: 'Add queued board' });
  const kindSelect = within(dialog).getByLabelText('Board kind') as HTMLSelectElement;
  expect([...kindSelect.options].map((o) => o.value)).toEqual(['analysis', 'research', 'brainstorm']);
});

it('renders resolved queue source boards as links with a link icon that open like Continued from without expanding the row', async () => {
  queuedBoards = [
    makeQueuedBoard({
      id: 'open.md',
      kind: 'sprint',
      title: 'From open board',
      why: 'Open why',
      from: 'discussions/2026-12-10-open-src',
      source: {
        status: 'available',
        from: 'discussions/2026-12-10-open-src',
        ref: 'discussions/2026-12-10-open-src',
        title: 'Open Source',
        kind: 'sprint',
        url: '/r/src/__room',
        peekRef: '2026-12-10-open-src',
      },
      body: 'Open body',
    }),
    makeQueuedBoard({
      id: 'paused.md',
      kind: 'sprint',
      title: 'From paused board',
      why: 'Paused why',
      from: 'discussions/2026-12-10-paused-src',
      source: {
        status: 'available',
        from: 'discussions/2026-12-10-paused-src',
        ref: 'discussions/2026-12-10-paused-src',
        title: 'Paused Sprint',
        kind: 'sprint',
        url: null,
        peekRef: '2026-12-10-paused-src',
      },
      body: 'Paused body',
    }),
    makeQueuedBoard({
      id: 'archived.md',
      kind: 'workbench',
      title: 'From archived brainstorm',
      why: 'Archived why',
      from: 'brainstorms/2026-12-10-old-idea',
      source: {
        status: 'available',
        from: 'brainstorms/2026-12-10-old-idea',
        ref: 'brainstorms/archive/2026-12-10-old-idea',
        title: 'Old Idea',
        kind: 'brainstorm',
        url: null,
        peekRef: 'brainstorms/archive/2026-12-10-old-idea',
      },
      body: 'Archived body',
    }),
  ];
  const { navigate } = setup({
    open: [{ active: 'discussions/2026-12-10-open-src', current: false, title: 'Open Source', url: '/r/src/__room' }],
  });
  const user = userEvent.setup();
  const fetchSpy = vi.mocked(fetch);

  // Open source -> anchor link with icon; clicking navigates without expanding row or posting __say.
  const openLink = await screen.findByRole('link', { name: 'open src' });
  expect(openLink.getAttribute('href')).toBe('/r/src/__room');
  expect(openLink.querySelector('svg.queue-source-icon')).not.toBeNull();
  await user.click(openLink);
  expect(navigate).toHaveBeenCalledWith('/r/src/__room');
  expect(screen.queryByText('Open body')).toBeNull();
  expect(fetchSpy.mock.calls.some(([url]) => url === '__say')).toBe(false);

  // Paused active source -> button with icon; clicking sends /resume without expanding row.
  const pausedBtn = screen.getByRole('button', { name: 'paused src' });
  expect(pausedBtn.querySelector('svg.queue-source-icon')).not.toBeNull();
  await user.click(pausedBtn);
  await waitFor(() => expect(
    fetchSpy.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(String(init?.body)).text === '/resume 2026-12-10-paused-src'),
  ).toBe(true));
  expect(screen.queryByText('Paused body')).toBeNull();

  // Closed/archived source -> button with icon; clicking sends /peek without expanding row.
  const archivedBtn = screen.getByRole('button', { name: 'old idea' });
  expect(archivedBtn.querySelector('svg.queue-source-icon')).not.toBeNull();
  await user.click(archivedBtn);
  await waitFor(() => expect(
    fetchSpy.mock.calls.some(([url, init]) => url === '__say' && JSON.parse(String(init?.body)).text === '/peek brainstorms/archive/2026-12-10-old-idea'),
  ).toBe(true));
  expect(screen.queryByText('Archived body')).toBeNull();
});

it('a board from the Porch links to the Porch, offers no Send result back, and says in Start that its send-back is ignored', async () => {
  const source = { status: 'available', from: 'porch', ref: 'porch', title: 'The Porch', kind: 'porch', url: null, peekRef: 'porch' } as const;
  queuedBoards = [makeQueuedBoard({ id: 'p.md', kind: 'brainstorm', title: 'Sea edges', from: 'porch', sendBack: true, source, body: 'Explore edges' })];
  setup();
  const user = userEvent.setup(), boards = screen.getByLabelText('Boards');
  const said = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === '__say').map(([, init]) => JSON.parse(String(init!.body)).text);
  const link = await within(boards).findByRole('button', { name: 'The Porch' });
  await user.click(link);
  await waitFor(() => expect(said()).toEqual(['/porch']));

  await user.click(within(boards).getByLabelText('Queue actions for Sea edges'));
  await user.click(within(boards).getByRole('button', { name: 'Start' }));
  const dialog = screen.getByRole('dialog', { name: 'Start Sea edges' });
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  expect(within(dialog).getByText(/Porch takes no results back.*send-back: true is ignored/)).toBeTruthy();
  await user.click(within(dialog).getByRole('button', { name: 'Start and send' }));
  await waitFor(() => expect(queuePosts.find((p) => p.action === 'start')).toBeTruthy());
  expect(queuePosts.find((p) => p.action === 'start')).not.toHaveProperty('sendBack');
});

it('the Porch’s Continued from and queue links go to its page when it is open elsewhere, and Schedule start… says send-back is ignored', async () => {
  const source = { status: 'available', from: 'porch', ref: 'porch', title: 'The Porch', kind: 'porch', url: '/r/porch/__room', peekRef: 'porch' } as const;
  queuedBoards = [makeQueuedBoard({ id: 'p.md', kind: 'brainstorm', title: 'Sea edges', from: 'porch', sendBack: true, source, body: 'Explore edges' })];
  const { navigate } = setup({ continuedFrom: source });
  const user = userEvent.setup();
  const from = screen.getByRole('link', { name: 'Continued from The Porch' });
  expect(from.getAttribute('href')).toBe('/r/porch/__room');
  await user.click(from);
  expect(navigate).toHaveBeenCalledWith('/r/porch/__room');
  const boards = screen.getByLabelText('Boards');
  await user.click(await within(boards).findByLabelText(/actions for Sea edges/i));
  await user.click(within(boards).getByRole('button', { name: 'Schedule start…' }));
  expect(await screen.findByText(/Porch takes no results back.*send-back: true is ignored/)).toBeTruthy();
  expect(screen.queryByText(/Sends its result back/)).toBeNull();
});

it('renders unavailable queue source boards as muted non-clickable text without a link icon', async () => {
  queuedBoards = [
    makeQueuedBoard({
      id: 'gone.md',
      kind: 'sprint',
      title: 'From missing board',
      why: 'Missing why',
      from: 'discussions/2026-12-10-gone-src',
      source: {
        status: 'unavailable',
        from: 'discussions/2026-12-10-gone-src',
      },
      body: 'Missing body',
    }),
  ];
  const { navigate } = setup();
  const user = userEvent.setup();
  const fetchSpy = vi.mocked(fetch);

  const label = await screen.findByText('gone src');
  expect(label.tagName).toBe('SPAN');
  expect(label.classList.contains('queue-source-unavailable')).toBe(true);
  expect(label.getAttribute('title')).toBe('Source unavailable (discussions/2026-12-10-gone-src)');
  expect(label.querySelector('svg.queue-source-icon')).toBeNull();
  expect(screen.queryByRole('link', { name: 'gone src' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'gone src' })).toBeNull();

  await user.click(label);
  expect(navigate).not.toHaveBeenCalled();
  expect(fetchSpy.mock.calls.some(([url]) => url === '__say')).toBe(false);
  expect(screen.queryByText('Missing body')).toBeNull();
});

it('opens Schedule start… with full preview and default now date/time, saves the appointment, and shows time and state on the row', async () => {
  const schedulePosts: Record<string, unknown>[] = [];
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '__schedule' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
      schedulePosts.push(body);
      const saved = {
        id: String(body.queueId),
        title: String(body.title ?? ''),
        startAt: new Date(`${body.date}T${body.time}:00`).toISOString(),
        approved: body.approved,
        state: 'scheduled',
        reason: null,
        running: false,
        lastRun: null,
      };
      return { ok: true, status: 200, json: async () => ({ quotaFloor: 20, tasks: [], queued: [saved] }), text: async () => '' } as Response;
    }
    return baseFetch(url, init);
  });

  setup();
  const user = userEvent.setup();
  await screen.findByText('Second research');

  const menu = screen.getByLabelText('Queue actions for Second research').closest('details')!;
  await user.click(within(menu).getByText('⋯'));
  await user.click(within(menu).getByRole('button', { name: 'Schedule start…' }));

  const dialog = screen.getByRole('dialog', { name: 'Schedule start for Second research' });
  expect(dialog.textContent).toContain('Research board');
  expect(dialog.textContent).toContain('Deep');
  expect(dialog.textContent).toContain('From: discussions/2026-12-12-alpha');
  expect(dialog.textContent).toContain('Second exact prompt');
  const dateInput = within(dialog).getByLabelText('Date (local)') as HTMLInputElement;
  const timeInput = within(dialog).getByLabelText('Time (local)') as HTMLInputElement;
  expect(dateInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(timeInput.value).toMatch(/^\d{2}:\d{2}$/);

  await user.clear(dateInput);
  await user.type(dateInput, '2026-12-20');
  await user.clear(timeInput);
  await user.type(timeInput, '04:30');
  await user.click(within(dialog).getByRole('button', { name: 'Schedule start' }));

  await waitFor(() => expect(schedulePosts.length).toBe(1));
  expect(schedulePosts[0]).toEqual({
    action: 'scheduleQueue',
    queueId: 'b.md',
    title: 'Second research',
    date: '2026-12-20',
    time: '04:30',
    approved: {
      kind: 'research',
      researchKind: { deep: true, theoretical: false },
      from: 'discussions/2026-12-12-alpha',
      body: 'Second exact prompt',
      sendBack: false,
    },
  });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Schedule start for Second research' })).toBeNull());
  expect(await screen.findByText(/⏰ .* · Scheduled/)).toBeTruthy();
});

it('shows delegated agreement on Queue rows', async () => {
  queuedBoards = [
    makeQueuedBoard({
      id: 'delegated.md',
      kind: 'workbench',
      title: 'Delegated fix',
      body: 'Apply fix.',
      schedule: {
        id: 'delegated.md',
        title: 'Delegated fix',
        startAt: '2026-12-20T09:30:00Z',
        approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-alpha', body: 'Apply fix.' },
        state: 'scheduled',
        reason: null,
        running: false,
        lastRun: null,
        delegated: { board: 'discussions/2026-12-12-alpha', boardTitle: 'Alpha' },
      },
    }),
  ];
  setup();
  expect(await screen.findByText(/by agreement on Alpha/)).toBeTruthy();
});

it('supports send-back checkbox in Add/Edit and Start dialog, notes scheduled starts do not send back, and shows/cancels waiting returns in header', async () => {
  const cancelPosts: Record<string, unknown>[] = [];
  const schedulePosts: Record<string, unknown>[] = [];
  queuedBoards = [
    makeQueuedBoard({
      id: 'ret.md',
      kind: 'sprint',
      title: 'Return sprint',
      from: 'discussions/2026-12-12-alpha',
      source: {
        status: 'available',
        from: 'discussions/2026-12-12-alpha',
        ref: 'discussions/2026-12-12-alpha',
        title: 'Alpha',
        kind: 'sprint',
        url: '/r/alpha/__room',
        peekRef: '2026-12-12-alpha',
      },
      sendBack: true,
      body: 'Do child work',
    }),
  ];
  const baseFetch = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === '__cancelreturn' && init?.method === 'POST') {
      cancelPosts.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      return { ok: true, status: 204, json: async () => ({}), text: async () => '' } as Response;
    }
    if (url === '__schedule' && init?.method === 'POST') {
      schedulePosts.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      return { ok: true, status: 200, json: async () => ({ tasks: [], queued: [] }), text: async () => '' } as Response;
    }
    return baseFetch(url, init);
  });

  setup({
    waitingReturns: [
      { id: 'r1', childRef: 'discussions/2026-12-31-child-a', childTitle: 'Child A', childKind: 'sprint', url: '/r/child-a/__room', peekRef: '2026-12-31-child-a' },
      { id: 'r2', childRef: 'discussions/2026-12-31-child-b', childTitle: 'Child B', childKind: 'research', url: null, peekRef: '2026-12-31-child-b' },
    ],
  });
  const user = userEvent.setup();

  // Header shows both waiting children and Cancel posts __cancelreturn.
  const waitingContainer = document.getElementById('disc-waiting-returns')!;
  expect(waitingContainer).toBeTruthy();
  expect(within(waitingContainer).getByRole('link', { name: 'Waiting for Child A' }).getAttribute('href')).toBe('/r/child-a/__room');
  expect(within(waitingContainer).getByRole('button', { name: 'Waiting for Child B' })).toBeTruthy();
  await user.click(within(waitingContainer).getByRole('button', { name: 'Cancel waiting for Child A' }));
  await waitFor(() => expect(cancelPosts).toEqual([{ id: 'r1' }]));

  // Schedule dialog shows "Sends its result back to Alpha." + hint, and includes sendBack: true in approved snapshot.
  await user.click(await screen.findByLabelText('Queue actions for Return sprint'));
  await user.click(screen.getByRole('button', { name: 'Schedule start…' }));
  const schedDialog = screen.getByRole('dialog', { name: 'Schedule start for Return sprint' });
  expect(schedDialog.textContent).toContain('Sends its result back to Alpha.');
  expect(schedDialog.textContent).toContain('Starts one round there if that board is open, idle and above the quota floor. If it has unmerged work, its worker first catches up and reruns the tests.');
  await user.click(within(schedDialog).getByRole('button', { name: 'Schedule start' }));
  await waitFor(() => expect(schedulePosts.length).toBe(1));
  expect((schedulePosts[0].approved as Record<string, unknown>).sendBack).toBe(true);

  // Start dialog pre-ticks "Send result back to Alpha" and sends User's choice (unticking overrides).
  await user.click(screen.getByLabelText('Queue actions for Return sprint'));
  await user.click(screen.getByRole('button', { name: 'Start' }));
  const startDialog = screen.getByRole('dialog', { name: 'Start Return sprint' });
  const startCheck = within(startDialog).getByRole('checkbox', { name: 'Send result back to Alpha' }) as HTMLInputElement;
  expect(startCheck.checked).toBe(true);
  expect(startDialog.textContent).toContain('Starts one round there if that board is open, idle and above the quota floor. If it has unmerged work, its worker first catches up and reruns the tests.');
  await user.click(startCheck);
  expect(startCheck.checked).toBe(false);
  await user.click(within(startDialog).getByRole('button', { name: 'Start and send' }));
  await waitFor(() => expect(queuePosts.some((p) => p.action === 'start' && p.sendBack === false)).toBe(true));

  // When the parent is a workbench, the "Starts one round..." hint is hidden.
  cleanup();
  queuedBoards = [
    makeQueuedBoard({
      id: 'wb-parent.md',
      kind: 'sprint',
      title: 'Child of WB',
      from: 'discussions/2026-12-12-wb',
      source: {
        status: 'available',
        from: 'discussions/2026-12-12-wb',
        ref: 'discussions/2026-12-12-wb',
        title: 'WB Parent',
        kind: 'workbench',
        url: '/r/wb/__room',
        peekRef: '2026-12-12-wb',
      },
      sendBack: true,
      body: 'Work for WB',
    }),
  ];
  setup();
  await user.click(await screen.findByLabelText('Queue actions for Child of WB'));
  await user.click(screen.getByRole('button', { name: 'Start' }));
  const wbStartDialog = screen.getByRole('dialog', { name: 'Start Child of WB' });
  expect(within(wbStartDialog).getByRole('checkbox', { name: 'Send result back to WB Parent' })).toBeTruthy();
  expect(wbStartDialog.textContent).not.toContain('Starts one round there');

  // Retry Start pre-fills from pendingSendBack (overriding the queue file's sendBack).
  cleanup();
  queuedBoards = [
    makeQueuedBoard({
      id: 'retry-ticked.md',
      kind: 'sprint',
      title: 'Retry ticked',
      from: 'discussions/2026-12-12-alpha',
      source: {
        status: 'available',
        from: 'discussions/2026-12-12-alpha',
        ref: 'discussions/2026-12-12-alpha',
        title: 'Alpha',
        kind: 'sprint',
        url: '/r/alpha/__room',
        peekRef: '2026-12-12-alpha',
      },
      sendBack: false,
      pendingBoard: 'discussions/2026-12-31-retry-ticked',
      pendingStatus: 'created',
      pendingSendBack: true,
      body: 'Retry body',
    }),
  ];
  setup();
  await user.click(await screen.findByLabelText('Queue actions for Retry ticked'));
  await user.click(screen.getByRole('button', { name: 'Start (retry)' }));
  const retryDialog = screen.getByRole('dialog', { name: 'Start Retry ticked' });
  const retryCheck = within(retryDialog).getByRole('checkbox', { name: 'Send result back to Alpha' }) as HTMLInputElement;
  expect(retryCheck.checked).toBe(true);
});
