// Board lifecycle and checkpoint persistence, bound to the current room code on Reload.
import * as defaultInstructions from './instructions.mjs';
import * as defaultQueue from './queue.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

// Boards' own room-wide state, shared by every context open in the folder (by reference, so it
// survives Reload): the boards closing (Close waiting or writing), rollbacks requested, each board's
// worker task records (Work in flight), and the count of contexts opened beside. `seed` adopts a
// room's earlier state (ui.mjs passes what older code kept in the workshop).
export function newBoardsRoom(seed = {}) {
  return { closing: seed.closing ?? new Map(), rollbacks: seed.rollbacks ?? new Map(), work: seed.work ?? new Map(), contexts: seed.contexts ?? 0 };
}

export function createBoards({
  boardKinds, checkpointsStore, workerFacts, queueModule = defaultQueue,
  day, hhmm, pad, clock, slug, SCHEDULE_TIME_RE, readSchedule, siblings, multi, fresh, ownerOf, originLabel,
  baseKey, roomPath, roomDefaults, parseSpec, specFor, load, wire, note, out, red, dim, bold, log,
  toScreen, showHeader, runRound, refreshWorker, laneOf, boardsWorkshop,
  plural, cleanupMergedOnClose, pushMergedOnClose = null, refreshQuota, pushReplica,
  startThinking, stopThinking, setScreenThinking, when, describe, writeSchedule,
  broadcastSchedule, persistFollowUpGrant = null, pageOf, modelLabel, currentSettings, saveClosed,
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
const CONTINUED_FROM_MARKER = '.continued-from';
const {
  WORKBENCH_MARKER, RESEARCH_MARKER, ANALYSIS_MARKER,
  normalizeRoomType, boardKindFromState, hasWorker, canCreateKind, canConvert,
  isDefaultEmptyBoard, canCancelSingle, canMoveBoard,
} = boardKinds;
const isDirectoryPath = (p) => { try { return statSync(p).isDirectory(); } catch { return false; } };
const isRealDirectory = (p) => { try { const st = lstatSync(p); return !st.isSymbolicLink() && st.isDirectory(); } catch { return false; } };
const isRealFile = (p) => { try { const st = lstatSync(p); return !st.isSymbolicLink() && st.isFile(); } catch { return false; } };
const isWithinDir = (childReal, parentReal) => {
  const rel = relative(parentReal, childReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};
const isFromBrainstormDir = (dir, realDir = null) => {
  if (!dir) return false;
  const marker = join(dir, FROM_BRAINSTORM_MARKER);
  if (!isRealFile(marker)) return false;
  if (!realDir) return true;
  try { return isWithinDir(realpathSync(marker), realDir); } catch { return false; }
};

// Resolves a board reference (brainstorms/<name>, discussions/<name>, with or without archive/ or
// deferred/) across active, archive/, and deferred/ within the same board kind. A brainstorms/...
// ref also matches discussions/{,archive/,deferred/}<name> only when .from-brainstorm is present.
// Rejects symlinks and verifies resolved paths stay inside the room's board folders.
function resolveSourceBoard(root, ref, { transcript = null } = {}) {
  if (!root || typeof root !== 'string' || typeof ref !== 'string') return { status: 'missing' };
  const trimmed = ref.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0')) return { status: 'missing' };
  const parts = trimmed.split('/');
  let rootDir, section = null, name;
  if (parts.length === 2) {
    [rootDir, name] = parts;
  } else if (parts.length === 3) {
    [rootDir, section, name] = parts;
    if (!SECTIONS.includes(section)) return { status: 'missing' };
  } else {
    return { status: 'missing' };
  }
  if (rootDir !== BRAINSTORMS && rootDir !== 'discussions') return { status: 'missing' };
  if (!name || !DATED.test(name) || name === '.' || name === '..' || name.includes('..') || basename(name) !== name) {
    return { status: 'missing' };
  }
  if (transcript !== null && transcript !== undefined) {
    if (typeof transcript !== 'string' || !transcript || /[\\/\0]/.test(transcript) || transcript === '.' || transcript === '..' || basename(transcript) !== transcript) {
      return { status: 'missing' };
    }
  }
  let realRoomRoot;
  try { realRoomRoot = realpathSync(root); } catch { return { status: 'missing' }; }
  const candidates = [];
  const collect = (parentKind, requireFromBrainstorm = false) => {
    const parentPath = join(root, parentKind);
    if (!isRealDirectory(parentPath)) return;
    let realParent;
    try { realParent = realpathSync(parentPath); } catch { return; }
    if (!isWithinDir(realParent, realRoomRoot)) return;
    for (const sec of [null, ...SECTIONS]) {
      if (sec) {
        const secPath = join(parentPath, sec);
        if (!isRealDirectory(secPath)) continue;
        let realSec;
        try { realSec = realpathSync(secPath); } catch { continue; }
        if (!isWithinDir(realSec, realParent)) continue;
      }
      const dir = join(parentPath, sec ?? '', name);
      if (!isRealDirectory(dir)) continue;
      let realDir;
      try { realDir = realpathSync(dir); } catch { continue; }
      if (!isWithinDir(realDir, realParent)) continue;
      if (requireFromBrainstorm && !isFromBrainstormDir(dir, realDir)) continue;
      const candidateRef = sec ? `${parentKind}/${sec}/${name}` : `${parentKind}/${name}`;
      candidates.push({
        ref: candidateRef,
        dir,
        realDir,
        name,
        section: sec,
        rootDir: parentKind,
        kind: boardKindAt(dir, parentKind),
        key: parentKind === BRAINSTORMS ? `${BRAINSTORMS}/${name}` : name,
        ...(requireFromBrainstorm && { fromBrainstorm: true }),
      });
    }
  };
  if (rootDir === BRAINSTORMS) {
    collect(BRAINSTORMS, false);
    collect('discussions', true);
  } else {
    collect('discussions', false);
  }
  const hasConfinedTranscript = (c) => {
    const tDir = join(c.dir, 'transcripts');
    const tFile = join(tDir, transcript);
    if (!isRealDirectory(tDir) || !isRealFile(tFile)) return false;
    try { return isWithinDir(realpathSync(tFile), c.realDir); } catch { return false; }
  };
  const filtered = (transcript ? candidates.filter(hasConfinedTranscript) : candidates)
    .map(({ realDir: _realDir, ...rest }) => rest);
  if (filtered.length === 0) return { status: 'missing' };
  if (filtered.length === 1) return { status: 'found', ...filtered[0] };
  return { status: 'ambiguous', candidates: filtered };
}

function earliestTranscriptName(boardDir) {
  const tDir = join(boardDir, 'transcripts');
  if (!isRealDirectory(tDir)) return null;
  let entries;
  try { entries = readdirSync(tDir, { withFileTypes: true }); } catch { return null; }
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith('.md'))
    .map((e) => e.name)
    .sort();
  return files[0] ?? null;
}

// Whether any transcript file in boardDir/transcripts/ contains a recorded message or turn
// (beyond the session header and system italic lines written when openBoard creates the file).
function hasRecordedTranscriptTurn(boardDir) {
  const tDir = join(boardDir, 'transcripts');
  if (!isRealDirectory(tDir)) return false;
  let entries;
  try { entries = readdirSync(tDir, { withFileTypes: true }); } catch { return true; }
  const headerOrNotice = /^(?:#\s|Room:\s|Root:\s|_\(.+\)_$)/;
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    let text;
    try { text = readFileSync(join(tDir, e.name), 'utf8'); } catch { return true; }
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!headerOrNotice.test(line)) return true;
    }
  }
  return false;
}

function formatContinuedFrom({ from, status, transcript = null }) {
  const cleanFrom = String(from ?? '').replace(/[\r\n]+/g, ' ').trim();
  const lines = [`from: ${cleanFrom}`, `status: ${status}`];
  if (status === 'verified' && transcript) lines.push(`transcript: ${transcript}`);
  return lines.join('\n') + '\n';
}

function readContinuedFrom(dir) {
  if (!dir) return null;
  const file = join(dir, CONTINUED_FROM_MARKER);
  if (!existsSync(file)) return null;
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const fields = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (m) fields[m[1].toLowerCase()] = m[2].trim();
  }
  const from = fields.from ?? '';
  if (!from) return null;
  const rawStatus = (fields.status ?? 'verified').toLowerCase();
  const status = rawStatus === 'verified' ? 'verified'
    : rawStatus === 'ambiguous' ? 'ambiguous'
    : rawStatus === 'missing' ? 'missing'
    : 'unverified';
  const transcript = fields.transcript || null;
  return { from, status, transcript };
}

function resolveContinuedFrom(root, dir) {
  const link = readContinuedFrom(dir);
  if (!link) return null;
  if (link.status !== 'verified') {
    return { status: 'missing', from: link.from, unverified: true, reason: link.status };
  }
  const resolved = resolveSourceBoard(root, link.from, { transcript: link.transcript });
  return { ...resolved, from: link.from, transcript: link.transcript };
}

function formatSourceContinuation(root, dir, { forWorker = false } = {}) {
  const resolved = resolveContinuedFrom(root, dir);
  if (!resolved || resolved.status !== 'found') return '';
  const transcriptsDir = join(resolved.dir, 'transcripts');
  const hasTranscripts = isRealDirectory(transcriptsDir);
  const extras = ['drawings', 'files']
    .filter((sub) => isRealDirectory(join(resolved.dir, sub)))
    .map((sub) => `${join(resolved.dir, sub)}/`);
  const pointers = [
    ...(hasTranscripts ? [`${transcriptsDir}/`] : []),
    ...extras,
  ];
  const pointerText = pointers.length
    ? ` Read its ${hasTranscripts ? `transcripts${extras.length ? ' and attachments/drawings' : ''}` : 'attachments/drawings'} in ${pointers.join(', ')} for prior context.`
    : '';
  const subject = forWorker ? 'This workbench' : 'This board';
  const authority = forWorker
    ? "The User's approved worker instruction governs this workbench; if later discussion in the source board conflicts with it, surface the conflict before acting."
    : "The User's approved opening message governs this board; if later discussion in the source board conflicts with it, surface the conflict before acting.";
  const saved = checkpointsStore?.readCheckpoint ? checkpointsStore.readCheckpoint(root, resolved.key) : null;
  const summary = checkpointSummary(saved);
  const summaryBlock = !summary ? '' : `\n\nThe latest summary from the source board (${summary.outcome === 'agreed' ? `agreed, by ${summary.by}` : `**not agreed**: the last version, by ${summary.by}; treat its points as proposals`}):\n\n${summary.text}`;
  return `${subject} continues from ${resolved.dir}.${pointerText} ${authority}${summaryBlock}`;
}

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
const ROOM_FILE = 'room.md';
const DATA_ANALYSIS_ROOM_TEMPLATE = `---
type: data-analysis
---

Describe what this data-analysis room covers, where its source documents live, and any conventions agents should follow.
`;
const hasRoomFile = (dir) => !!dir && existsSync(join(dir, ROOM_FILE));
function readRoomType(dir) {
  if (!dir) return 'app';
  let text;
  try { text = readFileSync(join(dir, ROOM_FILE), 'utf8'); } catch { return 'app'; }
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!fm) return 'app';
  const match = /^type:\s*(.+?)\s*$/m.exec(fm[1]);
  if (!match) return 'app';
  const value = match[1].replace(/^(['"])(.*)\1$/, '$2').trim();
  return normalizeRoomType(value);
}
const isDataAnalysisRoom = (dir) => readRoomType(dir) === 'data-analysis';
function writeDataAnalysisRoomFile(dir) {
  const file = join(dir, ROOM_FILE);
  if (existsSync(file)) return false;
  writeFileSync(file, DATA_ANALYSIS_ROOM_TEMPLATE);
  return true;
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
// Its folder under the root ("discussions/<name>" or "brainstorms/<name>"), its checkpoint key and
// its ref in commands, once it has a name; null before.
const folderOf = (ctx) => (ctx.board ? `${ctx.state?.brainstorm ? BRAINSTORMS : 'discussions'}/${ctx.board.name}` : null);
const keyOf = (ctx) => (ctx.state?.brainstorm ? `${BRAINSTORMS}/${ctx.board.name}` : ctx.board.name);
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
  // A page showing a file in it follows the move.
  if (ctx.screen.doc?.startsWith(rel(d.section) + '/')) {
    ctx.screen.doc = rel(target) + ctx.screen.doc.slice(rel(d.section).length);
    toScreen(ctx, { type: 'doc', file: ctx.screen.doc });
  }
  toScreen(ctx, { type: 'moved', from: rel(d.section), to: rel(target) });
  if (!open) showHeader(ctx);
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
      toScreen(c, c.docs.resetEvent(c.screen));
    }
    toScreen(c, { type: 'moved', from: fromRel, to: toRel });
  }
  showHeader(ctx);
  log(ctx, `_(moved the brainstorm ${b.name} to ${target ?? 'active'})_\n\n`);
  note(ctx, `Moved the brainstorm ${b.name} to ${target ? `${target}/` : 'the active brainstorms'}.`);
  return { name: b.name };
}

// Rollback is an ordinary, origin-labelled worker task. Git reasoning and changes stay with
// the worker; only the User's later, explicit command may move the discussion into archive/.
function rollbackTask(name) {
  return `Archive with rollback for [${name}]. Work only on worker/${name}, this sprint's own branch; never merge into main or push, reset, rebase or clean the worktree.
Before changing any file (including a preliminary merge), inspect the complete history of worker/${name}, main and worker/main (the branch every discussion shared before each had its own: older [${name}] commits may be there), commit messages, parents and diffs. Find this discussion's [${name}]-labelled implementation commits, INCLUDING those already merged into main (do not restrict the search to main..worker/${name}).
Distinguish implementation commits from catch-up merges and earlier rollback/revert commits. Inspect Agent-Room-Rollback-Origin and Agent-Room-Reverted trailers, standard "This reverts commit" records, and any later reverts of those reverts. Exclude catch-up merges, earlier rollback commits, and implementation changes already undone: never revert a rollback and restore changes already removed. Do not infer the set from labels alone. If the intended set or an earlier rollback's coverage is unclear, stop and report the ambiguity BEFORE changing any file. Do not guess a merge mainline.
Identify later work by other origins that may depend on the changes, in main and in other discussions' unmerged branches (git branch --list 'worker/*'), using history, overlapping files and affected symbols/callers; report the origins, commit IDs and dependency evidence. A clean revert or passing tests do not prove there are no semantic dependencies. If dependencies make a safe rollback unclear, stop and report before changing files.
Once the set is clear, if main has commits worker/${name} lacks and the worktree has no unresolved edits or Git operation, first merge main into worker/${name} with a normal merge. Label any merge commit [${name}] catch up with main. If it clashes, do not force it or continue the rollback: leave the state intact and report the conflict for recovery by this origin. Recheck the intended set after the merge; report any new ambiguity before reverting.
Revert the intended implementation commits newest first. If a revert conflicts, stop and report it; do not force or silently abandon changes. Run npm test and read its real output. Commit the rollback on worker/${name} with a message starting "[${name}] rollback" and the trailer "Agent-Room-Rollback-Origin: ${name}", plus one "Agent-Room-Reverted: <full implementation commit ID>" trailer per commit undone. If everything was already undone, do not restore it: explain that and make a labelled empty rollback commit with the origin trailer and no reverted IDs.
Report the commit ID, the exact set undone or already undone, npm test's real output, dependencies found on other origins' work and what you could not check. Only if rollback and tests succeeded and the worktree is clean with no Git operation in progress, end the report with "Rollback ready: <full rollback commit ID>". Otherwise omit that line. Do not archive the sprint: the User must review this report and explicitly confirm archiving; the User retains the final merge into main.`;
}
async function requestRollback(ctx, ref) {
  const d = boardRef(join(ctx.cwd, 'discussions'), ref);
  if (!d || d.section === 'archive') return note(ctx, '✗ Choose a local sprint outside archive/ for rollback.', true);
  let origin = siblings(ctx).find((c) => c.board?.name === d.name);
  if (!origin) {
    if (!multi(ctx)) return note(ctx, '✗ Resume that sprint before requesting rollback in terminal mode.', true);
    origin = await openBeside(ctx);
    try { await resumeBoard(origin, ref); } catch (err) { closeContext(origin); throw err; }
    if (fresh(origin)) return closeContext(origin); // it couldn't open there (its note says why)
  }
  if (origin.stopped || origin.screen.workerInfo?.disabled)
    return note(ctx, '✗ This sprint\'s worker must be enabled before requesting rollback.', true);
  const rollbacks = boardsRoomOf(origin).rollbacks;
  if (['queued', 'running'].includes(rollbacks.get(d.name)?.status)) return note(ctx, 'Rollback is already queued or running.');
  boardsWorkshop.autoDevInput(origin, 'you requested archive with rollback');
  const task = rollbackTask(d.name);
  const rollback = { id: randomBytes(6).toString('hex'), name: d.name, task, status: 'queued', report: null, commit: null };
  rollbacks.set(d.name, rollback);
  // Workshop carries only the request's token; it reports the rollback's progress by it (rollbackEntry).
  const err = boardsWorkshop.queueWork(origin, task, null, { name: d.name, id: rollback.id });
  if (typeof err === 'string') { rollbacks.delete(d.name); showHeader(origin); return; }
  showHeader(origin);
  note(ctx, `Rollback queued for [${d.name}]. Review its Worker report before confirming archive.`);
}
async function confirmRollbackArchive(ctx, ref) {
  const rollbacks = boardsRoomOf(ctx).rollbacks;
  const d = boardRef(join(ctx.cwd, 'discussions'), ref);
  const rollback = d && rollbacks.get(d.name);
  if (!rollback || rollback.status !== 'ready') return note(ctx, '✗ No successful rollback report awaiting archive confirmation.', true);
  // Its own lane, where its rollback ran, must be idle; no task starts while it is confirmed.
  const { busy, value } = await boardsWorkshop.withPumpPaused(ctx, d.name, async () => {
    if (!await workerFacts.laneUnchangedAtCommit(ctx, d.name, rollback.commit))
      return note(ctx, '✗ The worker state changed since the rollback report. Resolve it and request a fresh rollback report before archiving.', true);
    if (await moveBoard(ctx, ref, 'archive', { rollbackConfirmed: true })) {
      rollbacks.delete(d.name);
      showHeader(ctx);
    }
  });
  if (busy) return note(ctx, '✗ Wait for this sprint\'s worker queue to be idle before confirming archive.', true);
  return value;
}

// The rollback request a Workshop token (`{ name, id }`) names, or null: the map entry with that id,
// so a retry never updates a newer request for the same board. A token or record without an id
// (from before ids; Reload keeps the shared queue and this map) matches only the entry it came from.
function rollbackEntry(ctx, token) {
  const r = token?.name ? boardsRoomOf(ctx).rollbacks.get(token.name) : null;
  return r && (token.id ? r.id === token.id : r === token) ? r : null;
}
// A rollback task that never ran (dropped or cancelled by a stop): its request needs review.
function rollbackNotRun(ctx, token, report) {
  const r = rollbackEntry(ctx, token);
  if (r) Object.assign(r, { status: 'needs review', report });
  showHeader(ctx);
}
// The worker's final report on a rollback task (`token`, see rollbackEntry). Its request's status
// follows it only if it is still the board's current request; the report always goes to its
// originating transcript.
async function rollbackReport(ctx, token, entry, left = null) {
  const name = token.name;
  const rollback = rollbackEntry(ctx, token);
  let status = 'needs review';
  if (rollback) Object.assign(rollback, { report: entry.text, status, commit: null });
  const match = /^Rollback ready: ([0-9a-f]{40,64})$/.exec(entry.text.trim().split('\n').at(-1));
  if (!entry.error && match && await workerFacts.isVerifiedRollbackCommit(ctx, name, match[1])) status = 'ready';
  const current = !!rollback && rollbackEntry(ctx, token) === rollback; // not replaced meanwhile
  if (current && status === 'ready') Object.assign(rollback, { commit: match[1], status });
  // It is a report, not a new round: the User decides whether to archive.
  // In its own discussion: the one in use, or, left meanwhile, that session's transcript.
  const m = { speaker: 'Worker rollback report', text: entry.text };
  if (left) { if (left.logPath) try { appendFileSync(left.logPath, `**${m.speaker}**\n\n${m.text}\n\n`); } catch {} }
  else {
    ctx.state.transcript.push(m);
    log(ctx, `**${m.speaker}**\n\n${m.text}\n\n`);
    toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
  }
  note(ctx, !current ? `This rollback report for [${name}] is from an earlier request: a newer rollback request for it is unchanged.`
    : status === 'ready'
    ? `Review the rollback report for [${name}]; then confirm archive in Explorer (switch away from it first), or /archive-rollback ${name}. Main is still yours to merge.`
    : `Rollback for [${name}] needs review: no verified successful report yet; archiving was not done.`);
  showHeader(ctx);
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
async function openBoard(ctx, line, stagedFolder, { continuedFrom = null } = {}) {
  const researchKind = ctx.state.researchKind;
  let movedFiles;
  const now = new Date();
  const brainstorm = !!ctx.state.brainstorm, workbench = !!ctx.state.workbench, research = !!ctx.state.research, analysis = !!ctx.state.analysis;
  const kind = brainstorm ? 'brainstorm' : workbench ? 'workbench' : research ? 'research board' : analysis ? 'analysis board' : 'sprint';
  const kindCap = kind[0].toUpperCase() + kind.slice(1);
  const wasBusy = ctx.busy;
  ctx.busy = true;
  showHeader(ctx);
  try {
    try {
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
        if (continuedFrom) writeFileSync(join(dir, CONTINUED_FROM_MARKER), formatContinuedFrom(continuedFrom));
        ctx.board = { name, dir, title: title ?? `${kindCap} — ${when(now)}`, continued: false };
        persistFollowUpGrant?.(ctx, folderOf(ctx), workbench ? null : (ctx.state.allowScheduledFollowUp || null));
        log(ctx, how);
      }
      const { title, dir } = ctx.board;
      const head = `# ${title} — session of ${when(now)}\n\nRoom: ${describe(ctx.room)} · worker ${ctx.worker.name}\n\nRoot: ${ctx.cwd}\n\n`;
      ctx.logPath = createSessionFile(join(dir, 'transcripts'), head + (ctx.pendingLog ?? ''), now);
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
  if (ctx.state.brainstorm) {
    const rules = `This is a brainstorm, not a sprint. Its folder is ${dir}: write nothing except drawings, in ${join(dir, 'drawings')}/ (and queued boards for the room queue, per citizenship.md). `
      + `You may read the project in the room's root, ${ctx.cwd}.${roomContext}`;
    if (!continued) return rules + contBlock;
    // A fresh start with no summary: its saved transcripts are the record to read first.
    const transcripts = `${join(dir, 'transcripts')}/`;
    return `${rules} This session continues the brainstorm from an earlier one. ` + (s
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
        return `This session continues the research board in ${dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there.${roomContext} Start from its closing statement:\n\n${text}${summary}`;
      }
      return `This session continues the research board in ${dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there.${roomContext} Read its quest.md, learnings.md and transcripts/ folder.${summary}`;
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
        return `This session continues the analysis board in ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/.${roomContext} Start from its closing statement:\n\n${text}${summary}`;
      }
      return `This session continues the analysis board in ${dir}: create, read and write this board's documents there, and reusable source facts in ${join(ctx.cwd, 'knowledge')}/.${roomContext} Read its notes, drawings and transcripts/ folder.${summary}`;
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
      return `This session continues the sprint in ${dir}: create, read and write this sprint's documents (notes, drawings) there.${roomContext} Start from its closing statement:\n\n${text}${summary}`;
    }
    return `This session continues the sprint in ${dir}: create, read and write this sprint's documents (notes, drawings) there.${roomContext} Start from its handoff `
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
function captureRound(ctx) {
  if (!saveable(ctx)) { showHeader(ctx); return; }
  ctx.logBytes = logSize(ctx);
  const agents = new Set(ctx.room.agents.map((a) => a.name));
  ctx.lastRound = JSON.parse(JSON.stringify({
    sessions: [...ctx.sessions].filter(([key]) => agents.has(key)),
    state: { ...ctx.state, seen: [...ctx.state.seen] }, totals: ctx.totals ?? {}, doc: ctx.screen.doc ?? null,
  }));
  saveCheckpoint(ctx);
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
    writeCheckpoint(ctx, keyOf(ctx), ctx.state.brainstorm ? { ...base, brainstorm: true, sessions: r.sessions, ...rest } : {
      ...base, ...(ctx.state.workbench && { workbench: true }), ...(ctx.state.research && { research: true }), ...(ctx.state.analysis && { analysis: true }), workerSpec: ctx.workerSpec,
      sessions: [...r.sessions, [worker, ctx.sessions.get(worker) ?? {}]], ...rest,
      worker: boardsWorkshop.workerLog(ctx, { origin: originLabel(ctx) }),
      ...savedWorkerProgress(boardsWorkshop.workerProgress(ctx)),
      work: workOf(ctx, d.name),
    });
    ctx.checkpointError = null;
  } catch (err) {
    if (rethrow) throw err;
    if (ctx.checkpointError !== err.message) note(ctx, `✗ Couldn't save this ${ctx.state.brainstorm ? 'brainstorm' : 'sprint'}'s checkpoint: ${err.message}. ${ctx.state.brainstorm ? 'Resume' : 'Continue'} would continue from an earlier one.`, true);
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
  const what = brainstorm ? 'brainstorm' : 'sprint';
  const fallback = brainstorm ? 'Start fresh starts the brainstorm from its latest summary or transcripts instead' : 'Start fresh starts the sprint from its handoff instead';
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
  const dir = directory ?? join(ctx.cwd, brainstorm ? BRAINSTORMS : 'discussions', name), was = saved.discussion.dir;
  const logPath = typeof was === 'string' && saved.logPath.startsWith(was + sep) ? dir + saved.logPath.slice(was.length) : saved.logPath;
  if (!existsSync(logPath)) throw new Error(`The transcript of ${name}'s checkpoint is missing (${logPath}). The checkpoint was kept.`);
  // Every agent's next prompt says it was restored (room.mjs): its own session may remember more.
  // A notice still waiting there (a brainstorm turned into a discussion while closed) comes first.
  const instr = ctx.instructions ?? defaultInstructions;
  const restored = instr.fill(instr.RESTORED, { what, when: when(new Date(saved.at)) });
  const waiting = saved.state.restored?.pending?.length && typeof saved.state.restored.text === 'string' ? saved.state.restored.text : null;
  const state = { ...saved.state, ...(saved.workbench || isWorkbenchDir(dir) ? { workbench: true } : {}), ...(saved.research || isResearchDir(dir) ? { research: true } : {}), ...(!(saved.research || isResearchDir(dir)) && (saved.analysis || isAnalysisDir(dir)) ? { analysis: true } : {}), seen, restored: { text: waiting ? `${waiting}\n\n${restored}` : restored,
    pending: saved.agentSpecs.split(',').map((spec) => parseSpec(spec).name) } };
  const next = { ...ctx, agentSpecs: saved.agentSpecs, workerSpec, sessions, state };
  const loaded = await loadRoom(next, `?resume=${Date.now()}`);
  return () => {
    const label = name;
    Object.assign(ctx, loaded, {
      board: { ...saved.discussion, dir }, agentSpecs: saved.agentSpecs, workerSpec,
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
  if (ctx.logPath) {
    // No wait: its worker tasks still running or queued finish in its own session (detachWorker).
    endSession(ctx, why);
    if (siblings(ctx).length === 1) ctx.screen.worker.length = 0; // the Worker tab is shared otherwise
  }
  if (ctx.state.brainstorm || ctx.state.workbench || ctx.state.research || ctx.state.analysis) endSession(ctx, ctx.state.workbench ? 'ending the workbench' : ctx.state.research ? 'ending the research board' : ctx.state.analysis ? 'ending the analysis board' : 'ending the brainstorm');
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
    ctx.screen.peek = { name, ref: path, path, kind: 'brainstorm', title: saved?.discussion?.title ?? name, messages: transcript.map(ctx.docs.messageView), doc: notes };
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
  ctx.screen.peek = { name: d.name, ref: refKey, path, kind, title: saved?.discussion?.title ?? d.name,
    messages: transcript.map(ctx.docs.messageView), ...(hasWorker && { worker: peekWorker }), doc: notes };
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
}

// Resume from a full checkpoint (a discussion's or a brainstorm's): built first, then the session in
// use ends and the saved one takes its place.
async function continueFrom(ctx, saved, name, brainstorm, loadRoom = load) {
  const apply = await loadCheckpoint(ctx, saved, name, brainstorm, null, loadRoom); // built before anything changes
  const was = ctx.board && { name: refOf(ctx), title: ctx.board.title };
  const ref = brainstorm ? `${BRAINSTORMS}/${name}` : name;
  await leaveSession(ctx, `resuming the ${brainstorm ? 'brainstorm' : 'sprint'} ${name}`);
  apply();
  if (was && was.name !== ref) ctx.previous = was;
  if (ctx.previous?.name === ref) ctx.previous = null;
  wire(ctx);
  showHeader(ctx);
  toScreen(ctx, ctx.docs.resetEvent(ctx.screen));
  note(ctx, brainstorm ? `Resumed the brainstorm ${name}: the same agent sessions continue, with its chat.`
    : `Resumed the sprint ${name}: the same agent and worker sessions continue, with its chat.`);
  if (ctx.grown) { note(ctx, `✗ ${ctx.grown}`, true); ctx.grown = null; }
}
// What /resume names the conversation in use by: its folder's name, or brainstorms/<name>.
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
  if (saved && !saved.fresh) return continueFrom(ctx, saved, name, true);
  if (saved?.fresh && (saved.version !== 1 || saved.root !== realpathSync(ctx.cwd) || saved.discussion?.name !== name || !saved.brainstorm))
    throw new Error(`The checkpoint of ${name} is invalid. It was kept; Start fresh starts the brainstorm from its latest summary or transcripts instead.`);
  await leaveSession(ctx, `resuming the brainstorm ${name}`);
  enterBrainstorm(ctx, name, saved);
  note(ctx, `Resumed the brainstorm ${name}: it has no saved session, so your next message starts a fresh one there, from ${ctx.freshSummary ? 'its latest summary' : 'its transcripts'}.`);
}
// Makes the brainstorm in brainstorms/<name>/ the one in use, to continue in a fresh session.
function enterBrainstorm(ctx, name, saved) {
  ctx.state.brainstorm = true;
  ctx.state.brainstormId = randomBytes(12).toString('hex');
  const title = typeof saved?.discussion?.title === 'string' ? saved.discussion.title : name;
  switchTo(ctx, { name, dir: join(ctx.cwd, BRAINSTORMS, name), title, continued: true });
  ctx.freshSummary = checkpointSummary(saved);
}

// /fresh <name> (Start fresh): new agent and worker sessions, from the discussion's handoff and
// notes and its checkpoint's latest summary (marked if it wasn't agreed). The saved sessions and
// chat are discarded: the checkpoint is replaced by one holding only that summary, so a Restart or
// Resume before the first message still briefs with it.
async function startFresh(ctx, ref) {
  const parent = join(ctx.cwd, 'discussions');
  if (!ref) return note(ctx, '✗ Name the sprint to start afresh: /fresh <name> (its folder\'s name).', true);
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
}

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
    boardsWorkshop.endBoardWork(open);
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
    toScreen(c, { type: 'moved', from: `${BRAINSTORMS}/${name}`, to: `discussions/${name}` });
  }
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
    boardsWorkshop.endBoardWork(open);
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
    toScreen(c, { type: 'moved', from: `${BRAINSTORMS}/${name}`, to: `discussions/${name}` });
  }
  showHeader(ctx);
  if (open) refreshWorker(open).catch(() => {});
  note(ctx, `Turned the brainstorm ${name} into the sprint ${name}, in discussions/: ${open ? 'its agents carry on' : 'Continue it to carry on'} with the same sessions, told of the new folder; the worker starts fresh with its first task.`);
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
  try { rmSync(dir, { recursive: true }); } catch (err) { return note(ctx, `✗ Couldn't delete ${name}: ${err.message}`, true); }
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
  try { rmSync(dir, { recursive: true }); } catch (err) { return note(ctx, `✗ Couldn't delete ${d.name}: ${err.message}`, true); }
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
  state.workbench = false;
  state.research = false;
  state.analysis = false;
  delete state.researchKind;
  boardsWorkshop.endBoardWork(ctx); // Resume, Start fresh, New discussion and New brainstorm end an auto dev run
  Object.assign(screen, { doc: null, thinking: null, status: null, peek: null });
  ctx.logPath = null;
  ctx.pendingLog = '';
  ctx.agentsStarted = false;
}

// Makes `next` (or no discussion) the one in use. The one it replaces is remembered for the header's
// "← back to …" link, until the next message opens a discussion.
function switchTo(ctx, next) {
  const was = ctx.board;
  ctx.closedBriefing = false;
  ctx.screen.peek = null; // a peek ends when a discussion becomes the one in use
  if (was && was.dir !== next?.dir) ctx.previous = { name: was.name, title: was.title };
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
async function defaultsForNew(ctx, { reloadAgents = false } = {}) {
  if (!ctx.agentSpecs || !ctx.workerSpec) return; // a room built directly with in-memory agents
  const launch = roomDefaults(ctx);
  const workerSpec = launch.worker, agentSpecs = launch.agents;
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
  const was = ctx.board, ref = refOf(ctx), kind = boardKindFromState(ctx.state), brain = kind === 'brainstorm', wasSpecial = kind === 'research' || kind === 'analysis';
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
  const was = refOf(ctx), kind = boardKindFromState(ctx.state), wasSpecial = kind === 'research' || kind === 'analysis';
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
  const was = refOf(ctx), kind = boardKindFromState(ctx.state), wasSpecial = kind === 'research' || kind === 'analysis';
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

// Whether /new, /brainstorm, /workbench, /research or /analysis on the screen opens a new board beside this
// one rather than reusing an empty, idle board in place. Shared with cli.mjs so only beside
// creations bypass the input queue.
const BOARD_CREATION_COMMANDS = new Set(['/new', '/brainstorm', '/workbench', '/research', '/analysis']);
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
  if (others.length && multi(ctx) && ctx.replicaOwner) return note(ctx, '✗ This board holds the room\'s replication (its peers and storage): it stays open while others are. Close them first, or Quit room.', true);
  if (!others.length || !multi(ctx)) {
    const was = ctx.board, brain = kind === 'brainstorm', wb = kind === 'workbench', res = kind === 'research', an = kind === 'analysis';
    if (ctx.logPath || kind !== 'sprint') endSession(ctx, brain ? 'closing the brainstorm' : wb ? 'closing the workbench' : res ? 'closing the research board' : an ? 'closing the analysis board' : 'closing the sprint');
    if (dataAnalysis) {
      ctx.state.analysis = true;
      await defaultsForNew(ctx, { reloadAgents: true });
    }
    switchTo(ctx, null);
    return note(ctx, was ? `Closed ${was.name}; its checkpoint is kept. To go back, Resume it in ${brain ? 'Brainstorms' : 'Explorer'}.` : wb ? 'Closed the workbench.' : res ? 'Closed the research board.' : an ? 'Closed the analysis board.' : 'Closed the brainstorm.');
  }
  closeContext(ctx, others[0]);
}

function cancelCreation(ctx) {
  if (!fresh(ctx)) return;
  const others = siblings(ctx).filter((c) => c !== ctx && !c.stopped);
  if (others.length && ctx.replicaOwner) return note(ctx, '✗ This board holds the room\'s replication (its peers and storage): it stays open while others are. Close them first, or Quit room.', true);
  if (others.length) return closeContext(ctx, others.includes(ctx.creationOrigin) ? ctx.creationOrigin : others[0]);
  if (canCancelSingle(boardKindFromState(ctx.state), readRoomType(ctx.cwd))) return closeBoard(ctx);
}

function cancelClose(ctx, name) {
  const c = boardsRoomOf(ctx).closing.get(name);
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

async function pendingWorkLine(ctx, name) {
  const pending = await workerFacts.pendingWork(ctx, name);
  if (!pending || (!pending.ahead && !pending.dirty)) return null;
  const where = ctx.node || hostname();
  return `Worker work pending on ${where}: \`${pending.branch}\`, ${plural(pending.ahead, 'commit')} not in main, uncommitted edits: ${pending.dirty ? 'yes' : 'no'}, worktree \`${pending.path}\`.`;
}

async function closeNamedBoard(ctx, name, { extraLine = null, rethrow = false, skipPush = false } = {}) {
  const d = boardRef(join(ctx.cwd, 'discussions'), name);
  if (!d) { const msg = `No board "${name}".`; note(ctx, `✗ ${msg}`, true); if (rethrow) throw new Error(msg); return false; }
  const closing = boardsRoomOf(ctx).closing;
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
    const pendingLine = (workbench || extraLine || cleanupLine) ? null : await pendingWorkLine(target, d.name).catch(() => null);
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
    return true;
  } catch (err) {
    note(ctx, `✗ Could not close ${d.name}: ${err.message}`, true);
    if (rethrow) throw err;
    return false;
  } finally {
    closing.delete(d.name);
    showHeader(ctx);
  }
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

async function startQueueBoard(ctx, { queuedBoard, pendingBoardRef = null, scheduled = false, beforeLap = null, onFirstTurn = null, onBoardCreated, onBeforeSend, onAccepted, onRefused, sendToBoard }) {
  let targetCtx = null;
  let createdBeside = false;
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
        opened = await openBoard(targetCtx, queuedBoard.body, undefined, { continuedFrom });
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
  onBeforeSend?.(boardRefValue);
  const sendResult = await sendToBoard(targetCtx, queuedBoard, {
    scheduled,
    beforeLap,
    onFirstTurn,
    onAccepted: () => onAccepted?.(boardRefValue),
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
};

// The header's view of Boards' room-wide state: each closing board's phase, and the rollbacks.
const closingStates = (ctx) => Object.fromEntries([...boardsRoomOf(ctx).closing.entries()].map(([name, c]) => [name, c.waiting ? 'waiting' : 'writing']));
const rollbackViews = (ctx) => [...boardsRoomOf(ctx).rollbacks.values()].map(({ name, status, report, commit }) => ({ name, status, report, commit }));

// Narrow Workshop-facing port owned by Boards: returns plain board facts (never a live mutable
// board object) for the summary -> queued-task handoff, runWork, and worker recovery.
const workshopBoards = {
  boardFacts(ctx) {
    const kind = boardKindFromState(ctx.state);
    const roomType = readRoomType(ctx.cwd);
    const name = ctx.board && kind !== 'brainstorm' ? ctx.board.name : null;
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
  // ── Rollback requests, by the token Workshop carries (`{ name, id }`, see rollbackEntry) ──
  // A recovery task resolving the edits of board `name`'s rollback task `task`: that request's token, or null.
  rollbackFor(ctx, name, task) {
    const r = boardsRoomOf(ctx).rollbacks.get(name);
    if (!r || r.task !== task) return null;
    r.id ??= randomBytes(6).toString('hex'); // a request from before ids (kept by Reload)
    return { name, id: r.id };
  },
  rollbackRunning(ctx, token) {
    const r = rollbackEntry(ctx, token);
    if (r) r.status = 'running';
    showHeader(ctx);
  },
  rollbackNotRun: (ctx, token, report) => rollbackNotRun(ctx, token, report),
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

return { SECTIONS, DATED, BRAINSTORMS, FROM_BRAINSTORM_MARKER, CONTINUED_FROM_MARKER, resolveSourceBoard, readContinuedFrom, resolveContinuedFrom, listedBoards, isWorkbenchDir, isWorkbenchName, workbenchNames, isResearchDir, readResearchKind, syncResearchKind, chooseResearchKind, researchNames, recordResearchLap, researchStats, isAnalysisDir, analysisNames, ROOM_FILE, hasRoomFile, readRoomType, isDataAnalysisRoom, writeDataAnalysisRoomFile, isBoard, folderOf, boardRef, moveBoard, requestRollback, confirmRollbackArchive, rollbackReport, openBoard, briefing, closedEntries, closedBoards, readMerged, writeMerged, recordMerged, clearMerged, checkpoints, writeCheckpoint, readCheckpoint, captureRound, saveCheckpoint, workOf, persistWork, clock, firstLine, leftBehind, detachWorker, saveLeftWorker, peekBoard, resumeBoard, refOf, startFresh, convertBrainstormToResearch, convertBrainstormToAnalysis, convertResearchToSprint, convertResearchToAnalysis, convertBrainstorm, deleteBrainstorm, deleteResearch, newSprint, newBrainstorm, newWorkbench, newResearch, newAnalysis, goto, openBeside, openBoardInNewContext, closeContext, opensBeside, runsAtOnce, newSprintBeside, newBrainstormBeside, newWorkbenchBeside, newResearchBeside, newAnalysisBeside, closeBoard, cancelCreation, cancelClose, closeNamedBoard, WORKBENCH_MARKER, RESEARCH_MARKER, ANALYSIS_MARKER, createBoardFolder, createSessionFile, listSchedulableBoards, boardKindOfRef, inspectResearchBoard, inspectQueuedTarget, runScheduledResearchBoard, currentBoardFacts, fromNamesBoard, boardUrlForRef, startQueueBoard, laneActionsBoards, workshopBoards, isClosing, closingStates, rollbackViews };
}
