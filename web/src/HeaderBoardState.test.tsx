import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { App } from './App';
import { withBoardPolicy } from './test-policy';

class Source {
  static current: Source;
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(_url: string) { Source.current = this; }
  close() {}
  send(data: object) { act(() => this.onmessage?.({ data: JSON.stringify(withBoardPolicy(data)) } as MessageEvent)); }
}

const folder = '/project';
const alphaName = '2026-12-30-alpha';
const alphaPath = `discussions/${alphaName}`;
const betaName = '2026-12-30-beta';
const betaPath = `discussions/${betaName}`;
const auto = { status: null as string | null, cycle: 0, max: 5, reason: null as string | null, waiting: false, offer: null };

const makeRoom = (overrides: Record<string, unknown> = {}) => ({
  folder,
  active: alphaPath,
  board: 'Alpha',
  started: true,
  brainstorm: false,
  research: false,
  workbench: false,
  closedBoards: [],
  workbenches: [],
  researches: [],
  analyses: [],
  busyWorkers: [],
  closingBoards: {},
  open: [{ active: alphaPath, current: true, title: 'Alpha', started: true }],
  autoDev: auto,
  ...overrides,
});

const fetchMock = vi.fn(async (url: string) => ({
  ok: true,
  text: async () => '',
  json: async () => (url.includes('detail=1') ? { files: [], unviewable: [], branch: null } : []),
}));

const setViewport = (width: number) => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
};

const setup = (
  width: number,
  roomOverrides: Record<string, unknown> = {},
  workerInfo: object | null = null,
) => {
  setViewport(width);
  render(<App version="one" refresh={() => {}} />);
  Source.current.send({
    type: 'reset',
    room: makeRoom(roomOverrides),
    messages: [],
    worker: [],
    input: true,
    workInput: true,
    workerInfo,
  });
};

const headerStatus = () => document.getElementById('disc-status')!;
const headerAutoDev = () => document.getElementById('disc-autodev');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('EventSource', Source);
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe.each([
  { layout: 'phone', width: 360 },
  { layout: 'desktop', width: 1200 },
])('header board state ($layout)', ({ layout, width }) => {
  it('shows Auto dev finished for 10s on live transition without resetting on repeated finished updates, then shows board state', () => {
    vi.useFakeTimers();
    if (layout === 'desktop') localStorage.setItem('agent-room:list-collapsed', '1');
    setup(width, { autoDev: { ...auto, status: 'running', cycle: 2, waiting: false } });
    if (layout === 'phone') expect(document.getElementById('list-panel')?.hidden).toBe(true);
    else expect(document.getElementById('board-list')).toBeNull();

    // Live transition to finished starts the 10-second notice and hides "your turn" / board state.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');
    expect(headerStatus().textContent).toBe('');
    expect(screen.queryByText('your turn')).toBeNull();
    expect(screen.queryByText('finished')).toBeNull();

    // Repeated finished room update midway (e.g. post-merge) does not reset the 10s timer.
    act(() => { vi.advanceTimersByTime(6_000); });
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [], merged: [alphaName] } });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');
    expect(headerStatus().textContent).toBe('');

    // At 9.9s still showing the notice; at 10s total (4s after the repeated update) it switches to board state.
    act(() => { vi.advanceTimersByTime(3_900); });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');
    expect(headerStatus().textContent).toBe('');

    act(() => { vi.advanceTimersByTime(100); });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('finished · merged');
  });

  it('loads an already finished board straight away with no autoDev record (as after a server restart)', () => {
    setup(
      width,
      {
        autoDev: null,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      },
      { lines: [], pending: [], merged: [alphaName] },
    );
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('finished · merged');
  });

  it('updates finished to finished · merged live with Boards closed, and shows work ready · mergeable and tooltips', () => {
    if (layout === 'desktop') localStorage.setItem('agent-room:list-collapsed', '1');
    setup(width, {
      autoDev: null,
      open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
    });
    if (layout === 'phone') expect(document.getElementById('list-panel')?.hidden).toBe(true);
    else expect(document.getElementById('board-list')).toBeNull();
    expect(headerStatus().textContent).toBe('finished');

    // Live workerinfo turns finished into finished · merged.
    Source.current.send({ type: 'workerinfo', info: { lines: [], pending: [], merged: [alphaName] } });
    expect(headerStatus().textContent).toBe('finished · merged');

    // work ready · mergeable.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: null,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, workReady: true }],
      }),
    });
    Source.current.send({
      type: 'workerinfo',
      info: { lines: [], mergeable: { [alphaName]: { canMerge: true, catchUp: false } } },
    });
    expect(headerStatus().textContent).toBe('work ready · mergeable');
    expect(headerStatus().getAttribute('title')).toBeNull();

    // work ready · merge blocked keeps disabledReason as tooltip.
    Source.current.send({
      type: 'workerinfo',
      info: { lines: [], mergeable: { [alphaName]: { canMerge: false, catchUp: false, disabledReason: 'Tests failed' } } },
    });
    expect(headerStatus().textContent).toBe('work ready · merge blocked');
    expect(headerStatus().getAttribute('title')).toBe('Tests failed');

    // waiting for input keeps waitingReason as tooltip.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: null,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, waitingForInput: true, waitingReason: 'Need decision' }],
      }),
    });
    expect(headerStatus().textContent).toBe('waiting for input');
    expect(headerStatus().getAttribute('title')).toBe('Need decision');

    // ready for auto dev.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: null,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, readyForAutoDev: true }],
      }),
    });
    expect(headerStatus().textContent).toBe('ready for auto dev');
    expect(headerStatus().getAttribute('title')).toBeNull();
  });

  it('keeps "your turn" for idle · no changes and keeps paused auto dev unchanged', () => {
    setup(
      width,
      {
        autoDev: auto,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true }],
      },
      { lines: [], pending: [] },
    );
    expect(headerStatus().textContent).toBe('your turn');

    // Paused auto dev keeps "your turn" and "Auto dev paused · <reason>" even though open entry has waitingForInput.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'paused', reason: 'waiting' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, waitingForInput: true, waitingReason: 'waiting' }],
      }),
    });
    expect(headerStatus().textContent).toBe('your turn');
    expect(headerAutoDev()?.textContent).toBe('Auto dev paused · waiting');
  });

  it('ends the 10-second notice early when switching boards and does not carry over board state', () => {
    vi.useFakeTimers();
    setup(width, { autoDev: { ...auto, status: 'running', cycle: 1 } });
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');

    // Switch to another already-finished board during the 10 seconds: notice ends immediately and shows Beta's state.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        active: betaPath,
        board: 'Beta',
        autoDev: { ...auto, status: 'finished' },
        open: [
          { active: alphaPath, current: false, title: 'Alpha', started: true, finished: true },
          { active: betaPath, current: true, title: 'Beta', started: true, workReady: true },
        ],
      }),
    });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('work ready');

    // Switch to an idle board: previous board's state does not carry over.
    Source.current.send({
      type: 'room',
      room: makeRoom({
        active: alphaPath,
        board: 'Alpha',
        autoDev: auto,
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true }],
      }),
    });
    expect(headerStatus().textContent).toBe('your turn');
  });

  it('keeps Worker tab status independent of board state while still showing the 10-second notice on both tabs', () => {
    vi.useFakeTimers();
    setup(width, { autoDev: { ...auto, status: 'running', cycle: 1 } });
    fireEvent.click(screen.getByRole('tab', { name: 'Worker' }));
    expect(headerStatus().textContent).toBe('idle');

    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    expect(headerStatus().textContent).toBe('idle');
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');

    act(() => { vi.advanceTimersByTime(10_000); });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('idle');
  });

  it('ends the 10-second notice early when thinking starts or reset arrives', () => {
    vi.useFakeTimers();
    setup(width, { autoDev: { ...auto, status: 'running', cycle: 1 } });
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');

    // Thinking starts -> notice ends early.
    Source.current.send({ type: 'thinking', name: 'Ada' });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('Ada is thinking');

    // Turn ends -> does not re-show Auto dev finished.
    Source.current.send({ type: 'turn', text: 'your turn' });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('finished');

    // A reset also ends an active 10-second notice early even if the board is finished.
    Source.current.send({ type: 'room', room: makeRoom({ autoDev: { ...auto, status: 'running', cycle: 1 } }) });
    Source.current.send({
      type: 'room',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
    });
    expect(headerAutoDev()?.textContent).toBe('Auto dev finished');
    Source.current.send({
      type: 'reset',
      room: makeRoom({
        autoDev: { ...auto, status: 'finished' },
        open: [{ active: alphaPath, current: true, title: 'Alpha', started: true, finished: true }],
      }),
      messages: [],
      worker: [],
      input: true,
      workInput: true,
    });
    expect(headerAutoDev()).toBeNull();
    expect(headerStatus().textContent).toBe('finished');
  });
});
