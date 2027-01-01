import { useLayoutEffect, useRef, useState } from 'react';
import type { BoardKind, ContinuedFromInfo, QueueData, QueuedBoard, QueueRequest, QueueStartReply, ResearchKind, ScheduleData, ScheduledQueuedBoard, ScheduleRequest } from '../../src/contract.d.ts';

const KIND_ICON: Record<BoardKind, string> = {
  sprint: '🏃',
  workbench: '🔧',
  analysis: '📊',
  research: '🔬',
  brainstorm: '💡',
  porch: '🪑',
};

const KIND_NAME: Record<BoardKind, string> = {
  sprint: 'Sprint',
  workbench: 'Workbench',
  analysis: 'Analysis board',
  research: 'Research board',
  brainstorm: 'Brainstorm',
  porch: 'The Porch',
};

// The Porch takes no results back: Send result back isn't offered, and a file's send-back is ignored.
const isPorch = (from: string) => from.trim().replace(/\/+$/, '') === 'porch';
const PORCH_SEND_BACK_HINT = 'The Porch takes no results back, so this file’s send-back: true is ignored.';
const canSendBack = (queuedBoard: QueuedBoard) => queuedBoard.source?.status === 'available' && !isPorch(queuedBoard.from);

function formatSource(from: string): string {
  const s = from.trim();
  if (!s) return '';
  if (isPorch(s)) return 'The Porch';
  const stripped = s.replace(/^(?:discussions|brainstorms)\/(?:archive\/|deferred\/)?/, '');
  return stripped.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ') || s;
}

function tooltipFor(queuedBoard: QueuedBoard): string {
  const parts: string[] = [];
  if (queuedBoard.why) parts.push(`Why: ${queuedBoard.why}`);
  if (queuedBoard.from) parts.push(`From: ${queuedBoard.from}`);
  if (queuedBoard.by || queuedBoard.date) parts.push([queuedBoard.by && `By: ${queuedBoard.by}`, queuedBoard.date].filter(Boolean).join(' · '));
  if (queuedBoard.body) parts.push(`${queuedBoard.kind === 'workbench' ? 'Instruction' : 'Opening message'}:\n${queuedBoard.body}`);
  return parts.join('\n\n') || queuedBoard.title;
}

const pad2 = (n: number) => String(n).padStart(2, '0');
function localDateInput(d = new Date()): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
function localTimeInput(d = new Date()): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}
function formatScheduleStart(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}
function scheduleStateLabel(sched: ScheduledQueuedBoard): { label: string; cls: string } {
  if (sched.running || sched.state === 'running') return { label: 'Running', cls: 'warn' };
  if (sched.state === 'waiting') return { label: 'Waiting', cls: 'warn' };
  if (sched.state === 'needs-reapproval') return { label: 'Needs re-approval', cls: 'warn' };
  if (sched.state === 'needs-review') return { label: 'Needs review', cls: 'warn' };
  if (sched.state === 'failed') return { label: 'Failed', cls: 'err' };
  if (sched.state === 'stopped') return { label: 'Stopped', cls: 'warn' };
  if (sched.state === 'done') return { label: 'Finished', cls: 'ok' };
  return { label: 'Scheduled', cls: '' };
}

type FormState = {
  mode: 'add' | 'edit';
  id?: string;
  kind: BoardKind;
  title: string;
  why: string;
  from: string;
  sendBack: boolean;
  researchKind: ResearchKind;
  body: string;
  error: string | null;
};

export interface BoardQueueProps {
  queuedBoards: QueuedBoard[];
  open: boolean;
  onToggle: (open: boolean) => void;
  creatable: BoardKind[];
  currentBoard: string | null;
  canAct: boolean;
  rowMenu: string | null;
  setRowMenu: (key: string | null) => void;
  onOpenRowMenu: (key: string) => void;
  post: (path: '__queue' | '__schedule', body: QueueRequest | ScheduleRequest) => Promise<Response>;
  onQueueChange: (queuedBoards: QueuedBoard[]) => void;
  onStarted?: (url: string | null) => void;
  boardUrlFor?: (boardRef: string) => string | null;
  sourceAction?: (source: Extract<ContinuedFromInfo, { status: 'available' }>) => { openUrl: string | null; tip: string; open: () => void };
  onOpenBoard?: (boardRef: string) => void;
  status: (text: string, error?: boolean) => void;
}

export function BoardQueue({
  queuedBoards,
  open,
  onToggle,
  creatable,
  currentBoard,
  canAct,
  rowMenu,
  setRowMenu,
  onOpenRowMenu,
  post,
  onQueueChange,
  onStarted,
  boardUrlFor,
  sourceAction,
  onOpenBoard,
  status,
}: BoardQueueProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [startTarget, setStartTarget] = useState<{ queuedBoard: QueuedBoard; sendBack: boolean; changed?: boolean; ambiguous?: boolean; error: string | null } | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const [scheduleTarget, setScheduleTarget] = useState<{ queuedBoard: QueuedBoard; date: string; time: string; error: string | null } | null>(null);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const formDialogRef = useRef<HTMLDialogElement>(null);
  const startDialogRef = useRef<HTMLDialogElement>(null);
  const scheduleDialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const el = formDialogRef.current;
    if (form && el && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
  }, [!!form]);

  useLayoutEffect(() => {
    const el = startDialogRef.current;
    if (startTarget && el && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
  }, [!!startTarget]);

  useLayoutEffect(() => {
    const el = scheduleDialogRef.current;
    if (scheduleTarget && el && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
  }, [!!scheduleTarget]);

  const toggleExpand = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openAdd = () => {
    const defaultKind: BoardKind = creatable[0] ?? 'sprint';
    setForm({
      mode: 'add',
      kind: defaultKind,
      title: '',
      why: '',
      from: currentBoard ?? '',
      sendBack: false,
      researchKind: { deep: false, theoretical: false },
      body: '',
      error: null,
    });
  };

  const openEdit = (queuedBoard: QueuedBoard) => {
    setRowMenu(null);
    setForm({
      mode: 'edit',
      id: queuedBoard.id,
      kind: queuedBoard.kind,
      title: queuedBoard.title,
      why: queuedBoard.why,
      from: queuedBoard.from,
      sendBack: !!queuedBoard.sendBack,
      researchKind: { deep: !!queuedBoard.researchKind?.deep, theoretical: !!queuedBoard.researchKind?.theoretical },
      body: queuedBoard.body,
      error: null,
    });
  };

  const submitForm = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form || formBusy) return;
    setFormBusy(true);
    setForm((cur) => (cur ? { ...cur, error: null } : null));
    try {
      const req: QueueRequest = form.mode === 'add'
        ? {
            action: 'add',
            kind: form.kind,
            title: form.title,
            why: form.why,
            from: form.from,
            sendBack: form.sendBack && !isPorch(form.from),
            researchKind: form.kind === 'research' ? form.researchKind : undefined,
            body: form.body,
          }
        : {
            action: 'edit',
            id: form.id!,
            kind: form.kind,
            title: form.title,
            why: form.why,
            from: form.from,
            sendBack: form.sendBack && !isPorch(form.from),
            researchKind: form.kind === 'research' ? form.researchKind : undefined,
            body: form.body,
          };
      const response = await post('__queue', req);
      if (!response.ok) {
        const msg = (await response.text()) || `HTTP ${response.status}`;
        setForm((cur) => (cur ? { ...cur, error: msg } : null));
        return;
      }
      const data = (await response.json()) as QueueData;
      if (Array.isArray(data?.queuedBoards)) onQueueChange(data.queuedBoards);
      setForm(null);
    } catch (err) {
      setForm((cur) => (cur ? { ...cur, error: err instanceof Error ? err.message : String(err) } : null));
    } finally {
      setFormBusy(false);
    }
  };

  const reorderIds = async (nextOrder: string[]) => {
    const byId = new Map(queuedBoards.map((b) => [b.id, b]));
    const optimistic = nextOrder.map((id) => byId.get(id)).filter((b): b is QueuedBoard => !!b);
    if (optimistic.length === queuedBoards.length) onQueueChange(optimistic);
    try {
      const response = await post('__queue', { action: 'reorder', order: nextOrder });
      if (!response.ok) {
        status((await response.text()) || `Could not reorder queue (HTTP ${response.status}).`, true);
        return;
      }
      const data = (await response.json()) as QueueData;
      if (Array.isArray(data?.queuedBoards)) onQueueChange(data.queuedBoards);
    } catch (err) {
      status(err instanceof Error ? err.message : String(err), true);
    }
  };

  const moveQueuedBoard = (id: string, toIndex: number) => {
    setRowMenu(null);
    const ids = queuedBoards.map((b) => b.id);
    const without = ids.filter((item) => item !== id);
    without.splice(Math.max(0, Math.min(toIndex, without.length)), 0, id);
    void reorderIds(without);
  };

  const dropQueuedBoard = async (queuedBoard: QueuedBoard) => {
    setRowMenu(null);
    try {
      const response = await post('__queue', { action: 'drop', id: queuedBoard.id });
      if (!response.ok) {
        status((await response.text()) || `Could not drop queued board (HTTP ${response.status}).`, true);
        return;
      }
      const data = (await response.json()) as QueueData;
      if (Array.isArray(data?.queuedBoards)) onQueueChange(data.queuedBoards);
    } catch (err) {
      status(err instanceof Error ? err.message : String(err), true);
    }
  };

  const openScheduleStart = (queuedBoard: QueuedBoard) => {
    setRowMenu(null);
    const now = new Date();
    setScheduleTarget({
      queuedBoard,
      date: localDateInput(now),
      time: localTimeInput(now),
      error: null,
    });
  };

  const confirmScheduleStart = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!scheduleTarget || scheduleBusy) return;
    setScheduleBusy(true);
    setScheduleTarget((cur) => (cur ? { ...cur, error: null } : null));
    const qb = scheduleTarget.queuedBoard;
    try {
      const response = await post('__schedule', {
        action: 'scheduleQueue',
        queueId: qb.id,
        title: qb.title,
        date: scheduleTarget.date,
        time: scheduleTarget.time,
        approved: {
          kind: qb.kind,
          researchKind: qb.kind === 'research'
            ? { deep: !!qb.researchKind?.deep, theoretical: !!qb.researchKind?.theoretical }
            : { deep: false, theoretical: false },
          from: qb.from,
          body: qb.body,
          sendBack: !!qb.sendBack,
        },
      });
      if (!response.ok) {
        const msg = (await response.text()) || `HTTP ${response.status}`;
        setScheduleTarget((cur) => (cur ? { ...cur, error: msg } : null));
        return;
      }
      const data = (await response.json()) as ScheduleData;
      const saved = data?.queued?.find((item) => item.id === qb.id) ?? null;
      if (saved) {
        onQueueChange(queuedBoards.map((item) => (item.id === qb.id ? { ...item, schedule: saved } : item)));
      }
      setScheduleTarget(null);
      status(`Scheduled start for ${qb.title}.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setScheduleTarget((cur) => (cur ? { ...cur, error: msg } : null));
    } finally {
      setScheduleBusy(false);
    }
  };

  const confirmStart = async (forceResend = false) => {
    if (!startTarget || startBusy) return;
    setStartBusy(true);
    setStartTarget((cur) => (cur ? { ...cur, error: null } : null));
    try {
      const response = await post('__queue', {
        action: 'start',
        id: startTarget.queuedBoard.id,
        expectedBody: startTarget.queuedBoard.body,
        ...(canSendBack(startTarget.queuedBoard) ? { sendBack: startTarget.sendBack } : {}),
        ...(forceResend ? { forceResend: true } : {}),
      });
      if (!response.ok) {
        const raw = await response.text();
        let parsed: QueueStartReply | null = null;
        try { parsed = raw ? (JSON.parse(raw) as QueueStartReply) : null; } catch {}
        if (parsed?.changed && parsed.queuedBoard) {
          if (Array.isArray(parsed.queuedBoards)) onQueueChange(parsed.queuedBoards);
          setStartTarget({
            queuedBoard: parsed.queuedBoard,
            sendBack: canSendBack(parsed.queuedBoard) ? startTarget.sendBack : false,
            changed: true,
            ambiguous: parsed.queuedBoard.pendingStatus === 'sending',
            error: parsed.error ?? 'This queued board changed since you opened Start. Review the updated text below and confirm again.',
          });
          return;
        }
        if (parsed?.ambiguous && parsed.queuedBoard) {
          if (Array.isArray(parsed.queuedBoards)) onQueueChange(parsed.queuedBoards);
          setStartTarget({
            queuedBoard: parsed.queuedBoard,
            sendBack: canSendBack(parsed.queuedBoard) ? startTarget.sendBack : false,
            ambiguous: true,
            error: parsed.error ?? 'This may already have been sent. Check the board before sending again.',
          });
          return;
        }
        const msg = raw || `HTTP ${response.status}`;
        setStartTarget((cur) => (cur ? { ...cur, error: msg } : null));
        status(`Could not start queued board: ${msg}`, true);
        return;
      }
      const data = (await response.json()) as QueueStartReply;
      if (Array.isArray(data?.queuedBoards)) onQueueChange(data.queuedBoards);
      setStartTarget(null);
      if (data.url && onStarted) onStarted(data.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStartTarget((cur) => (cur ? { ...cur, error: msg } : null));
      status(`Could not start queued board: ${msg}`, true);
    } finally {
      setStartBusy(false);
    }
  };

  const renderBoardLink = (boardRef: string) => {
    const openUrl = boardUrlFor?.(boardRef) ?? null;
    return (
      <a
        href={openUrl ?? '#'}
        className="queue-board-link"
        onClick={(e) => {
          if (!openUrl) {
            e.preventDefault();
            setStartTarget(null);
            onOpenBoard?.(boardRef);
          }
        }}
      >
        {boardRef}
      </a>
    );
  };

  const sourceLinkIcon = (
    <svg className="queue-source-icon" width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 9.5l3-3" />
      <path d="M8.5 4.5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L12 8" />
      <path d="M7.5 11.5L6 13a2.5 2.5 0 0 1-3.5-3.5L4 8" />
    </svg>
  );

  const renderSource = (queuedBoard: QueuedBoard, sourceLabel: string) => {
    if (!sourceLabel) return null;
    if (queuedBoard.source?.status === 'available' && sourceAction) {
      const { openUrl, tip, open } = sourceAction(queuedBoard.source);
      if (openUrl) {
        return (
          <a
            className="queue-source-link"
            href={openUrl}
            title={tip}
            onClick={(event) => {
              event.stopPropagation();
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
              event.preventDefault();
              open();
            }}
          >
            {sourceLabel}
            {sourceLinkIcon}
          </a>
        );
      }
      return (
        <button
          type="button"
          className="queue-source-link"
          title={tip}
          onClick={(event) => {
            event.stopPropagation();
            open();
          }}
        >
          {sourceLabel}
          {sourceLinkIcon}
        </button>
      );
    }
    return <span className="queue-source-unavailable" title={`Source unavailable (${queuedBoard.from})`}>{sourceLabel}</span>;
  };

  const formKinds: BoardKind[] = form && !creatable.includes(form.kind) ? [form.kind, ...creatable] : creatable;

  return <>
    <details className="list-section" open={open} onToggle={(e) => onToggle(e.currentTarget.open)}>
      <summary>
        <span className="boards-header">
          <span>Queue ({queuedBoards.length})</span>
          {canAct && creatable.length > 0 && (
            <span className="boards-new">
              <button
                type="button"
                title="Add a board to the queue"
                aria-label="Add queued board"
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); openAdd(); }}
              >+ Add</button>
            </span>
          )}
        </span>
      </summary>
      {queuedBoards.length === 0 && <span className="hint">No queued boards.</span>}
      {queuedBoards.map((queuedBoard, index) => {
        const menuKey = 'queue:' + queuedBoard.id;
        const isExpanded = expanded.has(queuedBoard.id);
        const kindBadge = queuedBoard.kind === 'research'
          ? [queuedBoard.researchKind?.deep && 'Deep', queuedBoard.researchKind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ')
          : '';
        const sourceLabel = formatSource(queuedBoard.from);
        const tip = tooltipFor(queuedBoard);
        return (
          <div
            key={queuedBoard.id}
            className="board-row row discussion-row queue-row"
            onDragOver={(event) => {
              if (draggedId && draggedId !== queuedBoard.id) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }
            }}
            onDrop={(event) => {
              if (!draggedId || draggedId === queuedBoard.id) return;
              event.preventDefault();
              const remaining = queuedBoards.map((b) => b.id).filter((id) => id !== draggedId);
              const targetIdx = remaining.indexOf(queuedBoard.id);
              if (targetIdx < 0) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              remaining.splice(targetIdx + (event.clientY > bounds.top + bounds.height / 2 ? 1 : 0), 0, draggedId);
              setDraggedId(null);
              void reorderIds(remaining);
            }}
          >
            {canAct && queuedBoards.length > 1 && (
              <span
                className="drag-handle"
                draggable
                title="Drag to reorder"
                aria-label={`Drag ${queuedBoard.title} to reorder`}
                onDragStart={(event) => {
                  setDraggedId(queuedBoard.id);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', queuedBoard.id);
                }}
                onDragEnd={() => setDraggedId(null)}
              >⠿</span>
            )}
            <div className="discussion-block">
              <button
                type="button"
                className="entry queue-entry"
                data-kind={queuedBoard.kind}
                title={tip}
                aria-expanded={isExpanded}
                onClick={() => toggleExpand(queuedBoard.id)}
              >
                <span className="queue-kind-icon" aria-hidden="true">{KIND_ICON[queuedBoard.kind] ?? '🏃'} </span>
                {queuedBoard.title}
              </button>
              <div className="local-label">
                {kindBadge && <><span className="research-kind-badge">{kindBadge}</span> </>}
                {renderSource(queuedBoard, sourceLabel)}
                {queuedBoard.pendingBoard && queuedBoard.pendingStatus !== 'sending' && (
                  <span
                    className="queue-pending-badge"
                    title={`Board already created (${queuedBoard.pendingBoard}); Start will retry sending to it`}
                  >
                    {sourceLabel ? ' · ' : ''}retry pending
                  </span>
                )}
              </div>
              {queuedBoard.pendingBoard && queuedBoard.pendingStatus === 'sending' && (
                <div className="local-label queue-pending-badge">
                  This may already have been sent · {renderBoardLink(queuedBoard.pendingBoard)}
                </div>
              )}
              {queuedBoard.schedule && (() => {
                const st = scheduleStateLabel(queuedBoard.schedule);
                const delegatedLabel = queuedBoard.schedule.delegated
                  ? `by agreement on ${queuedBoard.schedule.delegated.boardTitle || queuedBoard.schedule.delegated.board}`
                  : null;
                const tipText = [
                  `Scheduled from ${formatScheduleStart(queuedBoard.schedule.startAt)}`,
                  st.label,
                  delegatedLabel && `Scheduled ${delegatedLabel}`,
                  queuedBoard.schedule.reason,
                ].filter(Boolean).join(' · ');
                return (
                  <div className={`local-label queue-schedule-badge${st.cls ? ' ' + st.cls : ''}`} title={tipText}>
                    ⏰ {formatScheduleStart(queuedBoard.schedule.startAt)} · {st.label}{delegatedLabel ? ` · ${delegatedLabel}` : ''}
                  </div>
                );
              })()}
              {isExpanded && (
                <div className="queue-details">
                  {queuedBoard.why && <div className="queue-why"><strong>Why:</strong> {queuedBoard.why}</div>}
                  {(queuedBoard.by || queuedBoard.date) && (
                    <div className="local-label">{[queuedBoard.by, queuedBoard.date].filter(Boolean).join(' · ')}</div>
                  )}
                  <pre className="queue-body">{queuedBoard.body}</pre>
                </div>
              )}
            </div>
            {canAct && (
              <details
                className="menu row-menu"
                open={rowMenu === menuKey}
                onToggle={(event) => {
                  const isOpen = event.currentTarget.open;
                  if (isOpen && rowMenu !== menuKey) onOpenRowMenu(menuKey);
                  else if (!isOpen && rowMenu === menuKey) setRowMenu(null);
                }}
              >
                <summary aria-label={`Queue actions for ${queuedBoard.title}`} title="Actions">⋯</summary>
                <div className="row-menu-items menu-items" hidden={rowMenu !== menuKey}>
                  <button
                    type="button"
                    disabled={queuedBoard.starting}
                    onClick={() => {
                      setRowMenu(null);
                      const initialSendBack = typeof queuedBoard.pendingSendBack === 'boolean'
                        ? queuedBoard.pendingSendBack
                        : !!queuedBoard.sendBack;
                      setStartTarget({ queuedBoard, sendBack: initialSendBack, error: null });
                    }}
                  >
                    {queuedBoard.pendingBoard ? 'Start (retry)' : 'Start'}
                  </button>
                  <button
                    type="button"
                    disabled={queuedBoard.starting || !!queuedBoard.schedule?.running}
                    onClick={() => openScheduleStart(queuedBoard)}
                  >
                    Schedule start…
                  </button>
                  <button type="button" disabled={queuedBoard.starting} onClick={() => openEdit(queuedBoard)}>Edit</button>
                  <button type="button" disabled={queuedBoard.starting} onClick={() => void dropQueuedBoard(queuedBoard)}>Drop</button>
                  {queuedBoards.length > 1 && (
                    <>
                      <button
                        type="button"
                        aria-label={`Move ${queuedBoard.title} up`}
                        disabled={index === 0}
                        onClick={() => moveQueuedBoard(queuedBoard.id, index - 1)}
                      >Move up</button>
                      <button
                        type="button"
                        aria-label={`Move ${queuedBoard.title} down`}
                        disabled={index === queuedBoards.length - 1}
                        onClick={() => moveQueuedBoard(queuedBoard.id, index + 1)}
                      >Move down</button>
                    </>
                  )}
                </div>
              </details>
            )}
          </div>
        );
      })}
    </details>

    {form && (
      <dialog
        ref={formDialogRef}
        aria-label={form.mode === 'add' ? 'Add queued board' : 'Edit queued board'}
        className="board-dialog queue-dialog"
        onCancel={(event) => { event.preventDefault(); if (!formBusy) setForm(null); }}
      >
        <h3>{form.mode === 'add' ? 'Add queued board' : 'Edit queued board'}</h3>
        <form onSubmit={(e) => void submitForm(e)} className="queue-form">
          <label>
            <span>Board kind</span>
            <select
              aria-label="Board kind"
              value={form.kind}
              disabled={formBusy}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, kind: e.target.value as BoardKind } : null))}
            >
              {formKinds.map((k) => (
                <option key={k} value={k}>{KIND_ICON[k]} {KIND_NAME[k]}</option>
              ))}
            </select>
          </label>
          {form.kind === 'research' && (
            <div className="queue-research-kind" role="group" aria-label="Research kind">
              <label className="queue-check">
                <input
                  type="checkbox"
                  checked={form.researchKind.deep}
                  disabled={formBusy}
                  onChange={(e) => setForm((cur) => (cur ? { ...cur, researchKind: { ...cur.researchKind, deep: e.target.checked } } : null))}
                />
                <span>Deep</span>
              </label>
              <label className="queue-check">
                <input
                  type="checkbox"
                  checked={form.researchKind.theoretical}
                  disabled={formBusy}
                  onChange={(e) => setForm((cur) => (cur ? { ...cur, researchKind: { ...cur.researchKind, theoretical: e.target.checked } } : null))}
                />
                <span>Theoretical</span>
              </label>
              <span className="hint">Neither selected: Feasibility</span>
            </div>
          )}
          <label>
            <span>Title</span>
            <input
              type="text"
              aria-label="Title"
              required
              disabled={formBusy}
              value={form.title}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, title: e.target.value } : null))}
            />
          </label>
          <label>
            <span>Why</span>
            <input
              type="text"
              aria-label="Why"
              disabled={formBusy}
              value={form.why}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, why: e.target.value } : null))}
            />
          </label>
          <label>
            <span>Source board</span>
            <input
              type="text"
              aria-label="Source board"
              disabled={formBusy}
              value={form.from}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, from: e.target.value } : null))}
            />
          </label>
          {!isPorch(form.from) && <label className="queue-check">
            <input
              type="checkbox"
              checked={form.sendBack}
              disabled={formBusy}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, sendBack: e.target.checked } : null))}
            />
            <span>Send result back to source board</span>
          </label>}
          <label>
            <span>{form.kind === 'workbench' ? 'Worker instruction' : 'Opening message'}</span>
            <textarea
              aria-label={form.kind === 'workbench' ? 'Worker instruction' : 'Opening message'}
              required
              rows={5}
              disabled={formBusy}
              value={form.body}
              onChange={(e) => setForm((cur) => (cur ? { ...cur, body: e.target.value } : null))}
            />
          </label>
          {form.error && <p role="alert" className="queue-error">{form.error}</p>}
          <div className="queue-dialog-actions">
            <button type="button" disabled={formBusy} onClick={() => setForm(null)}>Cancel</button>
            <button type="submit" disabled={formBusy}>{form.mode === 'add' ? 'Add queued board' : 'Save'}</button>
          </div>
        </form>
      </dialog>
    )}

    {startTarget && (
      <dialog
        ref={startDialogRef}
        aria-label={`Start ${startTarget.queuedBoard.title}`}
        className="board-dialog queue-dialog"
        onCancel={(event) => { event.preventDefault(); if (!startBusy) setStartTarget(null); }}
      >
        <h3>Start {KIND_ICON[startTarget.queuedBoard.kind]} {startTarget.queuedBoard.title}?</h3>
        <p className="local-label">
          {KIND_NAME[startTarget.queuedBoard.kind]}
          {startTarget.queuedBoard.kind === 'research' && (
            <> · {[startTarget.queuedBoard.researchKind?.deep && 'Deep', startTarget.queuedBoard.researchKind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ') || 'Feasibility'}</>
          )}
          {startTarget.queuedBoard.from && <> · From: {startTarget.queuedBoard.from}</>}
        </p>
        {startTarget.queuedBoard.pendingBoard && (startTarget.ambiguous || startTarget.queuedBoard.pendingStatus === 'sending') ? (
          <p className="discard-warn" role="alert">
            This may already have been sent. Check {renderBoardLink(startTarget.queuedBoard.pendingBoard)} before sending again.
          </p>
        ) : startTarget.queuedBoard.pendingBoard ? (
          <p className="discard-warn">
            Board <code>{startTarget.queuedBoard.pendingBoard}</code> was already created on an earlier attempt.
            Starting will send this text to that same board without creating a duplicate.
          </p>
        ) : null}
        {startTarget.changed && (
          <p className="discard-warn" role="alert">
            {startTarget.error ?? 'This queued board changed since you opened Start. Review the updated text below and confirm again.'}
          </p>
        )}
        <p>{startTarget.queuedBoard.kind === 'workbench' ? 'Exact worker instruction to send:' : 'Exact opening message to send:'}</p>
        <pre className="queue-confirm-text">{startTarget.queuedBoard.body}</pre>
        {isPorch(startTarget.queuedBoard.from) && startTarget.queuedBoard.sendBack && <p className="settings-hint">{PORCH_SEND_BACK_HINT}</p>}
        {startTarget.queuedBoard.source?.status === 'available' && canSendBack(startTarget.queuedBoard) && (
          <>
            <label className="queue-check">
              <input
                type="checkbox"
                checked={startTarget.sendBack}
                disabled={startBusy}
                onChange={(e) => setStartTarget((cur) => (cur ? { ...cur, sendBack: e.target.checked } : null))}
              />
              <span>Send result back to {startTarget.queuedBoard.source.title}</span>
            </label>
            {startTarget.queuedBoard.source.kind !== 'workbench' && (
              <p className="settings-hint">Starts one round there if that board is open, idle and above the quota floor. If it has unmerged work, its worker first catches up and reruns the tests.</p>
            )}
          </>
        )}
        {startTarget.error && !startTarget.changed && !startTarget.ambiguous && <p role="alert" className="queue-error">{startTarget.error}</p>}
        <div className="queue-dialog-actions">
          <button type="button" disabled={startBusy} onClick={() => setStartTarget(null)}>Cancel</button>
          <button
            type="button"
            disabled={startBusy}
            onClick={() => void confirmStart(!!(startTarget.ambiguous || startTarget.queuedBoard.pendingStatus === 'sending'))}
          >
            {startBusy
              ? 'Starting…'
              : (startTarget.ambiguous || startTarget.queuedBoard.pendingStatus === 'sending')
                ? 'Send again'
                : startTarget.queuedBoard.pendingBoard
                  ? 'Retry send'
                  : 'Start and send'}
          </button>
        </div>
      </dialog>
    )}

    {scheduleTarget && (
      <dialog
        ref={scheduleDialogRef}
        aria-label={`Schedule start for ${scheduleTarget.queuedBoard.title}`}
        className="board-dialog queue-dialog"
        onCancel={(event) => { event.preventDefault(); if (!scheduleBusy) setScheduleTarget(null); }}
      >
        <h3>Schedule {KIND_ICON[scheduleTarget.queuedBoard.kind]} {scheduleTarget.queuedBoard.title}</h3>
        <p className="local-label">
          {KIND_NAME[scheduleTarget.queuedBoard.kind]}
          {scheduleTarget.queuedBoard.kind === 'research' && (
            <> · {[scheduleTarget.queuedBoard.researchKind?.deep && 'Deep', scheduleTarget.queuedBoard.researchKind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ') || 'Feasibility'}</>
          )}
          {scheduleTarget.queuedBoard.from && <> · From: {scheduleTarget.queuedBoard.from}</>}
        </p>
        {scheduleTarget.queuedBoard.pendingBoard && scheduleTarget.queuedBoard.pendingStatus === 'sending' ? (
          <p className="discard-warn" role="alert">
            This may already have been sent. Check {renderBoardLink(scheduleTarget.queuedBoard.pendingBoard)} before sending again.
          </p>
        ) : scheduleTarget.queuedBoard.pendingBoard ? (
          <p className="discard-warn">
            Board <code>{scheduleTarget.queuedBoard.pendingBoard}</code> was already created on an earlier attempt.
            The scheduled run will send this text to that same board without creating a duplicate.
          </p>
        ) : null}
        <form onSubmit={(e) => void confirmScheduleStart(e)} className="queue-form">
          <div className="sched-form-row">
            <label>
              <span>Date (local)</span>
              <input
                type="date"
                aria-label="Date (local)"
                required
                disabled={scheduleBusy}
                value={scheduleTarget.date}
                onChange={(e) => setScheduleTarget((cur) => (cur ? { ...cur, date: e.target.value } : null))}
              />
            </label>
            <label>
              <span>Time (local)</span>
              <input
                type="time"
                aria-label="Time (local)"
                required
                disabled={scheduleBusy}
                value={scheduleTarget.time}
                onChange={(e) => setScheduleTarget((cur) => (cur ? { ...cur, time: e.target.value } : null))}
              />
            </label>
          </div>
          <p className="settings-hint">Starts at or after this time, once no other scheduled board is running, quota is above the floor, and Test prompts pass.</p>
          {scheduleTarget.queuedBoard.sendBack && (
            !scheduleTarget.queuedBoard.from.trim() ? (
              <p className="settings-hint">No source board is set, so no result will be sent back.</p>
            ) : isPorch(scheduleTarget.queuedBoard.from) ? (
              <p className="settings-hint">{PORCH_SEND_BACK_HINT}</p>
            ) : scheduleTarget.queuedBoard.source?.status === 'available' ? (
              <p className="settings-hint">
                Sends its result back to {scheduleTarget.queuedBoard.source.title}.
                {scheduleTarget.queuedBoard.source.kind !== 'workbench' && ' Starts one round there if that board is open, idle and above the quota floor. If it has unmerged work, its worker first catches up and reruns the tests.'}
              </p>
            ) : (
              <p className="settings-hint">Source board could not be resolved yet; sending the result back depends on resolving it at launch.</p>
            )
          )}
          <p>{scheduleTarget.queuedBoard.kind === 'workbench' ? 'Exact worker instruction to send:' : 'Exact opening message to send:'}</p>
          <pre className="queue-confirm-text">{scheduleTarget.queuedBoard.body}</pre>
          {scheduleTarget.error && <p role="alert" className="queue-error">{scheduleTarget.error}</p>}
          <div className="queue-dialog-actions">
            <button type="button" disabled={scheduleBusy} onClick={() => setScheduleTarget(null)}>Cancel</button>
            <button type="submit" disabled={scheduleBusy || scheduleTarget.queuedBoard.pendingStatus === 'sending'}>
              {scheduleBusy ? 'Scheduling…' : 'Schedule start'}
            </button>
          </div>
        </form>
      </dialog>
    )}
  </>;
}
