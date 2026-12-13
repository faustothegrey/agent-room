import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createScheduler } from '../src/scheduler.mjs';

function makeFixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'scheduler-unit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const room = { root, scheduleFile: join(root, 'schedule.json') };
  const notices = [];
  let changes = 0;
  const runCalls = [];
  const promptCalls = [];

  const boards = {
    listSchedulableBoards: () => [{ ref: '2026-11-20-study', name: '2026-11-20-study', title: 'Study', section: null }],
    boardKindOfRef: (_room, ref) => (ref === '2026-11-21-a-workbench' ? 'workbench' : 'research'),
    inspectResearchBoard: (_room, boardName) => ({
      exists: true,
      isResearch: true,
      busy: false,
      title: boardName ? 'Study' : null,
      agents: [{ name: 'A', provider: 'claude', model: 'sonnet' }],
    }),
    runResearchBoard: async (_room, req) => {
      runCalls.push(req);
      const boardName = req.board ?? '2026-11-21-new-study';
      if (!req.board) req.onBoardCreated?.(boardName);
      req.onFirstTurn?.({ boardName, boardTitle: req.title || 'New study' });
      const stoppedReason = await req.beforeLap?.({ lap: 1, activeProviders: ['claude'] });
      if (stoppedReason) return { status: 'stopped', reason: stoppedReason, boardName, boardTitle: req.title || 'New study' };
      return { status: 'ran', reason: null, boardName, boardTitle: req.title || 'New study' };
    },
    ...overrides.boards,
  };

  const providers = {
    testPrompt: async (_room, provider, model) => {
      promptCalls.push({ provider, model });
      return { outcome: 'ok' };
    },
    fetchQuota: async () => ({ claude: { ok: true } }),
    checkQuotaFloor: () => ({ ok: true }),
    ...overrides.providers,
  };

  const scheduler = createScheduler({
    boards,
    providers,
    notify: {
      onChange: () => { changes++; },
      onNotice: (_room, text, error) => notices.push({ text, error }),
    },
  });

  return { room, scheduler, notices, runCalls, promptCalls, getChanges: () => changes };
}

test('scheduler: stores tasks, lists boards from Boards interface, and rejects unschedulable workbench refs via board-kinds', (t) => {
  const { room, scheduler, getChanges } = makeFixture(t);
  const initial = scheduler.getSchedule(room);
  assert.equal(initial.quotaFloor, 20);
  assert.deepEqual(initial.boards, [{ ref: '2026-11-20-study', name: '2026-11-20-study', title: 'Study', section: null }]);
  assert.deepEqual(initial.tasks, []);

  assert.throws(
    () => scheduler.saveSchedule(room, { action: 'add', board: '2026-11-21-a-workbench', prompt: 'run', time: '09:00' }),
    /Workbenches cannot be scheduled/,
  );
  assert.throws(
    () => scheduler.saveSchedule(room, { action: 'add', kind: 'research', title: 'Bad date', prompt: 'run', date: '2026-02-30', time: '09:00' }),
    /valid local date/,
  );

  const added = scheduler.saveSchedule(room, {
    action: 'add', kind: 'research', title: 'Morning scan', prompt: 'Check findings', date: '2026-11-21', time: '09:00',
    researchKind: { deep: true, theoretical: false },
  });
  assert.equal(added.tasks.length, 1);
  assert.deepEqual(added.tasks[0].researchKind, { deep: true, theoretical: false });

  const id = added.tasks[0].id;
  const floored = scheduler.saveSchedule(room, { action: 'floor', quotaFloor: 65 });
  assert.equal(floored.quotaFloor, 65);
  const toggled = scheduler.saveSchedule(room, { action: 'toggle', id, enabled: false });
  assert.equal(toggled.tasks[0].enabled, false);
  const deleted = scheduler.saveSchedule(room, { action: 'delete', id });
  assert.deepEqual(deleted.tasks, []);
  assert.equal(getChanges(), 4);
});

test('scheduler: checks due time, prompt health, and pre-run/between-lap quota floor without touching board internals', async (t) => {
  let promptOk = true;
  let preQuotaOk = true;
  let lapQuotaOk = true;
  let quotaCalls = 0;

  const { room, scheduler, notices, runCalls, promptCalls } = makeFixture(t, {
    providers: {
      testPrompt: async (_room, provider, model) => {
        promptCalls.push({ provider, model });
        return promptOk ? { outcome: 'ok' } : { outcome: 'error', error: 'auth expired' };
      },
      fetchQuota: async () => ({ call: ++quotaCalls }),
      checkQuotaFloor: (_room, quota) => {
        if (quota.call === 1 && !preQuotaOk) return { ok: false, reason: 'below floor' };
        if (quota.call > 1 && !lapQuotaOk) return { ok: false, reason: 'dropped mid-run' };
        return { ok: true };
      },
    },
  });

  const input = { kind: 'research', title: 'Quota scan', prompt: 'Investigate', date: '2026-11-21', time: '03:00' };
  const id = scheduler.saveSchedule(room, { action: 'add', ...input }).tasks[0].id;

  // Wrong minute: not due.
  assert.deepEqual(await scheduler.checkSchedule(room, new Date(2026, 10, 21, 3, 1)), []);

  // Prompt health failure: skips without calling Boards.runResearchBoard.
  promptOk = false;
  const skippedPrompt = await scheduler.checkSchedule(room, new Date(2026, 10, 21, 3, 0));
  assert.equal(skippedPrompt[0].status, 'skipped');
  assert.match(skippedPrompt[0].reason, /Test prompt failed for claude \(sonnet\): auth expired/);
  assert.equal(runCalls.length, 0);
  assert.equal(notices.at(-1).error, true);

  // One-shot never catches up on the same time without an edit.
  promptOk = true;
  assert.deepEqual(await scheduler.checkSchedule(room, new Date(2026, 10, 21, 3, 0)), []);

  // Editing time resets trigger; pre-run quota failure skips.
  scheduler.saveSchedule(room, { action: 'edit', id, ...input, time: '03:01' });
  preQuotaOk = false;
  const skippedQuota = await scheduler.checkSchedule(room, new Date(2026, 10, 21, 3, 1));
  assert.equal(skippedQuota[0].status, 'skipped');
  assert.equal(skippedQuota[0].reason, 'below floor');
  assert.equal(runCalls.length, 0);

  // Editing time again; pre-run passes, between-lap quota guard stops the run.
  scheduler.saveSchedule(room, { action: 'edit', id, ...input, time: '03:02' });
  preQuotaOk = true;
  lapQuotaOk = false;
  quotaCalls = 0;
  const stopped = await scheduler.checkSchedule(room, new Date(2026, 10, 21, 3, 2));
  assert.equal(stopped[0].status, 'stopped');
  assert.match(stopped[0].reason, /quota guard before lap 2: dropped mid-run/);
  assert.equal(runCalls.length, 1);
  assert.equal(scheduler.getSchedule(room).tasks[0].lastRun.status, 'stopped');
  assert.equal(scheduler.getSchedule(room).tasks[0].lastRun.board, '2026-11-21-new-study');
});

test('scheduler: recurring task links created board, skips busy boards, and prevents overlapping runs', async (t) => {
  let busy = false;
  let release;
  const { room, scheduler, runCalls } = makeFixture(t, {
    boards: {
      inspectResearchBoard: (_room, boardName) => ({
        exists: true,
        isResearch: true,
        busy,
        title: boardName ? 'Daily scan' : null,
        agents: [{ name: 'A', provider: 'claude', model: '' }],
      }),
      runResearchBoard: async (_room, req) => {
        runCalls.push(req);
        const boardName = req.board ?? '2026-11-21-daily-scan';
        if (!req.board) req.onBoardCreated?.(boardName);
        if (release === 'hold') {
          await new Promise((r) => { release = r; });
        }
        return { status: 'ran', reason: null, boardName, boardTitle: 'Daily scan' };
      },
    },
  });

  const id = scheduler.saveSchedule(room, {
    action: 'add', kind: 'recurring', title: 'Daily scan', prompt: 'Check updates', time: '04:00',
  }).tasks[0].id;

  const first = await scheduler.runScheduledTask(room, id, { now: new Date(2026, 10, 21, 4, 0) });
  assert.equal(first.status, 'ran');
  assert.equal(scheduler.getSchedule(room).tasks[0].board, '2026-11-21-daily-scan');

  // Busy board is skipped before running.
  busy = true;
  const skippedBusy = await scheduler.runScheduledTask(room, id, { now: new Date(2026, 10, 22, 4, 0) });
  assert.equal(skippedBusy.status, 'skipped');
  assert.match(skippedBusy.reason, /round or summary in progress/);
  assert.equal(runCalls.length, 1);

  // Overlapping run of the same task ID is skipped while in flight.
  busy = false;
  release = 'hold';
  const inFlight = scheduler.runScheduledTask(room, id, { now: new Date(2026, 10, 23, 4, 0) });
  await new Promise((r) => setTimeout(r, 10));
  const overlap = await scheduler.runScheduledTask(room, id, { now: new Date(2026, 10, 23, 4, 0) });
  assert.equal(overlap.status, 'skipped');
  assert.match(overlap.reason, /already in progress/);
  release();
  assert.equal((await inFlight).status, 'ran');
  assert.equal(runCalls.length, 2);
  assert.equal(runCalls[1].board, '2026-11-21-daily-scan');
});
