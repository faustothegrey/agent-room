import assert from 'node:assert/strict';
import test from 'node:test';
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
  };

  const workshop = createWorkshop({
    boards,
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
    leftBehind: async () => '',
    rollbackReport: async () => {},
    saveCheckpoint: () => {},
    saveLeftWorker: () => {},
    refreshQuota: async () => {},
    isWorkbenchDir: () => false,
    defaultInstructions: {},
    defaultFormattedTurn: async () => ({ text: '', problems: [], retried: false }),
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
