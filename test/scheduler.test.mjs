import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as boardKinds from '../src/board-kinds.mjs';
import { createQueue, serializeQueuedBoardMarkdown } from '../src/queue.mjs';
import { createScheduler, QUEUE_PROBE_RETRY_MS } from '../src/scheduler.mjs';
import { idleBoardsWorkshop } from './helpers/boards-workshop-stub.mjs';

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

function makeQueuedFixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'scheduler-queued-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const room = {
    root,
    scheduleFile: join(root, 'schedule.json'),
    queueStateFile: join(root, 'queue.json'),
  };
  const notices = [];
  const promptCalls = [];
  const inspectCalls = [];
  const startCalls = [];
  const researchCalls = [];

  let scheduler;
  const queue = createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      startQueuedBoard: async (_room, req) => {
        startCalls.push(req);
        if (overrides.startQueuedBoard) return overrides.startQueuedBoard(_room, req);
        const boardRef = req.pendingBoardRef ?? `discussions/2026-12-13-${req.queuedBoard.id.replace(/\.md$/, '')}`;
        if (!req.pendingBoardRef) req.onBoardCreated?.(boardRef);
        req.onBeforeSend?.(boardRef);
        req.onAccepted?.(boardRef);
        req.onFirstTurn?.({ boardName: boardRef, boardTitle: req.queuedBoard.title });
        const stoppedReason = req.scheduled && req.queuedBoard.kind !== 'workbench'
          ? await req.beforeLap?.({ lap: 1, activeProviders: ['claude'] })
          : null;
        return {
          boardRef,
          url: `/r/test/__room`,
          completion: Promise.resolve(stoppedReason
            ? { status: 'stopped', reason: stoppedReason, boardName: boardRef, boardTitle: req.queuedBoard.title }
            : { status: 'ran', reason: null, boardName: boardRef, boardTitle: req.queuedBoard.title }),
        };
      },
    },
    schedule: {
      getFor: (r, qb) => scheduler.getQueuedSchedule(r, qb.id, qb),
      onManualStart: (r, id) => scheduler.clearQueuedSchedule(r, id),
      onDrop: (r, id) => scheduler.clearQueuedSchedule(r, id),
      onEdit: (r, id) => scheduler.markQueuedNeedsReapproval(r, id),
    },
  });

  const boards = {
    listSchedulableBoards: () => [],
    boardKindOfRef: () => 'research',
    inspectResearchBoard: () => ({
      exists: true,
      isResearch: true,
      busy: false,
      title: null,
      agents: [{ name: 'Claude', provider: 'claude', model: 'sonnet' }],
    }),
    inspectQueuedBoard: (_room, req) => {
      inspectCalls.push(req);
      if (overrides.inspectQueuedBoard) return overrides.inspectQueuedBoard(_room, req);
      if (req.kind === 'workbench') {
        return { agents: [{ name: 'Worker', provider: 'codex', model: 'gpt-5' }] };
      }
      return { agents: [{ name: 'Claude', provider: 'claude', model: 'sonnet' }] };
    },
    runResearchBoard: async (_room, req) => {
      researchCalls.push(req);
      if (overrides.runResearchBoard) return overrides.runResearchBoard(_room, req);
      const boardName = req.board ?? '2026-12-13-research-run';
      req.onFirstTurn?.({ boardName, boardTitle: req.title || 'Research' });
      return { status: 'ran', reason: null, boardName, boardTitle: req.title || 'Research' };
    },
    ...overrides.boards,
  };

  const providers = {
    testPrompt: async (_room, provider, model) => {
      promptCalls.push({ provider, model });
      return { outcome: 'ok' };
    },
    fetchQuota: async () => ({ claude: { ok: true }, codex: { ok: true } }),
    checkQuotaFloor: () => ({ ok: true }),
    ...overrides.providers,
  };

  scheduler = createScheduler({
    boardKinds,
    boards,
    queue: {
      inspectQueuedBoard: (r, id) => queue.inspectQueuedBoard(r, id),
      startQueuedBoard: (r, id, expectedBody, opts) => queue.startQueuedBoard(r, id, expectedBody, opts),
    },
    providers,
    notify: {
      onNotice: (_room, text, error) => notices.push({ text, error }),
    },
    probeRetryMs: overrides.probeRetryMs ?? QUEUE_PROBE_RETRY_MS,
  });

  function writeQueueFile(id, fields) {
    const dir = join(root, 'discussions', 'queue');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id), serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'Follow-up',
      why: 'Because',
      from: 'discussions/2026-12-12-source',
      by: 'Claude',
      date: '2026-12-13',
      body: 'Start the follow-up work.',
      ...fields,
    }));
  }

  return { room, queue, scheduler, notices, promptCalls, inspectCalls, startCalls, researchCalls, writeQueueFile };
}

test('scheduled queued board: earliest start catches up missed runs, keeps Running until round ends, and records lastRun', async (t) => {
  let releaseRound;
  const { room, queue, scheduler, notices, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    startQueuedBoard: async (_room, req) => {
      const boardRef = 'discussions/2026-12-13-follow-up';
      req.onBoardCreated?.(boardRef);
      req.onBeforeSend?.(boardRef);
      req.onAccepted?.(boardRef);
      req.onFirstTurn?.({ boardName: boardRef, boardTitle: 'Follow-up' });
      return {
        boardRef,
        url: '/r/test/__room',
        completion: new Promise((resolve) => { releaseRound = resolve; }),
      };
    },
  });

  writeQueueFile('follow-up.md', { title: 'Follow-up', body: 'Do the thing.' });
  const startAt = new Date(2026, 11, 13, 3, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'follow-up.md',
    title: 'Follow-up',
    startAt: startAt.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Do the thing.' },
  });

  // Before startAt: does not start.
  await scheduler.checkSchedule(room, new Date(2026, 11, 13, 2, 59, 0));
  assert.equal(startCalls.length, 0);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'scheduled');

  // Missed startAt (e.g. laptop woke up 2 hours later): still starts!
  const runPromise = scheduler.checkSchedule(room, new Date(2026, 11, 13, 5, 10, 0));
  await new Promise((r) => setTimeout(r, 20));

  // Queue file was deleted on acceptance, but appointment stays Running until the round ends.
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'follow-up.md')), false);
  const mid = scheduler.getSchedule(room).queued[0];
  assert.equal(mid.state, 'running');
  assert.equal(mid.running, true);
  assert.equal(notices.some((n) => !n.error && /Scheduled board started: Follow-up/.test(n.text)), true);

  // Round finishes -> records lastRun with created board ref.
  releaseRound({ status: 'ran', reason: null, boardName: 'discussions/2026-12-13-follow-up', boardTitle: 'Follow-up' });
  await runPromise;
  const done = scheduler.getSchedule(room).queued[0];
  assert.equal(done.state, 'done');
  assert.equal(done.running, false);
  assert.equal(done.lastRun.status, 'ran');
  assert.equal(done.lastRun.board, 'discussions/2026-12-13-follow-up');
  assert.equal(queue.listQueuedBoards(room).length, 0);
});

test('scheduled queued board: waits when another scheduled board is running or quota is low (without running Test prompts while quota is fresh & low)', async (t) => {
  let quotaOk = false;
  let releaseFirst;
  const { room, scheduler, promptCalls, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      checkQuotaFloor: () => (quotaOk ? { ok: true } : { ok: false, reason: 'claude 5h has 10% remaining (below 20% floor)' }),
    },
    startQueuedBoard: async (_room, req) => {
      const boardRef = `discussions/2026-12-13-${req.queuedBoard.id}`;
      req.onBoardCreated?.(boardRef);
      req.onBeforeSend?.(boardRef);
      req.onAccepted?.(boardRef);
      if (req.queuedBoard.id === 'a.md') {
        return { boardRef, url: null, completion: new Promise((resolve) => { releaseFirst = resolve; }) };
      }
      return { boardRef, url: null, completion: Promise.resolve({ status: 'ran', reason: null, boardName: boardRef }) };
    },
  });

  writeQueueFile('a.md', { title: 'Board A', body: 'Run A.' });
  writeQueueFile('b.md', { title: 'Board B', body: 'Run B.' });
  const t0 = new Date(2026, 11, 13, 4, 0, 0);
  for (const [id, title, body] of [['a.md', 'Board A', 'Run A.'], ['b.md', 'Board B', 'Run B.']]) {
    scheduler.saveSchedule(room, {
      action: 'scheduleQueue',
      queueId: id,
      title,
      startAt: t0.toISOString(),
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body },
    });
  }

  // Quota low (fresh reading): both wait, zero Test prompts sent.
  await scheduler.checkSchedule(room, t0);
  assert.equal(promptCalls.length, 0);
  assert.equal(startCalls.length, 0);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'waiting');
  assert.match(scheduler.getSchedule(room).queued[0].reason, /below 20% floor/);

  // Quota recovers: A starts, B waits for A to finish.
  quotaOk = true;
  const tick = scheduler.checkSchedule(room, new Date(t0.getTime() + 15_000));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].queuedBoard.id, 'a.md');
  const during = scheduler.getSchedule(room).queued;
  assert.equal(during.find((q) => q.id === 'a.md').state, 'running');
  assert.equal(during.find((q) => q.id === 'b.md').state, 'waiting');
  assert.match(during.find((q) => q.id === 'b.md').reason, /another scheduled board/);

  // Release A -> next tick starts B.
  releaseFirst({ status: 'ran', reason: null, boardName: 'discussions/2026-12-13-a.md' });
  await tick;
  await scheduler.checkSchedule(room, new Date(t0.getTime() + 30_000));
  assert.equal(startCalls.length, 2);
  assert.equal(startCalls[1].queuedBoard.id, 'b.md');
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'b.md').state, 'done');
});

test('scheduled research and queued board: research fires on time on same tick (queued waits) and while queued is running', async (t) => {
  let releaseResearch;
  let releaseQueued;
  const { room, scheduler, startCalls, researchCalls, writeQueueFile } = makeQueuedFixture(t, {
    runResearchBoard: async (_room, req) => {
      if (req.title === 'First research') {
        await new Promise((resolve) => { releaseResearch = resolve; });
      }
      return { status: 'ran', reason: null, boardName: '2026-12-13-res', boardTitle: req.title };
    },
    startQueuedBoard: async (_room, req) => {
      const boardRef = 'discussions/2026-12-13-q';
      req.onBoardCreated?.(boardRef);
      req.onBeforeSend?.(boardRef);
      req.onAccepted?.(boardRef);
      return { boardRef, url: null, completion: new Promise((resolve) => { releaseQueued = resolve; }) };
    },
  });

  // Same tick (04:00): research starts at exact time, queued board waits.
  scheduler.saveSchedule(room, {
    action: 'add', kind: 'research', title: 'First research', date: '2026-12-13', time: '04:00', prompt: 'Scan 1',
  });
  scheduler.saveSchedule(room, {
    action: 'add', kind: 'research', title: 'Second research', date: '2026-12-13', time: '04:05', prompt: 'Scan 2',
  });
  writeQueueFile('q.md', { title: 'Queued sprint', body: 'Run queued.' });
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'q.md',
    title: 'Queued sprint',
    startAt: new Date(2026, 11, 13, 4, 0, 0).toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Run queued.' },
  });

  const tick1 = scheduler.checkSchedule(room, new Date(2026, 11, 13, 4, 0, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(researchCalls.length, 1);
  assert.equal(startCalls.length, 0);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'waiting');

  releaseResearch();
  await tick1;

  // Next tick (04:02): queued board starts and stays running.
  const tick2 = scheduler.checkSchedule(room, new Date(2026, 11, 13, 4, 2, 0));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(startCalls.length, 1);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'running');

  // At 04:05 while queued board is still running, Second research still fires on time!
  await scheduler.checkSchedule(room, new Date(2026, 11, 13, 4, 5, 0));
  assert.equal(researchCalls.length, 2);
  assert.equal(researchCalls[1].title, 'Second research');

  releaseQueued({ status: 'ran', reason: null, boardName: 'discussions/2026-12-13-q' });
  await tick2;
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'done');
});

test('scheduled queued board: rate-limits stale quota refreshes and retries after failed Test prompts', async (t) => {
  let stale = true;
  let promptOk = true;
  let refreshOnProbe = false;
  const { room, scheduler, promptCalls, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      testPrompt: async (_room, provider, model) => {
        promptCalls.push({ provider, model });
        if (!promptOk) return { outcome: 'error', error: 'temporary outage' };
        if (refreshOnProbe) stale = false;
        return { outcome: 'ok' };
      },
      checkQuotaFloor: () => (stale
        ? { ok: false, needsRefresh: true, reason: 'claude quota reading is stale (20m old)' }
        : { ok: true }),
    },
  });

  writeQueueFile('stale.md', { title: 'Stale test', body: 'Wait for fresh quota.' });
  const t0 = new Date(2026, 11, 13, 6, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'stale.md',
    title: 'Stale test',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Wait for fresh quota.' },
  });

  // T=0: stale reading -> sends 1 Test prompt to refresh; still stale -> waits.
  await scheduler.checkSchedule(room, t0);
  assert.equal(promptCalls.length, 1);
  assert.equal(startCalls.length, 0);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'waiting');

  // T=15s and T=4m: within cooldown -> NO Test prompts sent.
  await scheduler.checkSchedule(room, new Date(t0.getTime() + 15_000));
  await scheduler.checkSchedule(room, new Date(t0.getTime() + 4 * 60_000));
  assert.equal(promptCalls.length, 1);

  // T=5m: cooldown elapsed -> probes again, this time Test prompt fails.
  promptOk = false;
  await scheduler.checkSchedule(room, new Date(t0.getTime() + QUEUE_PROBE_RETRY_MS));
  assert.equal(promptCalls.length, 2);
  assert.match(scheduler.getSchedule(room).queued[0].reason, /Test prompt failed.*temporary outage/);

  // T=6m: even if quota is now fresh, failed Test prompt retry is rate-limited.
  stale = false;
  promptOk = true;
  await scheduler.checkSchedule(room, new Date(t0.getTime() + QUEUE_PROBE_RETRY_MS + 60_000));
  assert.equal(promptCalls.length, 2);
  assert.equal(startCalls.length, 0);

  // T=10m: cooldown elapsed -> Test prompt succeeds and launches!
  await scheduler.checkSchedule(room, new Date(t0.getTime() + 2 * QUEUE_PROBE_RETRY_MS));
  assert.equal(promptCalls.length, 3);
  assert.equal(startCalls.length, 1);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'done');
});

test('scheduled queued board: changed launch details mark Needs re-approval without sending', async (t) => {
  const { room, scheduler, notices, startCalls, writeQueueFile } = makeQueuedFixture(t);
  writeQueueFile('changed.md', { kind: 'research', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-a', body: 'Original body' });
  const t0 = new Date(2026, 11, 13, 7, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'changed.md',
    title: 'Follow-up',
    startAt: t0.toISOString(),
    approved: { kind: 'research', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-a', body: 'Original body' },
  });

  // Modify launch detail on disk (researchKind changed to deep: true).
  writeQueueFile('changed.md', { kind: 'research', researchKind: { deep: true, theoretical: false }, from: 'discussions/2026-12-12-a', body: 'Original body' });

  await scheduler.checkSchedule(room, t0);
  assert.equal(startCalls.length, 0);
  const appt = scheduler.getSchedule(room).queued[0];
  assert.equal(appt.state, 'needs-reapproval');
  assert.equal(appt.lastRun.status, 'skipped');
  assert.equal(notices.at(-1).error, true);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'changed.md')), true);
});

test('scheduled queued board: pending sending state marks Needs review and never resends', async (t) => {
  const { room, queue, scheduler, notices, startCalls, writeQueueFile } = makeQueuedFixture(t);
  writeQueueFile('ambiguous.md', { body: 'Maybe sent' });
  const t0 = new Date(2026, 11, 13, 8, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'ambiguous.md',
    title: 'Ambiguous',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Maybe sent' },
  });

  // Simulate earlier launch left in `sending`.
  const state = queue.readState(room);
  state.pending['ambiguous.md'] = { boardRef: 'discussions/2026-12-13-ambiguous', kind: 'sprint', at: t0.toISOString(), status: 'sending' };
  queue.writeState(room, state);

  await scheduler.checkSchedule(room, t0);
  assert.equal(startCalls.length, 0);
  const appt = scheduler.getSchedule(room).queued[0];
  assert.equal(appt.state, 'needs-review');
  assert.equal(appt.lastRun.status, 'skipped');
  assert.equal(appt.lastRun.board, 'discussions/2026-12-13-ambiguous');
  assert.equal(notices.at(-1).error, true);
});

test('scheduled queued board: per-lap quota guard stops discussion round early and records stopped', async (t) => {
  let quotaCall = 0;
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      fetchQuota: async () => ({ call: ++quotaCall }),
      // Calls 1 & 2 are pre- and post-Test-prompt preflight checks; call 3 is before lap 2.
      checkQuotaFloor: (_room, quota) => (quota.call <= 2 ? { ok: true } : { ok: false, reason: 'quota dropped mid-run' }),
    },
  });

  writeQueueFile('laps.md', { kind: 'sprint', body: 'Discuss deeply.' });
  const t0 = new Date(2026, 11, 13, 9, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'laps.md',
    title: 'Laps',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Discuss deeply.' },
  });

  await scheduler.checkSchedule(room, t0);
  const appt = scheduler.getSchedule(room).queued[0];
  assert.equal(appt.state, 'stopped');
  assert.equal(appt.lastRun.status, 'stopped');
  assert.match(appt.lastRun.reason, /quota guard before lap 2: quota dropped mid-run/);
});

test('scheduled queued board: workbench preflight uses worker provider and waits until first worker task ends', async (t) => {
  let releaseWorker;
  const checkedProviders = [];
  const { room, scheduler, promptCalls, inspectCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      checkQuotaFloor: (_room, _quota, providerList) => {
        checkedProviders.push([...providerList]);
        return { ok: true };
      },
    },
    startQueuedBoard: async (_room, req) => {
      const boardRef = 'discussions/2026-12-13-wb';
      req.onBoardCreated?.(boardRef);
      req.onBeforeSend?.(boardRef);
      req.onAccepted?.(boardRef);
      return { boardRef, url: null, completion: new Promise((resolve) => { releaseWorker = resolve; }) };
    },
  });

  writeQueueFile('wb.md', { kind: 'workbench', title: 'Fix typo', body: 'Fix the typo in README.' });
  const t0 = new Date(2026, 11, 13, 10, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'wb.md',
    title: 'Fix typo',
    startAt: t0.toISOString(),
    approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Fix the typo in README.' },
  });

  const tick = scheduler.checkSchedule(room, t0);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(inspectCalls[0], { kind: 'workbench', pendingBoardRef: null });
  assert.deepEqual(checkedProviders, [['codex'], ['codex']]);
  assert.deepEqual(promptCalls, [{ provider: 'codex', model: 'gpt-5' }]);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'running');

  releaseWorker({ status: 'ran', reason: null, boardName: 'discussions/2026-12-13-wb' });
  await tick;
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'done');
  assert.equal(scheduler.getSchedule(room).queued[0].lastRun.board, 'discussions/2026-12-13-wb');
});

test('scheduled queued board: Start, Drop, Edit and Cancel stay in step with the Queue', async (t) => {
  const { room, queue, scheduler, writeQueueFile } = makeQueuedFixture(t);
  const t0 = new Date(2026, 11, 13, 12, 0, 0);

  // Edit marks Needs re-approval at once.
  writeQueueFile('edit-me.md', { title: 'Edit me', body: 'Old body' });
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'edit-me.md',
    title: 'Edit me',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Old body' },
  });
  await queue.saveQueue(room, {
    action: 'edit', id: 'edit-me.md', kind: 'sprint', title: 'Edit me', why: 'Updated', from: 'discussions/2026-12-12-source', body: 'New body',
  });
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'edit-me.md').state, 'needs-reapproval');

  // Cancel removes the appointment and leaves the queued board in the Queue.
  scheduler.saveSchedule(room, { action: 'cancelQueued', queueId: 'edit-me.md' });
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'edit-me.md'), undefined);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'edit-me.md')), true);

  // Drop by hand clears the appointment.
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'edit-me.md',
    title: 'Edit me',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'New body' },
  });
  await queue.saveQueue(room, { action: 'drop', id: 'edit-me.md' });
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'edit-me.md'), undefined);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'edit-me.md')), false);

  // Start by hand clears the appointment.
  writeQueueFile('manual-start.md', { title: 'Manual start', body: 'Run by hand.' });
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'manual-start.md',
    title: 'Manual start',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Run by hand.' },
  });
  await queue.saveQueue(room, { action: 'start', id: 'manual-start.md', expectedBody: 'Run by hand.' });
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'manual-start.md'), undefined);
});

test('scheduled queued board: changing only kind while a Test prompt is pending marks Needs re-approval and sends nothing', async (t) => {
  let releasePrompt;
  const { room, scheduler, notices, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      testPrompt: async () => new Promise((resolve) => { releasePrompt = () => resolve({ outcome: 'ok' }); }),
    },
  });

  writeQueueFile('kind-swap.md', { kind: 'sprint', title: 'Swap kind', body: 'Same exact body.' });
  const t0 = new Date(2026, 11, 13, 13, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'kind-swap.md',
    title: 'Swap kind',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Same exact body.' },
  });

  const tick = scheduler.checkSchedule(room, t0);
  await new Promise((r) => setTimeout(r, 15));

  // While the Test prompt is pending, edit the file on disk changing ONLY `kind` to `workbench` (body unchanged).
  writeQueueFile('kind-swap.md', { kind: 'workbench', title: 'Swap kind', body: 'Same exact body.' });

  releasePrompt();
  await tick;

  assert.equal(startCalls.length, 0);
  const appt = scheduler.getSchedule(room).queued.find((q) => q.id === 'kind-swap.md');
  assert.equal(appt.state, 'needs-reapproval');
  assert.equal(appt.lastRun.status, 'skipped');
  assert.equal(notices.at(-1).error, true);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'kind-swap.md')), true);
});

test('scheduled queued board: quota dropping below floor during Test prompts leaves appointment Waiting (workbenches included)', async (t) => {
  let quotaCalls = 0;
  const { room, scheduler, promptCalls, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      fetchQuota: async () => ({ call: ++quotaCalls }),
      // Fresh and above floor before Test prompts (call 1), then below floor after Test prompts (call 2).
      checkQuotaFloor: (_room, quota) => (quota.call === 1
        ? { ok: true }
        : { ok: false, reason: 'codex 5h has 15% remaining (below 20% floor)' }),
    },
  });

  writeQueueFile('wb-drop.md', { kind: 'workbench', title: 'Drop mid-probe', body: 'Apply small fix.' });
  const t0 = new Date(2026, 11, 13, 14, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'wb-drop.md',
    title: 'Drop mid-probe',
    startAt: t0.toISOString(),
    approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Apply small fix.' },
  });

  await scheduler.checkSchedule(room, t0);
  assert.equal(promptCalls.length, 1);
  assert.equal(quotaCalls, 2);
  assert.equal(startCalls.length, 0);
  const appt = scheduler.getSchedule(room).queued.find((q) => q.id === 'wb-drop.md');
  assert.equal(appt.state, 'waiting');
  assert.match(appt.reason, /below 20% floor/);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'wb-drop.md')), true);
});

test('scheduled queued board: cancelling while a Test prompt is pending removes the appointment and leaves the queued board untouched', async (t) => {
  let releasePrompt;
  const { room, scheduler, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      testPrompt: async () => new Promise((resolve) => { releasePrompt = () => resolve({ outcome: 'ok' }); }),
    },
  });

  writeQueueFile('cancel-preflight.md', { title: 'Cancel during probe', body: 'Do not send me.' });
  const t0 = new Date(2026, 11, 13, 15, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'cancel-preflight.md',
    title: 'Cancel during probe',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Do not send me.' },
  });

  const tick = scheduler.checkSchedule(room, t0);
  await new Promise((r) => setTimeout(r, 15));

  // Preflight must not be treated as Running for cancellation.
  assert.equal(scheduler.getSchedule(room).queued[0].running, false);
  scheduler.saveSchedule(room, { action: 'cancelQueued', queueId: 'cancel-preflight.md' });
  assert.equal(scheduler.getSchedule(room).queued.length, 0);

  releasePrompt();
  await tick;

  assert.equal(startCalls.length, 0);
  assert.equal(scheduler.getSchedule(room).queued.length, 0);
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'cancel-preflight.md')), true);
});

test('scheduledRoundOutcome records a round whose ending reports an agent failure as failed', async () => {
  const { scheduledRoundOutcome } = await import('../src/ui.mjs');
  assert.deepEqual(
    scheduledRoundOutcome({ ending: 'Claude failed', stoppedReason: null, failedError: null }),
    { status: 'failed', reason: 'Claude failed' },
  );
  assert.deepEqual(
    scheduledRoundOutcome({ ending: 'Claude failed', stoppedReason: null, failedError: 'Claude: timeout' }),
    { status: 'failed', reason: 'Claude: timeout' },
  );
  assert.deepEqual(
    scheduledRoundOutcome({ ending: 'all passed', stoppedReason: null, failedError: null }),
    { status: 'ran', reason: null },
  );
  assert.deepEqual(
    scheduledRoundOutcome({ ending: 'stopped early', stoppedReason: 'quota guard', failedError: null }),
    { status: 'stopped', reason: 'quota guard' },
  );
});

test('scheduled queued board: cancel during pending Test prompt then reschedule for tomorrow — old preflight does not launch new appointment', async (t) => {
  let releasePrompt;
  const { room, scheduler, startCalls, writeQueueFile } = makeQueuedFixture(t, {
    providers: {
      testPrompt: async () => new Promise((resolve) => { releasePrompt = () => resolve({ outcome: 'ok' }); }),
    },
  });

  writeQueueFile('rescheduled.md', { title: 'Rescheduled', body: 'Run tomorrow.' });
  const t0 = new Date(2026, 11, 13, 16, 0, 0);
  const tomorrow = new Date(2026, 11, 14, 16, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'rescheduled.md',
    title: 'Rescheduled',
    startAt: t0.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Run tomorrow.' },
  });

  const tick = scheduler.checkSchedule(room, t0);
  await new Promise((r) => setTimeout(r, 15));

  // Cancel while Test prompt is pending, then schedule the same queued board for tomorrow.
  scheduler.saveSchedule(room, { action: 'cancelQueued', queueId: 'rescheduled.md' });
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'rescheduled.md',
    title: 'Rescheduled',
    startAt: tomorrow.toISOString(),
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Run tomorrow.' },
  });

  releasePrompt();
  await tick;

  assert.equal(startCalls.length, 0);
  const appt = scheduler.getSchedule(room).queued.find((q) => q.id === 'rescheduled.md');
  assert.equal(appt.state, 'scheduled');
  assert.equal(appt.startAt, tomorrow.toISOString());
  assert.equal(existsSync(join(room.root, 'discussions', 'queue', 'rescheduled.md')), true);
});

// ── A summary's delegated follow-up, at the Schedule boundary ──
const SOURCE = 'discussions/2026-12-12-source';
const delegatedBoards = {
  currentBoard: () => ({ ref: SOURCE, title: 'Source' }),
  fromNamesCurrentBoard: (_room, ref) => ref === SOURCE,
  boardStartIdentity: (room, ref) => ref === SOURCE
    ? { ref, dir: join(room.root, ref), transcript: 'session-2026-12-12-1000.md' } : null,
};
const approvedOf = (body = 'Start the follow-up work.', fields = {}) => ({ kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: SOURCE, body, ...fields });

test('delegated scheduling: the draft snapshot keeps the first of consecutive same lines, retakes on a different line, clears without one, and ignores passes and failures', (t) => {
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, { boards: delegatedBoards });
  const draft = (line) => `**Agreed**\n- Go.\n\n${line}`;
  writeQueueFile('follow.md', {});

  // A valid line takes a snapshot of the queued board.
  const first = scheduler.nextDraftSnapshot(room, null, draft('Schedule: discussions/queue/follow.md at 2026-12-20 09:30'));
  assert.deepEqual(first, { lineKey: 'follow.md@2026-12-20 09:30', queueId: 'follow.md', approved: approvedOf() });

  // The same queue file and time again keeps the first snapshot, even after the file changes.
  writeQueueFile('follow.md', { body: 'Edited after the first draft.' });
  assert.equal(scheduler.nextDraftSnapshot(room, first, draft('- Schedule: discussions/queue/follow.md at 2026-12-20 09:30.')), first);

  // A pass or a failed turn (no draft text) leaves it alone.
  assert.equal(scheduler.nextDraftSnapshot(room, first, null), first);
  assert.equal(scheduler.nextDraftSnapshot(room, null, null), null);

  // A different valid line (another time, or another file) takes a new snapshot.
  const retimed = scheduler.nextDraftSnapshot(room, first, draft('Schedule: discussions/queue/follow.md at now'));
  assert.deepEqual(retimed, { lineKey: 'follow.md@now', queueId: 'follow.md', approved: approvedOf('Edited after the first draft.') });
  const missing = scheduler.nextDraftSnapshot(room, retimed, draft('Schedule: discussions/queue/missing.md at now'));
  assert.deepEqual(missing, { lineKey: 'missing.md@now', queueId: 'missing.md', approved: null });

  // A draft with no valid line clears it: no line at all, or an invalid one.
  assert.equal(scheduler.nextDraftSnapshot(room, retimed, '**Agreed**\n- Just notes.'), null);
  assert.equal(scheduler.nextDraftSnapshot(room, retimed, draft('Schedule: follow.md tomorrow')), null);
  assert.equal(scheduler.nextDraftSnapshot(room, retimed, ''), null);
});

const agreement = { enabledAgents: ['Claude', 'Codex'], participants: ['Claude', 'Codex'] };
const setAgentStarts = ({ room, scheduler }, enabled) => scheduler.saveSchedule(room, { action: 'agentsMayStartBoards', enabled });
const proposedBooking = ({ room, scheduler }, id, opts = {}) => scheduler.delegatedScheduleRequest(room, {
  result: { outcome: 'agreed', text: `**Agreed**\n- Go.\n\nSchedule: discussions/queue/${id} at now` },
  snapshot: { queueId: id, approved: approvedOf() },
  now: new Date(2026, 11, 14, 8),
  ...agreement,
  ...opts,
});

test('delegated scheduling: an agreed Schedule line is accepted only with the room switch on, a valid line, an eligible file from this board, and unchanged launch details', (t) => {
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, { boards: delegatedBoards });
  writeQueueFile('follow.md', {});
  const text = (line) => `**Agreed**\n- Go.\n\n${line}`;
  const summaryText = text('Schedule: discussions/queue/follow.md at 2026-12-20 09:30');
  const snap = { queueId: 'follow.md', approved: approvedOf() };
  setAgentStarts({ room, scheduler }, true);
  const ask = (opts) => scheduler.delegatedScheduleRequest(room, { result: { outcome: 'agreed', text: summaryText }, snapshot: snap, ...agreement, ...opts });

  assert.deepEqual(ask({ result: { outcome: 'not agreed', text: summaryText } }), { scheduled: false, reason: 'not agreed' });
  assert.deepEqual(ask({ result: { outcome: 'agreed', text: '**Agreed**\n- Just notes.' } }), { scheduled: false, reason: 'no schedule line' });
  const ignored = (reason, message) => ({ scheduled: false, ignored: true, reason, message: `Ignored Schedule line in summary: ${message}` });
  for (const opts of [{ enabledAgents: ['Claude'] }, { participants: ['Claude', 'Claude'] }, { participants: ['Claude', 'Other'] }]) {
    assert.deepEqual(ask(opts), ignored('fewer than two agents', 'At least two enabled discussion agents must participate and agree.'));
  }
  assert.deepEqual(ask({ result: { outcome: 'agreed', text: text('Schedule: follow.md tomorrow') } }),
    ignored('invalid format', 'invalid format (Schedule: follow.md tomorrow). Expected "Schedule: discussions/queue/<file> at <now | YYYY-MM-DD HH:MM>".'));
  assert.deepEqual(ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/missing.md at now') }, snapshot: { queueId: 'missing.md', approved: snap.approved } }),
    ignored('missing file', 'discussions/queue/missing.md was not found or is not an eligible queued board.'));
  writeQueueFile('wrong-from.md', { from: 'discussions/2026-12-13-other-sprint' });
  assert.deepEqual(ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/wrong-from.md at now') }, snapshot: { queueId: 'wrong-from.md', approved: approvedOf(undefined, { from: 'discussions/2026-12-13-other-sprint' }) } }),
    ignored('from mismatch', 'wrong-from.md does not name this board in from:.'));
  writeQueueFile('no-from.md', { from: '' });
  assert.equal(ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/no-from.md at now') }, snapshot: { queueId: 'no-from.md', approved: approvedOf(undefined, { from: '' }) } }).reason, 'from mismatch');
  const changed = ignored('changed since draft', 'follow.md changed between the summary draft and agreement.');
  assert.deepEqual(ask({ snapshot: { queueId: 'follow.md', approved: approvedOf('Drafted text.') } }), changed);
  assert.deepEqual(ask({ snapshot: { queueId: 'other.md', approved: snap.approved } }), changed, 'a snapshot of another file');
  assert.deepEqual(ask({ snapshot: { queueId: 'follow.md', approved: null } }), changed, 'the file was missing at the draft');
  assert.deepEqual(ask({ snapshot: null }), changed, 'no snapshot');
  assert.equal(scheduler.getSchedule(room).queued.length, 0, 'deciding books nothing');
  assert.equal(scheduler.agentStartPolicy(room).remaining, 3, 'deciding spends nothing');

  const accepted = ask();
  assert.equal(accepted.message, undefined);
  assert.deepEqual(accepted.request, {
    queueId: 'follow.md', title: 'Follow-up', date: '2026-12-20', time: '09:30', approved: snap.approved,
    revision: scheduler.agentStartPolicy(room).revision,
    delegated: { board: SOURCE, boardTitle: 'Source', summaryId: accepted.summaryId },
  });
  assert.deepEqual([accepted.queueId, accepted.title, accepted.when], ['follow.md', 'Follow-up', '2026-12-20 09:30']);
  const now = new Date(2026, 11, 14, 8, 0);
  const nowReq = ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/follow.md at now') }, now }).request;
  assert.equal(nowReq.startAt, now.toISOString());

  assert.deepEqual(scheduler.scheduleDelegatedQueue(room, accepted.request), { duplicate: false, remaining: 2 });
  assert.deepEqual(ask(), { scheduled: false, duplicate: true });
  assert.equal(scheduler.getSchedule(room).queued.length, 1);
});

test('delegated scheduling: turning the switch off invalidates requests and summaries in progress, even after re-enabling', (t) => {
  const f = makeQueuedFixture(t, { boards: delegatedBoards });
  const { room, scheduler } = f;
  f.writeQueueFile('follow.md', {});
  assert.equal(proposedBooking(f, 'follow.md').reason, 'switch off');
  setAgentStarts(f, true);
  const policy = scheduler.agentStartPolicy(room);
  const { request } = proposedBooking(f, 'follow.md', { policy });
  setAgentStarts(f, false);
  assert.equal(proposedBooking(f, 'follow.md', { policy }).reason, 'switch off');
  assert.throws(() => scheduler.scheduleDelegatedQueue(room, request), /is off/);
  setAgentStarts(f, true);
  assert.equal(proposedBooking(f, 'follow.md', { policy }).reason, 'switch changed');
  assert.throws(() => scheduler.scheduleDelegatedQueue(room, request), /turned off during the summary/);
  assert.equal(scheduler.agentStartPolicy(room).remaining, 3);
  assert.deepEqual(scheduler.getSchedule(room).queued, []);
});

test('delegated scheduling: an atomic write and a second count check guard the last start, and replay stays spent after Cancel and Restart', (t) => {
  const f = makeQueuedFixture(t, { boards: delegatedBoards });
  const { room, scheduler } = f;
  setAgentStarts(f, true);
  for (const id of ['first.md', 'second.md', 'third.md', 'fourth.md']) f.writeQueueFile(id, {});
  const book = (id) => scheduler.scheduleDelegatedQueue(room, proposedBooking(f, id).request);
  assert.equal(book('first.md').remaining, 2);
  assert.equal(book('second.md').remaining, 1);
  const third = proposedBooking(f, 'third.md').request;
  const fourth = proposedBooking(f, 'fourth.md').request;
  const saved = readFileSync(room.scheduleFile, 'utf8');
  const rename = fs.renameSync;
  const failSave = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === room.scheduleFile) throw new Error('test write failure');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => scheduler.scheduleDelegatedQueue(room, third), /test write failure/);
  } finally {
    failSave.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(room.scheduleFile, 'utf8'), saved);
  assert.equal(scheduler.scheduleDelegatedQueue(room, third).remaining, 0);
  assert.throws(() => scheduler.scheduleDelegatedQueue(room, fourth), /no starts left/);
  assert.equal(proposedBooking(f, 'fourth.md').reason, 'no starts left');
  assert.equal(scheduler.getSchedule(room).queued.length, 3);

  scheduler.saveSchedule(room, { action: 'cancelQueued', queueId: 'first.md' });
  const restarted = createScheduler({ boards: delegatedBoards, queue: f.queue });
  assert.deepEqual(restarted.agentStartPolicy(room), { enabled: true, remaining: 0, revision: 1 });
  assert.deepEqual(proposedBooking({ room, scheduler: restarted }, 'first.md'), { scheduled: false, duplicate: true });
  assert.equal(restarted.getSchedule(room).queued.length, 2);
});

test('delegated scheduling: preserves an active User appointment and ignores spoofed provenance on manual scheduleQueue', (t) => {
  const f = makeQueuedFixture(t, { boards: delegatedBoards });
  const { room, scheduler } = f;
  f.writeQueueFile('existing.md', {});
  setAgentStarts(f, true);
  const startAt = new Date(2026, 11, 25, 10).toISOString();
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue', queueId: 'existing.md', startAt, approved: approvedOf(),
    delegated: { board: SOURCE, boardTitle: 'Spoofed', summaryId: 'spoof' },
  });
  const [manual] = scheduler.getSchedule(room).queued;
  assert.equal(manual.delegated, null);
  assert.equal(manual.startAt, startAt);
  assert.equal(scheduler.agentStartPolicy(room).remaining, 3);
  assert.throws(() => scheduler.scheduleDelegatedQueue(room, proposedBooking(f, 'existing.md').request), /already has an active scheduled start/);
  assert.deepEqual(scheduler.getSchedule(room).queued, [manual]);
  assert.equal(scheduler.agentStartPolicy(room).remaining, 3);
});

for (const duringPreflight of [false, true]) {
  test(`delegated scheduling: disabling ${duringPreflight ? 'during preflight' : 'before a due start'} keeps the queue file and the User booking`, async (t) => {
    let releasePrompt;
    let enteredPrompt;
    const startedPrompt = new Promise((resolve) => { enteredPrompt = resolve; });
    const f = makeQueuedFixture(t, {
      boards: delegatedBoards,
      providers: { testPrompt: async () => {
        if (duringPreflight && !releasePrompt) {
          await new Promise((resolve) => { releasePrompt = resolve; enteredPrompt(); });
        }
        return { outcome: 'ok' };
      } },
    });
    const { room, scheduler, startCalls } = f;
    const now = new Date(2026, 11, 14, 8);
    const later = new Date(2026, 11, 15, 8);
    for (const id of ['delegated.md', 'manual.md']) f.writeQueueFile(id, {});
    setAgentStarts(f, true);
    scheduler.scheduleDelegatedQueue(room, proposedBooking(f, 'delegated.md').request);
    scheduler.saveSchedule(room, { action: 'scheduleQueue', queueId: 'manual.md', startAt: later.toISOString(), approved: approvedOf() });
    let preflight;
    if (duringPreflight) {
      preflight = scheduler.checkSchedule(room, now);
      await startedPrompt;
      assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'delegated.md').running, false);
    }
    setAgentStarts(f, false);
    releasePrompt?.();
    await (preflight ?? scheduler.checkSchedule(room, now));
    assert.deepEqual(startCalls, []);
    assert.deepEqual(scheduler.getSchedule(room).queued.map((q) => q.id), ['manual.md']);
    assert.equal(scheduler.agentStartPolicy(room).remaining, 2);
    assert.ok(existsSync(join(room.root, 'discussions', 'queue', 'delegated.md')));
    await scheduler.checkSchedule(room, later);
    assert.deepEqual(startCalls.map(({ queuedBoard }) => queuedBoard.id), ['manual.md']);
  });
}

test('delegated scheduling: an old booked appointment still launches with the room switch defaulting off and a running board continues', async (t) => {
  let complete;
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const f = makeQueuedFixture(t, {
    boards: delegatedBoards,
    startQueuedBoard: async (_room, req) => {
      const boardRef = 'discussions/2026-12-14-legacy';
      req.onBoardCreated(boardRef);
      req.onBeforeSend(boardRef);
      req.onAccepted(boardRef);
      req.onFirstTurn({ boardName: boardRef, boardTitle: 'Legacy' });
      const completion = new Promise((resolve) => {
        complete = () => resolve({ status: 'ran', boardName: boardRef, boardTitle: 'Legacy' });
      });
      entered();
      return { boardRef, completion };
    },
  });
  const { room, scheduler } = f;
  const now = new Date(2026, 11, 14, 8);
  f.writeQueueFile('legacy.md', {});
  writeFileSync(room.scheduleFile, JSON.stringify({
    version: 1, quotaFloor: 42, tasks: [], followUpGrants: { [SOURCE]: 'old-grant' }, spentGrants: {},
    queued: { 'legacy.md': {
      appointmentId: 'old-appointment', startAt: now.toISOString(), title: 'Legacy', approved: approvedOf(), state: 'scheduled',
      delegated: { board: SOURCE, boardTitle: 'Source', grantId: 'old-grant', summaryId: 'old-summary' },
    } },
  }));
  assert.equal(scheduler.getSchedule(room).agentsMayStartBoards, false);
  assert.equal(scheduler.getSchedule(room).quotaFloor, 42);
  const check = scheduler.checkSchedule(room, now);
  await started;
  setAgentStarts(f, true);
  setAgentStarts(f, false);
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'running');
  assert.equal(f.startCalls[0].delegatedAppointmentId, 'old-appointment');
  complete();
  await check;
  assert.equal(scheduler.getSchedule(room).queued[0].state, 'done');
  assert.doesNotMatch(readFileSync(room.scheduleFile, 'utf8'), /followUpGrants|spentGrants|grantId/);
});

test('scheduled queued workbench: keeps its recorded test failure after a later passing catch-up, and omits tested when no Tested: line was accepted', async (t) => {
  let nextOutcome = null;
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, {
    startQueuedBoard: async (_room, req) => {
      const boardRef = req.pendingBoardRef ?? `discussions/2026-12-15-${req.queuedBoard.id.replace(/\.md$/, '')}`;
      if (!req.pendingBoardRef) req.onBoardCreated?.(boardRef);
      req.onBeforeSend?.(boardRef);
      req.onAccepted?.(boardRef);
      req.onFirstTurn?.({ boardName: boardRef, boardTitle: req.queuedBoard.title });
      const outcome = nextOutcome;
      return {
        boardRef,
        url: '/r/test/__room',
        completion: Promise.resolve({ status: 'ran', reason: null, boardName: boardRef, boardTitle: req.queuedBoard.title, ...outcome }),
      };
    },
  });

  // 1. Run with accepted failing Tested: + Failed: lines -> stored on lastRun.tested.
  writeQueueFile('wb-fail.md', { kind: 'workbench', title: 'WB fail', body: 'Fix issue.' });
  const t0 = new Date(2026, 11, 15, 2, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'wb-fail.md',
    title: 'WB fail',
    startAt: t0.toISOString(),
    approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Fix issue.' },
  });
  nextOutcome = {
    tested: {
      result: 'failed',
      failed: ['test/alpha.test.mjs: assertion failed'],
      replyId: 'a1b2c3d4e5f6',
      at: '2026-12-15T02:05:00.000Z',
    },
  };
  await scheduler.checkSchedule(room, t0);
  const firstRun = scheduler.getSchedule(room).queued.find((q) => q.id === 'wb-fail.md');
  assert.equal(firstRun.lastRun.status, 'ran');
  assert.deepEqual(firstRun.lastRun.tested, nextOutcome.tested);

  // Simulate a later passing catch-up on the same board's checkout: schedule.json's lastRun keeps its own failure & replyId.
  const persistedAgain = scheduler.getSchedule(room).queued.find((q) => q.id === 'wb-fail.md');
  assert.deepEqual(persistedAgain.lastRun.tested, {
    result: 'failed',
    failed: ['test/alpha.test.mjs: assertion failed'],
    replyId: 'a1b2c3d4e5f6',
    at: '2026-12-15T02:05:00.000Z',
  });

  // 2. Run with no accepted Tested: line (tested: null) -> lastRun has no tested field (never inherits an earlier failure).
  writeQueueFile('wb-no-tested.md', { kind: 'workbench', title: 'WB no tested', body: 'Inspect only.' });
  const t1 = new Date(2026, 11, 15, 3, 0, 0);
  scheduler.saveSchedule(room, {
    action: 'scheduleQueue',
    queueId: 'wb-no-tested.md',
    title: 'WB no tested',
    startAt: t1.toISOString(),
    approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-12-source', body: 'Inspect only.' },
  });
  nextOutcome = { tested: null };
  await scheduler.checkSchedule(room, t1);
  const secondRun = scheduler.getSchedule(room).queued.find((q) => q.id === 'wb-no-tested.md');
  assert.equal(secondRun.lastRun.status, 'ran');
  assert.equal(secondRun.lastRun.tested, undefined);
});

test('scheduledAttention maps tasks before queued boards with status, identity, board refs and fallback titles', (t) => {
  const { room, scheduler } = makeQueuedFixture(t);
  const longPrompt = 'P'.repeat(130) + '\nsecond line';
  const longBody = 'B'.repeat(130) + '\nsecond line';
  const data = scheduler.readSchedule(room);
  data.tasks = [
    {
      id: 't-ran', kind: 'research', title: 'Morning scan', board: '2026-12-16-task-board',
      prompt: 'Prompt', time: '09:00', enabled: true,
      lastRun: { at: '2026-12-16T09:00:00.000Z', status: 'ran', reason: null, board: '2026-12-16-run-board' },
    },
    {
      id: 't-skipped', kind: 'research', title: '', board: null,
      prompt: longPrompt, time: '10:00', enabled: true,
      lastRun: { at: '2026-12-16T10:00:00.000Z', status: 'skipped', reason: 'low quota' },
    },
    {
      id: 't-stopped', kind: 'recurring', title: '', board: '2026-12-16-recurring',
      prompt: 'Check', time: '11:00', enabled: true,
      lastRun: { at: '2026-12-16T11:00:00.000Z', status: 'stopped', reason: 'quota guard' },
    },
    {
      id: 't-ignored', kind: 'research', title: 'No run', board: null,
      prompt: 'Check', time: '12:00', enabled: true, lastRun: null,
    },
    {
      id: 't-unknown', kind: 'research', title: 'Unknown status', board: null,
      prompt: 'Check', time: '12:30', enabled: true,
      lastRun: { at: '2026-12-16T12:30:00.000Z', status: 'weird', reason: null },
    },
    {
      id: 't-array-status', kind: 'research', title: 'Array status', board: null,
      prompt: 'Check', time: '12:35', enabled: true,
      lastRun: { at: '2026-12-16T12:35:00.000Z', status: ['ran'], reason: null },
    },
    {
      id: 't-object-status', kind: 'research', title: 'Object status', board: null,
      prompt: 'Check', time: '12:40', enabled: true,
      lastRun: { at: '2026-12-16T12:40:00.000Z', status: { toString: null }, reason: null },
    },
  ];
  data.queued = {
    'q-discussion.md': {
      appointmentId: 'a1', startAt: '2026-12-16T13:00:00.000Z', title: '',
      approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: 'Start sprint' },
      state: 'done', reason: null, lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: { at: '2026-12-16T13:00:00.000Z', status: 'ran', reason: null, board: 'discussions/2026-12-16-sprint' },
    },
    'q-brainstorm.md': {
      appointmentId: 'a2', startAt: '2026-12-16T14:00:00.000Z', title: 'Idea session',
      approved: { kind: 'brainstorm', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: 'Explore' },
      state: 'failed', reason: 'crashed', lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: { at: '2026-12-16T14:00:00.000Z', status: 'failed', reason: 'crashed', board: 'brainstorms/2026-12-16-ideas' },
    },
    'q-body-fallback.md': {
      appointmentId: 'a3', startAt: '2026-12-16T15:00:00.000Z', title: '',
      approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: longBody },
      state: 'needs-reapproval', reason: 'changed', lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: { at: '2026-12-16T15:00:00.000Z', status: 'skipped', reason: 'changed' },
    },
    'q-no-run.md': {
      appointmentId: 'a4', startAt: '2026-12-16T16:00:00.000Z', title: 'Pending',
      approved: { kind: 'research', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: 'Look' },
      state: 'scheduled', reason: null, lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: null,
    },
    'q-array-status.md': {
      appointmentId: 'a5', startAt: '2026-12-16T16:05:00.000Z', title: 'Array status',
      approved: { kind: 'research', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: 'Look' },
      state: 'done', reason: null, lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: { at: '2026-12-16T16:05:00.000Z', status: ['ran'], reason: null },
    },
    'q-object-status.md': {
      appointmentId: 'a6', startAt: '2026-12-16T16:10:00.000Z', title: 'Object status',
      approved: { kind: 'research', researchKind: { deep: false, theoretical: false }, from: 'discussions/src', body: 'Look' },
      state: 'done', reason: null, lastProbeAt: null, lastProbeFailed: false, delegated: null,
      lastRun: { at: '2026-12-16T16:10:00.000Z', status: { toString: null }, reason: null },
    },
  };
  scheduler.writeSchedule(room, data);

  assert.deepEqual(scheduler.scheduledAttention(room), [
    {
      identity: ['t-ran'],
      kind: 'scheduled-done',
      text: 'Scheduled research finished',
      at: '2026-12-16T09:00:00.000Z',
      boardRef: null,
      boardName: '2026-12-16-run-board',
      fallbackTitle: 'Morning scan',
    },
    {
      identity: ['t-skipped'],
      kind: 'scheduled-skipped',
      text: 'Scheduled research skipped: low quota',
      at: '2026-12-16T10:00:00.000Z',
      boardRef: null,
      boardName: null,
      fallbackTitle: 'P'.repeat(117) + '…',
    },
    {
      identity: ['t-stopped'],
      kind: 'scheduled-failed',
      text: 'Scheduled research stopped: quota guard',
      at: '2026-12-16T11:00:00.000Z',
      boardRef: null,
      boardName: '2026-12-16-recurring',
      fallbackTitle: '2026-12-16-recurring',
    },
    {
      identity: ['queued', 'q-discussion.md'],
      kind: 'scheduled-done',
      text: 'Scheduled board finished',
      at: '2026-12-16T13:00:00.000Z',
      boardRef: 'discussions/2026-12-16-sprint',
      boardName: '2026-12-16-sprint',
      fallbackTitle: 'discussions/2026-12-16-sprint',
    },
    {
      identity: ['queued', 'q-brainstorm.md'],
      kind: 'scheduled-failed',
      text: 'Scheduled board failed: crashed',
      at: '2026-12-16T14:00:00.000Z',
      boardRef: 'brainstorms/2026-12-16-ideas',
      boardName: 'brainstorms/2026-12-16-ideas',
      fallbackTitle: 'Idea session',
    },
    {
      identity: ['queued', 'q-body-fallback.md'],
      kind: 'scheduled-skipped',
      text: 'Scheduled board skipped: changed',
      at: '2026-12-16T15:00:00.000Z',
      boardRef: null,
      boardName: null,
      fallbackTitle: 'B'.repeat(117) + '…',
    },
  ]);
});
