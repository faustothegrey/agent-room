import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createQueue, parseJobMarkdown, serializeJobMarkdown } from '../src/queue.mjs';
import * as boardKinds from '../src/board-kinds.mjs';
import { createBoards } from '../src/boards.mjs';
import { createRoutes } from '../src/docs-routes.mjs';
import { parseSayInput } from '../src/screen-events.mjs';

function makeTempRoom(t, { dataAnalysis = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agent-room-queue-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'agent-room-queue-state-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  if (dataAnalysis) {
    writeFileSync(join(root, 'room.md'), '---\ntype: data-analysis\n---\n\nData room.\n');
  }
  return { root, queueStateFile: join(stateDir, 'queue.json') };
}

function writeAgentJob(root, filename, content) {
  const dir = join(root, 'discussions', 'queue');
  mkdirSync(dir, { recursive: true });
  const full = join(dir, filename);
  writeFileSync(full, content);
  return full;
}

test('concurrent agent add during user reorder keeps both the move and the new job at the bottom without rewriting agent files', async (t) => {
  const room = makeTempRoom(t);
  const rawA = '---\nkind: sprint\ntitle: Job A\nwhy: First reason\nfrom: discussions/2026-12-10-source\nby: Claude\ndate: 2026-12-10\n---\n\nOpening A\n';
  const rawB = '---\nkind: research\ntitle: Job B\nwhy: Second reason\nfrom: discussions/2026-12-11-source\nby: Codex\ndate: 2026-12-11\ndeep: true\n---\n\nOpening B\n';
  const rawC = '---\nkind: brainstorm\ntitle: Job C\nwhy: Third reason\ndate: 2026-12-12\n---\n\nOpening C\n';
  const fileA = writeAgentJob(room.root, 'a.md', rawA);
  const fileB = writeAgentJob(room.root, 'b.md', rawB);
  const fileC = writeAgentJob(room.root, 'c.md', rawC);

  const q = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  assert.deepEqual(q.listJobs(room).map((j) => j.id), ['a.md', 'b.md', 'c.md']);

  // Agent drops a new job file concurrently while the User moves C above B (based on [a, b, c]).
  const rawD = '---\nkind: workbench\ntitle: Job D\nwhy: Agent follow-up\nfrom: discussions/2026-12-12-other\nby: Agy\ndate: 2026-12-12\n---\n\n/fix the thing\n';
  const fileD = writeAgentJob(room.root, 'd.md', rawD);

  const res = await q.saveQueue(room, { action: 'reorder', order: ['a.md', 'c.md', 'b.md'] });
  assert.deepEqual(res.jobs.map((j) => j.id), ['a.md', 'c.md', 'b.md', 'd.md']);

  // None of the agent-created files were rewritten.
  assert.equal(readFileSync(fileA, 'utf8'), rawA);
  assert.equal(readFileSync(fileB, 'utf8'), rawB);
  assert.equal(readFileSync(fileC, 'utf8'), rawC);
  assert.equal(readFileSync(fileD, 'utf8'), rawD);

  // Order survives a reload (fresh createQueue instance reading the same state file).
  const reloaded = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  const afterReload = reloaded.listJobs(room);
  assert.deepEqual(afterReload.map((j) => j.id), ['a.md', 'c.md', 'b.md', 'd.md']);
  assert.deepEqual(afterReload[2].researchKind, { deep: true, theoretical: false });
  assert.deepEqual(afterReload[0].researchKind, { deep: false, theoretical: false });
});

test('Start removes the job only on acceptance; create-board -> fail-send -> reload -> retry sends to the same board without creating a duplicate', async (t) => {
  const room = makeTempRoom(t);
  const jobFile = writeAgentJob(
    room.root,
    '2026-12-12-follow-up.md',
    serializeJobMarkdown({
      kind: 'sprint',
      title: 'Follow-up sprint',
      why: 'Test retry safety',
      from: 'discussions/2026-12-12-origin',
      by: 'Claude',
      date: '2026-12-12',
      body: 'Start implementing the retry-safe queue.',
    }),
  );

  const createdBoards = [];
  const delivered = [];
  let shouldFailSend = true;

  const makeBoardsPort = () => ({
    roomType: () => 'app',
    async startQueueJob(_room, { job, pendingBoardRef, onBoardCreated }) {
      let boardRef = pendingBoardRef;
      if (!boardRef) {
        boardRef = `discussions/2026-12-12-follow-up-sprint-${createdBoards.length + 1}`;
        mkdirSync(join(room.root, boardRef), { recursive: true });
        createdBoards.push(boardRef);
        onBoardCreated(boardRef);
      }
      if (shouldFailSend) {
        throw new Error('Board rejected the opening text');
      }
      delivered.push({ boardRef, text: job.body });
      return { boardRef, url: `/r/test/__room` };
    },
  });

  const q1 = createQueue({ boardKinds, boards: makeBoardsPort() });

  // Attempt 1: board is created, then sending fails -> job MUST stay queued and state records pendingBoard.
  await assert.rejects(
    () => q1.saveQueue(room, { action: 'start', id: '2026-12-12-follow-up.md' }),
    /Board rejected the opening text/,
  );
  assert.equal(createdBoards.length, 1);
  assert.equal(existsSync(jobFile), true, 'job file stays when send fails');
  assert.equal(q1.listJobs(room)[0].pendingBoard, createdBoards[0]);

  // Simulate a reload: brand-new queue instance reads the persisted state file.
  shouldFailSend = false;
  const q2 = createQueue({ boardKinds, boards: makeBoardsPort() });
  assert.equal(q2.listJobs(room)[0].pendingBoard, createdBoards[0]);

  // Attempt 2 (retry after reload): sends to the SAME board without creating a duplicate, then deletes the job.
  const started = await q2.saveQueue(room, { action: 'start', id: '2026-12-12-follow-up.md' });
  assert.equal(started.ok, true);
  assert.equal(started.boardRef, createdBoards[0]);
  assert.equal(createdBoards.length, 1, 'no duplicate board was created');
  assert.deepEqual(delivered, [{ boardRef: createdBoards[0], text: 'Start implementing the retry-safe queue.' }]);
  assert.equal(existsSync(jobFile), false, 'job file deleted only after acceptance');
  assert.deepEqual(q2.listJobs(room), []);
  assert.deepEqual(q2.readState(room).pending, {});
});

test('discussions/queue/ never appears as a board in listedBoards', (t) => {
  const room = makeTempRoom(t);
  writeAgentJob(room.root, '2026-12-12-item.md', '---\nkind: sprint\ntitle: Queued\n---\n\nHello\n');
  mkdirSync(join(room.root, 'discussions', '2026-12-12-real-sprint'), { recursive: true });
  mkdirSync(join(room.root, 'brainstorms', '2026-12-12-real-idea'), { recursive: true });

  const boards = createBoards({
    boardKinds,
    checkpointsModule: {
      checkpointPath: () => '', readCheckpoint: () => null, writeCheckpoint: () => {},
      deleteCheckpoint: () => {}, checkpoints: () => [], readClosed: () => [],
      setClosed: () => {}, renameClosed: () => {}, readMerged: () => [],
      writeMerged: () => {}, recordMerged: () => {}, clearMerged: () => {},
      readResearchStats: () => ({}), writeResearchStats: () => {},
      recordResearchLap: () => {}, moveResearchStats: () => {}, deleteResearchStats: () => {},
    },
    lanes: {
      baseKey: () => 'k', pad: (n) => String(n).padStart(2, '0'), clock: () => '00:00',
      workerGitFacts: async () => ({}), lanePlace: () => ({}),
    },
  });
  const listed = boards.listedBoards({ cwd: room.root });
  assert.deepEqual(
    listed.map((b) => b.path).sort(),
    ['brainstorms/2026-12-12-real-idea', 'discussions/2026-12-12-real-sprint'],
  );
  assert.ok(!listed.some((b) => b.path.includes('queue')));
});

test('add, edit, drop, research defaults, and room-type creation rules', async (t) => {
  const appRoom = makeTempRoom(t);
  const appQ = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  t.after(() => appQ.stopWatcher(appRoom));

  // App room refuses analysis jobs.
  await assert.rejects(
    () => appQ.saveQueue(appRoom, { action: 'add', kind: 'analysis', title: 'Nope', body: 'Hello' }),
    /cannot be created in this room/,
  );

  // Add a research job with default Feasibility (neither deep nor theoretical).
  const added = await appQ.saveQueue(appRoom, {
    action: 'add',
    kind: 'research',
    title: 'Check feasibility',
    why: 'Validate approach',
    from: 'discussions/2026-12-12-origin',
    body: 'Is this feasible?',
  });
  assert.equal(added.jobs.length, 1);
  assert.deepEqual(added.jobs[0].researchKind, { deep: false, theoretical: false });

  // Edit it to Deep + Theoretical.
  const edited = await appQ.saveQueue(appRoom, {
    action: 'edit',
    id: added.id,
    kind: 'research',
    title: 'Deep theory check',
    why: 'Updated why',
    from: 'discussions/2026-12-12-origin',
    researchKind: { deep: true, theoretical: true },
    body: 'Investigate deeply.',
  });
  assert.equal(edited.jobs[0].title, 'Deep theory check');
  assert.deepEqual(edited.jobs[0].researchKind, { deep: true, theoretical: true });

  // Drop removes the file.
  const dropped = await appQ.saveQueue(appRoom, { action: 'drop', id: added.id });
  assert.deepEqual(dropped.jobs, []);
  assert.deepEqual(readdirSync(join(appRoom.root, 'discussions', 'queue')), []);

  // Data-analysis room allows analysis and refuses sprint/workbench.
  const daRoom = makeTempRoom(t, { dataAnalysis: true });
  const daQ = createQueue({ boardKinds, boards: { roomType: () => 'data-analysis' } });
  t.after(() => daQ.stopWatcher(daRoom));
  await assert.rejects(
    () => daQ.saveQueue(daRoom, { action: 'add', kind: 'sprint', title: 'No sprint', body: 'Hi' }),
    /cannot be created in this room/,
  );
  const daAdded = await daQ.saveQueue(daRoom, {
    action: 'add',
    kind: 'analysis',
    title: 'Revenue check',
    body: 'Analyze Q4 revenue.',
  });
  assert.equal(daAdded.jobs[0].kind, 'analysis');
});

test('watcher picks up new files dropped into discussions/queue/ without reload', async (t) => {
  const room = makeTempRoom(t);
  let changes = 0;
  let resolveChange;
  const changed = new Promise((r) => { resolveChange = r; });

  const q = createQueue({
    boardKinds,
    boards: { roomType: () => 'app' },
    notify: {
      onChange() {
        changes++;
        resolveChange?.();
      },
    },
  });
  t.after(() => q.stopWatcher(room));

  mkdirSync(join(room.root, 'discussions', 'queue'), { recursive: true });
  q.ensureWatcher(room);
  await new Promise((r) => setTimeout(r, 50));

  writeAgentJob(room.root, '2026-12-12-watched.md', '---\nkind: sprint\ntitle: Watched job\n---\n\nHello watcher\n');
  await Promise.race([
    changed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('watcher timed out')), 2000)),
  ]);
  assert.ok(changes >= 1);
  assert.deepEqual(q.listJobs(room).map((j) => j.title), ['Watched job']);
});

test('HTTP /__queue GET and POST routes enforce same-page checks and return queue data', async (t) => {
  const room = makeTempRoom(t);
  const q = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  t.after(() => q.stopWatcher(room));
  const routes = createRoutes({
    broadcast: () => {},
    resetEvent: () => ({}),
    handleNext: () => false,
    files: { docFiles: () => [], servable: () => null, isViewable: () => false, roomBranch: () => null },
    parseSayInput,
  });

  const screen = {
    clients: new Set(),
    getQueue: () => q.getQueue(room),
    saveQueue: (body) => q.saveQueue(room, body),
  };

  function callRoute(method, body, headers = {}) {
    return new Promise((resolve) => {
      const listeners = {};
      const req = {
        method,
        headers: { host: '127.0.0.1:5566', ...headers },
        on(ev, fn) { listeners[ev] = fn; },
        destroy() {},
      };
      let status = 0;
      let out = '';
      const res = {
        writeHead(s) { status = s; },
        end(chunk = '') { out += chunk; resolve({ status, body: out }); },
      };
      const handled = routes.handleScreen(req, res, new URL('http://127.0.0.1:5566/__queue'), room.root, screen);
      assert.equal(handled, true);
      if (body !== undefined) listeners.data?.(JSON.stringify(body));
      listeners.end?.();
    });
  }

  // GET works.
  const getRes = await callRoute('GET');
  assert.equal(getRes.status, 200);
  assert.deepEqual(JSON.parse(getRes.body), { jobs: [] });

  // POST without JSON content-type is refused.
  const badRes = await callRoute('POST', { action: 'add', kind: 'sprint', title: 'X', body: 'Y' });
  assert.equal(badRes.status, 403);

  // POST with same-page headers adds the job.
  const postRes = await callRoute(
    'POST',
    { action: 'add', kind: 'sprint', title: 'Via HTTP', body: 'Launch me' },
    { 'content-type': 'application/json', origin: 'http://127.0.0.1:5566' },
  );
  assert.equal(postRes.status, 200);
  const parsed = JSON.parse(postRes.body);
  assert.equal(parsed.jobs.length, 1);
  assert.equal(parsed.jobs[0].title, 'Via HTTP');
});

test('parseJobMarkdown handles missing front matter and quoted YAML values', () => {
  const plain = parseJobMarkdown('Just an opening prompt.', { id: '2026-12-12-my-idea.md' });
  assert.equal(plain.kind, 'sprint');
  assert.equal(plain.title, 'my idea');
  assert.equal(plain.body, 'Just an opening prompt.');

  const quoted = parseJobMarkdown('---\nkind: "research"\ntitle: "Fix: colon #1"\nwhy: \'Keep it simple\'\ndeep: true\n---\n\nBody text', { id: 'x.md' });
  assert.equal(quoted.kind, 'research');
  assert.equal(quoted.title, 'Fix: colon #1');
  assert.equal(quoted.why, 'Keep it simple');
  assert.deepEqual(quoted.researchKind, { deep: true, theoretical: false });
  assert.equal(quoted.body, 'Body text');
});

test('real ui.saveQueue start creates a research board with its kind, persists pendingBoard on send failure, and retries after reload without creating a duplicate', async (t) => {
  const room = makeTempRoom(t);
  writeAgentJob(
    room.root,
    '2026-12-12-deep-check.md',
    serializeJobMarkdown({
      kind: 'research',
      title: 'Deep check',
      why: 'Verify end-to-end start',
      from: 'discussions/2026-12-12-origin',
      by: 'Claude',
      date: '2026-12-12',
      researchKind: { deep: true, theoretical: false },
      body: 'Investigate the queue launch path.',
    }),
  );

  const ui1 = await import(`../src/ui.mjs?v=queue-e2e-1-${Date.now()}`);
  const rooms = new Map();
  let failSend = true;
  const sentMessages = [];

  const makeCtx = async (uiMod, contextTag = null) => {
    const ctx = {
      cwd: room.root,
      queueStateFile: room.queueStateFile,
      agentSpecs: 'claude:A',
      workerSpec: 'claude:W',
      board: null,
      state: { transcript: [], seen: new Map() },
      sessions: new Map(),
      totals: {},
      noScreen: true,
      out: () => {},
      print: () => {},
      hub: {
        rooms,
        async addRoom(_cwd, opts) {
          const next = await makeCtx(uiMod, opts.context);
          next.say = (line) => {
            if (failSend) return 'Simulated send failure';
            sentMessages.push({ board: next.board?.name, line });
            return undefined;
          };
          next.screen.say = next.say;
          return { ctx: next, existing: false };
        },
      },
    };
    Object.assign(ctx, await uiMod.load(ctx, `?v=queue-e2e-${Date.now()}`));
    const key = contextTag ? `${ctx.key}#${contextTag}` : ctx.key;
    rooms.set(key, ctx);
    return ctx;
  };

  const rootCtx1 = await makeCtx(ui1);
  t.after(() => {
    for (const c of rooms.values()) c.stopped = true;
  });

  // 1. First Start creates the board with .research deep marker, then send fails -> job remains with pendingBoard.
  await assert.rejects(
    () => ui1.saveQueue(rootCtx1, { action: 'start', id: '2026-12-12-deep-check.md' }),
    /Simulated send failure/,
  );
  const dirsAfterFirst = readdirSync(join(room.root, 'discussions')).filter((n) => n !== 'queue');
  assert.equal(dirsAfterFirst.length, 1);
  const createdName = dirsAfterFirst[0];
  assert.match(readFileSync(join(room.root, 'discussions', createdName, '.research'), 'utf8'), /research deep/);
  assert.equal(ui1.getQueue(rootCtx1).jobs.length, 1);
  assert.equal(ui1.getQueue(rootCtx1).jobs[0].pendingBoard, `discussions/${createdName}`);

  // 2. Simulate a reload (fresh versioned ui.mjs module) and retry Start -> reuses the same board.
  failSend = false;
  const ui2 = await import(`../src/ui.mjs?v=queue-e2e-2-${Date.now()}`);
  // Update existing open sibling's say handler to succeed now.
  for (const c of rooms.values()) {
    if (c.board?.name === createdName) {
      c.say = (line) => { sentMessages.push({ board: c.board?.name, line }); return undefined; };
      c.screen.say = c.say;
    }
  }
  const res = await ui2.saveQueue(rootCtx1, { action: 'start', id: '2026-12-12-deep-check.md' });
  assert.equal(res.ok, true);
  assert.equal(res.boardRef, `discussions/${createdName}`);
  const dirsAfterRetry = readdirSync(join(room.root, 'discussions')).filter((n) => n !== 'queue');
  assert.deepEqual(dirsAfterRetry, [createdName], 'no duplicate board directory was created');
  assert.deepEqual(sentMessages, [{ board: createdName, line: 'Investigate the queue launch path.' }]);
  assert.deepEqual(ui2.getQueue(rootCtx1).jobs, []);
});
