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
const name = '2026-11-01-alpha', path = `discussions/${name}`;
const files = [`${path}/notes.md`, 'discussions/2026-11-02-research/notes.md'];
const room = { folder: '/project', active: path, board: 'Alpha', started: true, closedBoards: [], workbenches: [], researches: ['2026-11-02-research'], researchStats: {}, busyWorkers: [], closingBoards: {}, open: [{ active: path, current: true, title: 'Alpha', started: true }], autoDev: { status: null } };
const fetchMock = vi.fn();
const setup = (extra: object = {}, workerInfo: object | null = null) => { render(<App version="one" refresh={() => {}} />); Source.current.send({ type: 'reset', room: { ...room, ...extra }, input: true, messages: [], doc: null, workerInfo }); };
const alpha = () => screen.getByRole('button', { name: 'Alpha' }).parentElement!;
beforeEach(() => { localStorage.clear(); fetchMock.mockReset(); fetchMock.mockImplementation(async (url: string) => ({ ok: true, json: async () => url.includes('detail=1') ? { files, unviewable: [], branch: null } : [], text: async () => '' })); vi.stubGlobal('fetch', fetchMock); vi.stubGlobal('EventSource', Source); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('applies state precedence, reasons and worker conflict warnings', async () => {
  const entry = room.open[0]; setup({ open: [{ ...entry, waitingForInput: true, waitingReason: 'Please decide' }] });
  await screen.findByRole('button', { name: 'Alpha' });
  expect(within(alpha()).getByText('waiting for input').getAttribute('title')).toBe('Please decide');
  Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [{ lane: name, branch: 'worker/alpha', ahead: 2, dirty: true, conflicts: ['a.txt'] }] } });
  expect(within(alpha()).getByText('waiting for input').getAttribute('title')).toBe('Worker conflict: a.txt');
  expect(within(alpha()).getByText('⚠ Worker: 2 commits not merged into main · uncommitted changes')).toBeTruthy();
  expect(within(alpha()).getByText('⚠ Worker conflict: a.txt')).toBeTruthy();
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, working: true }], busyWorkers: [name] } });
  expect(within(alpha()).getByText('ongoing · worker working')).toBeTruthy(); expect(within(alpha()).queryByText('⚠ Worker conflict: a.txt')).toBeNull();
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, started: false }], closedBoards: [name] } });
  expect(within(alpha()).getByText('closed')).toBeTruthy();
});

it('shows readiness, merge suffix, no changes, merged and closing phase', async () => {
  const entry = room.open[0]; setup({ open: [{ ...entry, readyForAutoDev: true }] });
  await screen.findByRole('button', { name: 'Alpha' }); expect(within(alpha()).getByText('ready for auto dev')).toBeTruthy();
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, workReady: true }] } });
  Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [], mergeable: { [name]: { canMerge: false, catchUp: false, disabledReason: 'blocked' } } } });
  expect(within(alpha()).getByText('work ready · merge blocked · no changes').getAttribute('title')).toBe('blocked');
  Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [], mergeable: { [name]: { canMerge: false, catchUp: true } }, merged: [name] } });
  expect(within(alpha()).getByText('work ready · needs catch-up · merged')).toBeTruthy();
  Source.current.send({ type: 'workerinfo', info: { lines: [], mergeable: { [name]: { canMerge: true, catchUp: false } } } });
  expect(within(alpha()).getByText('work ready · mergeable')).toBeTruthy();
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, finished: true }] } });
  Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [], merged: [name] } });
  expect(within(alpha()).getByText('finished · merged')).toBeTruthy();
  Source.current.send({ type: 'workerinfo', info: { lines: [] } });
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, started: false }] } }); expect(within(alpha()).getByText('not started')).toBeTruthy();
  Source.current.send({ type: 'room', room: { ...room, closingBoards: { [name]: 'waiting' } } }); expect(within(alpha()).getByText('ongoing · closing · waiting for worker')).toBeTruthy();
});

it('shows research lap details and refreshes worker state on expansion and throttled return', async () => {
  setup({ researchStats: { '2026-11-02-research': { laps: 31, priorUnknown: true } } });
  const research = (await screen.findByRole('button', { name: '🔬 research' })).parentElement!;
  expect(within(research).getByText('Laps: ≥31').className).toBe('research-laps-high');
  expect(within(research).getByText(/Last: — · Next: —/)).toBeTruthy();
  const user = userEvent.setup(); await user.click(screen.getByRole('button', { name: 'Collapse boards list' })); await user.click(screen.getByRole('button', { name: 'Expand boards list' }));
  expect(fetchMock.mock.calls.filter(([url]) => url === '__workerinfo')).toHaveLength(1);
  fireEvent.focus(window); fireEvent.focus(window);
  expect(fetchMock.mock.calls.filter(([url]) => url === '__workerinfo')).toHaveLength(2);
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + 5001); fireEvent.focus(window);
  expect(fetchMock.mock.calls.filter(([url]) => url === '__workerinfo')).toHaveLength(3);
});

it('shows a research row’s kind as a badge, with none for Feasibility', async () => {
  for (const [kind, badge] of [[{}, null], [{ deep: true }, 'Deep'], [{ theoretical: true }, 'Theoretical'], [{ deep: true, theoretical: true }, 'Deep · Theoretical']] as const) {
    cleanup(); setup({ researchStats: { '2026-11-02-research': { laps: 2, ...kind } } });
    const research = (await screen.findByRole('button', { name: '🔬 research' })).parentElement!;
    expect(within(research).getByText('Laps: 2')).toBeTruthy();
    expect(research.querySelector('.research-kind-badge')?.textContent ?? null).toBe(badge);
  }
});

it('resolves overlapping row status conditions in priority order', async () => {
  const entry = room.open[0];
  // Closing or ongoing work wins over closed.
  setup({ open: [{ ...entry, ongoing: true }], closedBoards: [name] });
  await screen.findByRole('button', { name: 'Alpha' });
  expect(within(alpha()).getByText('ongoing')).toBeTruthy();
  Source.current.send({ type: 'room', room: { ...room, open: [entry], closedBoards: [name], closingBoards: { [name]: 'writing' } } });
  expect(within(alpha()).getByText('ongoing · closing · writing statement')).toBeTruthy();

  // Closed wins over worker conflicts.
  Source.current.send({ type: 'room', room: { ...room, open: [entry], closedBoards: [name], closingBoards: {} } });
  Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [{ lane: name, branch: 'worker/alpha', ahead: 1, dirty: false, conflicts: ['x.txt', 'y.txt'] }] } });
  const closedStatus = within(alpha()).getByText('closed');
  expect(closedStatus.getAttribute('title')).toBeNull();

  // Conflicts on an open entry that is also waiting for input: conflict text wins the tooltip.
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, waitingForInput: true, waitingReason: 'Need approval' }], closedBoards: [] } });
  expect(within(alpha()).getByText('waiting for input').getAttribute('title')).toBe('Worker conflict: x.txt, y.txt');
  expect(within(alpha()).getByText('⚠ Worker conflict: x.txt, y.txt')).toBeTruthy();

  // Work ready with a blocked merge shows the suffix and disabled reason tooltip.
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, workReady: true }] } });
  Source.current.send({ type: 'workerinfo', info: { lines: [], mergeable: { [name]: { canMerge: false, catchUp: false, disabledReason: 'Branch has conflicts' } } } });
  expect(within(alpha()).getByText('work ready · merge blocked').getAttribute('title')).toBe('Branch has conflicts');

  // Ready for auto dev wins over work ready (and omits merge suffix).
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, readyForAutoDev: true, workReady: true }] } });
  expect(within(alpha()).getByText('ready for auto dev').getAttribute('title')).toBeNull();

  // Not started wins over waiting for input.
  Source.current.send({ type: 'room', room: { ...room, open: [{ ...entry, started: false, waitingForInput: true, waitingReason: 'Ignored' }] } });
  expect(within(alpha()).getByText('not started').getAttribute('title')).toBeNull();
});

it('shows tests failed chip on Board row with capped tooltip, opens Worker tab and scrolls to reply when loaded, and clears on pass', async () => {
  const user = userEvent.setup();
  const scrollIntoView = vi.fn();
  const origScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = scrollIntoView;
  try {
    render(<App version="one" refresh={() => {}} />);
    Source.current.send({
      type: 'reset',
      room: { ...room, active: path, open: [{ url: '/s/1', current: true, title: 'Alpha', active: path, brainstorm: false, workbench: false, research: false, analysis: false, started: true, working: false, workerBusy: false, ongoing: false }] },
      input: true,
      messages: [],
      worker: [
        { id: 'rep-old', speaker: 'Worker', html: '<p>Earlier reply</p>', error: false },
        { id: 'rep-fail', speaker: 'Worker', html: '<p>Failed tests reply</p>', error: false },
      ],
      doc: null,
      workerInfo: {
        lines: [],
        testFailures: {
          [name]: {
            result: 'failed',
            failed: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'],
            replyId: 'rep-fail',
          },
        },
      },
    });
    await screen.findByRole('button', { name: 'Alpha' });

    const chip = within(alpha()).getByRole('button', { name: 'tests failed' });
    expect(chip.textContent).toBe('tests failed');
    expect(chip.getAttribute('title')).toBe('t1\nt2\nt3\nt4\nt5\n2 more listed in the reply');

    // Clicking opens Worker tab and scrolls to the recorded reply.
    await user.click(chip);
    expect(screen.getByRole('tab', { name: 'Worker' }).getAttribute('aria-selected')).toBe('true');
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    const targetMsg = document.querySelector('#wchat [data-reply-id="rep-fail"]');
    expect(targetMsg).toBeTruthy();

    // Without Failed: lines, tooltip is just "tests failed".
    Source.current.send({
      type: 'workerinfo',
      info: { lines: [], testFailures: { [name]: { result: 'failed', replyId: 'missing-reply' } } },
    });
    const bareChip = within(alpha()).getByRole('button', { name: 'tests failed' });
    expect(bareChip.getAttribute('title')).toBe('tests failed');
    await user.click(bareChip);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    // A newer passing result clears testFailures and removes the chip.
    Source.current.send({ type: 'workerinfo', info: { lines: [], testFailures: {} } });
    expect(within(alpha()).queryByRole('button', { name: 'tests failed' })).toBeNull();
  } finally {
    Element.prototype.scrollIntoView = origScrollIntoView;
  }
});
