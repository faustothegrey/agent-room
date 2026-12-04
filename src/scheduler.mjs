// Research scheduler: stores per-room scheduled tasks, checks prompt health and quota floor,
// and asks Boards to start or resume a scheduled research board through a narrow interface.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as defaultBoardKinds from './board-kinds.mjs';

export const SCHEDULE_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const SCHEDULE_EVERY_MS = 15_000;
const DEFAULT_QUOTA_FLOOR = 50;

const pad = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const firstLine = (text) => String(text ?? '').trim().split(/\r?\n/, 1)[0].trim();

export function createScheduler({
  boardKinds = defaultBoardKinds,
  boards,
  providers,
  notify = {},
  runningTasksFor = null,
} = {}) {
  const localRunning = new Map();
  const runningFor = (room) => {
    if (runningTasksFor) return runningTasksFor(room);
    const key = realpathSync(room.root);
    if (!localRunning.has(key)) localRunning.set(key, new Set());
    return localRunning.get(key);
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
    const empty = () => ({ version: 1, root: realpathSync(room.root), quotaFloor: DEFAULT_QUOTA_FLOOR, tasks: [] });
    if (!existsSync(file)) return empty();
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return empty();
      const quotaFloor = typeof parsed.quotaFloor === 'number' && Number.isFinite(parsed.quotaFloor) && parsed.quotaFloor >= 0 && parsed.quotaFloor <= 100
        ? parsed.quotaFloor : DEFAULT_QUOTA_FLOOR;
      const tasks = Array.isArray(parsed.tasks) ? parsed.tasks.filter((t) => t && typeof t.id === 'string') : [];
      return { version: 1, root: realpathSync(room.root), quotaFloor, tasks };
    } catch {
      return empty();
    }
  }

  function writeSchedule(room, data) {
    const file = scheduleFile(room);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, root: realpathSync(room.root), quotaFloor: data.quotaFloor, tasks: data.tasks }, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  function broadcastSchedule(room) {
    onChange(room);
  }

  // The research kind a task's board is created with; a task saved before kinds has none: Feasibility.
  const taskKind = (t) => ({ deep: t?.researchKind?.deep === true, theoretical: t?.researchKind?.theoretical === true });

  function getSchedule(room) {
    const data = readSchedule(room);
    const running = runningFor(room);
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
    };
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
    } else {
      throw new Error('Unknown schedule action.');
    }
    writeSchedule(room, data);
    broadcastSchedule(room);
    return getSchedule(room);
  }

  function recordTaskRun(room, taskId, status, reason, at, triggerKey, board) {
    const data = readSchedule(room);
    const task = data.tasks.find((t) => t.id === taskId);
    if (!task || (triggerKey !== undefined && task.lastTriggerKey !== triggerKey)) return;
    task.lastRun = { at, status, reason: reason ?? null, ...(board && { board }) };
    writeSchedule(room, data);
    broadcastSchedule(room);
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
      const models = new Map();
      for (const { provider, model } of info.agents ?? []) {
        if (!models.has(provider)) models.set(provider, new Set());
        models.get(provider).add(model ?? '');
      }
      const providerList = [...models.keys()];
      const failures = await Promise.all([...models].flatMap(([provider, providerModels]) => [...providerModels].map(async (model) => {
        const label = `${provider} (${model || 'CLI default'})`;
        try {
          const result = await providers.testPrompt(room, provider, model);
          return result.outcome === 'ok' ? null : `${label}: ${result.error}`;
        } catch (err) {
          return `${label}: ${err?.message || String(err)}`;
        }
      })));
      const failure = failures.find(Boolean);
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

  async function checkSchedule(room, now = null, opts = {}) {
    const data = readSchedule(room);
    if (!data.tasks.length) return [];
    const current = now ?? new Date();
    const today = day(current);
    const nowTime = `${pad(current.getHours())}:${pad(current.getMinutes())}`;
    const triggerKey = `${today} ${nowTime}`;
    const running = runningFor(room);
    const due = [];
    let changed = false;
    for (const task of data.tasks) {
      if (!task.enabled) continue;
      if (task.time !== nowTime) continue;
      if (task.kind === 'research' && (task.date !== today || task.lastTriggerKey || running.has(task.id))) continue;
      if (task.lastTriggerKey === triggerKey) continue;
      task.lastTriggerKey = triggerKey;
      changed = true;
      due.push(task.id);
    }
    if (changed) writeSchedule(room, data);
    return Promise.all(due.map((id) => runScheduledTask(room, id, { ...opts, now })));
  }

  return { scheduleFile, readSchedule, writeSchedule, broadcastSchedule, getSchedule, saveSchedule,
    runScheduledTask, checkSchedule };
}
