import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

test('delegated scheduling: an agreed Schedule line is accepted only with an unchanged active grant, a valid line, an eligible file from this board, and unchanged launch details', (t) => {
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, { boards: delegatedBoards });
  writeQueueFile('follow.md', {});
  const text = (line) => `**Agreed**\n- Go.\n\n${line}`;
  const summaryText = text('Schedule: discussions/queue/follow.md at 2026-12-20 09:30');
  const snap = { queueId: 'follow.md', approved: approvedOf() };
  const grant = scheduler.setFollowUpGrant(room, SOURCE, true);
  const ask = (opts) => scheduler.delegatedScheduleRequest(room, { result: { outcome: 'agreed', text: summaryText }, snapshot: snap, currentGrantId: grant, ...opts });

  assert.deepEqual(ask({ result: { outcome: 'not agreed', text: summaryText } }), { scheduled: false, reason: 'not agreed' });
  assert.deepEqual(ask({ result: { outcome: 'agreed', text: '**Agreed**\n- Just notes.' } }), { scheduled: false, reason: 'no schedule line' });
  const ignored = (reason, message) => ({ scheduled: false, ignored: true, reason, message: `Ignored Schedule line in summary: ${message}` });
  assert.deepEqual(ask({ currentGrantId: null }), ignored('permission off', 'Allow one scheduled follow-up is not enabled for this board.'));
  assert.deepEqual(ask({ grantId: 'old-grant' }), ignored('grant changed', 'follow-up permission changed during the summary.'));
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
  assert.equal(scheduler.getFollowUpGrant(room, SOURCE), grant, 'deciding spends nothing');

  // Accepted: the request scheduleDelegatedQueue books, bound to the grant captured at the start.
  const accepted = ask({ grantId: grant });
  assert.equal(accepted.message, undefined);
  assert.deepEqual(accepted.request, {
    queueId: 'follow.md', title: 'Follow-up', date: '2026-12-20', time: '09:30', approved: snap.approved,
    delegated: { board: SOURCE, boardTitle: 'Source', grantId: grant, summaryId: accepted.summaryId },
  });
  assert.deepEqual([accepted.queueId, accepted.title, accepted.when, accepted.grantId], ['follow.md', 'Follow-up', '2026-12-20 09:30', grant]);
  const now = new Date(2026, 11, 14, 8, 0);
  const nowReq = ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/follow.md at now') }, now }).request;
  assert.equal(nowReq.startAt, now.toISOString());

  // Booked, the grant is spent: replaying the same summary with its original grant (as after a
  // restart, when no grant is active) is recognized as a duplicate, not refused.
  scheduler.scheduleDelegatedQueue(room, accepted.request);
  assert.equal(scheduler.getFollowUpGrant(room, SOURCE), null);
  assert.deepEqual(scheduler.delegatedScheduleRequest(room, { result: { outcome: 'agreed', text: summaryText }, snapshot: snap, grantId: grant, currentGrantId: null }),
    { scheduled: false, duplicate: true });
  assert.equal(scheduler.getSchedule(room).queued.length, 1);
  // Another summary with the spent grant is refused as a changed grant.
  assert.equal(ask({ result: { outcome: 'agreed', text: text('Schedule: discussions/queue/follow.md at now') }, grantId: grant, currentGrantId: null }).reason, 'grant changed');
});

test('delegated scheduling: a grant replaced during agreement leaves the summary unbooked and the new grant unspent', (t) => {
  const { room, scheduler, writeQueueFile } = makeQueuedFixture(t, { boards: delegatedBoards });
  writeQueueFile('toggle-test.md', { body: 'Toggle body.' });
  const grantBefore = scheduler.setFollowUpGrant(room, SOURCE, true);
  scheduler.setFollowUpGrant(room, SOURCE, false);
  const grantAfter = scheduler.setFollowUpGrant(room, SOURCE, true);
  assert.ok(grantAfter && grantAfter !== grantBefore);
  const stale = scheduler.delegatedScheduleRequest(room, {
    result: { outcome: 'agreed', text: '**Agreed**\n- Go.\n\nSchedule: discussions/queue/toggle-test.md at now' },
    snapshot: { queueId: 'toggle-test.md', approved: approvedOf('Toggle body.') },
    grantId: grantBefore,
    currentGrantId: scheduler.getFollowUpGrant(room, SOURCE),
  });
  assert.equal(stale.scheduled, false);
  assert.equal(stale.ignored, true);
  assert.equal(stale.reason, 'grant changed');
  assert.equal(scheduler.getSchedule(room).queued.find((q) => q.id === 'toggle-test.md'), undefined);
  assert.equal(scheduler.getFollowUpGrant(room, SOURCE), grantAfter, 'new grant must remain unspent');
});

test('delegated scheduling: agreed summary schedules follow-up, spends permission atomically across restart/cancel, and ignores it without permission', async (t) => {
  const ui = await import('../src/ui.mjs');
  const root = mkdtempSync(join(tmpdir(), 'delegated-sched-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const boardName = '2026-12-13-origin-sprint';
  const boardDir = join(root, 'discussions', boardName);
  mkdirSync(boardDir, { recursive: true });
  const otherBoardDir = join(root, 'discussions', '2026-12-13-other-sprint');
  mkdirSync(otherBoardDir, { recursive: true });

  const notes = [];
  const makeCtx = (overrides = {}) => ({
    cwd: root,
    scheduleFile: join(root, 'schedule.json'),
    queueStateFile: join(root, 'queue.json'),
    board: { name: boardName, dir: boardDir, title: 'Origin Sprint' },
    state: { transcript: [], seen: new Map() },
    room: { agents: [{ name: 'Claude', provider: 'claude' }, { name: 'Codex', provider: 'codex' }] },
    worker: { name: 'Worker', provider: 'codex' },
    screen: { clients: new Set() },
    docs: { broadcast: (_screen, ev) => { if (ev?.type === 'note') notes.push(ev.text); } },
    noScreen: true,
    ...overrides,
  });

  const writeQ = (id, fields) => {
    const dir = join(root, 'discussions', 'queue');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id), serializeQueuedBoardMarkdown({
      kind: 'workbench',
      title: 'Follow-up fix',
      why: 'Clean up',
      from: `discussions/${boardName}`,
      by: 'Claude',
      date: '2026-12-13',
      body: 'Fix the edge case.',
      ...fields,
    }));
  };

  const ctx = makeCtx();
  // Workbench cannot enable permission.
  assert.throws(() => ui.setFollowUpPermission(makeCtx({ state: { workbench: true, transcript: [], seen: new Map() } }), true), /Workbenches cannot schedule/);

  writeQ('follow.md', {});
  const summaryText = `**Agreed**\n- Ready for follow-up.\n\nSchedule: discussions/queue/follow.md at 2026-12-20 09:30`;
  const snap = { queueId: 'follow.md', approved: { kind: 'workbench', researchKind: { deep: false, theoretical: false }, from: `discussions/${boardName}`, body: 'Fix the edge case.' } };
  // Permission off: ignored with its note, nothing booked (each ignore reason is tested at the Schedule boundary).
  const noPerm = ui.applyDelegatedSchedule(ctx, { result: { outcome: 'agreed', text: summaryText }, snapshot: snap });
  assert.equal(noPerm.scheduled, false);
  assert.equal(noPerm.reason, 'permission off');
  assert.equal(notes.at(-1), 'Ignored Schedule line in summary: Allow one scheduled follow-up is not enabled for this board.');
  assert.equal(ui.getSchedule(ctx).queued.length, 0);

  // Enable permission and verify it persists in schedule.json across a fresh ctx (restart),
  // with NO file written inside the board folder.
  assert.equal(ui.setFollowUpPermission(ctx, true), true);
  assert.deepEqual(readdirSync(boardDir), []);
  assert.equal(ui.isFollowUpAllowed(makeCtx()), true);

  // Agreed summary schedules the follow-up, records delegated metadata, and spends permission.
  const scheduled = ui.applyDelegatedSchedule(ctx, { result: { outcome: 'agreed', text: summaryText }, snapshot: snap });
  assert.equal(scheduled.scheduled, true);
  assert.equal(ui.isFollowUpAllowed(ctx), false);
  const appts = ui.getSchedule(ctx).queued;
  assert.equal(appts.length, 1);
  assert.equal(appts[0].id, 'follow.md');
  assert.deepEqual(appts[0].delegated, { board: `discussions/${boardName}`, boardTitle: 'Origin Sprint' });
  assert.equal(notes.at(-1), 'Scheduled follow-up queued board by agreement: Follow-up fix (2026-12-20 09:30).');

  // Replaying the same agreed summary after a restart (with its original grantId) leaves
  // exactly one appointment and the permission spent!
  const restartedCtx = makeCtx();
  assert.equal(ui.isFollowUpAllowed(restartedCtx), false);
  const replayed = ui.applyDelegatedSchedule(restartedCtx, {
    result: { outcome: 'agreed', text: summaryText },
    snapshot: snap,
    grantId: scheduled.grantId,
  });
  assert.equal(replayed.scheduled, false);
  assert.equal(replayed.duplicate, true);
  assert.equal(ui.getSchedule(restartedCtx).queued.length, 1);
  assert.equal(ui.isFollowUpAllowed(restartedCtx), false);

  // Cancelling / removing the appointment does NOT return the spent permission.
  ui.saveSchedule(ctx, { action: 'cancelQueued', queueId: 'follow.md' });
  assert.equal(ui.getSchedule(ctx).queued.length, 0);
  assert.equal(ui.isFollowUpAllowed(makeCtx()), false);

  // A new board started from the appointment gets no permission of its own.
  const childDir = join(root, 'discussions', '2026-12-13-follow-up-fix');
  mkdirSync(childDir, { recursive: true });
  const childCtx = makeCtx({ board: { name: '2026-12-13-follow-up-fix', dir: childDir, title: 'Follow-up fix' } });
  assert.equal(ui.isFollowUpAllowed(childCtx), false);
});

test('delegated scheduling: preserves existing active appointment, and blocks spoofed delegated on manual scheduleQueue', async (t) => {
  const ui = await import('../src/ui.mjs');
  const root = mkdtempSync(join(tmpdir(), 'delegated-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const boardName = '2026-12-13-guard-sprint';
  const boardDir = join(root, 'discussions', boardName);
  mkdirSync(boardDir, { recursive: true });

  const notes = [];
  const makeCtx = () => ({
    cwd: root,
    scheduleFile: join(root, 'schedule.json'),
    queueStateFile: join(root, 'queue.json'),
    board: { name: boardName, dir: boardDir, title: 'Guard Sprint' },
    state: { transcript: [], seen: new Map() },
    room: { agents: [{ name: 'Claude', provider: 'claude' }, { name: 'Codex', provider: 'codex' }] },
    worker: { name: 'Worker', provider: 'codex' },
    screen: { clients: new Set() },
    docs: { broadcast: (_screen, ev) => { if (ev?.type === 'note') notes.push(ev.text); } },
    noScreen: true,
  });

  const qDir = join(root, 'discussions', 'queue');
  mkdirSync(qDir, { recursive: true });
  writeFileSync(join(qDir, 'existing.md'), serializeQueuedBoardMarkdown({
    kind: 'sprint',
    title: 'Already scheduled',
    why: 'Keep existing',
    from: `discussions/${boardName}`,
    by: 'Claude',
    date: '2026-12-13',
    body: 'Existing body.',
  }));

  const ctx = makeCtx();
  const manualStartAt = new Date(2026, 11, 25, 10, 0, 0).toISOString();

  // Grant permission; confirm no file is created in the board folder.
  ui.setFollowUpPermission(ctx, true);
  assert.deepEqual(readdirSync(boardDir), []);
  const grantBefore = ui.readSchedule(ctx).followUpGrants[`discussions/${boardName}`];
  assert.ok(grantBefore);

  // 1. Manual scheduleQueue ignores client-supplied `delegated` and never spends the grant.
  ui.saveSchedule(ctx, {
    action: 'scheduleQueue',
    queueId: 'existing.md',
    title: 'Already scheduled',
    startAt: manualStartAt,
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${boardName}`, body: 'Existing body.' },
    delegated: { board: `discussions/${boardName}`, boardTitle: 'Spoofed', grantId: grantBefore, summaryId: 'spoof' },
  });
  const manualAppt = ui.getSchedule(ctx).queued.find((q) => q.id === 'existing.md');
  assert.equal(manualAppt.delegated, null);
  assert.equal(manualAppt.startAt, manualStartAt);
  assert.equal(ui.isFollowUpAllowed(ctx), true, 'manual scheduleQueue must not spend the board grant');

  // 2. Delegated summary targeting an already-scheduled queue file keeps the existing appointment untouched and leaves permission unspent.
  const collideRes = ui.applyDelegatedSchedule(ctx, {
    result: { outcome: 'agreed', text: '**Agreed**\n- Go.\n\nSchedule: discussions/queue/existing.md at 2026-12-20 08:00' },
    snapshot: { queueId: 'existing.md', approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${boardName}`, body: 'Existing body.' } },
    grantId: grantBefore,
  });
  assert.equal(collideRes.scheduled, false);
  assert.equal(collideRes.ignored, true);
  assert.equal(ui.getSchedule(ctx).queued.find((q) => q.id === 'existing.md').startAt, manualStartAt);
  assert.equal(ui.getSchedule(ctx).queued.find((q) => q.id === 'existing.md').delegated, null);
  assert.equal(ui.isFollowUpAllowed(ctx), true, 'permission must stay unspent when an active appointment already exists');
});

test('openBoard clears stale follow-up grant on reused board path and preserves explicit pre-first-message grant', async (t) => {
  const { createBoards } = await import('../src/boards.mjs');
  const root = mkdtempSync(join(tmpdir(), 'reused-board-grant-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const room = { root, scheduleFile: join(root, 'schedule.json') };
  const scheduler = createScheduler({ boardKinds });

  const pad = (n) => String(n).padStart(2, '0');
  const boards = createBoards({
    boardKinds,
    checkpointsStore: { checkpoints: () => [], readCheckpoint: () => null, writeCheckpoint: () => {}, clearMerged: () => {} },
    workerFacts: {},
    day: () => '2026-12-13',
    hhmm: () => '1000',
    pad,
    slug: (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    SCHEDULE_TIME_RE: /^(?:[01]\d|2[0-3]):[0-5]\d$/,
    readSchedule: () => scheduler.readSchedule(room),
    siblings: (c) => [c],
    multi: () => false,
    fresh: () => true,
    ownerOf: () => 'o',
    originLabel: () => 'o',
    baseKey: () => root,
    roomPath: () => '/r/test/',
    roomDefaults: () => ({ agents: 'claude', worker: 'claude' }),
    parseSpec: () => ({ name: 'A', provider: 'claude', model: '' }),
    specFor: () => 'claude',
    load: async () => ({}),
    wire: () => {},
    note: () => {},
    out: () => {},
    red: (s) => s,
    dim: (s) => s,
    bold: (s) => s,
    log: () => {},
    toScreen: () => {},
    showHeader: () => {},
    runRound: async () => ({}),
    refreshWorker: async () => {},
    laneOf: () => null,
    boardsWorkshop: idleBoardsWorkshop(),
    plural: (n, s) => `${n} ${s}`,
    cleanupMergedOnClose: async () => {},
    refreshQuota: async () => {},
    pushReplica: async () => {},
    startThinking: () => {},
    stopThinking: () => {},
    setScreenThinking: () => {},
    when: () => '2026-12-13 10:00',
    describe: () => 'Claude',
    writeSchedule: (_c, d) => scheduler.writeSchedule(room, d),
    broadcastSchedule: () => scheduler.broadcastSchedule(room),
    persistFollowUpGrant: (c, boardRef, grantId) => {
      c.state.allowScheduledFollowUp = null;
      scheduler.setFollowUpGrant(room, boardRef, !!grantId, grantId || null);
    },
    pageOf: () => '/r/test/__room',
    modelLabel: () => '',
    currentSettings: () => ({}),
    saveClosed: () => {},
  });

  const makeNewCtx = (preGrant = null) => ({
    cwd: root,
    board: null,
    logPath: null,
    state: { transcript: [], seen: new Map(), ...(preGrant ? { allowScheduledFollowUp: preGrant } : {}) },
    room: { agents: [{ name: 'Claude', provider: 'claude' }] },
    worker: { name: 'Worker', provider: 'codex' },
    suggestTitle: async () => ({ title: 'Same Title' }),
    noScreen: true,
  });

  // 1. Create board, grant permission, then delete its folder (leaving stale grant in schedule.json).
  const ctx1 = makeNewCtx();
  assert.equal(await boards.openBoard(ctx1, 'First message'), true);
  const reusedRef = boards.folderOf(ctx1);
  assert.equal(reusedRef, 'discussions/2026-12-13-same-title');
  const staleGrant = scheduler.setFollowUpGrant(room, reusedRef, true);
  assert.equal(scheduler.getFollowUpGrant(room, reusedRef), staleGrant);
  rmSync(ctx1.board.dir, { recursive: true, force: true });

  // 2. Create a new board at the same path without pre-first-message permission -> stale grant is cleared.
  const ctx2 = makeNewCtx();
  assert.equal(await boards.openBoard(ctx2, 'Second message'), true);
  assert.equal(boards.folderOf(ctx2), reusedRef);
  assert.equal(scheduler.getFollowUpGrant(room, reusedRef), null);

  // 3. Grant permission again, delete folder, then create a new board at the same path WITH an explicit pre-first-message grant -> keeps the new grant.
  const oldGrant2 = scheduler.setFollowUpGrant(room, reusedRef, true);
  rmSync(ctx2.board.dir, { recursive: true, force: true });
  const explicitGrant = 'explicit12345678';
  const ctx3 = makeNewCtx(explicitGrant);
  assert.equal(await boards.openBoard(ctx3, 'Third message'), true);
  assert.equal(boards.folderOf(ctx3), reusedRef);
  assert.notEqual(explicitGrant, oldGrant2);
  assert.equal(scheduler.getFollowUpGrant(room, reusedRef), explicitGrant);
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

test('activeFollowUpGrant checks agent-bearing kind, stored board grants, and unspent pending grants', (t) => {
  const { room, scheduler } = makeQueuedFixture(t);
  const boardRef = 'discussions/2026-12-16-source';
  const stored = scheduler.setFollowUpGrant(room, boardRef, true);

  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: false, boardRef, pendingGrant: 'pending1' }), null);
  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef, pendingGrant: 'pending1' }), stored);
  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef: 'discussions/2026-12-16-other', pendingGrant: 'pending1' }), null);
  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef: null, pendingGrant: 'pending1' }), 'pending1');
  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef: null, pendingGrant: null }), null);

  const data = scheduler.readSchedule(room);
  data.spentGrants.pending1 = { board: boardRef, summaryId: 's1', queueId: 'q.md', at: '2026-12-16T00:00:00.000Z' };
  data.spentGrants[stored] = { board: boardRef, summaryId: 's2', queueId: 'q2.md', at: '2026-12-16T00:01:00.000Z' };
  scheduler.writeSchedule(room, data);

  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef, pendingGrant: 'pending1' }), null);
  assert.equal(scheduler.activeFollowUpGrant(room, { hasAgents: true, boardRef: null, pendingGrant: 'pending1' }), null);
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
