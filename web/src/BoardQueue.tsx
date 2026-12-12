import { useLayoutEffect, useRef, useState } from 'react';
import type { BoardKind, QueueData, QueueJob, QueueRequest, QueueStartReply, ResearchKind } from '../../src/contract.d.ts';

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

function tooltipFor(job: QueueJob): string {
  const parts: string[] = [];
  if (job.why) parts.push(`Why: ${job.why}`);
  if (job.from) parts.push(`From: ${job.from}`);
  if (job.by || job.date) parts.push([job.by && `By: ${job.by}`, job.date].filter(Boolean).join(' · '));
  if (job.body) parts.push(`${job.kind === 'workbench' ? 'Instruction' : 'Opening message'}:\n${job.body}`);
  return parts.join('\n\n') || job.title;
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
  jobs: QueueJob[];
  open: boolean;
  onToggle: (open: boolean) => void;
  creatable: BoardKind[];
  currentBoard: string | null;
  canAct: boolean;
  rowMenu: string | null;
  setRowMenu: (key: string | null) => void;
  onOpenRowMenu: (key: string) => void;
  post: (path: '__queue', body: QueueRequest) => Promise<Response>;
  onQueueChange: (jobs: QueueJob[]) => void;
  onStarted?: (url: string | null) => void;
  boardUrlFor?: (boardRef: string) => string | null;
  onOpenBoard?: (boardRef: string) => void;
  status: (text: string, error?: boolean) => void;
}

export function BoardQueue({
  jobs,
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
  onOpenBoard,
  status,
}: BoardQueueProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [startTarget, setStartTarget] = useState<{ job: QueueJob; changed?: boolean; ambiguous?: boolean; error: string | null } | null>(null);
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

  const openEdit = (job: QueueJob) => {
    setRowMenu(null);
    setForm({
      mode: 'edit',
      id: job.id,
      kind: job.kind,
      title: job.title,
      why: job.why,
      from: job.from,
      researchKind: { deep: !!job.researchKind?.deep, theoretical: !!job.researchKind?.theoretical },
      body: job.body,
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
      if (Array.isArray(data?.jobs)) onQueueChange(data.jobs);
      setForm(null);
    } catch (err) {
      setForm((cur) => (cur ? { ...cur, error: err instanceof Error ? err.message : String(err) } : null));
    } finally {
      setFormBusy(false);
    }
  };

  const reorderIds = async (nextOrder: string[]) => {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    const optimistic = nextOrder.map((id) => byId.get(id)).filter((j): j is QueueJob => !!j);
    if (optimistic.length === jobs.length) onQueueChange(optimistic);
    try {
      const response = await post('__queue', { action: 'reorder', order: nextOrder });
      if (!response.ok) {
        status((await response.text()) || `Could not reorder queue (HTTP ${response.status}).`, true);
        return;
      }
      const data = (await response.json()) as QueueData;
      if (Array.isArray(data?.jobs)) onQueueChange(data.jobs);
    } catch (err) {
      status(err instanceof Error ? err.message : String(err), true);
    }
  };

  const moveJob = (id: string, toIndex: number) => {
    setRowMenu(null);
    const ids = jobs.map((j) => j.id);
    const without = ids.filter((item) => item !== id);
    without.splice(Math.max(0, Math.min(toIndex, without.length)), 0, id);
    void reorderIds(without);
  };

  const dropJob = async (job: QueueJob) => {
    setRowMenu(null);
    try {
      const response = await post('__queue', { action: 'drop', id: job.id });
      if (!response.ok) {
        status((await response.text()) || `Could not drop job (HTTP ${response.status}).`, true);
        return;
      }
      const data = (await response.json()) as QueueData;
      if (Array.isArray(data?.jobs)) onQueueChange(data.jobs);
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
        id: startTarget.job.id,
        expectedBody: startTarget.job.body,
        ...(forceResend ? { forceResend: true } : {}),
      });
      if (!response.ok) {
        const raw = await response.text();
        let parsed: QueueStartReply | null = null;
        try { parsed = raw ? (JSON.parse(raw) as QueueStartReply) : null; } catch {}
        if (parsed?.changed && parsed.job) {
          if (Array.isArray(parsed.jobs)) onQueueChange(parsed.jobs);
          setStartTarget({
            job: parsed.job,
            changed: true,
            ambiguous: parsed.job.pendingStatus === 'sending',
            error: parsed.error ?? 'This job changed since you opened Start. Review the updated text below and confirm again.',
          });
          return;
        }
        if (parsed?.ambiguous && parsed.job) {
          if (Array.isArray(parsed.jobs)) onQueueChange(parsed.jobs);
          setStartTarget({
            job: parsed.job,
            ambiguous: true,
            error: parsed.error ?? 'This may already have been sent. Check the board before sending again.',
          });
          return;
        }
        const msg = raw || `HTTP ${response.status}`;
        setStartTarget((cur) => (cur ? { ...cur, error: msg } : null));
        status(`Could not start queued job: ${msg}`, true);
        return;
      }
      const data = (await response.json()) as QueueStartReply;
      if (Array.isArray(data?.jobs)) onQueueChange(data.jobs);
      setStartTarget(null);
      if (data.url && onStarted) onStarted(data.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStartTarget((cur) => (cur ? { ...cur, error: msg } : null));
      status(`Could not start queued job: ${msg}`, true);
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

  const formKinds: BoardKind[] = form && !creatable.includes(form.kind) ? [form.kind, ...creatable] : creatable;

  return <>
    <details className="list-section" open={open} onToggle={(e) => onToggle(e.currentTarget.open)}>
      <summary>
        <span className="boards-header">
          <span>Queue ({jobs.length})</span>
          {canAct && creatable.length > 0 && (
            <span className="boards-new">
              <button
                type="button"
                title="Add a job to the queue"
                aria-label="Add queued job"
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); openAdd(); }}
              >+ Add</button>
            </span>
          )}
        </span>
      </summary>
      {jobs.length === 0 && <span className="hint">No queued jobs.</span>}
      {jobs.map((job, index) => {
        const menuKey = 'queue:' + job.id;
        const isExpanded = expanded.has(job.id);
        const kindBadge = job.kind === 'research'
          ? [job.researchKind?.deep && 'Deep', job.researchKind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ')
          : '';
        const sourceLabel = formatSource(job.from);
        const tip = tooltipFor(job);
        return (
          <div
            key={job.id}
            className="board-row row discussion-row queue-row"
            onDragOver={(event) => {
              if (draggedId && draggedId !== job.id) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }
            }}
            onDrop={(event) => {
              if (!draggedId || draggedId === job.id) return;
              event.preventDefault();
              const remaining = jobs.map((j) => j.id).filter((id) => id !== draggedId);
              const targetIdx = remaining.indexOf(job.id);
              if (targetIdx < 0) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              remaining.splice(targetIdx + (event.clientY > bounds.top + bounds.height / 2 ? 1 : 0), 0, draggedId);
              setDraggedId(null);
              void reorderIds(remaining);
            }}
          >
            {canAct && jobs.length > 1 && (
              <span
                className="drag-handle"
                draggable
                title="Drag to reorder"
                aria-label={`Drag ${job.title} to reorder`}
                onDragStart={(event) => {
                  setDraggedId(job.id);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', job.id);
                }}
                onDragEnd={() => setDraggedId(null)}
              >⠿</span>
            )}
            <div className="discussion-block">
              <button
                type="button"
                className="entry queue-entry"
                data-kind={job.kind}
                title={tip}
                aria-expanded={isExpanded}
                onClick={() => toggleExpand(job.id)}
              >
                <span className="queue-kind-icon" aria-hidden="true">{KIND_ICON[job.kind] ?? '🏃'} </span>
                {job.title}
              </button>
              <div className="local-label" title={job.from || undefined}>
                {kindBadge && <><span className="research-kind-badge">{kindBadge}</span> </>}
                {sourceLabel && <span>{sourceLabel}</span>}
                {job.pendingBoard && job.pendingStatus !== 'sending' && (
                  <span
                    className="queue-pending-badge"
                    title={`Board already created (${job.pendingBoard}); Start will retry sending to it`}
                  >
                    {sourceLabel ? ' · ' : ''}retry pending
                  </span>
                )}
              </div>
              {job.pendingBoard && job.pendingStatus === 'sending' && (
                <div className="local-label queue-pending-badge">
                  This may already have been sent · {renderBoardLink(job.pendingBoard)}
                </div>
              )}
              {isExpanded && (
                <div className="queue-details">
                  {job.why && <div className="queue-why"><strong>Why:</strong> {job.why}</div>}
                  {(job.by || job.date) && (
                    <div className="local-label">{[job.by, job.date].filter(Boolean).join(' · ')}</div>
                  )}
                  <pre className="queue-body">{job.body}</pre>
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
                <summary aria-label={`Queue actions for ${job.title}`} title="Actions">⋯</summary>
                <div className="row-menu-items menu-items" hidden={rowMenu !== menuKey}>
                  <button
                    type="button"
                    disabled={job.starting}
                    onClick={() => { setRowMenu(null); setStartTarget({ job, error: null }); }}
                  >
                    {job.pendingBoard ? 'Start (retry)' : 'Start'}
                  </button>
                  <button type="button" disabled={job.starting} onClick={() => openEdit(job)}>Edit</button>
                  <button type="button" disabled={job.starting} onClick={() => void dropJob(job)}>Drop</button>
                  {jobs.length > 1 && (
                    <>
                      <button
                        type="button"
                        aria-label={`Move ${job.title} up`}
                        disabled={index === 0}
                        onClick={() => moveJob(job.id, index - 1)}
                      >Move up</button>
                      <button
                        type="button"
                        aria-label={`Move ${job.title} down`}
                        disabled={index === jobs.length - 1}
                        onClick={() => moveJob(job.id, index + 1)}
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
        aria-label={form.mode === 'add' ? 'Add queued job' : 'Edit queued job'}
        className="board-dialog queue-dialog"
        onCancel={(event) => { event.preventDefault(); if (!formBusy) setForm(null); }}
      >
        <h3>{form.mode === 'add' ? 'Add queued job' : 'Edit queued job'}</h3>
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
            <button type="submit" disabled={formBusy}>{form.mode === 'add' ? 'Add job' : 'Save'}</button>
          </div>
        </form>
      </dialog>
    )}

    {startTarget && (
      <dialog
        ref={startDialogRef}
        aria-label={`Start ${startTarget.job.title}`}
        className="board-dialog queue-dialog"
        onCancel={(event) => { event.preventDefault(); if (!startBusy) setStartTarget(null); }}
      >
        <h3>Start {KIND_ICON[startTarget.job.kind]} {startTarget.job.title}?</h3>
        <p className="local-label">
          {KIND_NAME[startTarget.job.kind]}
          {startTarget.job.kind === 'research' && (
            <> · {[startTarget.job.researchKind?.deep && 'Deep', startTarget.job.researchKind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ') || 'Feasibility'}</>
          )}
        </p>
        {startTarget.job.pendingBoard && (startTarget.ambiguous || startTarget.job.pendingStatus === 'sending') ? (
          <p className="discard-warn" role="alert">
            This may already have been sent. Check {renderBoardLink(startTarget.job.pendingBoard)} before sending again.
          </p>
        ) : startTarget.job.pendingBoard ? (
          <p className="discard-warn">
            Board <code>{startTarget.job.pendingBoard}</code> was already created on an earlier attempt.
            Starting will send this text to that same board without creating a duplicate.
          </p>
        ) : null}
        {startTarget.changed && (
          <p className="discard-warn" role="alert">
            {startTarget.error ?? 'This job changed since you opened Start. Review the updated text below and confirm again.'}
          </p>
        )}
        <p>{startTarget.job.kind === 'workbench' ? 'Exact worker instruction to send:' : 'Exact opening message to send:'}</p>
        <pre className="queue-confirm-text">{startTarget.job.body}</pre>
        {startTarget.error && !startTarget.changed && !startTarget.ambiguous && <p role="alert" className="queue-error">{startTarget.error}</p>}
        <div className="queue-dialog-actions">
          <button type="button" disabled={startBusy} onClick={() => setStartTarget(null)}>Cancel</button>
          <button
            type="button"
            disabled={startBusy}
            onClick={() => void confirmStart(!!(startTarget.ambiguous || startTarget.job.pendingStatus === 'sending'))}
          >
            {startBusy
              ? 'Starting…'
              : (startTarget.ambiguous || startTarget.job.pendingStatus === 'sending')
                ? 'Send again'
                : startTarget.job.pendingBoard
                  ? 'Retry send'
                  : 'Start and send'}
          </button>
        </div>
      </dialog>
    )}
  </>;
}
