import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as defaultInstructions from '../src/instructions.mjs';
import { appendToTranscript } from '../src/room.mjs';
import { createWorkshop } from '../src/workshop.mjs';

function makeWorkshopFixture(initialFacts) {
  let facts = { ...initialFacts };
  const notes = [];
  const logs = [];
  const screenEvents = [];
  const persisted = [];
  const lanePlaceCalls = [];
  const workQueues = new Map();
  let markedStarted = 0;
  let releaseLanePlace = null;

  const boards = {
    boardFacts: () => ({ ...facts }),
    markStarted: () => { markedStarted++; },
    hasBoard: () => true,
    isWorkbenchBoard: () => false,
    leftBehind: async () => '',
    rollbackReport: async () => {},
    saveWorkerProgress: () => {},
  };

  const workshop = createWorkshop({
    boards,
    appendTranscript: appendToTranscript,
    siblings: () => [],
    ownerOf: () => { throw new Error('queueWork/autoDev must use boards.boardFacts, not ownerOf'); },
    originLabel: () => { throw new Error('queueWork/autoDev must use boards.boardFacts, not originLabel'); },
    toScreen: (_h, ev) => { screenEvents.push(ev); },
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    workOf: (_shop, name) => {
      if (!workQueues.has(name)) workQueues.set(name, { queued: [], running: null, interrupted: [] });
      return workQueues.get(name);
    },
    persistWork: (_h, name) => { persisted.push(name); },
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: (_h, text) => { logs.push(text); },
    runRound: async () => {},
    saveSettings: () => {},
    openBoard: async () => false,
    refreshQuota: async () => {},
    defaultInstructions,
    defaultFormattedTurn: async (worker, prompt, { onTurn }) => {
      const text = await worker.turn(prompt);
      await onTurn(text, 1);
      return { text, problems: [], retried: false };
    },
    real: (p) => p,
    git: async () => '',
    gitOk: async () => false,
    labelledCommits: async () => [],
    lanePlace: (_h, lane) => {
      lanePlaceCalls.push(lane);
      return new Promise((resolve) => { releaseLanePlace = resolve; });
    },
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => facts.name,
    refreshWorker: async () => ({}),
    worktreeFingerprint: async () => '',
    recordTested: async () => {},
  });

  // Minimal handle: holds only Conversation transcript + Workshop runtime state (no board/logPath/cwd/kind flags).
  const handle = {
    state: { transcript: [] },
    say: () => {},
    screen: {},
    worker: { name: 'W', provider: 'claude' },
  };

  return {
    workshop,
    handle,
    setFacts: (next) => { facts = { ...facts, ...next }; },
    notes,
    logs,
    screenEvents,
    persisted,
    lanePlaceCalls,
    workQueues,
    getMarkedStarted: () => markedStarted,
    hasPendingLanePlace: () => !!releaseLanePlace,
  };
}

test('workshop: valid agreed-summary handoff captures originating board via Boards port and queues once even if board switches during preparation', () => {
  const f = makeWorkshopFixture({
    kind: 'sprint',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: true,
    started: true,
    name: '2026-12-04-alpha',
    owner: '2026-12-04-alpha',
    label: '2026-12-04-alpha',
  });

  f.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- ready\n\n**Next step**\n- Send to the Worker: "Implement cache"\n\nSteps left: 2\nOutcome: SEND',
  });

  // Before start: offer is available and waitingState reports readyForAutoDev.
  assert.deepEqual(f.workshop.autoDevOffer(f.handle), { text: 'Implement cache' });
  assert.deepEqual(f.workshop.waitingState(f.handle), {
    waitingForInput: false,
    waitingReason: null,
    readyForAutoDev: true,
    workReady: false,
  });

  // Start auto dev -> queues once on originating board '2026-12-04-alpha'.
  f.workshop.startAutoDev(f.handle);
  assert.equal(f.getMarkedStarted(), 1);
  assert.equal(f.handle.autoDev.status, 'running');
  assert.equal(f.handle.autoDev.cycle, 1);
  assert.equal(f.handle.autoDev.limit, 4); // steps (2) + 2
  assert.deepEqual(f.persisted, ['2026-12-04-alpha']);
  assert.deepEqual(f.lanePlaceCalls, ['2026-12-04-alpha']);

  // Simulate switching to another board while lanePlace preparation is in flight.
  f.setFacts({
    name: '2026-12-04-beta',
    owner: '2026-12-04-beta',
    label: '2026-12-04-beta',
  });

  // The queued task kept the originating board's identity.
  const alphaLane = f.workshop.workerLane(f.handle, '2026-12-04-alpha');
  assert.equal(alphaLane.tasks.length, 1);
  assert.equal(alphaLane.tasks[0].text, 'Implement cache');
  assert.equal(alphaLane.tasks[0].workName, '2026-12-04-alpha');
  assert.equal(alphaLane.tasks[0].lane, '2026-12-04-alpha');
  assert.equal(alphaLane.tasks[0].owner, '2026-12-04-alpha');
  assert.equal(alphaLane.tasks[0].label, '2026-12-04-alpha');
  assert.equal(f.workshop.workerLane(f.handle, '2026-12-04-beta').tasks.length, 0);

  // Calling startAutoDev again while running queues nothing.
  f.workshop.startAutoDev(f.handle);
  assert.equal(alphaLane.tasks.length, 1);
  assert.match(f.notes.at(-1).text, /already running/);
});

test('workshop: unavailable, empty, and non-worker instructions queue nothing and preserve waiting/attention state', () => {
  // 1. Empty quoted instruction on a sprint.
  const sprint = makeWorkshopFixture({
    kind: 'sprint',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: true,
    started: true,
    name: '2026-12-04-empty',
    owner: '2026-12-04-empty',
    label: '2026-12-04-empty',
  });
  sprint.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- ready\n\n**Next step**\n- Send to the Worker: ""',
  });

  const offer = sprint.workshop.autoDevOffer(sprint.handle);
  assert.ok(offer?.error);
  const waiting = sprint.workshop.waitingState(sprint.handle);
  assert.deepEqual(waiting, {
    waitingForInput: true,
    waitingReason: offer.error,
    readyForAutoDev: false,
    workReady: false,
  });
  const attn = sprint.workshop.waitingAttention(sprint.handle, waiting);
  assert.equal(attn.kind, 'summary-waiting');
  assert.equal(attn.reason, offer.error);

  sprint.workshop.startAutoDev(sprint.handle);
  assert.equal(sprint.handle.autoDev, undefined);
  assert.equal(sprint.getMarkedStarted(), 0);
  assert.equal(sprint.lanePlaceCalls.length, 0);
  assert.equal(sprint.notes.at(-1).error, true);

  // 2. Non-worker board (brainstorm in app room vs data-analysis room).
  const brainstorm = makeWorkshopFixture({
    kind: 'brainstorm',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: false,
    allowsAutoDev: false,
    started: true,
    name: null,
    owner: 'brainstorm:b1',
    label: 'brainstorm',
  });
  brainstorm.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- idea\n\n**Next step**\n- Send to the Worker: "do it"',
  });

  assert.equal(brainstorm.workshop.autoDevOffer(brainstorm.handle), null);
  brainstorm.workshop.startAutoDev(brainstorm.handle);
  assert.match(brainstorm.notes.at(-1).text, /auto dev is for sprints/);
  brainstorm.workshop.queueWork(brainstorm.handle, 'do it');
  assert.match(brainstorm.notes.at(-1).text, /Turn this brainstorm into a sprint to send work/);
  assert.equal(brainstorm.lanePlaceCalls.length, 0);

  brainstorm.setFacts({ roomType: 'data-analysis', isDataAnalysis: true });
  brainstorm.workshop.queueWork(brainstorm.handle, 'do it');
  assert.match(brainstorm.notes.at(-1).text, /A brainstorm has no worker\./);
  assert.equal(brainstorm.lanePlaceCalls.length, 0);
});

test('workshop: runWork keeps originating board worktree, worker session, and report destination after a board switch during lane preparation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'workshop-runwork-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaDir = join(root, 'discussions', '2026-12-04-alpha');
  const betaDir = join(root, 'discussions', '2026-12-04-beta');
  const alphaTree = join(root, 'worktree-alpha');
  const gitDir = join(root, 'git-alpha');
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  mkdirSync(alphaTree, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  const alphaLog = join(alphaDir, 'session.md');
  const betaLog = join(betaDir, 'session.md');
  writeFileSync(alphaLog, '# alpha\n\n');
  writeFileSync(betaLog, '# beta\n\n');

  let currentFacts = {
    kind: 'sprint',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: true,
    started: true,
    name: '2026-12-04-alpha',
    dir: alphaDir,
    logPath: alphaLog,
    root,
    brainstormId: null,
    owner: '2026-12-04-alpha',
    label: '2026-12-04-alpha',
  };

  const savedProgress = [];
  const logFallbackCalls = [];
  const originPrompts = [];
  const betaPrompts = [];
  const alphaPlace = { root, top: root, path: alphaTree, cwd: alphaTree, branch: 'worker/2026-12-04-alpha', lane: '2026-12-04-alpha' };
  let releasePrepare;
  let prepareEntered;
  const enteredPrepare = new Promise((r) => { prepareEntered = r; });

  const originWorker = {
    name: 'W',
    provider: 'claude',
    turn: async (prompt) => {
      originPrompts.push(prompt);
      return 'Alpha implemented.\nDocs: none needed, because test.';
    },
  };
  const betaWorker = {
    name: 'W',
    provider: 'claude',
    turn: async (prompt) => {
      betaPrompts.push(prompt);
      return 'Beta should never run.';
    },
  };

  const workQueues = new Map();
  const workshop = createWorkshop({
    boards: {
      boardFacts: () => ({ ...currentFacts }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => false,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      saveWorkerProgress: (_h, info) => { savedProgress.push(info); },
    },
    appendTranscript: appendToTranscript,
    siblings: () => [],
    ownerOf: () => { throw new Error('runWork must use boards.boardFacts, not ownerOf'); },
    originLabel: () => { throw new Error('runWork must use boards.boardFacts, not originLabel'); },
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: () => {},
    showHeader: () => {},
    workOf: (_shop, name) => {
      if (!workQueues.has(name)) workQueues.set(name, { queued: [], running: null, interrupted: [] });
      return workQueues.get(name);
    },
    persistWork: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: (_h, text) => { logFallbackCalls.push(text); },
    runRound: async () => {},
    saveSettings: () => {},
    openBoard: async () => false,
    refreshQuota: async () => {},
    defaultInstructions,
    defaultFormattedTurn: async (worker, prompt, { onTurn }) => {
      const text = await worker.turn(prompt);
      await onTurn(text, 1);
      return { text, problems: [], retried: false };
    },
    real: (p) => p,
    git: async (_dir, ...args) => {
      if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return gitDir;
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return '1111111111111111111111111111111111111111';
      if (args[0] === 'rev-parse' && args[1] === 'main') return '1111111111111111111111111111111111111111';
      if (args[0] === 'rev-list') return '0';
      return '';
    },
    gitOk: async () => false,
    labelledCommits: async () => [],
    lanePlace: async (_h, lane) => {
      assert.equal(lane, '2026-12-04-alpha');
      return alphaPlace;
    },
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true, ahead: 0, treeDirty: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => currentFacts.name,
    refreshWorker: async (_h, opts = {}) => {
      if (opts.prepare) {
        prepareEntered();
        await new Promise((r) => { releasePrepare = r; });
        return opts.place;
      }
      return alphaPlace;
    },
    worktreeFingerprint: async () => 'snap',
    recordTested: async () => {},
  });

  // Minimal handle: no board, logPath, cwd, or kind flags — only Conversation transcript + Workshop runtime state.
  const handle = {
    state: { transcript: [] },
    screen: { worker: [] },
    worker: originWorker,
    totals: {},
    usage: {
      agentUsageLine: () => '[usage]',
      addUsage: (a, b) => b ?? a,
      formatUsage: () => '',
    },
  };

  workshop.queueWork(handle, 'implement alpha');
  await enteredPrepare;

  // Switch boards mid-preparation and detach the originating worker session (as /new does).
  originWorker.seat = { board: { dir: alphaDir }, logPath: alphaLog, origin: '2026-12-04-alpha' };
  handle.worker = betaWorker;
  handle.screen.working = null;
  currentFacts = {
    ...currentFacts,
    name: '2026-12-04-beta',
    dir: betaDir,
    logPath: betaLog,
    owner: '2026-12-04-beta',
    label: '2026-12-04-beta',
  };

  releasePrepare();
  await handle.workQueue;

  // Originating worker session ran on alpha's worktree and folder (never beta's).
  assert.equal(originPrompts.length, 1);
  assert.equal(betaPrompts.length, 0);
  assert.match(originPrompts[0], new RegExp(`The active sprint's folder is ${alphaDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(originPrompts[0], /worker\/2026-12-04-alpha/);
  assert.doesNotMatch(originPrompts[0], /2026-12-04-beta/);

  // Report was written to alpha's transcript, never beta's, and saved as detached worker progress.
  assert.match(readFileSync(alphaLog, 'utf8'), /Alpha implemented\./);
  assert.doesNotMatch(readFileSync(betaLog, 'utf8'), /Alpha implemented\./);
  assert.equal(savedProgress.length, 1);
  assert.equal(savedProgress[0].worker, originWorker);
  assert.equal(savedProgress[0].detached, true);
  assert.equal(handle.screen.working, null);
});

test('workshop: finishAutoDev passes agreed branchHead to closeAndMerge and pauses if branch moved before lock', async () => {
  const verifiedSha = '1111111111111111111111111111111111111111';
  const movedSha = '2222222222222222222222222222222222222222';
  const closeCalls = [];
  const notes = [];
  const workshop = createWorkshop({
    boards: {
      boardFacts: () => ({
        kind: 'sprint', roomType: 'app', isDataAnalysis: false, hasWorker: true,
        allowsAutoDev: true, started: true, name: '2026-12-05-race',
        owner: '2026-12-05-race', label: '2026-12-05-race', enabledAgents: 2,
      }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => false,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      saveWorkerProgress: () => {},
    },
    appendTranscript: appendToTranscript,
    siblings: () => [],
    ownerOf: () => '2026-12-05-race',
    originLabel: () => '2026-12-05-race',
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    workOf: () => ({ queued: [], running: null, interrupted: [] }),
    persistWork: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: () => {},
    runRound: async () => {},
    saveSettings: () => {},
    openBoard: async () => false,
    refreshQuota: async () => {},
    defaultInstructions,
    defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
    real: (p) => p,
    git: async (_dir, ...args) => (args[0] === 'rev-parse' ? verifiedSha : ''),
    gitOk: async () => true,
    labelledCommits: async () => [],
    lanePlace: async (_h, lane) => ({ top: '/repo', path: `/repo.workers/${lane}`, branch: `worker/${lane}`, lane }),
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => '2026-12-05-race',
    refreshWorker: async () => ({}),
    worktreeFingerprint: async () => '',
    recordTested: async () => {},
    checkMergeTreeClean: async () => ({ clean: true, tree: 'aaaa', files: [], error: null }),
    mergeReadiness: async () => ({ show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: verifiedSha }),
    catchUpWithBranch: async () => ({ ok: true, targetBranch: 'main' }),
    closeAndMerge: async (_h, name, snapshot, opts) => {
      closeCalls.push({ name, snapshot, opts });
      return { branchMoved: true, expected: opts.expectedBranchHead, actual: movedSha };
    },
  });

  const run = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false };
  const handle = { state: { transcript: [] }, screen: {}, autoDev: run };
  await workshop.finishAutoDev(handle, run);

  assert.equal(closeCalls.length, 1);
  assert.equal(closeCalls[0].opts.expectedBranchHead, verifiedSha);
  assert.equal(run.status, 'paused');
  assert.match(run.reason, /worker branch moved from 1111111 to 2222222 before merge/);
  assert.equal(notes.at(-1).error, true);
});
