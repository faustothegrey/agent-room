// Board lifecycle and checkpoint persistence, bound to the current room code on Reload.
import * as defaultInstructions from './instructions.mjs';
import * as defaultQueue from './queue.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';

const version = new URL(import.meta.url).search;
const { createBoardConversions } = await import(`./board-conversions.mjs${version}`);
const { createBoardRollbacks } = await import(`./board-rollbacks.mjs${version}`);
const { createBoardClose } = await import(`./board-close.mjs${version}`);
const { createBoardContinuedFrom } = await import(`./board-continued-from.mjs${version}`);
const { createBoardReturns } = await import(`./board-returns.mjs${version}`);
const { detectBoardLanguage, detectMessageLanguage } = await import(`./screen-events.mjs${version}`);

// Room file (room.md) constants and front-matter field reader, shared with lanes.mjs (via versioned import).
export const ROOM_FILE = 'room.md';
// One field of room.md's front matter as text (matching outer quotes removed), or null. With
// nextLine, an empty value is read from the next line (such as an indented `type:` value), as
// readRoomType always did. With allowEmpty, a present key with an empty value returns '' rather
// than null so callers can distinguish an omitted field from an explicit empty one.
export function readRoomField(dir, key, { nextLine = false, allowEmpty = false } = {}) {
  if (!dir) return null;
  let text;
  try { text = readFileSync(join(dir, ROOM_FILE), 'utf8'); } catch { return null; }
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fm) return null;
  const pattern = allowEmpty ? `^${key}:[ \\t]*([^\\r\\n]*?)[ \\t]*\\r?$` : `^${key}:${nextLine ? '\\s*' : '[ \\t]*'}(.+?)\\s*$`;
  const match = new RegExp(pattern, 'm').exec(fm[1]);
  if (!match) return null;
  return match[1].replace(/^(['"])(.*)\1$/, '$2').trim();
}

// Boards' own room-wide state, shared by every context open in the folder (by reference, so it
// survives Reload): the boards closing (Close waiting or writing), rollbacks requested, each board's
// worker task records (Work in flight), and the count of contexts opened beside. `seed` adopts a
// room's earlier state (ui.mjs passes what older code kept in the workshop).
export function newBoardsRoom(seed = {}) {
  return { closing: seed.closing ?? new Map(), rollbacks: seed.rollbacks ?? new Map(), work: seed.work ?? new Map(), contexts: seed.contexts ?? 0, trailCache: seed.trailCache ?? new Map() };
}

export function createBoards({
  boardKinds, checkpointsStore, workerFacts, queueModule = defaultQueue,
  day, hhmm, pad, clock, slug, SCHEDULE_TIME_RE, readSchedule, siblings, multi, fresh, ownerOf, originLabel,
  baseKey, roomPath, roomDefaults, parseSpec, specFor, load, wire, note, out, red, dim, bold, log,
  toScreen, showHeader, runRound, refreshWorker, laneOf, boardsWorkshop,
  plural, cleanupMergedOnClose, pushMergedOnClose = null, refreshQuota, pushReplica,
  startThinking, stopThinking, setScreenThinking, when, describe, writeSchedule,
  broadcastSchedule, pageOf, modelLabel, currentSettings, saveClosed,
  initializeBoardStarts = null, prepareBoardStartsDeletion = null,
  formatTrail = null, postWorkbenchMessage = null, reportedWorkerTests = null,
  hasPendingInput = null, checkReturnQuota = null, checkReturnLapQuota = null,
  waitForCloseLock = null, inspectReturnCatchUp = null, catchUpWithBranch = null,
}) {
// This folder's Boards state (see newBoardsRoom): the context's own, a sibling's, or a new one.
function boardsRoomOf(ctx) {
  return ctx.boardsRoom ??= siblings(ctx).find((c) => c !== ctx && c.boardsRoom)?.boardsRoom ?? newBoardsRoom();
}
const isClosing = (ctx, name) => boardsRoomOf(ctx).closing.has(name);
const SECTIONS = ['archive', 'deferred'];
const DATED = /^\d{4}-\d{2}-\d{2}-/;

// A brainstorm is a folder in <root>/brainstorms/ (or brainstorms/archive/, brainstorms/deferred/),
// named as a discussion is (never the name of one in discussions/, archive/ or deferred/, nor the
// other way round), holding transcripts/ and, if agents draw, drawings/. Its checkpoint key is
// "brainstorms/<name>" in every section (a discussion's is its name). Turn into a discussion moves
// an active brainstorm to discussions/.
const BRAINSTORMS = 'brainstorms';
const FROM_BRAINSTORM_MARKER = '.from-brainstorm';
// The Porch: the room's one permanent board, in <root>/porch/ (PORCH is also its ref and checkpoint
// key). Its state is a brainstorm's plus `porch: true`, so it shares a brainstorm's paths (no worker,
// own checkpoint form); what differs is here and in openPorch. Its map is created once, never overwritten.
const PORCH_MAP = 'map.md';
const PORCH_TITLE = 'The Porch';
const PORCH_MAP_TEMPLATE = `# The Porch

## About the User

## How the ideas connect

## Open questions

## Sparks

## Older

## Not an interest
`;
const CONTINUED_FROM_MARKER = '.continued-from';
const {
  WORKBENCH_MARKER, RESEARCH_MARKER, ANALYSIS_MARKER, PORCH,
  normalizeRoomType, boardKindFromState, rulebookForKind, hasWorker, canCreateKind, canConvert,
  isDefaultEmptyBoard, canCancelSingle, canMoveBoard,
} = boardKinds;
const isDirectoryPath = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
function cachedBoardBreadcrumbs(ctx, dir) {
  if (!dir) return { earlier: [], later: [] };
  const room = boardsRoomOf(ctx);
  if (!room.trailCache) room.trailCache = new Map();
  if (room.trailCache.has(dir)) return room.trailCache.get(dir);
  const result = boardBreadcrumbs(ctx.cwd, dir);
  room.trailCache.set(dir, result);
  return result;
}
function invalidateTrails(ctx) {
  const room = boardsRoomOf(ctx);
  if (room.trailCache) room.trailCache.clear();
  else room.trailCache = new Map();
  for (const c of siblings(ctx)) {
    if (c.stopped || !c.screen?.peek?.path || !c.docs?.resetEvent) continue;
    const peekDir = join(c.cwd, c.screen.peek.path);
    const trail = formatTrail ? formatTrail(c, peekDir) : null;
    c.screen.peek = { ...c.screen.peek, trail };
    toScreen(c, c.docs.resetEvent(c.screen));
  }
}
const {
  resolveSourceBoard,
  earliestTranscriptName,
  hasRecordedTranscriptTurn,
  formatContinuedFrom,
  readContinuedFrom,
  resolveContinuedFrom,
  formatSourceContinuation,
  parseBreadcrumbs,
  readBreadcrumbs,
  boardBreadcrumbs,
  formatChangedLater,
} = createBoardContinuedFrom({
  SECTIONS,
  DATED,
  BRAINSTORMS,
  FROM_BRAINSTORM_MARKER,
  CONTINUED_FROM_MARKER,
  PORCH,
  isPorchRef: boardKinds.isPorchRef,
  boardKindAt,
  readCheckpointSummary: (root, key) =>
    checkpointsStore?.readCheckpoint ? checkpointSummary(checkpointsStore.readCheckpoint(root, key)) : null,
});

function queueDeleteRefusal(root, targetDir, name) {
  const queueDir = join(root, queueModule.QUEUE_REL_DIR);
  if (!isDirectoryPath(queueDir)) return null;
  let entries;
  try { entries = readdirSync(queueDir, { withFileTypes: true }); } catch { return null; }
  const blockers = [];
  for (const entry of entries) {
    const check = queueModule.checkQueuedBoardFile(queueDir, entry.name);
    if (!check.eligible) continue;
    let parsed;
    try {
      parsed = queueModule.parseQueuedBoardMarkdown(readFileSync(check.path, 'utf8'), { id: entry.name, boardKinds });
    } catch { continue; }
    if (!parsed.from) continue;
    const res = resolveSourceBoard(root, parsed.from);
    if (res.status === 'found' && res.dir === targetDir) {
      blockers.push({ title: parsed.title, ambiguous: false });
    } else if (res.status === 'ambiguous' && res.candidates.some((c) => c.dir === targetDir)) {
      blockers.push({ title: parsed.title, ambiguous: true });
    }
  }
  if (!blockers.length) return null;
  const names = blockers.map((b) => `"${b.title}"`).join(', ');
  const pluralBoard = blockers.length === 1 ? 'queued board' : 'queued boards';
  const pluralThem = blockers.length === 1 ? 'it' : 'them';
  const anyAmbiguous = blockers.some((b) => b.ambiguous);
  const allAmbiguous = blockers.every((b) => b.ambiguous);
  if (allAmbiguous) {
    return `✗ ${name} matches an ambiguous source reference in ${pluralBoard} (${names}; multiple boards match the queued \`from:\` path): start or drop ${pluralThem} first, or archive ${name} instead. Nothing was deleted.`;
  }
  if (anyAmbiguous) {
    return `✗ ${name} is linked by ${pluralBoard} in the queue (${names}, including an ambiguous \`from:\` reference matching multiple boards): start or drop ${pluralThem} first, or archive ${name} instead. Nothing was deleted.`;
  }
  return `✗ ${name} is linked by ${pluralBoard} in the queue (${names}): start or drop ${pluralThem} first, or archive ${name} instead. Nothing was deleted.`;
}
const isWorkbenchDir = (dir) => !!dir && existsSync(join(dir, WORKBENCH_MARKER));
function isWorkbenchName(ctx, name) {
  if (!name || !DATED.test(name)) return false;
  const parent = join(ctx.cwd, 'discussions');
  return [parent, ...SECTIONS.map((s) => join(parent, s))].some((dir) => isWorkbenchDir(join(dir, name)));
}
function markedBoardNames(ctx, match) {
  const parent = join(ctx.cwd, 'discussions');
  if (!existsSync(parent)) return [];
  const names = [];
  for (const dir of [parent, ...SECTIONS.map((s) => join(parent, s))]) {
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && DATED.test(e.name) && match(join(dir, e.name))) names.push(e.name);
    }
  }
  return names;
}
const workbenchNames = (ctx) => markedBoardNames(ctx, isWorkbenchDir);
const isResearchDir = (dir) => !!dir && existsSync(join(dir, RESEARCH_MARKER));
const isAnalysisDir = (dir) => !!dir && existsSync(join(dir, ANALYSIS_MARKER));
function boardKindAt(dir, root = 'discussions') {
  if (root === BRAINSTORMS) return 'brainstorm';
  if (isWorkbenchDir(dir)) return 'workbench';
  if (isResearchDir(dir)) return 'research';
  if (isAnalysisDir(dir)) return 'analysis';
  return 'sprint';
}
function listedBoards(ctx) {
  const rows = [];
  for (const root of ['discussions', BRAINSTORMS]) {
    const parent = join(ctx.cwd, root);
    if (!existsSync(parent)) continue;
    for (const section of [null, ...SECTIONS]) {
      const dir = section ? join(parent, section) : parent;
      if (!existsSync(dir)) continue;
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (!e.isDirectory() || !DATED.test(e.name)) continue;
        const full = join(dir, e.name);
        const path = section ? `${root}/${section}/${e.name}` : `${root}/${e.name}`;
        const kind = boardKindAt(full, root);
        rows.push({ path, name: e.name, kind, archived: !!section, section });
      }
    }
  }
  return rows;
}
const APP_ROOM_TEMPLATE = `---
type: app
---

Describe what this room is about and any conventions agents should follow.

## Folders

Describe the folder structure of this room (for example where source code, documentation, or assets live).
`;
const DATA_ANALYSIS_ROOM_TEMPLATE = `---
type: data-analysis
---

Describe what this data-analysis room covers and any conventions agents should follow.

## Folders

Describe the folder structure of this room (for example where source documents, data, or reports live).
`;
const hasRoomFile = (dir) => !!dir && existsSync(join(dir, ROOM_FILE));
const hasBoardDirs = (dir) => !!dir && (isDirectoryPath(join(dir, 'discussions')) || isDirectoryPath(join(dir, BRAINSTORMS)));
const readRoomType = (dir) => normalizeRoomType(readRoomField(dir, 'type', { nextLine: true }));
// The command that starts the room's local app, shown in Preview for the User to copy (never run).
const readPreviewCommand = (dir) => readRoomField(dir, 'previewCommand') || null;
const isDataAnalysisRoom = (dir) => readRoomType(dir) === 'data-analysis';
function writeRoomFile(dir, type = 'app') {
  const file = join(dir, ROOM_FILE);
  const content = type === 'data-analysis' ? DATA_ANALYSIS_ROOM_TEMPLATE : APP_ROOM_TEMPLATE;
  try {
    writeFileSync(file, content, { flag: 'wx' });
    return { created: true };
  } catch (err) {
    if (err?.code === 'EEXIST') return { created: false };
    throw err;
  }
}
// A research board's kind, chosen once when it is created and saved in its .research marker as
// words after "research" ("research deep theoretical"). A marker without them (every board made
// before kinds, and a brainstorm turned into research) is Feasibility: { deep: false, theoretical: false }.
function readResearchKind(dir) {
  let words = [];
  try { words = readFileSync(join(dir, RESEARCH_MARKER), 'utf8').split(/\s+/); } catch {}
  return { deep: words.includes('deep'), theoretical: words.includes('theoretical') };
}
const researchMarker = (kind) => ['research', ...(kind?.deep ? ['deep'] : []), ...(kind?.theoretical ? ['theoretical'] : [])].join(' ') + '\n';
// Before a round or summary: the kind of the research board in use, read from its marker, so the
// lap cap and the agents' intro follow the saved board. A board not created yet keeps the choice
// sent with its first message (set by chooseResearchKind).
function syncResearchKind(ctx) {
  if (!ctx.state.research) delete ctx.state.researchKind;
  else if (ctx.board?.dir && isResearchDir(ctx.board.dir)) ctx.state.researchKind = readResearchKind(ctx.board.dir);
}
// The Deep / Theoretical choice sent with a new research board's first message: taken only while
// the board is not created yet (the kind can't change afterwards).
function chooseResearchKind(ctx, kind) {
  if (!ctx.state.research || ctx.board || !kind || typeof kind !== 'object') return;
  ctx.state.researchKind = { deep: kind.deep === true, theoretical: kind.theoretical === true };
}
const researchNames = (ctx) => markedBoardNames(ctx, isResearchDir);
const analysisNames = (ctx) => markedBoardNames(ctx, (dir) => !isResearchDir(dir) && isAnalysisDir(dir));
// Lap data belongs to the board, so it survives fresh sessions, close, and archive moves.
const RESEARCH_STATS = '.research-stats.json';
function readResearchStats(dir) {
  try {
    const data = JSON.parse(readFileSync(join(dir, RESEARCH_STATS), 'utf8'));
    return { laps: Number.isSafeInteger(data.laps) && data.laps >= 0 ? data.laps : 0,
      lastRun: typeof data.lastRun === 'string' ? data.lastRun : null, priorUnknown: !!data.priorUnknown };
  } catch {
    const transcripts = join(dir, 'transcripts');
    return { laps: 0, lastRun: null, priorUnknown: existsSync(transcripts) && readdirSync(transcripts).some((name) => name.endsWith('.md')) };
  }
}
function recordResearchLap(ctx, lap) {
  const dir = ctx.board.dir, file = join(dir, RESEARCH_STATS), stats = readResearchStats(dir);
  if (!existsSync(file) && !ctx.board.continued) stats.priorUnknown = false;
  stats.laps++;
  if (lap === 0) stats.lastRun = new Date().toISOString();
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(stats) + '\n');
    renameSync(temp, file);
  } catch (err) {
    note(ctx, `✗ Couldn't save research lap count: ${err.message}`, true);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
  showHeader(ctx);
}
function researchStats(ctx, now = new Date()) {
  const parent = join(ctx.cwd, 'discussions'), result = {};
  const tasks = readSchedule(ctx).tasks;
  for (const section of [null, ...SECTIONS]) {
    const dir = section ? join(parent, section) : parent;
    if (!existsSync(dir)) continue;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || !DATED.test(e.name) || !isResearchDir(join(dir, e.name))) continue;
      const stats = readResearchStats(join(dir, e.name));
      const next = tasks.filter((t) => t.kind === 'recurring' && t.board === e.name && t.enabled && SCHEDULE_TIME_RE.test(t.time))
        .map((t) => {
          const [hours, minutes] = t.time.split(':').map(Number);
          const candidate = new Date(now); candidate.setHours(hours, minutes, 0, 0);
          const trigger = `${day(candidate)} ${t.time}`;
          if (candidate.getTime() + 60_000 <= now.getTime() || (candidate <= now && t.lastTriggerKey === trigger)) candidate.setDate(candidate.getDate() + 1);
          return candidate;
        }).sort((a, b) => a - b)[0];
      const kind = readResearchKind(join(dir, e.name));
      result[e.name] = { ...stats, nextRun: next?.toISOString() ?? null, ...(kind.deep && { deep: true }), ...(kind.theoretical && { theoretical: true }) };
    }
  }
  return result;
}
const brainstormRef = (ref) => /^brainstorms\/([^/\\]+)$/.exec(ref ?? '')?.[1] ?? null;
function brainstormDirRef(parent, ref) {
  if (!ref?.startsWith(`${BRAINSTORMS}/`)) return null;
  const d = boardRef(parent, ref.slice(BRAINSTORMS.length + 1));
  return d ? { ...d, key: `${BRAINSTORMS}/${d.name}` } : null;
}
const isBrainstorm = (c, name) => !!c.state?.brainstorm && c.board?.name === name;
const isBoard = (c, name) => !c.state?.brainstorm && c.board?.name === name;
// Its folder under the root ("discussions/<name>", "brainstorms/<name>" or "porch"), its checkpoint key and
// its ref in commands, once it has a name; null before.
const folderOf = (ctx) => (!ctx.board ? null : ctx.state?.porch ? PORCH : `${ctx.state?.brainstorm ? BRAINSTORMS : 'discussions'}/${ctx.board.name}`);
const keyOf = (ctx) => (ctx.state?.porch ? PORCH : ctx.state?.brainstorm ? `${BRAINSTORMS}/${ctx.board.name}` : ctx.board.name);
// Where a new discussion's or brainstorm's name must also be free: the other kind's folders.
const takenElsewhere = (cwd, brainstorm) => {
  const other = join(cwd, brainstorm ? 'discussions' : BRAINSTORMS);
  return [other, ...SECTIONS.map((s) => join(other, s))];
};

// A discussion named by the User or the page: "<date>-<title>" (active) or "archive/<date>-<title>" /
// "deferred/<date>-<title>". Resolves to { section: null | 'archive' | 'deferred', name } or null.
function boardRef(parent, ref) {
  const parts = ref.split('/');
  const [section, name] = parts.length === 2 ? parts : [null, parts[0]];
  if (parts.length > 2 || (section && !SECTIONS.includes(section)) || !DATED.test(name ?? '') || /[\\]/.test(name)) return null;
  return existsSync(join(parent, section ?? '', name)) ? { section, name } : null;
}

// /move <discussion|brainstorms/...> active|archive|deferred: the whole folder moves (documents and transcripts).
// Not the discussion this session is using (its transcript is open there), and never an open brainstorm.
async function moveBoard(ctx, ref, to, { rollbackConfirmed = false } = {}) {
  if (ref?.startsWith(`${BRAINSTORMS}/`)) return moveBrainstorm(ctx, ref, to);
  const parent = join(ctx.cwd, 'discussions');
  const d = boardRef(parent, ref ?? '');
  if (!d) return note(ctx, `✗ No board "${ref}" in ${parent}.`, true), null;
  if (isClosing(ctx, d.name)) return note(ctx, `✗ ${d.name} is closing.`, true), null;
  const target = to === 'active' ? null : to;
  if (to !== 'active' && !SECTIONS.includes(to)) return note(ctx, '✗ Move it to active, archive or deferred.', true), null;
  if (d.section === target) return { name: d.name }; // already there
  const from = join(parent, d.section ?? '', d.name);
  const kind = boardKindAt(from, 'discussions');
  const closed = closedBoards(ctx).includes(d.name);
  const closedCheck = canMoveBoard({ kind, to, closed, current: false, open: false });
  if (!closedCheck.allowed && closedCheck.code === 'not-closed')
    return note(ctx, `✗ ${d.name} must be closed before it can be moved to ${target}/.`, true), null;
  await boardsWorkshop.recoverWorkerOwner(ctx);
  const currentCheck = canMoveBoard({ kind, to, closed, current: ctx.board?.dir === from, open: false });
  if (!currentCheck.allowed && currentCheck.code === 'current')
    return note(ctx, `✗ ${d.name} is the board in use in this room: it can't move now.`, true), null;
  if (target === 'archive' && boardsRoomOf(ctx).rollbacks.has(d.name) && !rollbackConfirmed)
    return note(ctx, '✗ Review the rollback report and use its explicit archive confirmation; the sprint has not been archived.', true), null;
  if (target === 'deferred') {
    let unmerged;
    try { unmerged = await workerFacts.unmergedCommits(ctx, d.name); }
    catch (err) { return note(ctx, `✗ Can't check unmerged commits: ${err.message}`, true), null; }
    if (unmerged.length) {
      const { branch, commits } = unmerged[0];
      return note(ctx, `✗ ${d.name} can't be deferred: commits on ${branch} are not merged into main: ${commits.join(', ')}.`, true), null;
    }
  }
  if (boardsWorkshop.isWriting(ctx, from)) return note(ctx, `✗ A worker task is still writing to ${d.name}; try again when it finishes.`, true), null;
  // Open in another context of this folder: it can move between its rounds, unless it holds worker edits.
  const open = siblings(ctx).find((c) => c !== ctx && c.board?.dir === from);
  if (open && boardsWorkshop.workerHold(open)) return note(ctx, `✗ ${d.name} can't move: ${boardsWorkshop.workerHold(open)}.`, true), null;
  if (!open && boardsWorkshop.isHeldBy(ctx, d.name)) return note(ctx, `✗ ${d.name} can't move: its worker edits are unresolved.`, true), null;
  if (open?.busy) return note(ctx, `✗ ${d.name} is in the middle of a round; try again when it ends.`, true), null;
  const dest = join(parent, target ?? '', d.name);
  if (existsSync(dest)) return note(ctx, `✗ There is already a sprint ${d.name} in ${target ?? 'discussions'}/.`, true), null;
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(from, dest);
  if (open) {
    // Its session follows: its folder and transcript paths, and its agents are told.
    open.board.dir = dest;
    if (open.logPath?.startsWith(from + sep)) open.logPath = dest + open.logPath.slice(from.length);
    const moved = { speaker: 'agent-room', text: `This sprint's folder moved to ${dest}: use that path from now on.` };
    open.state.transcript.push(moved);
    log(open, `**${moved.speaker}**\n\n${moved.text}\n\n`);
    toScreen(open, { type: 'message', message: open.docs.messageView(moved) });
    showHeader(open);
  }
  const rel = (section) => ['discussions', ...(section ? [section] : []), d.name].join('/');
  const fromRel = rel(d.section), toRel = rel(target);
  // A page showing a file in it or peeking at it follows the move.
  for (const c of siblings(ctx)) {
    if (!c.screen) continue;
    if (c.screen.doc?.startsWith(fromRel + '/')) {
      c.screen.doc = toRel + c.screen.doc.slice(fromRel.length);
      toScreen(c, { type: 'doc', file: c.screen.doc });
    }
    if (c.screen.peek?.path === fromRel) {
      c.screen.peek = {
        ...c.screen.peek,
        ref: target ? `${target}/${d.name}` : d.name,
        path: toRel,
        doc: c.screen.peek.doc?.startsWith(fromRel + '/') ? toRel + c.screen.peek.doc.slice(fromRel.length) : c.screen.peek.doc,
      };
    }
    toScreen(c, { type: 'moved', from: fromRel, to: toRel });
  }
  invalidateTrails(ctx);
  if (!open) showHeader(ctx);
  else showHeader(open);
  log(ctx, `_(moved the sprint ${d.name} to ${target ?? 'active'})_\n\n`);
  note(ctx, `Moved the sprint ${d.name} to ${target ? `${target}/` : 'the active sprints'}.`);
  return { name: d.name };
}

// /move brainstorms/<name>|brainstorms/archive/<name>|brainstorms/deferred/<name> active|archive|deferred:
// moves the whole brainstorm folder. Refuses while open or on screen, and never overwrites an existing folder.
// The checkpoint stays under its key "brainstorms/<name>".
function moveBrainstorm(ctx, ref, to) {
  const parent = join(ctx.cwd, BRAINSTORMS);
  const b = brainstormDirRef(parent, ref ?? '');
  if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${parent}.`, true), null;
  const target = to === 'active' ? null : to;
  if (to !== 'active' && !SECTIONS.includes(to)) return note(ctx, '✗ Move it to active, archive or deferred.', true), null;
  if (b.section === target) return { name: b.name };
  const from = join(parent, b.section ?? '', b.name);
  const isCurrent = ctx.board?.dir === from;
  const isOpen = siblings(ctx).some((c) => !c.stopped && (c.board?.dir === from || isBrainstorm(c, b.name)));
  const moveCheck = canMoveBoard({ kind: 'brainstorm', to, closed: !isCurrent && !isOpen, current: isCurrent, open: isOpen });
  if (!moveCheck.allowed)
    return note(ctx, `✗ ${b.name} is open: close it before moving it.`, true), null;
  const dest = join(parent, target ?? '', b.name);
  if (existsSync(dest)) return note(ctx, `✗ There is already a brainstorm ${b.name} in ${target ?? BRAINSTORMS}/.`, true), null;
  mkdirSync(dirname(dest), { recursive: true });
  renameSync(from, dest);
  const rel = (section) => [BRAINSTORMS, ...(section ? [section] : []), b.name].join('/');
  const fromRel = rel(b.section), toRel = rel(target);
  for (const c of siblings(ctx)) {
    if (!c.screen) continue;
    if (c.screen.doc?.startsWith(fromRel + '/')) {
      c.screen.doc = toRel + c.screen.doc.slice(fromRel.length);
      toScreen(c, { type: 'doc', file: c.screen.doc });
    }
    if (c.screen.peek?.path === fromRel) {
      c.screen.peek = {
        ...c.screen.peek,
        ref: toRel,
        path: toRel,
        doc: c.screen.peek.doc?.startsWith(fromRel + '/') ? toRel + c.screen.peek.doc.slice(fromRel.length) : c.screen.peek.doc,
      };
    }
    toScreen(c, { type: 'moved', from: fromRel, to: toRel });
  }
  invalidateTrails(ctx);
  showHeader(ctx);
  log(ctx, `_(moved the brainstorm ${b.name} to ${target ?? 'active'})_\n\n`);
  note(ctx, `Moved the brainstorm ${b.name} to ${target ? `${target}/` : 'the active brainstorms'}.`);
  return { name: b.name };
}

// Creates the folder (and discussions/ if needed) and returns its name. mkdir itself is the check
// that the name is free, so two rooms naming a discussion at once can't both get it. `elsewhere`:
// folders whose names it must not take either (a brainstorm's and a discussion's, see takenElsewhere).
function createBoardFolder(parent, title, now = new Date(), elsewhere = []) {
  const base = `${day(now)}-${(title && slug(title)) || hhmm(now)}`;
  mkdirSync(parent, { recursive: true });
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (SECTIONS.some((s) => existsSync(join(parent, s, name)))) continue; // taken by an archived or deferred one
    if (elsewhere.some((dir) => existsSync(join(dir, name)))) continue;
    try { mkdirSync(join(parent, name)); return name; } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}

// The session's transcript, transcripts/session-<date>-<time>.md (-2, -3… if taken), created with
// `text` in it. Returns its path.
function createSessionFile(dir, text, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const path = join(dir, `session-${day(now)}-${hhmm(now)}${n === 1 ? '' : `-${n}`}.md`);
    try { writeFileSync(path, text, { flag: 'wx' }); return path; } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
}

// The first message of the session, before the agents see it: for a new discussion, a title from
// Claude (no tools) and the folder named after it; then the transcript, holding everything said
// so far. Returns false (the message is not sent) if the folder or transcript can't be created.
async function openBoard(ctx, line, stagedFolder, { continuedFrom = null, delegated = false } = {}) {
  const researchKind = ctx.state.researchKind;
  let movedFiles;
  const now = new Date();
  const brainstorm = !!ctx.state.brainstorm, workbench = !!ctx.state.workbench, research = !!ctx.state.research, analysis = !!ctx.state.analysis;
  const porch = !!ctx.state.porch;
  const kind = porch ? 'Porch' : brainstorm ? 'brainstorm' : workbench ? 'workbench' : research ? 'research board' : analysis ? 'analysis board' : 'sprint';
  const kindCap = porch ? PORCH_TITLE : kind[0].toUpperCase() + kind.slice(1);
  const wasBusy = ctx.busy;
  const freshBoard = !ctx.board;
  ctx.busy = true;
  showHeader(ctx);
  try {
    try {
      if (porch) preparePorch(ctx);
      if (!ctx.board) {
        const label = `Claude (choosing the ${kind}'s title)`;
        startThinking(ctx, label);
        setScreenThinking(ctx, label);
        const t0 = Date.now();
        let title = null;
        let how;
        try {
          const got = await ctx.suggestTitle(line, { cwd: tmpdir() });
          title = got.title;
          how = `_(title by Claude, ${Math.round((Date.now() - t0) / 1000)}s${got.usage ? ` · ${ctx.usage.formatUsage(got.usage)}` : ''}: ${title})_\n\n`;
        } catch (err) {
          how = `_(no title, so the folder is named after the date and time: ${err.message})_\n\n`;
        } finally {
          stopThinking(ctx);
          setScreenThinking(ctx, null);
        }
        const parent = join(ctx.cwd, brainstorm ? BRAINSTORMS : 'discussions');
        const name = createBoardFolder(parent, title, now, takenElsewhere(ctx.cwd, brainstorm));
        const dir = join(parent, name);
        if (stagedFolder) {
          const files = join(dir, 'files');
          renameSync(stagedFolder, files);
          movedFiles = files;
        }
        if (workbench) writeFileSync(join(dir, WORKBENCH_MARKER), 'workbench\n');
        if (research) writeFileSync(join(dir, RESEARCH_MARKER), researchMarker(researchKind));
        if (analysis) writeFileSync(join(dir, ANALYSIS_MARKER), 'analysis\n');
        if (continuedFrom) {
          writeFileSync(join(dir, CONTINUED_FROM_MARKER), formatContinuedFrom(continuedFrom));
          invalidateTrails(ctx);
        }
        ctx.board = { name, dir, title: title ?? `${kindCap} — ${when(now)}`, continued: false };
        log(ctx, how);
      }
      const { title, dir } = ctx.board;
      const head = `# ${title} — session of ${when(now)}\n\nRoom: ${describe(ctx.room)} · worker ${ctx.worker.name}\n\nRoot: ${ctx.cwd}\n\n`;
      const logPath = createSessionFile(join(dir, 'transcripts'), head + (ctx.pendingLog ?? ''), now);
      if (freshBoard && !workbench && !porch) initializeBoardStarts?.(ctx, folderOf(ctx), { fresh: true, delegated });
      ctx.logPath = logPath;
      ctx.pendingLog = '';
      ctx.previous = null; // the "← back to …" link lasts until this discussion starts
    } catch (err) {
      if (movedFiles) rmSync(movedFiles, { recursive: true, force: true });
      const dropped = stagedFolder ? ' The files listed below were dropped.' : '';
      note(ctx, `✗ Couldn't create the ${kind}'s folder or transcript: ${err.message}\nYour message was not sent${workbench ? ' to the worker' : ' to the agents'}.${dropped} Here it is, to send again:\n\n${line}\n`, true);
      return false;
    }
    ctx.state.briefing = workbench ? null : briefing(ctx);
    out(ctx, `${kindCap}: ${ctx.board.dir}\nTranscript: ${ctx.logPath}`);
    if (workbench) captureRound(ctx);
    else showHeader(ctx);
    if (porch && !ctx.screen.doc) {
      showPorchMap(ctx);
      toScreen(ctx, { type: 'doc', file: ctx.screen.doc, background: true });
    }
    return true;
  } finally {
    ctx.busy = wasBusy;
    // On failure, publish the restored busy state and any board folder already created.
    if (!ctx.logPath) showHeader(ctx);
  }
}

// Given to each agent with its first prompt.
function briefing(ctx) {
  const { dir, continued } = ctx.board;
  // Start fresh: its checkpoint's latest summary, marked if it wasn't agreed (see startFresh).
  const s = continued ? ctx.freshSummary : null;
  const summary = !s ? '' : `\n\nThe latest summary from the previous session (${s.outcome === 'agreed' ? `agreed, by ${s.by}` : `**not agreed**: the last version, by ${s.by}; treat its points as proposals`}):\n\n${s.text}`;
  const roomContext = hasRoomFile(ctx.cwd) ? ` Read ${join(ctx.cwd, ROOM_FILE)} as context about this room.` : '';
  const sourceContinuation = !continued ? formatSourceContinuation(ctx.cwd, dir, { forWorker: false }) : '';
  const contBlock = sourceContinuation ? `\n\n${sourceContinuation}` : '';
  const changedLaterText = (hasClosingStatement) => {
    if (!continued) return '';
    const text = formatChangedLater(ctx.cwd, dir, { hasClosingStatement, trail: cachedBoardBreadcrumbs(ctx, dir) });
    return text ? `\n\n${text}\n\n` : ' ';
  };
  if (ctx.state.porch) {
    const instr = ctx.instructions ?? defaultInstructions;
    return instr.fill(instr.PORCH_BRIEFING, { dir, root: ctx.cwd }) + roomContext
      + (continued ? ` ${instr.fill(instr.PORCH_CONTINUED, { dir })}` : '');
  }
  if (ctx.state.brainstorm) {
    const rules = `This is a brainstorm, not a sprint. Its folder is ${dir}: write nothing except drawings, in ${join(dir, 'drawings')}/ (and queued boards for the room queue, per citizenship.md). `
      + `You may read the project in the room's root, ${ctx.cwd}.${roomContext}`;
    if (!continued) return rules + contBlock;
    // A fresh start with no summary: its saved transcripts are the record to read first.
    const transcripts = `${join(dir, 'transcripts')}/`;
    const changedLater = changedLaterText(false);
    return `${rules} This session continues the brainstorm from an earlier one.${changedLater}` + (s
      ? `Its earlier sessions' transcripts, in ${transcripts}, are the source: this summary of them may omit details.${summary}`
      : `Before replying, read its earlier sessions' transcripts in ${transcripts}: the transcripts are the source, and a summary of them may omit details.`);
  }
  if (ctx.state.research) {
    if (continued) {
      if (ctx.board.fromBrainstorm) {
        const transcripts = `${join(dir, 'transcripts')}/`;
        return `This research board was turned from a brainstorm. Its folder is ${dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there. `
          + `The room's root, ${ctx.cwd}, holds the work itself.${roomContext} `
          + `Before replying, read its earlier brainstorm transcripts in ${transcripts}`
          + (s ? ` (the transcripts are the source; this summary of them may omit details):${summary}` : '.');
      }
      if (existsSync(join(dir, 'closing-statement.md'))) {
        const text = readFileSync(join(dir, 'closing-statement.md'), 'utf8');
        const changedLater = changedLaterText(true);
        return `This session continues the research board in ${dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there.${roomContext}${changedLater}Start from its closing statement:\n\n${text}${summary}`;
      }
      const changedLater = changedLaterText(false);
      return `This session continues the research board in ${dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there.${roomContext}${changedLater}Read its quest.md, learnings.md and transcripts/ folder.${summary}`;
    }
    const instr = ctx.instructions ?? defaultInstructions;
    return instr.fill(instr.RESEARCH_BRIEFING, { dir, root: ctx.cwd }) + roomContext + contBlock;
  }
  if (ctx.state.analysis) {
    if (continued) {
      if (ctx.board.fromBrainstorm) {
        const transcripts = `${join(dir, 'transcripts')}/`;
        return `This analysis board was turned from a brainstorm. Its folder is ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/. `
          + `The room's root, ${ctx.cwd}, holds the source documents and the shared knowledge base.${roomContext} `
          + `Before replying, read its earlier brainstorm transcripts in ${transcripts}`
          + (s ? ` (the transcripts are the source; this summary of them may omit details):${summary}` : '.');
      }
      if (ctx.board.fromResearch) {
        return `This analysis board was turned from a research board. Its folder is ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/.${roomContext} `
          + `Before replying, read its research notes and earlier transcripts in ${join(dir, 'transcripts')}/${s ? ` (the transcripts are the source; this summary may omit details):${summary}` : '.'}`;
      }
      if (existsSync(join(dir, 'closing-statement.md'))) {
        const text = readFileSync(join(dir, 'closing-statement.md'), 'utf8');
        const changedLater = changedLaterText(true);
        return `This session continues the analysis board in ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/.${roomContext}${changedLater}Start from its closing statement:\n\n${text}${summary}`;
      }
      const changedLater = changedLaterText(false);
      return `This session continues the analysis board in ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/.${roomContext}${changedLater}Read its notes, drawings and transcripts/ folder.${summary}`;
    }
    const instr = ctx.instructions ?? defaultInstructions;
    return instr.fill(instr.ANALYSIS_BRIEFING, { dir, root: ctx.cwd }) + roomContext + contBlock;
  }
  if (continued) {
    if (ctx.board.fromResearch) {
      return `This sprint was turned from a research board. Its folder is ${dir}: create, read and write this sprint's documents there.${roomContext} `
        + `Before replying, read its research notes and earlier transcripts in ${join(dir, 'transcripts')}/${s ? ` (the transcripts are the source; this summary may omit details):${summary}` : '.'}`;
    }
    if (existsSync(join(dir, 'closing-statement.md'))) {
      const text = readFileSync(join(dir, 'closing-statement.md'), 'utf8');
      const changedLater = changedLaterText(true);
      return `This session continues the sprint in ${dir}: create, read and write this sprint's documents (notes, drawings) there.${roomContext}${changedLater}Start from its closing statement:\n\n${text}${summary}`;
    }
    const changedLater = changedLaterText(false);
    return `This session continues the sprint in ${dir}: create, read and write this sprint's documents (notes, drawings) there.${roomContext}${changedLater}Start from its handoff `
      + '(see "Where to start reading" in your rulebook); you can also read its notes and its transcripts/ folder.' + summary;
  }
  const instr = ctx.instructions ?? defaultInstructions;
  return instr.fill(instr.BRIEFING, { dir, root: ctx.cwd }) + roomContext + contBlock;
}

// ── Checkpoints ───────────────────────────────────────────────────────
// Every discussion saves itself, on this machine: after each round (with or without its summary) and
// each /summary, after each worker task, when its session ends and when its room stops. A
// checkpoint holds what Resume needs to continue it: the provider session IDs of its agents and its
// worker, its chat and unread positions, its transcript path and the shown document. Its
// discussion part is the copy taken at the end of the latest round (ctx.lastRound), when it is
// consistent; its worker part is current. Start fresh leaves a small one instead (fresh: true),
// holding only the summary its fresh session is briefed with, until that session's first round.
// Local checkpoint and closed-board storage lives in src/checkpoints.mjs (takes plain room root).
const checkpointDirectory = (ctx) => checkpointsStore.checkpointDirectory(ctx.cwd);
const checkpointFile = (ctx, name) => checkpointsStore.checkpointFile(ctx.cwd, name);
const closedDirectory = (ctx) => checkpointsStore.closedDirectory(ctx.cwd);
const closedFile = (ctx, name) => checkpointsStore.closedFile(ctx.cwd, name);
const closedEntries = (ctx) => checkpointsStore.closedEntries(ctx.cwd);
const closedBoards = (ctx) => checkpointsStore.closedBoards(ctx.cwd);
const setClosed = (ctx, name, closed, snapshot = null) => checkpointsStore.setClosed(ctx.cwd, name, closed, snapshot);
const readMerged = (ctx, name) => checkpointsStore.readMerged(ctx.cwd, name);
const writeMerged = (ctx, name, merges) => checkpointsStore.writeMerged(ctx.cwd, name, merges);
const recordMerged = (ctx, name, entry) => checkpointsStore.recordMerged(ctx.cwd, name, entry);
const clearMerged = (ctx, name) => checkpointsStore.clearMerged(ctx.cwd, name);
const checkpoints = (ctx) => checkpointsStore.checkpoints(ctx.cwd);
const writeCheckpoint = (ctx, name, data) => checkpointsStore.writeCheckpoint(ctx.cwd, name, data);
function readCheckpoint(ctx, name) {
  return checkpointsStore.readCheckpoint(ctx.cwd, name);
}
const logSize = (ctx) => { try { return statSync(ctx.logPath).size; } catch { return undefined; } };
// A started discussion or brainstorm, with its agents' and worker's specs (a room built by hand,
// without them, couldn't be resumed).
const saveable = (ctx) => !!ctx.board && !!ctx.logPath && !!ctx.agentSpecs && !!ctx.workerSpec;
// At the end of a round, and of /summary: the discussion part, copied, then saved.
function captureRound(ctx, { rethrow = false } = {}) {
  if (ctx.mapEdits && !ctx.busy) repeatMapEdits(ctx);
  if (!saveable(ctx)) {
    if (ctx.porchFresh && !ctx.logPath) savePorchFresh(ctx);
    showHeader(ctx);
    return;
  }
  ctx.logBytes = logSize(ctx);
  const agents = new Set(ctx.room.agents.map((a) => a.name));
  ctx.lastRound = JSON.parse(JSON.stringify({
    sessions: [...ctx.sessions].filter(([key]) => agents.has(key)),
    state: { ...ctx.state, seen: [...ctx.state.seen] }, totals: ctx.totals ?? {}, doc: ctx.screen.doc ?? null,
  }));
  saveCheckpoint(ctx, { rethrow });
  showHeader(ctx);
}
// The latest round's copy and the worker's current session and briefing. Nothing before the first
// round of this session (or a Resume): until then the previous checkpoint stands. A brainstorm's has
// no worker part (it sends no work): brainstorm: true, under its key brainstorms/<name>.
function saveCheckpoint(ctx, { rethrow = false } = {}) {
  const d = ctx.board, r = ctx.lastRound;
  if (!r || !saveable(ctx)) return;
  const worker = `worker:${parseSpec(ctx.workerSpec, true).name}`;
  // The transcript's size goes with the chat: not while a round is writing lines the chat lacks.
  if (!ctx.busy || ctx.logBytes === undefined) ctx.logBytes = logSize(ctx);
  const base = { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(), discussion: d, agentSpecs: ctx.agentSpecs };
  const rest = { state: r.state, logPath: ctx.logPath, totals: r.totals, doc: r.doc, logBytes: ctx.logBytes };
  try {
    writeCheckpoint(ctx, keyOf(ctx), ctx.state.brainstorm ? { ...base, brainstorm: true, ...(ctx.state.porch && { porch: true, mapBefore: ctx.mapBefore }), sessions: r.sessions, ...rest } : {
      ...base, ...(ctx.state.workbench && { workbench: true }), ...(ctx.state.research && { research: true }), ...(ctx.state.analysis && { analysis: true }), workerSpec: ctx.workerSpec,
      sessions: [...r.sessions, [worker, ctx.sessions.get(worker) ?? {}]], ...rest,
      worker: boardsWorkshop.workerLog(ctx, { origin: originLabel(ctx) }),
      ...savedWorkerProgress(boardsWorkshop.workerProgress(ctx)),
      work: workOf(ctx, d.name),
    });
    ctx.checkpointError = null;
    onCheckpointSaved(ctx);
  } catch (err) {
    if (rethrow) throw err;
    if (ctx.checkpointError !== err.message) note(ctx, `✗ Couldn't save this ${boardWord(d.name, ctx.state.brainstorm)}'s checkpoint: ${err.message}. ${ctx.state.brainstorm ? 'Resume' : 'Continue'} would continue from an earlier one.`, true);
    ctx.checkpointError = err.message;
  }
}
// ── Work in flight (part of each checkpoint) ──
// The worker tasks a discussion queued, the one running, and those a stop or crash cut off, by
// discussion name, in Boards' room-wide state (newBoardsRoom), so a task keeps its own discussion's
// record even if its context moves on. Saved in that discussion's checkpoint at each change.
// A task is recorded when queued, and as running in runWork's first step, before anything else.
// Resume and Restart report what was interrupted or never started (reportWork).
const workOf = (ctx, name) => {
  const work = boardsRoomOf(ctx).work;
  if (!work.has(name)) work.set(name, { queued: [], running: null, interrupted: [], notStarted: [] });
  return work.get(name);
};
function cleanWork(w) {
  const list = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r.task === 'string') : []);
  return { queued: list(w?.queued), running: w?.running && typeof w.running.task === 'string' ? w.running : null,
    interrupted: list(w?.interrupted), notStarted: list(w?.notStarted) };
}
// Saves a discussion's work record: through its open context when it has a round to save with,
// otherwise into its checkpoint file as it is (a closed or not yet started discussion). A named
// discussion with no checkpoint yet (before its first message, after Resume without one) gets a
// small one, as Start fresh leaves: it starts from the handoff, and holds only this record.
// Brainstorms have no name, so their tasks are never recorded.
function persistWork(ctx, name, { strict = false } = {}) {
  const w = workOf(ctx, name);
  const owner = siblings(ctx).find((c) => isBoard(c, name) && c.lastRound && saveable(c));
  if (owner) return saveCheckpoint(owner, { rethrow: strict });
  try {
    const saved = readCheckpoint(ctx, name);
    if (!saved) {
      writeCheckpoint(ctx, name, { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(),
        discussion: { name, title: name }, fresh: true, summary: null, work: w });
      showHeader(ctx); // Explorer's Resume tooltip follows
    }
    else if (!saved.invalid && saved.version === 1 && saved.root === realpathSync(ctx.cwd)) writeCheckpoint(ctx, name, { ...saved, work: w });
  } catch (err) {
    if (strict) throw err;
    note(ctx, `✗ Couldn't save the worker task record of ${name}: ${err.message}`, true);
  }
}
// On Resume or Restart: a running task with no live run was interrupted; a queued one that is no
// longer queued was never started.
function restoreWork(ctx, name, saved) {
  const work = boardsRoomOf(ctx).work;
  if (!work.has(name)) work.set(name, cleanWork(saved));
  const w = work.get(name);
  if (w.running && boardsWorkshop.taskRecordState(ctx, w.running.id) !== 'running') { w.interrupted.push(w.running); w.running = null; }
  const live = (r) => boardsWorkshop.taskRecordState(ctx, r.id) === 'queued';
  w.notStarted.push(...w.queued.filter((r) => !live(r)));
  w.queued = w.queued.filter(live);
  return w;
}
const firstLine = (text) => { const l = String(text).trim().split('\n')[0]; return l.length > 120 ? l.slice(0, 117) + '…' : l; };
// What an interrupted task left in the worktree, as one line of a report. `stopped`: the User
// stopped it (Stop now) rather than Restart, Quit or a crash; `preparing`: before its worker started.
async function leftBehind(ctx, name, r, { stopped = false, preparing = false, place = null } = {}) {
  const what = `[${name}] "${firstLine(r.task)}" (started ${clock(r.at)})`;
  let inspected = { status: null, commits: null };
  try { inspected = await workerFacts.leftBehindState(ctx, name, { lane: r.lane ?? null, before: r.before ?? null, place }); } catch {}
  const s = inspected?.status ?? null;
  const commits = inspected?.commits ?? null;
  const found = !s ? 'it could not be inspected' : !s.exists ? 'it does not exist' : s.dirty ? 'it has uncommitted edits' : 'it is clean';
  if (stopped) {
    if (preparing || !r.before) return `Result unknown: ${what} was stopped by the User while its worktree was being prepared; its worker never started. Check the worktree (${found}).`;
    if (!s?.exists || (!s.dirty && !commits)) return `Result unknown: ${what} was stopped by the User. Check the worktree (${found}).`;
    if (s.dirty) return `Stopped by the User: ${what} left uncommitted edits in the worktree. Ask the worker to finish and commit them, or to abandon them.`;
    if (commits.length) return `Stopped by the User after committing: ${what}: ${commits.map((c) => `${c.id.slice(0, 7)} (${c.files.join(', ') || 'no files changed'})`).join(' · ')}. Its reply was lost. Ask the worker to check whether the task is complete.`;
    return `Stopped by the User: ${what} left no commits or edits in the worktree. It may still have written notes elsewhere, such as the sprint's folder. Send it again if still wanted.`;
  }
  if (!r.before) return `Result unknown: ${what} was interrupted before its starting point was recorded. Check the worktree (${found}).`;
  if (!s?.exists || (!s.dirty && !commits)) return `Result unknown: ${what} was interrupted by Restart, Quit or a crash. Check the worktree (${found}).`;
  if (s.dirty) return `Interrupted by Restart, Quit or a crash: ${what} left uncommitted edits in the worktree. Ask the worker to finish and commit them, or to abandon them.`;
  if (commits.length) return `Interrupted after committing: ${what}: ${commits.map((c) => `${c.id.slice(0, 7)} (${c.files.join(', ') || 'no files changed'})`).join(' · ')}. Its reply was lost. Ask the worker to check whether the task is complete.`;
  return `Interrupted: ${what} left no commits or edits in the worktree. It may still have written notes elsewhere, such as the sprint's folder. Send it again if still wanted.`;
}
// Each interrupted task, with what the worktree shows now; each task that never started. Shown in
// the Worker tab, and as one agent-room message in the discussion's chat (so its agents learn it).
async function reportWork(ctx, name, saved) {
  const w = restoreWork(ctx, name, saved);
  const lines = [];
  for (const r of w.interrupted.filter((x) => !x.reported)) {
    lines.push(await leftBehind(ctx, name, r));
    r.reported = true;
  }
  for (const r of w.notStarted) lines.push(`Not started: [${name}] "${firstLine(r.task)}" was still queued when the room stopped. Nothing was re-sent; send it again if still wanted.`);
  w.notStarted = [];
  if (!lines.length) return;
  for (const line of lines) boardsWorkshop.workNote(ctx, `✗ ${line}`, true);
  const m = { speaker: 'agent-room', text: lines.join('\n\n') };
  ctx.state.transcript.push(m);
  log(ctx, `**${m.speaker}**\n\n${m.text}\n\n`);
  toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
  persistWork(ctx, name);
}

// The summary a Start fresh briefs with: the checkpoint's latest one, or none.
function checkpointSummary(saved) {
  if (!saved || saved.invalid) return null;
  if (saved.fresh) return saved.summary && typeof saved.summary.text === 'string' ? saved.summary : null;
  const s = (Array.isArray(saved.state?.transcript) ? saved.state.transcript : []).findLast((m) => m.speaker === 'Summary' && m.outcome);
  return s ? { text: s.text, outcome: s.outcome, by: s.by } : null;
}

// Checks a full checkpoint and builds its room, changing nothing; resolves to the function that
// puts it in ctx. A checkpoint that can't be used is kept, and the room stays as it is. A
// brainstorm's (brainstorm: true) has no worker part: its context keeps its own worker settings.
async function loadCheckpoint(ctx, saved, name, brainstorm = false, directory = null, loadRoom = load) {
  const what = boardWord(name, brainstorm);
  const fallback = name === PORCH ? 'its next message starts fresh agent sessions instead' : brainstorm ? 'Start fresh starts the brainstorm from its latest summary or transcripts instead' : 'Start fresh starts the sprint from its handoff instead';
  const invalid = () => new Error(`The checkpoint of ${name} is invalid. It was kept; ${fallback}.`);
  const workerSpec = brainstorm ? ctx.workerSpec ?? roomDefaults(ctx).worker : saved.workerSpec;
  if (saved.invalid || saved.version !== 1 || saved.root !== realpathSync(ctx.cwd) || saved.discussion?.name !== name || !!saved.brainstorm !== brainstorm
    || typeof saved.agentSpecs !== 'string' || typeof workerSpec !== 'string' || typeof saved.logPath !== 'string'
    || !Array.isArray(saved.sessions) || !Array.isArray(saved.state?.transcript) || !Array.isArray(saved.state?.seen))
    throw invalid();
  const sessions = new Map(saved.sessions), seen = new Map(saved.state.seen);
  const specs = saved.agentSpecs.split(',').map((spec) => ({ ...parseSpec(spec), worker: false }));
  if (brainstorm) sessions.set(`worker:${parseSpec(workerSpec, true).name}`, {}); // never used there
  else specs.push({ ...parseSpec(workerSpec, true), worker: true });
  for (const spec of specs) {
    const session = sessions.get(spec.worker ? `worker:${spec.name}` : spec.name);
    if (!session || typeof session !== 'object'
      || (spec.provider === 'claude' && !session.id)
      || (spec.provider === 'codex' && !spec.worker && seen.get(spec.name) > 0 && !session.threadId)
      || (spec.provider === 'agy' && !spec.worker && seen.get(spec.name) > 0 && !session.conversationId))
      throw new Error(`The saved provider session for ${spec.name} is missing. The checkpoint was kept; ${fallback}.`);
    // A Claude session whose first turn never completed may exist under its ID already: a new one.
    if (spec.provider === 'claude' && !session.started) session.id = randomUUID();
  }
  // Its folder as it is now (it may have moved while open elsewhere), and the transcript in it.
  const dir = directory ?? join(ctx.cwd, name === PORCH ? '' : brainstorm ? BRAINSTORMS : 'discussions', name), was = saved.discussion.dir;
  const logPath = typeof was === 'string' && saved.logPath.startsWith(was + sep) ? dir + saved.logPath.slice(was.length) : saved.logPath;
  if (!existsSync(logPath)) throw new Error(`The transcript of ${name}'s checkpoint is missing (${logPath}). The checkpoint was kept.`);
  // Every agent's next prompt says it was restored (room.mjs): its own session may remember more.
  // A notice still waiting there (a brainstorm turned into a discussion while closed) comes first.
  const instr = ctx.instructions ?? defaultInstructions;
  const restored = instr.fill(instr.RESTORED, { what, when: when(new Date(saved.at)) });
  const waiting = saved.state.restored?.pending?.length && typeof saved.state.restored.text === 'string' ? saved.state.restored.text : null;
  const state = { ...saved.state, ...(saved.workbench || isWorkbenchDir(dir) ? { workbench: true } : {}), ...(saved.research || isResearchDir(dir) ? { research: true } : {}), ...(!(saved.research || isResearchDir(dir)) && (saved.analysis || isAnalysisDir(dir)) ? { analysis: true } : {}), seen, restored: { text: waiting ? `${waiting}\n\n${restored}` : restored,
    pending: saved.agentSpecs.split(',').map((spec) => parseSpec(spec).name) } };
  delete state.allowScheduledFollowUp;
  const next = { ...ctx, agentSpecs: saved.agentSpecs, workerSpec, sessions, state };
  const loaded = await loadRoom(next, `?resume=${Date.now()}`);
  return () => {
    const label = name;
    Object.assign(ctx, loaded, {
      board: { ...saved.discussion, dir, ...(name === PORCH && { title: PORCH_TITLE }) }, agentSpecs: saved.agentSpecs, workerSpec,
      sessions, state, logPath, pendingLog: '', totals: saved.totals ?? {},
      agentsStarted: true, freshSummary: null,
      lastRound: { sessions: saved.sessions.filter(([key]) => !String(key).startsWith('worker:')), state: saved.state, totals: saved.totals ?? {}, doc: saved.doc ?? null },
    });
    boardsWorkshop.endBoardWork(ctx);
    // Its worker's briefing, or its very worker, still at work since it was left.
    boardsWorkshop.resumeBoardWorker(ctx, { briefed: saved.workerBriefed ?? null, tree: saved.workerTree ?? null,
      label: saved.workerLabel ?? null, handoff: !!saved.workerHandoff, seat: saved.workerSeat ?? null });
    Object.assign(ctx.screen, { transcript: state.transcript, doc: saved.doc ?? null, thinking: null, status: null });
    // Its own part of the Worker tab, unless the tab (shared by the folder's discussions) still has it.
    const own = Array.isArray(saved.worker) ? saved.worker.filter((m) => m?.origin === label) : [];
    boardsWorkshop.restoreWorkerLog(ctx, label, own);
    // What can be detected of a round cut off after the checkpoint: the transcript grew since.
    const size = logSize(ctx);
    if (typeof saved.logBytes === 'number' && size > saved.logBytes) {
      let line = 1;
      try { line += readFileSync(logPath).subarray(0, saved.logBytes).toString('utf8').split('\n').length - 1; } catch {}
      log(ctx, `_(restored from the checkpoint of ${when(new Date(saved.at))}; the transcript had grown after it)_\n\n`);
      ctx.grown = `The transcript grew after the checkpoint of ${when(new Date(saved.at))}. What was written after it is not in the restored chat; it is in the transcript file (from line ${line}). The agents may remember some of it. Send your last message again if needed.`;
    }
    ctx.logBytes = logSize(ctx);
  };
}

// The session in use ends (Resume and Start fresh in place): its checkpoint is saved first; the
// agents and the worker get fresh CLI sessions.
async function leaveSession(ctx, why) {
  const wasPorch = !!ctx.state.porch;
  if (ctx.logPath) {
    // No wait: its worker tasks still running or queued finish in its own session (detachWorker).
    endSession(ctx, why);
    if (siblings(ctx).length === 1) ctx.screen.worker.length = 0; // the Worker tab is shared otherwise
  }
  if (ctx.state.brainstorm || ctx.state.workbench || ctx.state.research || ctx.state.analysis) endSession(ctx, ctx.state.workbench ? 'ending the workbench' : ctx.state.research ? 'ending the research board' : ctx.state.analysis ? 'ending the analysis board' : 'ending the brainstorm');
  if (wasPorch) await defaultsForNew(ctx, { reloadAgents: true }); // its agents have the Porch's rulebook
}

// ── A worker session per discussion ──
// The worker session belongs to its discussion (or brainstorm). When that session ends in a
// context (New discussion, Resume, Start fresh, New brainstorm, Close), the agent, its session and
// its briefing go with it as its seat (Workshop's leaveBoardWorker): the tasks already sent to it
// finish there, their reports go to that discussion's transcript and checkpoint (saveLeftWorker),
// and nothing waits. The context gets a new agent on a fresh session; Resume then puts the
// discussion's own back (Workshop's resumeBoardWorker).
function detachWorker(ctx) {
  boardsWorkshop.leaveBoardWorker(ctx, { key: `worker:${parseSpec(ctx.workerSpec ?? 'claude:Worker', true).name}`,
    origin: originLabel(ctx), board: ctx.board ?? null, logPath: ctx.logPath ?? null,
    brainstorm: !!ctx.state.brainstorm, workbench: !!ctx.state.workbench });
}
// The worker fields a checkpoint keeps, from Workshop's workerProgress.
const savedWorkerProgress = (p) => ({ workerBriefed: p.briefed, workerTree: p.tree, workerLabel: p.label, workerHandoff: p.handoff, workerSeat: p.seat });
// A task of a discussion left meanwhile has ended: its worker session, briefing, Worker-tab entries
// and task records go into that discussion's checkpoint, only if it is still the checkpoint of that
// session (not one Start fresh replaced, nor a later session's). `s`: a copy of its worker's seat.
function saveLeftWorker(ctx, s, workerName, usages = []) {
  const d = s.board;
  if (!d || s.brainstorm || !s.id) return;
  const saved = readCheckpoint(ctx, d.name);
  if (!saved || saved.invalid || saved.fresh || saved.workerSeat !== s.id) return;
  const kept = Array.isArray(saved.worker) ? saved.worker : [];
  const known = new Set(kept.map((m) => JSON.stringify(m)));
  const list = Array.isArray(usages) ? usages : (usages ? [usages] : []);
  try {
    writeCheckpoint(ctx, d.name, { ...saved,
      sessions: [...(saved.sessions ?? []).filter(([k]) => k !== s.key), [s.key, s.session ?? {}]],
      workerBriefed: s.briefed, workerTree: s.tree, workerLabel: s.label, workerHandoff: s.handoff,
      ...(list.length && { totals: { ...(saved.totals ?? {}), [workerName]: list.reduce((tot, u) => ctx.usage.addUsage(tot, u), saved.totals?.[workerName]) } }),
      worker: [...kept, ...boardsWorkshop.workerLog(ctx, { origin: s.origin }).filter((m) => !known.has(JSON.stringify(m)))],
      work: workOf(ctx, d.name) });
  } catch (err) { note(ctx, `✗ Couldn't save ${d.name}'s worker session in its checkpoint: ${err.message}`, true); }
}

// /peek <name> (Peek): a closed discussion's or closed brainstorm's conversation and notes,
// read-only, without reopening it: no agent or worker session is touched, and it stays closed.
// /peek alone (or Back on the screen) returns to the discussion in use. One in archive/ or
// deferred/ is peeked in place (it is never made active). In the terminal the conversation is
// printed instead.
function peekBoard(ctx, ref) {
  const parent = join(ctx.cwd, 'discussions');
  if (!ref) {
    ctx.screen.peek = null;
    toScreen(ctx, ctx.docs.resetEvent(ctx.screen));
    return note(ctx, 'Back to the board in use.');
  }
  if (ref.startsWith(`${BRAINSTORMS}/`)) {
    const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
    if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`, true);
    const { name, section, key } = b;
    const dir = join(ctx.cwd, BRAINSTORMS, section ?? '', name);
    const path = section ? `${BRAINSTORMS}/${section}/${name}` : `${BRAINSTORMS}/${name}`;
    if (siblings(ctx).some((c) => isBrainstorm(c, name))) return note(ctx, `✗ ${name} is not closed. Peek is for closed boards: the open ones are already on screen.`, true);
    const saved = readCheckpoint(ctx, key);
    const transcript = Array.isArray(saved?.state?.transcript) ? saved.state.transcript : [];
    if (ctx.noScreen) {
      const body = transcript.length ? transcript.map((m) => `**${m.speaker}**\n\n${m.text ?? ''}`).join('\n\n') : 'This brainstorm has no saved conversation.';
      return note(ctx, `${name}\n\n${body}\n`);
    }
    const notes = existsSync(join(dir, 'notes.md')) ? relative(ctx.cwd, join(dir, 'notes.md')).split(sep).join('/') : null;
    const trail = formatTrail ? formatTrail(ctx, dir) : null;
    ctx.screen.peek = { name, ref: path, path, kind: 'brainstorm', title: saved?.discussion?.title ?? name, messages: transcript.map(ctx.docs.messageView), doc: notes, ...(trail && { trail }) };
    toScreen(ctx, ctx.docs.resetEvent(ctx.screen));
    return note(ctx, `Peeking at ${name} — read-only. Back (or /peek) returns to the board in use.`);
  }
  const d = boardRef(parent, ref);
  if (!d) return note(ctx, `✗ No board "${ref}" in ${parent}.`, true);
  if (isClosing(ctx, d.name)) return note(ctx, `✗ ${d.name} is closing.`, true);
  if (!closedBoards(ctx).includes(d.name)) return note(ctx, `✗ ${d.name} is not closed. Peek is for closed boards: the open ones are already on screen.`, true);
  const saved = readCheckpoint(ctx, d.name);
  const transcript = Array.isArray(saved?.state?.transcript) ? saved.state.transcript : [];
  if (ctx.noScreen) {
    const body = transcript.length ? transcript.map((m) => `**${m.speaker}**\n\n${m.text ?? ''}`).join('\n\n') : 'This board has no saved conversation.';
    return note(ctx, `${d.name}\n\n${body}\n`);
  }
  const dir = join(parent, d.section ?? '', d.name);
  const isWb = isWorkbenchDir(dir) || !!saved?.workbench;
  const isRes = isResearchDir(dir) || !!saved?.research;
  const isAn = !isRes && (isAnalysisDir(dir) || !!saved?.analysis);
  const notes = existsSync(join(dir, 'notes.md')) ? relative(ctx.cwd, join(dir, 'notes.md')).split(sep).join('/')
    : (isRes && existsSync(join(dir, 'quest.md')) ? relative(ctx.cwd, join(dir, 'quest.md')).split(sep).join('/') : null);
  const refKey = d.section ? `${d.section}/${d.name}` : d.name;
  const path = d.section ? `discussions/${d.section}/${d.name}` : `discussions/${d.name}`;
  const kind = isWb ? 'workbench' : isRes ? 'research' : isAn ? 'analysis' : 'sprint';
  const hasWorker = isWb || (!isRes && !isAn);
  const peekWorker = hasWorker ? (() => {
    const kept = Array.isArray(saved?.worker) ? saved.worker : [];
    const known = new Set(kept.map((m) => JSON.stringify(m)));
    const extra = boardsWorkshop.workerLog(ctx, { origin: d.name }).filter((m) => !known.has(JSON.stringify(m)));
    return [...kept, ...extra];
  })() : null;
  const trail = formatTrail ? formatTrail(ctx, dir) : null;
  ctx.screen.peek = { name: d.name, ref: refKey, path, kind, title: saved?.discussion?.title ?? d.name,
    messages: transcript.map(ctx.docs.messageView), ...(hasWorker && { worker: peekWorker }), doc: notes, ...(trail && { trail }) };
  toScreen(ctx, ctx.docs.resetEvent(ctx.screen));
  return note(ctx, `Peeking at ${d.name} — read-only. Back (or /peek) returns to the board in use.`);
}

// /resume <name> (Resume): a discussion that isn't on screen. Open in another context of this folder,
// it is only shown there, as it is. Otherwise it continues from its checkpoint (the same agent and
// worker sessions, and its chat), or, with none, starts from its handoff: a fresh session at the
// next message. One in archive/ or deferred/ is made active first. On the screen it opens beside
// the open discussions (in this context, if it is still empty); in the terminal the session in use
// ends first. It runs between rounds (commands are queued).
async function resumeBoard(ctx, ref, { loadRoom = load } = {}) {
  const parent = join(ctx.cwd, 'discussions');
  if (!ref) return note(ctx, '✗ Name the sprint to resume: /resume <name> (its folder\'s name).', true);
  if (ref === PORCH) return openPorch(ctx);
  if (ref.startsWith(`${BRAINSTORMS}/`)) return resumeBrainstorm(ctx, ref);
  // A discussion is a folder named <date>-<title>; other folders there are the room's own material.
  const d = boardRef(parent, ref);
  if (!d) return note(ctx, `✗ No sprint "${ref}" in ${parent} (sprints are folders named <date>-<title>).`, true);
  if (isClosing(ctx, d.name)) return note(ctx, `✗ ${d.name} is closing.`, true);
  const open = siblings(ctx).find((c) => c !== ctx && isBoard(c, d.name));
  if (open) return goto(ctx, open);
  if (isBoard(ctx, d.name)) return note(ctx, `${d.name} is the board in use here.`);
  if (multi(ctx) && !fresh(ctx)) return besideWith(ctx, (next) => resumeBoard(next, ref, { loadRoom }));
  if (d.section && !await moveBoard(ctx, ref, 'active')) return;
  const name = d.name, dir = join(parent, name), saved = readCheckpoint(ctx, name);
  const isWb = isWorkbenchDir(dir) || !!saved?.workbench;
  const isRes = isResearchDir(dir) || !!saved?.research;
  const isAn = !isRes && (isAnalysisDir(dir) || !!saved?.analysis);
  const isNoWorker = isRes || isAn;
  const kindLabel = isWb ? 'workbench' : isRes ? 'research board' : isAn ? 'analysis board' : 'sprint';
  const wasClosed = closedBoards(ctx).includes(name);
  if (wasClosed || saved?.fromClosed) {
    const release = await suspendTransfers(ctx, name);
    try {
    if (saved && (saved.invalid || saved.version !== 1 || saved.root !== realpathSync(ctx.cwd) || saved.discussion?.name !== name))
      throw new Error(`The checkpoint of ${name} is invalid. It was kept; Start fresh starts the ${kindLabel} from its handoff instead.`);
    const state = { transcript: [], seen: new Map(), ...(isWb && { workbench: true }), ...(isRes && { research: true }), ...(isAn && { analysis: true }) }, sessions = new Map();
    const next = { ...ctx, state, sessions, agentSpecs: saved?.agentSpecs ?? ctx.agentSpecs, workerSpec: saved?.workerSpec ?? ctx.workerSpec };
    const loaded = await loadRoom(next, `?reopen=${Date.now()}`);
    await leaveSession(ctx, `resuming the ${kindLabel} ${name}`);
    const savedWorker = isWb && Array.isArray(saved?.worker) ? saved.worker : [];
    const freshSaved = { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(), discussion: { name, title: saved?.discussion?.title ?? name },
      ...(isWb && { workbench: true, worker: savedWorker }),
      ...(isRes && { research: true }),
      ...(isAn && { analysis: true }),
      ...(saved?.fromResearch && { fromResearch: true, summary: checkpointSummary(saved) }),
      fresh: true, fromClosed: true, agentSpecs: next.agentSpecs, workerSpec: next.workerSpec, work: saved?.work ?? workOf(ctx, name) };
    writeCheckpoint(ctx, name, freshSaved);
    setClosed(ctx, name, false);
    Object.assign(ctx, loaded, { state, sessions, agentSpecs: next.agentSpecs, workerSpec: next.workerSpec,
      freshSummary: null, lastRound: null, agentsStarted: false });
    boardsWorkshop.startWorkerFresh(ctx);
    ctx.screen.transcript = state.transcript;
    if (isWb) boardsWorkshop.restoreWorkerLog(ctx, name, savedWorker);
    switchTo(ctx, { name, dir, title: freshSaved.discussion.title, continued: true, ...(freshSaved.fromResearch && { fromResearch: true }) });
    ctx.freshSummary = checkpointSummary(freshSaved);
    ctx.closedBriefing = !isWb;
    wire(ctx);
    await reportWork(ctx, name, freshSaved.work);
    deliverPendingReturns(ctx);
    if (isWb) {
      note(ctx, `Resumed the workbench ${name}.`);
      refreshWorker(ctx).catch(() => {});
    }
    } finally { release(); }
    return;
  }
  if (saved && !saved.fresh) {
    await continueFrom(ctx, saved, name, false, loadRoom);
    setClosed(ctx, name, false);
    showHeader(ctx);
    await reportWork(ctx, name, saved.work);
    deliverPendingReturns(ctx);
    if (!isNoWorker) refreshWorker(ctx).catch(() => {});
    return;
  }
  if (saved?.fresh && (saved.version !== 1 || saved.root !== realpathSync(ctx.cwd) || saved.discussion?.name !== name))
    throw new Error(`The checkpoint of ${name} is invalid. It was kept; Start fresh starts the ${kindLabel} from its handoff instead.`);
  await leaveSession(ctx, `resuming the ${kindLabel} ${name}`);
  if (isWb) {
    ctx.state.workbench = true;
    const savedWorker = Array.isArray(saved?.worker) ? saved.worker : [];
    boardsWorkshop.restoreWorkerLog(ctx, name, savedWorker);
  }
  if (isRes) ctx.state.research = true;
  if (isAn) ctx.state.analysis = true;
  if (isNoWorker) await defaultsForNew(ctx, { reloadAgents: true });
  switchTo(ctx, { name, dir, title: saved?.discussion?.title ?? name, continued: true, ...(saved?.fromBrainstorm && { fromBrainstorm: true }), ...(saved?.fromResearch && { fromResearch: true }) });
  setClosed(ctx, name, false);
  showHeader(ctx);
  ctx.freshSummary = isWb ? null : checkpointSummary(saved);
  note(ctx, isWb ? `Resumed the workbench ${name}.` : `Resumed the ${kindLabel} ${name}: it has no saved session, so your next message starts a fresh one there, from its ${isRes ? 'quest notes' : isAn ? 'notes and transcripts' : 'handoff and notes'}${ctx.freshSummary ? ' and the summary chosen at Start fresh' : ''}.`);
  await reportWork(ctx, name, saved?.work);
  deliverPendingReturns(ctx);
}

// Resume from a full checkpoint (a discussion's or a brainstorm's): built first, then the session in
// use ends and the saved one takes its place.
async function continueFrom(ctx, saved, name, brainstorm, loadRoom = load) {
  const apply = await loadCheckpoint(ctx, saved, name, brainstorm, null, loadRoom); // built before anything changes
  const was = ctx.board && { name: refOf(ctx), title: ctx.board.title };
  const ref = name === PORCH ? PORCH : brainstorm ? `${BRAINSTORMS}/${name}` : name;
  await leaveSession(ctx, `resuming the ${boardWord(name, brainstorm)}${name === PORCH ? '' : ` ${name}`}`);
  apply();
  if (was && was.name !== ref) ctx.previous = was;
  if (ctx.previous?.name === ref) ctx.previous = null;
  wire(ctx);
  showHeader(ctx);
  toScreen(ctx, ctx.docs.resetEvent(ctx.screen));
  note(ctx, name === PORCH ? 'Resumed the Porch: the same agent sessions continue, with its chat.'
    : brainstorm ? `Resumed the brainstorm ${name}: the same agent sessions continue, with its chat.`
    : `Resumed the sprint ${name}: the same agent and worker sessions continue, with its chat.`);
  if (ctx.grown) { note(ctx, `✗ ${ctx.grown}`, true); ctx.grown = null; }
}
// What /resume names the conversation in use by: its folder's name, brainstorms/<name> or porch.
const refOf = (ctx) => (ctx.board ? keyOf(ctx) : null);

// /resume brainstorms/<name>: as a discussion's Resume. Open elsewhere, it is shown; with a full
// checkpoint, the same agent sessions and chat continue; otherwise (none, or after Start fresh) the
// next message starts a fresh session there, briefed from the latest summary or its transcripts.
async function resumeBrainstorm(ctx, ref) {
  const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
  if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`, true);
  const { name, section, key } = b;
  const open = siblings(ctx).find((c) => c !== ctx && isBrainstorm(c, name));
  if (open) return goto(ctx, open);
  if (isBrainstorm(ctx, name)) return note(ctx, `${name} is the brainstorm in use here.`);
  if (multi(ctx) && !fresh(ctx)) return besideWith(ctx, (next) => resumeBrainstorm(next, ref));
  if (section && !moveBrainstorm(ctx, ref, 'active')) return;
  const saved = readCheckpoint(ctx, key);
  if (saved && !saved.fresh) {
    await continueFrom(ctx, saved, name, true);
    deliverPendingReturns(ctx);
    return;
  }
  if (saved?.fresh && (saved.version !== 1 || saved.root !== realpathSync(ctx.cwd) || saved.discussion?.name !== name || !saved.brainstorm))
    throw new Error(`The checkpoint of ${name} is invalid. It was kept; Start fresh starts the brainstorm from its latest summary or transcripts instead.`);
  await leaveSession(ctx, `resuming the brainstorm ${name}`);
  enterBrainstorm(ctx, name, saved);
  note(ctx, `Resumed the brainstorm ${name}: it has no saved session, so your next message starts a fresh one there, from ${ctx.freshSummary ? 'its latest summary' : 'its transcripts'}.`);
  deliverPendingReturns(ctx);
}
// Makes the brainstorm in brainstorms/<name>/ the one in use, to continue in a fresh session.
function enterBrainstorm(ctx, name, saved) {
  ctx.state.brainstorm = true;
  ctx.state.brainstormId = randomBytes(12).toString('hex');
  const title = typeof saved?.discussion?.title === 'string' ? saved.discussion.title : name;
  switchTo(ctx, { name, dir: join(ctx.cwd, BRAINSTORMS, name), title, continued: true });
  ctx.freshSummary = checkpointSummary(saved);
}

// ── The Porch ──
const boardWord = (name, brainstorm) => (name === PORCH ? 'Porch' : brainstorm ? 'brainstorm' : 'sprint');
// Its folder and map, at the first message (or again if they were removed meanwhile).
function preparePorch(ctx) {
  const dir = join(ctx.cwd, PORCH);
  for (const sub of ['drawings', 'files']) mkdirSync(join(dir, sub), { recursive: true });
  try { writeFileSync(join(dir, PORCH_MAP), PORCH_MAP_TEMPLATE, { flag: 'wx' }); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  ctx.board ??= { name: PORCH, dir, title: PORCH_TITLE, continued: false };
}
// The map is the document shown beside the chat, unless another one is.
function showPorchMap(ctx) {
  if (!ctx.screen.doc && existsSync(join(ctx.cwd, PORCH, PORCH_MAP))) ctx.screen.doc = `${PORCH}/${PORCH_MAP}`;
}
// /porch, its row in Boards, and /resume porch (Restart): shows the Porch if it is open, otherwise
// opens it beside the open boards (in this context if it is still empty, or in the terminal). One
// opening at a time in the whole folder, so two quick ones, or two pages', can't make a second.
async function openPorch(ctx) {
  const room = boardsRoomOf(ctx);
  while (room.porchOpening) await room.porchOpening;
  const open = siblings(ctx).find((c) => !c.stopped && c.state?.porch);
  if (open === ctx) return ctx.screen.peek ? peekBoard(ctx) : note(ctx, 'The Porch is the board in use here.');
  if (open) return goto(ctx, open);
  let opened;
  room.porchOpening = new Promise((resolve) => { opened = resolve; });
  try {
    const target = multi(ctx) && opensBeside(ctx) ? await openBeside(ctx) : ctx;
    try { await enterPorch(target); }
    catch (err) { if (target !== ctx) closeContext(target); throw err; }
    if (target !== ctx) goto(ctx, target);
  } finally {
    room.porchOpening = null;
    opened();
  }
}
// Makes the Porch the board in use: from its checkpoint (a conversation, or the new one New
// conversation left), or, with no usable one, for fresh agent sessions at the next message, which
// are pointed at its map and transcripts (see briefing). An interrupted map update is undone.
async function enterPorch(ctx) {
  const dir = join(ctx.cwd, PORCH), transcripts = join(dir, 'transcripts');
  const saved = readCheckpoint(ctx, PORCH);
  const fresh = saved?.fresh && saved.version === 1 && saved.root === realpathSync(ctx.cwd) && saved.porch && typeof saved.opening === 'string' ? saved : null;
  let unusable = null;
  if (saved && !fresh) {
    try { await continueFrom(ctx, saved, PORCH, true); }
    catch (err) { unusable = err.message; }
    if (!unusable) {
      if (!ctx.screen.doc) {
        showPorchMap(ctx);
        toScreen(ctx, { type: 'doc', file: ctx.screen.doc ?? null, background: true });
      }
      undoInterruptedUpdate(ctx, saved);
      return;
    }
  }
  await leaveSession(ctx, 'opening the Porch');
  Object.assign(ctx.state, PORCH_STATE());
  try { await defaultsForNew(ctx, { reloadAgents: true, agents: fresh?.agentSpecs }); }
  catch (err) {
    if (!fresh) throw err;
    note(ctx, `✗ The Porch's agents couldn't be loaded, so it uses the room's: ${err.message}`, true);
    await defaultsForNew(ctx, { reloadAgents: true });
  }
  ctx.pendingLog = '';
  if (fresh) {
    beginPorchConversation(ctx, fresh);
    return note(ctx, 'Opened the Porch: your next message starts its new conversation, from its map.');
  }
  showPorchMap(ctx);
  const continued = existsSync(transcripts) && readdirSync(transcripts).some((name) => name.endsWith('.md'));
  switchTo(ctx, continued ? { name: PORCH, dir, title: PORCH_TITLE, continued } : null);
  if (unusable) note(ctx, `✗ The Porch's saved sessions can't continue: ${unusable}`, true);
  note(ctx, continued ? 'Opened the Porch: your next message starts fresh agent sessions there, from its map and transcripts.'
    : `Opened the Porch: your first message starts it, in ${PORCH}/.`);
  if (saved) undoInterruptedUpdate(ctx, saved);
}
const PORCH_STATE = () => ({ brainstorm: true, porch: true, brainstormId: randomBytes(12).toString('hex') });

// ── New conversation on the Porch (/fresh porch) ──
// One agent updates the map in its current session; then every agent starts a fresh one. A single
// checkpoint file keeps map and chat in step: during the update it is the conversation's own, with
// the map's earlier text (mapBefore); replacing it with a fresh one is the moment the new
// conversation exists. Anything that fails before that puts the map back and changes nothing else.

// Why one can't start now, or null. `arriving`: the command was just sent, so lines still queued count.
function newConversationRefusal(ctx, { arriving = false } = {}) {
  if (!ctx.state.porch) return null;
  if (ctx.busy || (arriving && (ctx.input?.pending ?? 0) > 0)) return 'The Porch is busy: start a new conversation when it is your turn.';
  if (ctx.room.agents.every((a) => (ctx.state.disabledAgents ?? []).includes(a.name))) return 'Every discussion agent is switched off: switch one on, so it can update the map.';
  if (!ctx.state.transcript.some((m) => m.speaker === 'User')) return 'This is already a new conversation: you have not written in it yet.';
  return null;
}
async function newPorchConversation(ctx) {
  const findPorch = () => siblings(ctx).find((c) => !c.stopped && c.state?.porch);
  let porch = findPorch();
  if (porch !== ctx) { // from another board: it runs there
    if (!porch) {
      const kept = readCheckpoint(ctx, PORCH)?.state?.transcript;
      if (!Array.isArray(kept) || !kept.some((m) => m.speaker === 'User')) return note(ctx, '✗ The Porch has no conversation to end yet.', true);
      await openPorch(ctx);
      porch = findPorch();
    }
    if (porch && porch !== ctx) {
      const refusal = newConversationRefusal(porch, { arriving: true });
      if (refusal) return note(ctx, `✗ ${refusal}`, true);
      porch.say?.(`/fresh ${PORCH}`);
      return goto(ctx, porch);
    }
  }
  const refusal = newConversationRefusal(ctx);
  if (refusal) return note(ctx, `✗ ${refusal}`, true);

  const disabledAgents = ctx.state.disabledAgents ?? [];
  const agent = ctx.room.agents.find((a) => !disabledAgents.includes(a.name));
  const file = join(ctx.cwd, PORCH, PORCH_MAP);
  let fresh, failure = null;
  ctx.busy = true;
  try {
    preparePorch(ctx);
    log(ctx, `_(new conversation: ${agent.name} updates the map first)_\n\n`);
    ctx.mapBefore = readFileSync(file, 'utf8');
    captureRound(ctx, { rethrow: true });
    note(ctx, `New conversation: ${agent.name} is updating the map first. Messages you send meanwhile wait.`);
    const account = await porchMapTurn(ctx, agent);
    repeatMapEdits(ctx);
    const missing = missingMapHeadings(file);
    if (missing) throw new Error(missing);
    const transcript = relative(ctx.cwd, ctx.logPath).split(sep).join('/');
    fresh = { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(), discussion: { name: PORCH, title: PORCH_TITLE },
      brainstorm: true, porch: true, fresh: true, summary: null, agentSpecs: ctx.agentSpecs, disabledAgents,
      opening: `New conversation. ${agent.name} updated the map first: ${account}\n\nThe previous conversation is in ${transcript}.` };
    writeCheckpoint(ctx, PORCH, fresh);
  } catch (err) { failure = err.message; }
  finally { ctx.busy = false; }

  const before = ctx.mapBefore; // with any edits made meanwhile (editPorchMap)
  delete ctx.mapBefore;
  if (failure) {
    porchSays(ctx, `The new conversation didn't start: ${failure}\n\n${before === undefined ? '' : `${putMapBack(ctx, before)} `}This conversation continues.`);
    return captureRound(ctx);
  }
  ctx.lastRound = null; // or ending the session would save the old conversation over the new checkpoint
  endSession(ctx, 'new conversation');
  Object.assign(ctx.state, PORCH_STATE());
  beginPorchConversation(ctx, fresh);
  note(ctx, 'New conversation: your next message starts it, from the map.');
}
// The update itself: resolves to the agent's short account; throws if its turn fails.
async function porchMapTurn(ctx, agent) {
  const instr = ctx.instructions ?? defaultInstructions;
  const label = `${agent.name} (updating the map)`, t0 = Date.now();
  const task = instr.fill(instr.PORCH_MAP_TASK, { map: join(ctx.cwd, PORCH, PORCH_MAP), date: day(new Date()), transcript: `transcripts/${basename(ctx.logPath)}` });
  startThinking(ctx, label);
  setScreenThinking(ctx, label);
  let m;
  try { m = await ctx.room.turn(agent, task); }
  finally { stopThinking(ctx); setScreenThinking(ctx, null); }
  if (m.usage) ctx.totals[m.speaker] = ctx.usage.addUsage(ctx.totals[m.speaker], m.usage);
  const tokens = m.usage ? ` · ${ctx.usage.formatUsage(m.usage)}` : '';
  log(ctx, `**${m.speaker}** — map update${m.error ? ', failed' : ''} (${Math.round((Date.now() - t0) / 1000)}s${tokens})\n\n${m.text}\n\n`);
  toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
  if (m.error) throw new Error(`${agent.name} failed: ${m.text}`);
  return m.pass ? 'it changed nothing.' : m.text.trim();
}
function missingMapHeadings(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (err) { return err.code === 'ENOENT' ? 'the map was missing after the update.' : `the map can't be read after the update: ${err.message}.`; }
  const missing = [...PORCH_MAP_TEMPLATE.matchAll(/^## (.+)$/gm)].map(([, name]) => name).filter((name) => !new RegExp(`^## +${name}\\s*$`, 'm').test(text));
  return missing.length ? `the updated map had lost ${missing.map((name) => `"${name}"`).join(', ')}.` : null;
}
// Restores the map's earlier text, and says so. What the update left goes to the transcript, in
// case it held someone's own edit; so does the earlier text if it can't be restored.
function putMapBack(ctx, before) {
  const file = join(ctx.cwd, PORCH, PORCH_MAP);
  const keep = (what, text) => log(ctx, `_(${what})_\n\n${text.replace(/^/gm, '    ')}\n\n`);
  let left = null;
  try { left = readFileSync(file, 'utf8'); } catch {}
  if (left === before) return 'The map is as it was.';
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, before);
  } catch (err) {
    keep('the map before the update', before);
    return `The map couldn't be put back as it was (${err.message}): its earlier text is in this conversation's transcript.`;
  }
  if (left !== null) keep('the map as the unfinished update left it, not kept', left);
  return 'The map is back as it was.';
}
// Restart (or a crash) cut an update off: its checkpoint still holds the map's earlier text.
function undoInterruptedUpdate(ctx, saved) {
  if (typeof saved.mapBefore !== 'string') return;
  porchSays(ctx, `The new conversation didn't start: the room stopped during the map update.\n\n${putMapBack(ctx, saved.mapBefore)}`);
  if (ctx.logPath) return captureRound(ctx);
  try { writeCheckpoint(ctx, PORCH, { ...saved, mapBefore: undefined }); }
  catch (err) { note(ctx, `✗ Couldn't save the Porch's checkpoint: ${err.message}`, true); }
}
// ── Ideas that leave the Porch ──
// An agent queues a board from the Porch and ends the idea's line in the map with a link to the queue
// file. Once the board starts, that link becomes one to the board; if it is dropped, the link goes.
// Only that exact link is ever touched, so doing it again (a retry after Restart) changes nothing.
// Neither throws: a map that can't be written never stops a start or a drop.
function porchIdeaMoved(ctx, { id, boardRef, title }) {
  const board = resolveSourceBoard(ctx.cwd, boardRef);
  const ref = board.status === 'found' ? board.ref : boardRef;
  // A folder can't be shown in Document, so the link opens the board's first transcript.
  const opening = board.status === 'found' ? earliestTranscriptName(board.dir) : null;
  const label = String(title).replace(/\s+/g, ' ').replace(/[\\[\]]/g, '\\$&');
  const link = `[moved inside to ${label}](../${ref}/${opening ? `transcripts/${opening}` : ''})`;
  editPorchMap(ctx, (text) => text.replace(queueLink(id), () => link), `"${title}" moved inside to ${ref}`);
  const porch = siblings(ctx).find((c) => !c.stopped && c.state?.porch);
  if (porch) showHeader(porch); // its trail lists the board now
}
function porchIdeaDropped(ctx, { id, title }) {
  editPorchMap(ctx, (text) => text.replace(new RegExp(`(?:[ \\t]+[—–·→])?[ \\t]*${queueLink(id).source}`, 'g'), ''), `the queued board "${title}" was dropped`);
}
function queueLink(id) {
  const file = [id, encodeURI(id)].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`\\[(?:[^\\[\\]\\\\\\n]|\\\\.)*\\]\\(<?(?:\\.\\./|/)?discussions/queue/(?:${file})>?\\)`, 'g');
}
// Changes the map now, unless a New conversation update is running: that one's earlier text
// (mapBefore, kept in the checkpoint) is changed instead, and the map itself once the update ends.
// During a round, which may be editing the map too, the change is repeated when the round ends.
function editPorchMap(ctx, edit, what) {
  const porch = siblings(ctx).find((c) => c.state?.porch);
  const pending = { edit, what };
  if (porch?.busy) (porch.mapEdits ??= []).push(pending);
  try {
    if (porch?.mapBefore !== undefined) {
      const edited = edit(porch.mapBefore);
      if (edited === porch.mapBefore) return;
      porch.mapBefore = edited;
      return saveCheckpoint(porch, { rethrow: true });
    }
    writeMapEdit(ctx, edit);
    const saved = porch ? null : readCheckpoint(ctx, PORCH); // an update cut off by a crash, not undone yet
    if (typeof saved?.mapBefore === 'string') writeCheckpoint(ctx, PORCH, { ...saved, mapBefore: edit(saved.mapBefore) });
  } catch (err) { mapEditFailed(ctx, what, err); }
}
function writeMapEdit(ctx, edit) {
  const file = join(ctx.cwd, PORCH, PORCH_MAP);
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8'), edited = edit(text);
  if (edited !== text) writeFileSync(file, edited);
}
function repeatMapEdits(ctx) {
  const edits = ctx.mapEdits ?? [];
  delete ctx.mapEdits;
  for (const { edit, what } of edits) {
    try { writeMapEdit(ctx, edit); } catch (err) { mapEditFailed(ctx, what, err); }
  }
}
// Said on every open page, and kept in the Porch's chat when it is idle: a Start leaves its page at once.
function mapEditFailed(ctx, what, err) {
  const text = `The Porch's map couldn't be updated (${what}): ${err.message}`;
  for (const c of siblings(ctx)) if (!c.stopped) note(c, `✗ ${text}`, true);
  const porch = siblings(ctx).find((c) => !c.stopped && c.state?.porch && c.board && !c.busy);
  if (!porch) return;
  porchSays(porch, text);
  captureRound(porch);
}
// A line from agent-room in the chat and transcript, which the agents see too.
function porchSays(ctx, text) {
  const m = { speaker: 'agent-room', text };
  ctx.state.transcript.push(m);
  log(ctx, `**${m.speaker}**\n\n${text}\n\n`);
  out(ctx, text);
  toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
}
// The new conversation, in a context whose agents have fresh sessions: its chat starts with one
// line, and its transcript at the next message. Until then its checkpoint is `fresh`.
function beginPorchConversation(ctx, fresh) {
  ctx.porchFresh = fresh;
  const disabled = (fresh.disabledAgents ?? []).filter((name) => ctx.room.agents.some((a) => a.name === name));
  if (disabled.length && disabled.length < ctx.room.agents.length) ctx.state.disabledAgents = disabled;
  ctx.screen.transcript = ctx.state.transcript;
  porchSays(ctx, fresh.opening);
  showPorchMap(ctx);
  switchTo(ctx, { name: PORCH, dir: join(ctx.cwd, PORCH), title: PORCH_TITLE, continued: true });
}
// An agent switched on or off before the next message.
function savePorchFresh(ctx) {
  ctx.porchFresh = { ...ctx.porchFresh, disabledAgents: ctx.state.disabledAgents ?? [] };
  try { writeCheckpoint(ctx, PORCH, ctx.porchFresh); }
  catch (err) { note(ctx, `✗ Couldn't save the Porch's checkpoint: ${err.message}`, true); }
}

// The Porch is always there: commands that would end, move, change or summarize it are refused here,
// before any of them runs. Returns the reason, or null when `line` is not such a command for it.
const PORCH_REFUSALS = {
  close: 'can’t be closed', cancel: 'can’t be closed', delete: 'can’t be deleted',
  move: 'can’t be archived, deferred or moved', convert: 'can’t be turned into another board',
  peek: 'is never closed: open it with /porch',
  rollback: 'has no worker, so there is nothing to roll back', 'archive-rollback': 'can’t be archived',
  summary: 'has no summaries: its map does that job', autodev: 'has no auto dev',
};
function porchRefusal(ctx, line) {
  const [, command, arg] = /^\/([\w-]+)(?:\s+(\S+))?/.exec(line) ?? [];
  if (!Object.hasOwn(PORCH_REFUSALS, command ?? '')) return null;
  if (command === 'peek' && !arg) return null; // Back
  if (arg ? arg.replace(/\/+$/, '') !== PORCH : !ctx.state.porch) return null;
  return `The Porch ${PORCH_REFUSALS[command]}.`;
}

// /fresh <name> (Start fresh): new agent and worker sessions, from the discussion's handoff and
// notes and its checkpoint's latest summary (marked if it wasn't agreed). The saved sessions and
// chat are discarded: the checkpoint is replaced by one holding only that summary, so a Restart or
// Resume before the first message still briefs with it.
async function startFresh(ctx, ref) {
  const parent = join(ctx.cwd, 'discussions');
  if (!ref) return note(ctx, '✗ Name the sprint to start afresh: /fresh <name> (its folder\'s name).', true);
  if (ref.replace(/\/+$/, '') === PORCH) return newPorchConversation(ctx);
  if (ref.startsWith(`${BRAINSTORMS}/`)) return freshBrainstorm(ctx, ref);
  const d = boardRef(parent, ref);
  if (!d) return note(ctx, `✗ No sprint "${ref}" in ${parent} (sprints are folders named <date>-<title>).`, true);
  if (isClosing(ctx, d.name)) return note(ctx, `✗ ${d.name} is closing.`, true);
  const open = siblings(ctx).find((c) => c !== ctx && isBoard(c, d.name));
  if (open) { open.say?.(`/fresh ${d.name}`); return goto(ctx, open); } // it starts afresh there
  if (multi(ctx) && !fresh(ctx) && !isBoard(ctx, d.name)) return besideWith(ctx, (next) => startFresh(next, ref));
  if (d.section && !await moveBoard(ctx, ref, 'active')) return;
  const name = d.name;
  const dir = join(parent, name);
  const isRes = isResearchDir(dir);
  const isAn = !isRes && isAnalysisDir(dir);
  const isNoWorker = isRes || isAn;
  const release = await suspendTransfers(ctx, name);
  try {
  const wasNoWorker = !!ctx.state.research || !!ctx.state.analysis;
  await leaveSession(ctx, `starting the ${isRes ? 'research board' : isAn ? 'analysis board' : 'sprint'} ${name} afresh`); // saves its checkpoint first
  const summary = checkpointSummary(readCheckpoint(ctx, name));
  writeCheckpoint(ctx, name, { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(),
    discussion: { name, title: name }, ...(isRes && { research: true }), ...(isAn && { analysis: true }), fresh: true, summary, work: workOf(ctx, name) });
  if (isRes) ctx.state.research = true;
  if (isAn) ctx.state.analysis = true;
  if (isNoWorker || wasNoWorker) await defaultsForNew(ctx, { reloadAgents: true });
  switchTo(ctx, { name, dir, title: name, continued: true });
  setClosed(ctx, name, false);
  showHeader(ctx);
  ctx.freshSummary = summary;
  note(ctx, `Started ${name} afresh: your next message starts a new session there, from its ${isRes ? 'quest notes' : isAn ? 'notes and transcripts' : 'handoff and notes'}${summary ? `, with its latest summary${summary.outcome === 'agreed' ? '' : ' (not agreed)'}` : ''}. Its saved sessions and chat were discarded.`);
  deliverPendingReturns(ctx);
  } finally { release(); }
}

async function suspendTransfers(ctx, name) {
  const state = ctx.replica?.state;
  if (!state) return () => {};
  (state.reopening ??= new Set()).add(name);
  await Promise.allSettled([...(state.transfers?.get(name) ?? [])]);
  return () => state.reopening.delete(name);
}

// /fresh brainstorms/<name>: new agent sessions there, briefed from its latest summary (marked if it
// wasn't agreed) or, with none, pointed at its transcripts. Its saved sessions and chat are
// discarded: the checkpoint keeps only that summary, until the fresh session's first round.
async function freshBrainstorm(ctx, ref) {
  const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
  if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`, true);
  const { name, section, key } = b;
  const open = siblings(ctx).find((c) => c !== ctx && isBrainstorm(c, name));
  if (open) { open.say?.(`/fresh ${key}`); return goto(ctx, open); } // it starts afresh there
  if (multi(ctx) && !fresh(ctx) && !isBrainstorm(ctx, name)) return besideWith(ctx, (next) => freshBrainstorm(next, ref));
  if (section && !moveBrainstorm(ctx, ref, 'active')) return;
  const title = ctx.board && isBrainstorm(ctx, name) ? ctx.board.title : null;
  await leaveSession(ctx, `starting the brainstorm ${name} afresh`); // saves its checkpoint first
  const before = readCheckpoint(ctx, key);
  const summary = checkpointSummary(before);
  const saved = { version: 1, root: realpathSync(ctx.cwd), at: new Date().toISOString(),
    discussion: { name, title: title ?? (typeof before?.discussion?.title === 'string' ? before.discussion.title : name) }, brainstorm: true, fresh: true, summary };
  writeCheckpoint(ctx, key, saved);
  enterBrainstorm(ctx, name, saved);
  note(ctx, `Started the brainstorm ${name} afresh: your next message starts a new session there, ${summary ? `with its latest summary${summary.outcome === 'agreed' ? '' : ' (not agreed)'}` : 'pointing the agents to its transcripts'}. Its saved sessions and chat were discarded.`);
  deliverPendingReturns(ctx);
}

// /delete brainstorms/<name> (Delete): its folder (transcripts, drawings) and checkpoint are removed
// for good. Never an open brainstorm (the page disables the button too).
function deleteBrainstorm(ctx, ref) {
  const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
  if (!b) return note(ctx, `✗ No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`, true);
  const { name, section, key } = b;
  const dir = join(ctx.cwd, BRAINSTORMS, section ?? '', name);
  const fromRel = section ? `${BRAINSTORMS}/${section}/${name}` : `${BRAINSTORMS}/${name}`;
  if (siblings(ctx).some((c) => !c.stopped && isBrainstorm(c, name))) return note(ctx, `✗ ${name} is open: close it before deleting it. Nothing was deleted.`, true);
  const queueBlock = queueDeleteRefusal(ctx.cwd, dir, name);
  if (queueBlock) return note(ctx, queueBlock, true);
  const forgetStarts = prepareBoardStartsDeletion?.(ctx, fromRel);
  try { rmSync(dir, { recursive: true }); } catch (err) { return note(ctx, `✗ Couldn't delete ${name}: ${err.message}`, true); }
  forgetStarts?.();
  try { unlinkSync(checkpointFile(ctx, key)); } catch (err) { if (err.code !== 'ENOENT') note(ctx, `✗ Couldn't remove ${name}'s checkpoint: ${err.message}`, true); }
  checkpointsStore.clearCheckpointListCache();
  for (const c of siblings(ctx)) {
    if (!c.screen) continue;
    if (c.screen.peek?.path === fromRel) {
      c.screen.peek = null;
      toScreen(c, c.docs.resetEvent(c.screen));
    }
    toScreen(c, { type: 'moved', from: fromRel, to: null });
  }
  invalidateTrails(ctx);
  onBoardDeleted(ctx, { dir, ref: fromRel, title: name });
  showHeader(ctx);
  note(ctx, `Deleted the brainstorm ${name}: its folder and checkpoint are gone.`);
}

// /delete <name|archive/<name>|deferred/<name>> (Delete): for a closed research or analysis board (any section)
// or a closed sprint / workbench in archive/ or deferred/ only.
async function deleteResearch(ctx, ref) {
  const parent = join(ctx.cwd, 'discussions');
  const d = boardRef(parent, ref);
  if (!d) return note(ctx, `✗ No board "${ref}" in ${parent}.`, true);
  const dir = join(parent, d.section ?? '', d.name);
  const research = isResearchDir(dir);
  const analysis = !research && isAnalysisDir(dir);
  const workbench = !research && !analysis && isWorkbenchDir(dir);
  const kindKey = research ? 'research' : analysis ? 'analysis' : workbench ? 'workbench' : 'sprint';
  const noWorker = !hasWorker(kindKey);
  const kind = research ? 'research board' : analysis ? 'analysis board' : workbench ? 'workbench' : 'sprint';
  if (!noWorker && !d.section) {
    return note(ctx, `✗ ${d.name} is active: archive or defer it before deleting it. Nothing was deleted.`, true);
  }
  const rollbacks = boardsRoomOf(ctx).rollbacks;
  const refusal = () => {
    if (!existsSync(dir)) return `✗ No board "${ref}" in ${parent}.`;
    if (isClosing(ctx, d.name)) return `✗ ${d.name} is closing.`;
    if (!closedBoards(ctx).includes(d.name) || siblings(ctx).some((c) => !c.stopped && isBoard(c, d.name))) {
      return `✗ ${d.name} is open: close it before deleting it. Nothing was deleted.`;
    }
    const queueBlock = queueDeleteRefusal(ctx.cwd, dir, d.name);
    if (queueBlock) return queueBlock;
    if (!noWorker) {
      const rollback = rollbacks.get(d.name);
      if (rollback && ['queued', 'running'].includes(rollback.status)) {
        return `✗ ${d.name} has a rollback ${rollback.status}: wait for it to finish before deleting it. Nothing was deleted.`;
      }
      if (boardsWorkshop.hasBoardTask(ctx, d.name)) {
        return `✗ ${d.name} has a worker task running or queued: wait for it to finish before deleting it. Nothing was deleted.`;
      }
    }
    return null;
  };
  const before = refusal();
  if (before) return note(ctx, before, true);
  if (!noWorker) {
    let presence;
    try { presence = await workerFacts.lanePresence(ctx, d.name); }
    catch (err) {
      return note(ctx, `✗ Can't check worker state for ${d.name}: ${err.message}. Nothing was deleted.`, true);
    }
    const { hasBranch, hasWorktree, branch, path } = presence;
    if (hasBranch || hasWorktree) {
      const what = hasBranch && hasWorktree ? `worker branch ${branch} and worktree` : hasBranch ? `worker branch ${branch}` : `worker worktree (${path})`;
      return note(ctx, `✗ ${d.name} still has a ${what}: make it active (and resume it) to use Merge and Close or Close and Discard first. Nothing was deleted.`, true);
    }
    const after = refusal();
    if (after) return note(ctx, after, true);
  }
  const fromRel = d.section ? `discussions/${d.section}/${d.name}` : `discussions/${d.name}`;
  const forgetStarts = prepareBoardStartsDeletion?.(ctx, fromRel);
  try { rmSync(dir, { recursive: true }); } catch (err) { return note(ctx, `✗ Couldn't delete ${d.name}: ${err.message}`, true); }
  forgetStarts?.();
  try { unlinkSync(checkpointFile(ctx, d.name)); } catch (err) { if (err.code !== 'ENOENT') note(ctx, `✗ Couldn't remove ${d.name}'s checkpoint: ${err.message}`, true); }
  setClosed(ctx, d.name, false);
  clearMerged(ctx, d.name);
  rollbacks.delete(d.name);
  checkpointsStore.clearCheckpointListCache();
  for (const c of siblings(ctx)) {
    if (!c.screen) continue;
    if (c.screen.peek?.path === fromRel) {
      c.screen.peek = null;
      toScreen(c, c.docs.resetEvent(c.screen));
    }
    toScreen(c, { type: 'moved', from: fromRel, to: null });
  }
  invalidateTrails(ctx);
  onBoardDeleted(ctx, { dir, ref: fromRel, title: d.name });
  showHeader(ctx);
  note(ctx, `Deleted the ${kind} ${d.name}: its folder and checkpoint are gone.`);
}

// On the screen: `run` in a new context beside the open discussions, which the window then shows.
// If it fails, the empty context closes again.
async function besideWith(ctx, run) {
  const next = await openBeside(ctx);
  try { await run(next); } catch (err) { closeContext(next); throw err; }
  if (fresh(next)) return closeContext(next); // nothing opened there (its note says why)
  goto(ctx, next);
}

// Ends this room's discussion session (Resume, Start fresh, New discussion, Close): its checkpoint
// is saved, a last line goes in its transcript, which is then closed; the chat clears and the
// discussion agents get fresh CLI sessions. The worker session goes with the session that ends
// (detachWorker): the context's next worker task starts a fresh one, or Resume's own.
function endSession(ctx, why, onReset = null) {
  log(ctx, `_(session ended: ${why})_\n\n`);
  saveCheckpoint(ctx); // the latest checkpoint stays: Resume continues from it
  detachWorker(ctx); // its worker session goes with it; this context's worker starts a fresh one
  ctx.lastRound = null;
  ctx.freshSummary = null;
  for (const a of ctx.room.agents) if (a.reset) { a.reset(); onReset?.(a); }
  const { state, screen } = ctx;
  state.transcript.length = 0; // emptied in place: the room and the screen hold this array
  for (const a of ctx.room.agents) state.seen.set(a.name, 0);
  state.summaries = 0;
  delete state.disabledAgents;
  state.briefing = null;
  state.brainstorm = false;
  delete state.porch;
  delete ctx.porchFresh;
  state.workbench = false;
  state.research = false;
  state.analysis = false;
  delete state.researchKind;
  boardsWorkshop.endBoardWork(ctx); // Resume, Start fresh, New discussion and New brainstorm end an auto dev run
  Object.assign(screen, { doc: null, thinking: null, status: null, peek: null });
  ctx.logPath = null;
  ctx.pendingLog = '';
  ctx.agentsStarted = false;
  ctx.shownReturns = null;
}

// Makes `next` (or no discussion) the one in use. The one it replaces is remembered for the header's
// "← back to …" link, until the next message opens a discussion.
function switchTo(ctx, next) {
  const was = ctx.board;
  ctx.closedBriefing = false;
  ctx.screen.peek = null; // a peek ends when a discussion becomes the one in use
  if (was && was.dir !== next?.dir) {
    ctx.previous = { name: was.name, title: was.title };
    ctx.shownReturns = null;
  }
  if (next && ctx.previous?.name === next.name) ctx.previous = null; // went back to it
  ctx.board = next;
  ctx.screen.working = boardsWorkshop.runningWorkerName(ctx, ownerOf(ctx));
  showHeader(ctx);
  toScreen(ctx, ctx.docs.resetEvent(ctx.screen)); // open pages start over with the empty chat
}

// /new (New discussion): between rounds, like every command. The discussion session ends (its
// checkpoint is kept); the next message names and creates the new discussion, as in a fresh room. Nothing is
// created until then. A running task keeps its target, log and session; the new discussion uses
// this folder’s launch defaults.
// A new terminal discussion or brainstorm starts with this folder’s launch defaults.
async function defaultsForNew(ctx, { reloadAgents = false, agents = null } = {}) {
  if (!ctx.agentSpecs || !ctx.workerSpec) return; // a room built directly with in-memory agents
  const launch = roomDefaults(ctx);
  const workerSpec = launch.worker, agentSpecs = agents ?? launch.agents;
  const worker = parseSpec(workerSpec, true);
  if (!reloadAgents && workerSpec === ctx.workerSpec && agentSpecs === ctx.agentSpecs) return;
  const sessions = new Map();
  if (worker) sessions.set(`worker:${worker.name}`, workerSpec === ctx.workerSpec ? ctx.sessions.get(`worker:${worker.name}`) ?? {} : {});
  const state = { ...ctx.state, seen: new Map() };
  const next = { ...ctx, board: null, agentSpecs, workerSpec, sessions, state };
  const loaded = await load(next, new URL(import.meta.url).search);
  Object.assign(ctx, { room: loaded.room, worker: loaded.worker, makeWorker: loaded.makeWorker, closingStatement: loaded.closingStatement, rulebooks: loaded.rulebooks, agentSpecs, workerSpec, sessions, state });
  wire(ctx);
}
async function newSprint(ctx) {
  if (!canCreateKind('sprint', readRoomType(ctx.cwd))) return note(ctx, '✗ Sprints are not used in a data-analysis room: use an analysis board (/analysis), research board (/research), or brainstorm (/brainstorm).', true);
  const was = ctx.board, ref = refOf(ctx), kind = boardKindFromState(ctx.state), brain = !!ctx.state.brainstorm, wasSpecial = rulebookForKind(kind) !== 'discussing';
  if (!was && !ctx.logPath && kind === 'sprint') return note(ctx, 'No sprint started yet: your next message starts a new one.');
  if (ctx.logPath || kind !== 'sprint') endSession(ctx, 'starting a new sprint');
  await defaultsForNew(ctx, { reloadAgents: wasSpecial });
  if (was && !brain && ctx.screen.worker.length) {
    const view = { owner: ownerOf(ctx), note: `New sprint: ${was.name} keeps its worker session; its tasks still running or queued finish there and report to it. The new sprint's worker starts a fresh session.` };
    ctx.screen.worker.push(view);
    toScreen(ctx, { type: 'work', message: view });
  }
  switchTo(ctx, null);
  note(ctx, `New sprint: your next message names it and starts it.${ref ? ` To go back, /resume ${ref}.` : ''}`);
}

// /brainstorm (New brainstorm): a conversation like a discussion's, with the same agents, turns and
// PASS rules. Its first message names it, as a discussion's does, in brainstorms/<date>-<title>/
// (transcripts/, and drawings/ if agents draw), and it saves checkpoints like a discussion (with no
// worker part). No worker tasks, Attach, auto dev or automatic summary; Turn into a discussion
// (/convert) makes it a discussion. In place, it ends the session in use as New discussion does.
async function newBrainstorm(ctx) {
  const was = refOf(ctx), kind = boardKindFromState(ctx.state), wasSpecial = rulebookForKind(kind) !== 'discussing';
  if (ctx.logPath || kind !== 'sprint') endSession(ctx, 'starting a brainstorm');
  await defaultsForNew(ctx, { reloadAgents: wasSpecial });
  ctx.state.brainstorm = true;
  ctx.state.brainstormId = randomBytes(12).toString('hex');
  ctx.pendingLog = '';
  switchTo(ctx, null);
  note(ctx, `New brainstorm: your next message names it and starts it, in ${BRAINSTORMS}/.${was ? ` To go back, /resume ${was}.` : ''}`);
}

// /workbench (New workbench): a worker-only board for one small fix, stored in discussions/<date>-<title>/
// with a .workbench marker. Its first message gives the title, creates the folder and goes straight to the worker.
async function newWorkbench(ctx) {
  if (!canCreateKind('workbench', readRoomType(ctx.cwd))) return note(ctx, '✗ Workbenches are not used in a data-analysis room: use an analysis board (/analysis), research board (/research), or brainstorm (/brainstorm).', true);
  const was = refOf(ctx), kind = boardKindFromState(ctx.state), wasSpecial = rulebookForKind(kind) !== 'discussing';
  if (ctx.logPath || kind !== 'sprint') endSession(ctx, 'starting a workbench');
  await defaultsForNew(ctx, { reloadAgents: wasSpecial });
  ctx.state.workbench = true;
  ctx.pendingLog = '';
  switchTo(ctx, null);
  note(ctx, `New workbench: your first message names it and goes straight to the worker.${was ? ` To go back, /resume ${was}.` : ''}`);
}

// /research (New research): a research board stored in discussions/<date>-<title>/ with a .research
// marker. Agents receive citizenship + group-chat + researching; no worker, no auto dev, no automatic summary.
async function newResearch(ctx) {
  const was = refOf(ctx);
  if (ctx.logPath || boardKindFromState(ctx.state) !== 'sprint') endSession(ctx, 'starting a research board');
  ctx.state.research = true;
  await defaultsForNew(ctx, { reloadAgents: true });
  ctx.pendingLog = '';
  switchTo(ctx, null);
  note(ctx, `New research board: your first message names it and starts it.${was ? ` To go back, /resume ${was}.` : ''}`);
}

// /analysis (New analysis): an analysis board stored in discussions/<date>-<title>/ with a .analysis
// marker. Agents receive citizenship + group-chat + analyzing; no worker, no auto dev, no automatic summary.
async function newAnalysis(ctx) {
  if (!canCreateKind('analysis', readRoomType(ctx.cwd))) return note(ctx, '✗ Analysis boards are only for data-analysis rooms (set type: data-analysis in room.md).', true);
  const was = refOf(ctx);
  if (ctx.logPath || boardKindFromState(ctx.state) !== 'sprint') endSession(ctx, 'starting an analysis board');
  ctx.state.analysis = true;
  await defaultsForNew(ctx, { reloadAgents: true });
  ctx.pendingLog = '';
  switchTo(ctx, null);
  note(ctx, `New analysis board: your first message names it and starts it.${was ? ` To go back, /resume ${was}.` : ''}`);
}


// Sends this context's pages to another one (the window switches discussion).
const goto = (ctx, target) => toScreen(ctx, { type: 'goto', url: pageOf(target) });
async function openBeside(ctx) {
  const room = boardsRoomOf(ctx);
  let tag;
  do tag = `d${++room.contexts}`; while (ctx.hub.rooms.has(`${baseKey(ctx)}#${tag}`));
  const launch = roomDefaults(ctx);
  const { ctx: next } = await ctx.hub.addRoom(ctx.cwd, { agents: launch.agents, worker: launch.worker, context: tag });
  next.creationOrigin = ctx;
  showHeader(ctx);
  return next;
}

// Opens a board in a new context (as Resume does) without switching or closing any other context.
// If already open in a sibling context, returns that context with existing: true.
async function openBoardInNewContext(ctx, ref) {
  if (!ctx.hub?.addRoom) throw new Error('This server cannot open another board context.');
  let resumeArg, targetName, isBrain;
  if (ref.startsWith(`${BRAINSTORMS}/`)) {
    const b = brainstormDirRef(join(ctx.cwd, BRAINSTORMS), ref);
    if (!b) throw Object.assign(new Error(`No brainstorm "${ref}" in ${join(ctx.cwd, BRAINSTORMS)}.`), { status: 404 });
    resumeArg = ref;
    targetName = b.name;
    isBrain = true;
  } else {
    const inner = ref.startsWith('discussions/') ? ref.slice('discussions/'.length) : ref;
    const parent = join(ctx.cwd, 'discussions');
    const d = boardRef(parent, inner);
    if (!d) throw Object.assign(new Error(`No board "${ref}" in ${parent}.`), { status: 404 });
    if (isClosing(ctx, d.name)) throw Object.assign(new Error(`${d.name} is closing.`), { status: 409 });
    resumeArg = inner;
    targetName = d.name;
    isBrain = false;
  }
  const existing = siblings(ctx).find((c) => !c.stopped && (isBrain ? isBrainstorm(c, targetName) : isBoard(c, targetName)));
  if (existing) return { ctx: existing, existing: true };
  const next = await openBeside(ctx);
  try {
    await resumeBoard(next, resumeArg);
  } catch (err) {
    closeContext(next);
    throw err;
  }
  if (fresh(next)) {
    closeContext(next);
    throw Object.assign(new Error(`Could not open ${ref}.`), { status: 409 });
  }
  showHeader(next);
  return { ctx: next, existing: false };
}
// Ends context `c` (its agents stop; its queued worker tasks are dropped and reported by stopRoom).
// Its pages go to `to`.
function closeContext(c, to) {
  if (to) goto(c, to);
  c.say?.('/quit');
}

// Whether /new, /porch, /brainstorm, /workbench, /research or /analysis on the screen opens a new board beside this
// one rather than reusing an empty, idle board in place. Shared with cli.mjs so only beside
// creations bypass the input queue.
const BOARD_CREATION_COMMANDS = new Set(['/new', '/porch', '/brainstorm', '/workbench', '/research', '/analysis']);
const opensBeside = (ctx) => !fresh(ctx) || !!ctx.busy;
const runsAtOnce = (command, ctx) => BOARD_CREATION_COMMANDS.has(command) && opensBeside(ctx);

// /new on the screen: the discussion (or brainstorm) in use stays open. A new brainstorm not
// started yet becomes the new discussion instead (unless this board is busy).
async function newSprintBeside(ctx) {
  if (!canCreateKind('sprint', readRoomType(ctx.cwd))) return note(ctx, '✗ Sprints are not used in a data-analysis room: use an analysis board (/analysis), research board (/research), or brainstorm (/brainstorm).', true);
  const kind = boardKindFromState(ctx.state);
  if (!opensBeside(ctx) && kind !== 'sprint') {
    const wasSpecial = kind === 'research' || kind === 'analysis';
    endSession(ctx, 'starting a new sprint');
    await defaultsForNew(ctx, { reloadAgents: wasSpecial });
    switchTo(ctx, null);
    return note(ctx, 'New sprint: your next message names it and starts it.');
  }
  if (!opensBeside(ctx)) return note(ctx, 'No sprint started yet: your next message starts a new one.');
  const next = await openBeside(ctx);
  goto(ctx, next);
  note(ctx, `New sprint: ${ctx.board?.name ?? 'this one'} stays open (${ctx.state.brainstorm ? 'Brainstorms: Go to' : 'Sprints: Continue'} shows it again).`);
}
// /brainstorm on the screen: beside the open discussions and brainstorms (in this context if it is empty and not busy).
async function newBrainstormBeside(ctx) {
  if (!opensBeside(ctx)) return newBrainstorm(ctx);
  const next = await openBeside(ctx);
  await newBrainstorm(next);
  goto(ctx, next);
}
// /workbench on the screen: beside the open boards (in this context if it is empty and not busy).
async function newWorkbenchBeside(ctx) {
  if (!canCreateKind('workbench', readRoomType(ctx.cwd))) return note(ctx, '✗ Workbenches are not used in a data-analysis room: use an analysis board (/analysis), research board (/research), or brainstorm (/brainstorm).', true);
  if (!opensBeside(ctx)) return newWorkbench(ctx);
  const next = await openBeside(ctx);
  await newWorkbench(next);
  goto(ctx, next);
}
// /research on the screen: beside the open boards (in this context if it is empty and not busy).
async function newResearchBeside(ctx) {
  if (!opensBeside(ctx)) return newResearch(ctx);
  const next = await openBeside(ctx);
  await newResearch(next);
  goto(ctx, next);
}
// /analysis on the screen: beside the open boards (in this context if it is empty and not busy).
async function newAnalysisBeside(ctx) {
  if (!canCreateKind('analysis', readRoomType(ctx.cwd))) return note(ctx, '✗ Analysis boards are only for data-analysis rooms (set type: data-analysis in room.md).', true);
  if (!opensBeside(ctx)) return newAnalysis(ctx);
  const next = await openBeside(ctx);
  await newAnalysis(next);
  goto(ctx, next);
}
// /close (Close discussion): this discussion (or brainstorm or workbench or research or analysis board) closes; the others stay open. The last
// one open ends its session instead, leaving an empty room, as New discussion does in the terminal.
async function closeBoard(ctx) {
  if (!ctx.state.brainstorm && ctx.board) return closeNamedBoard(ctx, ctx.board.name);
  const hold = boardsWorkshop.workerHold(ctx);
  if (hold) return note(ctx, `✗ This can't be closed yet: ${hold}.`, true);
  const others = siblings(ctx).filter((c) => c !== ctx);
  const roomType = readRoomType(ctx.cwd);
  const dataAnalysis = roomType === 'data-analysis';
  const kind = boardKindFromState(ctx.state);
  const isDefaultEmpty = isDefaultEmptyBoard({ kind, roomType, started: !fresh(ctx) });
  if ((!others.length || !multi(ctx)) && isDefaultEmpty)
    return note(ctx, 'Nothing to close: no board is open here.');
  if (others.length && multi(ctx) && ctx.replicaOwner) return note(ctx, `✗ ${REPLICA_OWNER_KEEP_OPEN}`, true);
  const liveSummary = (ctx.state?.transcript ?? []).findLast((m) => m.speaker === 'Summary' && m.outcome);
  const closingBrainstorm = ctx.state.brainstorm && ctx.board ? {
    dir: ctx.board.dir,
    ref: folderOf(ctx),
    title: ctx.board.title,
    kind: 'brainstorm',
    summary: liveSummary
      ? { text: liveSummary.text, outcome: liveSummary.outcome, by: liveSummary.by }
      : checkpointSummary(readCheckpoint(ctx, keyOf(ctx))),
  } : null;
  if (!others.length || !multi(ctx)) {
    const was = ctx.board, brain = kind === 'brainstorm', wb = kind === 'workbench', res = kind === 'research', an = kind === 'analysis';
    if (ctx.logPath || kind !== 'sprint') endSession(ctx, brain ? 'closing the brainstorm' : wb ? 'closing the workbench' : res ? 'closing the research board' : an ? 'closing the analysis board' : 'closing the sprint');
    if (dataAnalysis) {
      ctx.state.analysis = true;
      await defaultsForNew(ctx, { reloadAgents: true });
    }
    invalidateTrails(ctx);
    switchTo(ctx, null);
    if (closingBrainstorm) {
      try { onBoardClosed(ctx, closingBrainstorm); }
      catch (err) { note(ctx, `✗ Closed ${closingBrainstorm.title}, but could not send the result back (${err.message || err}).`, true); }
    }
    return note(ctx, was ? `Closed ${was.name}; its checkpoint is kept. To go back, Resume it in ${brain ? 'Brainstorms' : 'Explorer'}.` : wb ? 'Closed the workbench.' : res ? 'Closed the research board.' : an ? 'Closed the analysis board.' : 'Closed the brainstorm.');
  }
  invalidateTrails(ctx);
  closeContext(ctx, others[0]);
  if (closingBrainstorm) {
    try { onBoardClosed(others[0], closingBrainstorm); }
    catch (err) { note(others[0], `✗ Closed ${closingBrainstorm.title}, but could not send the result back (${err.message || err}).`, true); }
  }
}

const REPLICA_OWNER_KEEP_OPEN = 'This board holds the room\'s replication (its peers and storage): it stays open while others are. Close them first, or Quit room.';

function cancelCreationRefusal(ctx) {
  const others = siblings(ctx).filter((c) => c !== ctx && !c.stopped);
  if (others.length && ctx.replicaOwner) return REPLICA_OWNER_KEEP_OPEN;
  return null;
}

function cancelCreation(ctx) {
  if (!fresh(ctx) || ctx.openingWorkbench || (ctx.input?.pending ?? 0) > 0) return;
  const refusal = cancelCreationRefusal(ctx);
  if (refusal) return note(ctx, `✗ ${refusal}`, true);
  const others = siblings(ctx).filter((c) => c !== ctx && !c.stopped);
  if (others.length) {
    ctx.stopped = true;
    showHeader(ctx);
    return closeContext(ctx, others.includes(ctx.creationOrigin) ? ctx.creationOrigin : others[0]);
  }
  if (canCancelSingle(boardKindFromState(ctx.state), readRoomType(ctx.cwd))) return closeBoard(ctx);
}

// Narrow Schedule-facing interface owned by Boards: lists non-workbench boards, resolves a board
// ref's kind, inspects a research board's status/agents, and starts or resumes a scheduled run.
function listSchedulableBoards(ctx) {
  const parent = join(ctx.cwd, 'discussions');
  if (!existsSync(parent)) return [];
  const savedTitles = new Map(checkpoints(ctx).map((c) => [c.name, c.title]));
  const titleFor = (name) => savedTitles.get(name) ?? name.replace(/^\d{4}-\d{2}-\d{2}-/, '').replace(/-/g, ' ');
  const scan = (dir, section) => {
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && DATED.test(e.name) && boardKindAt(join(dir, e.name)) !== 'workbench')
      .map((e) => ({ ref: section ? `${section}/${e.name}` : e.name, name: e.name, title: titleFor(e.name), section }))
      .sort((a, b) => b.name.localeCompare(a.name));
  };
  return [
    ...scan(parent, null),
    ...SECTIONS.flatMap((s) => scan(join(parent, s), s)),
  ];
}

function boardKindOfRef(ctx, ref) {
  if (!ref) return null;
  const parent = join(ctx.cwd, 'discussions');
  const d = boardRef(parent, ref);
  if (!d) return null;
  return boardKindAt(join(parent, d.section ?? '', d.name));
}

function resolveDiscussionRef(ctx, boardName) {
  if (!boardName) return null;
  const parent = join(ctx.cwd, 'discussions');
  const ref = [boardName, ...SECTIONS.map((section) => `${section}/${boardName}`)]
    .find((candidate) => boardRef(parent, candidate));
  return ref ? { parent, ref, dir: join(parent, ref) } : null;
}

function inspectResearchBoard(ctx, boardName) {
  const located = resolveDiscussionRef(ctx, boardName);
  const open = boardName ? siblings(ctx).find((c) => !c.stopped && isBoard(c, boardName)) : null;
  const saved = boardName ? readCheckpoint(ctx, boardName) : null;
  const specs = open?.agentSpecs ?? saved?.agentSpecs ?? roomDefaults(ctx).agents ?? ctx.agentSpecs ?? '';
  const configured = specs.split(',').filter(Boolean).map((s) => parseSpec(s));
  const disabled = (open ? open.state : saved?.state)?.disabledAgents ?? [];
  const agents = (open?.room.agents ?? configured)
    .filter(({ name }) => !disabled.includes(name))
    .map(({ name, provider }) => ({
      name,
      provider,
      model: configured.find((a) => a.name === name && a.provider === provider)?.model ?? '',
    }));
  return {
    exists: !boardName || !!located,
    isResearch: !boardName || (!!located && boardKindAt(located.dir) === 'research'),
    busy: !!open?.busy,
    title: boardName ? (open?.board?.title || saved?.discussion?.title || boardName) : null,
    agents,
  };
}

async function runScheduledResearchBoard(ctx, { board, title, prompt, researchKind, loadRoom = load, onBoardCreated, onFirstTurn, beforeLap }) {
  let runCtx = null;
  let createdBeside = false;
  try {
    const located = resolveDiscussionRef(ctx, board);
    if (board && (!located || boardKindAt(located.dir) !== 'research')) {
      throw new Error(`Research board ${board} is no longer research.`);
    }
    const open = board && siblings(ctx).find((c) => !c.stopped && isBoard(c, board));
    if (open?.busy) {
      return { status: 'skipped', reason: `${board} has a round or summary in progress`, boardName: open.board?.name ?? board, boardTitle: open.board?.title ?? null };
    }
    if (open) {
      runCtx = open;
    } else if (ctx.hub?.addRoom) {
      runCtx = await openBeside(ctx);
      createdBeside = true;
      if (board) {
        await resumeBoard(runCtx, located.ref, { loadRoom });
        if (!isBoard(runCtx, board)) throw new Error(`Could not resume research board ${board}.`);
      } else await newResearch(runCtx);
    } else {
      const state = { transcript: [], seen: new Map(), research: true }, sessions = new Map();
      runCtx = { ...ctx, state, sessions, board: null, programs: { running: new Set(), stopping: false },
        screen: { clients: new Set(), transcript: state.transcript, worker: [] }, lastRound: null, logPath: null,
        checkpointError: null, hub: null, noScreen: true };
      boardsWorkshop.shareWorkerTab(runCtx);
      Object.assign(runCtx, await loadRoom(runCtx, `?sched=${Date.now()}`), { state, sessions, usage: ctx.usage });
      wire(runCtx);
      if (board) {
        await resumeBoard(runCtx, located.ref, { loadRoom });
        if (!isBoard(runCtx, board)) throw new Error(`Could not resume research board ${board}.`);
      }
    }
    if (runCtx.busy) {
      return { status: 'skipped', reason: `${board} has a round or summary in progress`, boardName: runCtx.board?.name ?? board ?? null, boardTitle: runCtx.board?.title ?? null };
    }
    if (!runCtx.logPath) {
      const suggestTitle = runCtx.suggestTitle;
      if (!board && title) runCtx.suggestTitle = async () => ({ title });
      chooseResearchKind(runCtx, researchKind);
      let opened;
      try { opened = await openBoard(runCtx, prompt); } finally { runCtx.suggestTitle = suggestTitle; }
      if (!opened) throw new Error('Could not create the research board or transcript.');
    }
    if (!board && runCtx.board?.name) onBoardCreated?.(runCtx.board.name);
    const result = await runRound(prompt, runCtx, {
      speaker: 'Scheduler',
      onFirstTurn() {
        onFirstTurn?.({ boardName: runCtx.board.name, boardTitle: runCtx.board.title || runCtx.board.name });
      },
      beforeLap: async (lap) => {
        const activeProviders = [...new Set(runCtx.room.agents.filter((a) => !(runCtx.state.disabledAgents ?? []).includes(a.name)).map((a) => a.provider))];
        return beforeLap?.({
          lap,
          activeProviders,
          fetchQuota: async () => {
            const q = await runCtx.usage.fetchQuota();
            refreshQuota(runCtx, q).catch(() => {});
            return q;
          },
          checkQuotaFloor: (q, providers, floor, opts) => runCtx.usage.checkQuotaFloor(q, providers, floor, opts),
        }) ?? null;
      },
    });
    const status = result?.stoppedReason ? 'stopped' : result?.failedError ? 'failed' : 'ran';
    const reason = result?.stoppedReason ?? result?.failedError ?? null;
    saveCheckpoint(runCtx);
    return { status, reason, boardName: runCtx.board?.name ?? board ?? null, boardTitle: runCtx.board?.title ?? null };
  } catch (err) {
    if (createdBeside && runCtx && !runCtx.stopped && fresh(runCtx)) closeContext(runCtx);
    return { status: 'failed', reason: err.message, boardName: runCtx?.board?.name ?? null, boardTitle: runCtx?.board?.title ?? null };
  }
}

function boardUrlForRef(ctx, boardRef) {
  if (!boardRef) return null;
  const existing = siblings(ctx).find((c) => !c.stopped && (folderOf(c) === boardRef || refOf(c) === boardRef));
  return existing ? pageOf(existing) : null;
}

function inspectQueuedTarget(ctx, { kind, pendingBoardRef = null } = {}) {
  const open = pendingBoardRef
    ? siblings(ctx).find((c) => !c.stopped && (folderOf(c) === pendingBoardRef || refOf(c) === pendingBoardRef))
    : null;
  const cpKey = pendingBoardRef
    ? (pendingBoardRef.startsWith('discussions/') ? pendingBoardRef.slice('discussions/'.length) : pendingBoardRef)
    : null;
  const saved = pendingBoardRef && !open ? readCheckpoint(ctx, cpKey) : null;
  if (kind === 'workbench') {
    const spec = open?.workerSpec ?? saved?.workerSpec ?? roomDefaults(ctx).worker ?? ctx.workerSpec ?? 'claude';
    const parsed = parseSpec(spec, true);
    return { agents: [{ name: parsed.name, provider: parsed.provider, model: parsed.model ?? '' }] };
  }
  const specs = open?.agentSpecs ?? saved?.agentSpecs ?? roomDefaults(ctx).agents ?? ctx.agentSpecs ?? '';
  const configured = specs.split(',').filter(Boolean).map((s) => parseSpec(s));
  const disabled = (open ? open.state : saved?.state)?.disabledAgents ?? [];
  const agents = (open?.room?.agents ?? configured)
    .filter(({ name }) => !disabled.includes(name))
    .map(({ name, provider, model }) => ({
      name,
      provider,
      model: model ?? configured.find((a) => a.name === name && a.provider === provider)?.model ?? '',
    }));
  return { agents };
}

async function startQueueBoard(ctx, { queuedBoard, pendingBoardRef = null, scheduled = false, sendBack = false, delegatedAppointmentId = null, beforeLap = null, onFirstTurn = null, onBoardCreated, onBeforeSend, onAccepted, onRefused, sendToBoard }) {
  let targetCtx = null;
  let createdBeside = false;
  const delegated = scheduled && typeof delegatedAppointmentId === 'string';
  if (pendingBoardRef) {
    const existing = siblings(ctx).find((c) => !c.stopped && (folderOf(c) === pendingBoardRef || refOf(c) === pendingBoardRef));
    if (existing) {
      targetCtx = existing;
    } else {
      const { ctx: opened } = await openBoardInNewContext(ctx, pendingBoardRef);
      targetCtx = opened;
      if (targetCtx.board) {
        const alreadyStarted = hasRecordedTranscriptTurn(targetCtx.board.dir);
        if (alreadyStarted) {
          targetCtx.board.continued = true;
        } else if (!targetCtx.logPath && !existsSync(join(targetCtx.board.dir, 'closing-statement.md')) && !readCheckpoint(targetCtx, keyOf(targetCtx))) {
          targetCtx.board.continued = false;
        }
      }
    }
  } else {
    if (!ctx.hub?.addRoom) throw new Error('Starting queued boards requires multi-board room support.');
    targetCtx = await openBeside(ctx);
    createdBeside = true;
    try {
      if (queuedBoard.kind === 'brainstorm') await newBrainstorm(targetCtx);
      else if (queuedBoard.kind === 'workbench') await newWorkbench(targetCtx);
      else if (queuedBoard.kind === 'research') {
        await newResearch(targetCtx);
        chooseResearchKind(targetCtx, queuedBoard.researchKind);
      } else if (queuedBoard.kind === 'analysis') {
        if (!targetCtx.state.analysis) await newAnalysis(targetCtx);
      }
      const fromRef = typeof queuedBoard.from === 'string' ? queuedBoard.from.trim() : '';
      let continuedFrom = null;
      if (fromRef) {
        const resolved = resolveSourceBoard(ctx.cwd, fromRef);
        continuedFrom = resolved.status === 'found'
          ? { from: fromRef, status: 'verified', transcript: earliestTranscriptName(resolved.dir) }
          : { from: fromRef, status: resolved.status, transcript: null };
      }
      const prevSuggest = targetCtx.suggestTitle;
      if (queuedBoard.title) targetCtx.suggestTitle = async () => ({ title: queuedBoard.title });
      let opened;
      try {
        opened = await openBoard(targetCtx, queuedBoard.body, undefined, { continuedFrom, delegated });
      } finally {
        targetCtx.suggestTitle = prevSuggest;
      }
      if (!opened || !targetCtx.board) {
        if (createdBeside && !targetCtx.stopped && fresh(targetCtx)) closeContext(targetCtx);
        throw new Error(`Could not create the ${kindLabel(queuedBoard.kind)} board.`);
      }
    } catch (err) {
      if (createdBeside && targetCtx && !targetCtx.stopped && fresh(targetCtx)) closeContext(targetCtx);
      throw err;
    }
    const createdRef = folderOf(targetCtx);
    onBoardCreated?.(createdRef);
  }
  const boardRefValue = folderOf(targetCtx);
  if (pendingBoardRef && delegated) initializeBoardStarts?.(targetCtx, boardRefValue, { fresh: false, delegated });
  const fromRef = typeof queuedBoard.from === 'string' ? queuedBoard.from.trim() : '';
  let openingReturn = null;
  if (sendBack && fromRef && targetCtx.board?.dir) {
    const record = registerReturn(ctx, {
      parentRef: fromRef,
      childDir: targetCtx.board.dir,
      childRef: boardRefValue,
      childTitle: targetCtx.board.title || queuedBoard.title,
      delegated: scheduled && delegatedAppointmentId ? { appointmentId: delegatedAppointmentId, kind: queuedBoard.kind } : null,
    });
    if (record?.status === 'waiting' && record.delegated && !record.delegated.started
      && record.delegated.appointmentId === delegatedAppointmentId) {
      openingReturn = delegatedOpeningReturn(targetCtx, record.id, record.delegated.kind);
    }
  } else if (pendingBoardRef && !sendBack && boardRefValue) {
    removeWaitingForChild(ctx, boardRefValue);
  }
  onBeforeSend?.(boardRefValue);
  const sendResult = await sendToBoard(targetCtx, queuedBoard, {
    scheduled,
    beforeLap,
    onFirstTurn,
    openingReturn,
    onAccepted: () => {
      if (queuedBoard.kind !== 'workbench') openingReturn?.accept();
      onAccepted?.(boardRefValue);
    },
    onRefused: () => onRefused?.(boardRefValue),
  });
  const url = pageOf(targetCtx);
  if (!scheduled && targetCtx !== ctx && ctx.screen) goto(ctx, targetCtx);
  return { boardRef: boardRefValue, url, alreadyAccepted: false, ...(sendResult?.completion ? { completion: sendResult.completion } : {}) };
}

// Narrow LaneActions-facing port owned by Boards: resolves sprints, checks closed state,
// maps a room context to its lane, locates open boards, counts active rounds, clears worker
// sessions (live + checkpoint), and closes named boards.
// Schedule's narrow Boards facts for a summary's delegated follow-up: this board's ref and title,
// and whether a queued board's `from:` names it (its ref, or a reference resolving to its folder).
function currentBoardFacts(ctx) {
  return { ref: folderOf(ctx), title: ctx.board?.title || null };
}
function boardStartIdentity(ctx, ref, transcript = null) {
  const board = resolveSourceBoard(ctx.cwd, ref, { transcript });
  // Agents book a start in an agreed summary, so never from the Porch, which has none.
  if (board.status !== 'found' || !boardKinds.hasAgents(board.kind) || !boardKinds.allowsManualSummary(board.kind)) return null;
  return { ref: board.ref, dir: board.dir, transcript: transcript ?? earliestTranscriptName(board.dir) };
}
function fromNamesBoard(ctx, fromRef) {
  const ref = String(fromRef ?? '').trim();
  if (!ctx.board?.dir || !ref) return false;
  if (ref === folderOf(ctx)) return true;
  const resolved = resolveSourceBoard(ctx.cwd, ref);
  const real = (p) => (existsSync(p) ? realpathSync(p) : p);
  return resolved?.status === 'found' && real(resolved.dir) === real(ctx.board.dir);
}

const laneActionsBoards = {
  resolveSprint: (ctx, name) => boardRef(join(ctx.cwd, 'discussions'), name),
  isClosed: (ctx, name) => closedBoards(ctx).includes(name),
  laneOf: (ctx) => (ctx.board && !ctx.state?.brainstorm ? ctx.board.name : null),
  openBoardHandle: (ctx, name) => siblings(ctx).find((c) => !c.stopped && isBoard(c, name)) ?? null,
  countOtherActiveRounds: (ctx, name) => siblings(ctx).filter((c) => !c.stopped && c.board?.name !== name && !!c.screen?.thinking).length,
  clearWorkerSession(ctx, name) {
    const opened = siblings(ctx).find((c) => !c.stopped && isBoard(c, name));
    if (opened) boardsWorkshop.forgetWorkerSession(opened, `worker:${parseSpec(opened.workerSpec ?? 'claude', true).name}`);
    const cp = readCheckpoint(ctx, name);
    if (cp && !cp.invalid && Array.isArray(cp.sessions)) {
      writeCheckpoint(ctx, name, { ...cp, sessions: cp.sessions.filter(([k]) => !String(k).startsWith('worker:')) });
    }
  },
  closeBoard: (ctx, name, opts) => closeNamedBoard(ctx, name, opts),
  readMerged: (ctx, name) => readMerged(ctx, name),
  writeMerged: (ctx, name, merges) => writeMerged(ctx, name, merges),
  recordMerged: (ctx, name, entry) => recordMerged(ctx, name, entry),
  clearMerged: (ctx, name) => clearMerged(ctx, name),
  onBoardMerged: (ctx, name, info) => onBoardMerged(ctx, name, info),
};

// The header's view of Boards' room-wide state: each closing board's phase, and the rollbacks.
const closingStates = (ctx) => Object.fromEntries([...boardsRoomOf(ctx).closing.entries()].map(([name, c]) => [name, c.waiting ? 'waiting' : 'writing']));

const {
  requestRollback, confirmRollbackArchive, rollbackReport,
  rollbackFor, rollbackRunning, rollbackNotRun, rollbackViews,
} = createBoardRollbacks({
  rollbacksOf: (ctx) => boardsRoomOf(ctx).rollbacks,
  boardRef, moveBoard, openBeside, resumeBoard, closeContext,
  boardsWorkshop, workerFacts, siblings, multi, fresh, log, note, toScreen, showHeader,
});

// Narrow Workshop-facing port owned by Boards: returns plain board facts (never a live mutable
// board object) for the summary -> queued-task handoff, runWork, and worker recovery.
const workshopBoards = {
  boardFacts(ctx) {
    const kind = boardKindFromState(ctx.state);
    const roomType = readRoomType(ctx.cwd);
    const name = ctx.board && !ctx.state.brainstorm ? ctx.board.name : null;
    const disabled = new Set(ctx.state?.disabledAgents ?? []);
    const enabledAgents = (ctx.room?.agents ?? []).filter((a) => !disabled.has(a.name)).length;
    return {
      kind,
      roomType,
      isDataAnalysis: roomType === 'data-analysis',
      hasWorker: hasWorker(kind),
      allowsAutoDev: boardKinds.allowsAutoDev(kind),
      started: !!ctx.logPath,
      continued: !!ctx.board?.continued,
      name,
      folder: folderOf(ctx),
      title: ctx.board?.title ?? null,
      lang: detectBoardLanguage(ctx.state?.transcript, ctx.state?.workbenchLang),
      dir: ctx.board?.dir ?? null,
      logPath: ctx.logPath ?? null,
      root: ctx.cwd ?? null,
      brainstormId: ctx.state?.brainstormId ?? null,
      owner: ownerOf(ctx),
      label: originLabel(ctx),
      enabledAgents,
      closing: !!name && isClosing(ctx, name),
    };
  },
  isClosing: (ctx, name) => isClosing(ctx, name),
  // The auto dev report loop: is `owner` (a task's board) still the board this context shows, so
  // its report or failure goes into this conversation? And the report's round on that board.
  showsBoard: (ctx, owner) => ownerOf(ctx) === owner,
  // The board a context shows: its owner (Worker tab entries, tasks, holds) and its label (task
  // and commit labels), and the folder's open contexts (handles Workshop treats as opaque).
  boardOwner: (ctx) => ownerOf(ctx),
  boardLabel: (ctx) => originLabel(ctx),
  openContexts: (ctx) => siblings(ctx),
  // Is the board this context shows closing (Close waiting or writing)?
  boardClosing: (ctx) => !!(ctx.board && !ctx.state.brainstorm && isClosing(ctx, ctx.board.name)),
  // A workbench's first instruction opens it (its folder, from `folder` when attachments were staged
  // there, and transcript). Resolves to whether it opened.
  openWorkbench: (ctx, text, folder) => openBoard(ctx, text, folder),
  recordWorkbenchLanguage(ctx, text) {
    const lang = detectMessageLanguage(text);
    if (lang && ctx.state) ctx.state.workbenchLang = lang;
  },
  // Lane recovery: the open context of the board a worktree's owner record names (its label, or the
  // brainstorm's id), or null.
  recordOwnerContext: (ctx, { label, brainstormId }) => siblings(ctx).find((c) => !c.stopped && (label === 'brainstorm'
    ? c.state.brainstorm && typeof brainstormId === 'string' && c.state.brainstormId === brainstormId : c.board?.name === label && existsSync(c.board.dir))) ?? null,
  startReportRound: (ctx, text, { run = null } = {}) => runRound(text, ctx, { speaker: 'Worker report', run }),
  // ── Board `name`'s worker task records (Work in flight): one call per transition, each saved here.
  // Workshop keeps only its own copy of a record (`{ id, task, at }`) and matches by id.
  // Queued (a retry `first`): a strict save; if it fails, no record is left and the error is thrown.
  taskQueued(ctx, name, record, { first = false } = {}) {
    const w = workOf(ctx, name), copy = { ...record };
    if (first) w.queued.unshift(copy); else w.queued.push(copy);
    try { persistWork(ctx, name, { strict: true }); }
    catch (err) { w.queued = w.queued.filter((r) => r !== copy); throw err; }
  },
  // Started, in `lane`: returns copies of its start time `at` and of every interrupted record still
  // to tell its worker about (Stop now's included, though Resume has reported them).
  taskStarted(ctx, name, record, { lane = null } = {}) {
    const w = workOf(ctx, name);
    w.queued = w.queued.filter((r) => r.id !== record.id);
    w.running = { ...record, at: new Date().toISOString(), before: null, lane };
    for (const r of w.interrupted) r.id ??= randomBytes(6).toString('hex'); // records saved without one
    persistWork(ctx, name);
    return { at: w.running.at, interrupted: w.interrupted.map((r) => ({ ...r })) };
  },
  // Its starting commit is known.
  taskBase(ctx, name, id, before) {
    const w = workOf(ctx, name);
    if (w.running?.id !== id) return;
    w.running.before = before;
    persistWork(ctx, name);
  },
  // The worker has been told about these interrupted records (ids from taskStarted).
  interruptedTold(ctx, name, ids) {
    const w = workOf(ctx, name);
    w.interrupted = w.interrupted.filter((r) => !ids.includes(r.id));
    persistWork(ctx, name);
  },
  // Ended: `stopped` by the User (Stop now, already reported), `interrupted` by Quit or Restart
  // (reported on Resume), or done.
  taskEnded(ctx, name, id, { stopped = false, interrupted = false } = {}) {
    const w = workOf(ctx, name);
    if (w.running?.id !== id) return;
    if (stopped) w.interrupted.push({ ...w.running, stopped: true, reported: true });
    else if (interrupted) w.interrupted.push(w.running);
    w.running = null;
    persistWork(ctx, name);
  },
  // Dropped before it started (its room ended): reported as not started on Resume.
  taskNotStarted(ctx, name, id) {
    const w = workOf(ctx, name), r = w.queued.find((x) => x.id === id);
    w.queued = w.queued.filter((x) => x.id !== id);
    if (r) w.notStarted.push(r);
    persistWork(ctx, name);
  },
  // Cancelled by the User's stop before it started (reported at once).
  taskCancelled(ctx, name, id) {
    const w = workOf(ctx, name);
    w.queued = w.queued.filter((r) => r.id !== id);
    persistWork(ctx, name);
  },
  // ── Rollback requests, by the token Workshop carries (`{ name, id }`, see board-rollbacks.mjs) ──
  rollbackFor,
  rollbackRunning,
  rollbackNotRun,
  markStarted(ctx) {
    ctx.agentsStarted = true;
  },
  hasBoard(ctx, name) {
    if (!name) return false;
    const parent = join(ctx.cwd, 'discussions');
    return [name, ...SECTIONS.map((s) => `${s}/${name}`)].some((ref) => !!boardRef(parent, ref));
  },
  isWorkbenchBoard(dir) {
    return !!dir && boardKindAt(dir) === 'workbench';
  },
  workerSourceContext(root, dir) {
    return formatSourceContinuation(root, dir, { forWorker: true });
  },
  leftBehind: (ctx, label, record, opts) => leftBehind(ctx, label, record, opts),
  rollbackReport: (ctx, token, entry, seat) => rollbackReport(ctx, token, entry, seat),
  readMerged: (ctx, name) => readMerged(ctx, name),
  // `left`: a copy of the seat of a worker its board left meanwhile (Workshop's leaveBoardWorker).
  saveWorkerProgress(ctx, { detached, left, workerName, leftUsages }) {
    if (!detached) saveCheckpoint(ctx);
    else if (left) saveLeftWorker(ctx, left, workerName, leftUsages);
  },
};

const {
  convertBrainstormToResearch, convertBrainstormToAnalysis,
  convertResearchToSprint, convertResearchToAnalysis, convertBrainstorm,
} = createBoardConversions({
  boardKinds, checkpointsStore, SECTIONS, BRAINSTORMS, FROM_BRAINSTORM_MARKER,
  readRoomType, brainstormDirRef, boardRef, isBrainstorm, isBoard, isResearchDir,
  checkpointSummary, saveCheckpoint, detachWorker,
  endBoardWork: (c) => boardsWorkshop.endBoardWork(c), switchTo, goto,
  siblings, roomDefaults, parseSpec, load, wire, log, note, toScreen, showHeader, refreshWorker,
  readSchedule, writeSchedule, broadcastSchedule, invalidateTrails,
});

const {
  BOARD_RETURN_DELIVER, BOARD_RETURN_ROUND, returnsFile: boardReturnsFile, readRecords: readBoardReturns,
  registerReturn, removeWaitingForChild, cancelReturn: cancelBoardReturn,
  delegatedOpeningReturn, recoverDelegatedReturn, finishWorkbenchReturnAfterCloseAborted,
  onBoardMerged, onBoardClosed, onBoardDeleted,
  deliverPendingReturns, deliverQueuedReturn, runBoardReturnRound, onCheckpointSaved, waitingForParent,
} = createBoardReturns({
  checkpointsStore,
  resolveSourceBoard,
  earliestTranscriptName,
  readCheckpoint,
  writeCheckpoint,
  checkpointSummary,
  closedBoards,
  isClosing,
  saveable,
  siblings,
  keyOf,
  ownerOf,
  originLabel,
  captureRound,
  saveCheckpoint,
  showsBoard: (c, owner) => ownerOf(c) === owner,
  boardsWorkshop,
  note,
  log,
  toScreen,
  showHeader,
  postWorkbenchMessage,
  openBoard,
  runRound,
  ...(hasPendingInput ? { hasPendingInput } : {}),
  checkReturnQuota,
  checkReturnLapQuota,
  returnRoundPrompt: defaultInstructions.BOARD_RETURN_ROUND_PROMPT,
  waitForCloseLock,
  inspectReturnCatchUp,
  catchUpWithBranch,
  workerBranchState: workerFacts?.branchState,
  reportedWorkerTests,
});

const { cancelClose, closeNamedBoard } = createBoardClose({
  checkpointsStore, closingOf: (ctx) => boardsRoomOf(ctx).closing,
  boardRef, isBoard, isWorkbenchDir, isResearchDir, isAnalysisDir, isDataAnalysisRoom,
  loadCheckpoint, briefing, firstLine, closeContext, goto, endSession, defaultsForNew, switchTo,
  boardsWorkshop, workerFacts, siblings, multi, ownerOf, parseSpec, load, note, log, toScreen,
  showHeader, plural, cleanupMergedOnClose, pushMergedOnClose, modelLabel, currentSettings, saveClosed,
  invalidateTrails, onBoardClosed, onCloseAborted: (c) => {
    deliverPendingReturns(c);
    if (c.state?.workbench) finishWorkbenchReturnAfterCloseAborted(c);
  },
});

return { SECTIONS, DATED, BRAINSTORMS, FROM_BRAINSTORM_MARKER, CONTINUED_FROM_MARKER, resolveSourceBoard, readContinuedFrom, resolveContinuedFrom, parseBreadcrumbs, readBreadcrumbs, boardBreadcrumbs, cachedBoardBreadcrumbs, invalidateTrails, listedBoards, isWorkbenchDir, isWorkbenchName, workbenchNames, isResearchDir, readResearchKind, syncResearchKind, chooseResearchKind, researchNames, recordResearchLap, researchStats, isAnalysisDir, analysisNames, ROOM_FILE, hasRoomFile, hasBoardDirs, readRoomType, readPreviewCommand, isDataAnalysisRoom, writeRoomFile, isBoard, folderOf, boardRef, moveBoard, requestRollback, confirmRollbackArchive, rollbackReport, openBoard, briefing, closedEntries, closedBoards, readMerged, writeMerged, recordMerged, clearMerged, checkpoints, writeCheckpoint, readCheckpoint, captureRound, saveCheckpoint, workOf, persistWork, clock, firstLine, leftBehind, detachWorker, saveLeftWorker, peekBoard, resumeBoard, refOf, startFresh, convertBrainstormToResearch, convertBrainstormToAnalysis, convertResearchToSprint, convertResearchToAnalysis, convertBrainstorm, deleteBrainstorm, deleteResearch, newSprint, openPorch, porchRefusal, newConversationRefusal, porchIdeaMoved, porchIdeaDropped, newBrainstorm, newWorkbench, newResearch, newAnalysis, goto, openBeside, openBoardInNewContext, closeContext, opensBeside, runsAtOnce, newSprintBeside, newBrainstormBeside, newWorkbenchBeside, newResearchBeside, newAnalysisBeside, closeBoard, cancelCreation, cancelCreationRefusal, cancelClose, closeNamedBoard, WORKBENCH_MARKER, RESEARCH_MARKER, ANALYSIS_MARKER, createBoardFolder, createSessionFile, listSchedulableBoards, boardKindOfRef, inspectResearchBoard, inspectQueuedTarget, runScheduledResearchBoard, currentBoardFacts, boardStartIdentity, fromNamesBoard, boardUrlForRef, startQueueBoard, recoverDelegatedReturn, laneActionsBoards, workshopBoards, isClosing, closingStates, rollbackViews, BOARD_RETURN_DELIVER, BOARD_RETURN_ROUND, boardReturnsFile, readBoardReturns, cancelBoardReturn, deliverPendingReturns, deliverQueuedReturn, runBoardReturnRound, waitingForParent };
}
