// Worker queue and auto dev; callbacks are bound by each reloaded room module.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createWorkshop({
  boards,
  appendTranscript,
  toScreen, emitCheckpoint = null, out, red, bold, dim, note, showHeader,
  firstLine, clock, log, saveSettings,
  refreshQuota, queryQuotas = null, readSchedule = null,
  defaultInstructions, defaultFormattedTurn, real, git, gitOk, labelledCommits,
  lanePlace, existingLanes, worktreeStatus, workerGitFacts, checkWorkerReport, NOTES, WORKER_BRANCH,
  plural, laneOf, refreshWorker, worktreeFingerprint, workerBranchState, recordTested,
  checkMergeTreeClean = null, mergeReadiness = null, catchUpWithBranch = null, mergeLane = null,
}) {
// Boards' answers Workshop asks everywhere: the board a context shows (its owner, and its label in
// tasks and notes) and the folder's open contexts (opaque handles), all through workshopBoards.
const ownerOf = (ctx) => boards.boardOwner(ctx);
const originLabel = (ctx) => boards.boardLabel(ctx);
const siblings = (ctx) => boards.openContexts(ctx);
// The folder's workshop: its lanes (each with its own queue and hold), the discussions' directories
// a running task writes to, and the Worker tab's log.
function newShop(log) {
  return { lanes: new Map(), writing: new Set(), log };
}
function shopOf(ctx) {
  if (ctx.shop) {
    ctx.screen.workerForPage = () => ctx.shop.log.filter((m) => visibleWorker(ctx, m));
    return ctx.shop;
  }
  const other = siblings(ctx).find((c) => c !== ctx && c.shop);
  ctx.shop = other?.shop ?? newShop(ctx.screen.worker);
  ctx.screen.worker = ctx.shop.log;
  ctx.screen.workerForPage = () => ctx.shop.log.filter((m) => visibleWorker(ctx, m));
  return ctx.shop;
}

// A lane's queue and hold (see "The worker queues"), by its discussion's name (null: worker/main's).
function laneState(shop, name) {
  const key = name ?? '';
  if (!shop.lanes.has(key)) shop.lanes.set(key, { name: name ?? null, tasks: [], running: null, blockedBy: null, holdContext: null, inspectionError: null, pumping: false, recheck: null });
  return shop.lanes.get(key);
}
// Exported for the tests: the lane of `ctx`'s discussion (or of `name`).
const workerLane = (ctx, name = laneOf(ctx)) => laneState(shopOf(ctx), name);
const lanesOf = (shop) => [...(shop.lanes?.values() ?? [])];
const runningTasks = (shop) => lanesOf(shop).map((l) => l.running).filter(Boolean);
const queuedTasks = (shop) => lanesOf(shop).flatMap((l) => l.tasks);
// Room-wide messages are retained only for contexts open when they were emitted.
const visibleWorker = (ctx, m) => boards.showsBoard(ctx, m.owner) || (m.room && m.recipients?.includes(ownerOf(ctx)));
const toShop = (ctx, event) => { for (const c of siblings(ctx)) if (c.screen && visibleWorker(c, event.message)) toScreen(c, event); };
function workNote(ctx, text, error = false, origin = null, owner = ownerOf(ctx), room = false) {
  const view = { note: text, error, ...(origin && { origin }), ...(room ? { room: true, recipients: siblings(ctx).map((c) => ownerOf(c)) } : { owner }) };
  shopOf(ctx).log.push(view);
  toShop(ctx, { type: 'work', message: view });
  out(ctx, error ? red(text) : text);
}

// Why `c` can't be closed (or its folder moved): it holds unresolved worker edits, or its task runs.
function workerHold(c) {
  const shop = shopOf(c);
  const held = lanesOf(shop).map((l) => l.blockedBy).find((b) => b && (b.owner ? b.owner === ownerOf(c) : b.label === originLabel(c)));
  if (held) return `its worker edits from "${held.task}" are unresolved: ask the worker to finish and commit them, or to abandon them`;
  if (runningTasks(shop).some((t) => (t.owner ?? ownerOf(t.origin)) === ownerOf(c))) return 'a worker task from it is running';
  return null;
}

// ── The worker queues ─────────────────────────────────────────────────
// Each lane (see "The worker's worktrees") has its own queue: its tasks run one at a time, in the
// order sent. Different lanes run at the same time, at most PARALLEL_WORKERS tasks in the folder,
// and never two of one worker session (one discussion's context) at once. agent-room checks a lane's
// worktree after each of its tasks and again before the next: uncommitted edits hold that lane
// (lane.blockedBy) until their origin resolves them; that origin's own tasks still go through (to
// finish or abandon them), and keep the original task's details. Edits whose origin is unknown
// (without a valid saved owner) hold that lane until it is clean. Other lanes go on.
const PARALLEL_WORKERS = 2; // decided by the User, 2026-11-12
// The private, per-worktree Git directory is outside both working copies and their indexes.
async function ownerFile(place) {
  return join(await git(place.path, 'rev-parse', '--absolute-git-dir'), 'agent-room-task.json');
}
async function leftovers(ctx, place) {
  if (place.disabled) return false;
  let s;
  const shop = shopOf(ctx), lane = laneState(shop, place.lane);
  try { s = await worktreeStatus(place); }
  catch (err) {
    // Unknown is neither clean nor dirty: even the holding origin's recovery must wait.
    const origin = lane.blockedBy?.origin ?? lane.running?.origin ?? ctx;
    if (lane.inspectionError?.message !== err.message || lane.inspectionError?.origin !== origin) {
      const text = `✗ Worker worktree inspection failed: ${err.message} (${place.branch}). This lane's dispatch, including recovery, waits until inspection succeeds; other lanes go on.`;
      workNote(ctx, text, true, null, lane.blockedBy?.owner ?? lane.running?.owner ?? ownerOf(origin));
      note(origin, text, true);
    }
    lane.inspectionError = { message: err.message, origin, place };
    if (!lane.pumping) watchLane(shop, lane);
    return null;
  }
  lane.inspectionError = null;
  if (!s.exists) return false;
  if (!s.treeDirty) {
    const file = await ownerFile(place);
    if (existsSync(file)) {
      const owner = await recordedOwner(ctx, place);
      if (owner.before) rememberCommits(shopOf(ctx), await labelledCommits(place.path, `${owner.before}..HEAD`));
    }
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return !!s.treeDirty;
}
async function recordedOwner(ctx, place) {
  try {
    if (place.disabled) return { origin: null };
    const r = JSON.parse(readFileSync(await ownerFile(place), 'utf8'));
    if (r.version !== 1 || r.root !== real(boards.boardFacts(ctx).root) || typeof r.label !== 'string' ||
        typeof r.task !== 'string' || !r.task.trim() || typeof r.before !== 'string' ||
        !/^[0-9a-f]{40,64}$/.test(r.before) || !await gitOk(place.path, 'cat-file', '-e', `${r.before}^{commit}`)) return { origin: null };
    const origin = boards.recordOwnerContext(ctx, { label: r.label, brainstormId: r.brainstormId });
    const exists = r.label !== 'brainstorm' && boards.hasBoard(ctx, r.label);
    const owner = r.label === 'brainstorm' ? (typeof r.brainstormId === 'string' ? `brainstorm:${r.brainstormId}` : null) : r.label;
    return origin || exists ? { origin: origin ?? null, owner, label: r.label, task: r.task, before: r.before } : { origin: null };
  } catch { return { origin: null }; }
}
// Restart creates each context before reopening its discussion; try again after that restoration.
// One lane's worktree (`place`): its hold is set, kept or released. False: it couldn't be read.
async function recoverLane(ctx, lane, place) {
  if (lane.running) return true;
  const dirty = await leftovers(ctx, place);
  if (dirty === null) return false;
  if (dirty) {
    if (lane.blockedBy?.origin) return true;
    const owner = await recordedOwner(ctx, place);
    if (!lane.blockedBy || owner.origin) hold(ctx, { ...owner, place });
  } else if (lane.blockedBy) release(ctx, lane);
  return true;
}
// Every lane (at start, before a move), or only lane `name`. False: a worktree couldn't be read.
async function recoverWorkerOwner(ctx, name) {
  const shop = shopOf(ctx);
  const places = name !== undefined ? [await lanePlace(ctx, name)]
    : [...await existingLanes(ctx), ...lanesOf(shop).filter((l) => l.blockedBy).map((l) => l.blockedBy.place)];
  let ok = true;
  const done = new Set();
  for (const place of places) {
    if (place.disabled || done.has(place.path)) continue;
    done.add(place.path);
    if (!await recoverLane(ctx, laneState(shop, place.lane), place)) ok = false;
  }
  return ok;
}
function rememberCommits(shop, commits) {
  const completed = shop.completed ??= [];
  const ids = new Set(completed.map((c) => c.id));
  for (const c of commits) if (!ids.has(c.id)) { completed.push(c); ids.add(c.id); }
}
function workNotice(ctx) {
  const f = boards.boardFacts(ctx);
  if (!f.name) return; // a brainstorm sends no work
  const shop = shopOf(ctx), reported = shop.reported ??= new Map();
  if (!reported.has(f.label)) reported.set(f.label, new Set());
  const seen = reported.get(f.label);
  const pending = (shop.completed ?? []).filter((c) => c.origin !== f.label && !seen.has(c.id));
  if (!pending.length) return;
  const text = `Work finished elsewhere: ${pending.map((c) => `[${c.origin}] ${c.id} (${c.files.join(', ') || 'no files changed'})`).join(' · ')}`;
  const m = { speaker: 'agent-room', text };
  ctx.state.transcript.push(m);
  log(ctx, `**${m.speaker}**\n\n${text}\n\n`);
  toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
  for (const c of pending) seen.add(c.id);
}

function hold(ctx, blockedBy) {
  const shop = shopOf(ctx), lane = laneState(shop, blockedBy.place.lane);
  lane.blockedBy = blockedBy;
  lane.holdContext = ctx;
  const where = blockedBy.label ? `[${blockedBy.label}]` : 'an unknown origin';
  workNote(ctx, `✗ The worker's folder ${blockedBy.place.path} (${blockedBy.place.branch}) has uncommitted edits from ${where}${blockedBy.task ? ` ("${blockedBy.task}")` : ''}: its queue holds${blockedBy.label ? ` until [${blockedBy.label}] resolves them (its own instructions still go through)` : ' until the folder is clean (commit or remove those edits yourself)'}; other lanes go on.`, true, null, blockedBy.owner ?? (blockedBy.place.lane || ownerOf(ctx)));
  if (blockedBy.origin) note(blockedBy.origin, `✗ The worker left uncommitted edits from "${blockedBy.task}": the worker lane of [${blockedBy.label}] holds them until they are resolved (other sprints' tasks go on). Ask the worker to finish and commit them, or to abandon the attempt (it lists the edits and waits for your approval).`, true);
  showHeader(ctx);
  if (!lane.pumping) watchLane(shop, lane);
}
function release(ctx, lane) {
  const was = lane.blockedBy;
  lane.blockedBy = null;
  workNote(ctx, `The worker's folder ${was.place.path} is clean again: its queue resumes.`, false, null, was.owner ?? (was.place.lane || ownerOf(ctx)));
  if (was?.origin) note(was.origin, 'The worker\'s folder is clean again: this sprint\'s worker tasks resume.');
  showHeader(ctx);
}
// Starts every lane that has work and may run. A lane that can't start for lack of a free place
// says so once per task, in the Worker tab; it starts as soon as another task ends.
async function pump(shop) {
  if (shop.confirming) return;
  await Promise.all(lanesOf(shop).map((lane) => pumpLane(shop, lane).catch((err) => {
    const c = lane.tasks[0]?.origin ?? lane.holdContext;
    if (c) note(c, `✗ ${err.stack}\n`, true);
  })));
}
async function pumpLane(shop, lane) {
  if (lane.pumping || shop.confirming) return;
  lane.pumping = true;
  try {
    // A hold (or an unreadable worktree) is rechecked even without queued tasks.
    const holder = lane.holdContext ?? lane.inspectionError?.origin;
    if ((lane.blockedBy || lane.inspectionError) && !lane.running && holder &&
        !await recoverLane(holder, lane, lane.blockedBy?.place ?? lane.inspectionError.place)) return;
    while (!lane.running && lane.tasks.length) {
      for (const t of lane.tasks.filter((x) => x.origin.stopped)) dropTask(shop, t);
      const any = lane.tasks[0]?.origin;
      if (!any) break;
      // Before the next task: is the lane's worktree clean?
      const place = await lanePlace(any, lane.name);
      if (!place.disabled && !await recoverLane(any, lane, place)) break;
      const t = !lane.blockedBy ? lane.tasks[0] : lane.blockedBy.owner && lane.tasks.find((x) => x.owner === lane.blockedBy.owner);
      if (!t) break; // held
      // A free place in the folder, and its worker session neither busy in another lane nor owing an
      // earlier task there (no await between this check and taking the place, so two lanes can't
      // both take the last one).
      const running = runningTasks(shop);
      const earlier = queuedTasks(shop).some((x) => x.origin === t.origin && x.sent < t.sent);
      if (running.length >= PARALLEL_WORKERS || running.some((r) => r.origin === t.origin) || earlier) {
        if (!t.waitNoted && running.length >= PARALLEL_WORKERS) {
          t.waitNoted = true;
          workNote(t.origin, `[${t.label}] "${firstLine(t.text)}" waits for a free place: ${plural(running.length, 'worker task')} running, at most ${PARALLEL_WORKERS} at once.`, false, t.label, t.owner);
        }
        break;
      }
      lane.tasks.splice(lane.tasks.indexOf(t), 1);
      t.origin.workPending--;
      lane.running = t;
      const recovery = lane.blockedBy?.owner && lane.blockedBy.owner === t.owner ? lane.blockedBy : null;
      let report = null, workerOutcome = null, taskBoard = t.board ?? null;
      try { ({ before: t.before, report, workerOutcome, taskBoard } = await runWork(t.origin, t.text, t.run, t.cycle, recovery, t.rollback, t, recovery ? recovery.place : place)); }
      catch (err) {
        if (t.openingReturn) t.error ??= err.message;
        note(t.origin, `✗ ${err.stack}\n`, true);
      }
      finally { lane.running = null; showHeader(t.origin); } // its stop buttons go
      // After it: edits left uncommitted hold the lane; a recovery keeps the first task's details.
      try {
        const dirty = place.disabled ? false : await leftovers(t.origin, place);
        // Its own discussion's: the task's owner and label, not the discussion the context shows now.
        if (dirty === true) { if (!lane.blockedBy) hold(t.origin, { origin: t.origin, owner: t.owner, label: t.label, task: t.text, before: t.before, place }); }
        else if (dirty === false && lane.blockedBy) release(t.origin, lane);
      } catch (err) { note(t.origin, `✗ ${err.message}`, true); }
      await refreshWorker(t.origin).catch(() => {}); // lane.running is null and hold/release settled: Close actions & Worker tab see final state
      let combinedFailurePause = false;
      try {
        if (report && boards.showsBoard(t.origin, t.owner)) {
          combinedFailurePause = !!reportBack(t.origin, report.run, report.entry, report.retry, t.owner);
        }
      } catch (err) { note(t.origin, `✗ ${err.stack}\n`, true); }
      if (workerOutcome === 'finished') {
        emitCheckpoint?.(t.origin, 'worker-finished', taskBoard);
      } else if (workerOutcome === 'failed') {
        if (combinedFailurePause) {
          emitCheckpoint?.(t.origin, 'worker-failed-auto-dev-paused', taskBoard);
        } else if (t.catchUp && !t.returnCatchUp && boards.showsBoard(t.origin, t.owner) && t.origin.autoDev?.status === 'running' && t.origin.autoDev?.autoMerge) {
          t.origin.autoDev.autoMerge.announcedFailurePause = true;
          emitCheckpoint?.(t.origin, 'worker-failed-auto-dev-paused', taskBoard);
        } else {
          emitCheckpoint?.(t.origin, 'worker-failed', taskBoard);
        }
      }
      t.done();
      // A place is free: the lanes waiting for one can start.
      for (const other of lanesOf(shop)) if (other !== lane && other.tasks.length && !other.running) pumpLane(shop, other).catch(() => {});
    }
  } finally { lane.pumping = false; watchLane(shop, lane); }
}
// Recheck holds even without queued tasks, so cleaning up by hand removes the record and hold.
function watchLane(shop, lane) {
  if ((lane.tasks.length || lane.blockedBy || lane.inspectionError) && !lane.running && !lane.recheck) {
    lane.recheck = setTimeout(() => { lane.recheck = null; pumpLane(shop, lane).catch(() => {}); }, 2000);
    lane.recheck.unref?.();
  }
}

function dropTask(shop, t) {
  const lane = laneState(shop, t.lane);
  lane.tasks.splice(lane.tasks.indexOf(t), 1);
  if (t.rollback) boards.rollbackNotRun(t.origin, t.rollback, 'The rollback task was not started.');
  if (t.record) boards.taskNotStarted(t.origin, t.workName, t.record.id); // reported as not started when the discussion is resumed
  t.origin.workPending--;
  t.origin.workSkipped = (t.origin.workSkipped ?? 0) + 1;
  t.stopped = true;
  t.done();
}

// ── Stopping a discussion's worker ──────────────────────────────────
// The Worker tab's two buttons, for the shown discussion's worker while it runs an instruction
// (other discussions' workers and the room's agents go on). Both cancel this discussion's queued
// instructions at once (before anything awaits, so none can start meanwhile) and pause a running
// auto dev. 'after' (Stop after this task): the running instruction finishes and is reported as
// usual. 'now' (Stop now): its process group is killed, or, while its worktree is prepared, its
// worker never starts; runWork then reports what it left (leftBehind), without Retry.
function stopWorker(ctx, mode) {
  if (mode !== 'after' && mode !== 'now') throw new Error('Unknown stop: use "after" or "now".');
  const shop = shopOf(ctx), owner = ownerOf(ctx);
  const t = runningTasks(shop).find((x) => x.owner === owner);
  const cancelled = queuedTasks(shop).filter((x) => x.owner === owner).sort((a, b) => a.sent - b.sent);
  for (const x of cancelled) cancelTask(shop, x);
  if (t && mode === 'after') t.stopAfter = true;
  if (t && mode === 'now') {
    t.stopNow = true;
    if (t.programs) {
      t.programs.stopped = true;
      for (const p of t.programs.running) { try { (p.stopGroup ? p.stopGroup('SIGKILL') : p.kill('SIGKILL')); } catch {} } // one that never spawned has no group
    }
  }
  const label = t?.label ?? originLabel(ctx);
  workNote(ctx, !t ? `No instruction from [${label}] was running.${cancelled.length ? '' : ' Nothing was stopped.'}`
    : mode === 'now' ? `Stop now: [${label}] "${firstLine(t.text)}" is being stopped; what it left follows.`
      : `Stop after this task: [${label}] "${firstLine(t.text)}" finishes and is reported as usual; nothing more from this sprint runs after it.`, false, label, owner);
  for (const x of cancelled) {
    const view = { ...ctx.docs.messageView({ speaker: 'agent-room', text: `Not started, cancelled by the stop: [${x.label}] instruction sent ${x.record ? clock(x.record.at) : 'earlier'}. Its full text, to send again if still wanted:\n\n${x.retry?.text ?? x.text}` }), origin: x.label, owner };
    shop.log.push(view);
    toShop(ctx, { type: 'work', message: view });
  }
  if (ctx.autoDev?.status === 'running') pauseAutoDev(ctx, mode === 'now' ? 'you stopped the worker' : 'you asked the worker to stop after this task');
  showHeader(ctx);
}
// A queued task the User's stop cancelled: reported at once (stopWorker), so not kept as "not started".
function cancelTask(shop, t) {
  const lane = laneState(shop, t.lane);
  lane.tasks.splice(lane.tasks.indexOf(t), 1);
  if (t.rollback) boards.rollbackNotRun(t.origin, t.rollback, 'The rollback task was cancelled by a stop before it started.');
  if (t.run && t.origin.autoDev === t.run) t.run.waiting = false;
  if (t.record) boards.taskCancelled(t.origin, t.workName, t.record.id);
  t.origin.workPending--;
  t.stopped = true;
  t.done();
}
// Stop now's report in the discussion's chat too (so its agents learn it), while it is shown. A
// round in progress takes it in its own time (as reportBack's failures).
function stopReport(ctx, owner, logPath, text) {
  if (!boards.showsBoard(ctx, owner) || boards.boardFacts(ctx).logPath !== logPath || ctx.stopped) return;
  const message = { speaker: 'agent-room', text };
  if (ctx.busy && ctx.say) {
    (ctx.workerFailures ??= []).push({ message, owner });
    ctx.say(AUTO_DEV_FAILURE);
  } else ctx.state.transcript.push(message);
  log(ctx, `**${message.speaker}**\n\n${text}\n\n`);
  toScreen(ctx, { type: 'message', message: ctx.docs.messageView(message) });
}

// ── Auto dev ────────────────────────────────────────────────────────
// Start auto dev (/autodev) sends the latest agreed summary's instruction to the worker; its reply
// comes back as a "Worker report" that starts a round, always followed by an auto-summary whose last
// line decides: SEND (the next instruction, once per report), FINISH or WAIT FOR USER. At most
// a plan-based limit (default AUTO_DEV_CYCLES). ctx.autoDev: { status: 'running' | 'paused' | 'finished',
// cycle, limit, lastSteps, reason, waiting (a relay at the worker), report (its reply, until its round) }, in ctx so
// it survives a Reload; ctx.autoDevSent: the summaries already sent (transcript indexes) this session.
const AUTO_DEV_CYCLES = 5;
const AUTO_DEV_REPORT = '/autodev report';
const AUTO_DEV_FAILURE = '/autodev failure';
const AUTO_DEV_MERGE = '/autodev merge';
const MAX_AUTO_CATCHUP = 2;
const AUTO_DEV_MEANS = 'FINISH: development is complete, reviewed, and every reviewer agrees to merge it into the room\'s branch; a reviewer who wants the User to try or inspect it first must use WAIT FOR USER instead. '
  + 'WAIT FOR USER: the User must answer or act before development can continue.';
const autoDevTask = (run) => [
  `Auto dev is running (worker cycle ${run.cycle} of at most ${run.limit ?? AUTO_DEV_CYCLES}): an agreed summary can send its Next step instruction to the Worker by itself.`,
  'Passing on a version accepts its quoted instruction for the worker exactly as it stands.',
  'End the summary with one last line: Outcome: SEND, Outcome: FINISH or Outcome: WAIT FOR USER.',
  'SEND sends the Next step\'s "Send to the Worker" instruction now: say it only when you mean to send it (repeating earlier text is a deliberate retry).',
  'When the Next step sends one step of a planned series, put a line Steps left: N just before the Outcome line, outside the instruction, counting the step being sent. When N is higher than the last one given, the cycle limit becomes cycles used + N + 2 (at most 15); otherwise it stays or falls, so fix rounds use up its slack.',
  AUTO_DEV_MEANS,
].join('\n');
// While a run is paused, any summary may end it: it can only say FINISH or WAIT FOR USER, and sends nothing.
const pausedTask = (run) => [
  `Auto dev is paused (${run.reason}): this summary sends nothing to the Worker.`,
  'End the summary with one last line: Outcome: FINISH or Outcome: WAIT FOR USER.',
  AUTO_DEV_MEANS,
].join('\n');

// The instruction in a summary's Next step: { text }, { error } when it can't be read reliably, or
// null when there is none. Two forms: `Send to the Worker: "…"`, whose text runs to the last
// quotation mark before the next section (**Later**) or the Outcome line, so it may hold quotes and
// paragraphs; or the label alone on its line, followed (blank lines allowed) by one contiguous
// Markdown block quote, whose lines lose their `>` and one following space.
const BLOCK_LABEL = /^\s*(?:[-*]\s+)?\*{0,2}Send to the Worker\*{0,2}:\*{0,2}\s*$/i;
const INLINE_OPEN = /\*{0,2}Send to the Worker\*{0,2}:\*{0,2}[ \t]*["“]/gi;
const INLINE_PREFIX = /^\*{0,2}Send to the Worker\*{0,2}:\*{0,2}[ \t]*["“]/i;
const NEXT_STEP_END = (l) => /^\s*(?:#+\s*(?:\*\*)?|\*\*)Later:?(\*\*)?[\s:]*$/i.test(l) || /^[\s*_`]*Outcome\b[\s*_`]*:/i.test(l);
const STEPS_LINE = (l) => /^Steps left:\s*\d+$/i.test(l.replace(/[*_`]/g, '').trim());
const QUOTED = /^\s*>/;
function summaryInstruction(summary) {
  const { start, sectionLines, blocks } = nextStepBlocks(summary);
  if (start < 0) return /Send to the Worker\*{0,2}:/i.test(summary ?? '') ? { error: 'its "Send to the Worker" line isn\'t under a Next step heading' } : null;
  const inBlock = (i) => blocks.some((b) => i === b.label || (i >= b.from && i < b.to));
  const section = sectionLines.filter((l, i) => !inBlock(i)).join('\n');
  const unquoted = sectionLines.filter((l, i) => !inBlock(i) && !QUOTED.test(l)).join('\n');
  const marks = unquoted.match(INLINE_OPEN)?.length ?? 0;
  if (marks + blocks.length > 1) return { error: 'its Next step holds more than one instruction for the worker' };
  if (blocks.length) {
    const b = blocks[0];
    if (sectionLines.slice(b.to).some((l) => QUOTED.test(l))) return { error: 'its block-quoted instruction is broken by lines that aren\'t quoted' };
    const trailing = sectionLines.slice(b.to).filter((l) => l.trim());
    if (trailing.length > 1 || (trailing.length === 1 && !STEPS_LINE(trailing[0])))
      return { error: 'its block-quoted instruction is followed by unquoted lines' };
    const quoted = sectionLines.slice(b.from, b.to).map((l) => l.replace(/^\s*> ?/, ''));
    while (quoted.length && !quoted[0].trim()) quoted.shift();
    while (quoted.length && !quoted.at(-1).trim()) quoted.pop();
    const text = quoted.join('\n');
    return text ? { text } : { error: 'its block-quoted instruction is empty' };
  }
  if (!marks) return /Send to the Worker/i.test(section) ? { error: 'its Next step has no quoted instruction (Send to the Worker: "…", or the label alone followed by a > block quote)' } : null;
  const after = section.slice(section.search(INLINE_OPEN)).replace(INLINE_PREFIX, '');
  const close = Math.max(after.lastIndexOf('"'), after.lastIndexOf('”'));
  if (close < 0) return { error: 'its quoted instruction has no closing quotation mark' };
  const text = after.slice(0, close).trim();
  return text ? { text } : { error: 'its quoted instruction is empty' };
}
// The summary's last line: 'SEND', 'FINISH', 'WAIT FOR USER', or null.
function summaryOutcome(summary) {
  const last = String(summary ?? '').trim().split('\n').at(-1).replace(/[*_`]/g, '').trim();
  return /^Outcome:\s*(SEND|FINISH|WAIT FOR USER)\.?$/i.exec(last)?.[1].toUpperCase() ?? null;
}
// Metadata is only the last non-empty line before a valid final Outcome, outside a quoted instruction.
function summarySteps(summary) {
  if (!summaryOutcome(summary)) return null;
  const lines = String(summary).trim().split('\n');
  let i = lines.length - 2;
  while (i >= 0 && !lines[i].trim()) i--;
  const match = /^Steps left:\s*(\d+)$/i.exec((lines[i] ?? '').replace(/[*_`]/g, '').trim());
  if (!match) return null;
  const n = Number(match[1]);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}
function nextStepBlocks(summary) {
  const lines = String(summary ?? '').split('\n');
  const start = lines.findIndex((l) => /^[\s*_#-]*Next step[\s*_:]*$/i.test(l));
  if (start < 0) return { lines, start, end: lines.length, sectionLines: [], blocks: [] };
  let end = lines.findIndex((l, i) => i > start && NEXT_STEP_END(l));
  if (end < 0) end = lines.length;
  const sectionLines = lines.slice(start + 1, end);
  const blocks = [];
  sectionLines.forEach((l, i) => {
    if (!BLOCK_LABEL.test(l)) return;
    let j = i + 1;
    while (j < sectionLines.length && !sectionLines[j].trim()) j++;
    const from = j;
    while (j < sectionLines.length && QUOTED.test(sectionLines[j])) j++;
    if (j > from) blocks.push({ label: i, from, to: j });
  });
  return { lines, start, end, sectionLines, blocks };
}
function summaryHasNextStep(summary) {
  const { start, sectionLines } = nextStepBlocks(summary);
  return start >= 0 && sectionLines.some((l) => l.trim() && !STEPS_LINE(l));
}
function isInlineMultiLineInstruction(summary, instr) {
  if (!instr?.text || !instr.text.includes('\n')) return false;
  return nextStepBlocks(summary).blocks.length === 0;
}
function linesOutsideInstruction(summary) {
  const { lines, start, end, sectionLines, blocks } = nextStepBlocks(summary);
  if (start < 0) return lines;
  if (blocks.length === 1) {
    const b = blocks[0];
    return [...lines.slice(0, start + 1 + b.from), ...lines.slice(start + 1 + b.to)];
  }
  const section = sectionLines.join('\n');
  const openIdx = section.search(INLINE_OPEN);
  if (openIdx < 0) return lines;
  const closeIdx = Math.max(section.lastIndexOf('"'), section.lastIndexOf('”'));
  if (closeIdx <= openIdx) return lines;
  const strippedSection = (section.slice(0, openIdx) + section.slice(closeIdx + 1)).split('\n');
  return [...lines.slice(0, start + 1), ...strippedSection, ...lines.slice(end)];
}
// Checks a newly drafted or revised summary before other agents review it. Returns a list of problems.
function checkSummary(summary, { autoDev = null, noWorker = false } = {}) {
  const mode = typeof autoDev === 'string' ? autoDev : autoDev?.status ?? null;
  const problems = [];
  const instr = summaryInstruction(summary);
  if (noWorker && instr) {
    const label = noWorker === 'analysis board' ? 'an analysis board' : 'a research board';
    problems.push(`${label} has no worker (use Answer or Do in Next step, never Send to the Worker)`);
  } else if (instr?.error) problems.push(instr.error);
  else if (isInlineMultiLineInstruction(summary, instr)) {
    problems.push('its Next step uses inline quotes for a multi-line instruction (use "Send to the Worker:" alone on its line followed by a > block quote)');
  }
  if (mode === 'running') {
    const outcome = summaryOutcome(summary);
    if (!outcome) problems.push('the summary has no Outcome line (end with Outcome: SEND, Outcome: FINISH or Outcome: WAIT FOR USER)');
    else if (outcome === 'SEND' && !instr) problems.push('the summary says SEND, but its Next step has no instruction for the worker');
    const stepsLines = linesOutsideInstruction(summary).filter((l) => /^[\s*_`-]*Steps left:/i.test(l));
    if (stepsLines.length > 0 && (stepsLines.length > 1 || summarySteps(summary) === null)) {
      problems.push('Steps left: must be a whole number above 0 just before the Outcome line');
    }
  } else if (mode === 'paused') {
    const outcome = summaryOutcome(summary);
    if (outcome === 'SEND') problems.push('auto dev is paused: Outcome must be FINISH or WAIT FOR USER, not SEND');
    else if (!outcome) problems.push('the summary has no Outcome line (end with Outcome: FINISH or Outcome: WAIT FOR USER)');
  }
  return problems;
}
function latestAgreed(ctx) {
  const t = ctx.state.transcript;
  for (let i = t.length - 1; i >= 0; i--) if (t[i].outcome === 'agreed') return { index: i, instruction: summaryInstruction(t[i].text), steps: summarySteps(t[i].text) };
  return null;
}
// What the page offers: the latest agreed summary's instruction, unless it was sent (or a run is
// going, or this is no saved discussion): { text } with a Start or Restart button, or { error }.
function autoDevOffer(ctx) {
  const f = boards.boardFacts(ctx);
  if (!f.started || !f.allowsAutoDev || ctx.autoDev?.status === 'running') return null;
  const s = latestAgreed(ctx);
  return s && !(ctx.autoDevSent ?? []).includes(s.index) ? s.instruction : null;
}
function autoDevView(ctx) {
  const run = ctx.autoDev;
  return { status: run?.status ?? null, cycle: run?.cycle ?? 0, max: run?.limit ?? AUTO_DEV_CYCLES, reason: run?.reason ?? null, waiting: !!run?.waiting, offer: autoDevOffer(ctx) };
}

// /autodev: Start or Restart from the latest agreed summary.
function startAutoDev(ctx) {
  const s = latestAgreed(ctx);
  const f = boards.boardFacts(ctx);
  const noAutoDevReason = {
    brainstorm: 'auto dev is for sprints; a brainstorm keeps no saved record',
    workbench: 'auto dev is not used on a workbench',
    research: 'auto dev is not used on a research board',
    analysis: 'auto dev is not used on an analysis board',
    porch: 'auto dev is not used on the Porch',
  };
  const why = !f.allowsAutoDev ? noAutoDevReason[f.kind]
    : !f.started ? 'it needs a started sprint'
    : !ctx.say ? 'it works from the browser screen'
    : ctx.autoDev?.status === 'running' ? 'it is already running'
    : ctx.screen?.workerInfo?.disabled ? ctx.screen.workerInfo.lines[0]
    : !s ? 'there is no agreed summary yet'
    : (ctx.autoDevSent ?? []).includes(s.index) ? 'the latest agreed summary\'s instruction was already sent'
    : !s.instruction ? 'the latest agreed summary has no instruction for the worker'
    : s.instruction.error ?? null;
  if (why) return note(ctx, `✗ Auto dev can't start: ${why}.`, true);
  ctx.workReady = false;
  ctx.autoDev = { status: 'running', cycle: 0, limit: s.steps === null ? AUTO_DEV_CYCLES : Math.min(15, s.steps + 2), lastSteps: s.steps, reason: null, waiting: false, report: null };
  log(ctx, `_(auto dev started: up to ${ctx.autoDev.limit} worker cycles)_\n\n`);
  note(ctx, `Auto dev started: up to ${ctx.autoDev.limit} worker cycles.`);
  relay(ctx, s);
}
function relay(ctx, s) {
  const run = ctx.autoDev;
  run.cycle++;
  run.waiting = true;
  (ctx.autoDevSent ??= []).push(s.index);
  // The agents learn it was sent (it is no longer "sending unconfirmed"): a notice in the
  // conversation, which they receive, the transcript keeps and the page shows. relay() runs between
  // rounds (from the room's input), so the notice never lands in the middle of one.
  const notice = { speaker: 'Auto dev', text: `Auto dev sent the instruction "${s.instruction.text.split('\n')[0].trim()}" to the Worker (cycle ${run.cycle} of ${run.limit ?? AUTO_DEV_CYCLES}).` };
  ctx.state.transcript.push(notice);
  log(ctx, `**${notice.speaker}**\n\n${notice.text}\n\n`);
  toScreen(ctx, { type: 'message', message: ctx.docs?.messageView ? ctx.docs.messageView(notice) : notice });
  showHeader(ctx);
  const err = queueWork(ctx, s.instruction.text, run);
  if (typeof err === 'string') { run.waiting = false; pauseAutoDev(ctx, err); }
}
// The User typed something: a running auto dev pauses. A worker already running finishes, and its
// report is still shown and discussed, but nothing more is sent.
function autoDevInput(ctx, why) {
  if (ctx.workReady) {
    ctx.workReady = false;
    if (ctx.autoDev?.status !== 'running') showHeader(ctx);
  }
  if (ctx.autoDev?.status === 'running') pauseAutoDev(ctx, why);
}
// A finished discussion round's auto dev outcome: `deciding` when the round's run is still the
// current one (`current`, the room's ctx.autoDev) and running, so a round from a stale run never
// touches its replacement; `pauses` when that deciding run had a failed turn.
function autoDevRoundOutcome({ run, current, turnFailed }) {
  const deciding = !!run && current === run && run.status === 'running';
  return { deciding, pauses: deciding && turnFailed };
}
function pauseAutoDev(ctx, reason, { silent = false } = {}) {
  const run = ctx.autoDev;
  if (!run || run.status !== 'running') return;
  Object.assign(run, { status: 'paused', reason, autoMerge: null });
  log(ctx, `_(auto dev paused: ${reason})_\n\n`);
  note(ctx, `Auto dev paused: ${reason}.`);
  showHeader(ctx);
  if (!silent && !ctx.stopped) emitCheckpoint?.(ctx, 'auto-dev-paused');
}
// A failure is added to the conversation without starting a round. A reply is queued as a report;
// only a retry may report after its original run has ended or been replaced. `owner`: the board the
// task came from, which pumpLane found is still the one `ctx` shows.
// Returns true when this failure paused a running auto dev (so the caller emits one combined checkpoint).
function reportBack(ctx, run, entry, retry, owner) {
  if (entry.error) {
    if (ctx.autoDev !== run || ctx.stopped) return false;
    run.waiting = false;
    let pausedNow = false;
    if (run.status === 'running') {
      pauseAutoDev(ctx, 'the worker failed: Retry or Retry with…', { silent: true });
      pausedNow = true;
    } else if (run.status === 'paused') { run.reason = 'the worker failed: Retry or Retry with…'; showHeader(ctx); }
    else return false;
    const message = { speaker: 'Worker report', text: `The worker's attempt failed: ${entry.text}` };
    // A turn already in progress must not mark this new message as seen before its agent received it.
    if (ctx.busy && ctx.say) {
      (ctx.workerFailures ??= []).push({ message, owner });
      ctx.say(AUTO_DEV_FAILURE);
    } else ctx.state.transcript.push(message);
    log(ctx, `**${message.speaker}**\n\n${message.text}\n\n`);
    toScreen(ctx, { type: 'message', message: ctx.docs.messageView(message) });
    return pausedNow;
  }
  if (ctx.autoDev !== run && !retry) return;
  if (ctx.autoDev === run) {
    run.waiting = false;
    if (retry && run.status === 'paused' && run.reason === 'the worker failed: Retry or Retry with…') Object.assign(run, { status: 'running', reason: null });
  }
  (ctx.workerReports ??= []).push({ text: entry.text, run, retry, owner });
  showHeader(ctx);
  if (ctx.say) ctx.say(AUTO_DEV_REPORT);
}
async function autoDevReport(ctx) {
  const report = ctx.workerReports?.shift();
  if (!report || !boards.showsBoard(ctx, report.owner) || (!report.retry && ctx.autoDev !== report.run)) return;
  await boards.startReportRound(ctx, report.text, { run: ctx.autoDev === report.run && report.run.status === 'running' ? report.run : null });
}
// A failure (or Stop now's report) that waited for a turn in progress joins the conversation, if
// the board it came from is still the one shown.
function autoDevFailure(ctx) {
  const failure = ctx.workerFailures?.shift();
  if (failure && boards.showsBoard(ctx, failure.owner)) { ctx.state.transcript.push(failure.message); showHeader(ctx); }
}
function pauseAutoDevForMerge(ctx, run, reason, { silent = false } = {}) {
  if (ctx.autoDev !== run) return;
  const clean = String(reason ?? '').replace(/\.+$/, '');
  ctx.workReady = false;
  Object.assign(run, { status: 'paused', reason: clean, waiting: false, autoMerge: null });
  log(ctx, `_(auto dev paused: ${clean})_\n\n`);
  note(ctx, `Auto dev paused: ${clean}.`, true);
  showHeader(ctx);
  if (!silent && !ctx.stopped) emitCheckpoint?.(ctx, 'auto-dev-paused');
}
function finishAutoDevManual(ctx, run) {
  Object.assign(run, { status: 'finished', reason: null, waiting: false, autoMerge: null });
  ctx.workReady = boards.boardFacts(ctx).allowsAutoDev;
  log(ctx, '_(auto dev finished)_\n\n');
  note(ctx, `Auto dev finished. Review and merge ${laneOf(ctx) ? `worker/${laneOf(ctx)}` : WORKER_BRANCH} yourself.`);
  showHeader(ctx);
}
async function checkAutoDevQuota(ctx) {
  if (!ctx.usage?.checkQuotaFloor) return { ok: true };
  const disabled = ctx.state?.disabledAgents ?? [];
  const providers = [
    ctx.worker?.provider,
    ...(ctx.room?.agents ?? []).filter((a) => !disabled.includes(a.name)).map((a) => a.provider),
  ].filter(Boolean);
  if (!providers.length) return { ok: true };
  const fetchQuota = async () => ctx.usage.fetchQuota ? Promise.resolve(ctx.usage.fetchQuota()).catch(() => null) : null;
  const check = (quota, of) => ctx.usage.checkQuotaFloor(quota, of, readSchedule ? readSchedule(ctx)?.quotaFloor : undefined);
  const quota = await fetchQuota();
  refreshQuota(ctx, quota).catch(() => {});
  // Readings the guard can't use are refreshed once, together, before it decides. The callers check
  // that the run and the room are still there after the wait.
  const stale = [...new Set(providers)].filter((p) => check(quota, [p]).needsRefresh);
  if (!stale.length || !queryQuotas || ctx.usage.METER_URL) return check(quota, providers);
  await queryQuotas(ctx, stale);
  return check(await fetchQuota(), providers);
}
async function startAutoCatchUp(ctx, run, name, place, state, attempts) {
  if (attempts >= MAX_AUTO_CATCHUP) {
    return pauseAutoDevForMerge(ctx, run, `auto-merge stopped: ${state.targetBranch} moved again after ${MAX_AUTO_CATCHUP} automatic catch-up attempts`);
  }
  const wasRunning = run.status === 'running';
  const quotaCheck = await checkAutoDevQuota(ctx);
  if (ctx.stopped || ctx.autoDev !== run || (wasRunning && run.status !== 'running')) return;
  if (!quotaCheck.ok) {
    return pauseAutoDevForMerge(ctx, run, `quota guard: ${quotaCheck.reason}; catch up and merge from the Worker tab`);
  }
  const nextAttempt = attempts + 1;
  const pre = checkMergeTreeClean
    ? await checkMergeTreeClean(place.top, state.targetBranch, place.branch)
    : { clean: false, files: [], error: 'merge preview check unavailable' };
  const autoMerge = {
    attempts: nextAttempt,
    beforeHead: state.branchHead,
    previewClean: pre.clean,
    conflictFiles: pre.files,
    previewError: pre.error,
    targetBranch: state.targetBranch,
    lastError: null,
    stopped: false,
  };
  ctx.workReady = false;
  Object.assign(run, { status: 'running', reason: null, waiting: true, autoMerge });
  log(ctx, `_(auto-merge: catching up ${place.branch} with ${state.targetBranch}, attempt ${nextAttempt} of ${MAX_AUTO_CATCHUP})_\n\n`);
  note(ctx, `Auto-merge: catching up ${place.branch} with ${state.targetBranch} (attempt ${nextAttempt} of ${MAX_AUTO_CATCHUP})…`);
  showHeader(ctx);
  try {
    await catchUpWithBranch(ctx, name, {
      onDone: (result) => {
        if (ctx.stopped || ctx.autoDev !== run || run.autoMerge !== autoMerge) return;
        autoMerge.lastError = result?.error ?? null;
        autoMerge.stopped = !!result?.stopped;
        if (ctx.say) ctx.say(AUTO_DEV_MERGE);
      },
    });
  } catch (err) {
    pauseAutoDevForMerge(ctx, run, `auto-merge catch-up failed: ${err.message}`);
  }
}
async function runAutoMergeStep(ctx, run, attempts = 0, expectedBranchHead = null) {
  if (ctx.stopped || ctx.autoDev !== run) return;
  const f = boards.boardFacts(ctx);
  const name = f.name;
  const place = await lanePlace(ctx, name);
  if (place.disabled) return finishAutoDevManual(ctx, run);
  const state = await mergeReadiness(ctx, place);
  if (!state.show) return finishAutoDevManual(ctx, run);
  if (expectedBranchHead && state.branchHead !== expectedBranchHead) {
    return pauseAutoDevForMerge(ctx, run, `worker branch moved from ${expectedBranchHead.slice(0, 7)} to ${state.branchHead.slice(0, 7)} after verification; review and agree on a fresh FINISH before merging`);
  }
  const verifiedHead = expectedBranchHead ?? state.branchHead;

  if (state.canMerge) {
    const wasFinished = waitingState(ctx).finished;
    log(ctx, `_(auto-merge: merging ${place.branch} into ${state.targetBranch})_\n\n`);
    try {
      ctx._autoMerging = true;
      let res;
      try {
        res = await mergeLane(ctx, name, null, { skipSnapshot: true, expectedBranchHead: verifiedHead });
      } finally {
        ctx._autoMerging = false;
      }
      if (res?.branchMoved) {
        return pauseAutoDevForMerge(ctx, run, `worker branch moved from ${res.expected.slice(0, 7)} to ${res.actual.slice(0, 7)} before merge; review and agree on a fresh FINISH before merging`);
      }
      if (res?.branchMovedAfterMerge) {
        return pauseAutoDevForMerge(ctx, run, res.reason);
      }
      if (res?.catchUp) {
        return await startAutoCatchUp(ctx, run, name, place, { ...state, branchHead: verifiedHead, catchUp: true, targetBranch: res.targetBranch }, attempts);
      }
      if (ctx.autoDev === run) {
        Object.assign(run, { status: 'finished', reason: null, waiting: false, autoMerge: null });
        ctx.workReady = false;
        showHeader(ctx);
        if (!wasFinished && !ctx.stopped && waitingState(ctx).finished) {
          emitCheckpoint?.(ctx, 'sprint-finished');
        }
      }
      return;
    } catch (err) {
      return pauseAutoDevForMerge(ctx, run, `auto-merge failed: ${err.message}`);
    }
  }

  if (state.catchUp) {
    return await startAutoCatchUp(ctx, run, name, place, { ...state, branchHead: verifiedHead }, attempts);
  }

  return pauseAutoDevForMerge(ctx, run, `auto-merge blocked: ${state.disabledReason}`);
}
async function autoDevMerge(ctx) {
  const run = ctx.autoDev;
  const am = run?.autoMerge;
  if (ctx.stopped || !am || run.status !== 'running') return;
  run.waiting = false;
  run.autoMerge = null;
  if (am.stopped) return;
  if (am.lastError) {
    return pauseAutoDevForMerge(ctx, run, `catch-up failed: ${am.lastError}`, { silent: !!am.announcedFailurePause });
  }
  if (!am.previewClean) {
    const why = am.conflictFiles?.length
      ? `catch-up had conflicts (${am.conflictFiles.join(', ')}); review and agree on a fresh FINISH before merging`
      : `merge preview before catch-up was not clean${am.previewError ? ` (${am.previewError})` : ''}; review and agree on a fresh FINISH before merging`;
    return pauseAutoDevForMerge(ctx, run, why);
  }
  const f = boards.boardFacts(ctx);
  const place = await lanePlace(ctx, f.name);
  if (place.disabled) return finishAutoDevManual(ctx, run);
  if (!checkMergeTreeClean) {
    return pauseAutoDevForMerge(ctx, run, 'catch-up merge could not be verified clean (merge preview check unavailable); review and agree on a fresh FINISH before merging');
  }
  const branchHead = await git(place.top, 'rev-parse', '--verify', '-q', `refs/heads/${place.branch}^{commit}`).catch(() => null);
  if (!branchHead) {
    return pauseAutoDevForMerge(ctx, run, `worker branch ${place.branch} could not be read after catch-up; review and agree on a fresh FINISH before merging`);
  }
  const firstParentCommits = (await git(place.top, 'rev-list', '--first-parent', '--parents', `${am.beforeHead}..${branchHead}`).catch(() => ''))
    .split('\n').filter(Boolean);
  if (firstParentCommits.length !== 1) {
    const why = firstParentCommits.length === 0
      ? 'catch-up did not create a merge commit; review and agree on a fresh FINISH before merging'
      : `catch-up created ${firstParentCommits.length} commits (expected only a single clean merge commit); review and agree on a fresh FINISH before merging`;
    return pauseAutoDevForMerge(ctx, run, why);
  }
  const [mergeSha, ...parents] = firstParentCommits[0].split(' ');
  if (mergeSha !== branchHead || parents.length !== 2 || parents[0] !== am.beforeHead) {
    return pauseAutoDevForMerge(ctx, run, 'catch-up did not produce a single merge commit on top of the reviewed commit; review and agree on a fresh FINISH before merging');
  }
  const secondParent = parents[1];
  if (!await gitOk(place.top, 'merge-base', '--is-ancestor', secondParent, am.targetBranch)) {
    return pauseAutoDevForMerge(ctx, run, `catch-up merged a commit not on ${am.targetBranch}; review and agree on a fresh FINISH before merging`);
  }
  const check = await checkMergeTreeClean(place.top, am.beforeHead, secondParent);
  if (!check.clean || !check.tree) {
    const why = check.files.length
      ? `catch-up had conflicts (${check.files.join(', ')}); review and agree on a fresh FINISH before merging`
      : `catch-up merge could not be verified clean${check.error ? ` (${check.error})` : ''}; review and agree on a fresh FINISH before merging`;
    return pauseAutoDevForMerge(ctx, run, why);
  }
  const actualTree = await git(place.top, 'rev-parse', `${branchHead}^{tree}`).catch(() => null);
  if (!actualTree || actualTree !== check.tree) {
    return pauseAutoDevForMerge(ctx, run, 'catch-up merge tree differs from a clean merge (contains extra edits); review and agree on a fresh FINISH before merging');
  }
  await runAutoMergeStep(ctx, run, am.attempts, branchHead);
}
async function finishAutoDev(ctx, run) {
  const f = boards.boardFacts(ctx);
  if (!f.allowsAutoDev || !f.name || (f.enabledAgents ?? 0) < 2 || !mergeReadiness || !catchUpWithBranch || !mergeLane) {
    return finishAutoDevManual(ctx, run);
  }
  const place = await lanePlace(ctx, f.name);
  if (place.disabled) return finishAutoDevManual(ctx, run);
  const agreedBranchHead = await git(place.top, 'rev-parse', '--verify', '-q', `refs/heads/${place.branch}^{commit}`).catch(() => null);
  await runAutoMergeStep(ctx, run, 0, agreedBranchHead);
}
// After a report's round and its summary: send the next instruction, or stop.
async function decide(ctx, run, status) {
  if (ctx.autoDev !== run || run.status !== 'running') return;
  const result = ctx.state.transcript.at(-1);
  if (status === 'failed') return pauseAutoDev(ctx, 'a summary turn failed');
  if (status !== 'agreed' || result?.outcome !== 'agreed') return pauseAutoDev(ctx, status === 'empty' ? 'the summary was empty' : 'the summary was not agreed');
  const outcome = summaryOutcome(result.text);
  if (outcome === 'FINISH') return await finishAutoDev(ctx, run);
  if (outcome === 'WAIT FOR USER') return pauseAutoDev(ctx, 'the discussion waits for you (WAIT FOR USER)');
  if (outcome !== 'SEND') return pauseAutoDev(ctx, 'the summary has no Outcome line');
  const s = { index: ctx.state.transcript.length - 1, instruction: summaryInstruction(result.text) };
  if (!s.instruction) return pauseAutoDev(ctx, 'the summary says SEND, but its Next step has no instruction for the worker');
  if (s.instruction.error) return pauseAutoDev(ctx, `the instruction can't be sent: ${s.instruction.error}`);
  if (isInlineMultiLineInstruction(result.text, s.instruction)) {
    return pauseAutoDev(ctx, 'the instruction can\'t be sent: its Next step uses inline quotes for a multi-line instruction (use "Send to the Worker:" alone on its line followed by a > block quote)');
  }
  const steps = summarySteps(result.text);
  if (steps !== null) {
    const proposed = Math.min(15, run.cycle + steps + 2);
    run.limit = run.lastSteps == null || steps > run.lastSteps ? proposed : Math.min(run.limit ?? AUTO_DEV_CYCLES, proposed);
    run.lastSteps = steps;
  }
  if (run.cycle >= (run.limit ?? AUTO_DEV_CYCLES)) return pauseAutoDev(ctx, `${run.limit ?? AUTO_DEV_CYCLES} cycles used`);
  const quotaCheck = await checkAutoDevQuota(ctx);
  if (ctx.stopped || ctx.autoDev !== run || run.status !== 'running') return;
  if (!quotaCheck.ok) {
    return pauseAutoDev(ctx, `quota guard: ${quotaCheck.reason}; Restart auto dev sends this instruction now at any quota, and the check applies again before the following cycle`);
  }
  relay(ctx, s);
}


// The worker: instructions from the Worker tab run one at a time, in the order sent, alongside the
// discussion (they don't wait for a round, and a round doesn't wait for them), in the folder's shared
// queue (see "The shared worker queue"), which carries over a reload. The worker is sent only the
// instruction itself; the origin's own worker session holds the earlier ones. ctx.workQueue settles
// when this context's queued tasks have run (or were dropped).
// `run`: an auto dev run relaying this instruction (shown as "Relayed from discussion").
async function retryWork(ctx, id, settings = null) {
  const failure = ctx.retryFailure;
  if (!failure?.available || failure.id !== id || ctx.stopped || ctx.screen.workerInfo?.disabled) throw new Error('This failure is no longer available for retry.');
  failure.available = false;
  showHeader(ctx);
  try {
    if (settings) await saveSettings(ctx, { ...settings, scope: 'work' });
    if (ctx.retryFailure !== failure || ctx.stopped) throw new Error('This failure is no longer available for retry.');
    if (failure.run && ctx.autoDev === failure.run) failure.run.waiting = true;
    const err = queueWork(ctx, failure.text, failure.run, failure.rollback, failure, { catchUp: !!failure.catchUp, returnCatchUp: !!failure.returnCatchUp, strict: true });
    if (typeof err === 'string') throw new Error(err);
  } catch (err) {
    if (failure.run && ctx.autoDev === failure.run) failure.run.waiting = false;
    if (ctx.retryFailure === failure) failure.available = true;
    showHeader(ctx);
    throw err;
  }
}

const BRAINSTORM_NO_WORK = 'Turn this brainstorm into a sprint to send work.';
async function sendWorkbenchInstruction(ctx, text, staged, { strict = false, onDone = null, openingReturn = null } = {}) {
  // The workbench's facts (its folder, transcript, closing): read again once a first send opened it.
  let f = boards.boardFacts(ctx);
  const blocked = () => ctx.stopped ? 'This room is ending'
    : f.dir && f.closing ? 'This workbench is closing'
    : ctx.screen.workerInfo?.disabled ? ctx.screen.workerInfo.lines[0] : null;
  const refuse = (reason) => (staged || strict) ? reason : note(ctx, `✗ ${reason} The instruction was not sent.`, true);
  const reason = blocked();
  if (reason) return refuse(reason);
  let moved = false;
  if (!f.logPath) {
    if (!ctx.openingWorkbench) {
      moved = !!staged && !f.dir;
      ctx.openingWorkbench = boards.openWorkbench(ctx, text, moved ? staged.folder : undefined).finally(() => { ctx.openingWorkbench = null; });
    }
    const ok = await ctx.openingWorkbench;
    f = boards.boardFacts(ctx);
    if (!ok || !f.logPath) return (staged || strict) ? "Couldn't create the workbench folder or transcript." : undefined;
    const afterOpening = blocked();
    if (afterOpening) {
      if (moved) staged.removeFrom(join(f.dir, 'files'));
      return refuse(afterOpening);
    }
  }
  const files = () => join(f.dir, 'files');
  let placed = false;
  if (staged && !moved) {
    try { text = staged.placeIn(files()); placed = true; }
    catch (err) { return refuse(`Couldn't save the attachments: ${err.message}`); }
  }
  boards.recordWorkbenchLanguage?.(ctx, text);
  const err = queueWork(ctx, text, null, null, null, { onDone, openingReturn, strict: !!(staged || strict) });
  if (typeof err === 'string') {
    if (moved || placed) staged.removeFrom(files());
    return (staged || strict) ? err : undefined;
  }
}
// `rollback`: a rollback request's token from Boards (`{ name, id }`), never its record.
function queueWork(ctx, text, run = null, rollback = null, retry = null, { catchUp = false, returnCatchUp = false, onDone = null, openingReturn = null, strict = false } = {}) {
  const f = boards.boardFacts(ctx);
  if (!f.hasWorker) {
    if (f.kind === 'brainstorm') {
      const msg = f.isDataAnalysis ? 'A brainstorm has no worker.' : BRAINSTORM_NO_WORK;
      return strict ? msg : note(ctx, `✗ ${msg} The instruction was not sent.`, true);
    }
    const hint = f.isDataAnalysis ? '' : ' Open a sprint to send work.';
    const msg = `${f.kind === 'porch' ? 'The Porch' : f.kind === 'analysis' ? 'An analysis board' : 'A research board'} has no worker.${hint}`;
    return strict ? msg : note(ctx, `✗ ${msg} The instruction was not sent.`, true);
  }
  if (f.name && f.closing) {
    return strict ? 'This sprint is closing.' : note(ctx, '✗ This sprint is closing; the instruction was not sent.', true);
  }
  if (ctx.screen?.workerInfo?.disabled) {
    const msg = ctx.screen.workerInfo.lines[0];
    return strict ? msg : note(ctx, `✗ ${msg} The instruction was not sent.`, true);
  }
  if (ctx.stopped) return strict ? 'This room is ending.' : note(ctx, 'This room is ending: the instruction was not sent.', true);
  const shop = shopOf(ctx);
  // Recorded in its discussion's checkpoint (see "Work in flight"); a brainstorm sends none (see BRAINSTORM_NO_WORK).
  const workName = f.name;
  const record = workName ? { id: randomBytes(6).toString('hex'), task: text, at: new Date().toISOString() } : null;
  if (record) {
    try {
      boards.taskQueued(ctx, workName, record, { first: !!retry }); // a retry goes first
      try { openingReturn?.accept(); }
      catch (err) {
        boards.taskCancelled(ctx, workName, record.id);
        throw err;
      }
    } catch (err) {
      const reason = `Couldn't save the worker task record of ${workName}: ${err.message}`;
      if (strict) return reason;
      note(ctx, `✗ ${reason}\nThe instruction was not sent. Here it is, to send again:\n\n${text}\n`, true);
      return reason;
    }
  }
  boards.markStarted(ctx);
  if (!catchUp) ctx.workReady = false;
  let done;
  const finished = new Promise((r) => { done = r; });
  shop.sent = (shop.sent ?? 0) + 1; // the order sent, across lanes: one worker session's tasks keep it
  const task = {
    origin: ctx, text, run, cycle: retry?.cycle ?? run?.cycle, done, finished, rollback, retry,
    catchUp: !!catchUp, returnCatchUp: !!returnCatchUp, record, workName, lane: workName, sent: retry?.sent ?? shop.sent,
    worker: ctx.worker, owner: f.owner, label: f.label, openingReturn,
    board: { name: f.folder ?? f.name ?? null, title: f.title ?? null, lang: f.lang ?? 'en' },
  };
  if (onDone) finished.then(() => onDone({ error: task.error ?? null, stopped: !!task.stopped, tested: task.tested ?? null, reply: task.reply ?? null }));
  const tasks = laneState(shop, workName).tasks;
  if (retry) { const i = tasks.findIndex((t) => t.sent > retry.sent); tasks.splice(i < 0 ? tasks.length : i, 0, task); }
  else tasks.push(task);
  ctx.workDispatchedLen = ctx.state?.transcript?.length ?? 0;
  ctx.workPending = (ctx.workPending ?? 0) + 1;
  showHeader(ctx);
  ctx.workQueue = Promise.all([ctx.workQueue, finished]).then(() => {});
  // A bug here must not jam the queue: report it, and the next instruction still runs.
  pump(shop).catch((err) => note(ctx, `✗ ${err.stack}\n`, true));
}

// One task, for its origin `ctx`. `recovery`: the edits this origin left uncommitted, which this
// task is to resolve; `lane`: the place it runs in. Resolves to `{ before, report }`, where
// `before` is its branch's commit before the task (or null) and `report` is the pending auto-dev
// report for `pumpLane` to dispatch once lane cleanup settles (or null).
async function runWork(ctx, text, run = null, cycle = 0, recovery = null, rollback = null, t = null, lane = null) {
  // The worker it was sent to. One its discussion left meanwhile (/new, Resume, Start fresh in the
  // terminal) keeps that discussion's session and briefing in its seat (see detachWorker).
  const worker = t?.worker?.seat ? t.worker : ctx.worker;
  const seat = worker !== ctx.worker ? worker.seat : null;
  const originFacts = boards.boardFacts(ctx);
  const own = seat ?? {
    briefed: ctx.workerBriefed, tree: ctx.workerTree, label: ctx.workerLabel, handoff: ctx.workerHandoff,
    brainstorm: originFacts.kind === 'brainstorm', workbench: originFacts.kind === 'workbench',
  };
  const shop = shopOf(ctx), screen = ctx.screen, label = t?.label ?? (seat ? seat.origin : originFacts.label), owner = t?.owner ?? originFacts.owner;
  // Capture the task's own board identity at start (including detached/seated workers), so a later
  // board switch on `ctx` never mislabels started, finished, or failed checkpoints.
  const checkpointBoard = t?.board?.title
    ? { name: t.board.name ?? null, title: t.board.title, lang: t.board.lang ?? originFacts.lang ?? 'en' }
    : seat?.board
      ? {
          name: seat.board.name ? `${seat.brainstorm ? 'brainstorms' : 'discussions'}/${seat.board.name}` : null,
          title: seat.board.title ?? seat.board.name ?? null,
          lang: t?.board?.lang ?? 'en',
        }
      : {
          name: t?.board?.name ?? originFacts.folder ?? originFacts.name ?? null,
          title: originFacts.title ?? t?.board?.name ?? originFacts.name ?? null,
          lang: t?.board?.lang ?? originFacts.lang ?? 'en',
        };
  // First of all: its discussion's checkpoint records it as running (see "Work in flight").
  const record = t?.record;
  const openingReturn = t?.openingReturn;
  const startedRecord = record ? boards.taskStarted(ctx, t.workName, record, { lane: lane?.lane ?? null }) : null;
  // Stop now (stopWorker) stops only this task's programs: the worker's set, empty as it starts.
  if (t) t.programs = worker.programs ?? null;
  if (t?.programs) { t.programs.running.clear(); t.programs.stopped = !!t.stopNow; }
  // Tasks of this discussion interrupted (or stopped) earlier (copies): the worker is told once, with
  // this one, and Boards learns they were told once its worker starts.
  const told = startedRecord?.interrupted ?? [];
  // `rollback`: the rollback request's token (`{ name, id }`); a recovery of a rollback task's edits is one too.
  if (!rollback && recovery) rollback = boards.rollbackFor(ctx, label, recovery.task);
  if (rollback) boards.rollbackRunning(ctx, rollback);
  let before = null, mainAtStart = null, report = null, workerOutcome = null;
  const leftUsages = [];
  const history = own.handoff ? screen.worker.filter((m) => m.owner === owner && m.speaker).map((m) =>
    `${m.speaker}${m.error ? ' (failed)' : ''}:\n${m.html}`).join('\n\n') : '';
  // The task's board facts, read once, here, before anything awaits: its folder (for the briefing
  // and the /move lock) and its transcript. If New discussion or Resume changes the room's
  // meanwhile, the task keeps its own; the reply still goes into its transcript.
  const taskDir = seat ? (seat.board?.dir ?? null) : originFacts.dir;
  const started = seat ? (seat.logPath ?? null) : originFacts.logPath;
  // A transcript that can't be written to doesn't lose the reply: it is still shown, with the error.
  // A left brainstorm's task has no transcript: its reply stays in the Worker tab only.
  let saveError = null;
  const workLog = (chunk) => {
    try {
      const res = appendTranscript({
        originPath: started,
        activePath: boards.boardFacts(ctx).logPath,
        detached: !!seat,
        roomLog: (part) => log(ctx, part),
        chunk,
      });
      if (!res.ok) saveError ??= res.error;
    } catch (err) {
      saveError ??= err;
    }
  };
  const show = (entry, meta) => {
    const view = { ...(ctx.docs?.messageView ? ctx.docs.messageView(entry) : entry), ...(entry.id && { id: entry.id }), ...(entry.retryId && { retryId: entry.retryId }), ...(meta && { meta }), origin: label, owner };
    shop.log.push(view);
    toShop(ctx, { type: 'work', message: view });
  };
  const isCurrentOwner = () => boards.boardFacts(ctx).owner === owner;
  // Its own discussion's window shows its worker working: other discussions' tasks run alongside.
  const working = (name) => { if (isCurrentOwner()) { ctx.screen.working = name; toScreen(ctx, { type: 'working', name }); } showHeader(ctx); };
  // The discussion this task writes to (transcript, notes): /move refuses it until the task ends.
  ctx.workingIn = taskDir;
  if (ctx.workingIn) shop.writing.add(ctx.workingIn);
  try {
    const from = run ? 'Relayed from discussion' : 'User';
    workLog(`**${from} → ${worker.name}** (worker${run ? `, auto dev cycle ${cycle} of ${run.limit ?? AUTO_DEV_CYCLES}` : ''})\n\n${text}\n\n`);
    out(ctx, `\n${bold(`${run ? 'Relayed' : 'You'} → ${worker.name}`)} › ${text}\n`);
    show({ speaker: from, text });
    working(worker.name);
    const t0 = Date.now();
    let entry, formatProblems = [], retryChanged = false, lastReplyId = null, testedRecord = null;
    let taskPlace = null;
    if (t) t.tested = null;
    try {
      // Its own worktree first (created, reattached or caught up); without one it doesn't run.
      // Preserve the existing safe fast-forward contract for ordinary tasks, while still telling
      // the worker about main's advance. Rollback must inspect ambiguity before any file changes.
      lane ??= await lanePlace(ctx, t?.lane ?? null);
      const owedMain = !recovery && !lane.disabled && Number(await git(lane.top, 'rev-list', '--count', `${lane.branch}..main`).catch(() => '0')) > 0;
      const place = await refreshWorker(ctx, { prepare: true, fastForward: !rollback, place: lane });
      if (place.disabled) throw new Error(place.disabled);
      taskPlace = place;
      before = await git(place.path, 'rev-parse', 'HEAD');
      if (record) boards.taskBase(ctx, t.workName, record.id, before);
      mainAtStart = await git(place.path, 'rev-parse', 'main').catch(() => null);
      if (!recovery) {
        const file = await ownerFile(place);
        const ownerRecord = { version: 1, root: real(originFacts.root), label, task: text, before,
          ...(originFacts.kind === 'brainstorm' && { brainstormId: originFacts.brainstormId }) };
        writeFileSync(`${file}.tmp`, JSON.stringify(ownerRecord) + '\n', { mode: 0o600 });
        renameSync(`${file}.tmp`, file);
      }
      // The worker learns the active discussion's folder (for its notes) with its first instruction there.
      // After New discussion, until the next one exists, it learns only that the old one is closed.
      const instr = ctx.instructions ?? defaultInstructions;
      const taskBoard = taskDir ? { dir: taskDir } : null;
      // The worker learns the active discussion's folder, where it works, its commit label, and what
      // to do before the instruction (merge, leftover edits, interruptions). These pieces come from
      // instructions.mjs, the same catalog the Instructions tab shows.
      const brief = instr.workerBrief(taskBoard, own, place);
      const isWorkbench = !!own.workbench || boards.isWorkbenchBoard(taskDir);
      const isFirstSession = !(seat ? !!seat.board?.continued : !!originFacts.continued);
      const sourceContext = brief && isWorkbench && isFirstSession && taskDir
        ? (boards.workerSourceContext?.(originFacts.root, taskDir) ?? '')
        : '';
      const briefWithSource = sourceContext ? `${brief}${sourceContext}\n\n` : brief;
      const tree = instr.workerLocation(own, place, { cwd: originFacts.root }, NOTES);
      const commit = instr.workerCommit(own, label, place);
      const workbenchNote = instr.workerWorkbench ? instr.workerWorkbench(isWorkbench) : '';
      const leftover = recovery ? instr.workerLeftover(recovery, label, place) : '';
      const isCatchUpAction = /^Catch up with \S+: merge \S+ into /i.test(text);
      const mainBehind = owedMain || !recovery && await gitOk(place.path, 'rev-parse', '--verify', 'main^{commit}') &&
        Number(await git(place.path, 'rev-list', '--count', 'HEAD..main')) > 0;
      const merge = isCatchUpAction ? '' : instr.workerMerge(mainBehind, rollback, place, label);
      const interrupted = instr.workerInterrupted(told);
      const retryBrief = t?.retry ? instr.fill(instr.WORKER_RETRY, { error: t.retry.error,
        commits: t.retry.after ? (await git(place.path, 'log', '--format=%H %s', `${t.retry.after}..HEAD`).catch(() => '(could not read commits)') || '(none)') : '(the failure commit could not be determined)' }) + '\n\n' : '';
      const makeUsageLine = () => ctx.usage.agentUsageLine({
        total: worker === ctx.worker ? ctx.totals?.[worker.name] : undefined,
        usageUnavailable: worker !== ctx.worker,
        provider: worker.provider,
        gauges: ctx.screen?.quota,
        measured: ctx.screen?.quotaAt?.providers ?? ctx.screen?.quotaAt?.measured,
      });
      const prompt = `${makeUsageLine()}\n\n` + interrupted + briefWithSource + tree + commit + workbenchNote + retryBrief + leftover + merge + (history ? instr.workerHistory(history, text) : text);
      // Stopped while its worktree was prepared: its worker never starts.
      if (openingReturn) openingReturn.saveWorkerProgress({ before: await workerBranchState(place) });
      if (t?.stopNow) throw new Error('stopped by the User before the worker started');
      if (told.length) boards.interruptedTold(ctx, t.workName, told.map((r) => r.id));
      if (t) t.turnStarted = true;
      if (!ctx.stopped) emitCheckpoint?.(ctx, 'worker-started', checkpointBoard);
      const askedCatchUp = Boolean((mainBehind && !rollback) || isCatchUpAction);
      const formatLog = (msg, err = false) => {
        workLog(`_(${msg})_\n\n`);
        workNote(ctx, msg, err, label, owner);
        if (!seat && isCurrentOwner()) toScreen(ctx, { type: 'note', text: msg, error: err });
      };
      let turnStart = t0, beforeRetrySnap = null, beforeRetryHead = null;
      const runFormatted = ctx.formattedTurn ?? defaultFormattedTurn;
      const turnResult = await runFormatted(worker, prompt, {
        onTurn: async (raw, attempt) => {
          const replyText = raw || '(no reply)';
          if (raw) openingReturn?.saveWorkerProgress({ reply: raw });
          if (attempt === 1) {
            const now = worker === ctx.worker ? null : worker.seat;
            if (now) Object.assign(now, { ...(brief && { briefed: taskDir ?? (own.brainstorm ? 'brainstorm' : null) }), tree: place.cwd, label, handoff: false });
            else if (worker === ctx.worker) {
              if (brief) ctx.workerBriefed = taskDir ?? (originFacts.kind === 'brainstorm' ? 'brainstorm' : null);
              ctx.workerTree = place.cwd;
              ctx.workerLabel = label;
              ctx.workerHandoff = false;
            }
          }
          if (worker.lastUsage && worker === ctx.worker) ctx.totals[worker.name] = ctx.usage.addUsage(ctx.totals[worker.name], worker.lastUsage);
          else if (worker.lastUsage) leftUsages.push(worker.lastUsage);
          const meta = [`${Math.round((Date.now() - turnStart) / 1000)}s`, ctx.usage.formatUsage(worker.lastUsage)].filter(Boolean).join(' · ');
          lastReplyId = randomBytes(6).toString('hex');
          workLog(`**${worker.name}** (worker, ${meta})\n\n${replyText}\n\n`);
          out(ctx, `\n${bold(worker.name)}${dim(` (worker, ${meta})`)} › ${replyText}\n`);
          show({ speaker: worker.name, text: replyText, id: lastReplyId }, meta);
        },
        check: async (raw, attempt) => {
          if (attempt === 2 && beforeRetrySnap !== null) {
            const afterSnap = await worktreeFingerprint(place);
            if (afterSnap !== beforeRetrySnap) {
              retryChanged = true;
              const afterHead = await git(place.path, 'rev-parse', 'HEAD');
              const detail = beforeRetryHead !== afterHead ? `HEAD moved from ${beforeRetryHead.slice(0, 7)} to ${afterHead.slice(0, 7)}` : 'files changed';
              formatLog(`Format check: the ${worker.name}'s format retry changed the worktree or HEAD (${detail}); keeping the changes and pausing for review.`, true);
            }
          }
          if (rollback) return [];
          const facts = await workerGitFacts(place, { before, mainAtStart, askedCatchUp });
          return checkWorkerReport(raw || '(no reply)', facts);
        },
        onProblems: async (problems) => {
          if (t?.stopNow) throw new Error('stopped by the User');
          beforeRetryHead = await git(place.path, 'rev-parse', 'HEAD');
          beforeRetrySnap = await worktreeFingerprint(place);
          formatLog(`Format check: the ${worker.name}'s report ${problems.join('; ')}. Asked once to fix it.`, true);
          turnStart = Date.now();
        },
        retryPrompt: (problems) => `${makeUsageLine()}\n\nYour report has a format problem: ${problems.join('; ')}.\nReply again with the complete corrected report only. Do no new work: do not run commands, do not edit files, and do not commit.`,
      });
      entry = { speaker: worker.name, text: turnResult.text || '(no reply)' };
      formatProblems = turnResult.problems;
      if (turnResult.retried) {
        if (!formatProblems.length) formatLog('Format check: fixed on retry.', false);
        else formatLog(`Format check: still wrong: ${formatProblems.join('; ')}.`, true);
      }
      if (!formatProblems.some((p) => p.includes('Tested:'))) {
        testedRecord = await recordTested(ctx, place, entry.text, owner, label, { replyId: lastReplyId }); // its "Tested:" line, if Git agrees
      }
      if (t) t.tested = testedRecord ?? null;
    } catch (err) {
      entry = { speaker: worker.name, text: err.message, error: true };
    }
    // Stopped by the User (Stop now): what it left in the worktree is its reply, and in the chat.
    // A reply that came before the stop took effect is kept as it is.
    const stopped = !!(t?.stopNow && entry.error);
    if (stopped) {
      const r = { task: text, at: startedRecord?.at ?? new Date(t0).toISOString(), before, lane: t.lane ?? null };
      entry.text = await boards.leftBehind(ctx, label, r, { stopped: true, preparing: !t.turnStarted, place: lane?.path ? lane : null });
    }
    if (t) {
      t.reply = entry.text;
      if (stopped) t.stopped = true;
    }
    if (openingReturn) {
      const after = await workerBranchState(taskPlace ?? lane);
      const interrupted = ctx.stopped && ctx.hub?.ending === 'restart' && entry.error;
      openingReturn.saveWorkerProgress({
        after,
        ...(!entry.error && entry.text !== '(no reply)' && { reply: entry.text }),
        ...(interrupted ? {} : { outcome: { stopped, error: entry.error ? entry.text : null } }),
      });
    }
    if (entry.error) {
      if (t) t.error = entry.text;
      const meta = [`${Math.round((Date.now() - t0) / 1000)}s`].filter(Boolean).join(' · ');
      workLog(`**${worker.name}** (worker, failed, ${meta})\n\n${entry.text}\n\n`);
      out(ctx, red(`\n✗ ${worker.name} (worker) failed: ${entry.text}\n`));
      if (!stopped && !ctx.stopped && record && isCurrentOwner()) {
        const id = randomBytes(6).toString('hex');
        ctx.retryFailure = { id, available: true, text: t.retry?.text ?? text, error: entry.text, after: lane?.path ? await git(lane.path, 'rev-parse', 'HEAD').catch(() => null) : null, sent: t.retry?.sent ?? t.sent, cycle, run, rollback, catchUp: !!t?.catchUp, returnCatchUp: !!t?.returnCatchUp };
        entry.retryId = id;
      }
      show(entry, meta);
    }
    showHeader(ctx);
    if (saveError) workNote(ctx, `✗ ${worker.name}: couldn't save to the transcript: ${saveError.message}`, true, label, owner);
    // Its commits must carry its label: one without it is reported, not trusted.
    if (before) {
      const finished = await labelledCommits(lane.path, `${before}..HEAD`);
      rememberCommits(shop, finished);
      const subjects = (await git(lane.path, 'log', '--format=%h %s', `${before}..HEAD`, ...(mainAtStart ? ['--not', mainAtStart] : [])).catch(() => '')).split('\n').filter(Boolean);
      const unlabelled = subjects.filter((l) => !l.slice(l.indexOf(' ') + 1).startsWith(`[${label}]`));
      if (unlabelled.length) workNote(ctx, `✗ Commits without the [${label}] label: ${unlabelled.join(' · ')}.`, true, label, owner);
    }
    // Stopped by the User: already reported; its worker is told with the next instruction. Stopped
    // by Quit or Restart: kept as interrupted, to report on Resume.
    if (record) boards.taskEnded(ctx, t.workName, record.id, { stopped, interrupted: !!(ctx.stopped && entry.error) });
    // Left meanwhile (a seat): its own transcript. A worker replaced without being detached (Reload,
    // a settings change) has no seat: the context's.
    if (rollback) await boards.rollbackReport(ctx, rollback, entry, worker !== ctx.worker && worker.seat ? { logPath: worker.seat.logPath ?? null } : null);
    if (!stopped && !ctx.stopped) {
      workerOutcome = entry.error ? 'failed' : 'finished';
    }
    if (stopped) stopReport(ctx, owner, started, entry.text);
    else if (run && isCurrentOwner()) {
      if (retryChanged && ctx.autoDev === run) {
        if (run.status === 'running') pauseAutoDev(ctx, 'the worker\'s format retry changed the worktree or HEAD');
        else if (run.status === 'paused') { run.reason = 'the worker\'s format retry changed the worktree or HEAD'; showHeader(ctx); }
      }
      const reported = !entry.error && formatProblems.length
        ? { ...entry, text: `${entry.text}\n\nFormat check still wrong: ${formatProblems.join('; ')}.` }
        : entry;
      report = { run, entry: reported, retry: !!t?.retry };
    }
  } finally {
    if (ctx.workingIn) shop.writing.delete(ctx.workingIn);
    ctx.workingIn = null;
    working(null);
  }
  // Its worker session and briefing, in its own discussion's checkpoint: the one in use, or the one
  // left meanwhile (saveLeftWorker).
  // `left`: a copy of the seat of a worker its board left meanwhile (see leaveBoardWorker).
  const left = worker !== ctx.worker && worker.seat ? { ...worker.seat } : null;
  boards.saveWorkerProgress(ctx, { worker, detached: worker !== ctx.worker, left, workerName: worker.name, leftUsages });
  showHeader(ctx);
  await refreshWorker(ctx).catch(() => {}); // the tab's checks are current when the task counts as done
  refreshQuota(ctx).catch(() => {});
  return { before, report, workerOutcome, taskBoard: checkpointBoard };
}


function hasWorkerTask(ctx) {
  const shop = ctx.shop;
  const owner = ownerOf(ctx);
  return !!ctx.screen?.working || (ctx.workPending ?? 0) > 0
    || !!(shop && (runningTasks(shop).some((t) => t.owner === owner)
      || queuedTasks(shop).some((t) => t.owner === owner)));
}
function isOngoing(ctx) {
  return !!ctx.busy || hasWorkerTask(ctx)
    || boards.boardClosing(ctx);
}
function isWorkMerged(ctx, name) {
  if (!name) return false;
  const info = ctx.screen?.workerInfo;
  if (info?.disabled || info?.error) return false;
  if (info) {
    if (info.pending?.some((p) => p.lane === name && (p.ahead > 0 || p.dirty))
        || info.discardable?.includes(name)) {
      return false;
    }
    if (info.cleanLanes?.includes(name)) return true;
    return !!(boards.readMerged?.(ctx, name)?.merges?.length || info.merged?.includes(name));
  }
  return !!boards.readMerged?.(ctx, name)?.merges?.length;
}
function waitingState(ctx) {
  const f = boards.boardFacts(ctx);
  const workReady = !!ctx.workReady && f.allowsAutoDev;
  if (ctx.autoDev?.status === 'paused') {
    return { waitingForInput: true, waitingReason: ctx.autoDev.reason || 'Auto dev paused', readyForAutoDev: false, workReady, finished: false };
  }
  if (ctx.retryFailure?.available) {
    return {
      waitingForInput: true,
      waitingReason: ctx.retryFailure.error ? `Worker failed: ${ctx.retryFailure.error}` : 'Worker failed: Retry available',
      readyForAutoDev: false,
      workReady,
      finished: false,
    };
  }
  const offer = autoDevOffer(ctx);
  if (offer?.error) {
    return { waitingForInput: true, waitingReason: offer.error, readyForAutoDev: false, workReady, finished: false };
  }
  const t = ctx.state?.transcript ?? [];
  const last = t.at(-1);
  const hasNewSummary = t.length > (ctx.workDispatchedLen ?? 0) && last?.outcome === 'agreed';
  const isFinish = hasNewSummary && summaryOutcome(last.text) === 'FINISH';
  const finished = f.allowsAutoDev && !workReady && isFinish && isWorkMerged(ctx, f.name);
  if (hasNewSummary && summaryHasNextStep(last.text) && !offer?.text
      && !(workReady && isFinish) && !finished) {
    return { waitingForInput: true, waitingReason: null, readyForAutoDev: false, workReady, finished: false };
  }
  if (offer?.text) {
    return { waitingForInput: false, waitingReason: null, readyForAutoDev: true, workReady, finished: false };
  }
  return { waitingForInput: false, waitingReason: null, readyForAutoDev: false, workReady, finished };
}
// Timestamp waiting transitions when the room publishes its state, or when first observed.
function waitingAttention(ctx, waiting) {
  if (!waiting.waitingForInput) {
    delete ctx.waitingAttention;
    return null;
  }
  const paused = ctx.autoDev?.status === 'paused';
  const failure = !paused && ctx.retryFailure?.available;
  const kind = paused ? 'auto-dev-paused' : failure ? 'worker-failed' : 'summary-waiting';
  const source = paused ? ctx.autoDev : failure ? ctx.retryFailure : ctx.state.transcript.findLast((m) => m.outcome === 'agreed');
  const reason = waiting.waitingReason;
  const prior = ctx.waitingAttention;
  if (prior?.kind === kind && prior.source === source && prior.reason === reason) return prior;
  return ctx.waitingAttention = { kind, source, reason, at: new Date().toISOString() };
}
// Narrow LaneActions-facing port owned by Workshop: manages close locks, lane holds, task counts,
// catch-up queueing, workerDir path updates, and refreshWorker sequence/broadcasting without
// exposing shop or siblings to lanes.mjs.
const laneActionsWorkshop = {
  lanePlace: (ctx, lane) => lanePlace(ctx, lane),
  roomRoot: (ctx) => boards.boardFacts(ctx).root,
  isBoardFinished: (ctx) => !!waitingState(ctx).finished,
  announceMergedIfFinished(ctx, wasFinished) {
    if (!ctx._autoMerging && !wasFinished && !ctx.stopped && waitingState(ctx).finished) {
      emitCheckpoint?.(ctx, 'sprint-finished');
    }
  },
  leftovers: (ctx, place) => leftovers(ctx, place),
  currentCloseLock: (ctx) => shopOf(ctx).merging ?? null,
  async waitForCloseLock(ctx) {
    const shop = shopOf(ctx);
    while (shop.merging) {
      await new Promise((resolve) => (shop.closeLockWaiters ??= []).push(resolve));
    }
  },
  acquireCloseLock(ctx, label) {
    const shop = shopOf(ctx);
    if (shop.merging) return { ok: false, holder: shop.merging };
    shop.merging = label;
    return {
      ok: true,
      release() {
        if (shop.merging === label) {
          shop.merging = null;
          const waiters = shop.closeLockWaiters?.splice(0) ?? [];
          for (const wake of waiters) wake();
        }
      },
    };
  },
  isBoardClosing: (ctx, name) => boards.isClosing(ctx, name),
  boardTasks: (ctx, name) => {
    const shop = shopOf(ctx);
    return [...runningTasks(shop), ...queuedTasks(shop)]
      .filter((t) => t.owner === name)
      .map((t) => ({ text: t.text, owner: t.owner, lane: t.lane }));
  },
  otherTasks: (ctx, name) => {
    const shop = shopOf(ctx);
    return {
      running: runningTasks(shop).filter((t) => t.owner !== name).map((t) => ({ owner: t.owner, lane: t.lane })),
      queued: queuedTasks(shop).filter((t) => t.owner !== name).map((t) => ({ owner: t.owner, lane: t.lane })),
    };
  },
  clearLaneHold(ctx, name) {
    const lane = laneState(shopOf(ctx), name);
    lane.blockedBy = null;
    lane.holdContext = null;
    lane.inspectionError = null;
    if (lane.recheck) { clearTimeout(lane.recheck); lane.recheck = null; }
  },
  queueCatchUp: (handle, text, opts) => queueWork(handle, text, null, null, null, { catchUp: true, ...opts }),
  setWorkerDirPath(ctx, path) {
    (ctx.workerDir ??= { path: null }).path = path;
  },
  beginRefresh(ctx) {
    const open = siblings(ctx).filter((c) => c.screen);
    const shop = open.length ? shopOf(open[0]) : null;
    const seq = shop ? (shop.refreshSeq = (shop.refreshSeq ?? 0) + 1) : 0;
    return {
      isCurrent: () => !shop || seq === shop.refreshSeq,
      handles: () => siblings(ctx).filter((c) => c.screen),
    };
  },
  broadcastWorkerInfo(ctx, info) {
    for (const c of siblings(ctx)) if (c.screen) { c.screen.workerInfo = info; toScreen(c, { type: 'workerinfo', info }); }
  },
  clearWorkReady(ctx) {
    ctx.workReady = false;
  },
  applyWorkerInfoUpdates(updates) {
    let first = null;
    for (const [c, info] of updates) {
      if (!c.screen) continue;
      c.screen.workerInfo = info;
      toScreen(c, { type: 'workerinfo', info });
      first ??= c;
    }
    if (first) showHeader(first);
  },
  notify: (ctx, text, error = false) => note(ctx, text, error),
  workNote: (ctx, text, error, label, owner) => workNote(ctx, text, error, label, owner),
};

// Narrow Boards-facing port owned by Workshop: plain facts about tasks, holds and the Worker tab's
// log, and the operations Boards starts (queueing, notes, recovery, rollback confirmation with the
// pump paused). It never hands out the shop, a lane, a task list or a Map/Set to mutate.
const taskCopies = (entries) => entries.map((m) => ({ ...m }));
const allTasks = (shop) => [...runningTasks(shop), ...queuedTasks(shop)];
const boardsWorkshop = {
  workNote: (ctx, text, error, origin, owner, room) => workNote(ctx, text, error, origin, owner, room),
  queueWork: (ctx, text, run, rollback, retry, opts) => queueWork(ctx, text, run, rollback, retry, opts),
  autoDevInput: (ctx, reason) => autoDevInput(ctx, reason),
  workerHold: (ctx) => workerHold(ctx),
  recoverWorkerOwner: (ctx, name) => recoverWorkerOwner(ctx, name),
  // A worker task is writing into `dir` (a board's folder): /move waits.
  isWriting: (ctx, dir) => shopOf(ctx).writing.has(dir),
  // A lane is held by unresolved edits whose origin label is `label`.
  isHeldBy: (ctx, label) => lanesOf(shopOf(ctx)).some((l) => l.blockedBy?.label === label),
  // A task running or queued that belongs to board `name` by owner, lane or task record.
  hasBoardTask: (ctx, name) => allTasks(shopOf(ctx)).some((t) => t.owner === name || t.lane === name || t.workName === name),
  // A task of `owner` running (`running: true`) or running or queued.
  hasOwnerTask: (ctx, owner, { running = false } = {}) =>
    (running ? runningTasks(shopOf(ctx)) : allTasks(shopOf(ctx))).some((t) => (t.owner ?? ownerOf(t.origin)) === owner),
  // A task sent from the open context `handle` that belongs to another board than `owner`.
  hasTaskFromOther: (ctx, handle, owner) => allTasks(shopOf(ctx)).some((t) => t.origin === handle && t.owner !== owner),
  // A saved task record's live state: 'running', 'queued' or null (neither).
  taskRecordState(ctx, id) {
    const shop = shopOf(ctx);
    if (runningTasks(shop).some((t) => t.record?.id === id)) return 'running';
    return queuedTasks(shop).some((t) => t.record?.id === id) ? 'queued' : null;
  },
  // The worker name working for `owner` now, or null.
  runningWorkerName: (ctx, owner) => runningTasks(shopOf(ctx)).find((t) => t.owner === owner)?.worker.name ?? null,
  // ── A worker session per board (Workshop alone writes the worker and auto dev fields on ctx) ──
  // The board this context shows is ending (New, Resume, Start fresh, Close, a conversion): its auto
  // dev run ends, and what its worker failed, sent or made ready is forgotten.
  endBoardWork(ctx) {
    Object.assign(ctx, { retryFailure: null, autoDev: null, autoDevSent: [], workDispatchedLen: 0, workReady: false });
  },
  // This context leaves its board: the worker agent, its session and briefing go with that board as
  // its seat, so the tasks already sent to it finish there (their reports go to that board), and the
  // context gets a new agent on a fresh session. `left`: the board left ({ key, origin, board,
  // logPath, brainstorm, workbench }). The old session object is never changed (a running task uses it).
  leaveBoardWorker(ctx, { key, ...left }) {
    const old = ctx.worker;
    if (!old) return;
    old.seat = { id: ctx.workerSeat ?? null, key, session: ctx.sessions?.get(key) ?? null, ...left,
      briefed: ctx.workerBriefed ?? null, tree: ctx.workerTree ?? null, label: ctx.workerLabel ?? null, handoff: !!ctx.workerHandoff };
    const session = {};
    ctx.sessions?.set(key, session);
    ctx.worker = ctx.makeWorker ? ctx.makeWorker(session) : { ...old, seat: undefined };
    boardsWorkshop.startWorkerFresh(ctx);
  },
  // This context starts a board afresh with the worker it has: not briefed yet, a new seat.
  startWorkerFresh(ctx) {
    Object.assign(ctx, { workerBriefed: null, workerTree: null, workerLabel: null, workerHandoff: false, workerSeat: randomBytes(6).toString('hex') });
  },
  // This context resumes a board from its checkpoint: the saved briefing and seat come back, and, if
  // that seat's worker is still busy with the board's tasks, the very same agent and session (with
  // the briefing it has since) rather than a copy of the session from the checkpoint.
  resumeBoardWorker(ctx, { briefed = null, tree = null, label = null, handoff = false, seat = null } = {}) {
    Object.assign(ctx, { workerBriefed: briefed, workerTree: tree, workerLabel: label, workerHandoff: !!handoff, workerSeat: seat ?? randomBytes(6).toString('hex') });
    const busy = seat ? allTasks(shopOf(ctx)).map((t) => t.worker).find((w) => w?.seat?.id === seat) : null;
    if (!busy) return false;
    const s = busy.seat;
    delete busy.seat;
    ctx.worker = busy;
    ctx.sessions?.set(s.key, s.session ?? {});
    Object.assign(ctx, { workerBriefed: s.briefed, workerTree: s.tree, workerLabel: s.label, workerHandoff: s.handoff, workerSeat: s.id });
    return true;
  },
  // The worker's briefing and seat, as a checkpoint saves them (a seat is given if it has none yet).
  workerProgress(ctx) {
    ctx.workerSeat ??= randomBytes(6).toString('hex');
    return { briefed: ctx.workerBriefed ?? null, tree: ctx.workerTree ?? null, label: ctx.workerLabel ?? null, handoff: !!ctx.workerHandoff, seat: ctx.workerSeat };
  },
  // Merge or Discard removed the board's worktree: its worker session (`key`) and briefing are forgotten.
  forgetWorkerSession(ctx, key) {
    const ws = ctx.sessions?.get(key);
    if (ws) for (const k of Object.keys(ws)) delete ws[k];
    ctx.workerBriefed = false;
    ctx.workerTree = null;
    ctx.workerLabel = null;
    if (ctx.workerDir) ctx.workerDir.path = null;
  },
  // Settles when the tasks `owner` has in flight now have finished.
  ownerTasksFinished: (ctx, owner) => Promise.all(allTasks(shopOf(ctx)).filter((t) => t.owner === owner && t.finished).map((t) => t.finished)).then(() => {}),
  // The texts of `owner`'s queued tasks waiting behind another origin's unresolved edits.
  queuedBehindHold: (ctx, owner) => lanesOf(shopOf(ctx)).flatMap((l) =>
    l.blockedBy ? l.tasks.filter((t) => t.owner === owner && l.blockedBy.owner !== t.owner).map((t) => t.text) : []),
  // Copies of the Worker tab's entries with this origin label (or owner).
  workerLog: (ctx, { origin, owner } = {}) =>
    taskCopies(shopOf(ctx).log.filter((m) => (origin === undefined || m.origin === origin) && (owner === undefined || m.owner === owner))),
  // Saved Worker tab entries of `origin` come back, unless the tab still has some.
  restoreWorkerLog(ctx, origin, entries) {
    const log = shopOf(ctx).log;
    if (!entries.length || log.some((m) => m.origin === origin)) return;
    log.push(...entries.map((m) => ({ ...m, owner: origin })));
  },
  // A context built beside the others (Close's or a scheduled run's) shows the shared Worker tab.
  shareWorkerTab(ctx) { ctx.screen.worker = shopOf(ctx).log; },
  // Runs `fn` while no worker task can start: refused ({ busy: true }) while board `name`'s lane
  // has work or another confirmation runs. The pump resumes afterwards, also when `fn` throws.
  async withPumpPaused(ctx, name, fn) {
    const shop = shopOf(ctx), lane = laneState(shop, name);
    if (lane.running || lane.tasks.length || lane.pumping || shop.confirming) return { busy: true };
    shop.confirming = true;
    try { return { busy: false, value: await fn() }; }
    finally { shop.confirming = false; pump(shop).catch((err) => note(ctx, `✗ ${err.message}`, true)); }
  },
};

return { newShop, shopOf, laneState, workerLane, lanesOf, runningTasks, queuedTasks, visibleWorker,
  toShop, workNote, workerHold, PARALLEL_WORKERS, recoverWorkerOwner, leftovers, pump, dropTask, stopWorker,
  AUTO_DEV_CYCLES, AUTO_DEV_REPORT, AUTO_DEV_FAILURE, AUTO_DEV_MERGE, autoDevTask, pausedTask, summaryInstruction,
  summaryOutcome, summarySteps, summaryHasNextStep, checkSummary, autoDevOffer, autoDevView,
  startAutoDev, autoDevInput, autoDevRoundOutcome, pauseAutoDev, finishAutoDev, autoDevReport, autoDevFailure, autoDevMerge, decide, workNotice,
  retryWork, BRAINSTORM_NO_WORK, sendWorkbenchInstruction, queueWork,
  hasWorkerTask, isOngoing, waitingState, waitingAttention, laneActionsWorkshop, boardsWorkshop };
}
