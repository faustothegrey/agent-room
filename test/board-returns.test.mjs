import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as boardKinds from '../src/board-kinds.mjs';
import * as checkpointsStore from '../src/checkpoints.mjs';
import { createBoardReturns } from '../src/board-returns.mjs';
import { createBoards } from '../src/boards.mjs';
import { createLaneActions, ensureWorktree, workerPlace } from '../src/lanes.mjs';
import { createQueue, parseQueuedBoardMarkdown, serializeQueuedBoardMarkdown } from '../src/queue.mjs';
import { createScheduler } from '../src/scheduler.mjs';

async function waitFor(pred, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeGitRoom(t) {
  const root = mkdtempSync(join(tmpdir(), 'agent-room-returns-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'agent-room-returns-state-'));
  const origHome = process.env.HOME;
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-room-returns-home-'));
  process.env.HOME = fakeHome;
  t.after(() => {
    process.env.HOME = origHome;
    rmSync(`${root}.worker`, { recursive: true, force: true });
    rmSync(`${root}.workers`, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args]).toString().trim();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'Test');
  git(root, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt');
  git(root, 'commit', '-q', '-m', 'init');
  return { root, stateDir, fakeHome, git };
}

function makeBoardDir(root, relPath, { workbench = false, research = false, transcript = true } = {}) {
  const dir = join(root, relPath);
  mkdirSync(dir, { recursive: true });
  if (workbench) writeFileSync(join(dir, '.workbench'), 'workbench\n');
  if (research) writeFileSync(join(dir, '.research'), 'research\n');
  if (transcript) {
    mkdirSync(join(dir, 'transcripts'), { recursive: true });
    writeFileSync(join(dir, 'transcripts', 'session-2026-12-31-1000.md'), `# ${relPath}\n\n**User**\n\nHello\n\n`);
  }
  return dir;
}

function makeHarness(root, { pendingWorkFn = async () => null, failWorkbenchPost = false, failLogOn = null, multi = true, runRoundFn = null, checkReturnQuota = null, checkReturnLapQuota = null, hasPendingInput = null, waitForCloseLock = null, inspectReturnCatchUp = null, catchUpWithBranch = null } = {}) {
  const notes = [];
  const screenEvents = [];
  const workerLog = [];
  const contexts = [];
  const hubRooms = new Map();
  const queuedLines = new Map();

  const makeCtx = (opts = {}) => {
    const dir = opts.dir ?? null;
    const name = opts.name ?? (dir ? dir.split('/').at(-1) : null);
    const title = opts.title ?? name;
    const logPath = dir ? join(dir, 'transcripts', 'session-2026-12-31-1000.md') : null;
    const state = {
      transcript: [],
      seen: new Map([['Claude', 0], ['Codex', 0]]),
      ...(opts.brainstorm && { brainstorm: true, brainstormId: `bs-${name}` }),
      ...(opts.workbench && { workbench: true }),
      ...(opts.research && { research: true }),
    };
    const ctx = {
      cwd: root,
      agentSpecs: 'claude:Claude,codex:Codex',
      workerSpec: 'claude:Worker',
      board: dir ? { name, dir, title, continued: false } : null,
      logPath: logPath && existsSync(logPath) ? logPath : null,
      pendingLog: '',
      state,
      sessions: new Map([['Claude', { id: 'c1', started: true }], ['Codex', { threadId: 'x1' }], ['worker:Worker', { id: 'w1', started: true }]]),
      totals: {},
      busy: false,
      stopped: false,
      autoDev: null,
      room: { agents: [
        { name: 'Claude', provider: 'claude', sessionExists: () => true },
        { name: 'Codex', provider: 'codex', sessionExists: () => true },
      ] },
      worker: { name: 'Worker', provider: 'claude', sessionExists: () => true },
      screen: { clients: new Set(), transcript: state.transcript, worker: workerLog, doc: null },
      docs: {
        messageView: (m) => ({ speaker: m.speaker, html: `<p>${m.text}</p>`, text: m.text, error: !!m.error, pass: !!m.pass }),
        resetEvent: () => ({ type: 'reset' }),
      },
      closingStatement: async () => '# Closing Statement\n\nAll done.',
      say(line) {
        const list = queuedLines.get(ctx) ?? [];
        list.push(line);
        queuedLines.set(ctx, list);
      },
      hub: multi ? {
        addRoom: async (_cwd, opts) => {
          const next = makeCtx({});
          hubRooms.set(`${root}#${opts?.context ?? contexts.length}`, next);
          return { ctx: next };
        },
        rooms: hubRooms,
      } : null,
    };
    contexts.push(ctx);
    return ctx;
  };

  const boardsWorkshop = {
    workerHold: () => null,
    hasOwnerTask: () => false,
    ownerTasksFinished: async () => {},
    queuedBehindHold: () => [],
    workerLog: (_c, { origin } = {}) => workerLog.filter((m) => origin === undefined || m.origin === origin),
    restoreWorkerLog: (_c, origin, entries) => {
      if (!entries.length || workerLog.some((m) => m.origin === origin)) return;
      workerLog.push(...entries.map((m) => ({ ...m, owner: origin })));
    },
    shareWorkerTab: () => {},
    startWorkerFresh: () => {},
    endBoardWork: () => {},
    leaveBoardWorker: () => {},
    resumeBoardWorker: () => {},
    runningWorkerName: () => null,
    workerProgress: () => ({}),
    forgetWorkerSession: () => {},
    hasTaskFromOther: () => false,
    hasBoardTask: () => false,
  };

  const ports = {
    boardKinds,
    checkpointsStore,
    workerFacts: {
      unmergedCommits: async () => [],
      laneUnchangedAtCommit: async () => true,
      isVerifiedRollbackCommit: async () => false,
      leftBehindState: async () => null,
      lanePresence: async () => ({ hasBranch: false, hasWorktree: false }),
      pendingWork: pendingWorkFn,
    },
    day: () => '2026-12-31',
    hhmm: () => '1000',
    pad: (n) => String(n).padStart(2, '0'),
    clock: () => '10:00',
    slug: (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
    SCHEDULE_TIME_RE: /^\d\d:\d\d$/,
    readSchedule: () => ({ tasks: [] }),
    siblings: () => contexts.filter((c) => !c.stopped),
    multi: () => multi,
    fresh: (c) => !c.board,
    ownerOf: (c) => (c.board ? (c.state?.brainstorm ? `brainstorms/${c.board.name}` : c.board.name) : null),
    originLabel: (c) => (c.board ? (c.state?.brainstorm ? 'brainstorm' : c.board.name) : 'main'),
    baseKey: () => root,
    roomPath: () => '/r/test',
    roomDefaults: () => ({ agents: 'claude:Claude,codex:Codex', worker: 'claude:Worker' }),
    parseSpec: (s) => {
      const [provider, name] = String(s).split(':');
      return { provider: provider || 'claude', name: name || provider || 'Claude', model: '' };
    },
    specFor: () => 'claude:Claude',
    load: async (c) => ({ room: c.room, worker: c.worker, docs: c.docs }),
    wire: () => {},
    note: (c, text, error = false) => { notes.push({ ctx: c, text, error }); },
    out: () => {},
    red: (s) => s,
    dim: (s) => s,
    bold: (s) => s,
    log: (c, text) => {
      if (failLogOn && failLogOn(c, text)) throw new Error('Simulated log write failure');
      if (c.logPath) {
        const prev = existsSync(c.logPath) ? readFileSync(c.logPath, 'utf8') : '';
        writeFileSync(c.logPath, prev + text);
      } else {
        c.pendingLog = (c.pendingLog ?? '') + text;
      }
    },
    toScreen: (c, ev) => { screenEvents.push({ ctx: c, ev }); },
    showHeader: () => {},
    runRound: runRoundFn ?? (async () => ({ outcome: 'completed' })),
    refreshWorker: async () => {},
    laneOf: (c) => (c.board && !c.state?.brainstorm ? c.board.name : null),
    boardsWorkshop,
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    cleanupMergedOnClose: async () => null,
    pushMergedOnClose: null,
    refreshQuota: async () => {},
    pushReplica: async () => {},
    startThinking: () => {},
    stopThinking: () => {},
    setScreenThinking: () => {},
    when: () => '2026-12-31 10:00',
    describe: () => 'Claude, Codex',
    writeSchedule: () => {},
    broadcastSchedule: () => {},
    pageOf: (c) => `/r/test/${c.board?.name ?? 'new'}`,
    modelLabel: (_p, m) => m || 'default',
    currentSettings: () => ({ agents: [] }),
    saveClosed: () => {},
    postWorkbenchMessage: (c, { message, origin, owner }) => {
      if (failWorkbenchPost) throw new Error('Simulated workbench post failure');
      const view = { ...c.docs.messageView(message), origin, owner, ...(message.returnId && { returnId: message.returnId }) };
      workerLog.push(view);
      screenEvents.push({ ctx: c, ev: { type: 'work', message: view } });
      return view;
    },
    ...(hasPendingInput ? { hasPendingInput } : {}),
    ...(checkReturnQuota ? { checkReturnQuota } : {}),
    ...(checkReturnLapQuota ? { checkReturnLapQuota } : {}),
    ...(waitForCloseLock ? { waitForCloseLock } : {}),
    ...(inspectReturnCatchUp ? { inspectReturnCatchUp } : {}),
    ...(catchUpWithBranch ? { catchUpWithBranch } : {}),
  };
  const boards = createBoards(ports);
  const makeReturnTracker = () => createBoardReturns({
    ...ports,
    resolveSourceBoard: boards.resolveSourceBoard,
    earliestTranscriptName: () => 'session-2026-12-31-1000.md',
    readCheckpoint: boards.readCheckpoint,
    writeCheckpoint: boards.writeCheckpoint,
    checkpointSummary: () => null,
    closedBoards: boards.closedBoards,
    isClosing: boards.isClosing,
    saveable: (ctx) => !!ctx.logPath,
    keyOf: boards.refOf,
    showsBoard: (ctx, owner) => ports.ownerOf(ctx) === owner,
    captureRound: boards.captureRound,
    saveCheckpoint: boards.saveCheckpoint,
    returnRoundPrompt: 'Discuss the returned report.',
  });

  return { boards, makeCtx, makeReturnTracker, notes, screenEvents, workerLog, contexts, queuedLines };
}

function earlyReportFixture(t, ports, { workbench = false } = {}) {
  const { root } = makeGitRoom(t);
  const h = makeHarness(root, ports);
  const parentRef = 'discussions/2026-12-31-parent';
  const childRef = 'discussions/2026-12-31-child';
  const parentDir = makeBoardDir(root, parentRef, { workbench });
  const childDir = makeBoardDir(root, childRef);
  const parent = h.makeCtx({ dir: parentDir, title: 'Parent', workbench });
  const child = h.makeCtx({ dir: childDir, title: 'Child' });
  const returns = h.makeReturnTracker();
  const { id } = returns.registerReturn(parent, { parentRef, childRef, childDir });
  h.boards.captureRound(parent);
  const early = (allowRound) => returns.recordEarlyReport(child, { childDir, text: 'Work report.', allowRound });
  const final = () => returns.onBoardClosed(child, { dir: childDir, ref: childRef });
  const record = () => returns.readRecords(root)[0];
  return { ...h, root, parent, child, childDir, childRef, parentRef, returns, id, early, final, record };
}

test('an early report can share the merged final result’s round without claiming its catch-up', async (t) => {
  let rounds = 0;
  let catchUps = 0;
  const f = earlyReportFixture(t, {
    runRoundFn: async () => { rounds++; },
    inspectReturnCatchUp: async () => ({ needsCatchUp: true, canCatchUp: true, branch: 'worker/parent', targetBranch: 'main' }),
    catchUpWithBranch: async (_ctx, _name, { onDone }) => { catchUps++; onDone({ reply: 'Tests passed.' }); },
  });
  assert.equal(f.early(true), true);
  assert.equal(f.returns.onBoardMerged(f.child, f.child.board.name, { commit: 'abc123' }), true);
  await waitFor(() => catchUps === 1);
  assert.equal(await f.returns.runBoardReturnRound(f.parent), true);
  assert.equal(rounds, 1);
  assert.ok(f.record().catchUpStartedAt);
  assert.ok(f.record().roundStartedAt);
  assert.equal(f.record().early.catchUpStartedAt, null);
  assert.ok(f.record().early.roundStartedAt);
});

test('the quota floor blocks an early report’s round without blocking delivery', async (t) => {
  const f = earlyReportFixture(t, {
    runRoundFn: async () => assert.fail('quota must block the round'),
    checkReturnQuota: async () => ({ ok: false, reason: 'Quota below floor' }),
  });
  f.parent.autoDev = { status: 'paused', reason: 'paused by the User' };
  assert.equal(f.early(true), true);
  assert.equal(await f.returns.runBoardReturnRound(f.parent), false);
  assert.equal(f.record().early.roundStartedAt, null);
  assert.equal(f.record().early.status, 'delivered');
  assert.equal(f.record().status, 'waiting');
  assert.equal(f.parent.autoDev.status, 'paused');
  assert.ok(f.notes.some((notice) => /Quota below floor/.test(notice.text)));
});

for (const allowRound of [true, false]) {
  test(`early report ${allowRound ? 'allows' : 'skips'} the parent round and leaves the parent waiting for the final result`, async (t) => {
    let rounds = 0;
    let catchUps = 0;
    const f = earlyReportFixture(t, {
      runRoundFn: async () => { rounds++; },
      inspectReturnCatchUp: async () => ({ needsCatchUp: true, canCatchUp: true, branch: 'worker/parent', targetBranch: 'main' }),
      catchUpWithBranch: async (_ctx, _name, { onDone }) => { catchUps++; onDone({ reply: 'Tests passed.' }); },
    });
    const { parent, child, returns } = f;
    assert.equal(f.early(allowRound), true);
    assert.equal(f.early(allowRound), false, 'retry leaves the original delivery in place');
    const earlyId = f.record().early.id;
    assert.notEqual(earlyId, f.id);
    assert.equal(f.record().status, 'waiting');
    assert.equal(f.record().early.status, 'delivered');
    assert.deepEqual(returns.waitingForParent(parent).map((w) => w.id), [f.id]);
    assert.match(parent.state.transcript[0].text, /Early report from \*\*Child\*\*[\s\S]*Work report\./);
    assert.equal(await returns.runBoardReturnRound(parent), allowRound);
    assert.equal(rounds, Number(allowRound));
    assert.equal(!!f.record().early.roundStartedAt, allowRound);
    assert.equal(catchUps, 0);

    assert.equal(returns.onBoardMerged(child, child.board.name, { commit: 'abc123', targetBranch: 'main' }), true);
    await waitFor(() => catchUps === 1);
    assert.deepEqual(returns.waitingForParent(parent), []);
    assert.equal(await returns.runBoardReturnRound(parent), true);
    assert.equal(rounds, Number(allowRound) + 1);
    assert.equal(f.record().early.catchUpStartedAt, null);
    assert.ok(f.record().catchUpStartedAt);
    assert.ok(f.record().roundStartedAt);
    assert.deepEqual(parent.state.transcript.map((m) => m.returnId), [earlyId, f.id]);
    assert.equal(f.final(), false, 'close after merge delivers no further result');
  });
}

test('a final result recorded before the early report prevents it even while final delivery is pending', (t) => {
  const f = earlyReportFixture(t);
  f.parent.busy = true;
  assert.equal(f.final(), true);
  assert.equal(f.record().status, 'pending-delivery');
  assert.equal(f.early(true), false);
  assert.equal(f.record().early, undefined);
  f.parent.busy = false;
  assert.equal(f.returns.deliverQueuedReturn(f.parent), true);
  assert.deepEqual(f.parent.state.transcript.map((m) => m.returnId), [f.id]);
});

test('a final result supersedes an unseen early report on a busy or paused parent', (t) => {
  const f = earlyReportFixture(t);
  const { parent, returns } = f;
  parent.busy = true;
  assert.equal(f.early(true), true);
  assert.equal(f.record().early.status, 'pending-delivery');
  assert.equal(f.final(), true);
  assert.equal(f.record().early, undefined);
  parent.busy = false;
  assert.equal(returns.deliverQueuedReturn(parent), false, 'the superseded sentinel does nothing');
  assert.equal(returns.deliverQueuedReturn(parent), true);
  assert.deepEqual(parent.state.transcript.map((m) => m.returnId), [f.id]);

  const anotherRef = 'discussions/2026-12-31-another-child';
  const anotherDir = makeBoardDir(f.root, anotherRef);
  const another = f.makeCtx({ dir: anotherDir });
  const paused = returns.registerReturn(parent, { parentRef: f.parentRef, childDir: anotherDir, childRef: anotherRef });
  parent.stopped = true;
  assert.equal(returns.recordEarlyReport(another, { childDir: anotherDir, text: 'Waiting to be delivered.' }), true);
  assert.equal(returns.onBoardClosed(another, { dir: anotherDir, ref: anotherRef }), true);
  parent.stopped = false;
  assert.equal(returns.deliverPendingReturns(parent), 1);
  assert.deepEqual(parent.state.transcript.map((m) => m.returnId), [f.id, paused.id]);
});

for (const workbench of [false, true]) {
  test(`restart recognizes the saved early ID in the ${workbench ? 'workbench log' : 'parent transcript'} and delivers the final ID once`, async (t) => {
    const f = earlyReportFixture(t, {}, { workbench });
    assert.equal(f.early(true), true);
    const earlyId = f.record().early.id;
    const file = f.returns.returnsFile(f.root);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    // The parent's checkpoint reached disk before the delivery acknowledgement did.
    saved.records[0].early.status = 'pending-delivery';
    saved.records[0].early.deliveredAt = null;
    writeFileSync(file, JSON.stringify(saved));

    const restarted = makeHarness(f.root);
    const returns = restarted.makeReturnTracker();
    const child = restarted.makeCtx({ dir: f.childDir, title: 'Child' });
    assert.equal(returns.onBoardClosed(child, { dir: f.childDir, ref: f.childRef }), true);
    assert.equal(f.record().early.id, earlyId, 'the saved early report is kept even before the parent resumes');
    const resumed = restarted.makeCtx();
    await restarted.boards.resumeBoard(resumed, f.parent.board.name);
    const history = workbench ? restarted.workerLog : resumed.state.transcript;
    assert.equal(returns.deliverPendingReturns(resumed), 0);
    assert.deepEqual(history.map((m) => m.returnId), [earlyId, f.id]);
    assert.equal(f.record().early.status, 'delivered');
    assert.equal(f.record().status, 'delivered');
    assert.equal(restarted.queuedLines.get(resumed), undefined);
  });
}

test('cancel drops pending early delivery and the later final result', (t) => {
  const f = earlyReportFixture(t);
  f.parent.busy = true;
  assert.equal(f.early(true), true);
  assert.equal(f.returns.cancelReturn(f.parent, f.id), true);
  assert.deepEqual(f.returns.readRecords(f.root), []);
  f.parent.busy = false;
  assert.equal(f.returns.deliverQueuedReturn(f.parent), false);
  assert.equal(f.final(), false);
  assert.equal(f.early(true), false);
  assert.deepEqual(f.parent.state.transcript, []);
});

test('legacy waiting and pending records keep the final ID and deduplicate against the checkpoint', async (t) => {
  const f = earlyReportFixture(t);
  assert.equal(f.record().early, undefined);
  assert.equal(f.final(), true);
  const file = f.returns.returnsFile(f.root);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.records[0].status = 'pending-delivery';
  saved.records[0].deliveredAt = null;
  writeFileSync(file, JSON.stringify(saved));

  const restarted = makeHarness(f.root);
  const resumed = restarted.makeCtx();
  await restarted.boards.resumeBoard(resumed, f.parent.board.name);
  assert.deepEqual(resumed.state.transcript.map((m) => m.returnId), [f.id]);
  assert.equal(f.record().status, 'delivered');
  assert.equal(f.record().early, undefined);
  assert.equal(f.returns.readRecords(f.root).length, 1);
});

for (const delegated of [false, true]) {
  test(delegated ? 'a delegated launch retry keeps the original return' : 'explicit Send again with send-back opens a fresh wait after a previous result', async (t) => {
    const { root, stateDir } = makeGitRoom(t);
    const h = makeHarness(root);
    const parentRef = 'discussions/2026-12-31-parent';
    const childRef = 'discussions/2026-12-31-child';
    const parent = h.makeCtx({ dir: makeBoardDir(root, parentRef) });
    const child = h.makeCtx({ dir: makeBoardDir(root, childRef) });
    h.boards.captureRound(parent);
    const tracker = h.makeReturnTracker();
    const qRoom = { root, queueStateFile: join(stateDir, 'queue.json') };
    const appointmentId = 'opening-appointment';
    const original = tracker.registerReturn(parent, {
      parentRef, childRef, childDir: child.board.dir,
      ...(delegated && { delegated: { appointmentId, kind: 'sprint' } }),
    });
    assert.equal(tracker.onBoardClosed(child, { dir: child.board.dir, ref: childRef }), true);
    assert.equal(parent.state.transcript[0].returnId, original.id);

    let sends = 0;
    const q = createQueue({
      boardKinds,
      boards: {
        roomType: () => 'app',
        startQueuedBoard: (_room, req) => h.boards.startQueueBoard(parent, {
          ...req,
          sendToBoard: async (target, _qb, { onAccepted, openingReturn }) => {
            assert.equal(target, child);
            assert.equal(openingReturn, null);
            sends++;
            onAccepted();
          },
        }),
      },
    });
    const body = 'Retry the task.';
    const approved = { kind: 'sprint', from: parentRef, body, sendBack: true };
    const { id } = await q.saveQueue(qRoom, { action: 'add', title: 'Retry child', ...approved });
    const state = q.readState(qRoom);
    state.pending[id] = { boardRef: childRef, kind: 'sprint', status: delegated ? 'created' : 'sending', sendBack: true };
    writeFileSync(qRoom.queueStateFile, JSON.stringify(state));
    if (delegated) {
      await q.startQueuedBoard(qRoom, id, body, { scheduled: true, expectedApproved: approved, delegatedAppointmentId: appointmentId });
      assert.deepEqual(tracker.readRecords(root).map((r) => [r.id, r.status]), [[original.id, 'delivered']]);
      assert.equal(tracker.waitingForParent(parent).length, 0);
    } else {
      await q.saveQueue(qRoom, { action: 'start', id, expectedBody: body, forceResend: true, sendBack: true });
      const [wait] = tracker.waitingForParent(parent);
      assert.ok(wait);
      assert.notEqual(wait.id, original.id);
      assert.equal(tracker.onBoardClosed(child, { dir: child.board.dir, ref: childRef }), true);
      assert.deepEqual(parent.state.transcript.map((m) => m.returnId), [original.id, wait.id]);
    }
    assert.equal(sends, 1);
  });
}

test('queue parses, serializes, adds and edits send-back: true, and scheduled start follows approved send-back', async (t) => {
  const { root, stateDir } = makeGitRoom(t);
  const room = { root, queueStateFile: join(stateDir, 'queue.json') };

  const md = serializeQueuedBoardMarkdown({
    kind: 'sprint',
    title: 'Child task',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Do the child task.',
  });
  assert.match(md, /^send-back: true$/m);
  const parsed = parseQueuedBoardMarkdown(md, { id: 'child.md' });
  assert.equal(parsed.sendBack, true);

  const calls = [];
  const q = createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      async startQueuedBoard(_room, opts) {
        calls.push({ scheduled: opts.scheduled, sendBack: opts.sendBack });
        return { boardRef: 'discussions/2026-12-31-child', url: '/r/test/child' };
      },
    },
  });

  const added = await q.saveQueue(room, {
    action: 'add',
    kind: 'sprint',
    title: 'Child task',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Do the child task.',
  });
  assert.equal(added.queuedBoards[0].sendBack, true);

  await q.saveQueue(room, {
    action: 'edit',
    id: added.id,
    kind: 'sprint',
    title: 'Child task',
    from: 'discussions/2026-12-31-parent',
    sendBack: false,
    body: 'Do the child task.',
  });
  assert.equal(q.listQueuedBoards(room)[0].sendBack, false);

  // Scheduled start follows approved send-back: true (and rejects when send-back changed since approval).
  await q.saveQueue(room, {
    action: 'edit',
    id: added.id,
    kind: 'sprint',
    title: 'Child task',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Do the child task.',
  });
  await assert.rejects(
    () => q.startQueuedBoard(room, added.id, 'Do the child task.', {
      scheduled: true,
      expectedApproved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-31-parent', body: 'Do the child task.', sendBack: false },
    }),
    (err) => err?.payload?.changed === true,
  );
  await q.startQueuedBoard(room, added.id, 'Do the child task.', {
    scheduled: true,
    expectedApproved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-31-parent', body: 'Do the child task.', sendBack: true },
  });
  assert.deepEqual(calls.at(-1), { scheduled: true, sendBack: true });
});

test('Start box ticked vs unticked: User choice at Start wins, and concluded sprint delivers closing statement pointer', async (t) => {
  const { root, stateDir } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent Sprint' });
  h.boards.captureRound(parentCtx);

  const room = { root, queueStateFile: join(stateDir, 'queue.json') };
  const q = createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      startQueuedBoard: (_room, req) => h.boards.startQueueBoard(parentCtx, {
        ...req,
        sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
      }),
    },
  });

  // File has send-back: true, but User unticks at Start -> no return record created.
  const unticked = await q.saveQueue(room, {
    action: 'add',
    kind: 'sprint',
    title: 'Unticked child',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Unticked body',
  });
  await q.saveQueue(room, { action: 'start', id: unticked.id, expectedBody: 'Unticked body', sendBack: false });
  assert.equal(h.boards.readBoardReturns(root).length, 0);
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 0);

  // File has send-back: false, but User ticks at Start -> return record created.
  const ticked = await q.saveQueue(room, {
    action: 'add',
    kind: 'sprint',
    title: 'Ticked child',
    from: 'discussions/2026-12-31-parent',
    sendBack: false,
    body: 'Ticked body',
  });
  const started = await q.saveQueue(room, { action: 'start', id: ticked.id, expectedBody: 'Ticked body', sendBack: true });
  const childName = started.boardRef.replace(/^discussions\//, '');
  const waiting = h.boards.waitingForParent(parentCtx, []);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].childTitle, 'Ticked child');

  // Close child with no worker commits -> concluded + closing-statement.md pointer delivered to open parent.
  const closed = await h.boards.closeNamedBoard(parentCtx, childName);
  assert.equal(closed, true);
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 0);

  const delivered = parentCtx.state.transcript.filter((m) => m.speaker === 'agent-room');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /Ticked child/);
  assert.match(delivered[0].text, /concluded/);
  assert.match(delivered[0].text, /closing-statement\.md/);
  assert.match(readFileSync(parentCtx.logPath, 'utf8'), /Ticked child/);
});

test('merge outcomes: partial merge sends nothing; full merge whose push/Close fails still sends once; merge followed by close sends once', async (t) => {
  const { root, git } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const childName = '2026-12-31-child';
  const childDir = makeBoardDir(root, `discussions/${childName}`);
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  const childCtx = h.makeCtx({ dir: childDir, name: childName, title: 'Child Sprint' });
  h.boards.captureRound(parentCtx);

  // Register waiting return for child -> parent.
  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Sprint', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `discussions/${childName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 1);

  let activeLock = null;
  const lanes = createLaneActions({
    boards: {
      ...h.boards.laneActionsBoards,
      closeBoard: async () => { throw new Error('Simulated Close failure after merge'); },
    },
    workshop: {
      lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
      roomRoot: () => root,
      leftovers: async () => false,
      boardTasks: () => [],
      otherTasks: () => ({ running: [], queued: [] }),
      isBoardClosing: () => false,
      currentCloseLock: () => activeLock,
      acquireCloseLock: (_h, label) => {
        if (activeLock) return { ok: false, holder: activeLock };
        activeLock = label;
        return { ok: true, release() { if (activeLock === label) activeLock = null; } };
      },
      notify: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      workNote: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      clearWorkReady: () => {},
      announceMergedIfFinished: () => {},
      clearLaneHold: () => {},
      setWorkerDirPath: () => {},
      beginRefresh: () => ({ isCurrent: () => true, handles: () => [childCtx] }),
      broadcastWorkerInfo: () => {},
      applyWorkerInfoUpdates: () => {},
    },
  });

  // Create worker worktree and a commit + Tested: record.
  const place = await workerPlace(root, childName);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'feature.txt'), 'v1\n');
  git(place.path, 'add', 'feature.txt');
  git(place.path, 'commit', '-q', '-m', `[${childName}] add feature`);
  const commit1 = git(place.path, 'rev-parse', 'HEAD');
  const mainHead = git(root, 'rev-parse', 'HEAD');
  await lanes.recordTested(childCtx, place, `Tested: ${commit1} with main ${mainHead}: tests passed`, childName, childName);

  // 1. Partial merge: new commit lands on branch during _beforeMerge -> sends NOTHING!
  const partialRes = await lanes.mergeLane(childCtx, childName, null, {
    skipSnapshot: true,
    expectedBranchHead: commit1,
    _beforeMerge: async (p) => {
      writeFileSync(join(p.path, 'extra.txt'), 'v2\n');
      git(p.path, 'add', 'extra.txt');
      git(p.path, 'commit', '-q', '-m', `[${childName}] extra commit`);
    },
  });
  assert.equal(partialRes.partial, true);
  assert.equal(parentCtx.state.transcript.length, 0, 'partial merge must not deliver');
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 1, 'record stays waiting after partial merge');

  // 2. Full merge (Merge and Close) where Close fails after merge -> STILL sends merged result once!
  const commit2 = git(place.path, 'rev-parse', 'HEAD');
  const newMainHead = git(root, 'rev-parse', 'HEAD');
  // Merge main into worker branch so it's caught up, then record Tested:.
  git(place.path, 'merge', '--no-edit', 'main');
  const commit3 = git(place.path, 'rev-parse', 'HEAD');
  await lanes.recordTested(childCtx, place, `Tested: ${commit3} with main ${newMainHead}: tests passed`, childName, childName);
  assert.notEqual(commit2, commit3);

  await assert.rejects(
    () => lanes.closeAndMerge(childCtx, childName, null, { skipSnapshot: true, push: false }),
    /Simulated Close failure after merge/,
  );
  const delivered = parentCtx.state.transcript.filter((m) => m.speaker === 'agent-room');
  assert.equal(delivered.length, 1, 'full merge sends result even when subsequent Close fails');
  assert.match(delivered[0].text, /merged into `main` as `[0-9a-f]{7}`/);

  // 3. Subsequent ordinary Close sends NOTHING (merge followed by close sends one result).
  const closed = await h.boards.closeNamedBoard(childCtx, childName);
  assert.equal(closed, true);
  assert.equal(parentCtx.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
});

test('discard and workbench closed with pending work both report closed without merging', async (t) => {
  const { root, git } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const discardName = '2026-12-31-discard-child';
  const discardDir = makeBoardDir(root, `discussions/${discardName}`);
  const wbName = '2026-12-31-wb-child';
  const wbDir = makeBoardDir(root, `discussions/${wbName}`, { workbench: true, transcript: false });

  const h = makeHarness(root, {
    pendingWorkFn: async (_c, name) => (name === wbName ? { branch: `worker/${wbName}`, ahead: 2, dirty: false, path: '/tmp/wt' } : null),
  });
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  h.makeCtx({ dir: discardDir, name: discardName, title: 'Discard Child' });
  h.makeCtx({ dir: wbDir, name: wbName, title: 'WB Child', workbench: true });

  // Register both children at once (tests multiple children waiting simultaneously).
  for (const [ref, kind, title] of [
    [`discussions/${discardName}`, 'sprint', 'Discard Child'],
    [`discussions/${wbName}`, 'workbench', 'WB Child'],
  ]) {
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind, title, from: 'discussions/2026-12-31-parent', body: 'go' },
      pendingBoardRef: ref,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
  }
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 2);

  // Close and Discard via lanes.closeAndDiscard (removes branch before calling closeBoard with discarded: true).
  let activeLock = null;
  const lanes = createLaneActions({
    boards: h.boards.laneActionsBoards,
    workshop: {
      lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
      roomRoot: () => root,
      leftovers: async () => false,
      boardTasks: () => [],
      otherTasks: () => ({ running: [], queued: [] }),
      isBoardClosing: () => false,
      currentCloseLock: () => activeLock,
      acquireCloseLock: (_h, label) => {
        if (activeLock) return { ok: false, holder: activeLock };
        activeLock = label;
        return { ok: true, release() { if (activeLock === label) activeLock = null; } };
      },
      notify: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      workNote: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      clearLaneHold: () => {},
      setWorkerDirPath: () => {},
      beginRefresh: () => ({ isCurrent: () => true, handles: () => [parentCtx] }),
      broadcastWorkerInfo: () => {},
      applyWorkerInfoUpdates: () => {},
    },
  });
  const place = await workerPlace(root, discardName);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'throwaway.txt'), 'bye\n');
  git(place.path, 'add', 'throwaway.txt');
  git(place.path, 'commit', '-q', '-m', `[${discardName}] throwaway`);
  const preview = await lanes.discardPreview(parentCtx, discardName);
  await lanes.closeAndDiscard(parentCtx, discardName, preview.preview.snapshot);

  assert.equal(parentCtx.state.transcript.length, 1);
  assert.match(parentCtx.state.transcript[0].text, /Discard Child/);
  assert.match(parentCtx.state.transcript[0].text, /closed without merging \(worker work discarded\)/);

  // Ordinary Close on workbench with pending work -> closed without merging.
  await h.boards.closeNamedBoard(parentCtx, wbName);
  assert.equal(parentCtx.state.transcript.length, 2);
  assert.match(parentCtx.state.transcript[1].text, /WB Child/);
  assert.match(parentCtx.state.transcript[1].text, /closed without merging \(unmerged worker work left on branch\)/);
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 0);
});

test('both brainstorm Close paths deliver latest summary/transcripts, while switching boards sends nothing', async (t) => {
  const { root } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');

  // Path 1: multi-context brainstorm Close (closeContext).
  const bs1Name = '2026-12-31-idea-multi';
  const bs1Dir = makeBoardDir(root, `brainstorms/${bs1Name}`);
  const h1 = makeHarness(root, { multi: true });
  const parent1 = h1.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  const bs1 = h1.makeCtx({ dir: bs1Dir, name: bs1Name, title: 'Idea Multi', brainstorm: true });
  bs1.state.transcript.push({ speaker: 'Summary', text: 'Key findings from multi.', outcome: 'agreed', by: 'Claude' });

  await h1.boards.startQueueBoard(parent1, {
    queuedBoard: { kind: 'brainstorm', title: 'Idea Multi', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `brainstorms/${bs1Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });

  // Switching boards (newSprint on bs1 / goto) must NOT send anything.
  h1.boards.goto(bs1, parent1);
  assert.equal(parent1.state.transcript.length, 0);

  await h1.boards.closeBoard(bs1);
  assert.equal(parent1.state.transcript.length, 1);
  assert.match(parent1.state.transcript[0].text, /Idea Multi/);
  assert.match(parent1.state.transcript[0].text, /Key findings from multi/);
  assert.match(parent1.state.transcript[0].text, /transcripts\//);

  // Path 2: single-context brainstorm Close (endSession + switchTo(null)).
  const bs2Name = '2026-12-31-idea-single';
  const bs2Dir = makeBoardDir(root, `brainstorms/${bs2Name}`);
  const h2 = makeHarness(root, { multi: false });
  const bs2 = h2.makeCtx({ dir: bs2Dir, name: bs2Name, title: 'Idea Single', brainstorm: true });
  await h2.boards.startQueueBoard(bs2, {
    queuedBoard: { kind: 'brainstorm', title: 'Idea Single', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `brainstorms/${bs2Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });

  // Switching boards via newSprint ends session without calling closeBoard -> must send nothing!
  await h2.boards.newSprint(bs2);
  assert.equal(h2.boards.readBoardReturns(root).filter((r) => r.status === 'waiting').length, 1);

  // Reopen bs2 and explicitly Close it -> single-context close path delivers (pending since parent is paused).
  await h2.boards.resumeBoard(bs2, `brainstorms/${bs2Name}`);
  await h2.boards.closeBoard(bs2);
  const recs = h2.boards.readBoardReturns(root).filter((r) => r.child.name === bs2Name);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].status, 'pending-delivery');
  assert.match(recs[0].result.pointer, /transcripts\//);
});

test('parent busy queues without skipping seen or pausing auto dev; paused/closed/workbench parents and Restart before & after delivery', async (t) => {
  const { root } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const child1Name = '2026-12-31-child-busy';
  const child1Dir = makeBoardDir(root, `discussions/${child1Name}`);
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  h.makeCtx({ dir: child1Dir, name: child1Name, title: 'Child Busy' });
  h.boards.captureRound(parentCtx);

  // Parent is busy with auto dev running.
  parentCtx.busy = true;
  parentCtx.autoDev = { status: 'running', cycle: 1, max: 5, reason: null, waiting: false };
  parentCtx.state.seen.set('Claude', 0);

  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Busy', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `discussions/${child1Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h.boards.closeNamedBoard(parentCtx, child1Name);

  // Not appended yet while busy; auto dev still running; sentinel queued.
  assert.equal(parentCtx.state.transcript.length, 0);
  assert.equal(parentCtx.autoDev.status, 'running');
  assert.deepEqual(h.queuedLines.get(parentCtx), [h.boards.BOARD_RETURN_DELIVER]);

  // Turn finishes, updates seen to current transcript length (0), then sentinel runs.
  parentCtx.state.seen.set('Claude', parentCtx.state.transcript.length);
  parentCtx.busy = false;
  h.boards.deliverQueuedReturn(parentCtx);
  assert.equal(parentCtx.state.transcript.length, 1);
  assert.equal(parentCtx.state.seen.get('Claude'), 0, 'seen must stay before the delivered return message');
  assert.equal(parentCtx.autoDev.status, 'running');

  // Restart AFTER delivery: fresh harness resumes parent -> never delivered twice!
  const hAfter = makeHarness(root);
  const parentResumed = hAfter.makeCtx({});
  await hAfter.boards.resumeBoard(parentResumed, '2026-12-31-parent');
  assert.equal(parentResumed.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);

  // Parent PAUSED + Restart BEFORE delivery: child finishes while parent is not open.
  const child2Name = '2026-12-31-child-paused';
  const child2Dir = makeBoardDir(root, `discussions/${child2Name}`);
  const hPaused = makeHarness(root);
  const otherCtx = hPaused.makeCtx({ dir: child2Dir, name: child2Name, title: 'Child Paused' });
  await hPaused.boards.startQueueBoard(otherCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Paused', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `discussions/${child2Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hPaused.boards.closeNamedBoard(otherCtx, child2Name);
  assert.equal(hPaused.boards.readBoardReturns(root).filter((r) => r.status === 'pending-delivery').length, 1);

  // Simulate Restart before delivery: fresh harness resumes paused parent -> delivered once!
  const hRestart = makeHarness(root);
  const resumedAfterRestart = hRestart.makeCtx({});
  await hRestart.boards.resumeBoard(resumedAfterRestart, '2026-12-31-parent');
  assert.equal(resumedAfterRestart.state.transcript.filter((m) => m.speaker === 'agent-room').length, 2);
  assert.equal(hRestart.boards.readBoardReturns(root).filter((r) => r.status === 'pending-delivery').length, 0);

  // Parent CLOSED: room notice shown immediately, not reopened, delivered on Resume.
  const closedParentName = '2026-12-31-closed-parent';
  const closedParentDir = makeBoardDir(root, `discussions/${closedParentName}`);
  checkpointsStore.setClosed(root, closedParentName, true);
  const child3Name = '2026-12-31-child-closed';
  const child3Dir = makeBoardDir(root, `discussions/${child3Name}`);
  const hClosed = makeHarness(root);
  const child3Ctx = hClosed.makeCtx({ dir: child3Dir, name: child3Name, title: 'Child For Closed' });
  await hClosed.boards.startQueueBoard(child3Ctx, {
    queuedBoard: { kind: 'sprint', title: 'Child For Closed', from: `discussions/${closedParentName}`, body: 'go' },
    pendingBoardRef: `discussions/${child3Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hClosed.boards.closeNamedBoard(child3Ctx, child3Name);
  assert.equal(checkpointsStore.closedBoards(root).includes(closedParentName), true, 'closed parent must not be reopened');
  assert.ok(hClosed.notes.some((n) => /Result from Child For Closed arrived for closed board/.test(n.text)), 'room notice shown');

  const resumedClosed = hClosed.makeCtx({});
  await hClosed.boards.resumeBoard(resumedClosed, closedParentName);
  assert.equal(resumedClosed.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.match(resumedClosed.state.transcript[0].text, /Child For Closed/);

  // Parent WORKBENCH: delivered to Worker tab.
  const wbParentName = '2026-12-31-wb-parent';
  const wbParentDir = makeBoardDir(root, `discussions/${wbParentName}`, { workbench: true, transcript: false });
  const child4Name = '2026-12-31-child-for-wb';
  const child4Dir = makeBoardDir(root, `discussions/${child4Name}`);
  const hWb = makeHarness(root);
  const wbParentCtx = hWb.makeCtx({ dir: wbParentDir, name: wbParentName, title: 'WB Parent', workbench: true });
  hWb.makeCtx({ dir: child4Dir, name: child4Name, title: 'Child For WB' });
  await hWb.boards.startQueueBoard(wbParentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child For WB', from: `discussions/${wbParentName}`, body: 'go' },
    pendingBoardRef: `discussions/${child4Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hWb.boards.closeNamedBoard(wbParentCtx, child4Name);
  assert.equal(hWb.workerLog.length, 1);
  assert.equal(hWb.workerLog[0].speaker, 'agent-room');
  assert.match(hWb.workerLog[0].text, /Child For WB/);
});

test('cancel drops only the return, missing/deleted child ends the wait, and send failure does not fail Close', async (t) => {
  const { root } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const child1Name = '2026-12-31-child-cancel';
  const child1Dir = makeBoardDir(root, `discussions/${child1Name}`);
  const child2Name = '2026-12-31-child-missing';
  const child2Dir = makeBoardDir(root, `discussions/${child2Name}`);
  const child3Name = '2026-12-31-child-fail-send';
  const child3Dir = makeBoardDir(root, `discussions/${child3Name}`);

  let failParentLog = false;
  const h = makeHarness(root, { failLogOn: (c) => failParentLog && c.board?.name === '2026-12-31-parent' });
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  h.makeCtx({ dir: child1Dir, name: child1Name, title: 'Cancel Child' });
  h.makeCtx({ dir: child2Dir, name: child2Name, title: 'Missing Child' });
  h.makeCtx({ dir: child3Dir, name: child3Name, title: 'Fail Send Child' });

  for (const [name, title] of [[child1Name, 'Cancel Child'], [child2Name, 'Missing Child'], [child3Name, 'Fail Send Child']]) {
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind: 'sprint', title, from: 'discussions/2026-12-31-parent', body: 'go' },
      pendingBoardRef: `discussions/${name}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
  }
  const waiting = h.boards.waitingForParent(parentCtx, []);
  assert.equal(waiting.length, 3);

  // Cancel drops only the return, not the child folder.
  const cancelTarget = waiting.find((w) => w.childTitle === 'Cancel Child');
  assert.equal(h.boards.cancelBoardReturn(parentCtx, cancelTarget.id), true);
  assert.equal(existsSync(child1Dir), true, 'child board still exists after Cancel');
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 2);

  // Deleting/removing child2 folder ends the wait and notifies.
  rmSync(child2Dir, { recursive: true, force: true });
  const afterMissing = h.boards.waitingForParent(parentCtx, []);
  assert.equal(afterMissing.length, 1);
  assert.ok(h.notes.some((n) => /Stopped waiting for Missing Child/.test(n.text)));

  // Failure to send must not fail Close, reports error, and keeps record for retry.
  failParentLog = true;
  const closed = await h.boards.closeNamedBoard(parentCtx, child3Name);
  assert.equal(closed, true, 'Close still succeeds when sending result fails');
  assert.ok(h.notes.some((n) => n.error && /Could not deliver result from Fail Send Child/.test(n.text)));
  const pendingRecs = h.boards.readBoardReturns(root).filter((r) => r.status === 'pending-delivery');
  assert.equal(pendingRecs.length, 1, 'record kept as pending-delivery for retry');

  // Retry succeeds once log works again.
  failParentLog = false;
  assert.equal(h.boards.deliverPendingReturns(parentCtx), 1);
  assert.equal(h.boards.readBoardReturns(root).filter((r) => r.status === 'pending-delivery').length, 0);
});

test('return record survives archiving/moving and converting a brainstorm child', async (t) => {
  const { root } = makeGitRoom(t);
  const parentDir = makeBoardDir(root, 'discussions/2026-12-31-parent');
  const childName = '2026-12-31-idea-child';
  const childDir = makeBoardDir(root, `brainstorms/${childName}`);
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: '2026-12-31-parent', title: 'Parent' });
  const childCtx = h.makeCtx({ dir: childDir, name: childName, title: 'Idea Child', brainstorm: true });

  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'brainstorm', title: 'Idea Child', from: 'discussions/2026-12-31-parent', body: 'go' },
    pendingBoardRef: `brainstorms/${childName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  assert.equal(h.boards.waitingForParent(parentCtx, []).length, 1);

  // Convert brainstorm child to sprint (moves to discussions/<name> with .from-brainstorm).
  await h.boards.convertBrainstorm(childCtx, `brainstorms/${childName}`);
  const waitingAfterConvert = h.boards.waitingForParent(parentCtx, []);
  assert.equal(waitingAfterConvert.length, 1);
  assert.equal(waitingAfterConvert[0].childRef, `discussions/${childName}`);

  // Close the converted sprint -> still matches the return record and delivers to parent!
  const closed = await h.boards.closeNamedBoard(parentCtx, childName);
  assert.equal(closed, true);
  assert.equal(parentCtx.state.transcript.length, 1);
  assert.match(parentCtx.state.transcript[0].text, /Idea Child/);
  assert.match(parentCtx.state.transcript[0].text, /concluded/);
  assert.match(parentCtx.state.transcript[0].text, /closing-statement\.md/);
});

test('Case 1: resumed closed parent, session-less brainstorm, and newly opened workbench keep result pending until checkpoint saves; first message delivers to agents and saves once', async (t) => {
  const { root } = makeGitRoom(t);
  const closedParentName = '2026-12-31-closed-p';
  makeBoardDir(root, `discussions/${closedParentName}`);
  checkpointsStore.setClosed(root, closedParentName, true);
  const childName = '2026-12-31-child-c1';
  const childDir = makeBoardDir(root, `discussions/${childName}`);

  const h1 = makeHarness(root);
  const childCtx = h1.makeCtx({ dir: childDir, name: childName, title: 'Child C1' });
  await h1.boards.startQueueBoard(childCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child C1', from: `discussions/${closedParentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h1.boards.closeNamedBoard(childCtx, childName);
  assert.equal(h1.boards.readBoardReturns(root)[0].status, 'pending-delivery');

  // Resume closed parent (no logPath yet): result shown once in memory, still pending-delivery on disk.
  const resumed1 = h1.makeCtx({});
  await h1.boards.resumeBoard(resumed1, closedParentName);
  assert.equal(resumed1.logPath, null);
  assert.equal(resumed1.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.equal(h1.boards.deliverPendingReturns(resumed1), 0, 'not shown a second time in the same open board');
  assert.equal(h1.boards.readBoardReturns(root)[0].status, 'pending-delivery', 'stays pending until checkpoint saved');

  // Restart BEFORE first message: fresh harness resumes the parent and shows the result again!
  const h2 = makeHarness(root);
  const resumed2 = h2.makeCtx({});
  await h2.boards.resumeBoard(resumed2, closedParentName);
  assert.equal(resumed2.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.equal(h2.boards.readBoardReturns(root)[0].status, 'pending-delivery');

  // First message after resume: opens transcript (flushing pendingLog once), agents see the return message, captureRound saves checkpoint and marks delivered!
  const opened = await h2.boards.openBoard(resumed2, 'Let us review the child result.');
  assert.equal(opened, true);
  const unseenForClaude = resumed2.state.transcript.slice(resumed2.state.seen.get('Claude') ?? 0);
  assert.equal(unseenForClaude.length, 1);
  assert.equal(unseenForClaude[0].speaker, 'agent-room');
  assert.match(unseenForClaude[0].text, /Child C1/);
  resumed2.state.transcript.push({ speaker: 'User', text: 'Let us review the child result.' });
  resumed2.state.seen.set('Claude', resumed2.state.transcript.length);
  resumed2.sessions.set('Claude', { id: 'c-new', started: true });
  resumed2.sessions.set('Codex', { threadId: 'x-new' });
  resumed2.sessions.set('worker:Worker', { id: 'w-new', started: true });
  h2.boards.captureRound(resumed2);

  // Transcript file has the result exactly once, and record is now delivered.
  const transcriptText = readFileSync(resumed2.logPath, 'utf8');
  assert.equal((transcriptText.match(/Child C1/g) ?? []).length, 1);
  assert.equal(h2.boards.readBoardReturns(root)[0].status, 'delivered');

  // Restart AFTER first message: restored checkpoint has the result exactly once, not duplicated.
  const h3 = makeHarness(root);
  const resumed3 = h3.makeCtx({});
  await h3.boards.resumeBoard(resumed3, closedParentName);
  assert.equal(resumed3.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);

  // Session-less brainstorm resume: stays pending across Restart until checkpoint saves.
  const bsParentName = '2026-12-31-bs-parent';
  makeBoardDir(root, `brainstorms/${bsParentName}`);
  const childBsName = '2026-12-31-child-for-bs';
  const childBsDir = makeBoardDir(root, `discussions/${childBsName}`);
  const hBs = makeHarness(root);
  const childBsCtx = hBs.makeCtx({ dir: childBsDir, name: childBsName, title: 'Child For BS' });
  await hBs.boards.startQueueBoard(childBsCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child For BS', from: `brainstorms/${bsParentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childBsName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hBs.boards.closeNamedBoard(childBsCtx, childBsName);
  const bsResumed = hBs.makeCtx({});
  await hBs.boards.resumeBoard(bsResumed, `brainstorms/${bsParentName}`);
  assert.equal(bsResumed.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.equal(hBs.boards.readBoardReturns(root).find((r) => r.child.name === childBsName).status, 'pending-delivery');

  // Newly opened workbench without a checkpoint yet: stays pending until checkpoint saves, survives Restart.
  const wbParentName = '2026-12-31-new-wb';
  const wbParentDir = makeBoardDir(root, `discussions/${wbParentName}`, { workbench: true, transcript: false });
  const childWbName = '2026-12-31-child-for-newwb';
  const childWbDir = makeBoardDir(root, `discussions/${childWbName}`);
  const hWb = makeHarness(root);
  const wbCtx = hWb.makeCtx({ dir: wbParentDir, name: wbParentName, title: 'New WB', workbench: true });
  hWb.makeCtx({ dir: childWbDir, name: childWbName, title: 'Child For New WB' });
  await hWb.boards.startQueueBoard(wbCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child For New WB', from: `discussions/${wbParentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childWbName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hWb.boards.closeNamedBoard(wbCtx, childWbName);
  assert.equal(hWb.workerLog.filter((m) => /Child For New WB/.test(m.text)).length, 1);
  assert.equal(hWb.boards.readBoardReturns(root).find((r) => r.child.name === childWbName).status, 'pending-delivery');

  // Restart before workbench checkpoint exists -> Resume shows it again.
  const hWbAfter = makeHarness(root);
  const wbResumed = hWbAfter.makeCtx({});
  await hWbAfter.boards.resumeBoard(wbResumed, wbParentName);
  assert.equal(hWbAfter.workerLog.filter((m) => /Child For New WB/.test(m.text)).length, 1);
});

test('Case 2: Start fresh on paused/closed sprint and brainstorm delivers pending result and keeps it pending until checkpoint saves', async (t) => {
  const { root } = makeGitRoom(t);
  const sprintParent = '2026-12-31-fresh-sprint';
  makeBoardDir(root, `discussions/${sprintParent}`);
  const child1 = '2026-12-31-child-fresh-1';
  const child1Dir = makeBoardDir(root, `discussions/${child1}`);

  const bsParent = '2026-12-31-fresh-bs';
  makeBoardDir(root, `brainstorms/${bsParent}`);
  const child2 = '2026-12-31-child-fresh-2';
  const child2Dir = makeBoardDir(root, `discussions/${child2}`);

  const h = makeHarness(root);
  const c1 = h.makeCtx({ dir: child1Dir, name: child1, title: 'Child Fresh 1' });
  const c2 = h.makeCtx({ dir: child2Dir, name: child2, title: 'Child Fresh 2' });
  await h.boards.startQueueBoard(c1, {
    queuedBoard: { kind: 'sprint', title: 'Child Fresh 1', from: `discussions/${sprintParent}`, body: 'go' },
    pendingBoardRef: `discussions/${child1}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h.boards.startQueueBoard(c2, {
    queuedBoard: { kind: 'sprint', title: 'Child Fresh 2', from: `brainstorms/${bsParent}`, body: 'go' },
    pendingBoardRef: `discussions/${child2}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h.boards.closeNamedBoard(c1, child1);
  await h.boards.closeNamedBoard(c2, child2);

  // Start fresh on paused sprint parent delivers result and keeps it pending until checkpoint saves.
  const freshSprintCtx = h.makeCtx({});
  await h.boards.startFresh(freshSprintCtx, sprintParent);
  assert.equal(freshSprintCtx.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.match(freshSprintCtx.state.transcript[0].text, /Child Fresh 1/);
  assert.equal(h.boards.readBoardReturns(root).find((r) => r.child.name === child1).status, 'pending-delivery');

  // Start fresh on brainstorm parent delivers result and keeps it pending until checkpoint saves.
  const freshBsCtx = h.makeCtx({});
  await h.boards.startFresh(freshBsCtx, `brainstorms/${bsParent}`);
  assert.equal(freshBsCtx.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.match(freshBsCtx.state.transcript[0].text, /Child Fresh 2/);
  assert.equal(h.boards.readBoardReturns(root).find((r) => r.child.name === child2).status, 'pending-delivery');
});

test('Case 3: result arriving while parent is closing is held as closed, and delivered if Close is cancelled or fails', async (t) => {
  const { root } = makeGitRoom(t);
  const parentName = '2026-12-31-closing-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const child1 = '2026-12-31-child-while-closing';
  const child1Dir = makeBoardDir(root, `discussions/${child1}`);
  const child2 = '2026-12-31-child-while-busy-closing';
  const child2Dir = makeBoardDir(root, `discussions/${child2}`);

  let failParentClose = false;
  let releaseClosingStatement = null;
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Closing Parent' });
  h.boards.captureRound(parentCtx);
  parentCtx.closingStatement = () => new Promise((resolve, reject) => {
    releaseClosingStatement = () => (failParentClose ? reject(new Error('closing failed')) : resolve('# Closed\n'));
  });
  h.makeCtx({ dir: child1Dir, name: child1, title: 'Child While Closing' });
  h.makeCtx({ dir: child2Dir, name: child2, title: 'Child Busy Closing' });

  for (const [name, title] of [[child1, 'Child While Closing'], [child2, 'Child Busy Closing']]) {
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind: 'sprint', title, from: `discussions/${parentName}`, body: 'go' },
      pendingBoardRef: `discussions/${name}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
  }

  // Queue child2 behind a busy turn first, then start closing parent before the queued sentinel runs.
  parentCtx.busy = true;
  await h.boards.closeNamedBoard(parentCtx, child2);
  assert.deepEqual(h.queuedLines.get(parentCtx), [h.boards.BOARD_RETURN_DELIVER]);
  parentCtx.busy = false;

  // Start closing parent (pauses inside closingStatement).
  failParentClose = true;
  const closePromise = h.boards.closeNamedBoard(parentCtx, parentName);
  await new Promise((r) => setTimeout(r, 20));

  // Immediate delivery for child1 while parent is closing -> held as pending-delivery + room notice!
  await h.boards.closeNamedBoard(parentCtx, child1);
  assert.equal(parentCtx.state.transcript.length, 0, 'must not append to closing parent');
  assert.ok(h.notes.some((n) => /Result from Child While Closing arrived for closed board/.test(n.text)));

  // Busy-queued delivery for child2 while parent is closing -> also held as pending-delivery!
  assert.equal(h.boards.deliverQueuedReturn(parentCtx), false);
  assert.equal(parentCtx.state.transcript.length, 0, 'queued return must not append to closing parent');

  // Now fail the parent's Close -> both held results are delivered to the still-open parent!
  releaseClosingStatement();
  const closedOk = await closePromise;
  assert.equal(closedOk, false);
  assert.equal(parentCtx.state.transcript.filter((m) => m.speaker === 'agent-room').length, 2);
  assert.equal(h.boards.readBoardReturns(root).filter((r) => r.status === 'pending-delivery').length, 0);
});

test('Case 4: failed start after board creation remembers the User sendBack choice (ticked or unticked) across reload', async (t) => {
  const { root, stateDir } = makeGitRoom(t);
  const room = { root, queueStateFile: join(stateDir, 'queue.json') };

  const makeQ = (shouldFail) => createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      async startQueuedBoard(_r, { pendingBoardRef, onBoardCreated, onRefused }) {
        const ref = pendingBoardRef || 'discussions/2026-12-31-retry-child';
        if (!pendingBoardRef) onBoardCreated(ref);
        if (shouldFail) {
          onRefused(ref);
          throw new Error('send failed');
        }
        return { boardRef: ref, url: '/r/test/retry' };
      },
    },
  });

  // File has send-back: false, User ticks sendBack: true -> fails -> reload remembers pendingSendBack: true.
  const q1 = makeQ(true);
  const added1 = await q1.saveQueue(room, {
    action: 'add',
    kind: 'sprint',
    title: 'Retry ticked',
    from: 'discussions/2026-12-31-parent',
    sendBack: false,
    body: 'Body 1',
  });
  await assert.rejects(() => q1.saveQueue(room, { action: 'start', id: added1.id, expectedBody: 'Body 1', sendBack: true }), /send failed/);

  const qReloaded = makeQ(true);
  const view1 = qReloaded.listQueuedBoards(room).find((b) => b.id === added1.id);
  assert.equal(view1.sendBack, false);
  assert.equal(view1.pendingSendBack, true);

  // File has send-back: true, User unticks sendBack: false -> fails -> reload remembers pendingSendBack: false.
  const added2 = await qReloaded.saveQueue(room, {
    action: 'add',
    kind: 'sprint',
    title: 'Retry unticked',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Body 2',
  });
  await assert.rejects(() => qReloaded.saveQueue(room, { action: 'start', id: added2.id, expectedBody: 'Body 2', sendBack: false }), /send failed/);

  const qReloaded2 = makeQ(false);
  const view2 = qReloaded2.listQueuedBoards(room).find((b) => b.id === added2.id);
  assert.equal(view2.sendBack, true);
  assert.equal(view2.pendingSendBack, false);
});

test('Step 2: idle parent runs one round with agents receiving result once; two results share one round; auto dev paused stays paused', async (t) => {
  const { root } = makeGitRoom(t);
  const parentName = '2026-12-31-idle-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const child1 = '2026-12-31-child-r1';
  const child1Dir = makeBoardDir(root, `discussions/${child1}`);
  const child2 = '2026-12-31-child-r2';
  const child2Dir = makeBoardDir(root, `discussions/${child2}`);

  const rounds = [];
  const h = makeHarness(root, {
    runRoundFn: async (line, ctx, opts) => {
      const seenBefore = ctx.state.seen.get('Claude') ?? 0;
      const unseen = ctx.state.transcript.slice(seenBefore);
      rounds.push({ line, speaker: opts.speaker, run: opts.run, unseen, hasBeforeLap: typeof opts.beforeLap === 'function' });
      ctx.state.transcript.push({ speaker: opts.speaker, text: line });
      ctx.state.transcript.push({ speaker: 'Claude', text: 'Noted.' });
      ctx.state.seen.set('Claude', ctx.state.transcript.length);
      return { outcome: 'completed' };
    },
  });
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Idle Parent' });
  parentCtx.autoDev = { status: 'paused', cycle: 1, max: 5, reason: 'paused by user', waiting: false };
  h.boards.captureRound(parentCtx);
  h.makeCtx({ dir: child1Dir, name: child1, title: 'Child R1' });
  h.makeCtx({ dir: child2Dir, name: child2, title: 'Child R2' });

  for (const [name, title] of [[child1, 'Child R1'], [child2, 'Child R2']]) {
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind: 'sprint', title, from: `discussions/${parentName}`, body: 'go' },
      pendingBoardRef: `discussions/${name}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
  }

  // Both children finish before the queued round starts -> only ONE sentinel queued, both share ONE round!
  await h.boards.closeNamedBoard(parentCtx, child1);
  await h.boards.closeNamedBoard(parentCtx, child2);
  assert.deepEqual(h.queuedLines.get(parentCtx), [h.boards.BOARD_RETURN_ROUND]);

  const ran = await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(ran, true);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].speaker, 'agent-room');
  assert.equal(rounds[0].run, null);
  assert.match(rounds[0].line, /The result above comes from a board this one was waiting for/);
  assert.equal(rounds[0].unseen.length, 2, 'agents see both returned results once');
  assert.equal(parentCtx.autoDev.status, 'paused', 'paused auto dev stays paused');

  // Records are marked roundStartedAt on disk -> running again does nothing.
  const recs = h.boards.readBoardReturns(root);
  assert.equal(recs.every((r) => !!r.roundStartedAt), true);
  assert.equal(await h.boards.runBoardReturnRound(parentCtx), false);
});

test('Step 2: busy, input waiting, auto dev running, workbench, no enabled agents, closing, and User message before queued round start no round', async (t) => {
  const { root } = makeGitRoom(t);
  let roundCount = 0;
  let pendingInput = false;
  const h = makeHarness(root, {
    hasPendingInput: () => pendingInput,
    runRoundFn: async () => { roundCount++; return { outcome: 'completed' }; },
  });

  // Helper to create parent + child, register return, close child.
  async function runCase(parentName, childName, setupParent) {
    const pDir = makeBoardDir(root, `discussions/${parentName}`);
    const cDir = makeBoardDir(root, `discussions/${childName}`);
    const pCtx = h.makeCtx({ dir: pDir, name: parentName, title: parentName });
    h.boards.captureRound(pCtx);
    h.makeCtx({ dir: cDir, name: childName, title: childName });
    await h.boards.startQueueBoard(pCtx, {
      queuedBoard: { kind: 'sprint', title: childName, from: `discussions/${parentName}`, body: 'go' },
      pendingBoardRef: `discussions/${childName}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
    setupParent(pCtx);
    await h.boards.closeNamedBoard(pCtx, childName);
    return pCtx;
  }

  // 1. Input waiting -> no round queued.
  pendingInput = true;
  const pInput = await runCase('2026-12-31-p-input', '2026-12-31-c-input', () => {});
  assert.equal(h.queuedLines.get(pInput), undefined);
  pendingInput = false;

  // 2. Auto dev running -> no round queued.
  const pAuto = await runCase('2026-12-31-p-auto', '2026-12-31-c-auto', (p) => {
    p.autoDev = { status: 'running', cycle: 1, max: 5, reason: null, waiting: false };
  });
  assert.equal(h.queuedLines.get(pAuto), undefined);

  // 3. No enabled agents -> no round queued.
  const pDisabled = await runCase('2026-12-31-p-disabled', '2026-12-31-c-disabled', (p) => {
    p.state.disabledAgents = ['Claude', 'Codex'];
  });
  assert.equal(h.queuedLines.get(pDisabled), undefined);

  // 4. Busy parent -> only BOARD_RETURN_DELIVER queued, never BOARD_RETURN_ROUND.
  const pBusy = await runCase('2026-12-31-p-busy', '2026-12-31-c-busy', (p) => { p.busy = true; });
  assert.deepEqual(h.queuedLines.get(pBusy), [h.boards.BOARD_RETURN_DELIVER]);
  pBusy.busy = false;
  h.boards.deliverQueuedReturn(pBusy);
  assert.equal(roundCount, 0);

  // 5. User message arrives before queued round runs -> queued round is skipped!
  const pUser = await runCase('2026-12-31-p-user', '2026-12-31-c-user', () => {});
  assert.deepEqual(h.queuedLines.get(pUser), [h.boards.BOARD_RETURN_ROUND]);
  pUser.state.transcript.push({ speaker: 'User', text: 'I am already handling it.' });
  assert.equal(await h.boards.runBoardReturnRound(pUser), false);
  assert.equal(roundCount, 0);

  // 6. Workbench parent -> never queues a round.
  const wbDir = makeBoardDir(root, 'discussions/2026-12-31-p-wb', { workbench: true, transcript: false });
  const cWbDir = makeBoardDir(root, 'discussions/2026-12-31-c-wb');
  const wbCtx = h.makeCtx({ dir: wbDir, name: '2026-12-31-p-wb', title: 'WB', workbench: true });
  h.makeCtx({ dir: cWbDir, name: '2026-12-31-c-wb', title: 'CW' });
  await h.boards.startQueueBoard(wbCtx, {
    queuedBoard: { kind: 'sprint', title: 'CW', from: 'discussions/2026-12-31-p-wb', body: 'go' },
    pendingBoardRef: 'discussions/2026-12-31-c-wb',
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h.boards.closeNamedBoard(wbCtx, '2026-12-31-c-wb');
  assert.equal(h.queuedLines.get(wbCtx), undefined);
  assert.equal(roundCount, 0);
});

test('Step 2: Continue/Restart start no round; checkpoint already containing returnId does not duplicate on Resume', async (t) => {
  const { root } = makeGitRoom(t);
  const parentName = '2026-12-31-crash-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const childName = '2026-12-31-crash-child';
  const childDir = makeBoardDir(root, `discussions/${childName}`);

  let roundCount = 0;
  const h1 = makeHarness(root, { runRoundFn: async () => { roundCount++; return { outcome: 'completed' }; } });
  const parentCtx = h1.makeCtx({ dir: parentDir, name: parentName, title: 'Crash Parent' });
  h1.boards.captureRound(parentCtx);
  h1.makeCtx({ dir: childDir, name: childName, title: 'Crash Child' });

  await h1.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Crash Child', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childName}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h1.boards.closeNamedBoard(parentCtx, childName);
  const rec = h1.boards.readBoardReturns(root)[0];
  assert.equal(parentCtx.state.transcript[0].returnId, rec.id);

  // Simulate crash window: checkpoint already has the message with returnId, but returns.json still says pending-delivery!
  const file = h1.boards.boardReturnsFile(root);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.records[0].status = 'pending-delivery';
  raw.records[0].deliveredAt = null;
  writeFileSync(file, JSON.stringify(raw, null, 2));

  // Fresh harness (Restart) resumes parent -> recognizes returnId in checkpoint, marks delivered, does NOT duplicate or start a round!
  const h2 = makeHarness(root, { runRoundFn: async () => { roundCount++; return { outcome: 'completed' }; } });
  const resumed = h2.makeCtx({});
  await h2.boards.resumeBoard(resumed, parentName);
  assert.equal(resumed.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1, 'never duplicated after crash window');
  assert.equal(h2.boards.readBoardReturns(root)[0].status, 'delivered');
  assert.equal(h2.queuedLines.get(resumed), undefined, 'Continue/Resume starts no round');
  assert.equal(roundCount, 0);
});

test('Step 2: quota guard blocks start below floor and stops early between laps', async (t) => {
  const { root } = makeGitRoom(t);
  const p1Name = '2026-12-31-q-parent-1';
  const p1Dir = makeBoardDir(root, `discussions/${p1Name}`);
  const c1Name = '2026-12-31-q-child-1';
  const c1Dir = makeBoardDir(root, `discussions/${c1Name}`);

  let roundStarts = 0;
  const hLow = makeHarness(root, {
    checkReturnQuota: async () => ({ ok: false, reason: 'claude 5h quota is 12% (below 20% floor)' }),
    runRoundFn: async () => { roundStarts++; return { outcome: 'completed' }; },
  });
  const p1 = hLow.makeCtx({ dir: p1Dir, name: p1Name, title: 'Quota Parent 1' });
  hLow.boards.captureRound(p1);
  hLow.makeCtx({ dir: c1Dir, name: c1Name, title: 'Quota Child 1' });
  await hLow.boards.startQueueBoard(p1, {
    queuedBoard: { kind: 'sprint', title: 'Quota Child 1', from: `discussions/${p1Name}`, body: 'go' },
    pendingBoardRef: `discussions/${c1Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hLow.boards.closeNamedBoard(p1, c1Name);
  assert.equal(await hLow.boards.runBoardReturnRound(p1), false);
  assert.equal(roundStarts, 0, 'no round starts when quota is below floor');
  assert.equal(p1.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1, 'result stays shown');
  assert.ok(hLow.notes.some((n) => n.error && /below 20% floor/.test(n.text)), 'reason reported in parent');

  // Between laps: quota passes before start, then fails on lap 2 via beforeLap.
  const p2Name = '2026-12-31-q-parent-2';
  const p2Dir = makeBoardDir(root, `discussions/${p2Name}`);
  const c2Name = '2026-12-31-q-child-2';
  const c2Dir = makeBoardDir(root, `discussions/${c2Name}`);
  let lap2Reason = null;
  const hLap = makeHarness(root, {
    checkReturnQuota: async () => ({ ok: true }),
    checkReturnLapQuota: async (_c, _providers, lap) => (lap >= 2 ? 'Stopped early: claude 5h quota is 15% (below 20% floor).' : null),
    runRoundFn: async (_line, _ctx, opts) => {
      roundStarts++;
      lap2Reason = await opts.beforeLap(2);
      return { stoppedReason: lap2Reason };
    },
  });
  const p2 = hLap.makeCtx({ dir: p2Dir, name: p2Name, title: 'Quota Parent 2' });
  hLap.boards.captureRound(p2);
  hLap.makeCtx({ dir: c2Dir, name: c2Name, title: 'Quota Child 2' });
  await hLap.boards.startQueueBoard(p2, {
    queuedBoard: { kind: 'sprint', title: 'Quota Child 2', from: `discussions/${p2Name}`, body: 'go' },
    pendingBoardRef: `discussions/${c2Name}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await hLap.boards.closeNamedBoard(p2, c2Name);
  assert.equal(await hLap.boards.runBoardReturnRound(p2), true);
  assert.equal(roundStarts, 1);
  assert.match(lap2Reason, /below 20% floor/);
});

test('Step 3 (real Git): merged child triggers catch-up on idle sprint with unmerged work (waiting for Merge and Merge and Close locks), passes worker reply/Tested/Failed/conflicts to round', async (t) => {
  const { root, git } = makeGitRoom(t);
  const parentName = '2026-12-31-parent-git';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const child1 = '2026-12-31-child-merge';
  const child1Dir = makeBoardDir(root, `discussions/${child1}`);
  const child2 = '2026-12-31-child-mc';
  const child2Dir = makeBoardDir(root, `discussions/${child2}`);

  let activeLock = null;
  let lockWaiters = [];
  const rounds = [];
  const catchUpCalls = [];
  let lanesRef = null;
  let nextReply = null;

  const h = makeHarness(root, {
    waitForCloseLock: async () => {
      while (activeLock) await new Promise((r) => lockWaiters.push(r));
    },
    inspectReturnCatchUp: (c, name) => lanesRef.inspectReturnCatchUp(c, name),
    catchUpWithBranch: (c, name, opts) => lanesRef.catchUpWithBranch(c, name, opts),
    runRoundFn: async (line, ctx, opts) => {
      rounds.push({ line, speaker: opts.speaker, run: opts.run });
      ctx.state.transcript.push({ speaker: opts.speaker, text: line });
      return { outcome: 'completed' };
    },
  });

  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Parent Git' });
  parentCtx.autoDev = { status: 'paused', cycle: 1, max: 5, reason: 'paused', waiting: false };
  h.boards.captureRound(parentCtx);
  const child1Ctx = h.makeCtx({ dir: child1Dir, name: child1, title: 'Child Merge' });
  const child2Ctx = h.makeCtx({ dir: child2Dir, name: child2, title: 'Child MergeAndClose' });

  lanesRef = createLaneActions({
    boards: h.boards.laneActionsBoards,
    workshop: {
      lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
      roomRoot: () => root,
      leftovers: async () => false,
      boardTasks: () => [],
      otherTasks: () => ({ running: [], queued: [] }),
      isBoardClosing: () => false,
      currentCloseLock: () => activeLock,
      acquireCloseLock: (_h, label) => {
        if (activeLock) return { ok: false, holder: activeLock };
        activeLock = label;
        return {
          ok: true,
          release() {
            if (activeLock === label) {
              activeLock = null;
              for (const w of lockWaiters.splice(0)) w();
            }
          },
        };
      },
      queueCatchUp: (_h, text, opts) => {
        catchUpCalls.push({ text, opts });
        const replyObj = nextReply;
        Promise.resolve().then(() => opts.onDone?.(replyObj));
        return undefined;
      },
      notify: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      workNote: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      clearWorkReady: () => {},
      announceMergedIfFinished: () => {},
      clearLaneHold: () => {},
      setWorkerDirPath: () => {},
      beginRefresh: () => ({ isCurrent: () => true, handles: () => [parentCtx] }),
      broadcastWorkerInfo: () => {},
      applyWorkerInfoUpdates: () => {},
    },
  });

  // Give parent its own unmerged commit on worker/<parentName>.
  const parentPlace = await workerPlace(root, parentName);
  await ensureWorktree(parentPlace);
  writeFileSync(join(parentPlace.path, 'parent-work.txt'), 'parent\n');
  git(parentPlace.path, 'add', 'parent-work.txt');
  git(parentPlace.path, 'commit', '-q', '-m', `[${parentName}] parent work`);

  // Child 1: Merge (keeps child open).
  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Merge', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${child1}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  const c1Place = await workerPlace(root, child1);
  await ensureWorktree(c1Place);
  writeFileSync(join(c1Place.path, 'child1.txt'), 'c1\n');
  git(c1Place.path, 'add', 'child1.txt');
  git(c1Place.path, 'commit', '-q', '-m', `[${child1}] c1`);
  const c1Head = git(c1Place.path, 'rev-parse', 'HEAD');
  await lanesRef.recordTested(child1Ctx, c1Place, `Tested: ${c1Head} with main ${git(root, 'rev-parse', 'HEAD')}: tests passed`, child1, child1);

  // Clean catch-up with passing tests.
  nextReply = { error: null, stopped: false, reply: 'Merged main.\nTested: aaaa with main bbbb: tests passed' };
  await lanesRef.mergeLane(child1Ctx, child1, null, { skipSnapshot: true });
  await waitFor(() => (h.queuedLines.get(parentCtx)?.length ?? 0) >= 1);

  assert.equal(catchUpCalls.length, 1);
  assert.equal(catchUpCalls[0].opts.returnCatchUp, true, 'distinguished from auto-merge catch-up');
  assert.ok(h.notes.some((n) => /Catching up .* because of the returned result/.test(n.text)));
  assert.equal(parentCtx.autoDev.status, 'paused', 'paused auto dev stays paused');
  assert.deepEqual(h.queuedLines.get(parentCtx), [h.boards.BOARD_RETURN_ROUND]);

  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 1);
  assert.match(rounds[0].line, /Tested: aaaa with main bbbb: tests passed/);

  // Child 2: Merge and Close (with failing tests + Failed: lines).
  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child MergeAndClose', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${child2}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  const c2Place = await workerPlace(root, child2);
  await ensureWorktree(c2Place);
  writeFileSync(join(c2Place.path, 'child2.txt'), 'c2\n');
  git(c2Place.path, 'add', 'child2.txt');
  git(c2Place.path, 'commit', '-q', '-m', `[${child2}] c2`);
  const c2Head = git(c2Place.path, 'rev-parse', 'HEAD');
  await lanesRef.recordTested(child2Ctx, c2Place, `Tested: ${c2Head} with main ${git(root, 'rev-parse', 'HEAD')}: tests passed`, child2, child2);

  nextReply = { error: null, stopped: false, reply: 'Conflict in foo.mjs.\nFailed: test/foo.test.mjs\nTested: cccc with main dddd: tests failed' };
  await lanesRef.closeAndMerge(child2Ctx, child2, null, { skipSnapshot: true, push: false });
  await waitFor(() => (h.queuedLines.get(parentCtx)?.length ?? 0) >= 2);

  assert.equal(catchUpCalls.length, 2);
  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 2);
  assert.match(rounds[1].line, /Conflict in foo\.mjs/);
  assert.match(rounds[1].line, /Failed: test\/foo\.test\.mjs/);
  assert.match(rounds[1].line, /tests failed/);
});

test('Step 3 (real Git): no catch-up needed, catch-up not possible (dirty worktree), and concluded/closed-without-merging skip catch-up', async (t) => {
  const { root, git } = makeGitRoom(t);
  const parentName = '2026-12-31-parent-cases';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const childNoCatchUp = '2026-12-31-child-no-cu';
  const childNoCatchUpDir = makeBoardDir(root, `discussions/${childNoCatchUp}`);
  const childDirty = '2026-12-31-child-dirty';
  const childDirtyDir = makeBoardDir(root, `discussions/${childDirty}`);
  const childConcluded = '2026-12-31-child-concluded';
  const childConcludedDir = makeBoardDir(root, `discussions/${childConcluded}`);

  let activeLock = null;
  let lockWaiters = [];
  const rounds = [];
  const catchUpCalls = [];
  let lanesRef = null;

  const h = makeHarness(root, {
    waitForCloseLock: async () => { while (activeLock) await new Promise((r) => lockWaiters.push(r)); },
    inspectReturnCatchUp: (c, name) => lanesRef.inspectReturnCatchUp(c, name),
    catchUpWithBranch: (c, name, opts) => lanesRef.catchUpWithBranch(c, name, opts),
    runRoundFn: async (line, ctx, opts) => {
      rounds.push({ line, speaker: opts.speaker });
      ctx.state.transcript.push({ speaker: opts.speaker, text: line });
      return { outcome: 'completed' };
    },
  });
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Parent Cases' });
  h.boards.captureRound(parentCtx);
  const cNoCtx = h.makeCtx({ dir: childNoCatchUpDir, name: childNoCatchUp, title: 'Child No CU' });
  const cDirtyCtx = h.makeCtx({ dir: childDirtyDir, name: childDirty, title: 'Child Dirty' });
  h.makeCtx({ dir: childConcludedDir, name: childConcluded, title: 'Child Concluded' });

  lanesRef = createLaneActions({
    boards: h.boards.laneActionsBoards,
    workshop: {
      lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
      roomRoot: () => root,
      leftovers: async () => false,
      boardTasks: () => [],
      otherTasks: () => ({ running: [], queued: [] }),
      isBoardClosing: () => false,
      currentCloseLock: () => activeLock,
      acquireCloseLock: (_h, label) => {
        if (activeLock) return { ok: false, holder: activeLock };
        activeLock = label;
        return { ok: true, release() { if (activeLock === label) { activeLock = null; for (const w of lockWaiters.splice(0)) w(); } } };
      },
      queueCatchUp: (_h, text, opts) => { catchUpCalls.push({ text, opts }); return undefined; },
      notify: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      workNote: (c, text, error) => h.notes.push({ ctx: c, text, error }),
      clearWorkReady: () => {},
      announceMergedIfFinished: () => {},
      clearLaneHold: () => {},
      setWorkerDirPath: () => {},
      beginRefresh: () => ({ isCurrent: () => true, handles: () => [parentCtx] }),
      broadcastWorkerInfo: () => {},
      applyWorkerInfoUpdates: () => {},
    },
  });

  // 1. Parent has NO unmerged work -> merged child skips catch-up and starts Step 2 round directly.
  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child No CU', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childNoCatchUp}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  const p1 = await workerPlace(root, childNoCatchUp);
  await ensureWorktree(p1);
  writeFileSync(join(p1.path, 'a.txt'), 'a\n');
  git(p1.path, 'add', 'a.txt');
  git(p1.path, 'commit', '-q', '-m', `[${childNoCatchUp}] a`);
  await lanesRef.recordTested(cNoCtx, p1, `Tested: ${git(p1.path, 'rev-parse', 'HEAD')} with main ${git(root, 'rev-parse', 'HEAD')}: tests passed`, childNoCatchUp, childNoCatchUp);
  await lanesRef.mergeLane(cNoCtx, childNoCatchUp, null, { skipSnapshot: true });
  await waitFor(() => (h.queuedLines.get(parentCtx)?.length ?? 0) >= 1);
  assert.equal(catchUpCalls.length, 0);
  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 1);
  assert.doesNotMatch(rounds[0].line, /could not run/);

  // 2. Give parent unmerged work AND uncommitted edits (dirty worktree) -> catch-up needed but NOT possible!
  const parentPlace = await workerPlace(root, parentName);
  await ensureWorktree(parentPlace);
  writeFileSync(join(parentPlace.path, 'p.txt'), 'p\n');
  git(parentPlace.path, 'add', 'p.txt');
  git(parentPlace.path, 'commit', '-q', '-m', `[${parentName}] p`);
  writeFileSync(join(parentPlace.path, 'dirty.txt'), 'uncommitted\n');

  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Dirty', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childDirty}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  const p2 = await workerPlace(root, childDirty);
  await ensureWorktree(p2);
  writeFileSync(join(p2.path, 'b.txt'), 'b\n');
  git(p2.path, 'add', 'b.txt');
  git(p2.path, 'commit', '-q', '-m', `[${childDirty}] b`);
  await lanesRef.recordTested(cDirtyCtx, p2, `Tested: ${git(p2.path, 'rev-parse', 'HEAD')} with main ${git(root, 'rev-parse', 'HEAD')}: tests passed`, childDirty, childDirty);
  await lanesRef.mergeLane(cDirtyCtx, childDirty, null, { skipSnapshot: true });
  await waitFor(() => (h.queuedLines.get(parentCtx)?.length ?? 0) >= 2);
  assert.equal(catchUpCalls.length, 0);
  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 2);
  assert.match(rounds[1].line, /Automatic catch-up with `main` could not run: .*uncommitted edits/);

  // 3. Concluded child (not merged) never triggers catch-up even though parent has unmerged work.
  await h.boards.startQueueBoard(parentCtx, {
    queuedBoard: { kind: 'sprint', title: 'Child Concluded', from: `discussions/${parentName}`, body: 'go' },
    pendingBoardRef: `discussions/${childConcluded}`,
    scheduled: false,
    sendBack: true,
    sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
  });
  await h.boards.closeNamedBoard(parentCtx, childConcluded);
  assert.equal(catchUpCalls.length, 0);
  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 3);
  assert.doesNotMatch(rounds[2].line, /Automatic catch-up/);
});

test('Step 3: two results share catch-up, busy when catch-up ends, agents talked meanwhile, User stopped, Restart during catch-up, and quota guards', async (t) => {
  const { root } = makeGitRoom(t);
  const parentName = '2026-12-31-parent-s3';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);

  let quotaOk = true;
  let quotaCalls = [];
  let pendingOnDone = null;
  let rounds = [];
  let catchUpStarts = 0;

  const h = makeHarness(root, {
    checkReturnQuota: async (_c, providers) => {
      quotaCalls.push(providers);
      return quotaOk ? { ok: true } : { ok: false, reason: 'quota below 20% floor' };
    },
    inspectReturnCatchUp: async () => ({ needsCatchUp: true, canCatchUp: true, reason: null, branch: `worker/${parentName}`, targetBranch: 'main' }),
    catchUpWithBranch: async (_c, _name, opts) => {
      catchUpStarts++;
      pendingOnDone = opts.onDone;
    },
    runRoundFn: async (line, ctx, opts) => {
      rounds.push({ line, speaker: opts.speaker });
      ctx.state.transcript.push({ speaker: opts.speaker, text: line });
      return { outcome: 'completed' };
    },
  });
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Parent S3' });
  h.boards.captureRound(parentCtx);

  async function mergeChild(name, title) {
    const dir = makeBoardDir(root, `discussions/${name}`);
    h.makeCtx({ dir, name, title });
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind: 'sprint', title, from: `discussions/${parentName}`, body: 'go' },
      pendingBoardRef: `discussions/${name}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
    h.boards.laneActionsBoards.onBoardMerged(parentCtx, name, { commit: '1234567', targetBranch: 'main' });
  }

  // 1. Quota below floor before catch-up -> starts neither catch-up nor round (checks worker + agents).
  quotaOk = false;
  await mergeChild('2026-12-31-q-pre', 'Q Pre');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 0);
  assert.equal(rounds.length, 0);
  assert.ok(quotaCalls.at(-1).includes('claude') && quotaCalls.at(-1).includes('codex'));
  assert.ok(h.notes.some((n) => n.error && /Didn't catch up or start a round/.test(n.text)));

  // 2. Two results arriving together share ONE catch-up and ONE round; if agents talked meanwhile and parent is idle again, round STILL starts!
  quotaOk = true;
  await mergeChild('2026-12-31-two-a', 'Two A');
  await mergeChild('2026-12-31-two-b', 'Two B');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 1, 'two results share one catch-up');
  // Simulate agents talking while catch-up is in flight, then parent is idle again.
  parentCtx.state.transcript.push({ speaker: 'User', text: 'Side question' });
  parentCtx.state.transcript.push({ speaker: 'Claude', text: 'Side answer' });
  pendingOnDone({ error: null, stopped: false, reply: 'Catch-up OK\nTested: 111 with main 222: tests passed' });
  await h.boards.runBoardReturnRound(parentCtx);
  assert.equal(rounds.length, 1, 'round still starts because catch-up report is new');
  assert.match(rounds[0].line, /Catch-up OK/);

  // 3. Parent busy when catch-up ends -> report queued to chat without starting a round!
  await mergeChild('2026-12-31-busy-end', 'Busy End');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 2);
  parentCtx.busy = true;
  pendingOnDone({ error: null, stopped: false, reply: 'Busy catch-up report' });
  assert.equal(h.queuedLines.get(parentCtx).at(-1), h.boards.BOARD_RETURN_DELIVER);
  parentCtx.busy = false;
  h.boards.deliverQueuedReturn(parentCtx);
  assert.equal(rounds.length, 1, 'no round started when parent was busy');
  assert.ok(parentCtx.state.transcript.some((m) => /Busy catch-up report/.test(m.text)));

  // 4. Task stopped by the User -> shows stopped message and starts NO round.
  await mergeChild('2026-12-31-stopped', 'Stopped Child');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 3);
  pendingOnDone({ error: 'stopped', stopped: true, reply: 'Left worktree clean.' });
  assert.equal(rounds.length, 1);
  assert.ok(parentCtx.state.transcript.some((m) => /stopped by the User/.test(m.text)));

  // 5. Quota below floor before the round (after catch-up succeeded) -> shows report in chat, starts NO round, says why.
  await mergeChild('2026-12-31-q-round', 'Q Round');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 4);
  quotaOk = false;
  pendingOnDone({ error: null, stopped: false, reply: 'Quota-blocked round report' });
  assert.equal(await h.boards.runBoardReturnRound(parentCtx), false);
  assert.equal(rounds.length, 1);
  assert.ok(parentCtx.state.transcript.some((m) => /Quota-blocked round report/.test(m.text)));
  assert.ok(h.notes.some((n) => n.error && /Didn't start a round/.test(n.text)));

  // 6. Restart during catch-up -> catchUpStartedAt is already persisted, Resume neither resends catch-up nor starts a round.
  quotaOk = true;
  await mergeChild('2026-12-31-restart-cu', 'Restart CU');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(catchUpStarts, 5);
  const rec = h.boards.readBoardReturns(root).find((r) => r.child.name === '2026-12-31-restart-cu');
  assert.ok(rec.catchUpStartedAt, 'catchUpStartedAt saved before catch-up started');
  const hAfter = makeHarness(root, {
    catchUpWithBranch: async () => { catchUpStarts++; },
    runRoundFn: async () => { rounds.push({ line: 'unexpected' }); },
  });
  const resumed = hAfter.makeCtx({});
  await hAfter.boards.resumeBoard(resumed, parentName);
  assert.equal(catchUpStarts, 5, 'Restart does not resend catch-up');
  assert.equal(rounds.length, 1, 'Restart does not start a round');
});

test('Step 4: scheduled and delegated starts with/without send-back, approval drift, old saved appointment, unresolved source, retry, and Restart between launch and result', async (t) => {
  const { root, stateDir } = makeGitRoom(t);
  const parentName = '2026-12-31-sched-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);
  const h = makeHarness(root);
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Sched Parent' });
  h.boards.captureRound(parentCtx);

  const qRoom = { root, queueStateFile: join(stateDir, 'queue.json') };
  const sRoom = { root, scheduleFile: join(stateDir, 'schedule.json') };
  let failSend = false;

  const q = createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      startQueuedBoard: (_r, req) => h.boards.startQueueBoard(parentCtx, {
        ...req,
        sendToBoard: async (_target, _qb, { onAccepted, onRefused }) => {
          if (failSend) { onRefused?.(); throw new Error('transient send failure'); }
          onAccepted?.();
          return {};
        },
      }),
    },
  });

  const sched = createScheduler({
    boardKinds,
    boards: {
      listSchedulableBoards: () => [],
      boardKindOfRef: () => 'sprint',
      inspectResearchBoard: () => ({ exists: true, isResearch: true, busy: false, agents: [] }),
      inspectQueuedBoard: () => ({ agents: [{ name: 'Claude', provider: 'claude', model: '' }] }),
      currentBoard: () => ({ ref: `discussions/${parentName}`, title: 'Sched Parent' }),
      boardStartIdentity: (_room, ref, transcript) => h.boards.boardStartIdentity(parentCtx, ref, transcript),
      fromNamesCurrentBoard: (_r, fromRef) => fromRef === `discussions/${parentName}`,
      resolveSource: (_r, from) => {
        const res = h.boards.resolveSourceBoard(root, from);
        return res.status === 'found' ? { status: 'available', from, ref: res.ref, title: 'Sched Parent', kind: res.kind, url: null, peekRef: res.name } : { status: 'unavailable', from };
      },
      runResearchBoard: async () => ({ status: 'ran' }),
    },
    queue: {
      inspectQueuedBoard: (_r, id) => q.inspectQueuedBoard(qRoom, id),
      startQueuedBoard: (_r, id, body, opts) => q.startQueuedBoard(qRoom, id, body, opts),
    },
    providers: {
      fetchQuota: async () => ({ claude: { fiveHour: 80, weekly: 80, measuredAt: new Date().toISOString() } }),
      checkQuotaFloor: () => ({ ok: true }),
      testPrompt: async () => ({ outcome: 'ok', reply: 'ok' }),
    },
    clock: () => new Date('2026-12-31T12:00:00Z'),
  });

  // 1. Scheduled start WITH send-back: true creates a return record; Restart between launch and result still delivers!
  const q1 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Sched Child True',
    from: `discussions/${parentName}`,
    sendBack: true,
    body: 'Scheduled with return',
  });
  await sched.saveSchedule(sRoom, {
    action: 'scheduleQueue',
    queueId: q1.id,
    title: 'Sched Child True',
    startAt: '2026-12-31T11:00:00Z',
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${parentName}`, body: 'Scheduled with return', sendBack: true },
  });
  await sched.checkSchedule(sRoom);
  const recs1 = h.boards.readBoardReturns(root);
  assert.equal(recs1.length, 1);
  const child1Name = recs1[0].child.name;

  // Simulate Restart between launch and result: fresh harness closes child and delivers to resumed parent!
  const hRestart = makeHarness(root);
  const resumedParent = hRestart.makeCtx({});
  await hRestart.boards.resumeBoard(resumedParent, parentName);
  assert.equal(hRestart.boards.waitingForParent(resumedParent, []).length, 1);
  await hRestart.boards.closeNamedBoard(resumedParent, child1Name);
  assert.equal(resumedParent.state.transcript.filter((m) => m.speaker === 'agent-room').length, 1);
  assert.match(resumedParent.state.transcript[0].text, /2026-12-31-sched-child-true/);

  // 2. Scheduled start WITHOUT send-back creates no return, and old saved appointment without sendBack counts as false.
  const q2 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Old Appt Child',
    from: `discussions/${parentName}`,
    sendBack: false,
    body: 'Old appointment body',
  });
  const rawSched = JSON.parse(readFileSync(sRoom.scheduleFile, 'utf8'));
  rawSched.queued[q2.id] = {
    appointmentId: 'old-1',
    startAt: '2026-12-31T11:00:00Z',
    title: 'Old Appt Child',
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${parentName}`, body: 'Old appointment body' },
    state: 'scheduled',
  };
  writeFileSync(sRoom.scheduleFile, JSON.stringify(rawSched, null, 2));
  assert.equal(sched.getSchedule(sRoom).queued.find((x) => x.id === q2.id).approved.sendBack, false);
  await sched.checkSchedule(sRoom);
  assert.equal(h.boards.readBoardReturns(root).length, 1, 'old appointment with no sendBack creates no return');

  // 3. Changing send-back after approval marks appointment needs-reapproval without launching.
  const q3 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Drift Child',
    from: `discussions/${parentName}`,
    sendBack: false,
    body: 'Drift body',
  });
  await sched.saveSchedule(sRoom, {
    action: 'scheduleQueue',
    queueId: q3.id,
    title: 'Drift Child',
    startAt: '2026-12-31T11:00:00Z',
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${parentName}`, body: 'Drift body', sendBack: false },
  });
  await q.saveQueue(qRoom, {
    action: 'edit',
    id: q3.id,
    kind: 'sprint',
    title: 'Drift Child',
    from: `discussions/${parentName}`,
    sendBack: true,
    body: 'Drift body',
  });
  await sched.checkSchedule(sRoom);
  assert.equal(sched.getSchedule(sRoom).queued.find((x) => x.id === q3.id).state, 'needs-reapproval');

  // 4. Delegated follow-up snapshot includes sendBack: drift between draft and agreement is ignored; matching launches with sendBack and the child starts with no available starts.
  const q4 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Delegated Child',
    from: `discussions/${parentName}`,
    sendBack: true,
    body: 'Delegated body',
  });
  sched.saveSchedule(sRoom, { action: 'agentsMayStartBoards', enabled: true });
  const draftLine = `Schedule: discussions/queue/${q4.id} at now`;
  const snap = sched.nextDraftSnapshot(sRoom, null, draftLine);
  assert.equal(snap.approved.sendBack, true);

  // Flip send-back between draft and agreement -> ignored as changed since draft!
  await q.saveQueue(qRoom, { action: 'edit', id: q4.id, kind: 'sprint', title: 'Delegated Child', from: `discussions/${parentName}`, sendBack: false, body: 'Delegated body' });
  const driftCheck = sched.delegatedScheduleRequest(sRoom, { result: { outcome: 'agreed', text: draftLine }, snapshot: snap, enabledAgents: ['Claude', 'Codex'], participants: ['Claude', 'Codex'] });
  assert.equal(driftCheck.ignored, true);
  assert.equal(driftCheck.reason, 'changed since draft');

  // Restore send-back: true -> accepted, spends one start, and launches with a return.
  await q.saveQueue(qRoom, { action: 'edit', id: q4.id, kind: 'sprint', title: 'Delegated Child', from: `discussions/${parentName}`, sendBack: true, body: 'Delegated body' });
  const okCheck = sched.delegatedScheduleRequest(sRoom, { result: { outcome: 'agreed', text: draftLine }, snapshot: snap, enabledAgents: ['Claude', 'Codex'], participants: ['Claude', 'Codex'], now: new Date('2026-12-31T11:00:00Z') });
  assert.ok(okCheck.request);
  assert.equal(okCheck.request.approved.sendBack, true);
  sched.scheduleDelegatedQueue(sRoom, okCheck.request);
  assert.equal(sched.readBoardStarts(sRoom, `discussions/${parentName}`), 2);
  await sched.checkSchedule(sRoom);
  assert.equal(h.boards.readBoardReturns(root).length, 2);

  // 5. Unresolved source launches without creating a return.
  const q5 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Unresolved Child',
    from: 'discussions/2026-12-31-does-not-exist',
    sendBack: true,
    body: 'Unresolved body',
  });
  await sched.saveSchedule(sRoom, {
    action: 'scheduleQueue',
    queueId: q5.id,
    title: 'Unresolved Child',
    startAt: '2026-12-31T11:00:00Z',
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: 'discussions/2026-12-31-does-not-exist', body: 'Unresolved body', sendBack: true },
  });
  await sched.checkSchedule(sRoom);
  assert.equal(h.boards.readBoardReturns(root).length, 2, 'unresolved source creates no return');

  // 6. Scheduled retry of a board first started by hand: approved value decides and never duplicates!
  const q6 = await q.saveQueue(qRoom, {
    action: 'add',
    kind: 'sprint',
    title: 'Manual Then Sched Retry',
    from: `discussions/${parentName}`,
    sendBack: false,
    body: 'Retry body',
  });
  failSend = true;
  await assert.rejects(() => q.saveQueue(qRoom, { action: 'start', id: q6.id, expectedBody: 'Retry body', sendBack: true }), /transient send failure/);
  assert.equal(h.boards.readBoardReturns(root).length, 3, 'manual attempt created return record');

  // Scheduled retry with approved sendBack: false drops the manual return record!
  failSend = false;
  await sched.saveSchedule(sRoom, {
    action: 'scheduleQueue',
    queueId: q6.id,
    title: 'Manual Then Sched Retry',
    startAt: '2026-12-31T11:00:00Z',
    approved: { kind: 'sprint', researchKind: { deep: false, theoretical: false }, from: `discussions/${parentName}`, body: 'Retry body', sendBack: false },
  });
  await sched.checkSchedule(sRoom);
  assert.equal(h.boards.readBoardReturns(root).length, 2, 'approved sendBack: false dropped manual return');
});

test('Step 4 (ordering gap): both orders of concluded + merged results share one catch-up and one round; User input still takes priority', async (t) => {
  const { root } = makeGitRoom(t);
  const parentName = '2026-12-31-order-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);

  let releaseInspect = null;
  let pendingOnDone = null;
  const rounds = [];
  let catchUpCount = 0;

  // Simulate a real lineQueue with hasPendingExcluding.
  const inputLines = [];
  const fakeInput = {
    get pending() { return inputLines.length; },
    hasPendingExcluding(ignored) { return inputLines.some((l) => l !== ignored); },
  };

  const h = makeHarness(root, {
    inspectReturnCatchUp: () => new Promise((resolve) => {
      releaseInspect = () => resolve({ needsCatchUp: true, canCatchUp: true, reason: null, branch: `worker/${parentName}`, targetBranch: 'main' });
    }),
    catchUpWithBranch: async (_c, _name, opts) => {
      catchUpCount++;
      pendingOnDone = opts.onDone;
    },
    runRoundFn: async (line, ctx, opts) => {
      rounds.push({ line, speaker: opts.speaker });
      ctx.state.transcript.push({ speaker: opts.speaker, text: line });
      return { outcome: 'completed' };
    },
  });
  const parentCtx = h.makeCtx({ dir: parentDir, name: parentName, title: 'Order Parent' });
  parentCtx.input = fakeInput;
  parentCtx.say = (line) => { inputLines.push(line); };
  h.boards.captureRound(parentCtx);

  async function addChild(name, title) {
    const dir = makeBoardDir(root, `discussions/${name}`);
    h.makeCtx({ dir, name, title });
    await h.boards.startQueueBoard(parentCtx, {
      queuedBoard: { kind: 'sprint', title, from: `discussions/${parentName}`, body: 'go' },
      pendingBoardRef: `discussions/${name}`,
      scheduled: false,
      sendBack: true,
      sendToBoard: async (_target, _qb, { onAccepted }) => { onAccepted?.(); return {}; },
    });
  }

  // Order A: concluded arrives FIRST (puts BOARD_RETURN_ROUND in inputLines), then merged arrives BEFORE marker runs!
  await addChild('2026-12-31-ord-a1', 'Ord A1');
  await addChild('2026-12-31-ord-a2', 'Ord A2');
  await h.boards.closeNamedBoard(parentCtx, '2026-12-31-ord-a1');
  assert.deepEqual(inputLines, [h.boards.BOARD_RETURN_ROUND]);

  // Merged child arrives while BOARD_RETURN_ROUND is in inputLines -> MUST NOT be blocked by BOARD_RETURN_ROUND!
  h.boards.laneActionsBoards.onBoardMerged(parentCtx, '2026-12-31-ord-a2', { commit: 'abc1234', targetBranch: 'main' });
  await waitFor(() => !!releaseInspect);

  // Now the already-queued BOARD_RETURN_ROUND marker runs while preparation is STILL in progress -> must hold and preserve both!
  inputLines.shift();
  assert.equal(await h.boards.runBoardReturnRound(parentCtx), false, 'held while merged result is preparing');
  assert.equal(rounds.length, 0);

  // Preparation finishes -> catch-up starts once for BOTH, then one shared round runs after catch-up!
  const doInspectA = releaseInspect;
  releaseInspect = null;
  doInspectA();
  await waitFor(() => catchUpCount === 1);
  pendingOnDone({ error: null, stopped: false, reply: 'Order A catch-up\nTested: 111 with main 222: tests passed' });
  assert.equal(inputLines.shift(), h.boards.BOARD_RETURN_ROUND);
  assert.equal(await h.boards.runBoardReturnRound(parentCtx), true);
  assert.equal(rounds.length, 1);
  assert.match(rounds[0].line, /Order A catch-up/);

  // Order B: merged arrives FIRST (enters preparation), then concluded arrives while preparing -> both share ONE catch-up and ONE round!
  await addChild('2026-12-31-ord-b1', 'Ord B1');
  await addChild('2026-12-31-ord-b2', 'Ord B2');
  h.boards.laneActionsBoards.onBoardMerged(parentCtx, '2026-12-31-ord-b1', { commit: 'def5678', targetBranch: 'main' });
  await waitFor(() => !!releaseInspect);
  await h.boards.closeNamedBoard(parentCtx, '2026-12-31-ord-b2');
  assert.equal(inputLines.length, 0, 'concluded child does not queue a separate round while prep is pending');
  const doInspectB = releaseInspect;
  releaseInspect = null;
  doInspectB();
  await waitFor(() => catchUpCount === 2);
  pendingOnDone({ error: null, stopped: false, reply: 'Order B catch-up\nTested: 333 with main 444: tests passed' });
  assert.equal(inputLines.shift(), h.boards.BOARD_RETURN_ROUND);
  assert.equal(await h.boards.runBoardReturnRound(parentCtx), true);
  assert.equal(rounds.length, 2);
  assert.match(rounds[1].line, /Order B catch-up/);

  // User input in inputLines STILL takes priority and blocks merged preparation!
  await addChild('2026-12-31-ord-user', 'Ord User');
  inputLines.push('User typed something');
  h.boards.laneActionsBoards.onBoardMerged(parentCtx, '2026-12-31-ord-user', { commit: '9999999', targetBranch: 'main' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(releaseInspect, null, 'User input blocks automatic catch-up preparation');
  assert.equal(catchUpCount, 2);
});

test('Step 4 fix: waitingReturns passes through roomView() into reset and room SSE events, and clears after Cancel and delivery', async (t) => {
  const { root, stateDir } = makeGitRoom(t);
  const ui = await import('../src/ui.mjs');
  const parentName = '2026-12-31-live-parent';
  const parentDir = makeBoardDir(root, `discussions/${parentName}`);

  const events = [];
  const client = {
    write(chunk) {
      const m = /^data:\s*(.+)\n\n$/.exec(chunk);
      if (m) events.push(JSON.parse(m[1]));
    },
  };

  const makeUiCtx = (dir, name, title) => {
    const state = { transcript: [], seen: new Map([['A', 0]]) };
    return {
      cwd: root,
      queueStateFile: join(stateDir, 'queue.json'),
      agentSpecs: 'claude:A',
      workerSpec: 'claude:W',
      board: dir ? { name, dir, title, continued: false } : null,
      logPath: dir ? join(dir, 'transcripts', 'session-2026-12-31-1000.md') : null,
      state,
      sessions: new Map([['A', { id: 'a1', started: true }], ['worker:W', { id: 'w1', started: true }]]),
      totals: {},
      closingStatement: async () => '# Closing statement\n\nDone.',
      say() {},
      out: () => {},
      print: () => {},
      screen: { clients: new Set(), transcript: state.transcript, worker: [] },
    };
  };

  const hubRooms = new Map();
  const parentCtx = makeUiCtx(parentDir, parentName, 'Live Parent');
  Object.assign(parentCtx, await ui.load(parentCtx, ''));
  parentCtx.hub = {
    rooms: hubRooms,
    async addRoom(_cwd, opts) {
      const next = makeUiCtx(null, null, null);
      Object.assign(next, await ui.load(next, ''));
      next.hub = parentCtx.hub;
      next.say = (line) => {
        if (next.queueAcceptWaiter?.text === line) {
          const w = next.queueAcceptWaiter;
          next.queueAcceptWaiter = null;
          w.onAccepted?.();
          w.resolve();
        }
      };
      next.screen.say = (line) => next.say(line);
      hubRooms.set(`${root}#${opts?.context ?? hubRooms.size}`, next);
      return { ctx: next };
    },
  };
  hubRooms.set(root, parentCtx);
  parentCtx.screen.clients.add(client);

  // 1. Create a real waiting return via Queue Start (sendBack: true).
  const added1 = await ui.saveQueue(parentCtx, {
    action: 'add',
    kind: 'sprint',
    title: 'Child Cancel UI',
    from: `discussions/${parentName}`,
    sendBack: true,
    body: 'Start child 1',
  });
  await ui.saveQueue(parentCtx, { action: 'start', id: added1.id, expectedBody: 'Start child 1', sendBack: true });

  const reset1 = parentCtx.docs.resetEvent(parentCtx.screen);
  assert.equal(reset1.room.waitingReturns.length, 1);
  assert.equal(reset1.room.waitingReturns[0].childTitle, 'Child Cancel UI');

  const lastRoomEvent1 = events.findLast((e) => e.type === 'room');
  assert.ok(lastRoomEvent1, 'room update event was sent');
  assert.equal(lastRoomEvent1.room.waitingReturns.length, 1);
  assert.equal(lastRoomEvent1.room.waitingReturns[0].childTitle, 'Child Cancel UI');

  // 2. Cancel removes it from both room update and reset event.
  assert.equal(ui.cancelBoardReturn(parentCtx, reset1.room.waitingReturns[0].id), true);
  assert.deepEqual(parentCtx.docs.resetEvent(parentCtx.screen).room.waitingReturns, []);
  const lastRoomAfterCancel = events.findLast((e) => e.type === 'room');
  assert.deepEqual(lastRoomAfterCancel.room.waitingReturns, []);

  // 3. Start a second child, verify it appears, then close it so delivery clears waitingReturns.
  const added2 = await ui.saveQueue(parentCtx, {
    action: 'add',
    kind: 'sprint',
    title: 'Child Deliver UI',
    from: `discussions/${parentName}`,
    sendBack: true,
    body: 'Start child 2',
  });
  const started2 = await ui.saveQueue(parentCtx, { action: 'start', id: added2.id, expectedBody: 'Start child 2', sendBack: true });
  const child2Name = started2.boardRef.replace(/^discussions\//, '');
  assert.equal(parentCtx.docs.resetEvent(parentCtx.screen).room.waitingReturns.length, 1);
  assert.equal(events.findLast((e) => e.type === 'room').room.waitingReturns.length, 1);

  const child2Ctx = [...hubRooms.values()].find((c) => c.board?.name === child2Name);
  assert.ok(child2Ctx);
  child2Ctx.closingStatement = async () => '# Closing statement\n\nDone.';
  await ui.handleLine('/close', child2Ctx);
  assert.deepEqual(parentCtx.docs.resetEvent(parentCtx.screen).room.waitingReturns, []);
  assert.deepEqual(events.findLast((e) => e.type === 'room').room.waitingReturns, []);
});
