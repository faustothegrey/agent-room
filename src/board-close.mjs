// Named-board closing: wait for worker tasks, write closing statement, run cleanup/push,
// persist checkpoint and closed marker, publish replication snapshot, or cancel while waiting.
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export function createBoardClose({
  checkpointsStore,
  closingOf,
  boardRef,
  isBoard,
  isWorkbenchDir,
  isResearchDir,
  isAnalysisDir,
  isDataAnalysisRoom,
  loadCheckpoint,
  briefing,
  firstLine,
  closeContext,
  goto,
  endSession,
  defaultsForNew,
  switchTo,
  boardsWorkshop,
  workerFacts,
  siblings,
  multi,
  ownerOf,
  parseSpec,
  load,
  note,
  log,
  toScreen,
  showHeader,
  plural,
  cleanupMergedOnClose,
  pushMergedOnClose,
  modelLabel,
  currentSettings,
  saveClosed,
  invalidateTrails = null,
  onBoardClosed = null,
  onCloseAborted = null,
}) {
  const closedBoards = (ctx) => checkpointsStore.closedBoards(ctx.cwd);
  const setClosed = (ctx, name, closed, snapshot = null) => checkpointsStore.setClosed(ctx.cwd, name, closed, snapshot);
  const readCheckpoint = (ctx, name) => checkpointsStore.readCheckpoint(ctx.cwd, name);
  const writeCheckpoint = (ctx, name, data) => checkpointsStore.writeCheckpoint(ctx.cwd, name, data);

  function cancelClose(ctx, name) {
    const c = closingOf(ctx).get(name);
    if (!c?.waiting) return false;
    c.cancelled = true;
    c.wake?.();
    return true;
  }

  // Restore a paused discussion in an isolated context, without switching any visible page to it.
  async function closingContext(ctx, d) {
    const dir = join(ctx.cwd, 'discussions', d.section ?? '', d.name);
    const state = { transcript: [], seen: new Map(), ...(isWorkbenchDir(dir) && { workbench: true }), ...(isResearchDir(dir) && { research: true }), ...(!isResearchDir(dir) && isAnalysisDir(dir) && { analysis: true }) };
    const shadow = { ...ctx, state, board: null, sessions: new Map(), programs: { running: new Set(), stopping: false },
      screen: { clients: new Set(), transcript: state.transcript, worker: [] }, lastRound: null, logPath: null, checkpointError: null };
    boardsWorkshop.shareWorkerTab(shadow);
    const saved = readCheckpoint(ctx, d.name);
    if (saved && !saved.fresh) {
      const apply = await loadCheckpoint(shadow, saved, d.name, false, dir);
      apply();
    } else {
      Object.assign(shadow, await load(shadow, `?close=${Date.now()}`));
      shadow.board = { name: d.name, title: saved?.discussion?.title ?? d.name, dir, continued: true };
      shadow.state.briefing = shadow.state.workbench ? null : briefing(shadow);
    }
    return shadow;
  }

  async function pendingWorkLine(ctx, name, pending = null) {
    const info = pending ?? await workerFacts.pendingWork(ctx, name);
    if (!info || (!info.ahead && !info.dirty)) return null;
    const where = ctx.node || hostname();
    return `Worker work pending on ${where}: \`${info.branch}\`, ${plural(info.ahead, 'commit')} not in main, uncommitted edits: ${info.dirty ? 'yes' : 'no'}, worktree \`${info.path}\`.`;
  }

  async function closeNamedBoard(ctx, name, { extraLine = null, rethrow = false, skipPush = false, discarded = false } = {}) {
    const d = boardRef(join(ctx.cwd, 'discussions'), name);
    if (!d) { const msg = `No board "${name}".`; note(ctx, `✗ ${msg}`, true); if (rethrow) throw new Error(msg); return false; }
    const closing = closingOf(ctx);
    if (closing.has(d.name)) { const msg = `${d.name} is already closing.`; note(ctx, `✗ ${msg}`, true); if (rethrow) throw new Error(msg); return false; }
    if (closedBoards(ctx).includes(d.name)) { const msg = `${d.name} is already closed.`; note(ctx, `✗ ${msg}`, true); if (rethrow) throw new Error(msg); return false; }
    const opened = siblings(ctx).find((c) => !c.stopped && isBoard(c, d.name));
    const checkBlocked = () => {
      const blocked = boardsWorkshop.queuedBehindHold(ctx, d.name);
      if (!blocked.length) return;
      const names = blocked.map((text) => `"${firstLine(text)}"`).join(', ');
      throw new Error(`${blocked.length} worker ${blocked.length === 1 ? 'task is' : 'tasks are'} queued behind unresolved edits: remove them from the queue first (${names}).`);
    };
    const c = { waiting: true, cancelled: false, wake: null };
    closing.set(d.name, c);
    showHeader(ctx);
    let closedOk = false;
    try {
      checkBlocked();
      let finished = !boardsWorkshop.hasOwnerTask(ctx, d.name);
      boardsWorkshop.ownerTasksFinished(ctx, d.name).then(() => { finished = true; c.wake?.(); });
      const pending = () => boardsWorkshop.hasOwnerTask(ctx, d.name);
      while ((!finished || pending()) && !c.cancelled) {
        if (!boardsWorkshop.hasOwnerTask(ctx, d.name, { running: true })) checkBlocked();
        await new Promise((resolve) => { c.wake = resolve; setTimeout(resolve, 100); });
      }
      c.wake = null;
      if (c.cancelled) { note(ctx, `Close cancelled for ${d.name}.`); return false; }
      if (ctx.stopped || opened?.stopped) throw new Error('The room stopped while Close was waiting.');
      c.waiting = false;
      showHeader(ctx);
      const target = opened ?? await closingContext(ctx, d);
      const workbench = !!target.state?.workbench || isWorkbenchDir(target.board?.dir);
      if (boardsWorkshop.hasOwnerTask(ctx, ownerOf(target), { running: true })) {
        throw new Error('This can\'t be closed yet: a worker task from it is running.');
      }
      if (target.checkpointError) throw new Error(`The latest checkpoint could not be saved: ${target.checkpointError}`);
      let writer = null, statement = null;
      if (!workbench) {
        const reports = boardsWorkshop.workerLog(ctx, { owner: d.name }).filter((m) => m.speaker).map((m) => `${m.speaker}: ${m.html ?? m.text ?? ''}`).join('\n\n');
        // Written by the worker's provider and model as set for this discussion, not by its discussion
        // agents (`closingAgent`: a stand-in for tests).
        if (!target.closingStatement) throw new Error('No agent is available to write the closing statement: Reload or Restart, then close again.');
        const spec = parseSpec(target.workerSpec ?? 'claude', true);
        writer = `${spec.provider[0].toUpperCase() + spec.provider.slice(1)} (${modelLabel(spec.provider, spec.model)})`;
        note(ctx, `Closing ${d.name}: ${writer} is writing the closing statement…`);
        const onFormatNote = (text, err) => { log(target, `_(${text})_\n\n`); note(ctx, text, err); };
        try { statement = await target.closingStatement({ dir: target.board.dir, workerReports: reports, onFormatNote }, target.closingAgent?.()); }
        catch (err) { toScreen(ctx, { type: 'agent-failure', agent: writer, error: err.message }); throw err; }
      }
      const cleanupLine = extraLine ? null : await cleanupMergedOnClose(target, d.name).catch((err) => {
        const msg = `Worker worktree/branch cleanup failed (${err.message}): nothing removed.`;
        note(ctx, `✗ ${msg}`, true);
        return msg;
      });
      const pendingWorkInfo = (discarded || extraLine || cleanupLine)
        ? null
        : await workerFacts.pendingWork(target, d.name).catch(() => null);
      const hasPendingWork = !!(pendingWorkInfo && (pendingWorkInfo.ahead || pendingWorkInfo.dirty));
      const pendingLine = (workbench || !hasPendingWork) ? null : await pendingWorkLine(target, d.name, pendingWorkInfo).catch(() => null);
      const closedDir = target.board.dir;
      const closedTitle = target.board.title;
      const closedKind = workbench ? 'workbench' : isResearchDir(closedDir) ? 'research' : isAnalysisDir(closedDir) ? 'analysis' : 'sprint';
      const closedRef = d.section ? `discussions/${d.section}/${d.name}` : `discussions/${d.name}`;
      const pushRes = (skipPush || !pushMergedOnClose) ? null : await pushMergedOnClose(target, d.name).catch((err) => {
        const msg = `Room branch still needs pushing: ${err.message}.`;
        note(ctx, `✗ ${msg}`, true);
        return { ok: false, reason: err.message, line: msg };
      });
      const extraLines = workbench ? [] : [extraLine ?? cleanupLine ?? pendingLine, pushRes?.line].filter(Boolean);
      const body = workbench ? null : (extraLines.length ? `${statement.trimEnd()}\n\n${extraLines.join('\n\n')}\n` : `${statement}\n`);
      const file = join(target.board.dir, 'closing-statement.md');
      const temp = `${file}.${process.pid}.tmp`;
      const previous = !workbench && existsSync(file) ? readFileSync(file) : null;
      const checkpoint = readCheckpoint(ctx, d.name);
      const sessions = [...(target.sessions?.values() ?? [])].map((s) => [s, { ...s }]);
      let snapshot, markedClosed = false;
      try {
        if (!workbench) writeFileSync(temp, body);
        // CLI calls run one process per turn; the worker and closing turns have returned. Drop their
        // provider IDs without stopping another discussion's detached worker in this context.
        for (const [session] of sessions) for (const key of Object.keys(session)) delete session[key];
        if (checkpoint?.invalid) throw new Error('The sprint checkpoint is invalid.');
        if (checkpoint) {
          const keptWorker = Array.isArray(checkpoint.worker) ? checkpoint.worker : [];
          const knownWorker = new Set(keptWorker.map((m) => JSON.stringify(m)));
          const mergedWorker = [...keptWorker, ...boardsWorkshop.workerLog(ctx, { origin: d.name }).filter((m) => !knownWorker.has(JSON.stringify(m)))];
          writeCheckpoint(ctx, d.name, {
            ...checkpoint,
            ...(workbench && { workbench: true }),
            ...(mergedWorker.length && { worker: mergedWorker }),
            sessions: [],
            closedSessions: true,
          });
        }
        if (!workbench) renameSync(temp, file);
        if (target.replica && !workbench) {
          const conversation = target.state.transcript.map(({ speaker, text, error, pass, summary, outcome, by }) =>
            ({ speaker, text: String(text ?? ''), ...(error && { error }), ...(pass && { pass }), ...(summary && { summary: true }), ...(outcome && { outcome, by }) }));
          const r = target.replica, R = target.replicate;
          const capture = (r.s.captures ?? Promise.resolve()).then(() => R.capture(r.s, target.board,
            { kind: 'round', outcome: 'completed', ending: 'closed', summary: null, agents: currentSettings(target).agents, conversation }, { detached: true }));
          r.s.captures = capture.catch(() => {});
          snapshot = await capture;
        }
        setClosed(ctx, d.name, true, snapshot);
        markedClosed = true;
        if (snapshot) await target.replicate.publishCapture(target.replica.s, snapshot);
      } catch (err) {
        if (markedClosed) setClosed(ctx, d.name, false);
        let discardError;
        if (snapshot) try { await target.replicate.discardCapture(target.replica.s, snapshot); } catch (e) { discardError = e; }
        for (const [session, old] of sessions) { for (const key of Object.keys(session)) delete session[key]; Object.assign(session, old); }
        if (checkpoint && !checkpoint.invalid) writeCheckpoint(ctx, d.name, checkpoint);
        if (!workbench) {
          if (previous === null) { if (existsSync(file)) unlinkSync(file); }
          else writeFileSync(file, previous);
        }
        if (discardError) throw new Error(`${err.message}; could not discard the provisional snapshot: ${discardError.message}`);
        throw err;
      } finally {
        if (existsSync(temp)) unlinkSync(temp);
      }
      if (opened) {
        target.lastRound = null;
        const others = siblings(target).filter((x) => x !== target);
        const foreignWork = boardsWorkshop.hasTaskFromOther(ctx, target, d.name);
        if (others.length && multi(target) && !target.replicaOwner && !foreignWork) closeContext(target, others[0]);
        else {
          if (others.length && multi(target)) goto(target, others[0]);
          endSession(target, workbench ? 'closing the workbench' : 'closing the sprint', (agent) => note(ctx, `${agent.name}'s ended session was reset for a new sprint.`));
          if (isDataAnalysisRoom(target.cwd)) {
            target.state.analysis = true;
            await defaultsForNew(target, { reloadAgents: true });
          }
          switchTo(target, null);
        }
      }
      note(ctx, workbench ? `Closed workbench ${d.name}.${(extraLine ?? cleanupLine) ? ` ${extraLine ?? cleanupLine}` : ''}` : `Closed ${d.name}. Closing statement written by ${writer}.`);
      if (snapshot) saveClosed(ctx, target, snapshot);
      invalidateTrails?.(ctx);
      if (onBoardClosed) {
        try {
          onBoardClosed(ctx, { dir: closedDir, ref: closedRef, title: closedTitle, kind: closedKind, discarded, hasPendingWork });
        } catch (err) {
          note(ctx, `✗ Closed ${d.name}, but could not send the result back (${err.message || err}).`, true);
        }
      }
      closedOk = true;
      return true;
    } catch (err) {
      note(ctx, `✗ Could not close ${d.name}: ${err.message}`, true);
      if (rethrow) throw err;
      return false;
    } finally {
      closing.delete(d.name);
      if (!closedOk && opened && !opened.stopped && isBoard(opened, d.name)) {
        try { onCloseAborted?.(opened); } catch {}
      }
      showHeader(ctx);
    }
  }

  return { cancelClose, closeNamedBoard };
}
