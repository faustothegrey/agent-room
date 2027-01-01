import type { BoardKind, MergeReadiness, OpenBoard, Room, WorkerInfo } from '../../src/contract';

export type BoardRowStatusEntry = Partial<Pick<
  OpenBoard,
  'ongoing' | 'working' | 'workerBusy' | 'started' | 'waitingForInput' | 'waitingReason' | 'readyForAutoDev' | 'workReady' | 'finished'
>>;

export interface BoardRowStatusInput {
  kind: BoardKind;
  path: string;
  archived: boolean;
  hasWorker: boolean;
  allowsWorkReady: boolean;
  current: boolean;
  roomStarted: boolean;
  closed: boolean;
  closing?: string | null;
  entry?: BoardRowStatusEntry;
  workerBusyInRoom: boolean;
  conflicts?: string[];
  merge?: MergeReadiness;
  merged: boolean;
  hasWorkerPendingList: boolean;
  hasPendingWork: boolean;
}

export type RowState = 'ongoing' | 'closed' | 'waiting for input' | 'not started' | 'ready for auto dev' | 'work ready' | 'finished' | 'idle';

export interface BoardRowStatus {
  state: RowState;
  text: string;
  tooltip: string | undefined;
  conflictWarning: string | null;
}

export function boardRowStatusInput(
  room: Room | null,
  workerInfo: WorkerInfo | null,
  board: { name: string; path: string; brainstorm: boolean; archived?: boolean },
): BoardRowStatusInput {
  const { name, path, brainstorm, archived = false } = board;
  const current = room?.active === path;
  const open = room?.open?.find((entry) => entry.active === path && !entry.current);
  const entry = room?.open?.find((item) => item.active === path);
  const closed = brainstorm ? !current && !open : !!room?.closedBoards?.includes(name);
  const kind: BoardKind = brainstorm
    ? 'brainstorm'
    : path === 'porch'
    ? 'porch'
    : room?.workbenches?.includes(name)
      ? 'workbench'
      : room?.researches?.includes(name)
        ? 'research'
        : room?.analyses?.includes(name)
          ? 'analysis'
          : 'sprint';
  const work = workerInfo?.pending?.find((item) => item.lane === name);
  const policy = room?.boardPolicy ?? null;
  const rowPolicy = policy?.rows[path];
  const kp = policy?.kinds[kind];
  const hasWorker = !!(rowPolicy ? rowPolicy.hasWorker : kp?.hasWorker);
  const closing = brainstorm ? null : room?.closingBoards?.[name];
  return {
    kind,
    path,
    archived,
    hasWorker,
    allowsWorkReady: !!kp?.allowsWorkReady,
    current,
    roomStarted: !!room?.started,
    closed,
    closing,
    entry,
    workerBusyInRoom: !!room?.busyWorkers?.includes(name),
    conflicts: work?.conflicts,
    merge: workerInfo?.mergeable?.[name],
    merged: !!workerInfo?.merged?.includes(name),
    hasWorkerPendingList: !!workerInfo?.pending,
    hasPendingWork: !!work,
  };
}

// Priority order for a board row's primary state (first match wins).
function resolveState(input: BoardRowStatusInput, workerBusy: boolean, hasConflicts: boolean): RowState {
  if (input.entry?.ongoing || input.entry?.working || input.closing || workerBusy) return 'ongoing';
  if (input.closed) return 'closed';
  if (hasConflicts) return 'waiting for input';
  if (input.entry) {
    if (!input.entry.started) return 'not started';
    if (input.entry.waitingForInput) return 'waiting for input';
    if (input.entry.readyForAutoDev) return 'ready for auto dev';
    if (input.entry.workReady && input.allowsWorkReady) return 'work ready';
    if (input.entry.finished && input.allowsWorkReady) return 'finished';
    return 'idle';
  }
  if (input.current && !input.roomStarted) return 'not started';
  return 'idle';
}

function resolveMergeSuffix(state: RowState, hasWorker: boolean, merge?: MergeReadiness): string {
  if (state !== 'work ready' || !hasWorker || !merge) return '';
  if (merge.canMerge) return ' · mergeable';
  if (merge.catchUp) return ' · needs catch-up';
  return ' · merge blocked';
}

function resolveTooltip(
  state: RowState,
  mergeSuffix: string,
  conflictText: string,
  entry?: BoardRowStatusEntry,
  merge?: MergeReadiness,
): string | undefined {
  if (state === 'waiting for input') return (conflictText || entry?.waitingReason) || undefined;
  if (mergeSuffix === ' · merge blocked') return merge?.disabledReason || undefined;
  return undefined;
}

export function boardRowStatus(input: BoardRowStatusInput): BoardRowStatus {
  const workerBusy = input.hasWorker && !!(input.entry?.working || input.entry?.workerBusy || input.workerBusyInRoom);
  const conflicts = input.hasWorker ? input.conflicts ?? [] : [];
  const conflictText = conflicts.length ? 'Worker conflict: ' + conflicts.join(', ') : '';
  const conflictWarning = conflictText && !workerBusy ? conflictText : null;

  const state = resolveState(input, workerBusy, conflicts.length > 0);
  const mergeSuffix = resolveMergeSuffix(state, input.hasWorker, input.merge);
  const tooltip = resolveTooltip(state, mergeSuffix, conflictText, input.entry, input.merge);
  const closingText = input.closing
    ? input.closing === 'waiting' ? ' · closing · waiting for worker' : ' · closing · writing statement'
    : '';

  if (input.archived) {
    const bucket = input.path.includes('/archive/') ? 'archived' : 'deferred';
    const kindTag = input.kind === 'brainstorm' ? ' brainstorm'
      : input.kind === 'research' ? ' research'
      : input.kind === 'analysis' ? ' analysis'
      : '';
    const closedTag = input.kind !== 'brainstorm' && input.closed ? ' · closed' : '';
    const mergedTag = input.hasWorker && input.merged ? ' · merged' : '';
    return { state, text: bucket + kindTag + closedTag + closingText + mergedTag, tooltip, conflictWarning };
  }

  const workerWorking = input.hasWorker && input.entry?.working ? ' · worker working' : '';
  const changed = input.hasWorker
    ? input.merged ? ' · merged'
      : input.hasWorkerPendingList && !input.hasPendingWork ? ' · no changes'
      : ''
    : '';

  return {
    state,
    text: state + mergeSuffix + workerWorking + closingText + changed,
    tooltip,
    conflictWarning,
  };
}
