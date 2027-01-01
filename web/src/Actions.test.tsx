import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const room = { folder: '/room', active: 'discussions/2026-11-01-live', board: 'Live', started: true, multi: true, brainstorm: false, research: false, workbench: false, workbenches: [], researches: [], closedBoards: [], checkpoints: [], open: [], autoDev: { status: null } };
const fetchMock = vi.fn();
const reset = (extra: object = {}, event: object = {}) => Source.current.send({ type: 'reset', room: { ...room, ...extra }, messages: [], input: true, peek: null, doc: null, ...event });
const setup = (extra: object = {}) => { render(<App version="one" refresh={() => {}} />); reset(extra); };
const says = () => fetchMock.mock.calls.filter(([url]) => url === '__say').map(([, init]) => JSON.parse(init.body).text);
const actions = () => document.getElementById('actions-menu')!;
const menuRows = () => Array.from(actions().querySelector('.menu-items')!.children, (row) => row.matches('hr') ? 'divider' : row.textContent?.trim().replace(/\s+/g, ' '));
beforeEach(() => { localStorage.clear(); fetchMock.mockReset(); fetchMock.mockImplementation(async (url: string) => ({ ok: true, text: async () => '', json: async () => url.includes('detail=1') ? { files: [], unviewable: [], branch: null } : [] })); vi.stubGlobal('fetch', fetchMock); vi.stubGlobal('EventSource', Source); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('refreshes worker information on opening Actions and sends Summarize and New research', async () => {
  setup(); const user = userEvent.setup(); await user.click(screen.getByLabelText('Discussion actions'));
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '__workerinfo')).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: 'Summarize' })); await waitFor(() => expect(says()).toContain('/summary'));
  await user.click(screen.getByLabelText('Discussion actions')); await user.click(screen.getByText('New research', { selector: 'button' }));
  await waitFor(() => expect(says()).toContain('/research'));
  expect(screen.queryByText('New analysis', { selector: 'button' })).toBeNull();
  await user.click(screen.getByLabelText('Discussion actions')); await user.click(screen.getByText('New workbench', { selector: 'button' }));
  await waitFor(() => expect(says()).toContain('/workbench'));
});

it('requires two clicks to convert a brainstorm to a discussion or research', async () => {
  setup({ active: 'brainstorms/2026-11-01-idea', brainstorm: true }); const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions')); await user.click(screen.getByRole('button', { name: 'Turn into a sprint' }));
  expect(says()).toEqual([]); await user.click(screen.getByRole('button', { name: 'Click again: it moves to discussions/' }));
  await waitFor(() => expect(says()).toEqual(['/convert brainstorms/2026-11-01-idea']));
  await user.click(screen.getByLabelText('Discussion actions')); await user.click(screen.getByRole('button', { name: 'Turn into research' }));
  expect(says()).toHaveLength(1); await user.click(screen.getByRole('button', { name: 'Click again: it moves to discussions/ as a research board' }));
  await waitFor(() => expect(says()).toContain('/convert brainstorms/2026-11-01-idea research'));
});

it.each([['New sprint', '/new'], ['New brainstorm', '/brainstorm']])('sends %s from Actions immediately in a multi-board room', async (label, command) => {
  setup();
  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(within(actions()).getByRole('button', { name: label }));
  await waitFor(() => expect(says()).toEqual([command]));
});

it.each([['New sprint', '/new'], ['New brainstorm', '/brainstorm']])('confirms %s before ending a started single-session board', async (label, command) => {
  setup({ multi: false });
  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(within(actions()).getByRole('button', { name: label }));
  expect(says()).toEqual([]);
  await user.click(within(actions()).getByRole('button', { name: 'Click again: this session ends and the chat clears' }));
  await waitFor(() => expect(says()).toEqual([command]));
});

it('keeps current-board actions above a divider and creation actions in order', async () => {
  setup({ active: 'brainstorms/2026-11-01-idea', brainstorm: true });
  await userEvent.setup().click(screen.getByLabelText('Discussion actions'));
  expect(menuRows()).toEqual([
    'Summarize', expect.stringContaining('Allow one scheduled follow-up'),
    'Turn into a sprint', 'Turn into research', 'Close brainstorm',
    'divider', 'New sprint', 'New workbench', 'New research', 'New brainstorm',
  ]);
});

it('separates the phone links from the groups that are present', () => {
  vi.stubGlobal('innerWidth', 390);
  const workbench = {
    workbench: true,
    multi: false,
    continuedFrom: { status: 'unavailable', from: 'discussions/missing' },
    trail: { earlier: [{ status: 'unavailable', from: 'discussions/earlier', verb: 'builds on', reason: null }], later: [] },
    waitingReturns: [{ id: 'child', childTitle: 'Child board', childRef: 'discussions/child', childKind: 'research', url: null }],
  };
  setup(workbench);
  const phoneRows = [expect.stringContaining('Source unavailable'), 'divider', expect.stringContaining('Trail: 1 earlier'), 'divider', expect.stringContaining('Waiting for Child board')];
  expect(menuRows()).toEqual(['New sprint', 'New workbench', 'New research', 'New brainstorm', 'divider', ...phoneRows]);
  reset(workbench, { input: false });
  expect(menuRows()).toEqual(phoneRows);
  reset({}, { input: false });
  expect(menuRows()).toEqual(['Summarize']);
});

it('shows pending-work Close and confirms before sending the existing command', async () => {
  setup(); Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [{ lane: '2026-11-01-live', branch: 'worker/live', ahead: 1, dirty: false, conflicts: [] }] } });
  const user = userEvent.setup(); await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(screen.getByRole('button', { name: 'Close with pending work' })); expect(says()).toEqual([]);
  await user.click(screen.getByRole('button', { name: 'Click again: this sprint closes (its agents stop)' }));
  await waitFor(() => expect(says()).toEqual(['/close']));
});

it('uses research-specific conversion warning, hides actions in read-only views, and expires confirmation', async () => {
  setup({ research: true }); const user = userEvent.setup(); await user.click(screen.getByLabelText('Discussion actions'));
  vi.useFakeTimers(); fireEvent.click(screen.getByRole('button', { name: 'Turn into a sprint' }));
  expect(screen.getByRole('button', { name: 'Click again: research sessions end and scheduled tasks turn off' })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); }); expect(screen.getByRole('button', { name: 'Turn into a sprint' })).toBeTruthy();
  vi.useRealTimers(); reset({}, { peek: { name: 'old', title: 'Old', path: 'discussions/old' } });
  expect(screen.queryByLabelText('Discussion actions')).toBeNull();
});

it('shows the failure from a refused command without sending a second destructive request', async () => {
  setup(); fetchMock.mockImplementation(async (url: string) => url === '__say' ? { ok: false, text: async () => 'Refused' } : { ok: true, json: async () => ({ files: [], unviewable: [], branch: null }) });
  const user = userEvent.setup(); await user.click(screen.getByLabelText('Discussion actions')); await user.click(screen.getByRole('button', { name: 'Summarize' }));
  expect(await screen.findByText('Refused')).toBeTruthy(); expect(says()).toEqual(['/summary']);
});

it('in a data-analysis room, Actions hides sprint and workbench creation, offers analysis and brainstorm creation, and converts brainstorms/research to analysis boards', async () => {
  setup({ roomType: 'data-analysis', active: 'brainstorms/2026-11-01-idea', brainstorm: true });
  const user = userEvent.setup();
  await user.click(screen.getByLabelText('Discussion actions'));
  expect(within(actions()).queryByRole('button', { name: 'New sprint' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'New workbench' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Turn into a sprint' })).toBeNull();
  expect(menuRows().slice(-4)).toEqual(['divider', 'New analysis', 'New research', 'New brainstorm']);
  await user.click(screen.getByText('New analysis', { selector: 'button' }));
  await waitFor(() => expect(says()).toContain('/analysis'));
  await user.click(screen.getByLabelText('Discussion actions'));
  await user.click(screen.getByRole('button', { name: 'Turn into an analysis board' }));
  await user.click(screen.getByRole('button', { name: 'Click again: it moves to discussions/ as an analysis board' }));
  await waitFor(() => expect(says()).toContain('/convert brainstorms/2026-11-01-idea analysis'));

  cleanup();
  setup({ roomType: 'data-analysis', active: 'discussions/2026-11-01-study', research: true });
  await user.click(screen.getByLabelText('Discussion actions'));
  expect(screen.queryByRole('button', { name: 'Turn into a sprint' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Turn into an analysis board' }));
  await user.click(screen.getByRole('button', { name: 'Click again: research sessions end and scheduled tasks turn off' }));
  await waitFor(() => expect(says()).toContain('/convert discussions/2026-11-01-study analysis'));
});
