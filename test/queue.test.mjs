import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkpointDirectory } from '../src/checkpoints.mjs';
import { createQueue, parseQueuedBoardMarkdown, serializeQueuedBoardMarkdown } from '../src/queue.mjs';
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

function writeAgentQueuedBoard(root, filename, content) {
  const dir = join(root, 'discussions', 'queue');
  mkdirSync(dir, { recursive: true });
  const full = join(dir, filename);
  writeFileSync(full, content);
  return full;
}

test('concurrent agent add during user reorder keeps both the move and the new queued board at the bottom without rewriting agent files', async (t) => {
  const room = makeTempRoom(t);
  const rawA = '---\nkind: sprint\ntitle: Board A\nwhy: First reason\nfrom: discussions/2026-12-10-source\nby: Claude\ndate: 2026-12-10\n---\n\nOpening A\n';
  const rawB = '---\nkind: research\ntitle: Board B\nwhy: Second reason\nfrom: discussions/2026-12-11-source\nby: Codex\ndate: 2026-12-11\ndeep: true\n---\n\nOpening B\n';
  const rawC = '---\nkind: brainstorm\ntitle: Board C\nwhy: Third reason\ndate: 2026-12-12\n---\n\nOpening C\n';
  const fileA = writeAgentQueuedBoard(room.root, 'a.md', rawA);
  const fileB = writeAgentQueuedBoard(room.root, 'b.md', rawB);
  const fileC = writeAgentQueuedBoard(room.root, 'c.md', rawC);

  const q = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  assert.deepEqual(q.listQueuedBoards(room).map((b) => b.id), ['a.md', 'b.md', 'c.md']);

  // Agent drops a new queued board file concurrently while the User moves C above B (based on [a, b, c]).
  const rawD = '---\nkind: workbench\ntitle: Board D\nwhy: Agent follow-up\nfrom: discussions/2026-12-12-other\nby: Agy\ndate: 2026-12-12\n---\n\n/fix the thing\n';
  const fileD = writeAgentQueuedBoard(room.root, 'd.md', rawD);

  const res = await q.saveQueue(room, { action: 'reorder', order: ['a.md', 'c.md', 'b.md'] });
  assert.deepEqual(res.queuedBoards.map((b) => b.id), ['a.md', 'c.md', 'b.md', 'd.md']);

  // None of the agent-created files were rewritten.
  assert.equal(readFileSync(fileA, 'utf8'), rawA);
  assert.equal(readFileSync(fileB, 'utf8'), rawB);
  assert.equal(readFileSync(fileC, 'utf8'), rawC);
  assert.equal(readFileSync(fileD, 'utf8'), rawD);

  // Order survives a reload (fresh createQueue instance reading the same state file).
  const reloaded = createQueue({ boardKinds, boards: { roomType: () => 'app' } });
  const afterReload = reloaded.listQueuedBoards(room);
  assert.deepEqual(afterReload.map((b) => b.id), ['a.md', 'c.md', 'b.md', 'd.md']);
  assert.deepEqual(afterReload[2].researchKind, { deep: true, theoretical: false });
  assert.deepEqual(afterReload[0].researchKind, { deep: false, theoretical: false });
});

test('Start removes the queued board only on acceptance; create-board -> fail-send -> reload -> retry sends to the same board without creating a duplicate', async (t) => {
  const room = makeTempRoom(t);
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-follow-up.md',
    serializeQueuedBoardMarkdown({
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
    async startQueuedBoard(_room, { queuedBoard, pendingBoardRef, onBoardCreated }) {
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
      delivered.push({ boardRef, text: queuedBoard.body });
      return { boardRef, url: `/r/test/__room` };
    },
  });

  const q1 = createQueue({ boardKinds, boards: makeBoardsPort() });

  // Attempt 1: board is created, then sending fails -> queued board MUST stay queued and state records pendingBoard.
  const bodyText = 'Start implementing the retry-safe queue.';
  await assert.rejects(
    () => q1.saveQueue(room, { action: 'start', id: '2026-12-12-follow-up.md', expectedBody: bodyText }),
    /Board rejected the opening text/,
  );
  assert.equal(createdBoards.length, 1);
  assert.equal(existsSync(boardFile), true, 'queued board file stays when send fails');
  assert.equal(q1.listQueuedBoards(room)[0].pendingBoard, createdBoards[0]);

  // Simulate a reload: brand-new queue instance reads the persisted state file.
  shouldFailSend = false;
  const q2 = createQueue({ boardKinds, boards: makeBoardsPort() });
  assert.equal(q2.listQueuedBoards(room)[0].pendingBoard, createdBoards[0]);

  // Attempt 2 (retry after reload): sends to the SAME board without creating a duplicate, then deletes the queued board.
  const started = await q2.saveQueue(room, { action: 'start', id: '2026-12-12-follow-up.md', expectedBody: bodyText });
  assert.equal(started.ok, true);
  assert.equal(started.boardRef, createdBoards[0]);
  assert.equal(createdBoards.length, 1, 'no duplicate board was created');
  assert.deepEqual(delivered, [{ boardRef: createdBoards[0], text: 'Start implementing the retry-safe queue.' }]);
  assert.equal(existsSync(boardFile), false, 'queued board file deleted only after acceptance');
  assert.deepEqual(q2.listQueuedBoards(room), []);
  assert.deepEqual(q2.readState(room).pending, {});
});

test('discussions/queue/ never appears as a board in listedBoards', (t) => {
  const room = makeTempRoom(t);
  writeAgentQueuedBoard(room.root, '2026-12-12-item.md', '---\nkind: sprint\ntitle: Queued\n---\n\nHello\n');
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

  // App room refuses analysis boards.
  await assert.rejects(
    () => appQ.saveQueue(appRoom, { action: 'add', kind: 'analysis', title: 'Nope', body: 'Hello' }),
    /cannot be created in this room/,
  );

  // Add a research queued board with default Feasibility (neither deep nor theoretical).
  const added = await appQ.saveQueue(appRoom, {
    action: 'add',
    kind: 'research',
    title: 'Check feasibility',
    why: 'Validate approach',
    from: 'discussions/2026-12-12-origin',
    body: 'Is this feasible?',
  });
  assert.equal(added.queuedBoards.length, 1);
  assert.deepEqual(added.queuedBoards[0].researchKind, { deep: false, theoretical: false });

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
  assert.equal(edited.queuedBoards[0].title, 'Deep theory check');
  assert.deepEqual(edited.queuedBoards[0].researchKind, { deep: true, theoretical: true });

  // Drop removes the file.
  const dropped = await appQ.saveQueue(appRoom, { action: 'drop', id: added.id });
  assert.deepEqual(dropped.queuedBoards, []);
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
  assert.equal(daAdded.queuedBoards[0].kind, 'analysis');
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

  writeAgentQueuedBoard(room.root, '2026-12-12-watched.md', '---\nkind: sprint\ntitle: Watched board\n---\n\nHello watcher\n');
  await Promise.race([
    changed,
    new Promise((_, reject) => setTimeout(() => reject(new Error('watcher timed out')), 2000)),
  ]);
  assert.ok(changes >= 1);
  assert.deepEqual(q.listQueuedBoards(room).map((b) => b.title), ['Watched board']);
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
  assert.deepEqual(JSON.parse(getRes.body), { queuedBoards: [] });

  // POST without JSON content-type is refused.
  const badRes = await callRoute('POST', { action: 'add', kind: 'sprint', title: 'X', body: 'Y' });
  assert.equal(badRes.status, 403);

  // POST with same-page headers adds the queued board.
  const postRes = await callRoute(
    'POST',
    { action: 'add', kind: 'sprint', title: 'Via HTTP', body: 'Launch me' },
    { 'content-type': 'application/json', origin: 'http://127.0.0.1:5566' },
  );
  assert.equal(postRes.status, 200);
  const parsed = JSON.parse(postRes.body);
  assert.equal(parsed.queuedBoards.length, 1);
  assert.equal(parsed.queuedBoards[0].title, 'Via HTTP');
});

test('parseQueuedBoardMarkdown handles missing front matter and quoted YAML values', () => {
  const plain = parseQueuedBoardMarkdown('Just an opening prompt.', { id: '2026-12-12-my-idea.md' });
  assert.equal(plain.kind, 'sprint');
  assert.equal(plain.title, 'my idea');
  assert.equal(plain.body, 'Just an opening prompt.');

  const quoted = parseQueuedBoardMarkdown('---\nkind: "research"\ntitle: "Fix: colon #1"\nwhy: \'Keep it simple\'\ndeep: true\n---\n\nBody text', { id: 'x.md' });
  assert.equal(quoted.kind, 'research');
  assert.equal(quoted.title, 'Fix: colon #1');
  assert.equal(quoted.why, 'Keep it simple');
  assert.deepEqual(quoted.researchKind, { deep: true, theoretical: false });
  assert.equal(quoted.body, 'Body text');
});

test('Start refuses if queued board text changed since preview, and refuses Edit/Drop while starting', async (t) => {
  const room = makeTempRoom(t);
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-confirm.md',
    serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'Confirm me',
      body: 'Original opening text',
    }),
  );

  let releaseStart;
  let startEntered;
  const entered = new Promise((r) => { startEntered = r; });
  let createdCount = 0;

  const q = createQueue({
    boardKinds,
    boards: {
      roomType: () => 'app',
      async startQueuedBoard(_room, { queuedBoard }) {
        createdCount++;
        startEntered?.();
        await new Promise((r) => { releaseStart = r; });
        return { boardRef: 'discussions/2026-12-12-confirm-me', url: '/r/x/__room', alreadyAccepted: false, text: queuedBoard.body };
      },
    },
  });

  // File changes on disk after user opened the Start preview.
  writeFileSync(
    boardFile,
    serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'Confirm me',
      body: 'Updated opening text',
    }),
  );

  await assert.rejects(
    () => q.saveQueue(room, { action: 'start', id: '2026-12-12-confirm.md', expectedBody: 'Original opening text' }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.payload?.changed, true);
      assert.equal(err.payload?.queuedBoard?.body, 'Updated opening text');
      return /changed since you opened Start/i.test(err.message);
    },
  );
  assert.equal(createdCount, 0, 'no board created when preview text is stale');

  // Now confirm with the updated text; while starting, Edit and Drop must be refused.
  const startPromise = q.saveQueue(room, { action: 'start', id: '2026-12-12-confirm.md', expectedBody: 'Updated opening text' });
  await entered;

  await assert.rejects(
    () => q.saveQueue(room, { action: 'edit', id: '2026-12-12-confirm.md', kind: 'sprint', title: 'X', body: 'Y' }),
    /starting and cannot be edited/,
  );
  await assert.rejects(
    () => q.saveQueue(room, { action: 'drop', id: '2026-12-12-confirm.md' }),
    /starting and cannot be dropped/,
  );

  releaseStart();
  const done = await startPromise;
  assert.equal(done.ok, true);
  assert.equal(existsSync(boardFile), false);
});

test('real message path: room ending before transcript recording keeps queued board for retry; retry records and clears', async (t) => {
  const room = makeTempRoom(t);
  const openingText = 'Investigate the real message acceptance path.';
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-deep-check.md',
    serializeQueuedBoardMarkdown({
      kind: 'research',
      title: 'Deep check',
      why: 'Verify real message path',
      from: 'discussions/2026-12-12-origin',
      by: 'Claude',
      date: '2026-12-12',
      researchKind: { deep: true, theoretical: false },
      body: openingText,
    }),
  );

  const ui1 = await import(`../src/ui.mjs?v=queue-real-1-${Date.now()}`);
  const rooms = new Map();
  let drainInput = false;
  let lastCreatedCtx = null;
  let activeHandlePromise = Promise.resolve();

  const makeRealCtx = async (uiMod, contextTag = null) => {
    const queuedLines = [];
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
      input: { closed: false },
      hub: {
        rooms,
        async addRoom(_cwd, opts) {
          const next = await makeRealCtx(uiMod, opts.context);
          lastCreatedCtx = next;
          return { ctx: next, existing: false };
        },
      },
    };
    Object.assign(ctx, await uiMod.load(ctx, `?v=queue-real-${Date.now()}`));
    for (const agent of ctx.room.agents) agent.turn = async () => 'PASS';
    // Real input-queue path: say pushes a line; when draining, handleLine -> handleMessage -> runRound runs.
    ctx.say = (line) => {
      if (ctx.stopped || ctx.input.closed) return 'This room is ending.';
      queuedLines.push(line);
      if (drainInput) {
        activeHandlePromise = new Promise((resolve) => setImmediate(() => {
          const nextLine = queuedLines.shift();
          if (nextLine !== undefined && !ctx.stopped) {
            for (const agent of ctx.room.agents) agent.turn = async () => 'PASS';
            uiMod.handleLine(nextLine, ctx).catch(() => {}).finally(resolve);
          } else {
            resolve();
          }
        }));
      }
      return undefined;
    };
    ctx.screen.say = (line) => ctx.say(line);
    const key = contextTag ? `${ctx.key}#${contextTag}` : ctx.key;
    rooms.set(key, ctx);
    return ctx;
  };

  const rootCtx1 = await makeRealCtx(ui1);
  t.after(() => {
    for (const c of rooms.values()) c.stopped = true;
  });

  // 1. Start queues the line in memory, then the room ends BEFORE runRound records it in the transcript.
  const firstAttempt = ui1.saveQueue(rootCtx1, {
    action: 'start',
    id: '2026-12-12-deep-check.md',
    expectedBody: openingText,
  });
  // Wait for the beside board to be created and queueAcceptWaiter registered.
  while (!lastCreatedCtx?.queueAcceptWaiter) await new Promise((r) => setTimeout(r, 10));
  const createdName = lastCreatedCtx.board.name;
  assert.match(readFileSync(join(room.root, 'discussions', createdName, '.research'), 'utf8'), /research deep/);
  // End the board before its input loop processes the queued line (unresolved in-flight `sending`).
  lastCreatedCtx.stopped = true;
  lastCreatedCtx.input.closed = true;
  await ui1.ended(lastCreatedCtx);

  await assert.rejects(() => firstAttempt, /room ended before the board recorded the opening message/i);
  assert.equal(existsSync(boardFile), true, 'queued board file stays when room ends before transcript recording');
  assert.equal(ui1.getQueue(rootCtx1).queuedBoards[0].pendingBoard, `discussions/${createdName}`);
  assert.equal(ui1.getQueue(rootCtx1).queuedBoards[0].pendingStatus, 'sending');

  // 2. Simulate restart (fresh rooms map + fresh versioned ui.mjs) with the queued board still marked `sending`.
  rooms.clear();
  drainInput = true;
  const ui2 = await import(`../src/ui.mjs?v=queue-real-2-${Date.now()}`);
  const rootCtx2 = await makeRealCtx(ui2);

  // First Start without forceResend must send nothing and report ambiguous `sending` with boardRef.
  await assert.rejects(
    () => ui2.saveQueue(rootCtx2, {
      action: 'start',
      id: '2026-12-12-deep-check.md',
      expectedBody: openingText,
    }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.payload?.ambiguous, true);
      assert.equal(err.payload?.boardRef, `discussions/${createdName}`);
      return /may already have been sent/i.test(err.message);
    },
  );
  assert.equal(existsSync(boardFile), true, 'ambiguous sending does not clear queued board');

  // Explicit Send again (forceResend: true) sends once to the SAME board and clears once recorded.
  const res = await ui2.saveQueue(rootCtx2, {
    action: 'start',
    id: '2026-12-12-deep-check.md',
    expectedBody: openingText,
    forceResend: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.alreadyAccepted, false);
  assert.equal(res.boardRef, `discussions/${createdName}`);
  const dirsAfterRetry = readdirSync(join(room.root, 'discussions')).filter((n) => n !== 'queue');
  assert.deepEqual(dirsAfterRetry, [createdName], 'no duplicate board directory was created');
  assert.equal(existsSync(boardFile), false, 'queued board deleted once transcript recorded the opening message');

  // Verify the opening message is actually recorded in the board's transcript file on disk.
  const tDir = join(room.root, 'discussions', createdName, 'transcripts');
  const transcripts = readdirSync(tDir).map((f) => readFileSync(join(tDir, f), 'utf8')).join('\n');
  assert.ok(transcripts.includes(`**User**\n\n${openingText}\n\n`), 'opening message recorded on disk');
  await activeHandlePromise;
});

test('restart after accepted: retry clears discussion and workbench queued boards without resending', async (t) => {
  const room = makeTempRoom(t);
  const discText = 'Already recorded discussion prompt.';
  const discBoard = '2026-12-12-already-recorded';
  const discBoardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-already-recorded.md',
    serializeQueuedBoardMarkdown({ kind: 'sprint', title: 'Already recorded', body: discText }),
  );

  const wbText = 'Already accepted workbench instruction.';
  const wbBoard = '2026-12-12-already-wb';
  const wbBoardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-already-wb.md',
    serializeQueuedBoardMarkdown({ kind: 'workbench', title: 'Already wb', body: wbText }),
  );

  // Persist explicit `accepted` launch state as if agent-room restarted right after acceptance, before deleting the queued board files.
  writeFileSync(
    room.queueStateFile,
    JSON.stringify({
      version: 1,
      root: room.root,
      order: ['2026-12-12-already-recorded.md', '2026-12-12-already-wb.md'],
      pending: {
        '2026-12-12-already-recorded.md': { boardRef: `discussions/${discBoard}`, kind: 'sprint', status: 'accepted', at: '2026-12-12T18:00:00.000Z' },
        '2026-12-12-already-wb.md': { boardRef: `discussions/${wbBoard}`, kind: 'workbench', status: 'accepted', at: '2026-12-12T18:00:00.000Z' },
      },
    }),
  );

  const ui = await import(`../src/ui.mjs?v=queue-restart-accepted-${Date.now()}`);
  const rooms = new Map();
  let addRoomCalls = 0;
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
      async addRoom() { addRoomCalls++; throw new Error('should not open/create a board to resend'); },
    },
  };
  Object.assign(ctx, await ui.load(ctx, `?v=queue-restart-accepted-${Date.now()}`));
  rooms.set(ctx.key, ctx);

  // Retry discussion queued board -> clears without resending or creating a duplicate.
  const discRes = await ui.saveQueue(ctx, {
    action: 'start',
    id: '2026-12-12-already-recorded.md',
    expectedBody: discText,
  });
  assert.equal(discRes.ok, true);
  assert.equal(discRes.alreadyAccepted, true);
  assert.equal(discRes.boardRef, `discussions/${discBoard}`);
  assert.equal(existsSync(discBoardFile), false);
  assert.equal(addRoomCalls, 0);

  // Retry workbench queued board -> clears without resending or creating a duplicate.
  const wbRes = await ui.saveQueue(ctx, {
    action: 'start',
    id: '2026-12-12-already-wb.md',
    expectedBody: wbText,
  });
  assert.equal(wbRes.ok, true);
  assert.equal(wbRes.alreadyAccepted, true);
  assert.equal(wbRes.boardRef, `discussions/${wbBoard}`);
  assert.equal(existsSync(wbBoardFile), false);
  assert.equal(addRoomCalls, 0);
  assert.deepEqual(ui.getQueue(ctx).queuedBoards, []);
});

test('explicit refusal rejects queueAcceptWaiter, clears starting and sending so ordinary retry needs no forceResend', async (t) => {
  const room = makeTempRoom(t);
  const openingText = '@A Start with a disabled agent.';
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-refused.md',
    serializeQueuedBoardMarkdown({ kind: 'sprint', title: 'Refused sprint', body: openingText }),
  );

  const ui = await import(`../src/ui.mjs?v=queue-refused-${Date.now()}`);
  const rooms = new Map();
  let activeHandlePromise = Promise.resolve();

  const makeCtx = async (contextTag = null) => {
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
      input: { closed: false },
      hub: {
        rooms,
        async addRoom(_cwd, opts) {
          const next = await makeCtx(opts.context);
          // Disable agent A so room.round's selectFor refuses @A without recording the message.
          next.state.disabledAgents = ['A'];
          return { ctx: next, existing: false };
        },
      },
    };
    Object.assign(ctx, await ui.load(ctx, `?v=queue-refused-${Date.now()}`));
    ctx.say = (line) => {
      activeHandlePromise = new Promise((resolve) => setImmediate(() => {
        for (const agent of ctx.room.agents) agent.turn = async () => 'PASS';
        ui.handleLine(line, ctx).catch(() => {}).finally(resolve);
      }));
      return undefined;
    };
    ctx.screen.say = (line) => ctx.say(line);
    const key = contextTag ? `${ctx.key}#${contextTag}` : ctx.key;
    rooms.set(key, ctx);
    return ctx;
  };

  const rootCtx = await makeCtx();
  t.after(() => { for (const c of rooms.values()) c.stopped = true; });

  await assert.rejects(
    () => ui.saveQueue(rootCtx, { action: 'start', id: '2026-12-12-refused.md', expectedBody: openingText }),
    /Unknown agent "@A"/,
  );
  await activeHandlePromise;

  assert.equal(existsSync(boardFile), true, 'queued board file stays queued when refused');
  const queuedBoards = ui.getQueue(rootCtx).queuedBoards;
  assert.equal(queuedBoards.length, 1);
  assert.equal(queuedBoards[0].starting, false, 'starting flag is cleared after refusal');
  assert.equal(queuedBoards[0].pendingStatus, 'created', 'explicit refusal clears sending back to created');

  // Re-enable A and retry without forceResend -> succeeds on the same board.
  for (const c of rooms.values()) c.state.disabledAgents = [];
  const retried = await ui.saveQueue(rootCtx, { action: 'start', id: '2026-12-12-refused.md', expectedBody: openingText });
  await activeHandlePromise;
  assert.equal(retried.ok, true);
  assert.equal(existsSync(boardFile), false);
});

test('transcript text alone (including Review notes + **Scope** heading) never clears a queued board without accepted state', async (t) => {
  const room = makeTempRoom(t);
  const shortText = 'Review notes';
  const boardName = '2026-12-12-review-notes';
  const tDir = join(room.root, 'discussions', boardName, 'transcripts');
  mkdirSync(tDir, { recursive: true });
  writeFileSync(
    join(tDir, 'session-2026-12-12-1815.md'),
    `# Review notes\n\n**User**\n\nReview notes\n\n**Scope**\n\nDetails\n\n**A** (0s)\n\nPASS\n\n`,
  );
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-12-review.md',
    serializeQueuedBoardMarkdown({ kind: 'sprint', title: 'Review notes', body: shortText }),
  );
  writeFileSync(
    room.queueStateFile,
    JSON.stringify({
      version: 1,
      root: room.root,
      order: ['2026-12-12-review.md'],
      pending: {
        '2026-12-12-review.md': { boardRef: `discussions/${boardName}`, kind: 'sprint', status: 'created', at: '2026-12-12T18:15:00.000Z' },
      },
    }),
  );

  const ui = await import(`../src/ui.mjs?v=queue-no-text-match-${Date.now()}`);
  const rooms = new Map();
  let openedExistingBoard = false;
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
      async addRoom() {
        openedExistingBoard = true;
        throw new Error('STOP_AFTER_NOT_CLEARING');
      },
    },
  };
  Object.assign(ctx, await ui.load(ctx, `?v=queue-no-text-match-${Date.now()}`));
  rooms.set(ctx.key, ctx);

  // Must NOT clear the queued board from transcript text; must attempt to open the pending board to send.
  await assert.rejects(
    () => ui.saveQueue(ctx, { action: 'start', id: '2026-12-12-review.md', expectedBody: shortText }),
    /STOP_AFTER_NOT_CLEARING/,
  );
  assert.equal(openedExistingBoard, true, 'transcript text alone did not clear the queued board');
  assert.equal(existsSync(boardFile), true);
});

test('ui.getQueue resolves queued board source refs via existing source board resolution', async (t) => {
  const room = makeTempRoom(t);
  mkdirSync(join(room.root, 'discussions', 'archive', '2026-12-10-archived-src'), { recursive: true });
  writeAgentQueuedBoard(
    room.root,
    '2026-12-12-archived.md',
    serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'From archived source',
      from: 'discussions/2026-12-10-archived-src',
      body: 'Follow up.',
    }),
  );
  writeAgentQueuedBoard(
    room.root,
    '2026-12-12-missing.md',
    serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'From missing source',
      from: 'discussions/2026-12-10-does-not-exist',
      body: 'Follow up.',
    }),
  );
  writeAgentQueuedBoard(
    room.root,
    '2026-12-12-none.md',
    serializeQueuedBoardMarkdown({
      kind: 'sprint',
      title: 'No source',
      body: 'Standalone.',
    }),
  );

  const ui = await import(`../src/ui.mjs?v=queue-source-${Date.now()}`);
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
  };
  Object.assign(ctx, await ui.load(ctx, `?v=queue-source-${Date.now()}`));

  const byId = new Map(ui.getQueue(ctx).queuedBoards.map((b) => [b.id, b]));
  assert.deepEqual(byId.get('2026-12-12-archived.md')?.source, {
    status: 'available',
    from: 'discussions/2026-12-10-archived-src',
    ref: 'discussions/archive/2026-12-10-archived-src',
    title: '2026-12-10-archived-src',
    kind: 'sprint',
    url: null,
    peekRef: 'archive/2026-12-10-archived-src',
  });
  assert.deepEqual(byId.get('2026-12-12-missing.md')?.source, {
    status: 'unavailable',
    from: 'discussions/2026-12-10-does-not-exist',
  });
  assert.equal(byId.get('2026-12-12-none.md')?.source, null);
});

test('failing checkpoint write refuses worker instruction with text to send again and keeps queued workbench job', async (t) => {
  const room = makeTempRoom(t);
  const cpDir = checkpointDirectory(room.root);
  t.after(() => {
    try { chmodSync(cpDir, 0o700); } catch {}
    rmSync(cpDir, { recursive: true, force: true });
  });

  const wbText = 'Apply the quick workbench fix.';
  const boardFile = writeAgentQueuedBoard(
    room.root,
    '2026-12-14-wb-save-fail.md',
    serializeQueuedBoardMarkdown({ kind: 'workbench', title: 'Save fail wb', body: wbText }),
  );

  const ui = await import(`../src/ui.mjs?v=queue-cp-fail-${Date.now()}`);
  const rooms = new Map();
  const noted = [];
  const makeCtx = async (contextTag = null) => {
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
      input: { closed: false },
      hub: {
        rooms,
        async addRoom(_cwd, opts) {
          const next = await makeCtx(opts.context);
          return { ctx: next, existing: false };
        },
      },
    };
    Object.assign(ctx, await ui.load(ctx, `?v=queue-cp-fail-${Date.now()}`));
    const key = contextTag ? `${ctx.key}#${contextTag}` : ctx.key;
    rooms.set(key, ctx);
    return ctx;
  };

  const rootCtx = await makeCtx();
  t.after(() => { for (const c of rooms.values()) c.stopped = true; });

  // Block checkpoint writes by making this room's checkpoint directory read-only.
  mkdirSync(cpDir, { recursive: true, mode: 0o700 });
  chmodSync(cpDir, 0o500);

  // 1. Queue Start for a workbench treats checkpoint write failure as a refusal and keeps the job queued.
  await assert.rejects(
    () => ui.saveQueue(rootCtx, { action: 'start', id: '2026-12-14-wb-save-fail.md', expectedBody: wbText }),
    /Couldn't save the worker task record/,
  );
  assert.equal(existsSync(boardFile), true, 'queued workbench file stays in Queue after checkpoint write failure');
  const afterFail = ui.getQueue(rootCtx).queuedBoards;
  assert.equal(afterFail.length, 1);
  assert.equal(afterFail[0].starting, false);
  assert.equal(afterFail[0].pendingStatus, 'created');
  const wbCtx = [...rooms.values()].find((c) => c !== rootCtx && c.board);
  assert.ok(wbCtx, 'workbench board was created');
  assert.equal(wbCtx.workPending ?? 0, 0, 'no worker task was queued');

  // 2. Direct send (non-strict) on a sprint with lastRound (saveCheckpoint path) also refuses and shows the text to send again.
  const sprintDir = join(room.root, 'discussions', '2026-12-14-sprint-save-fail');
  mkdirSync(join(sprintDir, 'transcripts'), { recursive: true });
  const sprintLog = join(sprintDir, 'transcripts', 'session-2026-12-14-0200.md');
  writeFileSync(sprintLog, '# Sprint\n\n');
  rootCtx.board = { name: '2026-12-14-sprint-save-fail', dir: sprintDir, title: 'Sprint' };
  rootCtx.logPath = sprintLog;
  rootCtx.lastRound = { sessions: [], state: { transcript: [], seen: [] }, totals: {}, doc: null };
  const manualText = 'Refactor the worker checkpoint path';
  noted.length = 0;
  rootCtx.noScreen = false;
  rootCtx.docs = { ...rootCtx.docs, broadcast: (_s, ev) => { if (ev.type === 'note') noted.push(ev); } };
  ui.queueWork(rootCtx, manualText);
  assert.equal(rootCtx.workPending ?? 0, 0, 'sprint instruction was not queued');
  assert.ok(noted.some((m) => m.error && m.text.includes("Couldn't save the worker task record") && m.text.includes('to send again') && m.text.includes(manualText)));

  // 3. Unblock checkpoint writes and retry Queue Start without forceResend -> succeeds and clears the queued job.
  chmodSync(cpDir, 0o700);
  wbCtx.worker.turn = async () => 'Done.';
  const retried = await ui.saveQueue(rootCtx, { action: 'start', id: '2026-12-14-wb-save-fail.md', expectedBody: wbText });
  assert.equal(retried.ok, true);
  assert.equal(existsSync(boardFile), false, 'queued workbench file is removed once persisted and accepted');
  assert.equal(ui.getQueue(rootCtx).queuedBoards.length, 0);
  await wbCtx.workQueue;
  wbCtx.stopped = true;
});
