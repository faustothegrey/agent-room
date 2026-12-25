import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import * as defaultInstructions from '../src/instructions.mjs';
import { appendToTranscript } from '../src/room.mjs';
import { checkQuotaFloor } from '../src/usage.mjs';
import { createWorkshop } from '../src/workshop.mjs';
import * as boardKinds from '../src/board-kinds.mjs';
import * as checkpointsStore from '../src/checkpoints.mjs';
import { createBoards } from '../src/boards.mjs';
import { idleBoardsWorkshop } from './helpers/boards-workshop-stub.mjs';
import { taskRecordCalls } from './helpers/task-records-stub.mjs';

function makeWorkshopFixture(initialFacts, { readMerged = () => null, persistWork: persistWorkOverride = null, openWorkbench = async () => false } = {}) {
  let facts = { ...initialFacts };
  const notes = [];
  const logs = [];
  const screenEvents = [];
  const persisted = [];
  const lanePlaceCalls = [];
  let markedStarted = 0;
  let releaseLanePlace = null;

  const boards = {
    boardFacts: () => ({ ...facts }),
    markStarted: () => { markedStarted++; },
    hasBoard: () => true,
    isWorkbenchBoard: () => false,
    leftBehind: async () => '',
    rollbackReport: async () => {},
    readMerged,
    saveWorkerProgress: () => {},
    showsBoard: (_c, owner) => facts.owner === owner,
    startReportRound: async () => {},
    openContexts: () => [],
    boardOwner: () => { throw new Error('queueWork/autoDev must use boards.boardFacts, not ownerOf'); },
    boardLabel: () => { throw new Error('queueWork/autoDev must use boards.boardFacts, not originLabel'); },
    openWorkbench: (...args) => openWorkbench(...args),
    ...taskRecordCalls({ save: (_h, name, opts) => {
      if (persistWorkOverride) return persistWorkOverride(_h, name, opts);
      persisted.push(name);
    } }),
  };

  const workshop = createWorkshop({
    boards,
    appendTranscript: appendToTranscript,
    toScreen: (_h, ev) => { screenEvents.push(ev); },
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: (_h, text) => { logs.push(text); },
    saveSettings: () => {},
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
    getFacts: () => ({ ...facts }),
    setFacts: (next) => { facts = { ...facts, ...next }; },
    notes,
    logs,
    screenEvents,
    persisted,
    lanePlaceCalls,
    getMarkedStarted: () => markedStarted,
    hasPendingLanePlace: () => !!releaseLanePlace,
  };
}

test('workshop: autoDevRoundOutcome pauses only the current running run on a failed turn', () => {
  const { workshop } = makeWorkshopFixture({});
  const run = { status: 'running' };
  // A failed turn on the running run: it is deciding, and pauses.
  assert.deepEqual(workshop.autoDevRoundOutcome({ run, current: run, turnFailed: true }), { deciding: true, pauses: true });
  // A failed turn on a stale run: its replacement is never paused, and the stale run decides nothing.
  const replacement = { status: 'running' };
  assert.deepEqual(workshop.autoDevRoundOutcome({ run, current: replacement, turnFailed: true }), { deciding: false, pauses: false });
  assert.deepEqual(workshop.autoDevRoundOutcome({ run, current: null, turnFailed: true }), { deciding: false, pauses: false });
  // A failed turn on a paused run: nothing more to pause.
  const paused = { status: 'paused' };
  assert.deepEqual(workshop.autoDevRoundOutcome({ run: paused, current: paused, turnFailed: true }), { deciding: false, pauses: false });
  // A round with no failure: still deciding, no pause.
  assert.deepEqual(workshop.autoDevRoundOutcome({ run, current: run, turnFailed: false }), { deciding: true, pauses: false });
  // A round without auto dev.
  assert.deepEqual(workshop.autoDevRoundOutcome({ run: null, current: null, turnFailed: true }), { deciding: false, pauses: false });
});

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
    finished: false,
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
    finished: false,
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

  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => { throw new Error('runWork must use boards.boardFacts, not ownerOf'); },
      boardLabel: () => { throw new Error('runWork must use boards.boardFacts, not originLabel'); },
      openWorkbench: async () => false,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => currentFacts.owner === owner,
      boardFacts: () => ({ ...currentFacts }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => false,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      saveWorkerProgress: (_h, info) => { savedProgress.push(info); },
    },
    appendTranscript: appendToTranscript,
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: () => {},
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: (_h, text) => { logFallbackCalls.push(text); },
    saveSettings: () => {},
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
      openContexts: () => [],
      boardOwner: () => '2026-12-05-race',
      boardLabel: () => '2026-12-05-race',
      openWorkbench: async () => false,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => owner === '2026-12-05-race',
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
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: () => {},
    saveSettings: () => {},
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
    mergeLane: async (_h, name, snapshot, opts) => {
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

function makeAutoMergeHarness({
  enabledAgents = 2,
  git = async () => '',
  gitOk = async () => true,
  checkMergeTreeClean = async () => ({ clean: true, tree: 'tree-clean', files: [], error: null }),
  mergeReadiness = async () => ({ show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: '1111111111111111111111111111111111111111' }),
  catchUpWithBranch = async (_h, _n, { onDone } = {}) => { onDone?.({ error: null, stopped: false }); return { ok: true, targetBranch: 'main' }; },
  mergeLane = async () => ({ ok: true, mergeCommit: 'abcdef0', targetBranch: 'main', restart: [] }),
} = {}) {
  const notes = [];
  const said = [];
  const closeCalls = [];
  const catchUpCalls = [];
  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => '2026-12-05-fast',
      boardLabel: () => '2026-12-05-fast',
      openWorkbench: async () => false,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => owner === '2026-12-05-fast',
      boardFacts: () => ({
        kind: 'sprint', roomType: 'app', isDataAnalysis: false, hasWorker: true,
        allowsAutoDev: true, started: true, name: '2026-12-05-fast',
        owner: '2026-12-05-fast', label: '2026-12-05-fast', enabledAgents,
      }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => false,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      saveWorkerProgress: () => {},
    },
    appendTranscript: appendToTranscript,
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: () => {},
    saveSettings: () => {},
    refreshQuota: async () => {},
    defaultInstructions,
    defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
    real: (p) => p,
    git,
    gitOk,
    labelledCommits: async () => [],
    lanePlace: async (_h, lane) => ({ top: '/repo', path: `/repo.workers/${lane}`, branch: `worker/${lane}`, lane }),
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => '2026-12-05-fast',
    refreshWorker: async () => ({}),
    worktreeFingerprint: async () => '',
    recordTested: async () => {},
    checkMergeTreeClean,
    mergeReadiness,
    catchUpWithBranch: async (h, n, opts) => {
      catchUpCalls.push({ name: n });
      return catchUpWithBranch(h, n, opts);
    },
    mergeLane: async (h, n, snap, opts) => {
      closeCalls.push({ name: n, snap, opts });
      return mergeLane(h, n, snap, opts);
    },
  });
  const run = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false };
  const handle = { state: { transcript: [] }, screen: {}, autoDev: run, say: (line) => said.push(line) };
  const drain = async () => {
    while (said.length) {
      const line = said.shift();
      if (line === workshop.AUTO_DEV_MERGE) await workshop.autoDevMerge(handle);
    }
  };
  return { workshop, handle, run, notes, closeCalls, catchUpCalls, drain };
}

test('workshop auto-merge (fast): fewer than 2 vs 2+ enabled agents, blocked readiness, and partial branch move', async () => {
  const sha1 = '1111111111111111111111111111111111111111';
  const sha2 = '2222222222222222222222222222222222222222';

  // 1. Fewer than 2 enabled agents keeps manual finish.
  const solo = makeAutoMergeHarness({
    enabledAgents: 1,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? sha1 : ''),
  });
  await solo.workshop.finishAutoDev(solo.handle, solo.run);
  assert.equal(solo.closeCalls.length, 0);
  assert.equal(solo.run.status, 'finished');
  assert.equal(solo.handle.workReady, true);

  // 2. 2+ enabled agents auto-merges the exact agreed commit locally (leaving board open, no push).
  const pair = makeAutoMergeHarness({
    enabledAgents: 2,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? sha1 : ''),
    mergeReadiness: async () => ({ show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: sha1 }),
  });
  await pair.workshop.finishAutoDev(pair.handle, pair.run);
  assert.equal(pair.closeCalls.length, 1);
  assert.deepEqual(pair.closeCalls[0].opts, { skipSnapshot: true, expectedBranchHead: sha1 });
  assert.equal(pair.run.status, 'finished');
  assert.equal(pair.handle.workReady, false);

  // 3. Blocked readiness pauses auto dev with reason (waitingForInput: true).
  const blocked = makeAutoMergeHarness({
    enabledAgents: 2,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? sha1 : ''),
    mergeReadiness: async () => ({ show: true, canMerge: false, catchUp: false, targetBranch: 'main', branchHead: sha1, disabledReason: 'The worker\'s last test report failed.' }),
  });
  await blocked.workshop.finishAutoDev(blocked.handle, blocked.run);
  assert.equal(blocked.closeCalls.length, 0);
  assert.equal(blocked.run.status, 'paused');
  assert.match(blocked.run.reason, /auto-merge blocked:.*test report failed/);
  assert.equal(blocked.workshop.waitingState(blocked.handle).waitingForInput, true);

  // 4. Branch moved between FINISH agreement and mergeReadiness -> pauses without calling closeAndMerge.
  const movedEarly = makeAutoMergeHarness({
    enabledAgents: 2,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? sha1 : ''),
    mergeReadiness: async () => ({ show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: sha2 }),
  });
  await movedEarly.workshop.finishAutoDev(movedEarly.handle, movedEarly.run);
  assert.equal(movedEarly.closeCalls.length, 0);
  assert.equal(movedEarly.run.status, 'paused');
  assert.match(movedEarly.run.reason, /worker branch moved from 1111111 to 2222222 after verification/);

  // 5. Partial merge (branch moved after merge commit) pauses auto dev with mergeLane's reason.
  const partial = makeAutoMergeHarness({
    enabledAgents: 2,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? sha1 : ''),
    mergeReadiness: async () => ({ show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: sha1 }),
    mergeLane: async () => ({ ok: false, partial: true, branchMovedAfterMerge: true, reason: 'partial merge: newer commits remain on branch' }),
  });
  await partial.workshop.finishAutoDev(partial.handle, partial.run);
  assert.equal(partial.run.status, 'paused');
  assert.match(partial.run.reason, /partial merge: newer commits remain/);
});

test('workshop auto-merge (fast): clean catch-up, extra edit in merge commit, extra commit on top, and 2-attempt cap', async () => {
  const beforeSha = '1111111111111111111111111111111111111111';
  const mainSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const mergeSha = '2222222222222222222222222222222222222222';
  const extraSha = '3333333333333333333333333333333333333333';

  // 1. Clean catch-up (1 merge commit, matching tree) -> merges without another vote.
  let stage = 0;
  const clean = makeAutoMergeHarness({
    git: async (_d, ...a) => {
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{commit}')) return stage === 0 ? beforeSha : mergeSha;
      if (a[0] === 'rev-list') return `${mergeSha} ${beforeSha} ${mainSha}`;
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{tree}')) return 'tree-clean';
      return '';
    },
    mergeReadiness: async () => (stage === 0
      ? { show: true, canMerge: false, catchUp: true, targetBranch: 'main', branchHead: beforeSha, behind: 1 }
      : { show: true, canMerge: true, catchUp: false, targetBranch: 'main', branchHead: mergeSha, behind: 0 }),
    catchUpWithBranch: async (_h, _n, { onDone } = {}) => {
      stage = 1;
      onDone?.({ error: null, stopped: false });
      return { ok: true, targetBranch: 'main' };
    },
  });
  await clean.workshop.finishAutoDev(clean.handle, clean.run);
  await clean.drain();
  assert.equal(clean.catchUpCalls.length, 1);
  assert.equal(clean.closeCalls.length, 1);
  assert.equal(clean.closeCalls[0].opts.expectedBranchHead, mergeSha);
  assert.equal(clean.run.status, 'finished');

  // 2. Extra edit inside merge commit (tree differs) -> pauses, no merge.
  stage = 0;
  const dirtyTree = makeAutoMergeHarness({
    git: async (_d, ...a) => {
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{commit}')) return stage === 0 ? beforeSha : mergeSha;
      if (a[0] === 'rev-list') return `${mergeSha} ${beforeSha} ${mainSha}`;
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{tree}')) return 'tree-modified';
      return '';
    },
    mergeReadiness: async () => ({ show: true, canMerge: false, catchUp: true, targetBranch: 'main', branchHead: beforeSha, behind: 1 }),
    catchUpWithBranch: async (_h, _n, { onDone } = {}) => {
      stage = 1;
      onDone?.({ error: null, stopped: false });
      return { ok: true, targetBranch: 'main' };
    },
  });
  await dirtyTree.workshop.finishAutoDev(dirtyTree.handle, dirtyTree.run);
  await dirtyTree.drain();
  assert.equal(dirtyTree.closeCalls.length, 0);
  assert.equal(dirtyTree.run.status, 'paused');
  assert.match(dirtyTree.run.reason, /tree differs from a clean merge/);

  // 3. Extra commit on top of merge commit (2 first-parent commits) -> pauses, no merge.
  stage = 0;
  const extraCommit = makeAutoMergeHarness({
    git: async (_d, ...a) => {
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{commit}')) return stage === 0 ? beforeSha : extraSha;
      if (a[0] === 'rev-list') return `${extraSha} ${mergeSha}\n${mergeSha} ${beforeSha} ${mainSha}`;
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{tree}')) return 'tree-clean';
      return '';
    },
    mergeReadiness: async () => ({ show: true, canMerge: false, catchUp: true, targetBranch: 'main', branchHead: beforeSha, behind: 1 }),
    catchUpWithBranch: async (_h, _n, { onDone } = {}) => {
      stage = 1;
      onDone?.({ error: null, stopped: false });
      return { ok: true, targetBranch: 'main' };
    },
  });
  await extraCommit.workshop.finishAutoDev(extraCommit.handle, extraCommit.run);
  await extraCommit.drain();
  assert.equal(extraCommit.closeCalls.length, 0);
  assert.equal(extraCommit.run.status, 'paused');
  assert.match(extraCommit.run.reason, /created 2 commits/);

  // 4. 2-attempt catch-up cap: main keeps moving -> pauses after 2 attempts.
  const tips = [beforeSha, mergeSha, extraSha];
  let step = 0;
  const capped = makeAutoMergeHarness({
    git: async (_d, ...a) => {
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{commit}')) return tips[step];
      if (a[0] === 'rev-list') return `${tips[step]} ${tips[step - 1]} ${mainSha}`;
      if (a[0] === 'rev-parse' && a.at(-1)?.endsWith('^{tree}')) return 'tree-clean';
      return '';
    },
    mergeReadiness: async () => ({ show: true, canMerge: false, catchUp: true, targetBranch: 'main', branchHead: tips[step], behind: 1 }),
    catchUpWithBranch: async (_h, _n, { onDone } = {}) => {
      step++;
      onDone?.({ error: null, stopped: false });
      return { ok: true, targetBranch: 'main' };
    },
  });
  await capped.workshop.finishAutoDev(capped.handle, capped.run);
  await capped.drain();
  assert.equal(capped.catchUpCalls.length, 2);
  assert.equal(capped.closeCalls.length, 0);
  assert.equal(capped.run.status, 'paused');
  assert.match(capped.run.reason, /2 automatic catch-up attempts/);
});

test('workshop: reportBack waits until pumpLane cleanup completes, auto-merges with 2 agents, and skips after board switch', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'workshop-report-timing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaDir = join(root, 'discussions', '2026-12-12-alpha');
  const betaDir = join(root, 'discussions', '2026-12-12-beta');
  const alphaTree = join(root, 'worktree-alpha');
  const gitDir = join(root, 'git-alpha');
  mkdirSync(alphaDir, { recursive: true });
  mkdirSync(betaDir, { recursive: true });
  mkdirSync(alphaTree, { recursive: true });
  mkdirSync(gitDir, { recursive: true });

  const sha = '1111111111111111111111111111111111111111';

  function makeScenario(tag) {
    const alphaLog = join(alphaDir, `session-${tag}.md`);
    const betaLog = join(betaDir, `session-${tag}.md`);
    writeFileSync(alphaLog, '# alpha\n\n');
    writeFileSync(betaLog, '# beta\n\n');

    let facts = {
      kind: 'sprint',
      roomType: 'app',
      isDataAnalysis: false,
      hasWorker: true,
      allowsAutoDev: true,
      started: true,
      name: '2026-12-12-alpha',
      dir: alphaDir,
      logPath: alphaLog,
      root,
      brainstormId: null,
      owner: '2026-12-12-alpha',
      label: '2026-12-12-alpha',
      enabledAgents: 2,
    };

    const alphaPlace = { root, top: root, path: alphaTree, cwd: alphaTree, branch: 'worker/2026-12-12-alpha', lane: '2026-12-12-alpha' };
    const sayQueue = [];
    let sayPumping = null;
    let cleanupRefreshCalls = 0;
    let releaseCleanup;
    let cleanupEntered;
    const enteredCleanup = new Promise((r) => { cleanupEntered = r; });
    const cleanupGate = new Promise((r) => { releaseCleanup = r; });
    const reportRounds = [];
    const mergeCalls = [];
    let taskRunningAtMergeCheck = null;

    const workshop = createWorkshop({
      boards: {
        openContexts: () => [],
        boardOwner: () => facts.owner,
        boardLabel: () => facts.label,
        openWorkbench: async () => false,
        ...taskRecordCalls(),
        startReportRound: async (ctx, text, { run } = {}) => {
          reportRounds.push({ owner: facts.owner, text });
          ctx.state.transcript.push({
            speaker: 'Summary',
            outcome: 'agreed',
            text: '**Agreed**\n- Complete\n\nOutcome: FINISH',
          });
          if (run) await workshop.decide(ctx, run, 'agreed');
        },
        showsBoard: (_c, owner) => facts.owner === owner,
        boardFacts: () => ({ ...facts }),
        markStarted: () => {},
        hasBoard: () => true,
        isWorkbenchBoard: () => false,
        leftBehind: async () => '',
        rollbackReport: async () => {},
        saveWorkerProgress: () => {},
      },
      appendTranscript: appendToTranscript,
      toScreen: () => {},
      out: () => {},
      red: (s) => s,
      bold: (s) => s,
      dim: (s) => s,
      note: () => {},
      showHeader: () => {},
      firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
      clock: () => '00:00',
      log: (_h, part) => { appendFileSync(facts.logPath, part); },
      saveSettings: () => {},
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
        if (args[0] === 'rev-parse') return sha;
        if (args[0] === 'rev-list') return '0';
        return '';
      },
      gitOk: async () => false,
      labelledCommits: async () => [],
      lanePlace: async () => alphaPlace,
      existingLanes: async () => [],
      worktreeStatus: async () => ({ exists: true, ahead: 1, treeDirty: false }),
      workerGitFacts: async () => ({}),
      checkWorkerReport: () => [],
      NOTES: '.worker-notes',
      WORKER_BRANCH: 'worker/main',
      plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
      laneOf: () => facts.name,
      refreshWorker: async (_h, opts = {}) => {
        if (opts.prepare) return opts.place;
        cleanupRefreshCalls++;
        if (cleanupRefreshCalls === 2) {
          cleanupEntered();
          await cleanupGate;
        }
        return alphaPlace;
      },
      worktreeFingerprint: async () => 'snap',
      recordTested: async () => {},
      mergeReadiness: async (ctx) => {
        taskRunningAtMergeCheck = workshop.hasWorkerTask(ctx);
        return { show: true, canMerge: !taskRunningAtMergeCheck, catchUp: false, targetBranch: 'main', branchHead: sha, disabledReason: taskRunningAtMergeCheck ? 'a worker task is running' : null };
      },
      catchUpWithBranch: async () => ({ ok: true }),
      mergeLane: async (_h, name, _m, opts) => {
        mergeCalls.push({ name, opts });
        return { ok: true };
      },
    });

    const run = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: true, autoMerge: null };
    const handle = {
      state: { transcript: [] },
      screen: { worker: [] },
      autoDev: run,
      workReady: false,
      worker: {
        name: 'W',
        provider: 'claude',
        turn: async () => 'Implemented.\nDocs: none needed, because test.',
      },
      totals: {},
      usage: {
        agentUsageLine: () => '[usage]',
        addUsage: (a, b) => b ?? a,
        formatUsage: () => '',
      },
      say: (line) => {
        sayQueue.push(line);
        if (sayPumping) return;
        sayPumping = (async () => {
          while (sayQueue.length) {
            const next = sayQueue.shift();
            if (next === '/autodev report') await workshop.autoDevReport(handle);
          }
          sayPumping = null;
        })();
      },
    };

    return {
      workshop,
      handle,
      run,
      alphaLog,
      betaLog,
      enteredCleanup,
      releaseCleanup,
      reportRounds,
      mergeCalls,
      getTaskRunningAtMergeCheck: () => taskRunningAtMergeCheck,
      switchToBeta: () => {
        facts = {
          ...facts,
          name: '2026-12-12-beta',
          dir: betaDir,
          logPath: betaLog,
          owner: '2026-12-12-beta',
          label: '2026-12-12-beta',
        };
      },
      drainSay: async () => { while (sayPumping) await sayPumping; },
    };
  }

  // 1. Same board, 2 enabled agents: no report round while cleanup is held; after release, auto-merge succeeds and workReady stays false.
  const same = makeScenario('same');
  same.workshop.queueWork(same.handle, 'implement feature', same.run);
  await same.enteredCleanup;
  await same.drainSay();
  assert.equal(same.reportRounds.length, 0, 'report round must not start while pumpLane cleanup is held');
  same.releaseCleanup();
  await same.handle.workQueue;
  await same.drainSay();
  assert.equal(same.reportRounds.length, 1);
  assert.equal(same.getTaskRunningAtMergeCheck(), false);
  assert.equal(same.mergeCalls.length, 1);
  assert.equal(same.run.status, 'finished');
  assert.equal(same.handle.workReady, false);

  // 2. Board switched while cleanup is held: report never starts a round on the new board; reply stays in alpha's transcript.
  const switched = makeScenario('switched');
  switched.workshop.queueWork(switched.handle, 'implement feature', switched.run);
  await switched.enteredCleanup;
  await switched.drainSay();
  assert.equal(switched.reportRounds.length, 0);
  switched.switchToBeta();
  switched.releaseCleanup();
  await switched.handle.workQueue;
  await switched.drainSay();
  assert.equal(switched.reportRounds.length, 0);
  assert.equal(switched.mergeCalls.length, 0);
  assert.match(readFileSync(switched.alphaLog, 'utf8'), /Implemented\./);
  assert.doesNotMatch(readFileSync(switched.betaLog, 'utf8'), /Implemented\./);
});

// Board A's work in flight while the User switches the context to board B. The worker turn is held
// by a gate; switchToBeta changes the board facts (new owner, label and transcript) and ends A's
// board work through Workshop's own endBoardWork, as Boards' switch does, then B gets its own
// running auto dev.
function makeSwitchFixture(t, { kind = 'sprint', turn, onRollbackReport = () => {}, records = {}, prepared = async () => {} }) {
  const root = mkdtempSync(join(tmpdir(), 'workshop-switch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaDir = join(root, 'discussions', '2026-12-12-alpha');
  const betaDir = join(root, 'discussions', '2026-12-12-beta');
  const alphaTree = join(root, 'worktree-alpha');
  const gitDir = join(root, 'git-alpha');
  for (const d of [alphaDir, betaDir, alphaTree, gitDir]) mkdirSync(d, { recursive: true });
  const alphaLog = join(alphaDir, 'session.md');
  const betaLog = join(betaDir, 'session.md');
  writeFileSync(alphaLog, '# alpha\n\n');
  writeFileSync(betaLog, '# beta\n\n');
  const sha = '1111111111111111111111111111111111111111';
  let facts = {
    kind, roomType: 'app', isDataAnalysis: false, hasWorker: true, allowsAutoDev: kind === 'sprint', started: true,
    name: '2026-12-12-alpha', dir: alphaDir, logPath: alphaLog, root, brainstormId: null,
    owner: '2026-12-12-alpha', label: '2026-12-12-alpha', enabledAgents: 2,
  };
  const alphaPlace = { root, top: root, path: alphaTree, cwd: alphaTree, branch: 'worker/2026-12-12-alpha', lane: '2026-12-12-alpha' };
  const reportRounds = [];
  let turnEntered;
  const enteredTurn = new Promise((r) => { turnEntered = r; });
  let releaseTurn;
  const turnGate = new Promise((r) => { releaseTurn = r; });

  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => facts.owner,
      boardLabel: () => facts.label,
      openWorkbench: async () => false,
      // As Boards does for the request a token names (here the test's own record).
      ...taskRecordCalls({ rollbackRunning: (_ctx, rollback) => { rollback.status = 'running'; }, ...records }),
      startReportRound: async (_ctx, text) => { reportRounds.push({ owner: facts.owner, text }); },
      showsBoard: (_c, owner) => facts.owner === owner,
      boardFacts: () => ({ ...facts }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => facts.kind === 'workbench',
      leftBehind: async () => '',
      rollbackReport: async (...args) => { onRollbackReport(...args); },
      saveWorkerProgress: () => {},
    },
    appendTranscript: appendToTranscript,
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: () => {},
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: (_h, part) => { appendFileSync(facts.logPath, part); },
    saveSettings: () => {},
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
      if (args[0] === 'rev-parse') return sha;
      if (args[0] === 'rev-list') return '0';
      return '';
    },
    gitOk: async () => false,
    labelledCommits: async () => [],
    lanePlace: async () => alphaPlace,
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true, ahead: 1, treeDirty: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => facts.name,
    refreshWorker: async (_h, opts = {}) => { if (!opts.prepare) return alphaPlace; await prepared(); return opts.place; },
    worktreeFingerprint: async () => 'snap',
    recordTested: async () => {},
  });

  const handle = {
    state: { transcript: [] },
    screen: { worker: [] },
    logPath: alphaLog,
    autoDev: null,
    workReady: false,
    worker: {
      name: 'W',
      provider: 'claude',
      turn: async () => { turnEntered(); await turnGate; return turn(); },
    },
    totals: {},
    usage: { agentUsageLine: () => '[usage]', addUsage: (a, b) => b ?? a, formatUsage: () => '' },
    say: (line) => { handle.said.push(line); },
    said: [],
  };

  return {
    workshop,
    handle,
    alphaLog,
    betaLog,
    reportRounds,
    enteredTurn,
    releaseTurn,
    switchToBeta: () => {
      facts = { ...facts, name: '2026-12-12-beta', dir: betaDir, logPath: betaLog, owner: '2026-12-12-beta', label: '2026-12-12-beta' };
      handle.logPath = betaLog;
      handle.state.transcript.length = 0;
      workshop.boardsWorkshop.endBoardWork(handle);
    },
  };
}

test('workshop: a worker failure that completes after a board switch stays with its origin board and leaves the new board\'s auto dev running', async (t) => {
  const f = makeSwitchFixture(t, { turn: async () => { throw new Error('worker crashed'); } });
  const runA = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: true, autoMerge: null };
  f.handle.autoDev = runA;
  f.workshop.queueWork(f.handle, 'implement feature', runA);
  await f.enteredTurn;

  f.switchToBeta();
  const runB = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false, autoMerge: null };
  f.handle.autoDev = runB;
  f.releaseTurn();
  await f.handle.workQueue;

  const alpha = readFileSync(f.alphaLog, 'utf8');
  const beta = readFileSync(f.betaLog, 'utf8');
  assert.match(alpha, /\(worker, failed, [^)]*\)\n\nworker crashed/);
  assert.doesNotMatch(beta, /worker crashed/);
  assert.doesNotMatch(beta, /auto dev paused/);
  assert.deepEqual(f.handle.state.transcript, [], 'B\'s transcript gets no Worker report');

  const failed = f.handle.shop.log.filter((m) => m.speaker === 'W' && m.error);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].owner, '2026-12-12-alpha');
  assert.equal(failed[0].origin, '2026-12-12-alpha');
  assert.equal(failed[0].retryId, undefined, 'no Retry is offered on B for A\'s failure');
  assert.equal(f.handle.screen.workerForPage().some((m) => /worker crashed/.test(m.html ?? m.text ?? '')), false, 'B\'s Worker tab does not show A\'s entry');

  assert.equal(f.reportRounds.length, 0, 'no report round on either board');
  assert.deepEqual(f.handle.said, []);
  assert.equal(f.handle.workerReports, undefined);
  assert.equal(f.handle.workerFailures, undefined);

  assert.equal(f.handle.autoDev, runB);
  assert.equal(runB.status, 'running');
  assert.equal(runB.reason, null);
  assert.equal(f.handle.retryFailure, null);

  assert.notEqual(f.handle.autoDev, runA, 'A\'s run stays detached from the context');
  assert.equal(runA.status, 'running');
  assert.equal(runA.reason, null);
});

test('workshop: a workbench reply that completes after a board switch is written to its origin board only', async (t) => {
  const f = makeSwitchFixture(t, { kind: 'workbench', turn: async () => 'Workbench done.\nDocs: none needed, because test.' });
  const err = await f.workshop.sendWorkbenchInstruction(f.handle, 'do the workbench task', null);
  assert.equal(err, undefined);
  await f.enteredTurn;

  f.switchToBeta();
  f.releaseTurn();
  await f.handle.workQueue;

  assert.match(readFileSync(f.alphaLog, 'utf8'), /\*\*W\*\* \(worker, [^)]*\)\n\nWorkbench done\./);
  assert.doesNotMatch(readFileSync(f.betaLog, 'utf8'), /Workbench done\./);
  assert.deepEqual(f.handle.state.transcript, []);

  const replies = f.handle.shop.log.filter((m) => m.speaker === 'W');
  assert.equal(replies.length, 1);
  assert.equal(replies[0].owner, '2026-12-12-alpha');
  assert.equal(replies[0].origin, '2026-12-12-alpha');
  assert.equal(f.handle.screen.workerForPage().some((m) => m.speaker === 'W'), false, 'B\'s Worker tab does not show A\'s reply');
  assert.equal(f.reportRounds.length, 0);
  assert.deepEqual(f.handle.said, []);
});

function quotaReading({ claude = { used5h: 20, usedWeek: 10 }, codex = { used5h: 20, usedWeek: 10 }, ageMs = 0 } = {}) {
  const at = new Date(Date.now() - ageMs).toISOString();
  return {
    claude: {
      ok: true,
      updated_at: at,
      parsed: {
        current_session: { used_percent: claude.used5h },
        current_week_all_models: { used_percent: claude.usedWeek },
      },
    },
    codex: {
      ok: true,
      updated_at: at,
      parsed: {
        five_hour_limit: { used_percent: codex.used5h },
        weekly_limit: { used_percent: codex.usedWeek },
      },
    },
    last_update: at,
  };
}

function makeQuotaGuardHarness({
  quota = () => quotaReading(),
  quotaFloor = 50,
  workerProvider = 'codex',
  agents = [{ name: 'A', provider: 'claude' }, { name: 'B', provider: 'codex' }],
  disabledAgents = [],
  holdLanePlace = false,
  queryQuotas = null,
  mergeReadiness = async () => ({ show: true, canMerge: false, catchUp: true, targetBranch: 'main', branchHead: '1111111111111111111111111111111111111111', behind: 1 }),
} = {}) {
  const notes = [];
  const catchUpCalls = [];
  const refreshQuotaCalls = [];
  let testPromptCalls = 0;
  let currentFloor = quotaFloor;
  let currentQuota = quota;

  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => '2026-12-13-guard',
      boardLabel: () => '2026-12-13-guard',
      openWorkbench: async () => false,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => owner === '2026-12-13-guard',
      boardFacts: () => ({
        kind: 'sprint',
        roomType: 'app',
        isDataAnalysis: false,
        hasWorker: true,
        allowsAutoDev: true,
        started: true,
        name: '2026-12-13-guard',
        owner: '2026-12-13-guard',
        label: '2026-12-13-guard',
        enabledAgents: agents.filter((a) => !disabledAgents.includes(a.name)).length,
      }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => false,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      saveWorkerProgress: () => {},
    },
    appendTranscript: appendToTranscript,
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, text, error = false) => { notes.push({ text, error }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: () => {},
    saveSettings: () => {},
    refreshQuota: async (_h, q) => { refreshQuotaCalls.push(q); },
    queryQuotas,
    readSchedule: () => ({ quotaFloor: currentFloor, tasks: [] }),
    defaultInstructions,
    defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
    real: (p) => p,
    git: async (_d, ...a) => (a[0] === 'rev-parse' ? '1111111111111111111111111111111111111111' : ''),
    gitOk: async () => true,
    labelledCommits: async () => [],
    lanePlace: (_h, lane) => (holdLanePlace
      ? new Promise(() => {})
      : Promise.resolve({ top: '/repo', path: `/repo.workers/${lane}`, branch: `worker/${lane}`, lane })),
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true, ahead: 1, treeDirty: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => '2026-12-13-guard',
    refreshWorker: async () => ({}),
    worktreeFingerprint: async () => '',
    recordTested: async () => {},
    checkMergeTreeClean: async () => ({ clean: true, tree: 'tree-clean', files: [], error: null }),
    mergeReadiness,
    catchUpWithBranch: async (_h, name) => {
      catchUpCalls.push(name);
      return { ok: true, targetBranch: 'main' };
    },
    mergeLane: async () => ({ ok: true }),
  });

  const handle = {
    state: { transcript: [], disabledAgents: [...disabledAgents] },
    room: { agents },
    worker: { name: 'W', provider: workerProvider },
    say: () => {},
    screen: {},
    testPrompt: () => { testPromptCalls++; },
    usage: {
      fetchQuota: async () => (typeof currentQuota === 'function' ? currentQuota() : currentQuota),
      checkQuotaFloor,
    },
  };

  return {
    workshop,
    handle,
    notes,
    catchUpCalls,
    refreshQuotaCalls,
    getTestPromptCalls: () => testPromptCalls,
    setQuota: (q) => { currentQuota = q; },
    setFloor: (f) => { currentFloor = f; },
  };
}

test('workshop quota guard: cycle 1 runs below floor, cycle 2 pauses unsent, Restart sends once and re-checks cycle 2', async () => {
  const belowFloor = () => quotaReading({ claude: { used5h: 68, usedWeek: 10 }, codex: { used5h: 10, usedWeek: 10 } });
  const aboveFloor = () => quotaReading({ claude: { used5h: 20, usedWeek: 10 }, codex: { used5h: 10, usedWeek: 10 } });
  const h = makeQuotaGuardHarness({ quota: belowFloor, quotaFloor: 50, holdLanePlace: true });

  // Cycle 1: Start auto dev is the User's approval, so it sends even when claude is at 32% remaining (< 50% floor).
  h.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- step 1\n\n**Next step**\n- Send to the Worker: "Cycle 1 task"\n\nOutcome: SEND',
  });
  h.workshop.startAutoDev(h.handle);
  assert.equal(h.handle.autoDev.status, 'running');
  assert.equal(h.handle.autoDev.cycle, 1);
  assert.deepEqual(h.handle.autoDevSent, [0]);
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 1);
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks[0].text, 'Cycle 1 task');
  assert.equal(h.getTestPromptCalls(), 0);

  // Cycle 2: agreed SEND summary while claude is at 32% remaining -> pauses with reason, stays unsent.
  const summary2Idx = h.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- step 2\n\n**Next step**\n- Send to the Worker: "Cycle 2 task"\n\nOutcome: SEND',
  }) - 1;
  await h.workshop.decide(h.handle, h.handle.autoDev, 'agreed');

  assert.equal(h.handle.autoDev.status, 'paused');
  assert.equal(
    h.handle.autoDev.reason,
    'quota guard: claude 5h has 32% remaining (below 50% floor); Restart auto dev sends this instruction now at any quota, and the check applies again before the following cycle',
  );
  assert.ok(!h.handle.autoDevSent.includes(summary2Idx), 'held summary must stay out of autoDevSent');
  assert.ok(
    !h.handle.state.transcript.some((m) => m.speaker === 'Auto dev' && m.text.includes('Cycle 2 task')),
    'must not post an Auto dev sent notice for held summary',
  );
  assert.deepEqual(h.workshop.autoDevOffer(h.handle), { text: 'Cycle 2 task' });
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 1);
  assert.equal(h.getTestPromptCalls(), 0);

  // Restart auto dev sends the held instruction once at any quota (still below floor).
  h.workshop.startAutoDev(h.handle);
  assert.equal(h.handle.autoDev.status, 'running');
  assert.equal(h.handle.autoDev.cycle, 1);
  assert.ok(h.handle.autoDevSent.includes(summary2Idx));
  assert.equal(
    h.handle.state.transcript.filter((m) => m.speaker === 'Auto dev' && m.text.includes('Cycle 2 task')).length,
    1,
  );
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 2);
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks[1].text, 'Cycle 2 task');
  // Calling startAutoDev again while running does not double-send.
  h.workshop.startAutoDev(h.handle);
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 2);

  // Following cycle after Restart: still below floor -> pauses again and stays unsent.
  const summary3Idx = h.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- step 3\n\n**Next step**\n- Send to the Worker: "Cycle 3 task"\n\nOutcome: SEND',
  }) - 1;
  await h.workshop.decide(h.handle, h.handle.autoDev, 'agreed');
  assert.equal(h.handle.autoDev.status, 'paused');
  assert.match(h.handle.autoDev.reason, /^quota guard: claude 5h has 32% remaining \(below 50% floor\); Restart auto dev sends this instruction now at any quota/);
  assert.ok(!h.handle.autoDevSent.includes(summary3Idx));
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 2);

  // Hand-sent instructions remain unchecked even below the floor.
  h.workshop.queueWork(h.handle, 'Manual task');
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 3);
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks[2].text, 'Manual task');

  // Once quota recovers above the floor, a running cycle 2 proceeds.
  h.setQuota(aboveFloor);
  h.handle.autoDev.status = 'running';
  await h.workshop.decide(h.handle, h.handle.autoDev, 'agreed');
  assert.equal(h.handle.autoDev.status, 'running');
  assert.ok(h.handle.autoDevSent.includes(summary3Idx));
  assert.equal(h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length, 4);
  assert.equal(h.getTestPromptCalls(), 0);
});

test('workshop quota guard: held catch-up pauses with Worker tab recovery and does not start', async () => {
  // Worker is codex (below floor), room agents are claude (above floor) -> worker provider is checked too.
  const h = makeQuotaGuardHarness({
    quota: () => quotaReading({ claude: { used5h: 10, usedWeek: 10 }, codex: { used5h: 65, usedWeek: 10 } }),
    quotaFloor: 50,
    workerProvider: 'codex',
    agents: [{ name: 'A', provider: 'claude' }, { name: 'B', provider: 'claude' }],
  });
  const run = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false, autoMerge: null };
  h.handle.autoDev = run;

  await h.workshop.finishAutoDev(h.handle, run);

  assert.equal(h.catchUpCalls.length, 0, 'catch-up must not start when held by quota guard');
  assert.equal(run.status, 'paused');
  assert.equal(
    run.reason,
    'quota guard: codex 5h has 35% remaining (below 50% floor); catch up and merge from the Worker tab',
  );
  assert.equal(h.notes.at(-1).error, true);
  assert.match(h.notes.at(-1).text, /catch up and merge from the Worker tab/);
  assert.equal(h.getTestPromptCalls(), 0);
});

test('workshop quota guard: stale reading pauses cycle 2 and catch-up with its stale reason', async () => {
  const stale = () => quotaReading({
    claude: { used5h: 10, usedWeek: 10 },
    codex: { used5h: 10, usedWeek: 10 },
    ageMs: 20 * 60_000,
  });

  // 1. Stale reading before cycle 2 relay().
  const h1 = makeQuotaGuardHarness({ quota: stale, quotaFloor: 50 });
  const run1 = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false };
  h1.handle.autoDev = run1;
  const idx = h1.handle.state.transcript.push({
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- next\n\n**Next step**\n- Send to the Worker: "Stale check task"\n\nOutcome: SEND',
  }) - 1;
  await h1.workshop.decide(h1.handle, run1, 'agreed');

  assert.equal(run1.status, 'paused');
  assert.match(run1.reason, /^quota guard: \w+ quota reading is stale \(\d+m old, updated .+\); Restart auto dev sends this instruction now at any quota/);
  assert.ok(!(h1.handle.autoDevSent ?? []).includes(idx));
  assert.equal(h1.workshop.workerLane(h1.handle, '2026-12-13-guard').tasks.length, 0);

  // 2. Stale reading before automatic catch-up.
  const h2 = makeQuotaGuardHarness({ quota: stale, quotaFloor: 50 });
  const run2 = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false, autoMerge: null };
  h2.handle.autoDev = run2;
  await h2.workshop.finishAutoDev(h2.handle, run2);

  assert.equal(h2.catchUpCalls.length, 0);
  assert.equal(run2.status, 'paused');
  assert.match(run2.reason, /^quota guard: \w+ quota reading is stale \(\d+m old, updated .+\); catch up and merge from the Worker tab$/);
});

test('workshop quota guard: stale readings are refreshed together once, then auto dev continues, pauses or stays stopped', async () => {
  const ageMs = 20 * 60_000;
  const stale = quotaReading({ ageMs }), fresh = quotaReading();
  const setup = (quota, onQuery) => {
    const queries = [];
    const h = makeQuotaGuardHarness({ quota, quotaFloor: 50, holdLanePlace: true,
      queryQuotas: async (_ctx, providers) => { queries.push(providers); await onQuery?.(h); } });
    const run = { status: 'running', cycle: 1, limit: 5, reason: null, waiting: false };
    h.handle.autoDev = run;
    h.handle.state.transcript.push({ speaker: 'Summary', outcome: 'agreed', text: '**Agreed**\n- next\n\n**Next step**\n- Send to the Worker: "Refreshed task"\n\nOutcome: SEND' });
    const tasks = () => h.workshop.workerLane(h.handle, '2026-12-13-guard').tasks.length;
    return { h, run, queries, tasks, decide: () => h.workshop.decide(h.handle, run, 'agreed') };
  };

  // Both providers are stale: one refresh for the two of them, and the cycle goes on.
  const both = setup(stale, (h) => h.setQuota(fresh));
  await both.decide();
  assert.deepEqual(both.queries, [['codex', 'claude']]);
  assert.deepEqual([both.run.status, both.tasks()], ['running', 1]);

  // Only the stale one is refreshed; the floor still applies to the new reading.
  const one = setup({ ...fresh, claude: stale.claude }, (h) => h.setQuota(quotaReading({ claude: { used5h: 68, usedWeek: 10 } })));
  await one.decide();
  assert.deepEqual(one.queries, [['claude']]);
  assert.match(one.run.reason, /^quota guard: claude 5h has 32% remaining/);
  assert.equal(one.tasks(), 0);

  // The refresh fails: the old reading stays and auto dev pauses, without trying again.
  const failed = setup(stale);
  await failed.decide();
  assert.equal(failed.queries.length, 1);
  assert.equal(failed.run.status, 'paused');
  assert.match(failed.run.reason, /quota reading is stale/);
  assert.equal(failed.tasks(), 0);

  // Fresh readings, even below the floor, and an HTTP meter: no refresh.
  const low = setup(quotaReading({ claude: { used5h: 68, usedWeek: 10 } }));
  await low.decide();
  assert.deepEqual([low.queries, low.run.status], [[], 'paused']);
  const metered = setup(stale);
  metered.h.handle.usage.METER_URL = 'http://127.0.0.1:1';
  await metered.decide();
  assert.deepEqual([metered.queries, metered.run.status], [[], 'paused']);

  // Stopped, or the room closed, while waiting: nothing more happens, whatever the answer.
  for (const stop of [(h) => { h.handle.autoDev.status = 'paused'; h.handle.autoDev.reason = 'you wrote'; }, (h) => { h.handle.stopped = true; }]) {
    for (const answer of [fresh, stale]) {
      let before;
      const stopped = setup(stale, (h) => { h.setQuota(answer); stop(h); before = { ...h.handle.autoDev }; });
      await stopped.decide();
      assert.deepEqual([{ ...stopped.run }, stopped.tasks(), stopped.h.notes.length], [before, 0, 0]);
    }
  }
});

test('waitingState: finished is derived from agreed FINISH summary and durable merge facts, and cleared by new activity', () => {
  let mergedRecord = null;
  const f = makeWorkshopFixture({
    kind: 'sprint',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: true,
    started: true,
    name: '2026-12-13-done',
    owner: '2026-12-13-done',
    label: '2026-12-13-done',
  }, { readMerged: () => mergedRecord });

  const finishSummary = {
    speaker: 'Summary',
    outcome: 'agreed',
    text: '**Agreed**\n- All done\n\n**Next step**\n- Do: check on screen\n\nOutcome: FINISH',
  };
  f.handle.state.transcript.push(finishSummary);

  // 1. Clean worker branch (no commits outside room branch) -> finished, not waitingForInput, no attention item.
  f.handle.screen.workerInfo = { lines: [], pending: [], discardable: [], cleanLanes: ['2026-12-13-done'], merged: [] };
  const cleanState = f.workshop.waitingState(f.handle);
  assert.deepEqual(cleanState, { waitingForInput: false, waitingReason: null, readyForAutoDev: false, workReady: false, finished: true });
  assert.equal(f.workshop.waitingAttention(f.handle, cleanState), null);

  // 2. Branch missing (cleaned up) + merge record confirms merge -> finished.
  mergedRecord = { name: '2026-12-13-done', merges: [{ commit: 'abc1234', targetBranch: 'main' }] };
  f.handle.screen.workerInfo = { lines: [], pending: [], discardable: [], cleanLanes: [], merged: [] };
  assert.equal(f.workshop.waitingState(f.handle).finished, true);
  assert.equal(f.workshop.waitingState(f.handle).waitingForInput, false);

  // 3. Branch missing + no merge record (discarded) -> not finished, waitingForInput.
  mergedRecord = null;
  f.handle.screen.workerInfo = { lines: [], pending: [], discardable: [], cleanLanes: [], merged: [] };
  assert.equal(f.workshop.waitingState(f.handle).finished, false);
  assert.equal(f.workshop.waitingState(f.handle).waitingForInput, true);

  // 4. Branch has unmerged commits -> not finished even if an earlier merge record exists.
  mergedRecord = { name: '2026-12-13-done', merges: [{ commit: 'abc1234', targetBranch: 'main' }] };
  f.handle.screen.workerInfo = {
    lines: [],
    pending: [{ lane: '2026-12-13-done', branch: 'worker/2026-12-13-done', ahead: 1, dirty: false, conflicts: [] }],
    discardable: ['2026-12-13-done'],
    cleanLanes: [],
    merged: ['2026-12-13-done'],
  };
  assert.equal(f.workshop.waitingState(f.handle).finished, false);

  // 5. workReady (live manual finish) keeps workReady and is not finished.
  f.handle.workReady = true;
  f.handle.screen.workerInfo = { lines: [], pending: [], discardable: [], cleanLanes: ['2026-12-13-done'], merged: [] };
  const wr = f.workshop.waitingState(f.handle);
  assert.equal(wr.workReady, true);
  assert.equal(wr.finished, false);
  assert.equal(wr.waitingForInput, false);
  f.handle.workReady = false;

  // 6. New worker task (workDispatchedLen) ends finished.
  f.handle.workDispatchedLen = f.handle.state.transcript.length;
  assert.equal(f.workshop.waitingState(f.handle).finished, false);
  f.handle.workDispatchedLen = 0;
  assert.equal(f.workshop.waitingState(f.handle).finished, true);

  // 7. New discussion message ends finished.
  f.handle.state.transcript.push({ speaker: 'User', text: 'One more thing' });
  assert.equal(f.workshop.waitingState(f.handle).finished, false);
});

test('workshop: failed persistWork on queue stops the send, reports the text to send again, and refuses strict workbench sends', async () => {
  const persistCalls = [];
  const f = makeWorkshopFixture({
    kind: 'workbench',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: false,
    started: true,
    name: '2026-12-14-wb',
    owner: 'board:2026-12-14-wb',
    label: '2026-12-14-wb',
    logPath: '/tmp/wb-session.md',
  }, {
    persistWork: (_h, name, opts) => {
      persistCalls.push({ name, strict: !!opts?.strict });
      if (opts?.strict) throw new Error('EACCES: read-only');
    },
  });
  f.handle.logPath = '/tmp/wb-session.md';

  const text = 'Fix the bug\nwith two lines';
  const err = f.workshop.queueWork(f.handle, text);
  assert.match(err, /Couldn't save the worker task record of 2026-12-14-wb: EACCES: read-only/);
  assert.deepEqual(persistCalls, [{ name: '2026-12-14-wb', strict: true }]);
  assert.equal(f.workshop.workerLane(f.handle, '2026-12-14-wb').tasks.length, 0);
  assert.equal(f.handle.workPending ?? 0, 0);
  assert.equal(f.lanePlaceCalls.length, 0);
  assert.equal(f.notes.length, 1);
  assert.equal(f.notes[0].error, true);
  assert.match(f.notes[0].text, /Couldn't save the worker task record of 2026-12-14-wb: EACCES: read-only/);
  assert.match(f.notes[0].text, /The instruction was not sent\. Here it is, to send again:/);
  assert.ok(f.notes[0].text.includes(text));

  // Strict workbench send (used by Queue Start) returns the refusal string without emitting a note.
  const strictErr = await f.workshop.sendWorkbenchInstruction(f.handle, text, undefined, { strict: true });
  assert.match(strictErr, /Couldn't save the worker task record of 2026-12-14-wb: EACCES: read-only/);
  assert.equal(f.notes.length, 1);
  assert.equal(f.workshop.workerLane(f.handle, '2026-12-14-wb').tasks.length, 0);
  assert.equal(f.lanePlaceCalls.length, 0);
});

test('workshop: onDone reports tested evidence with replyId from recordTested, and reports tested: null when no Tested: line was accepted', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'workshop-tested-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const recordedCalls = [];
  const notes = [];
  let recordResult = null;
  let workerReply = '';
  const facts = {
    kind: 'workbench',
    roomType: 'app',
    isDataAnalysis: false,
    hasWorker: true,
    allowsAutoDev: false,
    started: true,
    name: '2026-12-15-wb-tested',
    owner: '2026-12-15-wb-tested',
    label: '2026-12-15-wb-tested',
    dir: null,
    logPath: join(tmp, 'transcript.md'),
    root: tmp,
    hasAgents: false,
  };
  const place = { top: tmp, path: tmp, cwd: tmp, branch: `worker/${facts.name}`, lane: facts.name };
  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => facts.owner,
      boardLabel: () => facts.label,
      openWorkbench: async () => false,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => facts.owner === owner,
      boardFacts: () => ({ ...facts }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: () => true,
      leftBehind: async () => '',
      rollbackReport: async () => {},
      readMerged: () => null,
      saveWorkerProgress: () => {},
    },
    appendTranscript: () => ({ ok: true }),
    toScreen: () => {},
    out: () => {},
    red: (s) => s,
    bold: (s) => s,
    dim: (s) => s,
    note: (_h, msg, err) => { notes.push({ msg, err }); },
    showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0].trim(),
    clock: () => '00:00',
    log: () => {},
    saveSettings: () => {},
    refreshQuota: async () => {},
    defaultInstructions,
    defaultFormattedTurn: async (worker, prompt, { onTurn }) => {
      const text = await worker.turn(prompt);
      await onTurn(text, 1);
      return { text, problems: [], retried: false };
    },
    real: (p) => p,
    git: async (_d, ...args) => {
      if (args.includes('--absolute-git-dir')) return tmp;
      if (args[0] === 'rev-list') return '0';
      return '1111111111111111111111111111111111111111';
    },
    gitOk: async () => true,
    labelledCommits: async () => [],
    lanePlace: async () => place,
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true, ahead: 1, treeDirty: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`,
    laneOf: () => facts.name,
    refreshWorker: async () => place,
    worktreeFingerprint: async () => 'fp',
    recordTested: async (_h, _place, text, _owner, _label, opts) => {
      recordedCalls.push({ text, replyId: opts?.replyId ?? null });
      return recordResult ? { ...recordResult, replyId: opts?.replyId ?? null } : null;
    },
  });
  const handle = {
    state: { transcript: [] },
    logPath: join(tmp, 'transcript.md'),
    board: { name: facts.name, dir: tmp },
    say: () => {},
    screen: {},
    shop: { log: [], lanes: new Map() },
    totals: {},
    usage: { addUsage: (a) => a, formatUsage: () => '', agentUsageLine: () => '[usage]' },
    worker: { name: 'W', provider: 'claude', turn: async () => workerReply },
  };
  const sendAndWait = async (text) => {
    let resolveDone;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const err = await workshop.sendWorkbenchInstruction(handle, text, undefined, { strict: true, onDone: resolveDone });
    assert.equal(err, undefined);
    return done;
  };

  // 1. Accepted failing Tested: line -> onDone receives tested with the logged worker reply's id.
  workerReply = 'Failed: test/x.test.mjs: bad\nTested: 1111111111111111111111111111111111111111 with main 1111111111111111111111111111111111111111: tests failed';
  recordResult = { version: 1, result: 'failed', failed: ['test/x.test.mjs: bad'], at: '2026-12-15T10:00:00.000Z' };
  const done1 = await sendAndWait('First task');
  assert.deepEqual(notes.filter((n) => n.err), []);
  assert.equal(done1.error, null);
  assert.equal(done1.tested?.result, 'failed');
  assert.deepEqual(done1.tested?.failed, ['test/x.test.mjs: bad']);
  assert.ok(done1.tested?.replyId);
  assert.ok(handle.shop.log.some((m) => m.id === done1.tested.replyId && m.speaker === 'W'));
  assert.equal(recordedCalls.at(-1)?.replyId, done1.tested.replyId);

  // 2. Subsequent task with no accepted Tested: line -> onDone receives tested: null (never inherits task 1's failure).
  workerReply = 'Checked status; made no changes.';
  recordResult = null;
  const done2 = await sendAndWait('Second task');
  assert.equal(done2.error, null);
  assert.equal(done2.tested, null);
});

test('workshop: a rollback report goes to a left board\'s own transcript only when its worker was detached (a seat), and to the context when the worker was only replaced', async (t) => {
  const reports = [];
  const rollbackTurn = async () => 'Reverted.\nRollback ready: ' + '1'.repeat(40);
  // Replaced without detaching (Reload, a settings change): no seat, so no left board.
  const replaced = makeSwitchFixture(t, { turn: rollbackTurn, onRollbackReport: (_c, rollback, _e, left) => reports.push({ case: 'replaced', rollback, left }) });
  const r1 = { name: '2026-12-12-alpha', task: 'roll back', status: 'queued', report: null, commit: null };
  replaced.workshop.queueWork(replaced.handle, 'roll back', null, r1);
  await replaced.enteredTurn;
  replaced.handle.worker = { name: 'W', provider: 'claude', turn: async () => 'never' };
  replaced.releaseTurn();
  await replaced.handle.workQueue;

  // Detached while it ran (New discussion, Resume…): its seat names the board's transcript.
  const detached = makeSwitchFixture(t, { turn: rollbackTurn, onRollbackReport: (_c, rollback, _e, left) => reports.push({ case: 'detached', rollback, left }) });
  const r2 = { name: '2026-12-12-alpha', task: 'roll back', status: 'queued', report: null, commit: null };
  detached.workshop.queueWork(detached.handle, 'roll back', null, r2);
  await detached.enteredTurn;
  detached.workshop.boardsWorkshop.leaveBoardWorker(detached.handle, { key: 'worker:W', origin: '2026-12-12-alpha', board: { name: '2026-12-12-alpha' },
    logPath: detached.alphaLog, brainstorm: false, workbench: false });
  detached.releaseTurn();
  await detached.handle.workQueue;

  assert.deepEqual(reports.map((r) => [r.case, r.rollback.status, r.left]), [
    ['replaced', 'running', null],
    ['detached', 'running', { logPath: detached.alphaLog }],
  ]);
});

test('workshop: interrupted notices are told (and reported to Boards by id) only once a worker starts, so Stop now during worktree preparation keeps them', async (t) => {
  let interrupted = [{ id: 'old', task: 'Earlier task cut off' }, { id: 'gone', task: 'Stopped task', stopped: true, reported: true }];
  const told = [], prompts = [];
  let preparing = null, release = null;
  const f = makeSwitchFixture(t, {
    turn: async () => 'done',
    prepared: async () => { if (preparing) { const p = preparing; preparing = null; p(); await new Promise((r) => { release = r; }); } },
    records: {
      taskStarted: () => ({ at: '2026-12-16T10:00:00.000Z', interrupted: interrupted.map((r) => ({ ...r })) }),
      interruptedTold: (_ctx, _name, ids) => { told.push(ids); interrupted = interrupted.filter((r) => !ids.includes(r.id)); },
    },
  });
  f.handle.worker.turn = async (prompt) => { prompts.push(prompt); return 'done'; };
  // Stop now while its worktree is prepared: its worker never starts, and Boards is told nothing.
  const inPreparation = new Promise((r) => { preparing = r; });
  f.workshop.queueWork(f.handle, 'First task');
  await inPreparation;
  f.workshop.stopWorker(f.handle, 'now');
  release();
  await f.handle.workQueue;
  assert.deepEqual(prompts, []);
  assert.deepEqual(told, []);

  // The next task's worker is told about both (Stop now's too), and Boards then learns which, by id.
  f.workshop.queueWork(f.handle, 'Second task');
  await f.handle.workQueue;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Your previous instruction "Earlier task cut off" was interrupted by a Restart, Quit or a crash/);
  assert.match(prompts[0], /Your previous instruction "Stopped task" was stopped by the User \(Stop now\)/);
  assert.deepEqual(told, [['old', 'gone']]);
});

// Boards' workshopBoards calls for the auto dev report loop, on a real Boards without ui.mjs.
function makeReportPortBoards(t, { boardsWorkshop = idleBoardsWorkshop() } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'workshop-boards-port-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const rounds = [];
  const contexts = [];
  const boards = createBoards({
    boardKinds, checkpointsStore, workerFacts: {}, boardsWorkshop,
    siblings: () => contexts,
    ownerOf: (c) => c.board?.name ?? 'room',
    originLabel: (c) => c.board?.name ?? 'brainstorm',
    runRound: async (text, ctx, opts) => { rounds.push({ text, ctx, opts }); return 'round'; },
    note: () => {}, showHeader: () => {}, log: () => {}, toScreen: () => {},
  });
  const makeCtx = (name) => {
    const c = { cwd, board: name ? { name, dir: join(cwd, 'discussions', name) } : null, state: { transcript: [], seen: new Map() }, screen: { worker: [] } };
    contexts.push(c);
    return c;
  };
  return { cwd, boards, port: boards.workshopBoards, rounds, makeCtx };
}

test('workshopBoards: showsBoard answers whether a task\'s board is still the one a context shows; startReportRound starts its Worker report round', async (t) => {
  const { port, rounds, makeCtx } = makeReportPortBoards(t);
  const alpha = makeCtx('2026-12-16-alpha');
  assert.equal(port.showsBoard(alpha, '2026-12-16-alpha'), true);
  assert.equal(port.showsBoard(alpha, '2026-12-16-beta'), false);
  alpha.board = { name: '2026-12-16-beta', dir: '/beta' }; // switched
  assert.equal(port.showsBoard(alpha, '2026-12-16-alpha'), false);

  const run = { status: 'running' };
  assert.equal(await port.startReportRound(alpha, 'Implemented.', { run }), 'round');
  assert.equal(await port.startReportRound(alpha, 'Retried.'), 'round');
  assert.deepEqual(rounds.map((r) => [r.text, r.ctx === alpha, r.opts]), [
    ['Implemented.', true, { speaker: 'Worker report', run }],
    ['Retried.', true, { speaker: 'Worker report', run: null }],
  ]);
});

test('workshopBoards: each task transition updates the board\'s one room-wide record and saves it to its checkpoint; Workshop keeps only copies and ids', (t) => {
  const { boards, port, makeCtx } = makeReportPortBoards(t);
  const name = '2026-12-16-records';
  const a = makeCtx(name), b = makeCtx(null);
  const saved = () => boards.readCheckpoint(a, name).work;
  const r1 = { id: 'r1', task: 'implement', at: '2026-12-16T10:00:00.000Z' };
  const r2 = { id: 'r2', task: 'retry', at: '2026-12-16T10:01:00.000Z' };
  port.taskQueued(a, name, r1);
  port.taskQueued(b, name, r2, { first: true }); // a retry goes first, from any context of the room
  r1.task = 'changed by Workshop';
  assert.deepEqual(saved().queued.map((r) => [r.id, r.task]), [['r2', 'retry'], ['r1', 'implement']], 'saved copies, a retry first');
  assert.equal(boards.readCheckpoint(a, name).fresh, true);

  // Started: copies of its start time and of every interrupted record (Stop now's, though reported, too).
  boards.workOf(a, name).interrupted.push({ id: 'old', task: 'cut off' }, { id: 'gone', task: 'stopped', stopped: true, reported: true });
  const started = port.taskStarted(a, name, { id: 'r2', task: 'retry', at: r2.at }, { lane: 'lane-a' });
  assert.deepEqual(started.interrupted.map((r) => r.id), ['old', 'gone']);
  started.interrupted[0].task = 'not the record';
  assert.equal(boards.workOf(a, name).interrupted[0].task, 'cut off');
  assert.deepEqual(saved().queued.map((r) => r.id), ['r1']);
  assert.deepEqual({ ...saved().running, at: undefined }, { id: 'r2', task: 'retry', at: undefined, before: null, lane: 'lane-a' });
  assert.equal(saved().running.at, started.at);
  port.taskBase(a, name, 'other', 'x'.repeat(40)); // not the running one: ignored
  port.taskBase(a, name, 'r2', 'b'.repeat(40));
  assert.equal(saved().running.before, 'b'.repeat(40));
  port.interruptedTold(a, name, ['gone']);
  assert.deepEqual(saved().interrupted.map((r) => r.id), ['old']);

  // Ended: stopped by the User (already reported), by Quit or Restart, or done.
  port.taskEnded(a, name, 'r2', { stopped: true });
  assert.equal(saved().running, null);
  assert.deepEqual(saved().interrupted.at(-1), { ...boards.workOf(a, name).interrupted.at(-1), id: 'r2', stopped: true, reported: true });
  port.taskStarted(a, name, r1);
  port.taskEnded(a, name, 'r1', { interrupted: true });
  assert.deepEqual(saved().interrupted.map((r) => [r.id, !!r.reported]), [['old', false], ['r2', true], ['r1', false]]);
  port.taskQueued(a, name, { id: 'r3', task: 'done', at: r1.at });
  port.taskStarted(a, name, { id: 'r3', task: 'done', at: r1.at });
  port.taskEnded(a, name, 'r3');
  assert.equal(saved().interrupted.length, 3);
  assert.equal(saved().running, null);

  // Dropped before it started (reported on Resume) or cancelled by a stop (reported at once).
  port.taskQueued(a, name, { id: 'r4', task: 'dropped', at: r1.at });
  port.taskQueued(a, name, { id: 'r5', task: 'cancelled', at: r1.at });
  port.taskNotStarted(a, name, 'r4');
  port.taskCancelled(a, name, 'r5');
  assert.deepEqual(saved().queued, []);
  assert.deepEqual(saved().notStarted.map((r) => r.id), ['r4']);

  // A failed strict save on queueing leaves no record behind, and throws.
  const dir = dirname(checkpointsStore.checkpointFile(a.cwd, name));
  chmodSync(dir, 0o500);
  t.after(() => chmodSync(dir, 0o700));
  assert.throws(() => port.taskQueued(a, name, { id: 'r6', task: 'unsaved', at: r1.at }), /EACCES|EPERM/);
  chmodSync(dir, 0o700);
  assert.deepEqual(boards.workOf(a, name).queued, []);
  assert.deepEqual(saved().queued, []);
});

test('workshopBoards: the board a context shows (owner, label, closing), the open contexts, and the open context a worktree owner record names', (t) => {
  const { port, makeCtx } = makeReportPortBoards(t);
  const alpha = makeCtx('2026-12-16-alpha'), empty = makeCtx(null);
  const brainstorm = makeCtx(null);
  Object.assign(brainstorm.state, { brainstorm: true, brainstormId: 'b1' });
  mkdirSync(alpha.board.dir, { recursive: true });
  assert.equal(port.boardOwner(alpha), '2026-12-16-alpha');
  assert.equal(port.boardLabel(alpha), '2026-12-16-alpha');
  assert.equal(port.boardOwner(empty), 'room');
  assert.equal(port.boardLabel(empty), 'brainstorm');
  assert.deepEqual(port.openContexts(alpha), [alpha, empty, brainstorm]);

  assert.equal(port.boardClosing(alpha), false);
  assert.equal(port.isClosing(alpha, '2026-12-16-alpha'), false);
  alpha.boardsRoom.closing.set('2026-12-16-alpha', { waiting: true });
  assert.equal(port.boardClosing(alpha), true);
  assert.equal(port.boardClosing(empty), false);

  assert.equal(port.recordOwnerContext(empty, { label: '2026-12-16-alpha' }), alpha);
  assert.equal(port.recordOwnerContext(empty, { label: 'brainstorm', brainstormId: 'b1' }), brainstorm);
  assert.equal(port.recordOwnerContext(empty, { label: 'brainstorm', brainstormId: 'other' }), null);
  alpha.stopped = true;
  assert.equal(port.recordOwnerContext(empty, { label: '2026-12-16-alpha' }), null, 'a stopped context is not the owner');
});

test('workshop: a first workbench send opens the workbench through workshopBoards and reads its new folder and transcript from refreshed board facts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'workshop-wb-open-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opened = [];
  let f;
  f = makeWorkshopFixture({ kind: 'workbench', hasWorker: true, allowsAutoDev: false, started: false, name: null, dir: null, logPath: null,
    owner: 'no discussion:x', label: 'no discussion', root }, {
    openWorkbench: async (ctx, text, folder) => {
      opened.push({ ctx, text, folder });
      const dir = join(root, 'discussions', '2026-12-16-wb');
      f.setFacts({ name: '2026-12-16-wb', dir, logPath: join(dir, 'transcripts', 'session.md'), owner: '2026-12-16-wb', label: '2026-12-16-wb' });
      return true;
    },
  });
  // Attachments staged before the board existed move with it (`folder`); none is placed again.
  const placed = [];
  const staged = { folder: '/staging', placeIn: (dir) => { placed.push(dir); return 'never'; }, removeFrom: () => {} };
  assert.equal(await f.workshop.sendWorkbenchInstruction(f.handle, 'Build it', staged), undefined);
  assert.deepEqual(opened.map((o) => [o.ctx === f.handle, o.text, o.folder]), [[true, 'Build it', '/staging']]);
  assert.deepEqual(placed, []);
  const lane = f.workshop.workerLane(f.handle, '2026-12-16-wb');
  assert.deepEqual(lane.tasks.map((x) => [x.text, x.owner, x.label]), [['Build it', '2026-12-16-wb', '2026-12-16-wb']]);
  assert.deepEqual(f.persisted, ['2026-12-16-wb']);

  // Open again (now started): attachments go into the open workbench's files/ folder.
  const again = [];
  const staged2 = { folder: '/staging2', placeIn: (dir) => { again.push(dir); return 'Second, with files'; }, removeFrom: () => {} };
  await f.workshop.sendWorkbenchInstruction(f.handle, 'Second', staged2);
  assert.equal(opened.length, 1);
  assert.deepEqual(again, [join(f.getFacts().dir, 'files')]);

  // Opening fails: nothing is queued.
  const g = makeWorkshopFixture({ kind: 'workbench', hasWorker: true, name: null, dir: null, logPath: null, root }, { openWorkbench: async () => false });
  assert.equal(await g.workshop.sendWorkbenchInstruction(g.handle, 'x', undefined, { strict: true }), "Couldn't create the workbench folder or transcript.");
  assert.equal(g.lanePlaceCalls.length, 0);
});

test('workshop: lane recovery reads the worktree owner record and holds the lane for the open board it names, through real Boards and Workshop ports', async (t) => {
  let workshop;
  const port = new Proxy({}, { get: (_, name) => (...args) => workshop.boardsWorkshop[name](...args) });
  const { cwd, boards, makeCtx } = makeReportPortBoards(t, { boardsWorkshop: port });
  const name = '2026-12-16-held';
  const gitDir = join(cwd, 'git-held');
  mkdirSync(gitDir, { recursive: true });
  const before = 'a'.repeat(40);
  const place = { path: join(cwd, 'tree'), branch: `worker/${name}`, lane: name };
  writeFileSync(join(gitDir, 'agent-room-task.json'), JSON.stringify({ version: 1, root: cwd, label: name, task: 'implement', before }));
  const notes = [];
  workshop = createWorkshop({
    boards: boards.workshopBoards,
    appendTranscript: appendToTranscript,
    toScreen: () => {}, out: () => {}, red: (s) => s, bold: (s) => s, dim: (s) => s,
    note: (_c, text, error = false) => { notes.push({ text, error }); }, showHeader: () => {},
    firstLine: (s) => String(s ?? '').split('\n', 1)[0], clock: () => '00:00', log: () => {}, saveSettings: () => {}, refreshQuota: async () => {},
    defaultInstructions, defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
    real: (p) => p, git: async (_d, ...args) => (args[1] === '--absolute-git-dir' ? gitDir : ''), gitOk: async () => true, labelledCommits: async () => [],
    lanePlace: async () => place, existingLanes: async () => [], worktreeStatus: async () => ({ exists: true, treeDirty: true }),
    workerGitFacts: async () => ({}), checkWorkerReport: () => [], NOTES: '.worker-notes', WORKER_BRANCH: 'worker/main',
    plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`, laneOf: (c) => c.board?.name ?? null,
    refreshWorker: async () => ({}), worktreeFingerprint: async () => '', recordTested: async () => {},
  });
  const held = makeCtx(name);
  const other = makeCtx('2026-12-16-other');
  mkdirSync(held.board.dir, { recursive: true });

  assert.equal(await workshop.recoverWorkerOwner(other, name), true);
  const lane = workshop.workerLane(other, name);
  assert.equal(lane.blockedBy.origin, held, 'the open context the record names');
  assert.deepEqual([lane.blockedBy.owner, lane.blockedBy.label, lane.blockedBy.task, lane.blockedBy.before], [name, name, 'implement', before]);
  assert.match(workshop.workerHold(held), /its worker edits from "implement" are unresolved/);
  assert.equal(workshop.workerHold(other), null);
  assert.ok(notes.some((n) => n.error && /the worker lane of \[2026-12-16-held\] holds them/.test(n.text)));
});
