import assert from 'node:assert/strict';
import test from 'node:test';
import * as defaultInstructions from '../src/instructions.mjs';
import { appendToTranscript } from '../src/room.mjs';
import { createWorkshop } from '../src/workshop.mjs';

// Workshop's Boards-facing port (boardsWorkshop), tested on a real Workshop without ui.mjs. The
// lanes are filled by hand (as queued and running tasks look), so no worker or Git runs.
function makePort() {
  const notes = [];
  const workshop = createWorkshop({
    boards: {
      boardFacts: () => ({}), isClosing: () => false,
      openContexts: () => [], boardOwner: (ctx) => ctx.owner, boardLabel: (ctx) => ctx.owner, showsBoard: (ctx, owner) => ctx.owner === owner,
      taskRecords: () => ({ queued: [], running: null, interrupted: [], notStarted: [] }), saveTaskRecords: () => {},
    },
    appendTranscript: appendToTranscript,
    toScreen: () => {}, out: () => {}, red: (s) => s, bold: (s) => s, dim: (s) => s,
    note: (_ctx, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0],
    clock: () => '00:00', log: () => {}, saveSettings: () => {},
    refreshQuota: async () => {},
    defaultInstructions, defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
    real: (p) => p, git: async () => '', gitOk: async () => false, labelledCommits: async () => [],
    lanePlace: async () => ({ disabled: 'test' }), existingLanes: async () => [], worktreeStatus: async () => ({ exists: false }),
    workerGitFacts: async () => ({}), checkWorkerReport: () => [], NOTES: '.worker-notes', WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`, laneOf: (ctx) => ctx.owner,
    refreshWorker: async () => ({}), worktreeFingerprint: async () => '', recordTested: async () => {},
  });
  const ctx = { owner: 'alpha', state: { transcript: [] }, screen: { worker: [] } };
  const shop = workshop.shopOf(ctx);
  return { workshop, port: workshop.boardsWorkshop, ctx, shop, notes };
}

function task(origin, owner, { text = 'do it', record = null } = {}) {
  let done;
  const finished = new Promise((r) => { done = r; });
  return { origin, owner, lane: owner, workName: owner, text, record, worker: { name: 'W' }, finished, done };
}

test('boardsWorkshop: task and hold facts are plain values, never the shop, a lane or a Map/Set', () => {
  const { workshop, port, ctx, shop } = makePort();
  const beta = { owner: 'beta', state: { transcript: [] }, screen: { worker: [] }, shop };
  const running = task(ctx, 'alpha', { record: { id: 'r1' } });
  const queued = task(beta, 'beta', { text: 'beta waits\nsecond line', record: { id: 'q1' } });
  workshop.laneState(shop, 'alpha').running = running;
  const betaLane = workshop.laneState(shop, 'beta');
  betaLane.tasks.push(queued);
  betaLane.blockedBy = { owner: 'gamma', label: 'gamma', place: { lane: 'beta' } };
  shop.writing.add('/room/discussions/alpha');

  assert.equal(port.hasBoardTask(ctx, 'alpha'), true);
  assert.equal(port.hasBoardTask(ctx, 'gamma'), false);
  assert.equal(port.hasOwnerTask(ctx, 'beta'), true);
  assert.equal(port.hasOwnerTask(ctx, 'beta', { running: true }), false);
  assert.equal(port.hasOwnerTask(ctx, 'alpha', { running: true }), true);
  assert.equal(port.hasTaskFromOther(ctx, ctx, 'alpha'), false);
  assert.equal(port.hasTaskFromOther(ctx, beta, 'alpha'), true);
  assert.equal(port.taskRecordState(ctx, 'r1'), 'running');
  assert.equal(port.taskRecordState(ctx, 'q1'), 'queued');
  assert.equal(port.taskRecordState(ctx, 'gone'), null);
  assert.equal(port.runningWorkerName(ctx, 'alpha'), 'W');
  assert.equal(port.runningWorkerName(ctx, 'beta'), null);
  assert.deepEqual(port.queuedBehindHold(ctx, 'beta'), ['beta waits\nsecond line']);
  assert.deepEqual(port.queuedBehindHold(ctx, 'alpha'), []);
  assert.equal(port.isHeldBy(ctx, 'gamma'), true);
  assert.equal(port.isHeldBy(ctx, 'alpha'), false);
  assert.equal(port.isWriting(ctx, '/room/discussions/alpha'), true);
  assert.equal(port.isWriting(ctx, '/room/discussions/beta'), false);

  const results = [port.queuedBehindHold(ctx, 'beta'), port.workerLog(ctx, {}), port.hasBoardTask(ctx, 'alpha')];
  for (const r of results) {
    assert.ok(!(r instanceof Map) && !(r instanceof Set));
    assert.notEqual(r, shop);
    assert.notEqual(r, shop.log);
    assert.notEqual(r, betaLane.tasks);
  }
});

test('boardsWorkshop: ownerTasksFinished settles once the owner\'s tasks in flight finish', async () => {
  const { workshop, port, ctx, shop } = makePort();
  const t = task(ctx, 'alpha');
  workshop.laneState(shop, 'alpha').tasks.push(t);
  let settled = false;
  const waiting = port.ownerTasksFinished(ctx, 'alpha').then(() => { settled = true; });
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  t.done();
  await waiting;
  assert.equal(settled, true);
  await port.ownerTasksFinished(ctx, 'nobody'); // none in flight: settles at once
});

test('boardsWorkshop: workerLog returns copies; restoreWorkerLog adds saved entries once; shareWorkerTab shows the shared log', () => {
  const { port, ctx, shop } = makePort();
  shop.log.push({ origin: 'alpha', owner: 'alpha', speaker: 'W', text: 'one' }, { origin: 'beta', owner: 'beta', note: 'n' });

  const alpha = port.workerLog(ctx, { origin: 'alpha' });
  assert.deepEqual(alpha, [{ origin: 'alpha', owner: 'alpha', speaker: 'W', text: 'one' }]);
  alpha[0].text = 'changed';
  alpha.push({ origin: 'alpha' });
  assert.equal(shop.log[0].text, 'one');
  assert.equal(shop.log.length, 2);
  assert.deepEqual(port.workerLog(ctx, { owner: 'beta' }).map((m) => m.note), ['n']);

  port.restoreWorkerLog(ctx, 'alpha', [{ origin: 'alpha', speaker: 'W', text: 'saved' }]);
  assert.equal(shop.log.length, 2, 'the tab still has alpha\'s entries');
  port.restoreWorkerLog(ctx, 'gamma', [{ origin: 'gamma', speaker: 'W', text: 'saved' }]);
  assert.deepEqual(shop.log.at(-1), { origin: 'gamma', owner: 'gamma', speaker: 'W', text: 'saved' });

  const shadow = { ...ctx, screen: { worker: [] } };
  port.shareWorkerTab(shadow);
  assert.equal(shadow.screen.worker, shop.log);
});

test('boardsWorkshop: withPumpPaused refuses a busy lane, pauses the pump while it runs, and resumes it after a failure', async () => {
  const { workshop, port, ctx, shop } = makePort();
  const lane = workshop.laneState(shop, 'alpha');
  lane.tasks.push(task(ctx, 'alpha'));
  let ran = false;
  assert.deepEqual(await port.withPumpPaused(ctx, 'alpha', async () => { ran = true; }), { busy: true });
  assert.equal(ran, false);
  lane.tasks.length = 0;

  let pausedInside = null;
  assert.deepEqual(await port.withPumpPaused(ctx, 'alpha', async () => { pausedInside = shop.confirming; return 'archived'; }), { busy: false, value: 'archived' });
  assert.equal(pausedInside, true);
  assert.equal(shop.confirming, false);

  // Another confirmation in progress refuses a second one.
  const inner = await port.withPumpPaused(ctx, 'alpha', () => port.withPumpPaused(ctx, 'beta', async () => 'never'));
  assert.deepEqual(inner, { busy: false, value: { busy: true } });

  const err = new Error('HEAD check failed');
  await assert.rejects(() => port.withPumpPaused(ctx, 'alpha', async () => { throw err; }), (e) => e === err);
  assert.equal(shop.confirming, false);
});

test('boardsWorkshop: endBoardWork ends the shown board\'s auto dev and forgets its worker run state', () => {
  const { port, ctx } = makePort();
  Object.assign(ctx, { autoDev: { status: 'running' }, autoDevSent: [3], workReady: true, retryFailure: { id: 'x' }, workDispatchedLen: 7 });
  port.endBoardWork(ctx);
  assert.deepEqual([ctx.autoDev, ctx.autoDevSent, ctx.workReady, ctx.retryFailure, ctx.workDispatchedLen], [null, [], false, null, 0]);
});

test('boardsWorkshop: leaveBoardWorker seats the worker with the board it leaves; resumeBoardWorker brings it back only while busy', () => {
  const { workshop, port, ctx, shop } = makePort();
  const oldSession = { id: 'old-session' };
  const made = [];
  Object.assign(ctx, {
    worker: { name: 'W' }, sessions: new Map([['worker:W', oldSession]]), makeWorker: (session) => { const w = { name: 'W', session }; made.push(w); return w; },
    workerSeat: 'seat-a', workerBriefed: '/room/discussions/alpha', workerTree: '/tree', workerLabel: 'alpha', workerHandoff: true,
  });
  const old = ctx.worker;
  port.leaveBoardWorker(ctx, { key: 'worker:W', origin: 'alpha', board: { name: 'alpha' }, logPath: '/alpha.md', brainstorm: false, workbench: false });
  assert.deepEqual(old.seat, { id: 'seat-a', key: 'worker:W', session: oldSession, origin: 'alpha', board: { name: 'alpha' }, logPath: '/alpha.md',
    brainstorm: false, workbench: false, briefed: '/room/discussions/alpha', tree: '/tree', label: 'alpha', handoff: true });
  assert.deepEqual(oldSession, { id: 'old-session' }, 'the old session object is never changed');
  assert.equal(ctx.worker, made[0]);
  assert.equal(ctx.sessions.get('worker:W'), made[0].session);
  assert.deepEqual([ctx.workerBriefed, ctx.workerTree, ctx.workerLabel, ctx.workerHandoff], [null, null, null, false]);
  assert.match(ctx.workerSeat, /^[0-9a-f]{12}$/);
  assert.notEqual(ctx.workerSeat, 'seat-a');

  // Not busy: the checkpoint's briefing and seat come back on the context's own worker.
  const fresh = ctx.worker;
  assert.equal(port.resumeBoardWorker(ctx, { briefed: 'b', tree: 't', label: 'l', handoff: true, seat: 'seat-a' }), false);
  assert.equal(ctx.worker, fresh);
  assert.deepEqual([ctx.workerBriefed, ctx.workerTree, ctx.workerLabel, ctx.workerHandoff, ctx.workerSeat], ['b', 't', 'l', true, 'seat-a']);

  // Busy with a queued task: the very same agent and session come back, with the briefing it has since.
  const t = task(ctx, 'alpha');
  t.worker = old;
  old.seat.briefed = 'since';
  workshop.laneState(shop, 'alpha').tasks.push(t);
  assert.equal(port.resumeBoardWorker(ctx, { briefed: 'b', seat: 'seat-a' }), true);
  assert.equal(ctx.worker, old);
  assert.equal('seat' in old, false);
  assert.equal(ctx.sessions.get('worker:W'), oldSession);
  assert.deepEqual([ctx.workerBriefed, ctx.workerTree, ctx.workerLabel, ctx.workerHandoff, ctx.workerSeat], ['since', '/tree', 'alpha', true, 'seat-a']);

  // No saved seat: a new one.
  port.resumeBoardWorker(ctx, {});
  assert.match(ctx.workerSeat, /^[0-9a-f]{12}$/);
});

test('boardsWorkshop: startWorkerFresh, workerProgress and forgetWorkerSession', () => {
  const { port, ctx } = makePort();
  Object.assign(ctx, { workerBriefed: 'b', workerTree: 't', workerLabel: 'l', workerHandoff: true, workerSeat: 's' });
  port.startWorkerFresh(ctx);
  assert.deepEqual([ctx.workerBriefed, ctx.workerTree, ctx.workerLabel, ctx.workerHandoff], [null, null, null, false]);
  assert.notEqual(ctx.workerSeat, 's');

  delete ctx.workerSeat;
  const progress = port.workerProgress(ctx);
  assert.deepEqual(progress, { briefed: null, tree: null, label: null, handoff: false, seat: ctx.workerSeat });
  assert.match(ctx.workerSeat, /^[0-9a-f]{12}$/, 'a seat is given when there is none yet');
  assert.equal(port.workerProgress(ctx).seat, progress.seat);

  const session = { id: 'sess', started: true };
  Object.assign(ctx, { sessions: new Map([['worker:W', session]]), workerBriefed: 'b', workerTree: 't', workerLabel: 'l', workerDir: { path: '/tree' } });
  port.forgetWorkerSession(ctx, 'worker:W');
  assert.deepEqual(session, {});
  assert.deepEqual([ctx.workerBriefed, ctx.workerTree, ctx.workerLabel, ctx.workerDir.path], [false, null, null, null]);
});
