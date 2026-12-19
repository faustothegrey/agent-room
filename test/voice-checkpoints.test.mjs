import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleLine, load, mergeLane, reloaded, setFollowUpPermission, stopWorker } from '../src/ui.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeGitRoom(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# test\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function until(fn, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

function captureCheckpoints(screen) {
  const events = [];
  const client = {
    write(chunk) {
      if (!String(chunk).startsWith('data: ')) return;
      const ev = JSON.parse(String(chunk).slice(6));
      if (ev.type === 'checkpoint') events.push(ev);
    },
    end() {},
  };
  screen.clients.add(client);
  return events;
}

function captureStream(screen) {
  const checkpoints = [];
  const rooms = [];
  const client = {
    write(chunk) {
      if (!String(chunk).startsWith('data: ')) return;
      const ev = JSON.parse(String(chunk).slice(6));
      if (ev.type === 'checkpoint') checkpoints.push(ev);
      else if (ev.type === 'room') rooms.push(ev.room);
    },
    end() {},
  };
  screen.clients.add(client);
  return { checkpoints, rooms };
}

async function makeRoom(t, { worker } = {}) {
  const cwd = makeGitRoom('voice-checkpoints-');
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(`${cwd}.workers`, { recursive: true, force: true });
    rmSync(`${cwd}.worker`, { recursive: true, force: true });
  });
  const baseKey = realpathSync(cwd);
  const hub = { rooms: new Map(), startedAt: '2026-12-19T12:00:00.000Z' };
  let n = 0;

  const makeCtx = async (context = null) => {
    const id = `r${++n}`;
    const key = baseKey + (context ? `#${context}` : '');
    const ctx = {
      cwd,
      key,
      id,
      context,
      hub,
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      sessions: new Map(),
      totals: new Map(),
      state: { transcript: [], seen: new Map() },
      screen: {
        clients: new Set(),
        transcript: [],
        worker: [],
        doc: null,
        thinking: null,
        status: null,
        busy: false,
        say: null,
        work: null,
      },
      closingAgent: () => ({ name: 'W', turn: async () => 'Closed (pending-instructions.md: none).' }),
      scheduleFile: join(cwd, 'schedule.json'),
    };
    Object.assign(ctx, await load(ctx, ''));
    ctx.usage = { ...ctx.usage, fetchQuota: async () => null, checkQuotaFloor: () => ({ ok: true }) };
    ctx.suggestTitle = async () => ({ title: 'Voice Sprint' });
    await reloaded(ctx);

    ctx.queued = [];
    ctx.say = (line) => { ctx.queued.push(line); };
    ctx.screen.say = ctx.say;
    if (worker && ctx.worker) ctx.worker.turn = worker;
    hub.rooms.set(key, ctx);
    return ctx;
  };

  const ctx = await makeCtx(null);
  const drain = async (target = ctx) => {
    for (let i = 0; i < 40; i++) {
      while (target.queued.length) await handleLine(target.queued.shift(), target);
      if (target.workQueue) await target.workQueue.catch(() => {});
      await new Promise((r) => setTimeout(r, 15));
      if (!target.queued.length && !target.screen.working && !target.busy && (target.workPending ?? 0) === 0) break;
    }
  };
  return { cwd, hub, ctx, makeCtx, drain };
}

function wireAgents(ctx, replies) {
  const next = async () => (replies.length ? replies.shift() : 'PASS');
  ctx.room.agents[0].turn = next;
  ctx.room.agents[1].turn = next;
}

test('emits worker-started (when running, not queued), worker-finished, and broadcasts to sibling boards', async (t) => {
  let releaseFirst;
  let startedCount = 0;
  const { ctx, makeCtx } = await makeRoom(t, {
    worker: async () => {
      startedCount++;
      if (startedCount === 1) await new Promise((r) => { releaseFirst = r; });
      return 'Done.\n\nDocs: none needed, because test.';
    },
  });
  wireAgents(ctx, ['PASS', 'PASS']);
  const sibling = await makeCtx('b2');
  const eventsMain = captureCheckpoints(ctx.screen);
  const eventsSibling = captureCheckpoints(sibling.screen);

  await handleLine('Start sprint', ctx);
  eventsMain.length = 0;
  eventsSibling.length = 0;

  ctx.screen.work('First task');
  ctx.screen.work('Second task');

  await until(() => eventsMain.some((e) => e.kind === 'worker-started'));
  assert.equal(eventsMain.filter((e) => e.kind === 'worker-started').length, 1);
  assert.equal(eventsSibling.length, 1);
  assert.equal(eventsSibling[0].id, eventsMain[0].id);
  assert.equal(eventsSibling[0].kind, 'worker-started');
  assert.equal(eventsSibling[0].board.title, 'Voice Sprint');

  releaseFirst();
  await until(() => eventsMain.filter((e) => e.kind === 'worker-finished').length === 2);
  assert.deepEqual(
    eventsMain.map((e) => e.kind),
    ['worker-started', 'worker-finished', 'worker-started', 'worker-finished'],
  );

  // Reset event never replays past checkpoints.
  const reset = ctx.docs.resetEvent(ctx.screen);
  assert.equal(reset.type, 'reset');
  assert.equal('checkpoints' in reset, false);
});

test('does not emit worker-finished or worker-failed when stopped with Stop now', async (t) => {
  let releaseWorker;
  const { ctx } = await makeRoom(t, {
    worker: async () => {
      await new Promise((r) => { releaseWorker = r; });
      throw new Error('killed');
    },
  });
  wireAgents(ctx, ['PASS', 'PASS']);
  await handleLine('Start sprint', ctx);
  const events = captureCheckpoints(ctx.screen);

  ctx.screen.work('Long task');
  await until(() => events.some((e) => e.kind === 'worker-started'));
  stopWorker(ctx, 'now');
  releaseWorker();
  await ctx.workQueue;

  assert.deepEqual(events.map((e) => e.kind), ['worker-started']);
});

test('emits worker-failed for standalone worker failure and combined worker-failed-auto-dev-paused when failing in auto dev', async (t) => {
  const { ctx, drain } = await makeRoom(t, {
    worker: async () => { throw new Error('boom'); },
  });
  const agreedSend = '## Summary\nPlan ready.\n\n## Next step\nSend to the Worker:\n> Do the thing\n\nOutcome: SEND';
  wireAgents(ctx, ['Let us do it.', 'PASS', 'PASS', agreedSend, 'PASS']);

  await handleLine('Start sprint', ctx);
  const events = captureCheckpoints(ctx.screen);

  // 1. Standalone worker failure -> worker-failed
  ctx.screen.work('Manual task');
  await drain();
  assert.deepEqual(events.map((e) => e.kind), ['worker-started', 'worker-failed']);

  // 2. Worker failure while auto dev is running -> one combined worker-failed-auto-dev-paused
  events.length = 0;
  wireAgents(ctx, [agreedSend, 'PASS']);
  await handleLine('/summary', ctx);
  events.length = 0;
  await handleLine('/autodev', ctx);
  await drain();
  assert.equal(ctx.autoDev?.status, 'paused');
  assert.deepEqual(events.map((e) => e.kind), ['worker-started', 'worker-failed-auto-dev-paused']);
});

test('emits waiting-for-input and ready-for-auto-dev once on entry, stays silent on idle round end, and keeps auto-dev-paused and sprint-finished', async (t) => {
  let workerCommit = false;
  const { cwd, ctx, drain } = await makeRoom(t, {
    worker: async () => {
      if (workerCommit) {
        const wt = join(`${cwd}.workers`, ctx.board.name);
        writeFileSync(join(wt, 'feature.txt'), 'ok\n');
        git(wt, 'add', 'feature.txt');
        git(wt, 'commit', '-q', '-m', `[${ctx.board.name}] add feature`);
        const head = git(wt, 'rev-parse', 'HEAD');
        const mainHead = git(wt, 'rev-parse', 'main');
        return `Added feature.\n\nDocs: none needed, because test.\nTested: ${head} with main ${mainHead}: tests passed`;
      }
      return 'Done.\n\nDocs: none needed, because test.';
    },
  });

  const { checkpoints: events, rooms } = captureStream(ctx.screen);

  // 1. Pass-only round ends in idle (neither waiting-for-input nor ready-for-auto-dev) -> silent
  //    (while roundAttention for the Attention badge is still recorded).
  wireAgents(ctx, ['PASS', 'PASS']);
  await handleLine('First message', ctx);
  assert.deepEqual(events.map((e) => e.kind), []);
  assert.ok(ctx.roundAttention, 'Attention badge roundAttention should still be preserved');

  // 2. Round with auto-summary waiting for user input -> waiting-for-input once (not repeated on further room updates)
  events.length = 0;
  wireAgents(ctx, ['Discussed.', 'PASS', 'PASS', '## Summary\nOpen choice.\n\n## Next step\nUser should pick option A or B.', 'PASS']);
  await handleLine('Second message', ctx);
  assert.deepEqual(events.map((e) => e.kind), ['waiting-for-input']);
  const roomsBeforeWaitingUpdate = rooms.length;
  setFollowUpPermission(ctx, true);
  setFollowUpPermission(ctx, false);
  assert.ok(rooms.length > roomsBeforeWaitingUpdate, 'expected real room-state publications');
  assert.equal(rooms.at(-1)?.open?.find((b) => b.current)?.waitingForInput, true);
  assert.deepEqual(events.map((e) => e.kind), ['waiting-for-input']);

  // 3. Summary with usable Send to the Worker offer -> ready-for-auto-dev once
  events.length = 0;
  wireAgents(ctx, ['## Summary\nSend work.\n\n## Next step\nSend to the Worker:\n> Run check\n\nOutcome: SEND', 'PASS']);
  await handleLine('/summary', ctx);
  assert.deepEqual(events.map((e) => e.kind), ['ready-for-auto-dev']);
  const roomsBeforeReadyUpdate = rooms.length;
  setFollowUpPermission(ctx, true);
  setFollowUpPermission(ctx, false);
  assert.ok(rooms.length > roomsBeforeReadyUpdate, 'expected real room-state publications');
  assert.equal(rooms.at(-1)?.open?.find((b) => b.current)?.readyForAutoDev, true);
  assert.deepEqual(events.map((e) => e.kind), ['ready-for-auto-dev']);

  // 4. Auto dev pause on WAIT FOR USER -> auto-dev-paused alone (no extra waiting-for-input)
  events.length = 0;
  wireAgents(ctx, ['Needs user.', 'PASS', 'PASS', '## Summary\nWaiting.\n\n## Next step\nUser must decide.\n\nOutcome: WAIT FOR USER', 'PASS']);
  await handleLine('/autodev', ctx);
  await drain();
  assert.deepEqual(events.map((e) => e.kind), ['worker-started', 'worker-finished', 'auto-dev-paused']);

  // 5. Worker commits on its lane, then agreed FINISH summary + auto-merge -> sprint-finished
  workerCommit = true;
  ctx.screen.work('Implement feature');
  await drain();
  events.length = 0;
  wireAgents(ctx, ['## Summary\nAll done.\n\nOutcome: FINISH', 'PASS']);
  await handleLine('/summary', ctx);
  assert.deepEqual(events.map((e) => e.kind), ['sprint-finished']);
});

test('binds worker started, finished, and failed checkpoints to the task board across board switches and detached workers', async (t) => {
  let releaseFirst, releaseSecond;
  let call = 0;
  const { ctx } = await makeRoom(t, {
    worker: async () => {
      call++;
      if (call === 1) {
        await new Promise((r) => { releaseFirst = r; });
        return 'Done.\n\nDocs: none needed, because test.';
      }
      await new Promise((r) => { releaseSecond = r; });
      throw new Error('detached boom');
    },
  });

  // Start "Old Sprint".
  ctx.suggestTitle = async () => ({ title: 'Old Sprint' });
  wireAgents(ctx, ['PASS', 'PASS']);
  await handleLine('Start old sprint', ctx);
  const oldBoardName = `discussions/${ctx.board.name}`;
  const events = captureCheckpoints(ctx.screen);

  // Queue two tasks on Old Sprint: task 1 starts immediately, task 2 waits in the queue.
  ctx.screen.work('Old task 1');
  ctx.screen.work('Old task 2');
  await until(() => events.some((e) => e.kind === 'worker-started'));
  assert.equal(events[0].board.title, 'Old Sprint');
  assert.equal(events[0].board.name, oldBoardName);

  // Switch ctx in place to a brand-new sprint ("New Sprint") while task 1 is running and task 2 is queued!
  // This detaches Old Sprint's worker into a seat and changes ctx.board to New Sprint.
  ctx.noScreen = true;
  ctx.suggestTitle = async () => ({ title: 'New Sprint' });
  await handleLine('/new', ctx);
  ctx.noScreen = false;
  wireAgents(ctx, ['PASS', 'PASS']);
  await handleLine('Start new sprint', ctx);
  assert.equal(ctx.board.title, 'New Sprint');

  // Release task 1 (finished) and task 2 (starts & fails while seated/detached on Old Sprint).
  releaseFirst();
  await until(() => events.filter((e) => e.kind === 'worker-started').length === 2);
  releaseSecond();
  await until(() => events.some((e) => e.kind === 'worker-failed'));

  const workerEvents = events.filter((e) => e.kind.startsWith('worker-'));
  assert.deepEqual(
    workerEvents.map((e) => [e.kind, e.board.name, e.board.title]),
    [
      ['worker-started', oldBoardName, 'Old Sprint'],
      ['worker-finished', oldBoardName, 'Old Sprint'],
      ['worker-started', oldBoardName, 'Old Sprint'],
      ['worker-failed', oldBoardName, 'Old Sprint'],
    ],
  );
});

test('baselines silently when opening, reloading, or switching to an already-waiting board, then speaks once on a genuine transition', async (t) => {
  const { ctx } = await makeRoom(t);

  // Start Board A and leave it in waiting-for-input.
  ctx.suggestTitle = async () => ({ title: 'Board A' });
  wireAgents(ctx, ['Discussed A.', 'PASS', 'PASS', '## Summary\nChoice A.\n\n## Next step\nUser picks A1 or A2.', 'PASS']);
  await handleLine('Start Board A', ctx);
  const boardAName = ctx.board.name;

  // Switch in place to Board B (idle).
  ctx.noScreen = true;
  ctx.suggestTitle = async () => ({ title: 'Board B' });
  await handleLine('/new', ctx);
  wireAgents(ctx, ['PASS', 'PASS']);
  await handleLine('Start Board B', ctx);
  assert.equal(ctx.board.title, 'Board B');

  const { checkpoints, rooms } = captureStream(ctx.screen);

  // 1. Opening / starting a server on an already-waiting board (no prior announcedBoardState):
  //    simulate a fresh server start on Board A's already-waiting transcript by clearing baseline
  //    and calling reloaded(ctx) with Board A loaded via /resume.
  const roomsBeforeResume = rooms.length;
  await handleLine(`/resume ${boardAName}`, ctx);
  ctx.noScreen = false;
  assert.equal(ctx.board.name, boardAName);
  assert.ok(rooms.length > roomsBeforeResume, 'switching/resuming Board A should publish room state');
  assert.equal(rooms.at(-1)?.open?.find((b) => b.current)?.waitingForInput, true);
  assert.deepEqual(checkpoints, [], 'switching to an already-waiting board must not announce');

  // Simulate fresh open / server start with no prior baseline on that already-waiting board.
  delete ctx.announcedBoardState;
  const roomsBeforeFreshOpen = rooms.length;
  await reloaded(ctx);
  assert.ok(rooms.length > roomsBeforeFreshOpen, 'initial open/reload should publish room state');
  assert.equal(rooms.at(-1)?.open?.find((b) => b.current)?.waitingForInput, true);
  assert.deepEqual(checkpoints, [], 'opening an already-waiting board must baseline silently');

  // 2. A genuine transition on the same board (waiting-for-input -> ready-for-auto-dev) speaks once.
  wireAgents(ctx, ['## Summary\nReady now.\n\n## Next step\nSend to the Worker:\n> Build it\n\nOutcome: SEND', 'PASS']);
  await handleLine('/summary', ctx);
  assert.deepEqual(checkpoints.map((e) => e.kind), ['ready-for-auto-dev']);

  // 3. Subsequent actual room-state publications stay silent.
  const roomsBeforeRepeat = rooms.length;
  setFollowUpPermission(ctx, true);
  setFollowUpPermission(ctx, false);
  assert.ok(rooms.length > roomsBeforeRepeat, 'expected real room-state publications');
  assert.equal(rooms.at(-1)?.open?.find((b) => b.current)?.readyForAutoDev, true);
  assert.deepEqual(checkpoints.map((e) => e.kind), ['ready-for-auto-dev']);
});
