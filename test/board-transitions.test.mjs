import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as boardKinds from '../src/board-kinds.mjs';
import * as checkpointsStore from '../src/checkpoints.mjs';
import * as defaultInstructions from '../src/instructions.mjs';
import { createBoards, newBoardsRoom } from '../src/boards.mjs';
import { taskRecordCalls } from './helpers/task-records-stub.mjs';
import { serializeQueuedBoardMarkdown } from '../src/queue.mjs';
import { appendToTranscript } from '../src/room.mjs';
import { createWorkshop } from '../src/workshop.mjs';
import { clock, pad, plural } from '../src/lanes.mjs';
import { idleBoardsWorkshop } from './helpers/boards-workshop-stub.mjs';

function makeBoardsHarness(t, { dataAnalysis = false, cwd: existingCwd = null } = {}) {
  const cwd = existingCwd ?? mkdtempSync(join(tmpdir(), 'board-transitions-'));
  if (!existingCwd) t.after(() => rmSync(cwd, { recursive: true, force: true }));
  if (dataAnalysis) {
    writeFileSync(join(cwd, 'room.md'), '---\ntype: data-analysis\n---\n\nData room.\n');
  }
  const notes = [];
  const contexts = [];
  const rooms = new Map();

  const makeCtx = (extra = {}) => {
    const c = {
      cwd,
      key: `${cwd}${extra.context ? `#${extra.context}` : ''}`,
      node: 'mac-mini',
      board: null,
      logPath: null,
      pendingLog: '',
      room: { agents: [] },
      state: { transcript: [], seen: new Map() },
      sessions: new Map(),
      screen: { clients: new Set(), transcript: [], worker: [] },
      docs: { messageView: (m) => m, resetEvent: () => ({ type: 'reset' }) },
      workerSpec: 'claude:Worker',
      agentSpecs: 'claude:A',
      worker: { name: 'Worker', provider: 'claude' },
      suggestTitle: async () => ({ title: 'Follow-up board' }),
      hub: {
        rooms,
        async addRoom(_folder, { context } = {}) {
          const next = makeCtx({ context });
          return { ctx: next, existing: false };
        },
      },
      ...extra,
    };
    contexts.push(c);
    rooms.set(c.key, c);
    return c;
  };

  const boards = createBoards({
    boardKinds,
    checkpointsStore,
    workerFacts: {
      unmergedCommits: async () => [],
      laneUnchangedAtCommit: async () => true,
      isVerifiedRollbackCommit: async () => false,
      leftBehindState: async () => ({ status: { exists: true, dirty: false }, commits: [] }),
      lanePresence: async () => ({ hasBranch: false, hasWorktree: false, branch: null, path: null }),
      pendingWork: async () => null,
    },
    day: () => '2026-12-13',
    hhmm: () => '1000',
    pad,
    clock,
    slug: (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''),
    SCHEDULE_TIME_RE: /^\d{2}:\d{2}$/,
    readSchedule: () => ({ tasks: [] }),
    siblings: () => contexts,
    multi: () => true,
    fresh: (c) => !c.board && !c.logPath,
    ownerOf: (c) => c.board?.name ?? 'room',
    originLabel: (c) => c.board?.name ?? 'brainstorm',
    baseKey: (c) => c.cwd,
    roomPath: (c) => c.cwd,
    roomDefaults: () => ({ agents: 'claude:A', worker: 'claude:Worker' }),
    parseSpec: (spec) => {
      const [provider, name = 'Worker', model = ''] = spec.split(':');
      return { provider, name, model };
    },
    specFor: ({ provider, name, model }) => `${provider}:${name}:${model}`,
    load: async () => ({ room: { agents: [] }, worker: { name: 'Worker' } }),
    wire: () => {},
    note: (_c, text, error = false) => { notes.push({ text, error }); },
    out: () => {},
    red: (s) => s,
    dim: (s) => s,
    bold: (s) => s,
    log: () => {},
    toScreen: () => {},
    showHeader: () => {},
    runRound: async () => ({}),
    refreshWorker: async () => ({}),
    laneOf: () => null,
    boardsWorkshop: idleBoardsWorkshop(),
    plural,
    cleanupMergedOnClose: async () => null,
    pushMergedOnClose: async () => null,
    refreshQuota: async () => {},
    pushReplica: () => {},
    startThinking: () => {},
    stopThinking: () => {},
    setScreenThinking: () => {},
    when: () => '2026-12-13 10:00',
    describe: () => 'A',
    writeSchedule: () => {},
    broadcastSchedule: () => {},
    pageOf: (c) => `/r/test/${c.context ?? 'main'}/__room`,
    modelLabel: () => 'default',
    currentSettings: () => ({ agents: [] }),
    saveClosed: () => {},
  });

  const ctx = makeCtx();
  return { cwd, ctx, contexts, notes, boards };
}

function writeQueued(root, filename, fields) {
  const dir = join(root, 'discussions', 'queue');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, filename);
  writeFileSync(file, serializeQueuedBoardMarkdown(fields));
  return file;
}

test('Boards keeps closing, rollbacks and task records in one room-wide store shared by sibling contexts', async (t) => {
  const h = makeBoardsHarness(t);
  const { ctx: other } = await h.ctx.hub.addRoom(h.cwd, { context: 'd1' });
  const name = '2026-12-16-shared';
  h.boards.workOf(h.ctx, name).queued.push({ id: 'r1', task: 'implement' });
  assert.deepEqual(h.boards.workOf(other, name).queued, [{ id: 'r1', task: 'implement' }]);
  assert.equal(other.boardsRoom, h.ctx.boardsRoom);

  h.ctx.boardsRoom.closing.set(name, { waiting: true });
  assert.equal(h.boards.workshopBoards.isClosing(other, name), true);
  assert.deepEqual(h.boards.closingStates(other), { [name]: 'waiting' });
  other.board = { name, dir: join(h.cwd, 'discussions', name) };
  assert.equal(h.boards.workshopBoards.boardFacts(other).closing, true);
  h.ctx.boardsRoom.closing.delete(name);
  assert.equal(h.boards.workshopBoards.boardFacts(other).closing, false);

  h.ctx.boardsRoom.rollbacks.set(name, { id: 'q1', name, task: 'roll back', status: 'ready', report: 'Done', commit: 'abc' });
  assert.deepEqual(h.boards.workshopBoards.rollbackFor(other, name, 'roll back'), { name, id: 'q1' });
  assert.equal(h.boards.workshopBoards.rollbackFor(other, name, 'another task'), null);
  assert.equal(h.boards.workshopBoards.rollbackFor(other, 'none', 'roll back'), null);
  assert.deepEqual(h.boards.rollbackViews(other), [{ name, status: 'ready', report: 'Done', commit: 'abc' }]);
});

test('Boards updates a rollback request only through its own token: a retry of an earlier request leaves a newer one alone, and its report still reaches its originating transcript', async (t) => {
  const h = makeBoardsHarness(t);
  const name = '2026-12-16-rolled';
  h.boards.workOf(h.ctx, name); // Boards' room state exists
  const port = h.boards.workshopBoards, rollbacks = h.ctx.boardsRoom.rollbacks;
  const earlier = { name, id: 'a' };
  rollbacks.set(name, { id: 'a', name, task: 'roll back', status: 'queued', report: null, commit: null });
  port.rollbackRunning(h.ctx, earlier);
  assert.equal(rollbacks.get(name).status, 'running');

  // A newer request replaces it; the earlier one's retry runs, fails and reports.
  const newer = { id: 'b', name, task: 'roll back', status: 'queued', report: null, commit: null };
  rollbacks.set(name, newer);
  port.rollbackRunning(h.ctx, earlier);
  port.rollbackNotRun(h.ctx, earlier, 'The rollback task was not started.');
  await port.rollbackReport(h.ctx, earlier, { text: 'Revert conflicted.', error: true });
  assert.deepEqual(rollbacks.get(name), { id: 'b', name, task: 'roll back', status: 'queued', report: null, commit: null });
  assert.deepEqual(h.ctx.state.transcript.at(-1), { speaker: 'Worker rollback report', text: 'Revert conflicted.' });
  assert.match(h.notes.at(-1).text, /from an earlier request: a newer rollback request for it is unchanged/);
  const leftLog = join(h.cwd, 'left-session.md');
  writeFileSync(leftLog, '');
  await port.rollbackReport(h.ctx, earlier, { text: 'Also stale.' }, { logPath: leftLog });
  assert.match(readFileSync(leftLog, 'utf8'), /\*\*Worker rollback report\*\*\n\nAlso stale\./);
  assert.equal(rollbacks.get(name).status, 'queued');

  // The newer request's own token updates it.
  port.rollbackRunning(h.ctx, { name, id: 'b' });
  assert.equal(newer.status, 'running');
  await port.rollbackReport(h.ctx, { name, id: 'b' }, { text: 'No verified commit.' });
  assert.deepEqual([newer.status, newer.report], ['needs review', 'No verified commit.']);

  // Requests and retries from before ids (kept by Reload): a record without an id matches only the
  // entry it came from; a recovery check gives that entry an id, which its old record then carries.
  const legacy = { name, task: 'roll back', status: 'queued', report: null, commit: null };
  rollbacks.set(name, legacy);
  port.rollbackRunning(h.ctx, { ...legacy });
  port.rollbackRunning(h.ctx, { name, id: 'b' });
  assert.equal(legacy.status, 'queued');
  port.rollbackRunning(h.ctx, legacy);
  assert.equal(legacy.status, 'running');
  const token = port.rollbackFor(h.ctx, name, 'roll back');
  assert.deepEqual(token, { name, id: legacy.id });
  port.rollbackNotRun(h.ctx, legacy, 'The rollback task was not started.');
  assert.equal(legacy.status, 'needs review');
  rollbacks.set(name, { id: 'c', name, task: 'roll back', status: 'queued', report: null, commit: null });
  port.rollbackRunning(h.ctx, legacy);
  port.rollbackRunning(h.ctx, token);
  assert.equal(rollbacks.get(name).status, 'queued');
});

test('newBoardsRoom adopts an earlier room\'s Boards state by reference (Reload from older code)', () => {
  const closing = new Map(), rollbacks = new Map(), work = new Map();
  const adopted = newBoardsRoom({ closing, rollbacks, work, contexts: 3 });
  assert.equal(adopted.closing, closing);
  assert.equal(adopted.rollbacks, rollbacks);
  assert.equal(adopted.work, work);
  assert.equal(adopted.contexts, 3);
  const fresh = newBoardsRoom();
  assert.deepEqual([fresh.closing.size, fresh.rollbacks.size, fresh.work.size, fresh.contexts], [0, 0, 0, 0]);
});

test('brainstorm conversions (sprint, research, analysis) all write .from-brainstorm', async (t) => {
  // 1. convertBrainstorm -> sprint
  const h1 = makeBoardsHarness(t);
  const name1 = '2026-12-10-sprint-idea';
  mkdirSync(join(h1.cwd, 'brainstorms', name1, 'transcripts'), { recursive: true });
  await h1.boards.convertBrainstorm(h1.ctx, `brainstorms/${name1}`);
  const dest1 = join(h1.cwd, 'discussions', name1);
  assert.equal(existsSync(dest1), true);
  assert.equal(readFileSync(join(dest1, h1.boards.FROM_BRAINSTORM_MARKER), 'utf8'), 'brainstorm\n');

  // 2. convertBrainstormToResearch -> research
  const h2 = makeBoardsHarness(t);
  const name2 = '2026-12-10-research-idea';
  mkdirSync(join(h2.cwd, 'brainstorms', name2, 'transcripts'), { recursive: true });
  await h2.boards.convertBrainstormToResearch(h2.ctx, `brainstorms/${name2}`);
  const dest2 = join(h2.cwd, 'discussions', name2);
  assert.equal(existsSync(join(dest2, '.research')), true);
  assert.equal(readFileSync(join(dest2, h2.boards.FROM_BRAINSTORM_MARKER), 'utf8'), 'brainstorm\n');

  // 3. convertBrainstormToAnalysis -> analysis (data-analysis room)
  const h3 = makeBoardsHarness(t, { dataAnalysis: true });
  const name3 = '2026-12-10-analysis-idea';
  mkdirSync(join(h3.cwd, 'brainstorms', name3, 'transcripts'), { recursive: true });
  await h3.boards.convertBrainstormToAnalysis(h3.ctx, `brainstorms/${name3}`);
  const dest3 = join(h3.cwd, 'discussions', name3);
  assert.equal(existsSync(join(dest3, '.analysis')), true);
  assert.equal(readFileSync(join(dest3, h3.boards.FROM_BRAINSTORM_MARKER), 'utf8'), 'brainstorm\n');
});

test('resolveSourceBoard resolves across active, archive, deferred, and verified brainstorm conversion without colliding with plain sprints or unsafe refs', (t) => {
  const { cwd, boards } = makeBoardsHarness(t);

  // Active -> archive -> deferred brainstorm
  const bName = '2026-12-10-archivable';
  const bArch = join(cwd, 'brainstorms', 'archive', bName);
  mkdirSync(bArch, { recursive: true });
  const rArch = boards.resolveSourceBoard(cwd, `brainstorms/${bName}`);
  assert.equal(rArch.status, 'found');
  assert.equal(rArch.ref, `brainstorms/archive/${bName}`);
  assert.equal(rArch.dir, bArch);
  assert.equal(rArch.kind, 'brainstorm');

  // Discussion ref with archive/ resolves when active or deferred
  const dName = '2026-12-10-deferred-sprint';
  const dDef = join(cwd, 'discussions', 'deferred', dName);
  mkdirSync(dDef, { recursive: true });
  const rDef = boards.resolveSourceBoard(cwd, `discussions/archive/${dName}`);
  assert.equal(rDef.status, 'found');
  assert.equal(rDef.ref, `discussions/deferred/${dName}`);
  assert.equal(rDef.dir, dDef);
  assert.equal(rDef.kind, 'sprint');

  // Converted brainstorm in discussions/archive/ with .from-brainstorm
  const convName = '2026-12-10-converted';
  const convDir = join(cwd, 'discussions', 'archive', convName);
  mkdirSync(convDir, { recursive: true });
  writeFileSync(join(convDir, '.from-brainstorm'), 'brainstorm\n');
  const rConv = boards.resolveSourceBoard(cwd, `brainstorms/${convName}`);
  assert.equal(rConv.status, 'found');
  assert.equal(rConv.ref, `discussions/archive/${convName}`);
  assert.equal(rConv.dir, convDir);

  // Plain sprint with same name (no .from-brainstorm) must NOT match brainstorms/<name>
  const plainName = '2026-12-10-plain-sprint';
  mkdirSync(join(cwd, 'discussions', plainName), { recursive: true });
  assert.deepEqual(boards.resolveSourceBoard(cwd, `brainstorms/${plainName}`), { status: 'missing' });

  // Path traversal & invalid refs return missing
  assert.deepEqual(boards.resolveSourceBoard(cwd, '../discussions/2026-12-10-plain-sprint'), { status: 'missing' });
  assert.deepEqual(boards.resolveSourceBoard(cwd, 'brainstorms/../../etc'), { status: 'missing' });
  assert.deepEqual(boards.resolveSourceBoard(cwd, 'discussions/not-dated'), { status: 'missing' });
  assert.deepEqual(boards.resolveSourceBoard(cwd, 'discussions/other/2026-12-10-plain-sprint'), { status: 'missing' });
  assert.deepEqual(boards.resolveSourceBoard(cwd, `discussions/${plainName}`, { transcript: '../secret.md' }), { status: 'missing' });
});

test('startQueueBoard writes .continued-from with earliest transcript; newer transcripts keep it valid and replaced folder without it fails as missing', async (t) => {
  const { cwd, ctx, boards } = makeBoardsHarness(t);
  const srcName = '2026-12-10-source-idea';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-1100.md'), '# Later\n');
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-0900.md'), '# Earliest\n');

  let sentCtx = null;
  const started = await boards.startQueueBoard(ctx, {
    queuedBoard: {
      id: '2026-12-13-follow.md',
      kind: 'sprint',
      title: 'Follow up',
      from: `brainstorms/${srcName}`,
      body: 'Build the thing.',
    },
    sendToBoard: async (targetCtx, _qb, { onAccepted }) => {
      sentCtx = targetCtx;
      onAccepted?.();
    },
  });

  const newDir = join(cwd, started.boardRef);
  const link = boards.readContinuedFrom(newDir);
  assert.deepEqual(link, {
    from: `brainstorms/${srcName}`,
    status: 'verified',
    transcript: 'session-2026-12-10-0900.md',
  });
  assert.ok(sentCtx.state.briefing.includes(srcDir));

  // Adding a newer transcript keeps the link valid.
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-1500.md'), '# Even later\n');
  const stillFound = boards.resolveContinuedFrom(cwd, newDir);
  assert.equal(stillFound.status, 'found');
  assert.equal(stillFound.dir, srcDir);

  // Replacing the folder with a new brainstorm that lacks the recorded earliest transcript fails as missing.
  rmSync(srcDir, { recursive: true, force: true });
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-13-1200.md'), '# Unrelated new brainstorm\n');
  const replaced = boards.resolveContinuedFrom(cwd, newDir);
  assert.equal(replaced.status, 'missing');
});

test('ambiguous pre-launch match: launch proceeds, .continued-from records unverified, retry reuses it, no briefing from either candidate, and delete refusal explains ambiguity', async (t) => {
  const { cwd, ctx, notes, boards } = makeBoardsHarness(t);
  const name = '2026-12-10-reused-slug';
  const convDir = join(cwd, 'discussions', name);
  const newBrainDir = join(cwd, 'brainstorms', name);
  mkdirSync(join(convDir, 'transcripts'), { recursive: true });
  writeFileSync(join(convDir, '.from-brainstorm'), 'brainstorm\n');
  writeFileSync(join(convDir, 'transcripts', 'session-2026-12-10-0900.md'), '# Original\n');
  mkdirSync(join(newBrainDir, 'transcripts'), { recursive: true });
  writeFileSync(join(newBrainDir, 'transcripts', 'session-2026-12-12-0900.md'), '# Reused\n');

  const amb = boards.resolveSourceBoard(cwd, `brainstorms/${name}`);
  assert.equal(amb.status, 'ambiguous');
  assert.equal(amb.candidates.length, 2);

  // Write queue entry so delete guard sees the ambiguous reference.
  writeQueued(cwd, '2026-12-13-amb.md', {
    kind: 'sprint',
    title: 'Ambiguous follow-up',
    from: `brainstorms/${name}`,
    body: 'Implement follow-up.',
  });

  // Delete guard refuses deleting brainstorm and explains the ambiguity.
  boards.deleteBrainstorm(ctx, `brainstorms/${name}`);
  assert.equal(existsSync(newBrainDir), true);
  assert.match(notes.at(-1).text, /Ambiguous follow-up/);
  assert.match(notes.at(-1).text, /ambiguous/i);

  // Launch attempt 1: board is created, send fails -> launch still created board with status: ambiguous.
  let createdRef = null;
  let attempt1Ctx = null;
  await assert.rejects(
    () => boards.startQueueBoard(ctx, {
      queuedBoard: {
        id: '2026-12-13-amb.md',
        kind: 'sprint',
        title: 'Ambiguous follow-up',
        from: `brainstorms/${name}`,
        body: 'Implement follow-up.',
      },
      onBoardCreated: (ref) => { createdRef = ref; },
      sendToBoard: async (targetCtx) => {
        attempt1Ctx = targetCtx;
        throw new Error('temporary send failure');
      },
    }),
    /temporary send failure/,
  );

  assert.ok(createdRef);
  const newDir = join(cwd, createdRef);
  assert.deepEqual(boards.readContinuedFrom(newDir), {
    from: `brainstorms/${name}`,
    status: 'ambiguous',
    transcript: null,
  });
  // Neither candidate appears in the briefing.
  assert.ok(!attempt1Ctx.state.briefing.includes(convDir));
  assert.ok(!attempt1Ctx.state.briefing.includes(newBrainDir));

  // Remove the reused brainstorm so only convDir remains.
  rmSync(newBrainDir, { recursive: true, force: true });

  // Resolving .continued-from must STILL be missing/unverified (never silently attaches to convDir).
  const afterRemoval = boards.resolveContinuedFrom(cwd, newDir);
  assert.equal(afterRemoval.status, 'missing');
  assert.equal(afterRemoval.unverified, true);
  assert.equal(afterRemoval.reason, 'ambiguous');

  // Launch retry (pendingBoardRef) must reuse the recorded .continued-from instead of re-resolving.
  await boards.startQueueBoard(ctx, {
    queuedBoard: {
      id: '2026-12-13-amb.md',
      kind: 'sprint',
      title: 'Ambiguous follow-up',
      from: `brainstorms/${name}`,
      body: 'Implement follow-up.',
    },
    pendingBoardRef: createdRef,
    sendToBoard: async (_targetCtx, _qb, { onAccepted }) => { onAccepted?.(); },
  });
  assert.deepEqual(boards.readContinuedFrom(newDir), {
    from: `brainstorms/${name}`,
    status: 'ambiguous',
    transcript: null,
  });
});

test('briefing(ctx) includes source context on first session only (with summary marked if not agreed) and omits it on continued sessions', (t) => {
  const { cwd, ctx, boards } = makeBoardsHarness(t);
  const srcName = '2026-12-10-source-brain';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  mkdirSync(join(srcDir, 'drawings'), { recursive: true });
  mkdirSync(join(srcDir, 'files'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-0800.md'), '# Session 1\n');

  // Save a checkpoint with a not-agreed summary for the brainstorm.
  checkpointsStore.writeCheckpoint(cwd, `brainstorms/${srcName}`, {
    version: 1,
    root: cwd,
    brainstorm: true,
    discussion: { name: srcName, title: 'Source brain' },
    state: {
      transcript: [
        { speaker: 'Summary', outcome: 'disputed', by: 'Claude', text: '**Agreed**\n- Use option 1' },
      ],
    },
  });

  const destName = '2026-12-13-follow-sprint';
  const destDir = join(cwd, 'discussions', destName);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, '.continued-from'), `from: brainstorms/${srcName}\nstatus: verified\ntranscript: session-2026-12-10-0800.md\n`);

  ctx.board = { name: destName, dir: destDir, title: 'Follow sprint', continued: false };
  const firstBriefing = boards.briefing(ctx);
  assert.ok(firstBriefing.includes(srcDir));
  assert.ok(firstBriefing.includes(join(srcDir, 'transcripts') + '/'));
  assert.ok(firstBriefing.includes(join(srcDir, 'drawings') + '/'));
  assert.ok(firstBriefing.includes(join(srcDir, 'files') + '/'));
  assert.match(firstBriefing, /not agreed.*Claude/);
  assert.ok(firstBriefing.includes('Use option 1'));
  assert.match(firstBriefing, /approved opening message governs/i);
  assert.match(firstBriefing, /surface the conflict before acting/i);

  // Later session (Resume after Close / Start fresh): continued = true -> do NOT repeat source context.
  ctx.board = { name: destName, dir: destDir, title: 'Follow sprint', continued: true };
  const laterBriefing = boards.briefing(ctx);
  assert.ok(!laterBriefing.includes(srcDir));
  assert.ok(!laterBriefing.includes('approved opening message governs'));
});

test('workbench worker receives source context on first turn of first session without altering the approved instruction text, and omits it on later turns or resumed sessions', async (t) => {
  const { cwd, boards } = makeBoardsHarness(t);
  const srcName = '2026-12-10-wb-source';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  mkdirSync(join(srcDir, 'drawings'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-0800.md'), '# Brainstorm\n');
  checkpointsStore.writeCheckpoint(cwd, `brainstorms/${srcName}`, {
    version: 1,
    root: cwd,
    brainstorm: true,
    discussion: { name: srcName, title: 'WB Source' },
    state: {
      transcript: [
        { speaker: 'Summary', outcome: 'agreed', by: 'Codex', text: '**Agreed**\n- Keep fix minimal' },
      ],
    },
  });

  const wbName = '2026-12-13-wb-fix';
  const wbDir = join(cwd, 'discussions', wbName);
  const wbTree = join(cwd, 'worktree-wb');
  const gitDir = join(cwd, 'git-wb');
  mkdirSync(wbDir, { recursive: true });
  mkdirSync(wbTree, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(wbDir, '.workbench'), 'workbench\n');
  writeFileSync(join(wbDir, '.continued-from'), `from: brainstorms/${srcName}\nstatus: verified\ntranscript: session-2026-12-10-0800.md\n`);
  const wbLog = join(wbDir, 'session.md');
  writeFileSync(wbLog, '# WB\n\n');

  let continued = false;
  const prompts = [];
  const place = { root: cwd, top: cwd, path: wbTree, cwd: wbTree, branch: `worker/${wbName}`, lane: wbName };

  const workshop = createWorkshop({
    boards: {
      openContexts: () => [],
      boardOwner: () => wbName,
      boardLabel: () => wbName,
      openWorkbench: async () => true,
      ...taskRecordCalls(),
      startReportRound: async () => {},
      showsBoard: (_c, owner) => owner === wbName,
      boardFacts: () => ({
        kind: 'workbench',
        roomType: 'app',
        isDataAnalysis: false,
        hasWorker: true,
        allowsAutoDev: false,
        started: true,
        continued,
        name: wbName,
        dir: wbDir,
        logPath: wbLog,
        root: cwd,
        brainstormId: null,
        owner: wbName,
        label: wbName,
      }),
      markStarted: () => {},
      hasBoard: () => true,
      isWorkbenchBoard: (dir) => boards.isWorkbenchDir(dir),
      workerSourceContext: (root, dir) => boards.workshopBoards.workerSourceContext(root, dir),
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
    clock: () => '10:00',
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
    git: async (_dir, ...args) => {
      if (args[0] === 'rev-parse' && args[1] === '--absolute-git-dir') return gitDir;
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'a'.repeat(40);
      if (args[0] === 'rev-parse' && args[1] === 'main') return 'a'.repeat(40);
      return '0';
    },
    gitOk: async () => false,
    labelledCommits: async () => [],
    lanePlace: async () => place,
    existingLanes: async () => [],
    worktreeStatus: async () => ({ exists: true, treeDirty: false }),
    workerGitFacts: async () => ({}),
    checkWorkerReport: () => [],
    NOTES: '.worker-notes',
    WORKER_BRANCH: 'worker/main',
    plural,
    laneOf: () => wbName,
    refreshWorker: async () => place,
    worktreeFingerprint: async () => '',
    recordTested: async () => {},
  });

  const handle = {
    state: { transcript: [] },
    screen: { worker: [] },
    totals: {},
    usage: {
      agentUsageLine: () => '[usage]',
      addUsage: (a) => a,
      formatUsage: () => '',
    },
    worker: {
      name: 'Worker',
      provider: 'claude',
      turn: async (prompt) => {
        prompts.push(prompt);
        return 'Done.\nDocs: none needed, because test.';
      },
    },
  };

  const approvedInstruction = 'Fix the exact edge case in foo.mjs.';
  workshop.queueWork(handle, approvedInstruction);
  await handle.workQueue;

  assert.equal(prompts.length, 1);
  assert.ok(prompts[0].includes(srcDir));
  assert.ok(prompts[0].includes(join(srcDir, 'transcripts') + '/'));
  assert.ok(prompts[0].includes(join(srcDir, 'drawings') + '/'));
  assert.ok(prompts[0].includes('Keep fix minimal'));
  assert.match(prompts[0], /agreed, by Codex/);
  assert.match(prompts[0], /approved worker instruction governs/i);
  assert.match(prompts[0], /surface the conflict before acting/i);
  assert.ok(prompts[0].endsWith(approvedInstruction));
  // Approved instruction text itself is unchanged in the Worker tab log.
  const userMsg = handle.screen.worker.find((m) => m.speaker === 'User');
  assert.equal(userMsg.text, approvedInstruction);

  // Second turn in the same session does NOT repeat source context.
  workshop.queueWork(handle, 'Follow-up tweak.');
  await handle.workQueue;
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[1].includes(srcDir));

  // Resumed session after Close (continued = true, workerBriefed reset): does NOT repeat source context.
  continued = true;
  handle.workerBriefed = null;
  workshop.queueWork(handle, 'After resume tweak.');
  await handle.workQueue;
  assert.equal(prompts.length, 3);
  assert.ok(!prompts[2].includes(srcDir));
});

test('deleteBrainstorm and deleteResearch refuse deletion while linked in discussions/queue/ (including after brainstorm conversion) and succeed once dropped', async (t) => {
  const { cwd, ctx, notes, boards } = makeBoardsHarness(t);

  // 1. Brainstorm blocked by queue entry, then succeeds after queue file is dropped.
  const brainName = '2026-12-10-brain-guard';
  const brainDir = join(cwd, 'brainstorms', brainName);
  mkdirSync(brainDir, { recursive: true });
  const qBrain = writeQueued(cwd, '2026-12-13-q1.md', {
    kind: 'sprint',
    title: 'Queued from brainstorm',
    from: `brainstorms/${brainName}`,
    body: 'Start work.',
  });

  boards.deleteBrainstorm(ctx, `brainstorms/${brainName}`);
  assert.equal(existsSync(brainDir), true);
  assert.match(notes.at(-1).text, /Queued from brainstorm/);
  assert.match(notes.at(-1).text, /start or drop/i);
  assert.match(notes.at(-1).text, /archive/i);

  rmSync(qBrain);
  boards.deleteBrainstorm(ctx, `brainstorms/${brainName}`);
  assert.equal(existsSync(brainDir), false);

  // 2. Converted brainstorm (now a closed research board in discussions/) blocked by queue entry referencing brainstorms/<name>.
  const convName = '2026-12-10-conv-guard';
  const convDir = join(cwd, 'discussions', convName);
  mkdirSync(convDir, { recursive: true });
  writeFileSync(join(convDir, '.research'), 'research\n');
  writeFileSync(join(convDir, '.from-brainstorm'), 'brainstorm\n');
  checkpointsStore.setClosed(cwd, convName, true);
  const qConv = writeQueued(cwd, '2026-12-13-q2.md', {
    kind: 'sprint',
    title: 'Queued from converted brainstorm',
    from: `brainstorms/${convName}`,
    body: 'Implement findings.',
  });

  await boards.deleteResearch(ctx, convName);
  assert.equal(existsSync(convDir), true);
  assert.match(notes.at(-1).text, /Queued from converted brainstorm/);

  rmSync(qConv);
  await boards.deleteResearch(ctx, convName);
  assert.equal(existsSync(convDir), false);

  // 3. Archived sprint blocked by queue entry referencing discussions/<name>, then succeeds after queue file is removed.
  const sprintName = '2026-12-10-sprint-guard';
  const sprintDir = join(cwd, 'discussions', 'archive', sprintName);
  mkdirSync(sprintDir, { recursive: true });
  checkpointsStore.setClosed(cwd, sprintName, true);
  const qSprint = writeQueued(cwd, '2026-12-13-q3.md', {
    kind: 'workbench',
    title: 'Follow-up workbench',
    from: `discussions/${sprintName}`,
    body: 'Clean up helper.',
  });

  await boards.deleteResearch(ctx, `archive/${sprintName}`);
  assert.equal(existsSync(sprintDir), true);
  assert.match(notes.at(-1).text, /Follow-up workbench/);

  rmSync(qSprint);
  await boards.deleteResearch(ctx, `archive/${sprintName}`);
  assert.equal(existsSync(sprintDir), false);
});

test('restart retry via pendingBoardRef on an unopened board: header-only transcript gets first-session source briefing; recorded opening message does not repeat it', async (t) => {
  const h1 = makeBoardsHarness(t);
  const { cwd } = h1;
  const srcName = '2026-12-10-restart-src';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-0900.md'), '# Source\n');

  const queuedBoard = {
    id: '2026-12-13-restart-follow.md',
    kind: 'sprint',
    title: 'Restart follow-up',
    from: `brainstorms/${srcName}`,
    body: 'Build the restarted feature.',
  };

  // Attempt 1: creates the board folder, .continued-from, and a header-only transcript, then fails before sending.
  let createdRef = null;
  await assert.rejects(
    () => h1.boards.startQueueBoard(h1.ctx, {
      queuedBoard,
      onBoardCreated: (ref) => { createdRef = ref; },
      sendToBoard: async () => { throw new Error('server restarted before send'); },
    }),
    /server restarted before send/,
  );
  assert.ok(createdRef);
  const newDir = join(cwd, createdRef);
  const transcriptFiles = readdirSync(join(newDir, 'transcripts')).filter((f) => f.endsWith('.md'));
  assert.equal(transcriptFiles.length, 1);

  // Case A: Server restarted (fresh harness, board is NOT open in any context), transcript is still header-only.
  const h2 = makeBoardsHarness(t, { cwd });
  let retriedCtx = null;
  await h2.boards.startQueueBoard(h2.ctx, {
    queuedBoard,
    pendingBoardRef: createdRef,
    sendToBoard: async (targetCtx, qb, { onAccepted }) => {
      retriedCtx = targetCtx;
      // Mirrors handleMessage -> openBoard when logPath is null after resumeBoard.
      await h2.boards.openBoard(targetCtx, qb.body);
      onAccepted?.();
    },
  });
  assert.equal(retriedCtx.board.continued, false);
  assert.ok(retriedCtx.state.briefing.includes(srcDir), 'header-only retry after restart still gets source briefing');
  assert.match(retriedCtx.state.briefing, /approved opening message governs/i);

  // Case B: Opening message was already recorded on disk in transcripts/ (no checkpoint yet), then restarted & forced-resent.
  appendFileSync(join(newDir, 'transcripts', transcriptFiles[0]), `**User**\n\n${queuedBoard.body}\n\n`);
  const h3 = makeBoardsHarness(t, { cwd });
  let forcedCtx = null;
  await h3.boards.startQueueBoard(h3.ctx, {
    queuedBoard,
    pendingBoardRef: createdRef,
    sendToBoard: async (targetCtx, qb, { onAccepted }) => {
      forcedCtx = targetCtx;
      await h3.boards.openBoard(targetCtx, qb.body);
      onAccepted?.();
    },
  });
  assert.equal(forcedCtx.board.continued, true);
  assert.ok(!forcedCtx.state.briefing.includes(srcDir), 'forced resend after recorded message does not repeat source briefing');
  assert.ok(!forcedCtx.state.briefing.includes('approved opening message governs'));
});

test('resolveSourceBoard rejects symlinked board directories pointing outside the room for resolution, briefing, and delete guard', (t) => {
  const { cwd, ctx, notes, boards } = makeBoardsHarness(t);
  const outside = mkdtempSync(join(tmpdir(), 'outside-room-source-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  mkdirSync(join(outside, 'transcripts'), { recursive: true });
  writeFileSync(join(outside, 'transcripts', 'session-2026-12-10-0900.md'), '# Secret outside\n');
  writeFileSync(join(outside, '.from-brainstorm'), 'brainstorm\n');

  const name = '2026-12-10-symlink-escape';
  mkdirSync(join(cwd, 'brainstorms'), { recursive: true });
  mkdirSync(join(cwd, 'discussions'), { recursive: true });
  symlinkSync(outside, join(cwd, 'brainstorms', name), 'dir');
  symlinkSync(outside, join(cwd, 'discussions', name), 'dir');

  assert.deepEqual(boards.resolveSourceBoard(cwd, `brainstorms/${name}`), { status: 'missing' });
  assert.deepEqual(boards.resolveSourceBoard(cwd, `discussions/${name}`), { status: 'missing' });

  // Briefing must not use the symlinked directory.
  const destName = '2026-12-13-symlink-follow';
  const destDir = join(cwd, 'discussions', destName);
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, '.continued-from'), `from: brainstorms/${name}\nstatus: verified\ntranscript: session-2026-12-10-0900.md\n`);
  ctx.board = { name: destName, dir: destDir, title: 'Symlink follow', continued: false };
  const text = boards.briefing(ctx);
  assert.ok(!text.includes(outside));
  assert.ok(!text.includes(name));

  // Delete guard must not match the symlinked directory either.
  writeQueued(cwd, '2026-12-13-symlink-q.md', {
    kind: 'sprint',
    title: 'Queued symlink ref',
    from: `brainstorms/${name}`,
    body: 'Do not match outside symlink.',
  });
  boards.deleteBrainstorm(ctx, `brainstorms/${name}`);
  assert.ok(!notes.some((n) => /Queued symlink ref/.test(n.text)));
});

test('formatSourceContinuation omits a symlinked transcripts/ directory from briefing', (t) => {
  const { cwd, ctx, boards } = makeBoardsHarness(t);
  const outside = mkdtempSync(join(tmpdir(), 'outside-transcripts-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'secret.md'), '# Secret\n');

  const srcName = '2026-12-10-symlink-transcripts';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'drawings'), { recursive: true });
  symlinkSync(outside, join(srcDir, 'transcripts'), 'dir');

  const destName = '2026-12-13-follow-symlink-t';
  const destDir = join(cwd, 'discussions', destName);
  mkdirSync(destDir, { recursive: true });
  // Verified link with no recorded transcript filename (source had no real transcripts at launch).
  writeFileSync(join(destDir, '.continued-from'), `from: brainstorms/${srcName}\nstatus: verified\n`);

  ctx.board = { name: destName, dir: destDir, title: 'Follow symlink t', continued: false };
  const text = boards.briefing(ctx);
  assert.ok(text.includes(srcDir));
  assert.ok(text.includes(join(srcDir, 'drawings') + '/'));
  assert.ok(!text.includes(join(srcDir, 'transcripts')), 'symlinked transcripts/ directory must be omitted from briefing');
});

test('header() exposes continuedFrom across open, paused, closed/archived/deferred/converted, moved, and unavailable sources', async (t) => {
  const { handleLine } = await import('../src/ui.mjs');
  const { createRoom } = await import('../src/room.mjs');
  const docs = await import('../src/docs.mjs');
  const usage = await import('../src/usage.mjs');

  const cwd = mkdtempSync(join(tmpdir(), 'continued-from-header-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const rooms = new Map();
  const makeUiCtx = (id, keySuffix = '') => {
    const state = { transcript: [], seen: new Map() };
    const fake = (name) => ({ name, provider: 'claude', turn: async () => 'PASS' });
    const events = [];
    const ctx = {
      id,
      cwd,
      key: `${cwd}${keySuffix}`,
      hub: { rooms, noScreen: false },
      state,
      sessions: new Map(),
      room: createRoom([fake('A'), fake('B')], state),
      worker: fake('W'),
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      docs: { ...docs, broadcast: (_screen, ev) => events.push(ev) },
      usage: { ...usage, fetchQuota: async () => null },
      totals: {},
      screen: { clients: new Set(), transcript: state.transcript, worker: [] },
      logPath: null,
      board: null,
      events,
    };
    rooms.set(ctx.key, ctx);
    return ctx;
  };

  // Source brainstorm + follow-up sprint
  const srcName = '2026-12-10-source-idea';
  const srcDir = join(cwd, 'brainstorms', srcName);
  mkdirSync(join(srcDir, 'transcripts'), { recursive: true });
  writeFileSync(join(srcDir, 'transcripts', 'session-2026-12-10-0900.md'), '# Source\n');

  const followName = '2026-12-13-follow-sprint';
  const followDir = join(cwd, 'discussions', followName);
  mkdirSync(join(followDir, 'transcripts'), { recursive: true });
  writeFileSync(join(followDir, '.continued-from'), `from: brainstorms/${srcName}\nstatus: verified\ntranscript: session-2026-12-10-0900.md\n`);

  const followCtx = makeUiCtx('follow', '');
  followCtx.board = { name: followName, dir: followDir, title: 'Follow Sprint', continued: false };

  // 1. Open source brainstorm -> status: 'available' with url and live title.
  const srcCtx = makeUiCtx('src', '#d1');
  srcCtx.state.brainstorm = true;
  srcCtx.board = { name: srcName, dir: srcDir, title: 'Live Brainstorm Title', continued: false };

  // Refresh followCtx's header via reloaded() to populate screen.room.continuedFrom.
  const { reloaded } = await import('../src/ui.mjs');
  await reloaded(followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'available',
    from: `brainstorms/${srcName}`,
    ref: `brainstorms/${srcName}`,
    title: 'Live Brainstorm Title',
    kind: 'brainstorm',
    url: '/r/src/__room',
    peekRef: `brainstorms/${srcName}`,
  });

  // 2. Close the source brainstorm (remove from open rooms) + save checkpoint title -> url becomes null, peekRef stays brainstorms/<name>.
  rooms.delete(srcCtx.key);
  checkpointsStore.writeCheckpoint(cwd, `brainstorms/${srcName}`, {
    version: 1,
    root: cwd,
    brainstorm: true,
    discussion: { name: srcName, title: 'Saved Brainstorm Title' },
    state: { transcript: [] },
  });
  await reloaded(followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'available',
    from: `brainstorms/${srcName}`,
    ref: `brainstorms/${srcName}`,
    title: 'Saved Brainstorm Title',
    kind: 'brainstorm',
    url: null,
    peekRef: `brainstorms/${srcName}`,
  });

  // 3. Archive the closed source brainstorm while followCtx stays loaded -> moveBrainstorm refreshes followCtx's header automatically without reload!
  followCtx.events.length = 0;
  await handleLine(`/move brainstorms/${srcName} archive`, followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'available',
    from: `brainstorms/${srcName}`,
    ref: `brainstorms/archive/${srcName}`,
    title: 'Saved Brainstorm Title',
    kind: 'brainstorm',
    url: null,
    peekRef: `brainstorms/archive/${srcName}`,
  });
  assert.ok(followCtx.events.some((e) => e.type === 'room' && e.room.continuedFrom?.ref === `brainstorms/archive/${srcName}`));

  // 4. Make active, then convert brainstorm to sprint (.from-brainstorm) -> paused active sprint with no open page (url: null, ref: discussions/<name>, peekRef: <name>).
  await handleLine(`/move brainstorms/archive/${srcName} active`, followCtx);
  await handleLine(`/convert brainstorms/${srcName}`, followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'available',
    from: `brainstorms/${srcName}`,
    ref: `discussions/${srcName}`,
    title: 'Saved Brainstorm Title',
    kind: 'sprint',
    url: null,
    peekRef: srcName,
  });

  // 5. Mark the converted sprint closed and defer it while followCtx stays loaded -> moveBoard refreshes followCtx's header automatically!
  checkpointsStore.setClosed(cwd, srcName, true);
  followCtx.events.length = 0;
  await handleLine(`/move ${srcName} deferred`, followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'available',
    from: `brainstorms/${srcName}`,
    ref: `discussions/deferred/${srcName}`,
    title: 'Saved Brainstorm Title',
    kind: 'sprint',
    url: null,
    peekRef: `deferred/${srcName}`,
  });
  assert.ok(followCtx.events.some((e) => e.type === 'room' && e.room.continuedFrom?.peekRef === `deferred/${srcName}`));

  // 6. Delete the source -> status becomes unavailable.
  rmSync(join(cwd, 'discussions', 'deferred', srcName), { recursive: true, force: true });
  await reloaded(followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'unavailable',
    from: `brainstorms/${srcName}`,
  });

  // 7. Unverified/ambiguous .continued-from -> status: unavailable.
  writeFileSync(join(followDir, '.continued-from'), `from: brainstorms/${srcName}\nstatus: ambiguous\n`);
  await reloaded(followCtx);
  assert.deepEqual(followCtx.screen.room.continuedFrom, {
    status: 'unavailable',
    from: `brainstorms/${srcName}`,
  });

  // 8. Board without .continued-from -> null.
  rmSync(join(followDir, '.continued-from'));
  await reloaded(followCtx);
  assert.equal(followCtx.screen.room.continuedFrom, null);
});

test('parseBreadcrumbs reads both verbs with —, – and -- separators, ignores malformed lines and missing sections, and never fails closing-statement format check', async (t) => {
  const { boards } = makeBoardsHarness(t);
  const { checkClosingStatement } = await import('../src/room.mjs');

  const noSection = '# Closing\n\nSee pending-instructions.md.\n';
  assert.deepEqual(boards.parseBreadcrumbs(noSection), []);
  assert.deepEqual(checkClosingStatement(noSection), []);

  const mixed = [
    '# Closing',
    '',
    'See pending-instructions.md.',
    '',
    '```markdown',
    '## Breadcrumbs',
    '- builds on: discussions/2026-12-01-in-code-fence — ignored',
    '```',
    '',
    '## Breadcrumbs',
    '- builds on: discussions/2026-12-10-alpha — reuses parser — with extra dash',
    '- changes: discussions/2026-12-11-beta – default from hidden to shown',
    '* Builds On: `brainstorms/2026-12-12-gamma/` -- carried over sketch',
    '- supersedes: discussions/2026-12-13-unknown-verb — ignored',
    '- builds on: discussions/2026-12-14-no-reason —   ',
    '- builds on: discussions/2026-12-15-no-separator',
    '- builds on: discussions/2026-12-16-double--hyphen-no-spaces',
    '- builds on: not a board path — ignored',
    '- builds on: ../discussions/2026-12-17-traversal — ignored',
    '- random bullet without verb',
    'plain text line',
    '',
    '## Next steps',
    '- builds on: discussions/2026-12-18-outside-section — ignored',
  ].join('\n');

  assert.deepEqual(boards.parseBreadcrumbs(mixed), [
    { verb: 'builds on', from: 'discussions/2026-12-10-alpha', reason: 'reuses parser — with extra dash' },
    { verb: 'changes', from: 'discussions/2026-12-11-beta', reason: 'default from hidden to shown' },
    { verb: 'builds on', from: 'brainstorms/2026-12-12-gamma', reason: 'carried over sketch' },
  ]);
  assert.deepEqual(checkClosingStatement(mixed), []);
});

test('boardBreadcrumbs resolves archived, promoted, missing, self-links, reverse lookup, and .continued-from deduplication', (t) => {
  const { cwd, boards } = makeBoardsHarness(t);

  // Target A: archived sprint
  const aName = '2026-12-10-marks-toggle';
  const aDir = join(cwd, 'discussions', 'archive', aName);
  mkdirSync(aDir, { recursive: true });

  // Target B: promoted brainstorm in discussions/archive/ with .from-brainstorm
  const bName = '2026-12-11-promoted-idea';
  const bDir = join(cwd, 'discussions', 'archive', bName);
  mkdirSync(join(bDir, 'transcripts'), { recursive: true });
  writeFileSync(join(bDir, '.from-brainstorm'), 'brainstorm\n');
  writeFileSync(join(bDir, 'transcripts', 'session-2026-12-11-0900.md'), '# B\n');

  // Target C: active sprint whose closing statement points at A, B (via brainstorms/ alias),
  // a missing board, and itself (both directly and via its own promoted brainstorms/ alias).
  const cName = '2026-12-12-marks-default';
  const cDir = join(cwd, 'discussions', cName);
  mkdirSync(cDir, { recursive: true });
  writeFileSync(join(cDir, '.from-brainstorm'), 'brainstorm\n');
  writeFileSync(join(cDir, 'closing-statement.md'), [
    '# Closing',
    '',
    'See pending-instructions.md.',
    '',
    '## Breadcrumbs',
    `- builds on: discussions/${aName} — reuses the toggle`,
    `- changes: discussions/${aName} — default from hidden to shown`,
    `- builds on: brainstorms/${bName} – uses the promoted idea`,
    '- builds on: discussions/2026-12-01-gone-board -- missing target stays unavailable',
    `- builds on: discussions/${cName} — direct self link ignored`,
    `- changes: brainstorms/${cName} — alias self link ignored`,
  ].join('\n'));

  // Target D: active sprint with .continued-from pointing to B only (no closing-statement.md)
  const dName = '2026-12-13-continued-only';
  const dDir = join(cwd, 'discussions', dName);
  mkdirSync(dDir, { recursive: true });
  writeFileSync(
    join(dDir, '.continued-from'),
    boards.formatContinuedFrom ? boards.formatContinuedFrom({ from: `brainstorms/${bName}`, status: 'verified', transcript: 'session-2026-12-11-0900.md' })
      : `from: brainstorms/${bName}\nstatus: verified\ntranscript: session-2026-12-11-0900.md\n`,
  );

  // Target E: active sprint with BOTH .continued-from AND a crumb pointing to B (deduplicated)
  const eName = '2026-12-14-continued-and-crumb';
  const eDir = join(cwd, 'discussions', eName);
  mkdirSync(eDir, { recursive: true });
  writeFileSync(
    join(eDir, '.continued-from'),
    `from: brainstorms/${bName}\nstatus: verified\ntranscript: session-2026-12-11-0900.md\n`,
  );
  writeFileSync(join(eDir, 'closing-statement.md'), [
    '# Closing',
    'See pending-instructions.md.',
    '## Breadcrumbs',
    `- changes: discussions/${bName} — refined the promoted idea`,
  ].join('\n'));

  // 1. Forward lookup on C: archived A (both verbs), promoted B, unavailable missing target, no self-links
  const cTrail = boards.boardBreadcrumbs(cwd, cDir);
  assert.deepEqual(
    cTrail.earlier.map((x) => ({ verb: x.verb, status: x.status, ref: x.ref, from: x.from, reason: x.reason })),
    [
      { verb: 'builds on', status: 'available', ref: `discussions/archive/${aName}`, from: `discussions/${aName}`, reason: 'reuses the toggle' },
      { verb: 'changes', status: 'available', ref: `discussions/archive/${aName}`, from: `discussions/${aName}`, reason: 'default from hidden to shown' },
      { verb: 'builds on', status: 'available', ref: `discussions/archive/${bName}`, from: `brainstorms/${bName}`, reason: 'uses the promoted idea' },
      { verb: 'builds on', status: 'unavailable', ref: undefined, from: 'discussions/2026-12-01-gone-board', reason: 'missing target stays unavailable' },
    ],
  );
  assert.deepEqual(cTrail.later, []);

  // 2. Reverse lookup on archived A: sees both crumbs from C
  const aTrail = boards.boardBreadcrumbs(cwd, aDir);
  assert.deepEqual(aTrail.earlier, []);
  assert.deepEqual(
    aTrail.later.map((x) => ({ verb: x.verb, ref: x.ref, reason: x.reason })),
    [
      { verb: 'builds on', ref: `discussions/${cName}`, reason: 'reuses the toggle' },
      { verb: 'changes', ref: `discussions/${cName}`, reason: 'default from hidden to shown' },
    ],
  );

  // 3. Forward lookup on D (.continued-from only) and E (.continued-from deduplicated by crumb)
  const dTrail = boards.boardBreadcrumbs(cwd, dDir);
  assert.deepEqual(
    dTrail.earlier.map((x) => ({ verb: x.verb, status: x.status, ref: x.ref, reason: x.reason })),
    [{ verb: 'continued from', status: 'available', ref: `discussions/archive/${bName}`, reason: null }],
  );
  const eTrail = boards.boardBreadcrumbs(cwd, eDir);
  assert.deepEqual(
    eTrail.earlier.map((x) => ({ verb: x.verb, status: x.status, ref: x.ref, reason: x.reason })),
    [{ verb: 'changes', status: 'available', ref: `discussions/archive/${bName}`, reason: 'refined the promoted idea' }],
  );

  // 4. Reverse lookup on promoted B: C (via brainstorms/ crumb), D (via .continued-from),
  // and E (crumb only — .continued-from deduplicated in reverse too).
  const bTrail = boards.boardBreadcrumbs(cwd, bDir);
  assert.deepEqual(bTrail.earlier, []);
  assert.deepEqual(
    bTrail.later.map((x) => ({ verb: x.verb, ref: x.ref, reason: x.reason })),
    [
      { verb: 'builds on', ref: `discussions/${cName}`, reason: 'uses the promoted idea' },
      { verb: 'continued from', ref: `discussions/${dName}`, reason: null },
      { verb: 'changes', ref: `discussions/${eName}`, reason: 'refined the promoted idea' },
    ],
  );
});

test('briefing() lists later boards that changed a resumed/fresh board before its closing statement, and adds nothing when none changed it', (t) => {
  const { cwd, ctx, boards } = makeBoardsHarness(t);

  const baseName = '2026-12-10-marks-toggle';
  const baseDir = join(cwd, 'discussions', baseName);
  mkdirSync(baseDir, { recursive: true });
  writeFileSync(join(baseDir, 'closing-statement.md'), '# Closing\n\nMarks default is hidden. See pending-instructions.md.\n');

  // 1. No later boards yet -> prompt adds nothing and never claims "still valid".
  ctx.board = { name: baseName, dir: baseDir, title: 'Marks toggle', continued: true };
  const withoutChanges = boards.briefing(ctx);
  assert.doesNotMatch(withoutChanges, /Later boards changed/);
  assert.doesNotMatch(withoutChanges, /still valid/i);
  assert.match(withoutChanges, /Start from its closing statement:/);

  // 2. A later board that only `builds on` it -> still adds nothing.
  const buildName = '2026-12-11-shortcuts';
  const buildDir = join(cwd, 'discussions', buildName);
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, 'closing-statement.md'), `# Closing\n\nSee pending-instructions.md.\n\n## Breadcrumbs\n- builds on: discussions/${baseName} — reuses the toggle\n`);
  boards.invalidateTrails(ctx);
  const buildsOnly = boards.briefing(ctx);
  assert.doesNotMatch(buildsOnly, /Later boards changed/);
  assert.doesNotMatch(buildsOnly, /still valid/i);

  // 3. A later board that `changes` it -> listed before the closing statement.
  const changeName = '2026-12-12-marks-default';
  const changeDir = join(cwd, 'discussions', 'archive', changeName);
  mkdirSync(changeDir, { recursive: true });
  writeFileSync(join(changeDir, 'closing-statement.md'), `# Closing\n\nSee pending-instructions.md.\n\n## Breadcrumbs\n- changes: discussions/${baseName} — default from hidden to shown\n`);
  boards.invalidateTrails(ctx);
  const withChanges = boards.briefing(ctx);
  assert.match(withChanges, /Later boards changed ideas from this board \(these may replace decisions in the closing statement below\):/);
  assert.match(withChanges, new RegExp(`- discussions/archive/${changeName} — default from hidden to shown`));
  assert.ok(withChanges.indexOf('Later boards changed') < withChanges.indexOf('Start from its closing statement:'));
  assert.doesNotMatch(withChanges, new RegExp(buildName));
});

test('header() caches trail lookups across ordinary header updates and refreshes live and Peek trails on move and delete', async (t) => {
  const { handleLine, reloaded, setAgentEnabled } = await import('../src/ui.mjs');
  const { createRoom } = await import('../src/room.mjs');
  const docs = await import('../src/docs.mjs');
  const usage = await import('../src/usage.mjs');

  const cwd = mkdtempSync(join(tmpdir(), 'trail-cache-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const rooms = new Map();
  const makeUiCtx = (id, keySuffix = '') => {
    const state = { transcript: [], seen: new Map() };
    const fake = (name) => ({ name, provider: 'claude', turn: async () => 'PASS' });
    const events = [];
    const ctx = {
      id,
      cwd,
      key: `${cwd}${keySuffix}`,
      hub: { rooms, noScreen: false },
      state,
      sessions: new Map(),
      room: createRoom([fake('A'), fake('B')], state),
      worker: fake('W'),
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      docs: { ...docs, broadcast: (_screen, ev) => events.push(ev) },
      usage: { ...usage, fetchQuota: async () => null },
      totals: {},
      screen: { clients: new Set(), transcript: state.transcript, worker: [] },
      logPath: null,
      board: null,
      events,
    };
    rooms.set(ctx.key, ctx);
    return ctx;
  };

  // Board A (closed, archived) and Board B (active, open)
  const aName = '2026-12-10-origin';
  const aDir = join(cwd, 'discussions', 'archive', aName);
  mkdirSync(join(aDir, 'transcripts'), { recursive: true });
  writeFileSync(join(aDir, 'closing-statement.md'), '# A\n\nSee pending-instructions.md.\n');
  checkpointsStore.setClosed(cwd, aName, true);

  const bName = '2026-12-12-current';
  const bDir = join(cwd, 'discussions', bName);
  mkdirSync(join(bDir, 'transcripts'), { recursive: true });
  writeFileSync(join(bDir, 'closing-statement.md'), `# B\n\nSee pending-instructions.md.\n\n## Breadcrumbs\n- builds on: discussions/${aName} — uses A\n`);

  const ctx = makeUiCtx('main', '');
  ctx.board = { name: bName, dir: bDir, title: 'Current Board', continued: false };
  ctx.logPath = join(bDir, 'transcripts', 'session-2026-12-12-1000.md');
  writeFileSync(ctx.logPath, '# Current\n');

  // 1. Initial show computes and caches the trail.
  await reloaded(ctx);
  assert.equal(ctx.screen.room.trail?.earlier.length, 1);
  assert.equal(ctx.screen.room.trail?.later.length, 0);

  // 2. Add a new closed board C on disk WITHOUT triggering an invalidation event,
  // then trigger an ordinary header update (setAgentEnabled): cached trail must NOT re-scan disk!
  const cName = '2026-12-15-later';
  const cDir = join(cwd, 'discussions', 'archive', cName);
  mkdirSync(cDir, { recursive: true });
  writeFileSync(join(cDir, 'closing-statement.md'), `# C\n\nSee pending-instructions.md.\n\n## Breadcrumbs\n- changes: discussions/${bName} — changed B\n- changes: discussions/${aName} — changed A\n`);
  checkpointsStore.setClosed(cwd, cName, true);

  ctx.state.transcript.push({ speaker: 'A', text: 'boom', error: true });
  setAgentEnabled(ctx, 'A', false);
  assert.equal(ctx.screen.room.trail?.later.length, 0, 'ordinary header update must reuse cached trail');

  // 3. Peek at archived A: peekBoard computes A's trail (including C).
  await handleLine(`/peek archive/${aName}`, ctx);
  assert.equal(ctx.screen.peek?.trail?.later.length, 2);

  // 4. Move C from archive -> deferred: invalidates cache and refreshes BOTH live room.trail and visible peek.trail!
  await handleLine(`/move archive/${cName} deferred`, ctx);
  assert.equal(ctx.screen.room.trail?.later.length, 1);
  assert.equal(ctx.screen.room.trail?.later[0].ref, `discussions/deferred/${cName}`);
  assert.ok(ctx.screen.peek?.trail?.later.some((entry) => entry.ref === `discussions/deferred/${cName}`));

  // 5. Delete C: invalidates cache and removes C from BOTH live room.trail and visible peek.trail!
  await handleLine(`/delete deferred/${cName}`, ctx);
  assert.equal(ctx.screen.room.trail?.later.length, 0);
  assert.ok(!ctx.screen.peek?.trail?.later.some((entry) => entry.name === cName || entry.ref?.includes(cName)));
});

test('brainstorm conversion ends a sibling Peek on the converted brainstorm while refreshing Peeks on other boards', async (t) => {
  const { handleLine, reloaded } = await import('../src/ui.mjs');
  const { createRoom } = await import('../src/room.mjs');
  const docs = await import('../src/docs.mjs');
  const usage = await import('../src/usage.mjs');

  const cwd = mkdtempSync(join(tmpdir(), 'convert-peek-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));

  const rooms = new Map();
  const makeUiCtx = (id, keySuffix = '') => {
    const state = { transcript: [], seen: new Map() };
    const fake = (name) => ({ name, provider: 'claude', turn: async () => 'PASS' });
    const events = [];
    const ctx = {
      id,
      cwd,
      key: `${cwd}${keySuffix}`,
      hub: { rooms, noScreen: false },
      state,
      sessions: new Map(),
      room: createRoom([fake('A'), fake('B')], state),
      worker: fake('W'),
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      docs: { ...docs, broadcast: (_screen, ev) => events.push(ev) },
      usage: { ...usage, fetchQuota: async () => null },
      totals: {},
      screen: { clients: new Set(), transcript: state.transcript, worker: [] },
      logPath: null,
      board: null,
      events,
    };
    rooms.set(ctx.key, ctx);
    return ctx;
  };

  // Brainstorm to be converted (closed, active in brainstorms/)
  const bName = '2026-12-10-idea-to-convert';
  const bDir = join(cwd, 'brainstorms', bName);
  mkdirSync(join(bDir, 'transcripts'), { recursive: true });
  writeFileSync(join(bDir, 'transcripts', 'session-2026-12-10-0900.md'), '# Idea\n');

  // Another closed sprint that was continued from the brainstorm
  const otherName = '2026-12-11-follow-up';
  const otherDir = join(cwd, 'discussions', 'archive', otherName);
  mkdirSync(join(otherDir, 'transcripts'), { recursive: true });
  writeFileSync(join(otherDir, '.continued-from'), `from: brainstorms/${bName}\nstatus: verified\ntranscript: session-2026-12-10-0900.md\n`);
  checkpointsStore.setClosed(cwd, otherName, true);

  // Live board for sibling contexts
  const liveName = '2026-12-12-live';
  const liveDir = join(cwd, 'discussions', liveName);
  mkdirSync(join(liveDir, 'transcripts'), { recursive: true });
  const liveLog = join(liveDir, 'transcripts', 'session-2026-12-12-1000.md');
  writeFileSync(liveLog, '# Live\n');

  // Context 1: runs conversion; Context 2: peeking at brainstorm being converted; Context 3: peeking at otherName
  const ctxMain = makeUiCtx('main', '');
  ctxMain.board = { name: liveName, dir: liveDir, title: 'Live', continued: false };
  ctxMain.logPath = liveLog;

  const ctxPeekConverted = makeUiCtx('peek-converted', '#d1');
  ctxPeekConverted.board = { name: liveName, dir: liveDir, title: 'Live', continued: false };
  ctxPeekConverted.logPath = liveLog;

  const ctxPeekOther = makeUiCtx('peek-other', '#d2');
  ctxPeekOther.board = { name: liveName, dir: liveDir, title: 'Live', continued: false };
  ctxPeekOther.logPath = liveLog;

  await reloaded(ctxMain);
  await handleLine(`/peek brainstorms/${bName}`, ctxPeekConverted);
  await handleLine(`/peek archive/${otherName}`, ctxPeekOther);
  assert.equal(ctxPeekConverted.screen.peek?.path, `brainstorms/${bName}`);
  assert.equal(ctxPeekOther.screen.peek?.path, `discussions/archive/${otherName}`);
  assert.equal(ctxPeekOther.screen.peek?.trail?.earlier[0]?.ref, `brainstorms/${bName}`);

  ctxPeekConverted.events.length = 0;
  ctxPeekOther.events.length = 0;

  // Convert brainstorm -> sprint
  await handleLine(`/convert brainstorms/${bName}`, ctxMain);

  // Sibling peeking at the converted brainstorm exits Peek and resets back to its live board.
  assert.equal(ctxPeekConverted.screen.peek, null);
  assert.ok(ctxPeekConverted.events.some((ev) => ev.type === 'reset' && ev.peek === null));
  assert.ok(!ctxPeekConverted.events.some((ev) => ev.type === 'reset' && ev.peek !== null));

  // Sibling peeking at another board stays in Peek and gets its trail refreshed to discussions/<bName>.
  assert.equal(ctxPeekOther.screen.peek?.path, `discussions/archive/${otherName}`);
  assert.equal(ctxPeekOther.screen.peek?.trail?.earlier[0]?.ref, `discussions/${bName}`);
  assert.ok(ctxPeekOther.events.some((ev) => ev.type === 'reset' && ev.peek?.trail?.earlier[0]?.ref === `discussions/${bName}`));

  // Also test the brainstorm -> research conversion path (convertBrainstormToNoWorker)
  const b2Name = '2026-12-13-idea-to-research';
  const b2Dir = join(cwd, 'brainstorms', b2Name);
  mkdirSync(join(b2Dir, 'transcripts'), { recursive: true });
  writeFileSync(join(b2Dir, 'transcripts', 'session-2026-12-13-0900.md'), '# Idea 2\n');

  await handleLine(`/peek brainstorms/${b2Name}`, ctxPeekConverted);
  assert.equal(ctxPeekConverted.screen.peek?.path, `brainstorms/${b2Name}`);
  ctxPeekConverted.events.length = 0;

  await handleLine(`/convert brainstorms/${b2Name} research`, ctxMain);
  assert.equal(ctxPeekConverted.screen.peek, null);
  assert.ok(ctxPeekConverted.events.some((ev) => ev.type === 'reset' && ev.peek === null));
  assert.ok(!ctxPeekConverted.events.some((ev) => ev.type === 'reset' && ev.peek !== null));
});
