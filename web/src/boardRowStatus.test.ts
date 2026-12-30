import { describe, expect, it } from 'vitest';
import { boardRowStatus, type BoardRowStatusInput } from './boardRowStatus';

const base = (overrides: Partial<BoardRowStatusInput> = {}): BoardRowStatusInput => ({
  kind: 'sprint',
  path: 'discussions/2026-11-01-alpha',
  archived: false,
  hasWorker: true,
  allowsWorkReady: true,
  current: false,
  roomStarted: true,
  closed: false,
  closing: null,
  entry: undefined,
  workerBusyInRoom: false,
  conflicts: undefined,
  merge: undefined,
  merged: false,
  hasWorkerPendingList: false,
  hasPendingWork: false,
  ...overrides,
});

describe('boardRowStatus', () => {
  it('formats archived and deferred rows by kind, closed, closing and merged flags', () => {
    expect(boardRowStatus(base({
      archived: true,
      path: 'discussions/archive/2026-11-01-alpha',
      closed: true,
      merged: true,
    }))).toEqual({ state: 'closed', text: 'archived · closed · merged', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      archived: true,
      path: 'discussions/deferred/2026-11-01-alpha',
      closing: 'waiting',
    }))).toEqual({ state: 'ongoing', text: 'deferred · closing · waiting for worker', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      kind: 'brainstorm',
      hasWorker: false,
      allowsWorkReady: false,
      archived: true,
      path: 'brainstorms/archive/2026-11-01-idea',
      closed: true,
    }))).toEqual({ state: 'closed', text: 'archived brainstorm', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      kind: 'research',
      hasWorker: false,
      allowsWorkReady: false,
      archived: true,
      path: 'discussions/archive/2026-11-01-res',
      closed: true,
      merged: true,
    }))).toEqual({ state: 'closed', text: 'archived research · closed', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      kind: 'analysis',
      hasWorker: false,
      allowsWorkReady: false,
      archived: true,
      path: 'discussions/deferred/2026-11-01-an',
    }))).toEqual({ state: 'idle', text: 'deferred analysis', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      kind: 'workbench',
      hasWorker: false,
      allowsWorkReady: false,
      archived: true,
      path: 'discussions/archive/2026-11-01-wb',
      closed: true,
    }))).toEqual({ state: 'closed', text: 'archived · closed', tooltip: undefined, conflictWarning: null });
  });

  it('handles rows without an open entry using current and roomStarted', () => {
    expect(boardRowStatus(base({ current: true, roomStarted: false })).text).toBe('not started');
    expect(boardRowStatus(base({ current: true, roomStarted: true })).text).toBe('idle');
    expect(boardRowStatus(base({ current: false, roomStarted: false })).text).toBe('idle');
  });

  it('treats workerBusy and workerBusyInRoom as ongoing and suppresses conflict warnings without worker-working suffix', () => {
    expect(boardRowStatus(base({
      entry: { started: true, workerBusy: true },
      conflicts: ['a.txt'],
    }))).toEqual({ state: 'ongoing', text: 'ongoing', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      workerBusyInRoom: true,
      conflicts: ['a.txt'],
    }))).toEqual({ state: 'ongoing', text: 'ongoing', tooltip: undefined, conflictWarning: null });
  });

  it('ignores worker-only flags for kinds without a worker', () => {
    expect(boardRowStatus(base({
      kind: 'research',
      hasWorker: false,
      allowsWorkReady: false,
      entry: { started: true },
      conflicts: ['a.txt'],
      merged: true,
      hasWorkerPendingList: true,
    }))).toEqual({ state: 'idle', text: 'idle', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      kind: 'analysis',
      hasWorker: false,
      allowsWorkReady: false,
      entry: { started: true, working: true },
    }))).toEqual({ state: 'ongoing', text: 'ongoing', tooltip: undefined, conflictWarning: null });
  });

  it('gates work ready on allowsWorkReady and merge suffix on hasWorker', () => {
    expect(boardRowStatus(base({
      entry: { started: true, workReady: true },
      allowsWorkReady: false,
      merge: { canMerge: true, catchUp: false },
    }))).toEqual({ state: 'idle', text: 'idle', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      hasWorker: false,
      allowsWorkReady: true,
      entry: { started: true, workReady: true },
      merge: { canMerge: true, catchUp: false },
    }))).toEqual({ state: 'work ready', text: 'work ready', tooltip: undefined, conflictWarning: null });
  });

  it('shows finished next to work ready, gated on allowsWorkReady', () => {
    expect(boardRowStatus(base({
      entry: { started: true, finished: true },
    }))).toEqual({ state: 'finished', text: 'finished', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      entry: { started: true, finished: true },
      merged: true,
    }))).toEqual({ state: 'finished', text: 'finished · merged', tooltip: undefined, conflictWarning: null });

    // Gated on allowsWorkReady (e.g. non-sprints never show finished).
    expect(boardRowStatus(base({
      kind: 'research',
      hasWorker: false,
      allowsWorkReady: false,
      entry: { started: true, finished: true },
    }))).toEqual({ state: 'idle', text: 'idle', tooltip: undefined, conflictWarning: null });

    // Precedence: work ready, ready for auto dev, waiting for input, closed, ongoing win over finished.
    expect(boardRowStatus(base({
      entry: { started: true, workReady: true, finished: true },
    })).text).toBe('work ready');

    expect(boardRowStatus(base({
      entry: { started: true, readyForAutoDev: true, finished: true },
    })).text).toBe('ready for auto dev');

    expect(boardRowStatus(base({
      entry: { started: true, waitingForInput: true, finished: true },
    })).text).toBe('waiting for input');

    expect(boardRowStatus(base({
      closed: true,
      entry: { started: true, finished: true },
    })).text).toBe('closed');
  });

  it('handles empty tooltip reasons, pending vs merged precedence, and closed rows with conflicts', () => {
    expect(boardRowStatus(base({
      entry: { started: true, waitingForInput: true, waitingReason: '' },
    })).tooltip).toBeUndefined();

    expect(boardRowStatus(base({
      entry: { started: true, workReady: true },
      merge: { canMerge: false, catchUp: false, disabledReason: '' },
    }))).toEqual({ state: 'work ready', text: 'work ready · merge blocked', tooltip: undefined, conflictWarning: null });

    expect(boardRowStatus(base({
      merged: true,
      hasWorkerPendingList: true,
      hasPendingWork: false,
    })).text).toBe('idle · merged');

    expect(boardRowStatus(base({
      hasWorkerPendingList: true,
      hasPendingWork: true,
    })).text).toBe('idle');

    expect(boardRowStatus(base({
      closed: true,
      conflicts: ['a.txt'],
    }))).toEqual({ state: 'closed', text: 'closed', tooltip: undefined, conflictWarning: 'Worker conflict: a.txt' });
  });
});
