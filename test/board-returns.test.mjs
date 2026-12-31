import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as boardKinds from '../src/board-kinds.mjs';
import * as checkpointsStore from '../src/checkpoints.mjs';
import { createBoards } from '../src/boards.mjs';
import { createLaneActions, ensureWorktree, workerPlace } from '../src/lanes.mjs';
import { createQueue, parseQueuedBoardMarkdown, serializeQueuedBoardMarkdown } from '../src/queue.mjs';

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

function makeHarness(root, { pendingWorkFn = async () => null, failWorkbenchPost = false, failLogOn = null, multi = true } = {}) {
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

  const boards = createBoards({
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
    runRound: async () => ({ outcome: 'completed' }),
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
      const view = { ...c.docs.messageView(message), origin, owner };
      workerLog.push(view);
      screenEvents.push({ ctx: c, ev: { type: 'work', message: view } });
      return view;
    },
  });

  return { boards, makeCtx, notes, screenEvents, workerLog, contexts, queuedLines };
}

test('queue parses, serializes, adds and edits send-back: true, and scheduled start creates no return', async (t) => {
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

  // Scheduled start creates no return even if sendBack is true on the file or passed in.
  await q.saveQueue(room, {
    action: 'edit',
    id: added.id,
    kind: 'sprint',
    title: 'Child task',
    from: 'discussions/2026-12-31-parent',
    sendBack: true,
    body: 'Do the child task.',
  });
  await q.startQueuedBoard(room, added.id, 'Do the child task.', { scheduled: true, sendBack: true });
  assert.deepEqual(calls.at(-1), { scheduled: true, sendBack: false });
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
