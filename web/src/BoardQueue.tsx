import { useLayoutEffect, useRef, useState } from 'react';
import type { BoardKind, ContinuedFromInfo, QueueData, QueuedBoard, QueueRequest, QueueStartReply, ResearchKind } from '../../src/contract.d.ts';

const KIND_ICON: Record<BoardKind, string> = {
  sprint: '🏃',
  workbench: '🔧',
  analysis: '📊',
  research: '🔬',
  brainstorm: '💡',
};

const KIND_NAME: Record<BoardKind, string> = {
  sprint: 'Sprint',
  workbench: 'Workbench',
  analysis: 'Analysis board',
  research: 'Research board',
  brainstorm: 'Brainstorm',
};

function formatSource(from: string): string {
  const s = from.trim();
  if (!s) return '';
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

type FormState = {
  mode: 'add' | 'edit';
  id?: string;
  kind: BoardKind;
  title: string;
  why: string;
  from: string;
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
  post: (path: '__queue', body: QueueRequest) => Promise<Response>;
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
  const [startTarget, setStartTarget] = useState<{ queuedBoard: QueuedBoard; changed?: boolean; ambiguous?: boolean; error: string | null } | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const formDialogRef = useRef<HTMLDialogElement>(null);
  const startDialogRef = useRef<HTMLDialogElement>(null);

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

  const confirmStart = async (forceResend = false) => {
    if (!startTarget || startBusy) return;
    setStartBusy(true);
    setStartTarget((cur) => (cur ? { ...cur, error: null } : null));
    try {
      const response = await post('__queue', {
        action: 'start',
        id: startTarget.queuedBoard.id,
        expectedBody: startTarget.queuedBoard.body,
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
                    onClick={() => { setRowMenu(null); setStartTarget({ queuedBoard, error: null }); }}
                  >
                    {queuedBoard.pendingBoard ? 'Start (retry)' : 'Start'}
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
  </>;
}
