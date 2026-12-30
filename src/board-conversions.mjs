// Board kind conversions (brainstorm -> sprint/research/analysis, research -> sprint/analysis).
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export function createBoardConversions({
  boardKinds,
  checkpointsStore,
  SECTIONS,
  BRAINSTORMS,
  FROM_BRAINSTORM_MARKER,
  readRoomType,
  brainstormDirRef,
  boardRef,
  isBrainstorm,
  isBoard,
  isResearchDir,
  checkpointSummary,
  saveCheckpoint,
  detachWorker,
  endBoardWork,
  switchTo,
  goto,
  siblings,
  roomDefaults,
  parseSpec,
  load,
  wire,
  log,
  note,
  toScreen,
  showHeader,
  refreshWorker,
  readSchedule,
  writeSchedule,
  broadcastSchedule,
  invalidateTrails = null,
}) {
  const { RESEARCH_MARKER, ANALYSIS_MARKER, canConvert } = boardKinds;
  const checkpointFile = (ctx, name) => checkpointsStore.checkpointFile(ctx.cwd, name);
  const readCheckpoint = (ctx, name) => checkpointsStore.readCheckpoint(ctx.cwd, name);
  const writeCheckpoint = (ctx, name, data) => checkpointsStore.writeCheckpoint(ctx.cwd, name, data);

  // /convert brainstorms/<name> research|analysis (Turn into research / Turn into an analysis board):
  // moves brainstorms/<name>/ to discussions/<name>/, writes .research or .analysis, ends old sessions,
  // and starts fresh sessions with the matching rulebook (briefed from its transcripts/ and latest summary).
  async function convertBrainstormToNoWorker(ctx, ref, target) {
    const isAnalysis = target === 'analysis';
    const kindLabel = isAnalysis ? 'analysis board' : 'research board';
    const markerName = isAnalysis ? ANALYSIS_MARKER : RESEARCH_MARKER;
    const markerContent = isAnalysis ? 'analysis\n' : 'research\n';
    if (!canConvert('brainstorm', target, readRoomType(ctx.cwd))) {
      return note(ctx, '✗ Analysis boards are only for data-analysis rooms (set type: data-analysis in room.md). Nothing was changed.', true);
    }
    const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
    if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}. Nothing was changed.`, true);
    if (b.section) return note(ctx, `✗ ${b.name} is in ${b.section}/: make it active before turning it into ${isAnalysis ? 'an analysis board' : 'a research board'}. Nothing was moved.`, true);
    const name = b.name, from = join(ctx.cwd, BRAINSTORMS, name);
    const open = siblings(ctx).find((c) => isBrainstorm(c, name));
    if (ctx.busy || open?.busy) {
      return note(ctx, `✗ ${name} can't become ${isAnalysis ? 'an analysis board' : 'a research board'} while a round or summary is running. Try again when it finishes; nothing was moved.`, true);
    }
    if (open && open !== ctx) { open.say?.(`/convert ${ref} ${target}`); return goto(ctx, open); }
    const parent = join(ctx.cwd, 'discussions'), dest = join(parent, name);
    const clash = [dest, ...SECTIONS.map((s) => join(parent, s, name)), ...SECTIONS.map((s) => join(ctx.cwd, BRAINSTORMS, s, name))].find((p) => existsSync(p));
    if (clash) return note(ctx, `✗ ${name} can't become ${isAnalysis ? 'an analysis board' : 'a research board'}: ${relative(ctx.cwd, clash)} already exists. Nothing was moved.`, true);

    const saved = readCheckpoint(ctx, ref);
    const title = open?.board?.title ?? (typeof saved?.discussion?.title === 'string' ? saved.discussion.title : name);
    const agentSpecs = open?.agentSpecs ?? saved?.agentSpecs ?? ctx.agentSpecs;
    const workerSpec = open?.workerSpec ?? saved?.workerSpec ?? ctx.workerSpec ?? roomDefaults(ctx).worker;
    const openSummary = open
      ? (() => {
          const s = (open.state?.transcript ?? []).findLast((m) => m.speaker === 'Summary' && m.outcome);
          return s ? { text: s.text, outcome: s.outcome, by: s.by } : null;
        })()
      : null;
    const summary = openSummary ?? checkpointSummary(saved);

    // Build fresh sessions BEFORE moving files or ending the brainstorm's sessions, so a
    // failure here leaves the brainstorm's files, sessions and checkpoint untouched.
    let loaded = null, nextState = null, nextSessions = null;
    if (open) {
      nextState = { transcript: [], seen: new Map(), brainstorm: false, ...(isAnalysis ? { analysis: true } : { research: true }) };
      nextSessions = new Map();
      const next = { ...open, board: null, agentSpecs, workerSpec, sessions: nextSessions, state: nextState };
      try {
        loaded = await load(next, `?convert-${target}=${Date.now()}`);
      } catch (err) {
        return note(ctx, `✗ Couldn't start fresh ${target} sessions for ${name}: ${err.message}. Nothing was moved; the brainstorm's files, sessions and checkpoint are untouched.`, true);
      }
    }

    try { mkdirSync(parent, { recursive: true }); } catch (err) {
      return note(ctx, `✗ Couldn't prepare discussions/ for ${name}: ${err.message}. Nothing was moved.`, true);
    }
    try { mkdirSync(dest); } catch (err) {
      return note(ctx, `✗ ${name} can't become ${isAnalysis ? 'an analysis board' : 'a research board'}: ${err.code === 'EEXIST' ? `discussions/${name} already exists` : err.message}. Nothing was moved.`, true);
    }
    try { renameSync(from, dest); } catch (err) {
      try { rmdirSync(dest); } catch {}
      return note(ctx, `✗ Couldn't move ${name} to discussions/: ${err.message}. Nothing was moved; the brainstorm's files and checkpoint are untouched.`, true);
    }
    const markerPath = join(dest, markerName);
    const fromBrainstormPath = join(dest, FROM_BRAINSTORM_MARKER);
    try {
      writeFileSync(markerPath, markerContent);
      writeFileSync(fromBrainstormPath, 'brainstorm\n');
    } catch (err) {
      try {
        try { unlinkSync(markerPath); } catch {}
        try { unlinkSync(fromBrainstormPath); } catch {}
        renameSync(dest, from);
        return note(ctx, `✗ Couldn't write ${markerName} in discussions/${name}: ${err.message}. Moved the folder back to brainstorms/${name}; the brainstorm's files and checkpoint are intact.`, true);
      } catch (rbErr) {
        return note(ctx, `✗ Couldn't write ${markerName} in discussions/${name}: ${err.message}. The folder was moved to discussions/${name} and moving it back failed (${rbErr.message}); its old checkpoint is still under ${ref}.`, true);
      }
    }

    const freshSaved = {
      version: 1,
      root: realpathSync(ctx.cwd),
      at: new Date().toISOString(),
      discussion: { name, title },
      ...(isAnalysis ? { analysis: true } : { research: true }),
      fromBrainstorm: true,
      fresh: true,
      summary,
      agentSpecs,
      workerSpec,
    };
    try {
      writeCheckpoint(ctx, name, freshSaved);
    } catch (err) {
      try {
        try { unlinkSync(markerPath); } catch {}
        try { unlinkSync(fromBrainstormPath); } catch {}
        renameSync(dest, from);
        return note(ctx, `✗ Couldn't save the ${kindLabel} checkpoint for ${name}: ${err.message}. Removed ${markerName} and moved the folder back to brainstorms/${name}; the brainstorm's files and checkpoint are intact.`, true);
      } catch (rbErr) {
        return note(ctx, `✗ Couldn't save the ${kindLabel} checkpoint for ${name}: ${err.message}. The folder is at discussions/${name} with ${markerName} and moving it back failed (${rbErr.message}); the old checkpoint is still under ${ref}.`, true);
      }
    }

    const moveFile = (p) => (typeof p === 'string' && p.startsWith(from + sep) ? dest + p.slice(from.length) : p);
    if (open) {
      if (open.logPath) {
        open.logPath = moveFile(open.logPath);
        try { appendFileSync(open.logPath, `_(turned into ${isAnalysis ? 'an analysis board' : 'a research board'}: ${dest})_\n\n`); } catch {}
      }
      for (const a of open.room.agents) if (a.reset) a.reset();
      detachWorker(open);
      Object.assign(open, loaded, {
        state: nextState,
        sessions: nextSessions,
        agentSpecs,
        workerSpec,
        logPath: null,
        pendingLog: '',
        lastRound: null,
        freshSummary: summary,
        agentsStarted: false,
      });
      endBoardWork(open);
      open.screen.transcript = nextState.transcript;
      Object.assign(open.screen, { doc: null, thinking: null, status: null, peek: null });
      wire(open);
      switchTo(open, { name, dir: dest, title, continued: true, fromBrainstorm: true });
      open.freshSummary = summary;
    }

    let cleanupWarning = '';
    try { unlinkSync(checkpointFile(ctx, ref)); } catch (err) {
      if (err.code !== 'ENOENT') cleanupWarning = ` (Warning: couldn't remove the old brainstorm checkpoint ${ref}: ${err.message}.)`;
    }
    checkpointsStore.clearCheckpointListCache();
    for (const c of siblings(ctx)) {
      if (!c.screen) continue;
      if (c.screen.doc?.startsWith(`${BRAINSTORMS}/${name}/`)) {
        c.screen.doc = `discussions/${name}/` + c.screen.doc.slice(`${BRAINSTORMS}/${name}/`.length);
        toScreen(c, { type: 'doc', file: c.screen.doc });
      }
      if (c.screen.peek?.path === `${BRAINSTORMS}/${name}`) {
        c.screen.peek = null;
        if (c.docs?.resetEvent) toScreen(c, c.docs.resetEvent(c.screen));
      }
      toScreen(c, { type: 'moved', from: `${BRAINSTORMS}/${name}`, to: `discussions/${name}` });
    }
    invalidateTrails?.(ctx);
    showHeader(ctx);
    note(ctx, `Turned the brainstorm ${name} into the ${kindLabel} ${name}, in discussions/: old sessions ended; the same agents start fresh with the ${isAnalysis ? 'analyzing' : 'research'} rulebook, reading its transcripts/${summary ? ` and latest summary${summary.outcome === 'agreed' ? '' : ' (not agreed)'}` : ''}.${cleanupWarning}`);
  }
  const convertBrainstormToResearch = (ctx, ref) => convertBrainstormToNoWorker(ctx, ref, 'research');
  const convertBrainstormToAnalysis = (ctx, ref) => convertBrainstormToNoWorker(ctx, ref, 'analysis');

  // Turn an active research board into a sprint or analysis board in the same folder, with fresh sessions.
  async function convertResearchTo(ctx, ref, target) {
    const isAnalysis = target === 'analysis';
    const kindLabel = isAnalysis ? 'an analysis board' : 'a sprint';
    if (!canConvert('research', target, readRoomType(ctx.cwd))) {
      return note(ctx, isAnalysis
        ? '✗ Analysis boards are only for data-analysis rooms (set type: data-analysis in room.md). Nothing was changed.'
        : '✗ Sprints are not used in a data-analysis room: turn it into an analysis board instead. Nothing was changed.', true);
    }
    const parent = join(ctx.cwd, 'discussions');
    const normalized = ref.startsWith('discussions/') ? ref.slice('discussions/'.length) : ref;
    const d = boardRef(parent, normalized);
    if (!d || !isResearchDir(join(parent, d.section ?? '', d.name))) return note(ctx, `✗ No research board "${ref}". Nothing was changed.`, true);
    if (d.section) return note(ctx, `✗ ${d.name} is in ${d.section}/: make it active before turning it into ${kindLabel}.`, true);
    const name = d.name, dir = join(parent, name), marker = join(dir, RESEARCH_MARKER), analysisMarker = join(dir, ANALYSIS_MARKER);
    const open = siblings(ctx).find((c) => !c.stopped && isBoard(c, name));
    if (open?.busy) return note(ctx, `✗ ${name} can't become ${kindLabel} while a round or summary is running. Nothing was changed.`, true);
    if (open && open !== ctx) { open.say?.(isAnalysis ? `/convert discussions/${name} analysis` : `/convert discussions/${name}`); return goto(ctx, open); }
    const saved = readCheckpoint(ctx, name);
    if (saved?.invalid) return note(ctx, `✗ The checkpoint of ${name} is invalid. Nothing was changed.`, true);
    const title = open?.board?.title ?? saved?.discussion?.title ?? name;
    const agentSpecs = open?.agentSpecs ?? saved?.agentSpecs ?? ctx.agentSpecs;
    const workerSpec = open?.workerSpec ?? saved?.workerSpec ?? ctx.workerSpec ?? roomDefaults(ctx).worker;
    const latest = open?.state?.transcript?.findLast((m) => m.speaker === 'Summary' && m.outcome);
    const summary = latest ? { text: latest.text, outcome: latest.outcome, by: latest.by } : checkpointSummary(saved);
    let loaded = null, state = null, sessions = null;
    if (open) {
      state = { transcript: [], seen: new Map(), ...(isAnalysis && { analysis: true }) }; sessions = new Map();
      try { loaded = await load({ ...open, board: null, agentSpecs, workerSpec, sessions, state }, `?convert-${target}=${Date.now()}`); }
      catch (err) { return note(ctx, `✗ Couldn't start fresh ${isAnalysis ? 'analysis' : 'sprint'} sessions for ${name}: ${err.message}. Nothing was changed.`, true); }
      if (open.busy) return note(ctx, `✗ ${name} can't become ${kindLabel} while a round or summary is running. Nothing was changed.`, true);
    }
    const freshSaved = { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(),
      discussion: { name, title }, ...(isAnalysis && { analysis: true }), fresh: true, fromResearch: true, summary, agentSpecs, workerSpec };
    const schedule = readSchedule(ctx), linked = schedule.tasks.filter((t) => t.kind === 'recurring' && t.board === name);
    const cp = checkpointFile(ctx, name);
    let oldMarker, oldCheckpoint, hadAnalysis;
    try { oldMarker = readFileSync(marker); oldCheckpoint = existsSync(cp) ? readFileSync(cp) : null; hadAnalysis = existsSync(analysisMarker); }
    catch (err) { return note(ctx, `✗ Couldn't inspect ${name} before conversion: ${err.message}. Nothing was changed.`, true); }
    try {
      unlinkSync(marker);
      if (isAnalysis) writeFileSync(analysisMarker, 'analysis\n');
      writeCheckpoint(ctx, name, freshSaved);
      if (linked.length) { for (const task of linked) task.enabled = false; writeSchedule(ctx, schedule); }
    } catch (err) {
      try {
        if (!existsSync(marker)) writeFileSync(marker, oldMarker, { flag: 'wx' });
        if (isAnalysis && !hadAnalysis && existsSync(analysisMarker)) unlinkSync(analysisMarker);
        if (oldCheckpoint) writeFileSync(cp, oldCheckpoint); else if (existsSync(cp)) unlinkSync(cp);
      } catch (rollback) { return note(ctx, `✗ Conversion failed (${err.message}); restoring the research board also failed (${rollback.message}). Check ${dir} and its checkpoint.`, true); }
      return note(ctx, `✗ Couldn't convert ${name}: ${err.message}. The research board was restored.`, true);
    }
    if (open) {
      if (open.logPath) { try { appendFileSync(open.logPath, `_(turned into ${kindLabel})_\n\n`); } catch {} }
      for (const agent of open.room.agents) agent.reset?.();
      detachWorker(open);
      Object.assign(open, loaded, { state, sessions, agentSpecs, workerSpec, logPath: null, pendingLog: '', lastRound: null,
        freshSummary: summary, agentsStarted: false });
      endBoardWork(open);
      open.screen.transcript = state.transcript;
      Object.assign(open.screen, { doc: null, thinking: null, status: null, peek: null });
      wire(open);
      switchTo(open, { name, dir, title, continued: true, fromResearch: true });
      open.freshSummary = summary;
      if (!isAnalysis) refreshWorker(open).catch(() => {});
    }
    checkpointsStore.clearCheckpointListCache();
    if (linked.length) broadcastSchedule(ctx);
    showHeader(ctx);
    note(ctx, `Turned research board ${name} into ${kindLabel}: the same agents start fresh with ${isAnalysis ? 'analyzing' : 'sprint'} rules, reading the research notes, transcripts and latest summary.${linked.length ? ` Turned off ${linked.length} recurring scheduled task${linked.length === 1 ? '' : 's'} linked to this board.` : ''}`);
  }
  const convertResearchToSprint = (ctx, ref) => convertResearchTo(ctx, ref, 'sprint');
  const convertResearchToAnalysis = (ctx, ref) => convertResearchTo(ctx, ref, 'analysis');

  // /convert brainstorms/<name> (Turn into a discussion): its folder moves to discussions/<name>/
  // (never over an existing folder, checked as it moves), with its checkpoint. Its agents keep their
  // sessions; each is told once, in its next prompt (state.restored), the new folder and that the
  // discussion rules apply. The worker starts fresh at the discussion's first task. Open elsewhere, it
  // is converted there, between its rounds.
  async function convertBrainstorm(ctx, ref) {
    if (!canConvert('brainstorm', 'sprint', readRoomType(ctx.cwd))) return note(ctx, '✗ Sprints are not used in a data-analysis room: turn it into an analysis board instead. Nothing was moved.', true);
    const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
    if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`, true);
    if (b.section) return note(ctx, `✗ ${b.name} is in ${b.section}/: make it active before turning it into a sprint.`, true);
    const name = b.name, from = join(ctx.cwd, BRAINSTORMS, name);
    const open = siblings(ctx).find((c) => isBrainstorm(c, name));
    if (open && open !== ctx) { open.say?.(`/convert ${ref}`); return goto(ctx, open); }
    const parent = join(ctx.cwd, 'discussions'), dest = join(parent, name);
    const clash = [dest, ...SECTIONS.map((s) => join(parent, s, name)), ...SECTIONS.map((s) => join(ctx.cwd, BRAINSTORMS, s, name))].find((p) => existsSync(p));
    if (clash) return note(ctx, `✗ ${name} can't become a sprint: ${relative(ctx.cwd, clash)} already exists. Nothing was moved.`, true);
    mkdirSync(parent, { recursive: true });
    // mkdir claims the name (it fails if the folder exists by now); the rename then replaces that empty folder.
    try { mkdirSync(dest); } catch (err) { return note(ctx, `✗ ${name} can't become a sprint: ${err.code === 'EEXIST' ? `discussions/${name} already exists` : err.message}. Nothing was moved.`, true); }
    try { renameSync(from, dest); } catch (err) { try { rmdirSync(dest); } catch {} return note(ctx, `✗ Couldn't move ${name} to discussions/: ${err.message}`, true); }
    try {
      writeFileSync(join(dest, FROM_BRAINSTORM_MARKER), 'brainstorm\n');
    } catch (err) {
      try {
        renameSync(dest, from);
        return note(ctx, `✗ Couldn't write ${FROM_BRAINSTORM_MARKER} in discussions/${name}: ${err.message}. Moved the folder back to brainstorms/${name}; nothing was changed.`, true);
      } catch (rbErr) {
        return note(ctx, `✗ Couldn't write ${FROM_BRAINSTORM_MARKER} in discussions/${name}: ${err.message}. The folder was moved to discussions/${name} and moving it back failed (${rbErr.message}).`, true);
      }
    }
    const notice = `agent-room turned this brainstorm into a sprint. Its folder is now ${dest}: from now on the sprint rules of your rulebook apply (create, read and write this sprint's documents there), and the User can send work to the worker.`;
    const moveFile = (p) => (typeof p === 'string' && p.startsWith(from + sep) ? dest + p.slice(from.length) : p);
    const saved = readCheckpoint(ctx, ref);
    if (open) {
      // In use here: the session goes on, as a discussion, in its new folder.
      Object.assign(open.board, { dir: dest });
      open.logPath = moveFile(open.logPath);
      open.state.brainstorm = false;
      delete open.state.brainstormId;
      open.state.restored = { text: notice, pending: open.room.agents.map((a) => a.name) };
      if (open.lastRound) open.lastRound.state = { ...open.lastRound.state, brainstorm: false, restored: open.state.restored };
      log(open, `_(turned into a sprint: ${dest})_\n\n`);
      saveCheckpoint(open);
      if (!open.lastRound && saved && !saved.invalid) writeCheckpoint(ctx, name, { ...saved, brainstorm: undefined, discussion: { ...saved.discussion, dir: dest } });
    } else if (saved && !saved.invalid) {
      // Closed: its checkpoint moves to the discussion's key, carrying the notice for its next Resume.
      const agents = typeof saved.agentSpecs === 'string' ? saved.agentSpecs.split(',').map((spec) => parseSpec(spec).name) : [];
      const workerSpec = ctx.workerSpec ?? roomDefaults(ctx).worker, wKey = `worker:${parseSpec(workerSpec, true).name}`;
      writeCheckpoint(ctx, name, saved.fresh ? { ...saved, brainstorm: undefined } : { ...saved, brainstorm: undefined,
        discussion: { ...saved.discussion, dir: dest }, logPath: moveFile(saved.logPath), workerSpec,
        // The worker starts fresh: a new session, never run.
        sessions: [...(Array.isArray(saved.sessions) ? saved.sessions : []).filter(([k]) => !String(k).startsWith('worker:')), [wKey, { id: randomUUID() }]],
        state: { ...saved.state, brainstorm: false, brainstormId: undefined, restored: { text: notice, pending: agents } } });
    }
    try { unlinkSync(checkpointFile(ctx, ref)); } catch (err) { if (err.code !== 'ENOENT') note(ctx, `✗ Couldn't remove the brainstorm's old checkpoint: ${err.message}`, true); }
    checkpointsStore.clearCheckpointListCache();
    for (const c of siblings(ctx)) {
      if (!c.screen) continue;
      // A page showing a file in it follows the move.
      if (c.screen.doc?.startsWith(`${BRAINSTORMS}/${name}/`)) {
        c.screen.doc = `discussions/${name}/` + c.screen.doc.slice(`${BRAINSTORMS}/${name}/`.length);
        toScreen(c, { type: 'doc', file: c.screen.doc });
      }
      if (c.screen.peek?.path === `${BRAINSTORMS}/${name}`) {
        c.screen.peek = null;
        if (c.docs?.resetEvent) toScreen(c, c.docs.resetEvent(c.screen));
      }
      toScreen(c, { type: 'moved', from: `${BRAINSTORMS}/${name}`, to: `discussions/${name}` });
    }
    invalidateTrails?.(ctx);
    showHeader(ctx);
    if (open) refreshWorker(open).catch(() => {});
    note(ctx, `Turned the brainstorm ${name} into the sprint ${name}, in discussions/: ${open ? 'its agents carry on' : 'Continue it to carry on'} with the same sessions, told of the new folder; the worker starts fresh with its first task.`);
  }

  return {
    convertBrainstormToResearch,
    convertBrainstormToAnalysis,
    convertResearchToSprint,
    convertResearchToAnalysis,
    convertBrainstorm,
  };
}
