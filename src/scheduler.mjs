// Research and queued-board scheduler: stores per-room scheduled tasks and queued-board
// appointments, checks prompt health and quota floor, and asks Boards or Queue to launch them
// through narrow interfaces.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as defaultBoardKinds from './board-kinds.mjs';
const { normalizeTestEvidence } = await import(`./lanes.mjs${new URL(import.meta.url).search}`);
const MAX_BOARD_STARTS = 3;

export const SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const SCHEDULE_EVERY_MS = 15_000;
export const QUEUE_PROBE_RETRY_MS = 5 * 60_000;
const DEFAULT_QUOTA_FLOOR = 20;

const pad = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const firstLine = (text) => String(text ?? '').trim().split(/\r?\n/, 1)[0].trim();
const clipFirstLine = (text) => { const l = String(text).trim().split('\n')[0]; return l.length > 120 ? l.slice(0, 117) + '…' : l; };
const RUN_ATTENTION_KIND = new Map([
  ['ran', 'scheduled-done'],
  ['skipped', 'scheduled-skipped'],
  ['failed', 'scheduled-failed'],
  ['stopped', 'scheduled-failed'],
]);

function normalizeApproved(raw) {
  const kind = String(raw?.kind ?? '').trim().toLowerCase();
  const researchKind = kind === 'research'
    ? { deep: raw?.researchKind?.deep === true, theoretical: raw?.researchKind?.theoretical === true }
    : { deep: false, theoretical: false };
  const from = String(raw?.from ?? '').trim();
  const body = String(raw?.body ?? '').trim();
  const sendBack = raw?.sendBack === true;
  return { kind, researchKind, from, body, sendBack };
}

function approvedMatches(a, b) {
  if (!a || !b) return false;
  const na = normalizeApproved(a);
  const nb = normalizeApproved(b);
  return na.kind === nb.kind
    && na.researchKind.deep === nb.researchKind.deep
    && na.researchKind.theoretical === nb.researchKind.theoretical
    && na.from === nb.from
    && na.body === nb.body
    && na.sendBack === nb.sendBack;
}

function parseQueuedStartAt(body) {
  if (typeof body?.startAt === 'string' && body.startAt.trim()) {
    const ms = Date.parse(body.startAt.trim());
    if (!Number.isFinite(ms)) throw new Error('Enter a valid start date and time.');
    return new Date(ms).toISOString();
  }
  const date = String(body?.date ?? '').trim();
  const time = String(body?.time ?? '').trim();
  if (!SCHEDULE_TIME_RE.test(time)) throw new Error('Enter a local time in 24-hour HH:MM format.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Enter a valid local date.');
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const parsed = new Date(y, mo - 1, d, h, mi, 0, 0);
  if (!Number.isFinite(parsed.getTime()) || day(parsed) !== date) throw new Error('Enter a valid local date.');
  return parsed.toISOString();
}

export function createScheduler({
  boardKinds = defaultBoardKinds,
  boards,
  queue = null,
  providers,
  notify = {},
  runningTasksFor = null,
  probeRetryMs = QUEUE_PROBE_RETRY_MS,
} = {}) {
  const localRunning = new Map();
  const localPreflight = new Map();
  const runningFor = (room) => {
    if (runningTasksFor) return runningTasksFor(room);
    const key = realpathSync(room.root);
    if (!localRunning.has(key)) localRunning.set(key, new Set());
    return localRunning.get(key);
  };
  const preflightFor = (room) => {
    const key = realpathSync(room.root);
    if (!localPreflight.has(key)) localPreflight.set(key, new Set());
    return localPreflight.get(key);
  };
  const onChange = (room) => notify.onChange?.(room);
  const onNotice = (room, text, error = false) => notify.onNotice?.(room, text, error);

  // Per-room schedule stored in agent-room's local state, outside the project's working tree:
  // ~/.local/state/agent-room/schedules/<sha256 of realpath(room folder)>.json
  function scheduleFile(room) {
    return room.scheduleFile ?? join(homedir(), '.local', 'state', 'agent-room', 'schedules',
      createHash('sha256').update(realpathSync(room.root)).digest('hex') + '.json');
  }

  function readSchedule(room) {
    const file = scheduleFile(room);
    const empty = () => ({ version: 1, root: realpathSync(room.root), quotaFloor: DEFAULT_QUOTA_FLOOR, tasks: [], queued: {}, followUpGrants: {}, spentGrants: {}, boardStarts: [] });
    if (!existsSync(file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return empty();
      const quotaFloor = typeof parsed.quotaFloor === 'number' && Number.isFinite(parsed.quotaFloor) && parsed.quotaFloor >= 0 && parsed.quotaFloor <= 100
        ? parsed.quotaFloor : DEFAULT_QUOTA_FLOOR;
      const tasks = Array.isArray(parsed.tasks) ? parsed.tasks.filter((t) => t && typeof t.id === 'string') : [];
      const queued = {};
      if (parsed.queued && typeof parsed.queued === 'object' && !Array.isArray(parsed.queued)) {
        for (const [id, entry] of Object.entries(parsed.queued)) {
          if (typeof id !== 'string' || !id || basename(id) !== id || !entry || typeof entry !== 'object') continue;
          if (typeof entry.startAt !== 'string' || !entry.approved || typeof entry.approved !== 'object') continue;
          queued[id] = {
            appointmentId: typeof entry.appointmentId === 'string' ? entry.appointmentId : '',
            startAt: entry.startAt,
            title: typeof entry.title === 'string' ? entry.title : id,
            approved: normalizeApproved(entry.approved),
            state: typeof entry.state === 'string' ? entry.state : 'scheduled',
            reason: typeof entry.reason === 'string' ? entry.reason : null,
            lastRun: entry.lastRun ?? null,
            lastProbeAt: typeof entry.lastProbeAt === 'string' ? entry.lastProbeAt : null,
            lastProbeFailed: entry.lastProbeFailed === true,
            delegated: entry.delegated && typeof entry.delegated === 'object' && typeof entry.delegated.board === 'string'
              ? {
                  board: entry.delegated.board,
                  boardTitle: typeof entry.delegated.boardTitle === 'string' ? entry.delegated.boardTitle : null,
                  grantId: typeof entry.delegated.grantId === 'string' ? entry.delegated.grantId : null,
                  summaryId: typeof entry.delegated.summaryId === 'string' ? entry.delegated.summaryId : null,
                }
              : null,
          };
        }
      }
      const followUpGrants = {};
      if (parsed.followUpGrants && typeof parsed.followUpGrants === 'object' && !Array.isArray(parsed.followUpGrants)) {
        for (const [boardRef, grantId] of Object.entries(parsed.followUpGrants)) {
          if (typeof boardRef === 'string' && boardRef.trim() && typeof grantId === 'string' && grantId.trim()) {
            followUpGrants[boardRef.trim()] = grantId.trim();
          }
        }
      }
      const spentGrants = {};
      if (parsed.spentGrants && typeof parsed.spentGrants === 'object' && !Array.isArray(parsed.spentGrants)) {
        for (const [grantId, info] of Object.entries(parsed.spentGrants)) {
          if (typeof grantId !== 'string' || !grantId || !info || typeof info !== 'object') continue;
          spentGrants[grantId] = {
            board: typeof info.board === 'string' ? info.board : '',
            summaryId: typeof info.summaryId === 'string' ? info.summaryId : null,
            queueId: typeof info.queueId === 'string' ? info.queueId : null,
            at: typeof info.at === 'string' ? info.at : '',
          };
        }
      }
      const boardStarts = Array.isArray(parsed.boardStarts) ? parsed.boardStarts.filter((entry) =>
        entry && typeof entry.ref === 'string' && typeof entry.transcript === 'string' && entry.transcript
        && Number.isInteger(entry.remaining) && entry.remaining >= 0 && entry.remaining <= MAX_BOARD_STARTS) : [];
      return { version: 1, root: realpathSync(room.root), quotaFloor, tasks, queued, followUpGrants, spentGrants, boardStarts };
    } catch {
      return empty();
    }
  }

  function writeSchedule(room, data) {
    const file = scheduleFile(room);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({
        version: 1,
        root: realpathSync(room.root),
        quotaFloor: data.quotaFloor,
        tasks: data.tasks,
        queued: data.queued ?? {},
        followUpGrants: data.followUpGrants ?? {},
        spentGrants: data.spentGrants ?? {},
        boardStarts: data.boardStarts ?? [],
      }, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  function startCountEntries(room, data, board, { checkTranscript = true } = {}) {
    const name = basename(board.ref);
    return data.boardStarts.filter(({ ref, transcript }) =>
      basename(ref) === name && boards.boardStartIdentity(room, ref, checkTranscript ? transcript : null)?.dir === board.dir);
  }

  function readBoardStarts(room, ref) {
    const board = boards?.boardStartIdentity?.(room, ref);
    if (!board) return null;
    return startCountEntries(room, readSchedule(room), board)[0]?.remaining ?? MAX_BOARD_STARTS;
  }

  function updateBoardStarts(room, ref, remainingFor) {
    const board = boards?.boardStartIdentity?.(room, ref);
    if (!board?.transcript) return null;
    const data = readSchedule(room);
    const [existing] = startCountEntries(room, data, board);
    const remaining = remainingFor(existing?.remaining);
    if (remaining === null) return null;
    if (existing?.remaining !== remaining) {
      if (existing) existing.remaining = remaining;
      else data.boardStarts.push({ ref: board.ref, transcript: board.transcript, remaining });
      writeSchedule(room, data);
    }
    return remaining;
  }

  function useBoardStart(room, ref) {
    return updateBoardStarts(room, ref, (remaining = MAX_BOARD_STARTS) => remaining > 0 ? remaining - 1 : null);
  }

  function resetBoardStarts(room, ref) {
    return updateBoardStarts(room, ref, () => MAX_BOARD_STARTS);
  }

  function initializeBoardStarts(room, ref, { fresh, delegated }) {
    if (!fresh) {
      if (delegated) updateBoardStarts(room, ref, (remaining = 0) => remaining);
      return;
    }
    const board = boards?.boardStartIdentity?.(room, ref);
    if (!board?.transcript) return;
    const data = readSchedule(room);
    // This directory was just claimed for a new board. Clear stale counts even when a
    // previous board at the same path used exactly the same minute in its transcript name.
    const stale = new Set(startCountEntries(room, data, board, { checkTranscript: false }));
    const kept = data.boardStarts.filter((entry) => !stale.has(entry));
    if (delegated) kept.push({ ref: board.ref, transcript: board.transcript, remaining: 0 });
    if (!delegated && kept.length === data.boardStarts.length) return;
    data.boardStarts = kept;
    writeSchedule(room, data);
  }

  // Resolve the identity before the folder disappears. Only remove the count after deletion succeeds.
  function prepareBoardStartsDeletion(room, ref) {
    const board = boards?.boardStartIdentity?.(room, ref);
    if (!board) return null;
    const entries = startCountEntries(room, readSchedule(room), board);
    if (!entries.length) return null;
    return () => {
      const data = readSchedule(room);
      data.boardStarts = data.boardStarts.filter((entry) =>
        !entries.some((old) => old.ref === entry.ref && old.transcript === entry.transcript));
      writeSchedule(room, data);
    };
  }

  function broadcastSchedule(room) {
    onChange(room);
  }

  // The research kind a task's board is created with; a task saved before kinds has none: Feasibility.
  const taskKind = (t) => ({ deep: t?.researchKind?.deep === true, theoretical: t?.researchKind?.theoretical === true });
  const queueRunningKey = (queueId) => `queue:${queueId}`;

  function queuedView(room, queueId, entry, running) {
    const isRunning = running.has(queueRunningKey(queueId));
    const approved = normalizeApproved(entry.approved);
    const source = approved.sendBack && approved.from && boards?.resolveSource
      ? boards.resolveSource(room, approved.from)
      : null;
    return {
      id: queueId,
      title: entry.title || queueId,
      startAt: entry.startAt,
      approved,
      ...(source ? { source } : {}),
      state: isRunning ? 'running' : entry.state,
      reason: isRunning ? null : (entry.reason ?? null),
      running: isRunning,
      lastRun: entry.lastRun ?? null,
      delegated: entry.delegated ? { board: entry.delegated.board, boardTitle: entry.delegated.boardTitle ?? null } : null,
    };
  }

  function getFollowUpGrant(room, boardRef) {
    const ref = typeof boardRef === 'string' ? boardRef.trim() : '';
    if (!ref) return null;
    const data = readSchedule(room);
    const grantId = data.followUpGrants[ref] ?? null;
    if (!grantId || data.spentGrants[grantId]) return null;
    return grantId;
  }

  function setFollowUpGrant(room, boardRef, allow, preferredGrantId = null) {
    const ref = typeof boardRef === 'string' ? boardRef.trim() : '';
    if (!ref) return null;
    const data = readSchedule(room);
    if (allow) {
      const existing = data.followUpGrants[ref];
      if (existing && !data.spentGrants[existing] && (!preferredGrantId || existing === preferredGrantId)) {
        return existing;
      }
      const grantId = (preferredGrantId && !data.spentGrants[preferredGrantId])
        ? preferredGrantId
        : randomBytes(8).toString('hex');
      data.followUpGrants[ref] = grantId;
      writeSchedule(room, data);
      broadcastSchedule(room);
      return grantId;
    }
    if (ref in data.followUpGrants) {
      delete data.followUpGrants[ref];
      writeSchedule(room, data);
      broadcastSchedule(room);
    }
    return null;
  }

  function isGrantSpent(room, grantId) {
    if (!grantId) return false;
    return !!readSchedule(room).spentGrants[grantId];
  }

  function activeFollowUpGrant(room, { hasAgents = false, boardRef = null, pendingGrant = null } = {}) {
    if (!hasAgents) return null;
    if (boardRef) return getFollowUpGrant(room, boardRef);
    if (!pendingGrant || isGrantSpent(room, pendingGrant)) return null;
    return pendingGrant;
  }

  function scheduledAttention(room) {
    const data = readSchedule(room);
    const items = [];
    for (const task of data.tasks) {
      const run = task.lastRun;
      if (!run?.at) continue;
      const kind = RUN_ATTENTION_KIND.get(run.status) ?? null;
      if (!kind) continue;
      const boardName = run.board || task.board || null;
      items.push({
        identity: [task.id],
        kind,
        text: `Scheduled research ${run.status === 'ran' ? 'finished' : run.status}${run.reason ? `: ${run.reason}` : ''}`,
        at: run.at,
        boardRef: null,
        boardName,
        fallbackTitle: task.title || boardName || clipFirstLine(task.prompt || 'Scheduled research'),
      });
    }
    for (const [queueId, appt] of Object.entries(data.queued ?? {})) {
      const run = appt.lastRun;
      if (!run?.at) continue;
      const kind = RUN_ATTENTION_KIND.get(run.status) ?? null;
      if (!kind) continue;
      const boardRef = run.board || null;
      const boardName = boardRef && boardRef.startsWith('discussions/') ? boardRef.slice('discussions/'.length) : boardRef;
      items.push({
        identity: ['queued', queueId],
        kind,
        text: `Scheduled board ${run.status === 'ran' ? 'finished' : run.status}${run.reason ? `: ${run.reason}` : ''}`,
        at: run.at,
        boardRef,
        boardName,
        fallbackTitle: appt.title || boardRef || clipFirstLine(appt.approved?.body || 'Scheduled board'),
      });
    }
    return items;
  }

  function isSummarySpent(room, grantId, summaryId) {
    if (!grantId || !summaryId) return false;
    return readSchedule(room).spentGrants[grantId]?.summaryId === summaryId;
  }

  // ── A summary's delegated follow-up (Schedule: line) ──
  // The first `Schedule:` line of a summary (outside quotes): null when there is none, `invalid`
  // when it doesn't read "Schedule: discussions/queue/<file> at <now | YYYY-MM-DD HH:MM>".
  function parseSummarySchedule(summary) {
    const lines = String(summary ?? '').split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('>')) continue;
      const clean = trimmed.replace(/^[-*•]\s*/, '').replace(/[*_`]/g, '').trim();
      if (!/^Schedule:/i.test(clean)) continue;
      const m = /^Schedule:\s*discussions\/queue\/([^/\s\\]+\.md)\s+at\s+(now|\d{4}-\d{2}-\d{2}\s+(?:[01]\d|2[0-3]):[0-5]\d)\.?$/i.exec(clean);
      if (!m) return { raw: clean, invalid: true };
      const queueId = m[1];
      const whenRaw = m[2].trim();
      if (whenRaw.toLowerCase() === 'now') {
        return { raw: clean, invalid: false, queueId, when: 'now', date: null, time: null };
      }
      const [date, time] = whenRaw.split(/\s+/);
      return { raw: clean, invalid: false, queueId, when: `${date} ${time}`, date, time };
    }
    return null;
  }

  function sameLaunchDetails(a, b) {
    if (!a || !b) return false;
    const kindA = String(a.kind ?? '').trim().toLowerCase();
    const kindB = String(b.kind ?? '').trim().toLowerCase();
    if (kindA !== kindB) return false;
    if (kindA === 'research') {
      if (!!a.researchKind?.deep !== !!b.researchKind?.deep) return false;
      if (!!a.researchKind?.theoretical !== !!b.researchKind?.theoretical) return false;
    }
    return String(a.from ?? '').trim() === String(b.from ?? '').trim()
      && String(a.body ?? '').trim() === String(b.body ?? '').trim()
      && !!a.sendBack === !!b.sendBack;
  }

  // The queued-board snapshot a summary keeps after one draft: `draftText` null (a pass or a failed
  // turn) keeps `previous`; a draft with no valid Schedule: line clears it; a draft naming the same
  // queue file and time as `previous` keeps `previous` (its first snapshot); any other valid line
  // takes a new snapshot of the queued board through Queue (approved: null when it isn't there).
  function nextDraftSnapshot(room, previous, draftText) {
    if (draftText == null) return previous;
    const parsed = parseSummarySchedule(draftText);
    const lineKey = parsed && !parsed.invalid ? `${parsed.queueId}@${parsed.when}` : null;
    if (!lineKey) return null;
    if (previous && previous.lineKey === lineKey) return previous;
    const cur = queue?.inspectQueuedBoard(room, parsed.queueId);
    return {
      lineKey,
      queueId: parsed.queueId,
      approved: cur ? {
        kind: cur.kind,
        researchKind: { deep: !!cur.researchKind?.deep, theoretical: !!cur.researchKind?.theoretical },
        from: cur.from,
        body: cur.body,
        ...(cur.sendBack ? { sendBack: true } : {}),
      } : null,
    };
  }

  // Whether an agreed summary's Schedule: line is accepted for this board. `grantId` is the grant
  // captured when the summary started (undefined: use `currentGrantId`), `currentGrantId` the
  // board's active grant now. Returns { request, queueId, title, when, grantId, summaryId } for
  // scheduleDelegatedQueue, or a refusal: { scheduled: false, reason } (not agreed, no line),
  // { scheduled: false, duplicate: true } (this summary already spent its grant), or
  // { scheduled: false, ignored: true, reason, message } with the note to show. Writes nothing.
  function delegatedScheduleRequest(room, { result, snapshot = null, grantId = undefined, currentGrantId = null, now = null } = {}) {
    if (!result || result.outcome !== 'agreed') return { scheduled: false, reason: 'not agreed' };
    const parsed = parseSummarySchedule(result.text);
    if (!parsed) return { scheduled: false, reason: 'no schedule line' };
    const board = boards.currentBoard(room);
    const boardRef = board?.ref ?? null;
    const summaryId = createHash('sha256').update(`${boardRef ?? ''}\n${result.text}`).digest('hex').slice(0, 16);
    const targetGrantId = grantId !== undefined ? grantId : currentGrantId;
    if (targetGrantId && isSummarySpent(room, targetGrantId, summaryId)) {
      return { scheduled: false, duplicate: true };
    }
    const ignore = (reason, message) => ({ scheduled: false, ignored: true, reason, message: `Ignored Schedule line in summary: ${message}` });
    if (!targetGrantId) return ignore('permission off', 'Allow one scheduled follow-up is not enabled for this board.');
    if (currentGrantId !== targetGrantId) return ignore('grant changed', 'follow-up permission changed during the summary.');
    if (parsed.invalid) {
      return ignore('invalid format', `invalid format (${parsed.raw}). Expected "Schedule: discussions/queue/<file> at <now | YYYY-MM-DD HH:MM>".`);
    }
    const current = queue?.inspectQueuedBoard(room, parsed.queueId);
    if (!current) return ignore('missing file', `discussions/queue/${parsed.queueId} was not found or is not an eligible queued board.`);
    const fromRef = String(current.from ?? '').trim();
    if (!(fromRef && boards.fromNamesCurrentBoard(room, fromRef))) {
      return ignore('from mismatch', `${parsed.queueId} does not name this board in from:.`);
    }
    const snap = snapshot && snapshot.queueId === parsed.queueId ? snapshot.approved : null;
    if (!snap || !sameLaunchDetails(snap, current)) {
      return ignore('changed since draft', `${parsed.queueId} changed between the summary draft and agreement.`);
    }
    const startPayload = parsed.when === 'now'
      ? { startAt: (now ?? new Date()).toISOString() }
      : { date: parsed.date, time: parsed.time };
    return {
      request: {
        queueId: parsed.queueId,
        title: current.title,
        ...startPayload,
        approved: snap,
        delegated: { board: boardRef, boardTitle: board?.title || boardRef, grantId: targetGrantId, summaryId },
      },
      queueId: parsed.queueId,
      title: current.title,
      when: parsed.when,
      grantId: targetGrantId,
      summaryId,
    };
  }

  function getSchedule(room) {
    const data = readSchedule(room);
    const running = runningFor(room);
    const queued = Object.entries(data.queued)
      .map(([id, entry]) => queuedView(room, id, entry, running))
      .sort((a, b) => (Date.parse(a.startAt) || 0) - (Date.parse(b.startAt) || 0) || a.id.localeCompare(b.id));
    return {
      quotaFloor: data.quotaFloor,
      boards: boards?.listSchedulableBoards ? boards.listSchedulableBoards(room) : [],
      tasks: data.tasks.map((t) => ({
        id: t.id,
        kind: t.kind,
        title: t.title, date: t.date, board: t.board ?? null,
        prompt: t.prompt,
        time: t.time,
        enabled: !!t.enabled,
        researchKind: taskKind(t),
        lastRun: t.lastRun ?? null,
        running: running.has(t.id),
      })),
      queued,
    };
  }

  function getQueuedSchedule(room, queueId, currentBoard = null) {
    const data = readSchedule(room);
    const entry = data.queued[queueId];
    if (!entry) return null;
    const view = queuedView(room, queueId, entry, runningFor(room));
    if (currentBoard && !view.running && (view.state === 'scheduled' || view.state === 'waiting') && !approvedMatches(view.approved, currentBoard)) {
      return { ...view, state: 'needs-reapproval', reason: 'Queued board changed since it was scheduled. Review and schedule again.' };
    }
    return view;
  }

  function clearQueuedSchedule(room, queueId) {
    if (!queueId || runningFor(room).has(queueRunningKey(queueId))) return false;
    const data = readSchedule(room);
    if (!data.queued[queueId]) return false;
    delete data.queued[queueId];
    writeSchedule(room, data);
    broadcastSchedule(room);
    return true;
  }

  function markQueuedNeedsReapproval(room, queueId, reason = 'Queued board was edited. Review and schedule again.') {
    if (!queueId || runningFor(room).has(queueRunningKey(queueId))) return false;
    const data = readSchedule(room);
    const entry = data.queued[queueId];
    if (!entry) return false;
    if (entry.state === 'needs-reapproval' && entry.reason === reason) return false;
    entry.state = 'needs-reapproval';
    entry.reason = reason;
    entry.lastProbeAt = null;
    entry.lastProbeFailed = false;
    writeSchedule(room, data);
    broadcastSchedule(room);
    return true;
  }

  function validateTaskInput(room, body) {
    const kind = body?.kind;
    if (kind !== 'research' && kind !== 'recurring') {
      const boardKind = body?.board && boards?.boardKindOfRef ? boards.boardKindOfRef(room, body.board) : null;
      if (boardKind === 'workbench' && !boardKinds.isSchedulable(boardKind)) throw new Error('Workbenches cannot be scheduled.');
      throw new Error('Choose a research task type.');
    }
    const title = String(body.title ?? '').trim();
    const prompt = String(body.prompt ?? '').trim();
    const time = String(body.time ?? '').trim();
    if (!prompt) throw new Error('Enter a prompt for the scheduled run.');
    if (!SCHEDULE_TIME_RE.test(time)) throw new Error('Enter a local time in 24-hour HH:MM format.');
    if (kind === 'research') {
      const date = String(body.date ?? '').trim();
      const parsed = new Date(`${date}T12:00:00`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) || day(parsed) !== date) throw new Error('Enter a valid local date.');
      return { kind, title, prompt, date, time, enabled: true, researchKind: taskKind(body) };
    }
    return { kind, title, prompt, time, enabled: body.enabled === undefined ? true : !!body.enabled, researchKind: taskKind(body) };
  }

  function validateQueuedScheduleInput(room, body) {
    const queueId = String(body.queueId ?? body.id ?? '').trim();
    if (!queueId || basename(queueId) !== queueId || queueId.includes('/') || queueId.includes('\\')) {
      throw new Error('Invalid queued board identifier.');
    }
    if (runningFor(room).has(queueRunningKey(queueId))) {
      throw new Error('This queued board is already running.');
    }
    const startAt = parseQueuedStartAt(body);
    const approved = normalizeApproved(body.approved);
    if (!boardKinds.BOARD_KINDS.includes(approved.kind)) {
      throw new Error(`Board kind "${approved.kind || 'unknown'}" cannot be scheduled.`);
    }
    if (!approved.body) {
      throw new Error(approved.kind === 'workbench' ? 'Queued board has no worker instruction to send.' : 'Queued board has no opening message to send.');
    }
    if (approved.kind !== 'workbench' && approved.body.startsWith('/')) {
      throw new Error('Opening message for a discussion board cannot start with /.');
    }
    let title = String(body.title ?? '').trim() || queueId;
    if (queue?.inspectQueuedBoard) {
      const current = queue.inspectQueuedBoard(room, queueId);
      if (!current) throw new Error('Queued board not found.');
      if (current.pendingStatus === 'sending') {
        throw new Error('This may already have been sent. Check the board before sending again.');
      }
      if (!approvedMatches(approved, current)) {
        throw new Error('This queued board changed since you opened Schedule start. Review the updated details and try again.');
      }
      if (current.title) title = current.title;
    }
    return { queueId, title, startAt, approved };
  }

  function saveSchedule(room, body) {
    if (!body || typeof body !== 'object') throw new Error('Invalid schedule request.');
    const data = readSchedule(room);
    const action = body.action;
    if (action === 'floor') {
      const floor = Number(body.quotaFloor);
      if (!Number.isFinite(floor) || floor < 0 || floor > 100) throw new Error('Quota floor must be a number between 0 and 100.');
      data.quotaFloor = Math.round(floor);
    } else if (action === 'add') {
      const fields = validateTaskInput(room, body);
      data.tasks.push({ id: randomBytes(8).toString('hex'), ...fields, lastRun: null, lastTriggerKey: null });
    } else if (action === 'edit') {
      const task = data.tasks.find((t) => t.id === body.id);
      if (!task) throw new Error('Scheduled task not found.');
      if (task.kind !== body.kind) throw new Error('Cannot change task type.');
      const fields = validateTaskInput(room, body);
      const timeChanged = task.time !== fields.time || task.date !== fields.date;
      // Once a task's board exists, the board's saved kind wins: the task keeps the kind it had.
      if (task.board) fields.researchKind = taskKind(task);
      Object.assign(task, fields);
      if (timeChanged) { task.lastTriggerKey = null; if (task.kind === 'research') task.lastRun = null; }
    } else if (action === 'toggle') {
      const task = data.tasks.find((t) => t.id === body.id);
      if (!task) throw new Error('Scheduled task not found.');
      task.enabled = !!body.enabled;
    } else if (action === 'delete') {
      const before = data.tasks.length;
      data.tasks = data.tasks.filter((t) => t.id !== body.id);
      if (data.tasks.length === before) throw new Error('Scheduled task not found.');
    } else if (action === 'scheduleQueue') {
      // Manual scheduleQueue always records a manual booking and ignores any client-supplied delegated field.
      const { queueId, title, startAt, approved } = validateQueuedScheduleInput(room, body);
      data.queued[queueId] = {
        appointmentId: randomBytes(8).toString('hex'),
        startAt,
        title,
        approved,
        state: 'scheduled',
        reason: null,
        lastRun: null,
        lastProbeAt: null,
        lastProbeFailed: false,
        delegated: null,
      };
    } else if (action === 'cancelQueued') {
      const queueId = String(body.queueId ?? body.id ?? '').trim();
      if (!queueId || !data.queued[queueId]) throw new Error('Scheduled queued board not found.');
      if (runningFor(room).has(queueRunningKey(queueId))) {
        throw new Error('Cannot cancel a scheduled board while it is running.');
      }
      delete data.queued[queueId];
    } else {
      throw new Error('Unknown schedule action.');
    }
    writeSchedule(room, data);
    broadcastSchedule(room);
    return getSchedule(room);
  }

  // Server-side only: schedules a queued board from an agreed summary and atomically spends the
  // board's exact grantId in the same schedule.json write. Preserves any active appointment.
  function scheduleDelegatedQueue(room, body) {
    if (!body || typeof body !== 'object') throw new Error('Invalid delegated schedule request.');
    const delegatedRaw = body.delegated;
    const board = typeof delegatedRaw?.board === 'string' ? delegatedRaw.board.trim() : '';
    const boardTitle = typeof delegatedRaw?.boardTitle === 'string' ? delegatedRaw.boardTitle.trim() || null : null;
    const grantId = typeof delegatedRaw?.grantId === 'string' ? delegatedRaw.grantId.trim() : '';
    const summaryId = typeof delegatedRaw?.summaryId === 'string' ? delegatedRaw.summaryId.trim() || null : null;
    if (!board || !grantId) throw new Error('Delegated scheduling requires a board and active permission grant.');

    const data = readSchedule(room);
    const existingSpent = data.spentGrants[grantId];
    if (existingSpent) {
      if (summaryId && existingSpent.summaryId === summaryId) {
        return { duplicate: true, schedule: getSchedule(room) };
      }
      throw new Error('This board has already used its scheduled follow-up permission.');
    }
    if (data.followUpGrants[board] !== grantId) {
      throw new Error('The follow-up permission for this summary is no longer active.');
    }

    const { queueId, title, startAt, approved } = validateQueuedScheduleInput(room, body);
    const existingAppt = data.queued[queueId];
    const hasActiveAppt = !!existingAppt && (
      runningFor(room).has(queueRunningKey(queueId))
      || existingAppt.state === 'scheduled'
      || existingAppt.state === 'waiting'
      || existingAppt.state === 'running'
    );
    if (hasActiveAppt) {
      throw new Error(`${queueId} already has an active scheduled start.`);
    }

    delete data.followUpGrants[board];
    data.spentGrants[grantId] = {
      board,
      summaryId,
      queueId,
      at: new Date().toISOString(),
    };
    data.queued[queueId] = {
      appointmentId: randomBytes(8).toString('hex'),
      startAt,
      title,
      approved,
      state: 'scheduled',
      reason: null,
      lastRun: null,
      lastProbeAt: null,
      lastProbeFailed: false,
      delegated: { board, boardTitle, grantId, summaryId },
    };
    writeSchedule(room, data);
    broadcastSchedule(room);
    return { duplicate: false, schedule: getSchedule(room) };
  }

  function recordTaskRun(room, taskId, status, reason, at, triggerKey, board) {
    const data = readSchedule(room);
    const task = data.tasks.find((t) => t.id === taskId);
    if (!task || (triggerKey !== undefined && task.lastTriggerKey !== triggerKey)) return;
    task.lastRun = { at, status, reason: reason ?? null, ...(board && { board }) };
    writeSchedule(room, data);
    broadcastSchedule(room);
  }

  function updateQueuedEntry(room, queueId, patch) {
    const data = readSchedule(room);
    const entry = data.queued[queueId];
    if (!entry) return false;
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (JSON.stringify(entry[k]) !== JSON.stringify(v)) {
        entry[k] = v;
        changed = true;
      }
    }
    if (!changed) return false;
    writeSchedule(room, data);
    broadcastSchedule(room);
    return true;
  }

  async function runTestPrompts(room, models) {
    const failures = await Promise.all([...models].flatMap(([provider, providerModels]) => [...providerModels].map(async (model) => {
      const label = `${provider} (${model || 'CLI default'})`;
      try {
        const result = await providers.testPrompt(room, provider, model);
        return result.outcome === 'ok' ? null : `${label}: ${result.error}`;
      } catch (err) {
        return `${label}: ${err?.message || String(err)}`;
      }
    })));
    return failures.find(Boolean) ?? null;
  }

  function providerModelsOf(agents) {
    const models = new Map();
    for (const { provider, model } of agents ?? []) {
      if (!provider) continue;
      if (!models.has(provider)) models.set(provider, new Set());
      models.get(provider).add(model ?? '');
    }
    return models;
  }

  async function runScheduledTask(room, taskId, { now = null, loadRoom } = {}) {
    const data = readSchedule(room);
    const task = data.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    return runScheduledResearch(room, task, data, { now, loadRoom });
  }

  async function runScheduledResearch(room, task, data, { now, loadRoom }) {
    const at = (now ?? new Date()).toISOString();
    const clockMs = () => now ? now.getTime() : Date.now();
    let started = false;
    let knownBoardTitle = null;
    const title = task.title?.trim();
    const finish = (status, reason, boardName = null, boardTitle = null) => {
      recordTaskRun(room, task.id, status, reason, at, task.lastTriggerKey, boardName);
      if (!started && (status === 'skipped' || status === 'failed')) {
        const label = title || boardTitle || knownBoardTitle || task.board || firstLine(task.prompt);
        onNotice(room, `Scheduled research did not start: ${label} — ${reason}`, true);
      }
      return { status, reason };
    };
    const running = runningFor(room);
    if (running.has(task.id)) {
      return finish('skipped', 'A round or summary is already in progress for this task');
    }
    running.add(task.id);
    broadcastSchedule(room);
    try {
      const info = boards.inspectResearchBoard(room, task.board ?? null);
      if (info.title) knownBoardTitle = info.title;
      if (task.board && (!info.exists || !info.isResearch)) {
        throw new Error(`Research board ${task.board} was not found.`);
      }
      if (info.busy) {
        return finish('skipped', `${task.board} has a round or summary in progress`);
      }
      const models = providerModelsOf(info.agents);
      const providerList = [...models.keys()];
      const failure = await runTestPrompts(room, models);
      if (failure) {
        return finish('skipped', `Test prompt failed for ${failure}`);
      }
      const quota = await providers.fetchQuota(room);
      const check = providers.checkQuotaFloor(room, quota, providerList, data.quotaFloor, { now: clockMs() });
      if (!check.ok) {
        return finish('skipped', check.reason);
      }
      const outcome = await boards.runResearchBoard(room, {
        board: task.board ?? null,
        title: task.title,
        prompt: task.prompt,
        researchKind: taskKind(task),
        loadRoom,
        onBoardCreated(boardName) {
          if (task.kind === 'recurring' && !task.board && boardName) {
            const current = readSchedule(room), stored = current.tasks.find((t) => t.id === task.id);
            if (stored) { stored.board = boardName; writeSchedule(room, current); broadcastSchedule(room); }
          }
        },
        onFirstTurn({ boardName, boardTitle }) {
          started = true;
          const display = boardTitle || boardName;
          const label = title && title !== display ? `${display} (${title})` : display;
          onNotice(room, `Scheduled research started: ${label}`);
        },
        beforeLap: async ({ lap, activeProviders, fetchQuota, checkQuotaFloor }) => {
          const q = fetchQuota ? await fetchQuota() : await providers.fetchQuota(room);
          const floor = readSchedule(room).quotaFloor;
          const next = checkQuotaFloor
            ? checkQuotaFloor(q, activeProviders, floor, { now: clockMs() })
            : providers.checkQuotaFloor(room, q, activeProviders, floor, { now: clockMs() });
          return next.ok ? null : `Scheduled run stopped early by quota guard before lap ${lap + 1}: ${next.reason}`;
        },
      });
      return finish(outcome.status, outcome.reason ?? null, outcome.boardName ?? null, outcome.boardTitle ?? null);
    } catch (err) {
      return finish('failed', err.message);
    } finally {
      running.delete(task.id);
      broadcastSchedule(room);
    }
  }

  async function tryStartQueuedBoard(room, queueId, { now = null } = {}) {
    const clockMs = () => (now ? now.getTime() : Date.now());
    const nowIso = () => new Date(clockMs()).toISOString();
    const running = runningFor(room);
    const preflight = preflightFor(room);
    const queueKey = queueRunningKey(queueId);

    const data = readSchedule(room);
    const appt = data.queued[queueId];
    if (!appt || !(appt.state === 'scheduled' || appt.state === 'waiting')) {
      return { launched: false, status: 'ignored' };
    }
    const appointmentId = appt.appointmentId || '';
    const updateWaitingIfActive = (patch) => {
      const currentEntry = readSchedule(room).queued[queueId];
      if (!currentEntry || (currentEntry.appointmentId || '') !== appointmentId) return false;
      if (!(currentEntry.state === 'scheduled' || currentEntry.state === 'waiting')) return false;
      return updateQueuedEntry(room, queueId, patch);
    };
    if (preflight.size > 0) {
      return { launched: false, status: 'waiting', reason: 'Waiting for another scheduled board to finish' };
    }
    if (running.size > 0) {
      const reason = 'Waiting for another scheduled board to finish';
      updateWaitingIfActive({ state: 'waiting', reason });
      return { launched: false, status: 'waiting', reason };
    }
    if (!queue?.inspectQueuedBoard || !queue?.startQueuedBoard) {
      return { launched: false, status: 'ignored' };
    }

    const inspectAndValidate = (expectedAppt) => {
      const current = queue.inspectQueuedBoard(room, queueId);
      const label = expectedAppt.title || current?.title || queueId;
      if (!current) {
        const reason = 'Queued board not found.';
        updateQueuedEntry(room, queueId, { state: 'failed', reason, lastRun: { at: nowIso(), status: 'failed', reason } });
        onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
        return { ok: false, result: { launched: false, status: 'failed', reason } };
      }
      if (current.pendingStatus === 'sending') {
        const reason = 'This may already have been sent. Check the board before sending again.';
        updateQueuedEntry(room, queueId, {
          state: 'needs-review',
          reason,
          lastRun: { at: nowIso(), status: 'skipped', reason, ...(current.pendingBoard && { board: current.pendingBoard }) },
        });
        onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
        return { ok: false, result: { launched: false, status: 'skipped', reason } };
      }
      if (!approvedMatches(expectedAppt.approved, current)) {
        const reason = 'Queued board changed since it was scheduled. Review and schedule again.';
        updateQueuedEntry(room, queueId, {
          state: 'needs-reapproval',
          reason,
          lastRun: { at: nowIso(), status: 'skipped', reason },
        });
        onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
        return { ok: false, result: { launched: false, status: 'skipped', reason } };
      }
      if (current.starting) {
        const reason = 'Queued board is already starting';
        updateWaitingIfActive({ state: 'waiting', reason });
        return { ok: false, result: { launched: false, status: 'waiting', reason } };
      }
      return { ok: true, current, label };
    };

    const initial = inspectAndValidate(appt);
    if (!initial.ok) return initial.result;
    const { current } = initial;

    // Preflight is tracked separately from `running` so Cancel/Edit/Drop remain available until dispatch.
    preflight.add(queueKey);
    try {
      const info = boards?.inspectQueuedBoard
        ? boards.inspectQueuedBoard(room, { kind: current.kind, pendingBoardRef: current.pendingBoard ?? null })
        : { agents: [] };
      const models = providerModelsOf(info?.agents);
      const providerList = [...models.keys()];

      // Check quota BEFORE running Test prompts.
      let quota = await providers.fetchQuota(room);
      let floor = readSchedule(room).quotaFloor;
      let check = providers.checkQuotaFloor(room, quota, providerList, floor, { now: clockMs() });

      const lastProbeMs = appt.lastProbeAt ? Date.parse(appt.lastProbeAt) : NaN;
      if (!check.ok) {
        const needsRefresh = check.needsRefresh === true
          || /stale|missing|unreadable|new reading is required/i.test(check.reason ?? '');
        if (!needsRefresh) {
          updateWaitingIfActive({ state: 'waiting', reason: check.reason, lastProbeFailed: false });
          return { launched: false, status: 'waiting', reason: check.reason };
        }
        if (Number.isFinite(lastProbeMs) && (clockMs() - lastProbeMs) < probeRetryMs) {
          updateWaitingIfActive({ state: 'waiting', reason: check.reason });
          return { launched: false, status: 'waiting', reason: check.reason };
        }
      } else if (appt.lastProbeFailed && Number.isFinite(lastProbeMs) && (clockMs() - lastProbeMs) < probeRetryMs) {
        const reason = appt.reason || 'Waiting to retry Test prompt';
        updateWaitingIfActive({ state: 'waiting', reason });
        return { launched: false, status: 'waiting', reason };
      }

      const probeAt = nowIso();
      const failure = await runTestPrompts(room, models);
      if (failure) {
        const reason = `Test prompt failed for ${failure}`;
        updateWaitingIfActive({ state: 'waiting', reason, lastProbeAt: probeAt, lastProbeFailed: true });
        return { launched: false, status: 'waiting', reason };
      }

      // Always re-check quota AFTER Test prompts on both fresh and stale paths (workbenches included).
      quota = await providers.fetchQuota(room);
      floor = readSchedule(room).quotaFloor;
      check = providers.checkQuotaFloor(room, quota, providerList, floor, { now: clockMs() });
      if (!check.ok) {
        updateWaitingIfActive({ state: 'waiting', reason: check.reason, lastProbeAt: probeAt, lastProbeFailed: false });
        return { launched: false, status: 'waiting', reason: check.reason };
      }

      // Synchronously re-check appointment identity, startAt, concurrency, and full approved launch details right before dispatch.
      const freshAppt = readSchedule(room).queued[queueId];
      if (!freshAppt || (freshAppt.appointmentId || '') !== appointmentId || !(freshAppt.state === 'scheduled' || freshAppt.state === 'waiting')) {
        return { launched: false, status: 'ignored' };
      }
      const freshStartMs = Date.parse(freshAppt.startAt);
      if (!Number.isFinite(freshStartMs) || freshStartMs > clockMs()) {
        return { launched: false, status: 'ignored' };
      }
      if (running.size > 0) {
        const reason = 'Waiting for another scheduled board to finish';
        updateWaitingIfActive({ state: 'waiting', reason, lastProbeAt: probeAt, lastProbeFailed: false });
        return { launched: false, status: 'waiting', reason };
      }
      const verified = inspectAndValidate(freshAppt);
      if (!verified.ok) return verified.result;
      const label = verified.label;

      running.add(queueKey);
      updateQueuedEntry(room, queueId, { state: 'running', reason: null, lastProbeAt: probeAt, lastProbeFailed: false });

      const runPromise = (async () => {
        let started = false;
        try {
          const beforeLap = async ({ lap, activeProviders, fetchQuota, checkQuotaFloor }) => {
            const q = fetchQuota ? await fetchQuota() : await providers.fetchQuota(room);
            const currentFloor = readSchedule(room).quotaFloor;
            const next = checkQuotaFloor
              ? checkQuotaFloor(q, activeProviders, currentFloor, { now: clockMs() })
              : providers.checkQuotaFloor(room, q, activeProviders, currentFloor, { now: clockMs() });
            return next.ok ? null : `Scheduled run stopped early by quota guard before lap ${lap + 1}: ${next.reason}`;
          };
          const launchResult = await queue.startQueuedBoard(room, queueId, freshAppt.approved.body, {
            scheduled: true,
            sendBack: !!freshAppt.approved.sendBack,
            delegatedAppointmentId: freshAppt.delegated ? appointmentId : null,
            expectedApproved: freshAppt.approved,
            beforeLap,
            onFirstTurn({ boardName, boardTitle } = {}) {
              if (started) return;
              started = true;
              const display = boardTitle || boardName || label;
              onNotice(room, `Scheduled board started: ${display}`);
            },
          });
          const outcome = launchResult?.completion
            ? await launchResult.completion
            : { status: 'ran', reason: null, boardName: launchResult?.boardRef ?? null };
          const status = outcome?.status || 'ran';
          const reason = outcome?.reason ?? null;
          const boardRef = launchResult?.boardRef || outcome?.boardName || null;
          const tested = normalizeTestEvidence(outcome?.tested);
          const finalState = status === 'ran' ? 'done' : status === 'stopped' ? 'stopped' : 'failed';
          updateQueuedEntry(room, queueId, {
            state: finalState,
            reason,
            lastRun: { at: nowIso(), status, reason, ...(boardRef && { board: boardRef }), ...(tested && { tested }) },
          });
          return { queueId, status, reason, board: boardRef, ...(tested && { tested }) };
        } catch (err) {
          if (err?.payload?.changed) {
            const reason = err.message || 'Queued board changed since it was scheduled.';
            updateQueuedEntry(room, queueId, {
              state: 'needs-reapproval',
              reason,
              lastRun: { at: nowIso(), status: 'skipped', reason },
            });
            onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
            return { queueId, status: 'skipped', reason };
          }
          if (err?.payload?.ambiguous) {
            const reason = err.message || 'This may already have been sent. Check the board before sending again.';
            const bRef = err.payload.boardRef ?? null;
            updateQueuedEntry(room, queueId, {
              state: 'needs-review',
              reason,
              lastRun: { at: nowIso(), status: 'skipped', reason, ...(bRef && { board: bRef }) },
            });
            onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
            return { queueId, status: 'skipped', reason };
          }
          const reason = err?.message || String(err);
          updateQueuedEntry(room, queueId, {
            state: 'failed',
            reason,
            lastRun: { at: nowIso(), status: 'failed', reason },
          });
          if (!started) onNotice(room, `Scheduled board did not start: ${label} — ${reason}`, true);
          return { queueId, status: 'failed', reason };
        } finally {
          running.delete(queueKey);
          broadcastSchedule(room);
        }
      })();

      return { launched: true, promise: runPromise };
    } finally {
      preflight.delete(queueKey);
    }
  }

  async function checkSchedule(room, now = null, opts = {}) {
    const data = readSchedule(room);
    const queuedEntries = Object.entries(data.queued ?? {});
    if (!data.tasks.length && !queuedEntries.length) return [];
    const current = now ?? new Date();
    const today = day(current);
    const nowTime = `${pad(current.getHours())}:${pad(current.getMinutes())}`;
    const triggerKey = `${today} ${nowTime}`;
    const running = runningFor(room);

    // 1. Scheduled research tasks: exact minute match, never wait for queued boards.
    const dueResearch = [];
    let changed = false;
    for (const task of data.tasks) {
      if (!task.enabled) continue;
      if (task.time !== nowTime) continue;
      if (task.kind === 'research' && (task.date !== today || task.lastTriggerKey || running.has(task.id))) continue;
      if (task.lastTriggerKey === triggerKey) continue;
      task.lastTriggerKey = triggerKey;
      changed = true;
      dueResearch.push(task.id);
    }
    if (changed) writeSchedule(room, data);
    const promises = dueResearch.map((id) => runScheduledTask(room, id, { ...opts, now }));

    // 2. Recover any queued appointment left in 'running' after a crash/restart.
    for (const [queueId, entry] of queuedEntries) {
      if (entry.state === 'running' && !running.has(queueRunningKey(queueId))) {
        if (entry.delegated && entry.approved.sendBack && entry.appointmentId) {
          await boards?.recoverDelegatedReturn?.(room, entry.appointmentId);
          const currentEntry = readSchedule(room).queued[queueId];
          if (currentEntry?.appointmentId !== entry.appointmentId || currentEntry.state !== 'running') continue;
        }
        const currentBoard = queue?.inspectQueuedBoard?.(room, queueId) ?? null;
        if (currentBoard?.pendingStatus === 'sending') {
          const reason = 'This may already have been sent. Check the board before sending again.';
          updateQueuedEntry(room, queueId, {
            state: 'needs-review',
            reason,
            lastRun: { at: current.toISOString(), status: 'skipped', reason, ...(currentBoard.pendingBoard && { board: currentBoard.pendingBoard }) },
          });
        } else {
          const reason = 'Interrupted by restart';
          updateQueuedEntry(room, queueId, {
            state: 'failed',
            reason,
            lastRun: { at: current.toISOString(), status: 'failed', reason },
          });
        }
      }
    }

    // 3. Scheduled queued boards: earliest start (missed runs catch up), wait if any scheduled board is running.
    const preflight = preflightFor(room);
    const freshQueued = Object.entries(readSchedule(room).queued ?? {})
      .filter(([queueId, entry]) => {
        if (running.has(queueRunningKey(queueId)) || preflight.has(queueRunningKey(queueId))) return false;
        if (entry.state !== 'scheduled' && entry.state !== 'waiting') return false;
        const startMs = Date.parse(entry.startAt);
        return Number.isFinite(startMs) && startMs <= current.getTime();
      })
      .sort(([idA, a], [idB, b]) => (Date.parse(a.startAt) || 0) - (Date.parse(b.startAt) || 0) || idA.localeCompare(idB));

    for (const [queueId] of freshQueued) {
      if (preflight.size > 0) continue;
      if (running.size > 0) {
        updateQueuedEntry(room, queueId, { state: 'waiting', reason: 'Waiting for another scheduled board to finish' });
        continue;
      }
      const attempt = await tryStartQueuedBoard(room, queueId, { now });
      if (attempt.launched && attempt.promise) {
        promises.push(attempt.promise);
      }
    }

    return Promise.all(promises);
  }

  return {
    scheduleFile,
    readSchedule,
    writeSchedule,
    readBoardStarts,
    useBoardStart,
    resetBoardStarts,
    initializeBoardStarts,
    prepareBoardStartsDeletion,
    broadcastSchedule,
    getSchedule,
    getQueuedSchedule,
    getFollowUpGrant,
    setFollowUpGrant,
    isGrantSpent,
    activeFollowUpGrant,
    scheduledAttention,
    isSummarySpent,
    parseSummarySchedule,
    nextDraftSnapshot,
    delegatedScheduleRequest,
    clearQueuedSchedule,
    markQueuedNeedsReapproval,
    saveSchedule,
    scheduleDelegatedQueue,
    runScheduledTask,
    checkSchedule,
  };
}
