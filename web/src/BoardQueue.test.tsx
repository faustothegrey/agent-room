import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { withBoardPolicy } from './test-policy';
import type { QueueJob } from '../../src/contract';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent)); }
}

const folder = '/room';
const alpha = '2026-12-12-alpha';

let jobs: QueueJob[];
let queuePosts: { action: string; [k: string]: unknown }[];
let startError: string | null;

const makeJob = (overrides: Partial<QueueJob>): QueueJob => ({
  id: '2026-12-12-job.md',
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
  jobs = [
    makeJob({ id: 'a.md', kind: 'sprint', title: 'First sprint', why: 'Why first', body: 'First exact prompt' }),
    makeJob({ id: 'b.md', kind: 'research', title: 'Second research', why: 'Why second', researchKind: { deep: true, theoretical: false }, body: 'Second exact prompt' }),
  ];
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '__queue' && (!init?.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ jobs }), text: async () => JSON.stringify({ jobs }) };
    }
    if (url === '__queue' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}'));
      queuePosts.push(body);
      if (body.action === 'reorder') {
        const byId = new Map(jobs.map((j) => [j.id, j]));
        jobs = (body.order as string[]).map((id) => byId.get(id)!).filter(Boolean);
        return { ok: true, status: 200, json: async () => ({ jobs }), text: async () => '' };
      }
      if (body.action === 'add') {
        const added = makeJob({
          id: 'added.md',
          kind: body.kind,
          title: body.title,
          why: body.why ?? '',
          from: body.from ?? '',
          researchKind: body.researchKind ?? { deep: false, theoretical: false },
          body: body.body,
        });
        jobs = [...jobs, added];
        return { ok: true, status: 200, json: async () => ({ id: added.id, jobs }), text: async () => '' };
      }
      if (body.action === 'edit') {
        jobs = jobs.map((j) => (j.id === body.id ? { ...j, kind: body.kind, title: body.title, why: body.why ?? '', from: body.from ?? '', researchKind: body.researchKind ?? { deep: false, theoretical: false }, body: body.body } : j));
        return { ok: true, status: 200, json: async () => ({ jobs }), text: async () => '' };
      }
      if (body.action === 'drop') {
        jobs = jobs.filter((j) => j.id !== body.id);
        return { ok: true, status: 200, json: async () => ({ jobs }), text: async () => '' };
      }
      if (body.action === 'start') {
        const current = jobs.find((j) => j.id === body.id);
        if (current && body.expectedBody !== current.body) {
          const payload = {
            changed: true,
            job: current,
            jobs,
            error: 'This job changed since you opened Start. Review the updated text below and confirm again.',
          };
          return { ok: false, status: 409, text: async () => JSON.stringify(payload), json: async () => payload };
        }
        if (current && current.pendingStatus === 'sending' && !body.forceResend) {
          const payload = {
            ambiguous: true,
            boardRef: current.pendingBoard,
            job: current,
            jobs,
            error: 'This may already have been sent. Check the board before sending again.',
          };
          return { ok: false, status: 409, text: async () => JSON.stringify(payload), json: async () => payload };
        }
        if (startError) {
          jobs = jobs.map((j) => (j.id === body.id ? { ...j, pendingBoard: 'discussions/2026-12-12-first-sprint', pendingStatus: 'created' } : j));
          return { ok: false, status: 400, text: async () => startError, json: async () => ({}) };
        }
        jobs = jobs.filter((j) => j.id !== body.id);
        return { ok: true, status: 200, json: async () => ({ ok: true, boardRef: current?.pendingBoard ?? 'discussions/2026-12-12-first-sprint', url: '/r/new/__room', jobs }), text: async () => '' };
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
  jobs = [...jobs, makeJob({ id: 'c.md', kind: 'workbench', title: 'Agent added job', body: 'Run fix' })];
  Source.current.send({ type: 'queue' });
  await screen.findByRole('button', { name: /Agent added job/ });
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
  await user.click(screen.getByRole('button', { name: 'Add queued job' }));
  const dialog = screen.getByRole('dialog', { name: 'Add queued job' });
  const kindSelect = within(dialog).getByLabelText('Board kind') as HTMLSelectElement;
  expect([...kindSelect.options].map((o) => o.value)).toEqual(['sprint', 'workbench', 'research', 'brainstorm']);
  await user.selectOptions(kindSelect, 'research');
  const deepCheck = within(dialog).getByLabelText('Deep') as HTMLInputElement;
  const theoryCheck = within(dialog).getByLabelText('Theoretical') as HTMLInputElement;
  expect(deepCheck.checked).toBe(false);
  expect(theoryCheck.checked).toBe(false);
  await user.click(deepCheck);
  await user.type(within(dialog).getByLabelText('Title'), 'New research job');
  await user.type(within(dialog).getByLabelText('Opening message'), 'Investigate queue UX.');
  await user.click(within(dialog).getByRole('button', { name: 'Add job' }));
  await waitFor(() => expect(queuePosts.at(-1)).toMatchObject({
    action: 'add',
    kind: 'research',
    title: 'New research job',
    researchKind: { deep: true, theoretical: false },
    body: 'Investigate queue UX.',
  }));

  // Edit opens the same form pre-filled with the job's fields.
  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  const editDialog = screen.getByRole('dialog', { name: 'Edit queued job' });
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

  // Drop removes a job.
  await user.click(screen.getByLabelText('Queue actions for New research job'));
  await user.click(screen.getByRole('button', { name: 'Drop' }));
  await waitFor(() => expect(queuePosts.at(-1)).toEqual({ action: 'drop', id: 'added.md' }));
});

it('Start shows the exact text to send, keeps the job on failure, and navigates on acceptance', async () => {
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

it('Start refreshes the dialog and asks to confirm again when the job text changed since preview', async () => {
  const { navigate } = setup();
  await screen.findByLabelText('Queue actions for First sprint');
  const user = userEvent.setup();

  await user.click(screen.getByLabelText('Queue actions for First sprint'));
  await user.click(screen.getByRole('button', { name: 'Start' }));
  const dialog = screen.getByRole('dialog', { name: 'Start First sprint' });
  expect(within(dialog).getByText('First exact prompt')).toBeTruthy();

  // Simulate the job file changing on disk before confirmation.
  jobs = jobs.map((j) => (j.id === 'a.md' ? { ...j, body: 'Changed prompt on disk' } : j));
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
  jobs = [
    makeJob({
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
  await screen.findByRole('button', { name: 'Add queued job' });
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Add queued job' }));
  const dialog = screen.getByRole('dialog', { name: 'Add queued job' });
  const kindSelect = within(dialog).getByLabelText('Board kind') as HTMLSelectElement;
  expect([...kindSelect.options].map((o) => o.value)).toEqual(['analysis', 'research', 'brainstorm']);
});
