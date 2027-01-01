import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { BoardKind, Room, WorkerInfo } from '../../src/contract.d.ts';
import { boardRowStatus, boardRowStatusInput } from './boardRowStatus';
import { testFailedTooltip } from './Services';

type OrderKind = 'sprints' | 'brainstorms';

const orderKey = (folder: string, kind: OrderKind) =>
  `agent-room.${kind === 'sprints' ? 'discussion' : 'brainstorm'}-order:${folder}`;

function readOrder(folder: string, kind: OrderKind): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(orderKey(folder, kind)) || '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function orderedNames(found: string[], saved: string[]): string[] {
  const here = new Set(found);
  const kept = [...new Set(saved)].filter((name) => here.has(name));
  const known = new Set(kept);
  return [...found.filter((name) => !known.has(name)), ...kept];
}

export function removeFromBoardOrder(folder: string, from: string): void {
  const name = from.split('/').at(-1);
  if (!name) return;
  const kind: OrderKind = from.startsWith('brainstorms/') ? 'brainstorms' : 'sprints';
  const next = readOrder(folder, kind).filter((item) => item !== name);
  try {
    localStorage.setItem(orderKey(folder, kind), JSON.stringify(next));
  } catch {}
}

export function boardCreationTooltip(kind: BoardKind, room: Room): string {
  switch (kind) {
    case 'porch':
      return 'The room’s one place to talk freely and grow ideas. It is always here.';
    case 'sprint':
      return room.multi
        ? 'Open a new sprint beside this one, which stays open (click it in Boards to show it again).'
        : 'End this session: the chat clears and your next message starts a new sprint. Its worker tasks finish in its own worker session; the new one gets a fresh worker session.';
    case 'workbench':
      return "Open a workbench: a special kind of sprint with only the worker (no agents), for one small fix. Your first message names it and goes straight to the worker.";
    case 'analysis':
      return "Open an analysis board: analyze source documents and maintain shared facts in knowledge/, with no worker, saved in discussions/ with a .analysis marker.";
    case 'research':
      return "Open a research board: investigate one question with no worker, saved in discussions/ with a .research marker.";
    case 'brainstorm':
      if (room.roomType === 'data-analysis') {
        return room.multi
          ? 'A conversation with the same agents, beside the open boards, saved in brainstorms/: its first message names it. It may read knowledge/ but does not write to it.'
          : 'A conversation with the same agents, saved in brainstorms/: its first message names it. It ends this session.';
      }
      return room.multi
        ? 'A conversation with the same agents, beside the open sprints and brainstorms, saved in brainstorms/: its first message names it. It sends no work to the worker; turn it into a sprint for that.'
        : 'A conversation with the same agents, saved in brainstorms/: its first message names it. It sends no work to the worker; turn it into a sprint for that. It ends this session.';
  }
}

export type BoardTarget = {
  path: string;
  name: string;
  label: string;
  brainstorm: boolean;
  archived: boolean;
  ref: string;
  openUrl?: string | null;
};

export type FilePeekTarget = {
  path: string;
  name: string;
  title: string;
  readonly: boolean;
};

export type BoardLists = {
  sprints: string[];
  analysis: string[];
  research: string[];
  brainstorms: string[];
  inactive: { name: string; path: string; brainstorm: boolean }[];
  loaded: boolean;
};

export interface BoardListProps {
  room: Room | null;
  workerInfo: WorkerInfo | null;
  boards: BoardLists;
  collapsed: boolean;
  canRowAct: boolean;
  canAddBoards: boolean;
  hasRemoteReceived: boolean;
  chatPeekPath: string | null;
  filePeekPath: string | null;
  openSections: ReadonlySet<string>;
  onToggleSection: (key: string, open: boolean) => void;
  rowMenu: string | null;
  onRowMenuToggle: (path: string, open: boolean) => void;
  onCloseRowMenu: () => void;
  armedCreation: Record<string, boolean>;
  pendingArchives: ReadonlySet<string>;
  orderSync: number;
  boardTitle: (name: string, path: string, brainstorm: boolean) => string;
  renderMergeControls: (name: string) => ReactNode;
  onOpenPorch: () => void;
  onOpenBoard: (target: BoardTarget) => void;
  onOpenBoardWorker: (target: BoardTarget, replyId?: string | null) => void;
  onBackToCurrent: () => void;
  onNavigate: (url: string) => void;
  onPeekFiles: (target: FilePeekTarget) => void;
  onPeekChat: (ref: string) => void;
  onBoardCommand: (command: string) => void;
  onArchiveBoard: (path: string, ref: string) => void;
  onCancelClose: (name: string) => void;
  onCreateBoard: (command: string) => void;
  onRemoveUnstarted: (url: string) => void;
  queueSlot?: ReactNode;
  peersSlot?: ReactNode;
}

export function BoardList({
  room,
  workerInfo,
  boards,
  collapsed,
  canRowAct,
  canAddBoards,
  hasRemoteReceived,
  chatPeekPath,
  filePeekPath,
  openSections,
  onToggleSection,
  rowMenu,
  onRowMenuToggle,
  onCloseRowMenu,
  armedCreation,
  pendingArchives,
  orderSync,
  boardTitle,
  renderMergeControls,
  onOpenPorch,
  onOpenBoard,
  onOpenBoardWorker,
  onBackToCurrent,
  onNavigate,
  onPeekFiles,
  onPeekChat,
  onBoardCommand,
  onArchiveBoard,
  onCancelClose,
  onCreateBoard,
  onRemoveUnstarted,
  queueSlot,
  peersSlot,
}: BoardListProps) {
  const [armedRows, setArmedRows] = useState<Record<string, boolean>>({});
  const rowTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  useEffect(() => () => { for (const timer of Object.values(rowTimers.current)) clearTimeout(timer); }, []);

  const [orderRevision, setOrderRevision] = useState(0);
  const [dragged, setDragged] = useState<{ kind: OrderKind; name: string; names: string[] } | null>(null);
  const folder = room?.folder;
  const folderRef = useRef(folder);
  folderRef.current = folder;

  const saveOrder = (kind: OrderKind, names: string[]) => {
    const currentFolder = folderRef.current;
    if (!currentFolder) return;
    try { localStorage.setItem(orderKey(currentFolder, kind), JSON.stringify(names)); } catch {}
    setOrderRevision((revision) => revision + 1);
  };

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      const currentFolder = folderRef.current;
      if (currentFolder && (event.key === orderKey(currentFolder, 'sprints') || event.key === orderKey(currentFolder, 'brainstorms'))) {
        setOrderRevision((revision) => revision + 1);
      }
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, []);

  const activeSprints = dragged?.kind === 'sprints' ? dragged.names : folder ? orderedNames(boards.sprints, readOrder(folder, 'sprints')) : boards.sprints;
  const orderedBrainstorms = dragged?.kind === 'brainstorms' ? dragged.names : folder ? orderedNames(boards.brainstorms, readOrder(folder, 'brainstorms')) : boards.brainstorms;

  useEffect(() => {
    if (!folder || !boards.loaded || dragged) return;
    for (const [kind, found] of [['sprints', boards.sprints], ['brainstorms', boards.brainstorms]] as [OrderKind, string[]][]) {
      const next = orderedNames(found, readOrder(folder, kind));
      try { if (localStorage.getItem(orderKey(folder, kind)) !== JSON.stringify(next)) localStorage.setItem(orderKey(folder, kind), JSON.stringify(next)); } catch {}
    }
  }, [folder, boards.loaded, boards.sprints, boards.brainstorms, orderRevision, orderSync, dragged]);

  if (collapsed) return null;

  const runRowAction = (key: string, command: string, close = true) => {
    if (!armedRows[key]) {
      setArmedRows((previous) => ({ ...previous, [key]: true }));
      rowTimers.current[key] = setTimeout(() => { setArmedRows((previous) => ({ ...previous, [key]: false })); delete rowTimers.current[key]; }, 4000);
      return;
    }
    clearTimeout(rowTimers.current[key]); delete rowTimers.current[key];
    setArmedRows((previous) => ({ ...previous, [key]: false }));
    if (close) onCloseRowMenu();
    onBoardCommand(command);
  };

  const policy = room?.boardPolicy ?? null;
  const canCreate = (kind: BoardKind) => !!policy?.creatable.includes(kind);
  const canOrder = !!(canRowAct && folder);

  const boardRow = (name: string, path: string, brainstorm: boolean, archived = false, ordering?: { kind: OrderKind; names: string[] }) => {
    const current = room?.active === path, open = room?.open?.find((entry) => entry.active === path && !entry.current);
    const entry = room?.open?.find((item) => item.active === path);
    const closed = brainstorm ? !current && !open : !!room?.closedBoards?.includes(name);
    const kind: BoardKind = brainstorm ? 'brainstorm' : room?.workbenches?.includes(name) ? 'workbench' : room?.researches?.includes(name) ? 'research' : room?.analyses?.includes(name) ? 'analysis' : 'sprint';
    const label = boardTitle(name, path, brainstorm);
    const work = workerInfo?.pending?.find((item) => item.lane === name);
    const testFailure = workerInfo?.testFailures?.[name]?.result === 'failed' ? workerInfo.testFailures[name] : null;
    const rowPolicy = policy?.rows[path];
    const kp = policy?.kinds[kind];
    const hasWorker = !!(rowPolicy ? rowPolicy.hasWorker : kp?.hasWorker);
    const isResearch = kind === 'research', isAnalysis = kind === 'analysis', isNoWorker = !hasWorker && !brainstorm, isSprint = hasWorker;
    const kindLabel = kp?.label ?? 'sprint';
    const kindPossessive = kp?.possessive ?? 'sprint’s';
    const closing = brainstorm ? null : room?.closingBoards?.[name];
    const status = boardRowStatus(boardRowStatusInput(room, workerInfo, { name, path, brainstorm, archived }));
    const pendingText = work ? [work.ahead && `${work.ahead} ${work.ahead === 1 ? 'commit' : 'commits'} not merged into main`, work.dirty && 'uncommitted changes'].filter(Boolean).join(' · ') : '';
    const stats = room?.researchStats?.[name];
    const count = Number.isSafeInteger(stats?.laps) && stats!.laps >= 0 ? stats!.laps : 0;
    const date = (value?: string | null) => { if (!value) return '—'; const d = new Date(value); return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };
    const ref = brainstorm ? path : archived ? path.slice('discussions/'.length) : name;
    const rollback = isSprint ? room?.rollbacks?.find((item) => item.name === name) : undefined;
    const rowKey = (action: string) => path + ':' + action;
    const saved = room?.checkpoints?.find((item) => item.name === (brainstorm ? 'brainstorms/' + name : name));
    const resumeTip = open ? 'Show it: its agents carry on, nothing is restarted.' : closed ? 'Reopen from its closing statement (or pending handoff) with new agent and worker sessions.' : saved?.kind === 'full' ? 'Continue where it stopped: the same agent and worker sessions, and its chat.' : saved?.kind === 'fresh' && saved.summary !== false ? 'Start from its handoff and notes, with the summary chosen at Start fresh.' : 'No saved session: start from its handoff and notes.';
    const resumeTitle = archived ? (brainstorm ? 'Resume: makes it active first' : (closed ? 'Resume' : 'Continue') + ': makes it active first') : brainstorm ? open ? 'Show this open brainstorm: its agents carry on' : saved?.kind === 'full' ? 'Continue where it stopped: the same agent sessions, and its chat.' : 'No saved session: a fresh one starts, from its latest summary or its transcripts.' : resumeTip;
    const freshTitle = brainstorm ? (archived ? 'Makes it active first. ' : '') + 'New agent sessions, briefed from its latest summary or, with none, pointed at its transcripts. Its saved sessions and chat are discarded.' : 'New agent and worker sessions, from its handoff and notes and its latest saved summary. Its saved sessions and chat are discarded.';
    const freshWarning = brainstorm ? 'Click again: its saved sessions and chat are discarded' : 'Click again: its saved sessions and chat are discarded; it starts from its handoff';
    const canDelete = !!rowPolicy?.delete.shown;
    const deleteDisabled = !!rowPolicy?.delete.disabled;
    const canPeekChat = !!rowPolicy?.canPeekChat;
    const showRowClose = !!rowPolicy?.close.shown;
    const rowCloseDisabled = !!rowPolicy?.close.disabled;
    const rowConversions = rowPolicy?.conversions ?? [];
    const deleteTitle = brainstorm ? deleteDisabled ? 'Close this brainstorm before deleting it' : 'Delete its folder (transcripts, drawings) and its checkpoint' : isNoWorker && deleteDisabled ? `Close this ${kindLabel} before deleting it` : 'Delete its folder and checkpoint';
    const deleteWarning = brainstorm ? 'Click again: its folder (transcripts, drawings) and checkpoint are removed; uncommitted files are lost for good' : isNoWorker ? 'Click again: its folder and checkpoint are removed; uncommitted files are lost for good' : `Delete this ${kind} from this room? Previous Git commits and copies already received by peers may still contain it.`;
    const target: BoardTarget = { path, name, label, brainstorm, archived, ref, openUrl: open?.url ?? null };
    const action = () => onOpenBoard(target);
    const kindBadge = isResearch ? [stats?.deep && 'Deep', stats?.theoretical && 'Theoretical'].filter(Boolean).join(' · ') : '';
    const content = <>{kind === 'workbench' ? '🔧 ' : kind === 'research' ? '🔬 ' : kind === 'analysis' ? '📊 ' : ''}{label}</>;
    const index = ordering?.names.indexOf(name) ?? -1;
    const reorder = (from: string, to: number) => { if (!ordering) return; const next = ordering.names.filter((item) => item !== from); next.splice(Math.max(0, Math.min(to, next.length)), 0, from); saveOrder(ordering.kind, next); };
    return <div className={'board-row row discussion-row' + (current ? ' in-use' : '') + (chatPeekPath === path || filePeekPath === path ? ' peeking' : '')} key={path} onDragOver={(event) => { if (dragged && ordering?.kind === dragged.kind) { event.preventDefault(); event.dataTransfer.dropEffect = 'move'; } }} onDrop={(event) => { if (!dragged || !ordering || dragged.kind !== ordering.kind || dragged.name === name) return; event.preventDefault(); const remaining = dragged.names.filter((item) => item !== dragged.name); const bounds = event.currentTarget.getBoundingClientRect(); const targetIndex = remaining.indexOf(name); if (targetIndex < 0) return; remaining.splice(targetIndex + (event.clientY > bounds.top + bounds.height / 2 ? 1 : 0), 0, dragged.name); saveOrder(dragged.kind, remaining); setDragged(null); }}>
      {ordering && ordering.names.length > 1 && <span className="drag-handle" draggable title="Drag to reorder" aria-label={`Drag ${label} to reorder`} onDragStart={(event) => { setDragged({ kind: ordering.kind, name, names: ordering.names }); event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', name); }} onDragEnd={() => setDragged(null)}>⠿</span>}
      <div className="discussion-block">
      {open ? <a className={'entry ' + kind} title={path} href={open.url}>{content}</a> : <button type="button" className={'entry ' + kind} title={path} aria-current={current ? 'true' : undefined} onClick={action}>{content}</button>}
      <div className="local-label" title={status.tooltip}>{status.text}</div>
      {isSprint && !archived && work && <div className="worker-pending">⚠ Worker: {pendingText}</div>}
      {status.conflictWarning && <div className="worker-conflict">⚠ {status.conflictWarning}</div>}
      {isSprint && !archived && testFailure && <div className="test-failed-row"><button type="button" className="test-failed-chip" title={testFailedTooltip(testFailure.failed)} onClick={() => onOpenBoardWorker(target, testFailure.replyId)}>tests failed</button></div>}
      {isResearch && <div className="local-label">{kindBadge && <><span className="research-kind-badge" title="Research kind, chosen when the board was created">{kindBadge}</span> </>}<span className={count > 30 ? 'research-laps-high' : undefined}>Laps: {stats?.priorUnknown ? '≥' : ''}{count}</span> · Last: {date(stats?.lastRun)} · Next: {date(stats?.nextRun)}</div>}
      {!!(canRowAct && isSprint && closing === 'waiting') && <button type="button" onClick={() => onCancelClose(name)}>Cancel close</button>}
      {!!(canRowAct && rollback?.report) && <details><summary>Rollback report · {rollback.status}</summary><pre style={{ whiteSpace: 'pre-wrap' }}>{rollback.report}</pre></details>}
      </div>
      {canRowAct && <details className="menu row-menu" open={rowMenu === path} onToggle={(event) => onRowMenuToggle(path, event.currentTarget.open)}>
        <summary aria-label={`Board actions for ${label}`} title="Actions">⋯</summary><div className="row-menu-items menu-items" hidden={rowMenu !== path}>
          {current && chatPeekPath && <button type="button" title={`Return to this ${kindLabel}: leave the peek.`} onClick={() => { onCloseRowMenu(); onBackToCurrent(); }}>Back to this {kindLabel}</button>}
          {!current && <>
            {open && !open.started && !brainstorm ? <a href={open.url} title={`Show this open ${kindLabel}: it has not started yet`}>Go to</a> : <button type="button" title={resumeTitle} onClick={() => { onCloseRowMenu(); if (open) onNavigate(open.url); else onBoardCommand('/resume ' + ref); }}>{open && brainstorm ? 'Go to' : closed ? 'Resume' : 'Continue'}</button>}
            {!(open && !open.started && !brainstorm) && <button type="button" title={`Show this ${kindPossessive} files in Explorer without ${archived ? 'moving it' : 'switching'}`} onClick={() => { onCloseRowMenu(); onPeekFiles({ path, name, title: label, readonly: archived || closed }); }}>Peek files</button>}
            {canPeekChat && <button type="button" title={`Look at this closed ${kindLabel} read-only: its conversation and files, without reopening it.`} onClick={() => { onCloseRowMenu(); onPeekChat(ref); }}>Peek chat &amp; files</button>}
          </>}
          {showRowClose && <button type="button" disabled={rowCloseDisabled} title={brainstorm ? current || open ? 'Close it: its agents stop; its checkpoint is kept' : 'It is not open' : undefined} onClick={() => { onCloseRowMenu(); onBoardCommand('/close ' + ref); }}>{hasWorker && workerInfo?.pending?.some((item) => item.lane === name) ? 'Close with pending work' : 'Close'}</button>}
          {!archived && isSprint && !closed && renderMergeControls(name)}
          {rowPolicy?.makeActive.shown && <button type="button" disabled={rowPolicy.makeActive.disabled} title={rowPolicy.makeActive.reason} onClick={() => { onCloseRowMenu(); onBoardCommand('/move ' + ref + ' active'); }}>Make active</button>}
          {rowPolicy?.archive.shown && <button type="button" disabled={rowPolicy.archive.disabled || pendingArchives.has(path)} aria-busy={pendingArchives.has(path)} title={rowPolicy.archive.reason ?? (archived ? undefined : `Move the whole ${kindLabel} into archive/`)} onClick={() => onArchiveBoard(path, ref)}>Archive</button>}
          {rowPolicy?.defer.shown && <button type="button" disabled={rowPolicy.defer.disabled} title={rowPolicy.defer.reason ?? (archived ? undefined : `Move the whole ${kindLabel} into deferred/`)} onClick={() => { onCloseRowMenu(); onBoardCommand('/move ' + ref + ' deferred'); }}>Defer</button>}
          {rowConversions.map((convertTarget) => convertTarget === 'analysis'
            ? <button key={convertTarget} type="button" title={isResearch ? 'Keep the folder and start fresh analysis sessions; linked recurring tasks are turned off.' : 'Move it to discussions/ with a .analysis marker: the same agents start fresh sessions with the analyzing rulebook, briefed from its transcripts and latest summary.'} onClick={() => runRowAction(rowKey('convert-analysis'), '/convert ' + path + ' analysis')}>{armedRows[rowKey('convert-analysis')] ? isResearch ? 'Click again: research sessions end and scheduled tasks turn off' : 'Click again: it moves to discussions/ as an analysis board' : 'Turn into an analysis board'}</button>
            : convertTarget === 'research'
            ? <button key={convertTarget} type="button" title="Move it to discussions/ with a .research marker: the same agents start fresh sessions with the research rulebook, briefed from its transcripts and latest summary." onClick={() => runRowAction(rowKey('convert-research'), '/convert ' + path + ' research')}>{armedRows[rowKey('convert-research')] ? 'Click again: it moves to discussions/ as a research board' : 'Turn into research'}</button>
            : <button key={convertTarget} type="button" title={isResearch ? 'Keep the folder and start fresh sprint sessions; linked recurring tasks are turned off.' : 'Move it to discussions/: its agents keep their sessions and are told the new folder; the worker can then be sent work.'} onClick={() => runRowAction(rowKey('convert'), '/convert ' + path)}>{armedRows[rowKey('convert')] ? isResearch ? 'Click again: research sessions end and scheduled tasks turn off' : 'Click again: it moves to discussions/' : 'Turn into a sprint'}</button>)}
          {(brainstorm || archived || !(current && !room?.started)) && <button type="button" title={freshTitle} onClick={() => runRowAction(rowKey('fresh'), '/fresh ' + ref)}>{armedRows[rowKey('fresh')] ? freshWarning : 'Start fresh'}</button>}
          {canDelete && <button type="button" disabled={deleteDisabled} title={deleteTitle} onClick={() => runRowAction(rowKey('delete'), '/delete ' + ref)}>{armedRows[rowKey('delete')] ? deleteWarning : 'Delete'}</button>}
          {isSprint && <><button type="button" disabled={!!rollback && ['queued', 'running'].includes(rollback.status)} title="Queue a worker rollback, including merged commits. Review its report before separately confirming archive; main stays yours to merge." onClick={() => runRowAction(rowKey('rollback'), '/rollback ' + ref, false)}>{armedRows[rowKey('rollback')] ? 'Click again: queue rollback of this sprint’s implementation' : rollback && ['queued', 'running'].includes(rollback.status) ? 'Rollback ' + rollback.status : 'Archive with rollback'}</button>
            {rollback?.status === 'ready' && <button type="button" disabled={current || !closed} title={!closed ? 'Close the sprint before archiving it.' : current ? 'Switch to another sprint before confirming archive' : 'Review the rollback report first. Archive the sprint; merging its worker branch into main stays manual.'} onClick={() => runRowAction(rowKey('archive-rollback'), '/archive-rollback ' + ref, false)}>{armedRows[rowKey('archive-rollback')] ? 'Click again: I reviewed the rollback report; archive' : 'Confirm archive after rollback'}</button>}</>}
          {ordering && <><button type="button" aria-label={`Move ${label} up`} disabled={index === 0} onClick={() => { onCloseRowMenu(); reorder(name, index - 1); }}>Move up</button><button type="button" aria-label={`Move ${label} down`} disabled={index === ordering.names.length - 1} onClick={() => { onCloseRowMenu(); reorder(name, index + 1); }}>Move down</button></>}
        </div>
      </details>}
    </div>;
  };

  const unstarted = (room?.open ?? []).filter((entry) => !entry.current && !entry.active && entry.kind !== 'porch'); // the Porch has its own row
  const unstartedOf = (section: 'sprints' | 'analysis' | 'research' | 'brainstorms') => unstarted.filter((entry) =>
    section === 'research' ? !!entry.research : section === 'analysis' ? !!entry.analysis : section === 'brainstorms' ? !!entry.brainstorm : !entry.research && !entry.analysis && !entry.brainstorm);
  const openUnstarted = (section: 'sprints' | 'analysis' | 'research' | 'brainstorms') => unstartedOf(section).map((entry) => {
    const allowsWorkReady = entry.kind ? !!policy?.kinds[entry.kind]?.allowsWorkReady : false;
    const state = entry.ongoing || entry.working ? 'ongoing' : !entry.started ? 'not started' : entry.waitingForInput ? 'waiting for input' : entry.readyForAutoDev ? 'ready for auto dev' : entry.workReady && allowsWorkReady ? 'work ready' : entry.finished && allowsWorkReady ? 'finished' : 'idle';
    const showRemove = canRowAct && !entry.started && !entry.working && !entry.workerBusy && !entry.ongoing;
    const removeReason = entry.cancelDisabledReason || undefined;
    return <div className="board-row row discussion-row" key={entry.url}>
      <div className="discussion-block">
        <a href={entry.url}>{entry.workbench ? '🔧 ' : entry.research ? '🔬 ' : entry.analysis ? '📊 ' : ''}{entry.title}</a>
        <div className="local-label" title={state === 'waiting for input' ? entry.waitingReason || undefined : undefined}>{state}{entry.working && section === 'sprints' ? ' · worker working' : ''}</div>
        {section === 'research' && <div className="local-label">Laps: 0 · Last: — · Next: —</div>}
      </div>
      {showRemove && <button type="button" className="row-remove" disabled={!!removeReason} title={removeReason ?? `Remove ${entry.title}`} aria-label={`Remove ${entry.title}`} onClick={() => onRemoveUnstarted(entry.url)}>✕</button>}
    </div>;
  });

  const workerNow = room?.open?.find((entry) => entry.current)?.working ? ' · worker working' : '';
  const sprintsHint = !canCreate('sprint') || (room?.brainstorm && canAddBoards) ? ''
    : !activeSprints.length && !unstartedOf('sprints').length && !hasRemoteReceived ? (room?.started ? '' : 'No active sprints: your first message starts one.') + workerNow
    : room && !room.started && canAddBoards ? 'Your first message starts a new sprint, or click a board to switch or peek.' + workerNow : '';
  const analysisHint = !canCreate('analysis') ? ''
    : room?.analysis && !room.active && canAddBoards ? 'Your first message names this analysis board and saves it here.' : !boards.analysis.length && !unstartedOf('analysis').length ? 'No analysis boards yet: use the 📊 icon in the header to start one.' : '';
  const researchHint = room?.research && !room.active && canAddBoards ? 'Your first message names this research board and saves it here.' : !boards.research.length && !unstartedOf('research').length ? 'No research boards yet: use the 🔬 icon in the header to start one.' : '';
  const brainstormsHint = room?.brainstorm && !room.active && canAddBoards ? 'Your first message names this brainstorm and saves it here.' : !orderedBrainstorms.length && !unstartedOf('brainstorms').length ? 'No brainstorms yet: use the 💡 icon in the header to start one.' : '';

  // The Porch's row: always there, even before its first use; it has no actions.
  const porchRow = () => {
    const current = policy?.current.kind === 'porch';
    const elsewhere = room?.open?.find((entry) => entry.kind === 'porch' && !entry.current);
    const status = boardRowStatus(boardRowStatusInput(room, workerInfo, { name: 'porch', path: 'porch', brainstorm: false }));
    const content = <>🪑 The Porch</>;
    return <div className={'board-row row discussion-row porch-row' + (current ? ' in-use' : '')}><div className="discussion-block">
      {elsewhere ? <a className="entry porch" title={boardCreationTooltip('porch', room!)} href={elsewhere.url}>{content}</a>
        : <button type="button" className="entry porch" title={boardCreationTooltip('porch', room!)} aria-current={current ? 'true' : undefined} disabled={!canRowAct} onClick={onOpenPorch}>{content}</button>}
      <div className="local-label">{status.state === 'ongoing' ? status.text : 'talk freely, grow ideas'}</div>
    </div></div>;
  };

  return <div id="list-pane"><div id="board-list">
    {policy?.kinds.porch && porchRow()}
    {(canCreate('sprint') || activeSprints.length + unstartedOf('sprints').length > 0 || (workerInfo?.pending?.some((item) => !activeSprints.includes(item.lane ?? '')) ?? false)) && <details className="list-section" open={openSections.has('sprints')} onToggle={(e) => onToggleSection('sprints', e.currentTarget.open)}><summary><span className="boards-header"><span>Sprints ({activeSprints.length + unstartedOf('sprints').length})</span>{room && canAddBoards && (canCreate('sprint') || canCreate('workbench')) && <span className="boards-new">{canCreate('sprint') && !!(room.active || policy?.current.kind !== 'sprint') && <button type="button" title={boardCreationTooltip('sprint', room)} aria-label="New sprint" className={armedCreation['/new'] ? 'armed' : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onCreateBoard('/new'); }}>+🏃</button>}{canCreate('workbench') && <button type="button" title={boardCreationTooltip('workbench', room)} aria-label="New workbench" className={armedCreation['/workbench'] ? 'armed' : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onCreateBoard('/workbench'); }}>+🔧</button>}</span>}</span>{(armedCreation['/new'] || armedCreation['/workbench']) && <span className="boards-creation-warning">Click again: this session ends and the chat clears</span>}</summary>{openUnstarted('sprints')}{workerInfo?.pending?.filter((item) => !activeSprints.includes(item.lane ?? '')).map((item) => <div className="worker-pending" key={item.branch}>⚠ {item.branch}: {[item.ahead && `${item.ahead} ${item.ahead === 1 ? 'commit' : 'commits'} not merged into main`, item.dirty && 'uncommitted changes'].filter(Boolean).join(' · ')}</div>)}{activeSprints.map((name) => boardRow(name, 'discussions/' + name, false, false, canOrder ? { kind: 'sprints', names: activeSprints } : undefined))}{sprintsHint && <span className="hint">{sprintsHint}</span>}</details>}
    {(canCreate('analysis') || boards.analysis.length + unstartedOf('analysis').length > 0) && <details className="list-section" open={openSections.has('analysis')} onToggle={(e) => onToggleSection('analysis', e.currentTarget.open)}><summary><span className="boards-header"><span>Analysis ({boards.analysis.length + unstartedOf('analysis').length})</span>{room && canAddBoards && canCreate('analysis') && <span className="boards-new"><button type="button" title={boardCreationTooltip('analysis', room)} aria-label="New analysis" className={armedCreation['/analysis'] ? 'armed' : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onCreateBoard('/analysis'); }}>+📊</button></span>}</span>{(armedCreation['/analysis']) && <span className="boards-creation-warning">Click again: this session ends and the chat clears</span>}</summary>{openUnstarted('analysis')}{boards.analysis.map((name) => boardRow(name, 'discussions/' + name, false))}{analysisHint && <span className="hint">{analysisHint}</span>}</details>}
    <details className="list-section" open={openSections.has('research')} onToggle={(e) => onToggleSection('research', e.currentTarget.open)}><summary><span className="boards-header"><span>Research ({boards.research.length + unstartedOf('research').length})</span>{room && canAddBoards && canCreate('research') && <span className="boards-new"><button type="button" title={boardCreationTooltip('research', room)} aria-label="New research" className={armedCreation['/research'] ? 'armed' : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onCreateBoard('/research'); }}>+🔬</button></span>}</span>{(armedCreation['/research']) && <span className="boards-creation-warning">Click again: this session ends and the chat clears</span>}</summary>{openUnstarted('research')}{boards.research.map((name) => boardRow(name, 'discussions/' + name, false))}{researchHint && <span className="hint">{researchHint}</span>}</details>
    <details className="list-section" open={openSections.has('brainstorms')} onToggle={(e) => onToggleSection('brainstorms', e.currentTarget.open)}><summary><span className="boards-header"><span>Brainstorms ({orderedBrainstorms.length + unstartedOf('brainstorms').length})</span>{room && canAddBoards && canCreate('brainstorm') && <span className="boards-new"><button type="button" title={boardCreationTooltip('brainstorm', room)} aria-label="New brainstorm" className={armedCreation['/brainstorm'] ? 'armed' : undefined} onClick={(e) => { e.preventDefault(); e.stopPropagation(); onCreateBoard('/brainstorm'); }}>+💡</button></span>}</span>{(armedCreation['/brainstorm']) && <span className="boards-creation-warning">Click again: this session ends and the chat clears</span>}</summary>{openUnstarted('brainstorms')}{orderedBrainstorms.map((name) => boardRow(name, 'brainstorms/' + name, true, false, canOrder ? { kind: 'brainstorms', names: orderedBrainstorms } : undefined))}{brainstormsHint && <span className="hint">{brainstormsHint}</span>}</details>
    {queueSlot}
    <details className="list-section" open={openSections.has('archived-deferred')} onToggle={(e) => onToggleSection('archived-deferred', e.currentTarget.open)}><summary>Archived · Deferred ({boards.inactive.length})</summary>{boards.inactive.map(({ name, path, brainstorm }) => boardRow(name, path, brainstorm, true))}</details>
    {peersSlot}
  </div></div>;
}
