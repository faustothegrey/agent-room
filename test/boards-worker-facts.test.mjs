import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as boardKinds from '../src/board-kinds.mjs';
import * as checkpointsStore from '../src/checkpoints.mjs';
import { createBoards } from '../src/boards.mjs';
import { clock, createLaneActions, ensureWorktree, pad, plural, workerPlace } from '../src/lanes.mjs';

function makeBoardsHarness(t, workerFactsOverrides = {}, extraDeps = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'boards-wf-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const notes = [];
  const shop = { lanes: new Map(), writing: new Set(), contexts: 0, log: [], rollbacks: new Map(), closing: new Map() };
  const laneMap = new Map();
  const getLane = (name) => {
    const key = name ?? '';
    if (!laneMap.has(key)) laneMap.set(key, { name: name ?? null, tasks: [], running: null, blockedBy: null, pumping: false });
    return laneMap.get(key);
  };
  const workerFacts = {
    unmergedCommits: async () => [],
    laneUnchangedAtCommit: async () => true,
    isVerifiedRollbackCommit: async () => false,
    leftBehindState: async () => ({ status: { exists: true, dirty: false }, commits: [] }),
    lanePresence: async () => ({ hasBranch: false, hasWorktree: false, branch: null, path: null }),
    pendingWork: async () => null,
    ...workerFactsOverrides,
  };
  const boards = createBoards({
    boardKinds,
    checkpointsStore,
    workerFacts,
    day: () => '2026-12-05',
    hhmm: () => '0900',
    pad,
    clock,
    slug: (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    SCHEDULE_TIME_RE: /^\d{2}:\d{2}$/,
    readSchedule: () => ({ tasks: [] }),
    siblings: (ctx) => [ctx],
    multi: () => false,
    fresh: () => true,
    ownerOf: (ctx) => ctx.board?.name ?? 'room',
    originLabel: (ctx) => ctx.board?.name ?? 'brainstorm',
    baseKey: (ctx) => ctx.cwd,
    roomPath: (ctx) => ctx.cwd,
    roomDefaults: () => ({ agents: 'claude:A', worker: 'claude:Worker' }),
    parseSpec: (spec) => {
      const [provider, name = 'Worker', model = ''] = spec.split(':');
      return { provider, name, model };
    },
    specFor: ({ provider, name, model }) => `${provider}:${name}:${model}`,
    load: async () => ({ room: { agents: [] }, worker: { name: 'Worker' } }),
    wire: () => {},
    note: (_ctx, text, error = false) => { notes.push({ text, error }); },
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
    workerHold: () => null,
    plural,
    shopOf: () => shop,
    laneState: (_s, name) => getLane(name),
    lanesOf: () => [...laneMap.values()],
    runningTasks: () => [],
    queuedTasks: () => [],
    workNote: () => {},
    queueWork: () => {},
    pump: async () => {},
    autoDevInput: () => {},
    cleanupMergedOnClose: async () => null,
    pushMergedOnClose: async () => null,
    ...extraDeps,
    refreshQuota: async () => {},
    pushReplica: () => {},
    recoverWorkerOwner: async () => true,
    startThinking: () => {},
    stopThinking: () => {},
    setScreenThinking: () => {},
    when: () => '2026-12-05 09:00',
    describe: () => 'A',
    writeSchedule: () => {},
    broadcastSchedule: () => {},
    pageOf: () => '/room',
    modelLabel: () => 'default',
    currentSettings: () => ({ agents: [] }),
    saveClosed: () => {},
  });
  const ctx = {
    cwd,
    node: 'mac-mini',
    board: null,
    room: { agents: [] },
    state: { transcript: [], seen: new Map() },
    sessions: new Map(),
    screen: { clients: new Set(), transcript: [], worker: [] },
    docs: { messageView: (m) => m, resetEvent: () => ({ type: 'reset' }) },
    workerSpec: 'claude:Worker',
    closingStatement: async () => 'Closing summary.',
  };
  return { cwd, ctx, shop, notes, boards };
}

test('boards moveBoard defer: refuses own-branch commits, worker/main commits, and failed git check; allows when clean', async (t) => {
  const name = '2026-12-05-defer-check';
  const setupSprint = (cwd) => {
    mkdirSync(join(cwd, 'discussions', name), { recursive: true });
    checkpointsStore.setClosed(cwd, name, true);
  };

  // 1. Own branch unmerged commits
  const h1 = makeBoardsHarness(t, {
    unmergedCommits: async () => [{ branch: `worker/${name}`, commits: ['aaa1111', 'bbb2222'] }],
  });
  setupSprint(h1.cwd);
  assert.equal(await h1.boards.moveBoard(h1.ctx, name, 'deferred'), null);
  assert.equal(h1.notes.at(-1).text, `✗ ${name} can't be deferred: commits on worker/${name} are not merged into main: aaa1111, bbb2222.`);
  assert.equal(existsSync(join(h1.cwd, 'discussions', name)), true);

  // 2. Shared worker/main labelled commits
  const h2 = makeBoardsHarness(t, {
    unmergedCommits: async () => [{ branch: 'worker/main', commits: ['ccc3333'] }],
  });
  setupSprint(h2.cwd);
  assert.equal(await h2.boards.moveBoard(h2.ctx, name, 'deferred'), null);
  assert.equal(h2.notes.at(-1).text, `✗ ${name} can't be deferred: commits on worker/main are not merged into main: ccc3333.`);

  // 3. Git check fails
  const h3 = makeBoardsHarness(t, {
    unmergedCommits: async () => { throw new Error('git rev-list: bad revision'); },
  });
  setupSprint(h3.cwd);
  assert.equal(await h3.boards.moveBoard(h3.ctx, name, 'deferred'), null);
  assert.equal(h3.notes.at(-1).text, "✗ Can't check unmerged commits: git rev-list: bad revision");

  // 4. No unmerged commits -> moves to deferred/
  const h4 = makeBoardsHarness(t, { unmergedCommits: async () => [] });
  setupSprint(h4.cwd);
  assert.deepEqual(await h4.boards.moveBoard(h4.ctx, name, 'deferred'), { name });
  assert.equal(existsSync(join(h4.cwd, 'discussions', 'deferred', name)), true);
});

test('boards rollbackReport and confirmRollbackArchive use workerFacts and refuse archive when HEAD moved', async (t) => {
  const name = '2026-12-05-rollback-check';
  const sha = 'a'.repeat(40);
  let verified = false;
  let unchanged = false;
  const h = makeBoardsHarness(t, {
    isVerifiedRollbackCommit: async (_ctx, n, id) => {
      assert.equal(n, name);
      assert.equal(id, sha);
      return verified;
    },
    laneUnchangedAtCommit: async (_ctx, n, id) => {
      assert.equal(n, name);
      assert.equal(id, sha);
      return unchanged;
    },
  });
  mkdirSync(join(h.cwd, 'discussions', name), { recursive: true });
  checkpointsStore.setClosed(h.cwd, name, true);

  const rollback = { name, task: 'rollback', status: 'running', report: null, commit: null };
  h.shop.rollbacks.set(name, rollback);

  // Unverified commit stays needs review
  await h.boards.rollbackReport(h.ctx, rollback, { text: `Done.\nRollback ready: ${sha}` });
  assert.equal(rollback.status, 'needs review');
  assert.equal(rollback.commit, null);

  // Verified commit becomes ready
  verified = true;
  await h.boards.rollbackReport(h.ctx, rollback, { text: `Done.\nRollback ready: ${sha}` });
  assert.equal(rollback.status, 'ready');
  assert.equal(rollback.commit, sha);

  // Confirm archive refused when HEAD moved / lane changed
  unchanged = false;
  await h.boards.confirmRollbackArchive(h.ctx, name);
  assert.equal(h.notes.at(-1).text, '✗ The worker state changed since the rollback report. Resolve it and request a fresh rollback report before archiving.');
  assert.equal(existsSync(join(h.cwd, 'discussions', name)), true);

  // Confirm archive succeeds when lane unchanged
  unchanged = true;
  await h.boards.confirmRollbackArchive(h.ctx, name);
  assert.equal(existsSync(join(h.cwd, 'discussions', 'archive', name)), true);
  assert.equal(h.shop.rollbacks.has(name), false);
});

test('boards confirmRollbackArchive and rollbackReport propagate HEAD-check errors and reset shop.confirming', async (t) => {
  const name = '2026-12-05-rollback-head-err';
  const sha = 'b'.repeat(40);
  const headErr = new Error('git rev-parse: not a git repository');
  const h = makeBoardsHarness(t, {
    isVerifiedRollbackCommit: async () => { throw headErr; },
    laneUnchangedAtCommit: async () => { throw headErr; },
  });
  mkdirSync(join(h.cwd, 'discussions', name), { recursive: true });
  checkpointsStore.setClosed(h.cwd, name, true);

  const rollback = { name, task: 'rollback', status: 'running', report: null, commit: null };
  h.shop.rollbacks.set(name, rollback);

  await assert.rejects(
    () => h.boards.rollbackReport(h.ctx, rollback, { text: `Done.\nRollback ready: ${sha}` }),
    (err) => err === headErr,
  );
  assert.equal(rollback.status, 'needs review');
  assert.equal(rollback.commit, null);

  rollback.status = 'ready';
  rollback.commit = sha;
  await assert.rejects(
    () => h.boards.confirmRollbackArchive(h.ctx, name),
    (err) => err === headErr,
  );
  assert.equal(h.shop.confirming, false);
  assert.equal(existsSync(join(h.cwd, 'discussions', name)), true);
  assert.equal(existsSync(join(h.cwd, 'discussions', 'archive', name)), false);
});

test('boards leftBehind reports inspection failure as "it could not be inspected" and keeps exact wording', async (t) => {
  const name = '2026-12-05-left-behind';
  const at = '2026-12-05T08:15:00.000Z';
  const expectedClock = clock(at);
  const record = { task: 'Fix bug', at, before: '1'.repeat(40), lane: name };

  // Failed inspection (throws) -> "it could not be inspected", not "it is clean"
  const hFail = makeBoardsHarness(t, {
    leftBehindState: async () => { throw new Error('git broken'); },
  });
  const failMsg = await hFail.boards.leftBehind(hFail.ctx, name, record);
  assert.equal(failMsg, `Result unknown: [${name}] "Fix bug" (started ${expectedClock}) was interrupted by Restart, Quit or a crash. Check the worktree (it could not be inspected).`);

  // Null status -> "it could not be inspected"
  const hNull = makeBoardsHarness(t, {
    leftBehindState: async () => ({ status: null, commits: null }),
  });
  const nullStoppedMsg = await hNull.boards.leftBehind(hNull.ctx, name, record, { stopped: true });
  assert.equal(nullStoppedMsg, `Result unknown: [${name}] "Fix bug" (started ${expectedClock}) was stopped by the User. Check the worktree (it could not be inspected).`);

  // Dirty worktree
  const hDirty = makeBoardsHarness(t, {
    leftBehindState: async () => ({ status: { exists: true, dirty: true }, commits: null }),
  });
  assert.equal(
    await hDirty.boards.leftBehind(hDirty.ctx, name, record, { stopped: true }),
    `Stopped by the User: [${name}] "Fix bug" (started ${expectedClock}) left uncommitted edits in the worktree. Ask the worker to finish and commit them, or to abandon them.`,
  );

  // Committed before interruption
  const hCommitted = makeBoardsHarness(t, {
    leftBehindState: async () => ({
      status: { exists: true, dirty: false },
      commits: [{ id: 'abcdef1234567890', files: ['src/a.mjs', 'src/b.mjs'] }],
    }),
  });
  assert.equal(
    await hCommitted.boards.leftBehind(hCommitted.ctx, name, record),
    `Interrupted after committing: [${name}] "Fix bug" (started ${expectedClock}): abcdef1 (src/a.mjs, src/b.mjs). Its reply was lost. Ask the worker to check whether the task is complete.`,
  );

  // Clean with no commits
  const hClean = makeBoardsHarness(t, {
    leftBehindState: async () => ({ status: { exists: true, dirty: false }, commits: [] }),
  });
  assert.equal(
    await hClean.boards.leftBehind(hClean.ctx, name, record),
    `Interrupted: [${name}] "Fix bug" (started ${expectedClock}) left no commits or edits in the worktree. It may still have written notes elsewhere, such as the sprint's folder. Send it again if still wanted.`,
  );
});

test('boards deleteResearch refuses when branch or worktree exists or check fails', async (t) => {
  const name = '2026-12-05-delete-check';
  const setupArchived = (cwd) => {
    mkdirSync(join(cwd, 'discussions', 'archive', name), { recursive: true });
    checkpointsStore.setClosed(cwd, name, true);
  };

  // Branch + worktree
  const hBoth = makeBoardsHarness(t, {
    lanePresence: async () => ({ hasBranch: true, hasWorktree: true, branch: `worker/${name}`, path: `/tmp/${name}` }),
  });
  setupArchived(hBoth.cwd);
  await hBoth.boards.deleteResearch(hBoth.ctx, `archive/${name}`);
  assert.equal(hBoth.notes.at(-1).text, `✗ ${name} still has a worker branch worker/${name} and worktree: make it active (and resume it) to use Merge and Close or Close and Discard first. Nothing was deleted.`);
  assert.equal(existsSync(join(hBoth.cwd, 'discussions', 'archive', name)), true);

  // Worktree only
  const hTree = makeBoardsHarness(t, {
    lanePresence: async () => ({ hasBranch: false, hasWorktree: true, branch: `worker/${name}`, path: `/tmp/${name}` }),
  });
  setupArchived(hTree.cwd);
  await hTree.boards.deleteResearch(hTree.ctx, `archive/${name}`);
  assert.equal(hTree.notes.at(-1).text, `✗ ${name} still has a worker worktree (/tmp/${name}): make it active (and resume it) to use Merge and Close or Close and Discard first. Nothing was deleted.`);

  // Check fails
  const hFail = makeBoardsHarness(t, {
    lanePresence: async () => { throw new Error('git worktree: corrupt repo'); },
  });
  setupArchived(hFail.cwd);
  await hFail.boards.deleteResearch(hFail.ctx, `archive/${name}`);
  assert.equal(hFail.notes.at(-1).text, `✗ Can't check worker state for ${name}: git worktree: corrupt repo. Nothing was deleted.`);
  assert.equal(existsSync(join(hFail.cwd, 'discussions', 'archive', name)), true);

  // Neither exists -> deletes
  const hClean = makeBoardsHarness(t, {
    lanePresence: async () => ({ hasBranch: false, hasWorktree: false, branch: `worker/${name}`, path: `/tmp/${name}` }),
  });
  setupArchived(hClean.cwd);
  await hClean.boards.deleteResearch(hClean.ctx, `archive/${name}`);
  assert.equal(existsSync(join(hClean.cwd, 'discussions', 'archive', name)), false);
});

test('boards closeNamedBoard pendingWorkLine keeps exact wording', async (t) => {
  const name = '2026-12-05-pending-line';
  const h = makeBoardsHarness(t, {
    pendingWork: async () => ({ branch: `worker/${name}`, ahead: 2, dirty: true, path: `/repo.workers/${name}` }),
  });
  const dir = join(h.cwd, 'discussions', name);
  mkdirSync(dir, { recursive: true });
  h.ctx.board = { name, dir, title: name };

  const ok = await h.boards.closeNamedBoard(h.ctx, name);
  assert.equal(ok, true);
  const statement = readFileSync(join(dir, 'closing-statement.md'), 'utf8');
  assert.equal(
    statement,
    `Closing summary.\n\nWorker work pending on mac-mini: \`worker/${name}\`, 2 commits not in main, uncommitted edits: yes, worktree \`/repo.workers/${name}\`.\n`,
  );
});

test('boards closeNamedBoard pushes at Close, still closes on push failure with closing-statement note, and works on workbenches', async (t) => {
  // 1. Sprint with push failure: closes anyway and writes push-pending line into closing-statement.md alongside cleanup line.
  const sprintName = '2026-12-12-close-push-fail';
  const hSprint = makeBoardsHarness(t, {}, {
    cleanupMergedOnClose: async () => 'Worker worktree and branch removed (already merged).',
    pushMergedOnClose: async () => ({
      ok: false,
      branch: 'main',
      target: 'origin/main',
      reason: 'rejected (non-fast-forward)',
      line: 'Room branch `main` still needs pushing: rejected (non-fast-forward).',
    }),
  });
  const sprintDir = join(hSprint.cwd, 'discussions', sprintName);
  mkdirSync(sprintDir, { recursive: true });
  hSprint.ctx.board = { name: sprintName, dir: sprintDir, title: sprintName };
  assert.equal(await hSprint.boards.closeNamedBoard(hSprint.ctx, sprintName), true);
  assert.equal(hSprint.boards.closedBoards(hSprint.ctx).includes(sprintName), true);
  assert.equal(
    readFileSync(join(sprintDir, 'closing-statement.md'), 'utf8'),
    'Closing summary.\n\nWorker worktree and branch removed (already merged).\n\nRoom branch `main` still needs pushing: rejected (non-fast-forward).\n',
  );

  // 2. Workbench with push failure: closes anyway without writing closing-statement.md, and calls pushMergedOnClose.
  const wbName = '2026-12-12-wb-close-push-fail';
  let wbPushCalled = false;
  const hWb = makeBoardsHarness(t, {}, {
    pushMergedOnClose: async () => {
      wbPushCalled = true;
      return { ok: false, branch: 'main', target: null, reason: 'no remote configured', line: 'Room branch `main` still needs pushing: no remote configured.' };
    },
  });
  const wbDir = join(hWb.cwd, 'discussions', wbName);
  mkdirSync(wbDir, { recursive: true });
  writeFileSync(join(wbDir, '.workbench'), '');
  hWb.ctx.board = { name: wbName, dir: wbDir, title: wbName };
  hWb.ctx.state.workbench = true;
  assert.equal(await hWb.boards.closeNamedBoard(hWb.ctx, wbName), true);
  assert.equal(wbPushCalled, true);
  assert.equal(hWb.boards.closedBoards(hWb.ctx).includes(wbName), true);
  assert.equal(existsSync(join(wbDir, 'closing-statement.md')), false);
});

test('lanes workerFacts reports real Git facts and propagates git failures without swallowing them', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lanes-wf-'));
  t.after(() => {
    rmSync(`${root}.worker`, { recursive: true, force: true });
    rmSync(`${root}.workers`, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt');
  git(root, 'commit', '-q', '-m', 'init');

  const name = '2026-12-05-real-facts';
  const handle = Symbol('opaque-room');
  let mockLeftovers = false;
  const actions = createLaneActions({
    boards: { laneOf: () => name },
    workshop: {
      lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
      roomRoot: () => root,
      leftovers: async () => mockLeftovers,
    },
  });
  const wf = actions.workerFacts;

  // Before worktree exists
  assert.deepEqual(await wf.unmergedCommits(handle, name), []);
  assert.deepEqual(await wf.lanePresence(handle, name), {
    hasBranch: false,
    hasWorktree: false,
    branch: `worker/${name}`,
    path: (await workerPlace(root, name)).path,
  });
  assert.equal(await wf.pendingWork(handle, name), null);

  // Create own worktree and commit
  const own = await workerPlace(root, name);
  await ensureWorktree(own);
  const before = git(own.path, 'rev-parse', 'HEAD');
  writeFileSync(join(own.path, 'work.txt'), 'v1\n');
  git(own.path, 'add', 'work.txt');
  git(own.path, 'commit', '-q', '-m', `[${name}] add work`);
  const workSha = git(own.path, 'rev-parse', 'HEAD');

  // Also add a labelled commit on worker/main
  const shared = await workerPlace(root, null);
  await ensureWorktree(shared);
  writeFileSync(join(shared.path, 'shared.txt'), 's1\n');
  git(shared.path, 'add', 'shared.txt');
  git(shared.path, 'commit', '-q', '-m', `[${name}] shared work`);
  const sharedSha = git(shared.path, 'rev-parse', 'HEAD');

  assert.deepEqual(await wf.unmergedCommits(handle, name), [
    { branch: `worker/${name}`, commits: [workSha] },
    { branch: 'worker/main', commits: [sharedSha] },
  ]);
  assert.deepEqual(await wf.lanePresence(handle, name), {
    hasBranch: true,
    hasWorktree: true,
    branch: `worker/${name}`,
    path: own.path,
  });
  assert.deepEqual(await wf.pendingWork(handle, name), {
    branch: `worker/${name}`,
    ahead: 1,
    dirty: false,
    path: own.path,
  });
  assert.deepEqual(await wf.leftBehindState(handle, name, { lane: name, before }), {
    status: { exists: true, dirty: false },
    commits: [{ id: workSha, files: ['work.txt'] }],
  });

  // Rollback commit verification and unchanged check
  assert.equal(await wf.isVerifiedRollbackCommit(handle, name, workSha), false);
  git(own.path, 'commit', '--allow-empty', '-q', '-m', `[${name}] rollback\n\nAgent-Room-Rollback-Origin: ${name}`);
  const rbSha = git(own.path, 'rev-parse', 'HEAD');
  assert.equal(await wf.isVerifiedRollbackCommit(handle, name, rbSha), true);
  assert.equal(await wf.laneUnchangedAtCommit(handle, name, rbSha), true);
  assert.equal(await wf.laneUnchangedAtCommit(handle, name, workSha), false);
  mockLeftovers = true;
  assert.equal(await wf.laneUnchangedAtCommit(handle, name, rbSha), false);
  mockLeftovers = false;

  // Rename main away so `main..worker/<name>` fails -> must throw, not return []
  git(root, 'branch', '-m', 'main', 'trunk');
  await assert.rejects(() => wf.unmergedCommits(handle, name));

  // Missing worktree directory -> rev-parse HEAD fails and rejects (not false) for both rollback checks
  rmSync(own.path, { recursive: true, force: true });
  await assert.rejects(() => wf.laneUnchangedAtCommit(handle, name, rbSha), /git rev-parse:/);
  await assert.rejects(() => wf.isVerifiedRollbackCommit(handle, name, rbSha), /git rev-parse:/);
});
