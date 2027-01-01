// Room-local board queue: reads Markdown queued board files from discussions/queue/, keeps order and
// pending launch state in a separate agent-room state file, watches discussions/queue/ for
// agent-added files, and launches queued boards through the Boards port.
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync,
  renameSync, unlinkSync, watch, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as defaultBoardKinds from './board-kinds.mjs';

export const QUEUE_REL_DIR = join('discussions', 'queue');
const SAFE_QUEUED_BOARD_ID_RE = /^[^/\\.\0][^/\\\0]*\.md$/;
const WATCH_DEBOUNCE_MS = 120;

export const queueStateFilePath = (realRoot, home = homedir()) => join(
  home,
  '.local',
  'state',
  'agent-room',
  'queues',
  createHash('sha256').update(realRoot).digest('hex') + '.json',
);

export function checkQueuedBoardFile(dir, name) {
  if (typeof name !== 'string' || !SAFE_QUEUED_BOARD_ID_RE.test(name) || basename(name) !== name) {
    return { eligible: false, safe: false, path: null, stat: null };
  }
  if (!dir) return { eligible: false, safe: true, path: null, stat: null };
  const full = join(dir, name);
  try {
    const stat = lstatSync(full);
    if (!stat.isFile()) return { eligible: false, safe: true, path: full, stat: null };
    return { eligible: true, safe: true, path: full, stat };
  } catch {
    return { eligible: false, safe: true, path: full, stat: null };
  }
}

const pad = (n) => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function slugify(text) {
  const s = String(text ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || 'board';
}

function unquoteYaml(raw) {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\nrt])/g, (_, ch) => (
      ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch
    ));
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function quoteYaml(value) {
  const s = String(value ?? '').replace(/\r\n/g, '\n');
  if (!s) return '""';
  if (/[\n:#"'{}[\],&*?|<>=!%@`]|^\s|\s$|^[-?]\s/.test(s) || /^(?:true|false|null|~)$/i.test(s)) {
    return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
  }
  return s;
}

function parseBool(value) {
  const s = unquoteYaml(value).toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

function fallbackTitle(id) {
  const stem = String(id ?? '').replace(/\.md$/i, '').replace(/^\d{4}-\d{2}-\d{2}-/, '');
  return stem ? stem.replace(/[-_]+/g, ' ') : String(id ?? 'Untitled board');
}

export function parseQueuedBoardMarkdown(raw, { id = '', mtimeMs = 0, boardKinds = defaultBoardKinds } = {}) {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const fields = {};
  let body = text;
  if (fm) {
    body = text.slice(fm[0].length);
    for (const line of fm[1].split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      fields[m[1].toLowerCase()] = m[2];
    }
  }
  const rawKind = unquoteYaml(fields.kind ?? '').toLowerCase();
  const kind = boardKinds.BOARD_KINDS.includes(rawKind) ? rawKind : (rawKind || 'sprint');
  const title = unquoteYaml(fields.title ?? '').trim() || fallbackTitle(id);
  const why = unquoteYaml(fields.why ?? '').trim();
  const from = unquoteYaml(fields.from ?? '').trim();
  const by = unquoteYaml(fields.by ?? '').trim();
  const date = unquoteYaml(fields.date ?? '').trim();
  const sendBack = fields['send-back'] !== undefined ? parseBool(fields['send-back']) : false;
  const researchKind = {
    deep: fields.deep !== undefined ? parseBool(fields.deep) : false,
    theoretical: fields.theoretical !== undefined ? parseBool(fields.theoretical) : false,
  };
  return {
    id,
    kind,
    title,
    why,
    from,
    by,
    date,
    sendBack,
    researchKind,
    body: body.trim(),
    mtimeMs,
  };
}

export function serializeQueuedBoardMarkdown({ kind, title, why = '', from = '', by = '', date = '', sendBack = false, researchKind = null, body = '' }) {
  const lines = [
    '---',
    `kind: ${quoteYaml(kind)}`,
    `title: ${quoteYaml(title)}`,
  ];
  if (why) lines.push(`why: ${quoteYaml(why)}`);
  if (from) lines.push(`from: ${quoteYaml(from)}`);
  if (by) lines.push(`by: ${quoteYaml(by)}`);
  if (date) lines.push(`date: ${quoteYaml(date)}`);
  if (sendBack) lines.push('send-back: true');
  if (kind === 'research') {
    if (researchKind?.deep) lines.push('deep: true');
    if (researchKind?.theoretical) lines.push('theoretical: true');
  }
  lines.push('---', '', String(body ?? '').trim(), '');
  return lines.join('\n');
}

export function createQueue({
  boardKinds = defaultBoardKinds,
  boards,
  schedule = null,
  notify = {},
  startingFor = null,
} = {}) {
  const localStarting = new Map();
  const watchers = new Map();

  const roomKey = (room) => realpathSync(room.root);
  const startingSetFor = (room) => {
    if (startingFor) return startingFor(room);
    const key = roomKey(room);
    if (!localStarting.has(key)) localStarting.set(key, new Set());
    return localStarting.get(key);
  };
  const onChange = (room) => notify.onChange?.(room);

  function queueDir(room) {
    return join(room.root, QUEUE_REL_DIR);
  }

  // Per-room queue order and pending launch state, stored outside the project's working tree:
  // ~/.local/state/agent-room/queues/<sha256 of realpath(room folder)>.json
  function queueStateFile(room) {
    return room.queueStateFile ?? queueStateFilePath(roomKey(room));
  }

  function readState(room) {
    const file = queueStateFile(room);
    const empty = () => ({ version: 1, root: roomKey(room), order: [], pending: {} });
    if (!existsSync(file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return empty();
      const order = Array.isArray(parsed.order)
        ? [...new Set(parsed.order.filter((id) => typeof id === 'string' && SAFE_QUEUED_BOARD_ID_RE.test(id)))]
        : [];
      const pending = {};
      if (parsed.pending && typeof parsed.pending === 'object') {
        for (const [id, entry] of Object.entries(parsed.pending)) {
          if (!SAFE_QUEUED_BOARD_ID_RE.test(id) || !entry || typeof entry !== 'object') continue;
          if (typeof entry.boardRef === 'string' && entry.boardRef.trim()) {
            const status = entry.status === 'sending' || entry.status === 'accepted' ? entry.status : 'created';
            pending[id] = {
              boardRef: entry.boardRef.trim(),
              kind: typeof entry.kind === 'string' ? entry.kind : 'sprint',
              at: typeof entry.at === 'string' ? entry.at : '',
              status,
              ...(typeof entry.sendBack === 'boolean' ? { sendBack: entry.sendBack } : {}),
            };
          }
        }
      }
      return { version: 1, root: roomKey(room), order, pending };
    } catch {
      return empty();
    }
  }

  function writeState(room, state) {
    const file = queueStateFile(room);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const payload = {
      version: 1,
      root: roomKey(room),
      order: Array.isArray(state.order) ? state.order : [],
      pending: state.pending && typeof state.pending === 'object' ? state.pending : {},
    };
    try {
      writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  function queuedBoardPath(room, id) {
    if (typeof id !== 'string' || !SAFE_QUEUED_BOARD_ID_RE.test(id) || basename(id) !== id) {
      throw new Error('Invalid queued board identifier.');
    }
    return join(queueDir(room), id);
  }

  // Snapshot file names before parsing: repairing an existing queue file is still an edit.
  function queuedFileIds(room) {
    const dir = queueDir(room);
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && SAFE_QUEUED_BOARD_ID_RE.test(entry.name))
        .map((entry) => entry.name);
    } catch (err) {
      // A missing directory is an empty queue. Other errors leave the snapshot unknown.
      return err.code === 'ENOENT' ? [] : null;
    }
  }

  function readQueuedBoardFiles(room) {
    const dir = queueDir(room);
    const queuedBoards = new Map();
    for (const id of queuedFileIds(room) ?? []) {
      const check = checkQueuedBoardFile(dir, id);
      if (!check.eligible) continue;
      try {
        const raw = readFileSync(check.path, 'utf8');
        const parsed = parseQueuedBoardMarkdown(raw, { id, mtimeMs: check.stat.mtimeMs, boardKinds });
        queuedBoards.set(id, parsed);
      } catch {
        // Ignore transiently unreadable or removed files.
      }
    }
    return queuedBoards;
  }

  function listQueuedBoards(room) {
    const files = readQueuedBoardFiles(room);
    const state = readState(room);
    const starting = startingSetFor(room);
    const ordered = [];
    const seen = new Set();
    for (const id of state.order) {
      const queuedBoard = files.get(id);
      if (!queuedBoard || seen.has(id)) continue;
      seen.add(id);
      ordered.push(queuedBoard);
    }
    const remaining = [...files.values()].filter((queuedBoard) => !seen.has(queuedBoard.id));
    remaining.sort((a, b) => {
      const da = a.date || (a.mtimeMs ? new Date(a.mtimeMs).toISOString().slice(0, 10) : '');
      const db = b.date || (b.mtimeMs ? new Date(b.mtimeMs).toISOString().slice(0, 10) : '');
      return da.localeCompare(db) || (a.mtimeMs - b.mtimeMs) || a.id.localeCompare(b.id);
    });
    const combined = [...ordered, ...remaining];
    return combined.map((queuedBoard) => queuedBoardView(room, queuedBoard, state, starting.has(queuedBoard.id)));
  }

  function getQueue(room) {
    return { queuedBoards: listQueuedBoards(room) };
  }

  function validateQueuedBoardInput(room, body) {
    const kind = String(body?.kind ?? '').trim().toLowerCase();
    const roomType = boards?.roomType ? boards.roomType(room) : 'app';
    if (!boardKinds.BOARD_KINDS.includes(kind) || !boardKinds.canCreateKind(kind, roomType)) {
      throw new Error(`Board kind "${kind || 'unknown'}" cannot be created in this room.`);
    }
    const title = String(body?.title ?? '').trim();
    if (!title) throw new Error('Enter a title for the queued board.');
    const text = String(body?.body ?? '').trim();
    if (!text) throw new Error(kind === 'workbench' ? 'Enter a worker instruction.' : 'Enter an opening message.');
    if (kind !== 'workbench' && text.startsWith('/')) {
      throw new Error('Opening message for a discussion board cannot start with /.');
    }
    const why = String(body?.why ?? '').trim();
    const from = String(body?.from ?? '').trim();
    const sendBack = boardKinds.sendsResultBack({ from, sendBack: body?.sendBack });
    const researchKind = kind === 'research'
      ? { deep: body?.researchKind?.deep === true, theoretical: body?.researchKind?.theoretical === true }
      : { deep: false, theoretical: false };
    return { kind, title, why, from, sendBack, researchKind, body: text };
  }

  function createUniqueQueuedBoardFile(room, fields) {
    const dir = queueDir(room);
    mkdirSync(dir, { recursive: true });
    const date = fields.date || today();
    const base = `${date}-${slugify(fields.title)}`;
    const content = serializeQueuedBoardMarkdown({ ...fields, date });
    for (let n = 1; ; n++) {
      const id = n === 1 ? `${base}.md` : `${base}-${n}.md`;
      try {
        writeFileSync(join(dir, id), content, { flag: 'wx' });
        return id;
      } catch (err) {
        if (err.code === 'EEXIST') continue;
        throw err;
      }
    }
  }

  async function saveQueue(room, req) {
    if (!req || typeof req !== 'object') throw new Error('Invalid queue request.');
    const action = req.action;
    if (action === 'add') {
      const fields = validateQueuedBoardInput(room, req);
      const id = createUniqueQueuedBoardFile(room, {
        ...fields,
        by: String(req.by ?? '').trim() || 'User',
        date: today(),
      });
      ensureWatcher(room);
      onChange(room);
      return { id, ...getQueue(room) };
    }
    if (action === 'edit') {
      const full = queuedBoardPath(room, req.id);
      if (startingSetFor(room).has(req.id)) throw new Error('This queued board is starting and cannot be edited right now.');
      if (!existsSync(full)) throw new Error('Queued board not found.');
      const existing = parseQueuedBoardMarkdown(readFileSync(full, 'utf8'), { id: req.id, boardKinds });
      const fields = validateQueuedBoardInput(room, req);
      const content = serializeQueuedBoardMarkdown({
        ...fields,
        by: existing.by || 'User',
        date: existing.date || today(),
      });
      writeFileSync(full, content);
      schedule?.onEdit?.(room, req.id);
      onChange(room);
      return getQueue(room);
    }
    if (action === 'drop') {
      const full = queuedBoardPath(room, req.id);
      if (startingSetFor(room).has(req.id)) throw new Error('This queued board is starting and cannot be dropped right now.');
      if (!existsSync(full)) throw new Error('Queued board not found.');
      const state = readState(room);
      const started = state.pending[req.id]?.status === 'accepted' ? state.pending[req.id].boardRef : null;
      const { title } = parseQueuedBoardMarkdown(readFileSync(full, 'utf8'), { id: req.id, boardKinds });
      unlinkSync(full);
      if (started) boards?.onStarted?.(room, { id: req.id, boardRef: started, title });
      else boards?.onDropped?.(room, { id: req.id, title });
      state.order = state.order.filter((id) => id !== req.id);
      delete state.pending[req.id];
      writeState(room, state);
      schedule?.onDrop?.(room, req.id);
      onChange(room);
      return getQueue(room);
    }
    if (action === 'reorder') {
      if (!Array.isArray(req.order)) throw new Error('Order must be a list of queued board IDs.');
      const files = readQueuedBoardFiles(room);
      const seen = new Set();
      const nextOrder = [];
      for (const id of req.order) {
        if (typeof id !== 'string' || !SAFE_QUEUED_BOARD_ID_RE.test(id) || seen.has(id) || !files.has(id)) continue;
        seen.add(id);
        nextOrder.push(id);
      }
      const state = readState(room);
      state.order = nextOrder;
      writeState(room, state);
      onChange(room);
      return getQueue(room);
    }
    if (action === 'start') {
      const res = await startQueuedBoard(room, req.id, req.expectedBody, {
        forceResend: req.forceResend === true,
        sendBack: req.sendBack === true,
      });
      schedule?.onManualStart?.(room, req.id);
      return res;
    }
    throw new Error('Unknown queue action.');
  }

  function queuedBoardView(room, queuedBoard, state, starting = false) {
    const view = {
      id: queuedBoard.id,
      kind: queuedBoard.kind,
      title: queuedBoard.title,
      why: queuedBoard.why,
      from: queuedBoard.from,
      source: boards?.resolveSource ? boards.resolveSource(room, queuedBoard.from) : null,
      by: queuedBoard.by,
      date: queuedBoard.date,
      sendBack: !!queuedBoard.sendBack,
      researchKind: queuedBoard.kind === 'research' ? queuedBoard.researchKind : { deep: false, theoretical: false },
      body: queuedBoard.body,
      pendingBoard: state.pending[queuedBoard.id]?.boardRef ?? null,
      pendingStatus: state.pending[queuedBoard.id]?.status ?? null,
      pendingSendBack: typeof state.pending[queuedBoard.id]?.sendBack === 'boolean' ? state.pending[queuedBoard.id].sendBack : null,
      starting,
    };
    const sched = schedule?.getFor ? schedule.getFor(room, view) : null;
    if (sched) view.schedule = sched;
    return view;
  }

  function inspectQueuedBoard(room, id) {
    const check = checkQueuedBoardFile(queueDir(room), id);
    if (!check.eligible) return null;
    try {
      const raw = readFileSync(check.path, 'utf8');
      const parsed = parseQueuedBoardMarkdown(raw, { id, mtimeMs: check.stat.mtimeMs, boardKinds });
      const state = readState(room);
      return queuedBoardView(room, parsed, state, startingSetFor(room).has(id));
    } catch {
      return null;
    }
  }

  function hasUnscheduledFollowUp(room, ids, fromMatches) {
    const roomType = boards?.roomType ? boards.roomType(room) : 'app';
    return ids.some((id) => {
      const board = inspectQueuedBoard(room, id);
      if (!board?.body || !boardKinds.canCreateKind(board.kind, roomType) || !fromMatches(board.from)) return false;
      if (board.kind !== 'workbench' && board.body.startsWith('/')) return false;
      if (board.starting || ['sending', 'accepted'].includes(board.pendingStatus)) return false;
      return !board.schedule?.running
        && !['scheduled', 'waiting', 'running', 'needs-reapproval', 'needs-review'].includes(board.schedule?.state);
    });
  }

  function setPendingStatus(room, id, boardRef, kind, status, sendBack) {
    if (!boardRef) return;
    const current = readState(room);
    const prevSendBack = typeof current.pending[id]?.sendBack === 'boolean' ? current.pending[id].sendBack : undefined;
    const resolvedSendBack = typeof sendBack === 'boolean' ? sendBack : prevSendBack;
    current.pending[id] = {
      boardRef,
      kind,
      at: new Date().toISOString(),
      status,
      ...(typeof resolvedSendBack === 'boolean' ? { sendBack: resolvedSendBack } : {}),
    };
    writeState(room, current);
    onChange(room);
  }

  function clearQueuedBoardAfterAcceptance(room, full, id) {
    try { unlinkSync(full); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    const stateAfter = readState(room);
    stateAfter.order = stateAfter.order.filter((item) => item !== id);
    delete stateAfter.pending[id];
    writeState(room, stateAfter);
  }

  async function startQueuedBoard(room, id, expectedBody, { forceResend = false, scheduled = false, sendBack = false, expectedApproved = null, delegatedAppointmentId = null, beforeLap = null, onFirstTurn = null } = {}) {
    const full = queuedBoardPath(room, id);
    if (!existsSync(full)) throw new Error('Queued board not found.');
    const starting = startingSetFor(room);
    if (starting.has(id)) throw new Error('This queued board is already starting.');
    const queuedBoard = parseQueuedBoardMarkdown(readFileSync(full, 'utf8'), { id, boardKinds });
    if (typeof expectedBody !== 'string') {
      throw new Error('Confirm the exact text to send before starting this queued board.');
    }
    const stateBefore = readState(room);
    const approvedMismatch = expectedApproved && (
      queuedBoard.kind !== String(expectedApproved.kind ?? '').trim().toLowerCase()
      || (queuedBoard.kind === 'research' && (
        !!queuedBoard.researchKind?.deep !== !!expectedApproved.researchKind?.deep
        || !!queuedBoard.researchKind?.theoretical !== !!expectedApproved.researchKind?.theoretical
      ))
      || queuedBoard.from !== String(expectedApproved.from ?? '').trim()
      || queuedBoard.body !== String(expectedApproved.body ?? '').trim()
      || boardKinds.sendsResultBack(queuedBoard) !== boardKinds.sendsResultBack({ from: queuedBoard.from, sendBack: expectedApproved.sendBack })
    );
    if (queuedBoard.body !== expectedBody || approvedMismatch) {
      const updated = queuedBoardView(room, queuedBoard, stateBefore, false);
      const message = scheduled
        ? 'Queued board changed since it was scheduled. Review and schedule again.'
        : 'This queued board changed since you opened Start. Review the updated text below and confirm again.';
      const err = new Error(message);
      err.status = 409;
      err.payload = { changed: true, queuedBoard: updated, error: message, ...getQueue(room) };
      throw err;
    }
    const pending = stateBefore.pending[id] ?? null;

    // If the board already recorded acceptance before a restart, clear the queue entry without resending.
    if (pending?.status === 'accepted') {
      boards?.onStarted?.(room, { id, boardRef: pending.boardRef, title: queuedBoard.title });
      clearQueuedBoardAfterAcceptance(room, full, id);
      onChange(room);
      const url = boards?.boardUrlFor ? boards.boardUrlFor(room, pending.boardRef) : null;
      return { ok: true, boardRef: pending.boardRef, url, alreadyAccepted: true, ...getQueue(room) };
    }

    // An unresolved `sending` (e.g. after a restart) never resends or clears automatically.
    if (pending?.status === 'sending' && !forceResend) {
      const message = 'This may already have been sent. Check the board before sending again.';
      const err = new Error(message);
      err.status = 409;
      err.payload = {
        ambiguous: true,
        boardRef: pending.boardRef,
        queuedBoard: queuedBoardView(room, queuedBoard, stateBefore, false),
        error: message,
        ...getQueue(room),
      };
      throw err;
    }

    if (!queuedBoard.body) {
      throw new Error(queuedBoard.kind === 'workbench' ? 'Queued board has no worker instruction to send.' : 'Queued board has no opening message to send.');
    }
    if (queuedBoard.kind !== 'workbench' && queuedBoard.body.startsWith('/')) {
      throw new Error('Opening message for a discussion board cannot start with /.');
    }
    if (!pending) {
      const roomType = boards?.roomType ? boards.roomType(room) : 'app';
      if (!boardKinds.BOARD_KINDS.includes(queuedBoard.kind) || !boardKinds.canCreateKind(queuedBoard.kind, roomType)) {
        throw new Error(`Board kind "${queuedBoard.kind}" cannot be created in this room.`);
      }
    }
    if (!boards?.startQueuedBoard) throw new Error('Starting queued boards is unavailable in this room.');

    starting.add(id);
    onChange(room);
    const askedSendBack = scheduled && expectedApproved ? expectedApproved.sendBack : sendBack;
    const effectiveSendBack = boardKinds.sendsResultBack({ from: queuedBoard.from, sendBack: askedSendBack });
    const manualSendBack = scheduled ? undefined : effectiveSendBack;
    try {
      const result = await boards.startQueuedBoard(room, {
        queuedBoard,
        pendingBoardRef: pending?.boardRef ?? null,
        scheduled,
        sendBack: effectiveSendBack,
        delegatedAppointmentId: scheduled && expectedApproved ? delegatedAppointmentId : null,
        beforeLap,
        onFirstTurn,
        onBoardCreated(boardRef) {
          setPendingStatus(room, id, boardRef, queuedBoard.kind, 'created', manualSendBack);
        },
        onBeforeSend(boardRef) {
          setPendingStatus(room, id, boardRef, queuedBoard.kind, 'sending', manualSendBack);
        },
        onAccepted(boardRef) {
          setPendingStatus(room, id, boardRef, queuedBoard.kind, 'accepted', manualSendBack);
        },
        onRefused(boardRef) {
          setPendingStatus(room, id, boardRef, queuedBoard.kind, 'created', manualSendBack);
        },
      });
      // Before the queue file goes: after a crash in between, a retry finds `accepted` and repeats it.
      boards.onStarted?.(room, { id, boardRef: result.boardRef, title: queuedBoard.title });
      // Delete the queued board file only once the board accepted the text.
      clearQueuedBoardAfterAcceptance(room, full, id);
      return {
        ok: true,
        boardRef: result.boardRef,
        url: result.url ?? null,
        alreadyAccepted: !!result.alreadyAccepted,
        ...(result.completion ? { completion: result.completion } : {}),
        ...getQueue(room),
      };
    } finally {
      starting.delete(id);
      onChange(room);
    }
  }

  // Watches discussions/queue/ (or the deepest existing ancestor inside the room) so new files
  // dropped by agents appear in the UI automatically without requiring a reload.
  function watchTargetFor(room) {
    const root = roomKey(room);
    const qDir = join(root, QUEUE_REL_DIR);
    if (existsSync(qDir)) return qDir;
    const dDir = join(root, 'discussions');
    if (existsSync(dDir)) return dDir;
    return root;
  }

  function ensureWatcher(room) {
    let key;
    try { key = roomKey(room); } catch { return; }
    const target = watchTargetFor(room);
    const existing = watchers.get(key);
    if (existing && existing.target === target) {
      existing.room = room;
      return;
    }
    if (existing) {
      if (existing.timer) clearTimeout(existing.timer);
      try { existing.watcher.close(); } catch {}
      watchers.delete(key);
    }
    try {
      const entry = { target, room, timer: null, watcher: null };
      const watcher = watch(target, { persistent: false }, () => {
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (!existsSync(entry.room.root)) {
            try { watcher.close(); } catch {}
            if (watchers.get(key) === entry) watchers.delete(key);
            return;
          }
          try {
            const nextTarget = watchTargetFor(entry.room);
            if (nextTarget !== entry.target) ensureWatcher(entry.room);
            onChange(entry.room);
          } catch {}
        }, WATCH_DEBOUNCE_MS);
        entry.timer.unref?.();
      });
      watcher.on('error', () => {
        if (entry.timer) clearTimeout(entry.timer);
        try { watcher.close(); } catch {}
        if (watchers.get(key) === entry) watchers.delete(key);
      });
      entry.watcher = watcher;
      watchers.set(key, entry);
    } catch {
      // If watching isn't available on this filesystem, reads still work on demand.
    }
  }

  function stopWatcher(room) {
    let key;
    try { key = roomKey(room); } catch { return; }
    const existing = watchers.get(key);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    try { existing.watcher.close(); } catch {}
    watchers.delete(key);
  }

  return {
    queueDir,
    queueStateFile,
    readState,
    writeState,
    listQueuedBoards,
    queuedFileIds,
    hasUnscheduledFollowUp,
    inspectQueuedBoard,
    getQueue,
    saveQueue,
    startQueuedBoard,
    ensureWatcher,
    stopWatcher,
  };
}
