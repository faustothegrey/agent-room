import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkWorkerReport, createLaneActions, ensureWorktree, git, gitRaw, gitStatus, hasMergeTree, linkDeps, pushBranch, readTested, sharedWorktree, workerPlace, worktreeStatus } from '../src/lanes.mjs';
import { NOTES } from '../src/lanes.mjs';
import { workerLocation } from '../src/instructions.mjs';

function makeGitFixture(t, { name = '2026-12-04-alpha' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lanes-unit-'));
  t.after(() => {
    rmSync(`${root}.worker`, { recursive: true, force: true });
    rmSync(`${root}.workers`, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 't');
  git(root, 'config', 'user.email', 't@t');
  writeFileSync(join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt');
  git(root, 'commit', '-q', '-m', 'init');
  mkdirSync(join(root, 'discussions', name), { recursive: true });

  // Opaque handle (a Symbol): proves createLaneActions never reads or writes fields on ctx.
  const handle = Symbol('opaque-room');
  let activeLock = null;
  let refreshSeq = 0;
  const closed = new Set();
  const clearedSessions = [];
  const clearedHolds = [];
  const closeCalls = [];
  const mergedRecords = [];
  const mergedStore = new Map();
  let failRecordMerged = null;
  const queuedCatchUps = [];
  const notifications = [];
  const workerDirPaths = [];
  const workerInfoUpdates = [];
  let otherRounds = 0;
  let otherRunning = [];
  let otherQueued = [];
  let boardTaskList = [];

  const boards = {
    resolveSprint: (_h, n) => (existsSync(join(root, 'discussions', n)) ? { name: n, section: null } : null),
    isClosed: (_h, n) => closed.has(n),
    laneOf: () => name,
    openBoardHandle: (_h, n) => (n === name ? handle : null),
    countOtherActiveRounds: () => otherRounds,
    clearWorkerSession: (_h, n) => { clearedSessions.push(n); },
    closeBoard: async (_h, n, opts) => { closed.add(n); closeCalls.push({ name: n, opts }); },
    readMerged: (_h, n) => mergedStore.get(n) ?? null,
    writeMerged: (_h, n, list) => {
      if (!list?.length) mergedStore.delete(n);
      else mergedStore.set(n, { name: n, merges: list });
    },
    recordMerged: (_h, n, entry) => {
      if (failRecordMerged) throw new Error(failRecordMerged);
      mergedRecords.push({ name: n, ...entry });
      const prev = mergedStore.get(n);
      mergedStore.set(n, { name: n, merges: [...(prev?.merges ?? []), entry] });
    },
    clearMerged: (_h, n) => { mergedStore.delete(n); },
  };

  const workshop = {
    lanePlace: (_h, lane) => workerPlace(root, lane ?? null),
    roomRoot: () => root,
    leftovers: async () => false,
    currentCloseLock: () => activeLock,
    acquireCloseLock(_h, label) {
      if (activeLock) return { ok: false, holder: activeLock };
      activeLock = label;
      return { ok: true, release() { if (activeLock === label) activeLock = null; } };
    },
    isBoardClosing: () => false,
    boardTasks: () => boardTaskList,
    otherTasks: () => ({ running: otherRunning, queued: otherQueued }),
    clearLaneHold: (_h, n) => { clearedHolds.push(n); },
    queueCatchUp: (h, text) => { queuedCatchUps.push({ h, text }); },
    setWorkerDirPath: (_h, p) => { workerDirPaths.push(p); },
    beginRefresh() {
      const seq = ++refreshSeq;
      return { isCurrent: () => seq === refreshSeq, handles: () => [handle] };
    },
    broadcastWorkerInfo: (_h, info) => { workerInfoUpdates.push([handle, info]); },
    applyWorkerInfoUpdates: (updates) => { workerInfoUpdates.push(...updates); },
    notify: (_h, text, error) => { notifications.push({ text, error }); },
    workNote: (_h, text, error) => { notifications.push({ text, error }); },
  };

  const actions = createLaneActions({ boards, workshop });
  return {
    root, name, handle, git, actions,
    state: {
      setOtherRounds: (n) => { otherRounds = n; },
      setOtherTasks: (r, q) => { otherRunning = r; otherQueued = q; },
      setBoardTasks: (list) => { boardTaskList = list; },
      getLock: () => activeLock,
      setLock: (v) => { activeLock = v; },
      setFailRecordMerged: (msg) => { failRecordMerged = msg; },
    },
    clearedSessions, clearedHolds, closeCalls, mergedRecords, mergedStore, queuedCatchUps, notifications, workerDirPaths, workerInfoUpdates,
  };
}

test('createLaneActions: Close and Discard previews, detects changes, saves discard ref, cleans up, and closes via ports', async (t) => {
  const f = makeGitFixture(t);
  const place = await workerPlace(f.root, f.name);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'feat.txt'), 'v1\n');
  f.git(place.path, 'add', 'feat.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] work`);

  const preview1 = await f.actions.discardPreview(f.handle, f.name);
  assert.equal(preview1.ok, true);
  assert.equal(preview1.preview.commits.length, 1);

  // Lock contention is refused through Workshop port.
  f.state.setLock('Close and Merge for other');
  await assert.rejects(() => f.actions.closeAndDiscard(f.handle, f.name, preview1.preview.snapshot), /already in progress/);
  f.state.setLock(null);

  // Change between clicks returns changed: true with a fresh snapshot.
  writeFileSync(join(place.path, 'extra.txt'), 'untracked\n');
  const changed = await f.actions.closeAndDiscard(f.handle, f.name, preview1.preview.snapshot);
  assert.equal(changed.changed, true);

  // Confirm with fresh snapshot: saves discard ref, removes worktree/branch, clears hold & session, closes board.
  const res = await f.actions.closeAndDiscard(f.handle, f.name, changed.preview.snapshot);
  assert.equal(res.ok, true);
  assert.match(res.savedRef, new RegExp(`^refs/discarded/${f.name}/`));
  assert.equal(existsSync(place.path), false);
  assert.equal(f.git(f.root, 'branch', '--list', place.branch), '');
  assert.deepEqual(f.clearedHolds, [f.name]);
  assert.deepEqual(f.clearedSessions, [f.name]);
  assert.equal(f.closeCalls.length, 1);
  assert.match(f.closeCalls[0].opts.extraLine, /Worker work discarded: 1 commit kept/);
  assert.equal(f.state.getLock(), null);
});

test('createLaneActions: Catch up, Close and Merge, and refreshWorker work through opaque handle and narrow ports', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-04-beta' });
  const place = await workerPlace(f.root, f.name);

  // refreshWorker with prepare creates worktree and updates workerDirPath + workerInfo via Workshop port.
  await f.actions.refreshWorker(f.handle, { prepare: true });
  assert.equal(f.workerDirPaths.at(-1), place.cwd);
  assert.ok(f.workerInfoUpdates.length >= 1);

  // Commit on worker branch.
  writeFileSync(join(place.path, 'feature.txt'), 'hello\n');
  f.git(place.path, 'add', 'feature.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] add feature`);

  // Move main ahead -> mergeReadiness offers catchUp, and catchUpWithBranch queues work via Workshop port.
  writeFileSync(join(f.root, 'main-move.txt'), 'main\n');
  f.git(f.root, 'add', 'main-move.txt');
  f.git(f.root, 'commit', '-q', '-m', 'main moves');
  const behindState = await f.actions.mergeReadiness(f.handle, place);
  assert.equal(behindState.catchUp, true);

  const catchUpRes = await f.actions.catchUpWithBranch(f.handle, f.name);
  assert.deepEqual(catchUpRes, { ok: true, targetBranch: 'main' });
  assert.equal(f.queuedCatchUps.length, 1);
  assert.equal(f.queuedCatchUps[0].h, f.handle);
  assert.match(f.queuedCatchUps[0].text, /AGENT_ROOM_TEST_READONLY=1/);

  // Merge main into worker branch and record passing Tested: line.
  f.git(place.path, 'merge', '-q', '--no-ff', 'main', '-m', `[${f.name}] catch up with main`);
  const branchSha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${branchSha} with main ${mainSha}: tests passed`, f.name, 'W');

  // Preview includes activeWorkNotice assembled from Boards + Workshop ports.
  f.state.setOtherRounds(1);
  f.state.setOtherTasks([{ owner: 'other', lane: 'other' }], []);
  const preview = await f.actions.closeMergePreview(f.handle, f.name);
  assert.equal(preview.ok, true);
  assert.match(preview.preview.activeNotice, /1 sprint in a round, 1 worker task running \(worker\/other\)/);

  // Confirm merge: merges into main, removes worktree & branch, clears hold & session, closes board, releases lock.
  const merged = await f.actions.closeAndMerge(f.handle, f.name, preview.preview.snapshot);
  assert.equal(merged.ok, true);
  assert.equal(existsSync(join(f.root, 'feature.txt')), true);
  assert.equal(existsSync(place.path), false);
  assert.equal(f.git(f.root, 'branch', '--list', place.branch), '');
  assert.deepEqual(f.clearedHolds, [f.name]);
  assert.deepEqual(f.clearedSessions, [f.name]);
  assert.equal(f.closeCalls.length, 1);
  assert.match(f.closeCalls[0].opts.extraLine, /Worker work merged into `main`/);
  assert.equal(f.state.getLock(), null);
});

test('pushBranch & closeAndMerge(push: true): pushes to local bare remote, or reports push pending without remote', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-05-push' });
  const place = await workerPlace(f.root, f.name);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'p.txt'), 'ok\n');
  f.git(place.path, 'add', 'p.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] work`);
  const branchSha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${branchSha} with main ${mainSha}: tests passed`, f.name, 'W');

  // With no remote configured: pushBranch reports no remote configured, and closeAndMerge keeps merge + push pending.
  const noRemote = await pushBranch(f.root, 'main');
  assert.equal(noRemote.ok, false);
  assert.match(noRemote.reason, /no remote configured/);

  const merged = await f.actions.closeAndMerge(f.handle, f.name, null, { skipSnapshot: true, push: true });
  assert.equal(merged.ok, true);
  assert.equal(merged.pushed, false);
  assert.match(merged.pushError, /no remote configured/);
  assert.match(f.closeCalls[0].opts.extraLine, /Room branch `main` still needs pushing: no remote configured\./);
  assert.equal(f.closeCalls[0].opts.skipPush, true);
  assert.ok(f.notifications.some((n) => n.text.includes('Room branch main still needs pushing (no remote configured)')));

  // Adding a local bare remote lets pushBranch succeed cleanly.
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  const pushed = await pushBranch(f.root, 'main');
  assert.equal(pushed.ok, true);
  assert.equal(pushed.target, 'origin/main');
  assert.equal(f.git(bare, 'rev-parse', 'main'), f.git(f.root, 'rev-parse', 'main'));
});

test('closeAndMerge: refuses to merge if worker branch moved after expectedBranchHead verification', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-05-moved' });
  const place = await workerPlace(f.root, f.name);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'a.txt'), 'v1\n');
  f.git(place.path, 'add', 'a.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] v1`);
  const verifiedSha = f.git(place.path, 'rev-parse', 'HEAD');

  // Branch moves after verification and gets a passing Tested: report for the new tip.
  writeFileSync(join(place.path, 'b.txt'), 'v2\n');
  f.git(place.path, 'add', 'b.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] v2`);
  const movedSha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${movedSha} with main ${mainSha}: tests passed`, f.name, 'W');

  const res = await f.actions.closeAndMerge(f.handle, f.name, null, { skipSnapshot: true, push: true, expectedBranchHead: verifiedSha });
  assert.deepEqual(res, { branchMoved: true, expected: verifiedSha, actual: movedSha });
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), mainSha, 'main must not move when branchHead moved');
  assert.equal(f.closeCalls.length, 0);
  assert.equal(f.state.getLock(), null);
});

test('closeAndMerge: merges only expectedBranchHead and keeps worktree, branch, and sprint open if branch moves during merge', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-05-partial' });
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-partial-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  f.git(f.root, 'push', '-q', '-u', 'origin', 'main');

  const place = await workerPlace(f.root, f.name);
  await ensureWorktree(place);
  writeFileSync(join(place.path, 'approved.txt'), 'approved\n');
  f.git(place.path, 'add', 'approved.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] approved`);
  const approvedSha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${approvedSha} with main ${mainSha}: tests passed`, f.name, 'W');

  let newerSha = null;
  const res = await f.actions.closeAndMerge(f.handle, f.name, null, {
    skipSnapshot: true,
    push: true,
    expectedBranchHead: approvedSha,
    _beforeMerge: async (p) => {
      writeFileSync(join(p.path, 'newer.txt'), 'unapproved\n');
      f.git(p.path, 'add', 'newer.txt');
      f.git(p.path, 'commit', '-q', '-m', `[${f.name}] newer unapproved`);
      newerSha = f.git(p.path, 'rev-parse', 'HEAD');
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.partial, true);
  assert.equal(res.branchMovedAfterMerge, true);
  assert.equal(res.expected, approvedSha);
  assert.equal(res.actual, newerSha);
  assert.equal(res.pushed, true);
  assert.equal(res.pushTarget, 'origin/main');
  assert.match(res.reason, /partial merge: approved commit/);

  // Only the approved commit landed on main (and was pushed); the newer commit did NOT.
  assert.equal(existsSync(join(f.root, 'approved.txt')), true);
  assert.equal(existsSync(join(f.root, 'newer.txt')), false);
  assert.equal(f.git(f.root, 'show', '-s', '--format=%s', 'main'), `[${f.name}] Merge worker/${f.name}`);
  assert.equal(f.git(f.root, 'rev-parse', 'main^2'), approvedSha);
  assert.equal(f.git(bare, 'rev-parse', 'main'), f.git(f.root, 'rev-parse', 'main'));

  // Worktree, branch, and sprint were all preserved open for a fresh FINISH.
  assert.equal(existsSync(place.path), true);
  assert.equal(f.git(f.root, 'rev-parse', `refs/heads/${place.branch}`), newerSha);
  assert.equal(f.closeCalls.length, 0);
  assert.equal(f.state.getLock(), null);
  assert.ok(f.notifications.some((n) => n.error && n.text.includes('partial merge')));
});

test('mergeLane: merges under lock, keeps board/worktree/branch/session open, records merge, shows Restart notice, and supports a second Merge after follow-up commits', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-manual-merge' });
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-manual-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  f.git(f.root, 'push', '-q', '-u', 'origin', 'main');
  const bareBefore = f.git(bare, 'rev-parse', 'main');

  // Make the repo look like agent-room's checkout so restartOnlyChanges triggers for src/cli.mjs.
  mkdirSync(join(f.root, 'src'), { recursive: true });
  writeFileSync(join(f.root, 'package.json'), JSON.stringify({ name: 'agent-room' }) + '\n');
  writeFileSync(join(f.root, 'src', 'cli.mjs'), '// v0\n');
  f.git(f.root, 'add', 'package.json', 'src/cli.mjs');
  f.git(f.root, 'commit', '-q', '-m', 'setup restart check');
  f.git(f.root, 'push', '-q', 'origin', 'main');
  const bareSetup = f.git(bare, 'rev-parse', 'main');
  assert.notEqual(bareSetup, bareBefore);

  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });

  // First commit touches src/cli.mjs (restart-only file).
  writeFileSync(join(place.path, 'src', 'cli.mjs'), '// v1\n');
  f.git(place.path, 'add', 'src/cli.mjs');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] first change`);
  const sha1 = f.git(place.path, 'rev-parse', 'HEAD');
  const main1 = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${sha1} with main ${main1}: tests passed`, f.name, 'W');

  // Lock contention is refused.
  f.state.setLock('Close and Discard for other');
  await assert.rejects(() => f.actions.mergeLanePreview(f.handle, f.name), /already in progress/);
  f.state.setLock(null);

  const preview1 = await f.actions.mergeLanePreview(f.handle, f.name);
  assert.equal(preview1.ok, true);
  assert.equal(preview1.preview.commits.length, 1);

  // First Merge: merges into main, keeps board/worktree/branch/session open, does not push, records merge, shows Restart notice.
  const m1 = await f.actions.mergeLane(f.handle, f.name, preview1.preview.snapshot, { _serverSource: join(place.top, 'src') });
  assert.equal(m1.ok, true);
  assert.equal(m1.targetBranch, 'main');
  assert.deepEqual(m1.restart, ['cli.mjs']);
  assert.equal(f.git(f.root, 'show', '-s', '--format=%s', 'main'), `[${f.name}] Merge worker/${f.name}`);
  assert.equal(existsSync(place.path), true, 'worktree stays open');
  assert.equal(f.git(f.root, 'branch', '--list', place.branch).replace(/^[+* ]+/, ''), place.branch, 'branch stays open');
  assert.deepEqual(f.clearedHolds, [], 'lane hold not cleared');
  assert.deepEqual(f.clearedSessions, [], 'worker session not cleared');
  assert.equal(f.closeCalls.length, 0, 'board stays open');
  assert.equal(f.git(bare, 'rev-parse', 'main'), bareSetup, 'nothing was pushed');
  assert.equal(f.state.getLock(), null);
  assert.equal(f.mergedRecords.length, 1);
  assert.equal(f.mergedRecords[0].name, f.name);
  assert.equal(f.mergedRecords[0].commit, f.git(f.root, 'rev-parse', 'HEAD'));
  assert.equal(f.mergedRecords[0].commit.length, 40);
  assert.equal(f.mergedRecords[0].mergeCommit, m1.mergeCommit);
  assert.equal(f.mergedRecords[0].targetBranch, 'main');
  assert.ok(f.notifications.some((n) => n.text.includes('Restart to apply it')));

  // Follow-up instruction on the same board: refreshWorker({ prepare: true }) fast-forwards worker branch to merged main.
  await f.actions.refreshWorker(f.handle, { prepare: true });
  const mainAfterM1 = f.git(f.root, 'rev-parse', 'HEAD');
  assert.equal(f.git(place.path, 'rev-parse', 'HEAD'), mainAfterM1, 'worker branch fast-forwarded onto merged main');

  writeFileSync(join(place.path, 'followup.txt'), 'v2\n');
  f.git(place.path, 'add', 'followup.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] follow-up`);
  const sha2 = f.git(place.path, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${sha2} with main ${mainAfterM1}: tests passed`, f.name, 'W');

  // expectedBranchHead mismatch refuses before merging.
  const refused = await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true, expectedBranchHead: sha1 });
  assert.deepEqual(refused, { branchMoved: true, expected: sha1, actual: sha2 });
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), mainAfterM1);

  // Second Merge succeeds and appends to the board's merged record.
  const preview2 = await f.actions.mergeLanePreview(f.handle, f.name);
  assert.equal(preview2.ok, true);
  assert.equal(preview2.preview.commits.length, 1);
  const m2 = await f.actions.mergeLane(f.handle, f.name, preview2.preview.snapshot, { expectedBranchHead: sha2 });
  assert.equal(m2.ok, true);
  assert.notEqual(m2.mergeCommit, m1.mergeCommit);
  assert.equal(existsSync(join(f.root, 'followup.txt')), true);
  assert.equal(existsSync(place.path), true);
  assert.equal(f.closeCalls.length, 0);
  assert.equal(f.git(bare, 'rev-parse', 'main'), bareSetup, 'still nothing pushed');
  assert.equal(f.mergedRecords.length, 2);
  assert.equal(f.mergedRecords[1].mergeCommit, m2.mergeCommit);
});

test('mergeLane: handles recordMerged write failure after git merge cleanly without losing the merge', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-record-fail' });
  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'ok.txt'), 'ok\n');
  f.git(place.path, 'add', 'ok.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] ok`);
  const sha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');
  await f.actions.recordTested(f.handle, place, `Tested: ${sha} with main ${mainSha}: tests passed`, f.name, 'W');

  f.state.setFailRecordMerged('disk full');
  const res = await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });
  assert.equal(res.ok, true);
  assert.equal(res.recordError, 'disk full');
  assert.equal(existsSync(join(f.root, 'ok.txt')), true);
  assert.ok(f.notifications.some((n) => n.error && n.text.includes('could not save the board\'s merged record') && n.text.includes('Close may not push')));
});

test('pushMergedOnClose: pushes only unpushed merged work, skips when already upstream, and reports push failure without throwing', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-board-a' });
  const boardB = '2026-12-12-board-b';
  mkdirSync(join(f.root, 'discussions', boardB), { recursive: true });

  // 1. No merged record -> pushMergedOnClose does nothing.
  assert.equal(await f.actions.pushMergedOnClose(f.handle, f.name), null);

  // 2. With no remote configured: mergeLane records full SHA, pushMergedOnClose reports push failure without throwing.
  const placeA = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(placeA.path, 'a.txt'), 'a\n');
  f.git(placeA.path, 'add', 'a.txt');
  f.git(placeA.path, 'commit', '-q', '-m', `[${f.name}] a`);
  await f.actions.recordTested(f.handle, placeA, `Tested: ${f.git(placeA.path, 'rev-parse', 'HEAD')} with main ${f.git(f.root, 'rev-parse', 'HEAD')}: tests passed`, f.name, 'W');
  await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });

  const failed = await f.actions.pushMergedOnClose(f.handle, f.name);
  assert.equal(failed.ok, false);
  assert.match(failed.reason, /no remote configured/);
  assert.match(failed.line, /Room branch `main` still needs pushing: no remote configured\./);
  assert.ok(f.notifications.some((n) => n.error && n.text.includes('Room branch main still needs pushing')));
  assert.ok(f.mergedStore.has(f.name), 'record kept on push failure');

  // 3. Configure local bare remote, merge board B too, then Close board B pushes both A and B.
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-close-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);

  const placeB = await workerPlace(f.root, boardB);
  await ensureWorktree(placeB);
  writeFileSync(join(placeB.path, 'b.txt'), 'b\n');
  f.git(placeB.path, 'add', 'b.txt');
  f.git(placeB.path, 'commit', '-q', '-m', `[${boardB}] b`);
  await f.actions.recordTested(f.handle, placeB, `Tested: ${f.git(placeB.path, 'rev-parse', 'HEAD')} with main ${f.git(f.root, 'rev-parse', 'HEAD')}: tests passed`, boardB, 'W');
  await f.actions.mergeLane(f.handle, boardB, null, { skipSnapshot: true });

  const pushedB = await f.actions.pushMergedOnClose(f.handle, boardB);
  assert.equal(pushedB.ok, true);
  assert.equal(pushedB.skipped, false);
  assert.equal(pushedB.target, 'origin/main');
  assert.equal(pushedB.line, 'Room branch `main` pushed to `origin/main`.');
  assert.equal(f.git(bare, 'rev-parse', 'main'), f.git(f.root, 'rev-parse', 'main'));
  assert.equal(f.mergedStore.has(boardB), false, 'cleared after push');

  // 4. Now Close board A: its recorded commit is already on origin/main -> skips pushing and clears record.
  const skippedA = await f.actions.pushMergedOnClose(f.handle, f.name);
  assert.equal(skippedA.ok, true);
  assert.equal(skippedA.skipped, true);
  assert.equal(skippedA.alreadyUpstream, true);
  assert.equal(skippedA.line, null);
  assert.equal(f.mergedStore.has(f.name), false, 'cleared when already upstream');
});

test('Merge and Close (closeMergePreview + closeAndMerge): previews push target and pushes by default', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-merge-and-close' });
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-mc-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  f.git(f.root, 'push', '-q', '-u', 'origin', 'main');

  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'mc.txt'), 'ok\n');
  f.git(place.path, 'add', 'mc.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] mc`);
  await f.actions.recordTested(f.handle, place, `Tested: ${f.git(place.path, 'rev-parse', 'HEAD')} with main ${f.git(f.root, 'rev-parse', 'HEAD')}: tests passed`, f.name, 'W');

  const preview = await f.actions.closeMergePreview(f.handle, f.name);
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.pushTarget, 'origin/main');

  const res = await f.actions.closeAndMerge(f.handle, f.name, preview.preview.snapshot);
  assert.equal(res.ok, true);
  assert.equal(res.pushed, true);
  assert.equal(res.pushTarget, 'origin/main');
  assert.equal(f.git(bare, 'rev-parse', 'main'), f.git(f.root, 'rev-parse', 'main'));
  assert.equal(f.mergedStore.has(f.name), false);
  assert.equal(f.closeCalls.length, 1);
  assert.equal(f.closeCalls[0].opts.skipPush, true);
  assert.match(f.closeCalls[0].opts.extraLine, /Room branch `main` pushed to `origin\/main`\./);
});

test('pushMergedOnClose: pushes each merge\'s own targetBranch after switching room branches, and keeps reset/deleted target records', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-cross-branch' });
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-cross-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  f.git(f.root, 'push', '-q', '-u', 'origin', 'main');

  // Create and check out `release` branch in the room, then merge worker work into `release`.
  f.git(f.root, 'checkout', '-q', '-b', 'release');
  f.git(f.root, 'push', '-q', '-u', 'origin', 'release');
  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'rel.txt'), 'release work\n');
  f.git(place.path, 'add', 'rel.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] release work`);
  const relHead = f.git(place.path, 'rev-parse', 'HEAD');
  const releaseBefore = f.git(f.root, 'rev-parse', 'release');
  await f.actions.recordTested(f.handle, place, `Tested: ${relHead} with release ${releaseBefore}: tests passed`, f.name, 'W');

  const m1 = await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });
  assert.equal(m1.ok, true);
  assert.equal(m1.targetBranch, 'release');
  const releaseAfterMerge = f.git(f.root, 'rev-parse', 'release');

  // Switch the room's checkout to `main` and add an unrelated local commit on `main`.
  f.git(f.root, 'checkout', '-q', 'main');
  const bareMainBefore = f.git(bare, 'rev-parse', 'main');
  writeFileSync(join(f.root, 'unrelated-main.txt'), 'local main only\n');
  f.git(f.root, 'add', 'unrelated-main.txt');
  f.git(f.root, 'commit', '-q', '-m', 'local main commit');

  // Close pushes `release` (the recorded targetBranch), NOT `main` (the checked-out branch).
  const res = await f.actions.pushMergedOnClose(f.handle, f.name);
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.branch, 'release');
  assert.equal(res.target, 'origin/release');
  assert.equal(res.line, 'Room branch `release` pushed to `origin/release`.');
  assert.equal(f.git(bare, 'rev-parse', 'release'), releaseAfterMerge, 'release was pushed');
  assert.equal(f.git(bare, 'rev-parse', 'main'), bareMainBefore, 'main was NOT pushed');
  assert.equal(f.mergedStore.has(f.name), false, 'record cleared after release confirmed upstream');

  // Now record two merges: one on `release` (reset so commit is gone) and one on `main` (present).
  f.git(f.root, 'checkout', '-q', 'release');
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'rel2.txt'), 'v2\n');
  f.git(place.path, 'add', 'rel2.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] rel2`);
  await f.actions.recordTested(f.handle, place, `Tested: ${f.git(place.path, 'rev-parse', 'HEAD')} with release ${f.git(f.root, 'rev-parse', 'release')}: tests passed`, f.name, 'W');
  await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });
  const lostSha = f.git(f.root, 'rev-parse', 'release');
  // Reset `release` back so `lostSha` is no longer on `release`.
  f.git(f.root, 'reset', '--hard', '-q', 'HEAD^1');

  // Also record a merge on `main` that IS on `main`.
  const mainHead = f.git(f.root, 'rev-parse', 'main');
  f.mergedStore.get(f.name).merges.push({ commit: mainHead, mergeCommit: mainHead.slice(0, 7), targetBranch: 'main', at: new Date().toISOString() });

  const mixed = await f.actions.pushMergedOnClose(f.handle, f.name);
  assert.equal(mixed.ok, false);
  assert.match(mixed.line, new RegExp(`Recorded merge for \`release\` still needs publishing: commit ${lostSha.slice(0, 7)} is no longer on release\\.`));
  assert.match(mixed.line, /Room branch `main` pushed to `origin\/main`\./);
  assert.equal(f.git(bare, 'rev-parse', 'main'), mainHead, 'main merge was pushed');
  // Only the unpublished `release` merge remains in the record; the pushed `main` merge was removed.
  const left = f.mergedStore.get(f.name);
  assert.equal(left.merges.length, 1);
  assert.equal(left.merges[0].commit, lostSha);
  assert.equal(left.merges[0].targetBranch, 'release');
});

test('pushMergedOnClose: verifies via ls-remote when no local tracking ref exists, and keeps record on unverified fallback', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-12-no-tracking' });
  const bare = mkdtempSync(join(tmpdir(), 'lanes-bare-notrack-'));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  f.git(bare, 'init', '--bare', '-q', '-b', 'main');
  f.git(f.root, 'remote', 'add', 'origin', bare);
  // Remove fetch refspec so git push never creates refs/remotes/origin/main locally.
  f.git(f.root, 'config', '--unset-all', 'remote.origin.fetch');

  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'v1.txt'), 'v1\n');
  f.git(place.path, 'add', 'v1.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] v1`);
  await f.actions.recordTested(f.handle, place, `Tested: ${f.git(place.path, 'rev-parse', 'HEAD')} with main ${f.git(f.root, 'rev-parse', 'HEAD')}: tests passed`, f.name, 'W');
  await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });

  // 1. Verified via ls-remote (no refs/remotes/origin/main exists locally).
  const verified = await f.actions.pushMergedOnClose(f.handle, f.name);
  assert.equal(verified.ok, true);
  assert.equal(verified.skipped, false);
  assert.equal(verified.target, 'origin/main');
  assert.equal(verified.line, 'Room branch `main` pushed to `origin/main`.');
  assert.equal(f.git(bare, 'rev-parse', 'main'), f.git(f.root, 'rev-parse', 'main'));
  assert.equal(f.mergedStore.has(f.name), false, 'confirmed via ls-remote and cleared');
  assert.throws(() => f.git(f.root, 'rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}'));

  // 2. Unverified fallback when ls-remote fails after push succeeds -> keeps record and reports plainly.
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'v2.txt'), 'v2\n');
  f.git(place.path, 'add', 'v2.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] v2`);
  await f.actions.recordTested(f.handle, place, `Tested: ${f.git(place.path, 'rev-parse', 'HEAD')} with main ${f.git(f.root, 'rev-parse', 'HEAD')}: tests passed`, f.name, 'W');
  await f.actions.mergeLane(f.handle, f.name, null, { skipSnapshot: true });
  const merge2Sha = f.git(f.root, 'rev-parse', 'main');

  const unverified = await f.actions.pushMergedOnClose(f.handle, f.name, {
    _afterPush: () => {
      // Remove the bare remote right after push so ls-remote fails.
      rmSync(bare, { recursive: true, force: true });
    },
  });
  assert.equal(unverified.ok, false);
  assert.match(unverified.reason, new RegExp(`pushed main to origin/main, but publication of ${merge2Sha.slice(0, 7)} could not be verified`));
  assert.match(unverified.line, new RegExp(`Room branch \`main\` pushed to \`origin/main\`, but publication of \`${merge2Sha.slice(0, 7)}\` could not be verified`));
  assert.ok(f.notifications.some((n) => n.error && n.text.includes(`Pushed main to origin/main, but publication of ${merge2Sha.slice(0, 7)} could not be verified`)));
  const remaining = f.mergedStore.get(f.name);
  assert.equal(remaining.merges.length, 1);
  assert.equal(remaining.merges[0].commit, merge2Sha);
});

test('gitRaw preserves leading whitespace/trailing delimiters and gitStatus reports merge-tree conflict exit 1', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-05-git-helpers' });

  // gitRaw preserves leading space and trailing NUL/newline; git trims them.
  writeFileSync(join(f.root, 'base.txt'), 'modified\n');
  assert.equal(await gitRaw(f.root, 'status', '--porcelain', '-z'), ' M base.txt\0');
  assert.equal(await gitRaw(f.root, 'status', '--porcelain'), ' M base.txt\n');
  assert.equal(await git(f.root, 'status', '--porcelain'), 'M base.txt');

  // Synchronous argument validation errors still reject.
  await assert.rejects(() => gitStatus('a\0b', 'status'), { code: 'ERR_INVALID_ARG_VALUE' });
  await assert.rejects(() => git('a\0b', 'status'), { code: 'ERR_INVALID_ARG_VALUE' });
  await assert.rejects(() => gitRaw('a\0b', 'status'), { code: 'ERR_INVALID_ARG_VALUE' });

  await t.test('gitStatus reports merge-tree conflict exit 1', async (st) => {
    if (!await hasMergeTree()) {
      st.skip('Git 2.38+ with merge-tree --write-tree required');
      return;
    }
    f.git(f.root, 'checkout', '--', 'base.txt');
    f.git(f.root, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(f.root, 'base.txt'), 'side\n');
    f.git(f.root, 'commit', '-q', '-am', 'side change');
    f.git(f.root, 'checkout', '-q', 'main');
    writeFileSync(join(f.root, 'base.txt'), 'main\n');
    f.git(f.root, 'commit', '-q', '-am', 'main change');

    const conflict = await gitStatus(f.root, 'merge-tree', '--write-tree', '--name-only', '--no-messages', 'main', 'side');
    assert.equal(conflict.code, 1);
    assert.ok(conflict.out.split('\n').slice(1).includes('base.txt'));
  });
});

test('recordTested and workerInfo: Failed: lines and replyId are recorded, kept across main moves, optional when omitted, and ignored on pass', async (t) => {
  const f = makeGitFixture(t, { name: '2026-12-15-failed-tests' });
  const place = await workerPlace(f.root, f.name);
  await f.actions.refreshWorker(f.handle, { prepare: true });
  writeFileSync(join(place.path, 'change.txt'), 'v1\n');
  f.git(place.path, 'add', 'change.txt');
  f.git(place.path, 'commit', '-q', '-m', `[${f.name}] change`);
  const branchSha = f.git(place.path, 'rev-parse', 'HEAD');
  const mainSha = f.git(f.root, 'rev-parse', 'HEAD');

  // 1. Failed report with six Failed: lines + replyId -> accepted by format check, recorded, exposed in workerInfo.
  const failedLines = [
    'test/a.test.mjs: first failure',
    'test/b.test.mjs: second failure',
    'test/c.test.mjs: third failure',
    'test/d.test.mjs: fourth failure',
    'test/e.test.mjs: fifth failure',
    'test/f.test.mjs: sixth failure',
  ];
  const withFailed = [
    'Ran npm test; six tests failed because of a pre-existing issue.',
    'Docs: none needed, because test only.',
    ...failedLines.map((l) => `Failed: ${l}`),
    `Tested: ${branchSha} with main ${mainSha}: tests failed`,
  ].join('\n');
  assert.deepEqual(checkWorkerReport(withFailed, { ownCommits: 1, mainInHead: true }), []);
  const rec1 = await f.actions.recordTested(f.handle, place, withFailed, f.name, 'W', { replyId: 'rep001' });
  assert.equal(rec1.result, 'failed');
  assert.deepEqual(rec1.failed, failedLines);
  assert.equal(rec1.replyId, 'rep001');
  const stored1 = await readTested(place);
  assert.deepEqual(stored1.failed, failedLines);
  assert.equal(stored1.replyId, 'rep001');

  await f.actions.refreshWorker(f.handle);
  const info1 = f.workerInfoUpdates.at(-1)[1];
  assert.equal(info1.testFailures[f.name]?.result, 'failed');
  assert.deepEqual(info1.testFailures[f.name]?.failed, failedLines);
  assert.equal(info1.testFailures[f.name]?.replyId, 'rep001');

  // Advancing main keeps the Board row's test failure until a newer Tested: result replaces it.
  writeFileSync(join(f.root, 'main-move.txt'), 'moved\n');
  f.git(f.root, 'add', 'main-move.txt');
  f.git(f.root, 'commit', '-q', '-m', 'main moves');
  await f.actions.refreshWorker(f.handle);
  const infoAfterMove = f.workerInfoUpdates.at(-1)[1];
  assert.equal(infoAfterMove.testFailures[f.name]?.result, 'failed');
  assert.equal(infoAfterMove.testFailures[f.name]?.replyId, 'rep001');

  // 2. Failed report without Failed: lines -> still accepted by format check, recorded without failed names.
  const withoutFailed = [
    'Ran npm test; suite failed.',
    'Docs: none needed, because test only.',
    `Tested: ${branchSha} with main ${mainSha}: tests failed`,
  ].join('\n');
  assert.deepEqual(checkWorkerReport(withoutFailed, { ownCommits: 1, mainInHead: true }), []);
  const rec2 = await f.actions.recordTested(f.handle, place, withoutFailed, f.name, 'W', { replyId: 'rep002' });
  assert.equal(rec2.result, 'failed');
  assert.equal(rec2.failed, undefined);
  assert.equal(rec2.replyId, 'rep002');
  await f.actions.refreshWorker(f.handle);
  const info2 = f.workerInfoUpdates.at(-1)[1];
  assert.equal(info2.testFailures[f.name]?.result, 'failed');
  assert.equal(info2.testFailures[f.name]?.failed, undefined);
  assert.equal(info2.testFailures[f.name]?.replyId, 'rep002');

  // 3. Passed report (even with stray Failed: lines) -> accepted, ignores Failed: lines, clears testFailures.
  const passedWithStray = [
    'All green now.',
    'Docs: none needed, because test only.',
    'Failed: stray line should be ignored',
    `Tested: ${branchSha} with main ${mainSha}: tests passed`,
  ].join('\n');
  assert.deepEqual(checkWorkerReport(passedWithStray, { ownCommits: 1, mainInHead: true }), []);
  const rec3 = await f.actions.recordTested(f.handle, place, passedWithStray, f.name, 'W', { replyId: 'rep003' });
  assert.equal(rec3.result, 'passed');
  assert.equal(rec3.failed, undefined);
  await f.actions.refreshWorker(f.handle);
  const info3 = f.workerInfoUpdates.at(-1)[1];
  assert.equal(info3.testFailures[f.name], undefined);
});

test('room.md repo: nested repo worktree, cwd, workerLocation, linkDeps, dirty detection, Merge, and Merge and Close', async (t) => {
  const room = mkdtempSync(join(tmpdir(), 'lanes-nested-repo-'));
  const repoDir = join(room, 'nested-app');
  mkdirSync(repoDir, { recursive: true });
  t.after(() => { rmSync(room, { recursive: true, force: true }); });

  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  g(repoDir, 'init', '-q', '-b', 'main');
  g(repoDir, 'config', 'user.name', 't');
  g(repoDir, 'config', 'user.email', 't@t');
  writeFileSync(join(repoDir, 'app.txt'), 'v1\n');
  g(repoDir, 'add', 'app.txt');
  g(repoDir, 'commit', '-q', '-m', 'init');

  writeFileSync(join(room, 'room.md'), '---\ntype: app\nrepo: nested-app\n---\n\nNested app room.\n');
  const name = '2026-12-29-nested-feature';
  const sprintDir = join(room, 'discussions', name);
  mkdirSync(sprintDir, { recursive: true });

  // node_modules in room root must NEVER be linked when repo is set; only the repo's node_modules is linked.
  mkdirSync(join(room, 'node_modules'), { recursive: true });

  const place = await workerPlace(room, name);
  assert.equal(place.disabled, undefined);
  assert.equal(place.root, realpathSync(room));
  assert.equal(place.top, realpathSync(repoDir));
  assert.equal(place.repo, 'nested-app');
  assert.equal(place.path, join(realpathSync(room), 'nested-app.workers', name));
  assert.equal(place.cwd, place.path);
  assert.equal(place.branch, `worker/${name}`);

  await ensureWorktree(place);
  assert.equal(existsSync(place.path), true);

  // linkDeps skips room root's node_modules when repo has none, then links repo's node_modules once present.
  await linkDeps(place);
  assert.equal(existsSync(join(place.path, 'node_modules')), false);
  mkdirSync(join(repoDir, 'node_modules'), { recursive: true });
  await linkDeps(place);
  assert.equal(lstatSync(join(place.path, 'node_modules')).isSymbolicLink(), true);
  assert.equal(realpathSync(readlinkSync(join(place.path, 'node_modules'))), realpathSync(join(repoDir, 'node_modules')));

  // workerLocation names the repository as the User's working copy and the room's root for notes and queue.
  const loc = workerLocation({}, place, { cwd: room }, NOTES);
  assert.match(loc, new RegExp(`working directory is ${place.cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(loc, new RegExp(`never in the repository, ${place.top.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(loc, new RegExp(`The room's root is ${room.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(loc, new RegExp(`${room.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/discussions/queue/`));

  // Worker commit in the worktree.
  writeFileSync(join(place.path, 'app.txt'), 'v2\n');
  g(place.path, 'add', 'app.txt');
  g(place.path, 'commit', '-q', '-m', `[${name}] update app`);

  // Dirty detection: untracked/edited files in room root outside repo do NOT dirty; edits in repo DO.
  writeFileSync(join(room, 'room-note.txt'), 'outside repo\n');
  assert.equal((await worktreeStatus(place)).roomDirty, false);
  writeFileSync(join(repoDir, 'app.txt'), 'dirty\n');
  assert.equal((await worktreeStatus(place)).roomDirty, true);

  // Build LaneActions wired to the room root for mergeReadiness, Merge, and Merge and Close.
  const handle = Symbol('nested-room');
  const closed = new Set();
  const mergedStore = new Map();
  let lock = null;
  const boards = {
    resolveSprint: (_h, n) => (existsSync(join(room, 'discussions', n)) ? { name: n, section: null } : null),
    isClosed: (_h, n) => closed.has(n),
    laneOf: () => name,
    openBoardHandle: (_h, n) => (n === name ? handle : null),
    countOtherActiveRounds: () => 0,
    clearWorkerSession: () => {},
    closeBoard: async (_h, n) => { closed.add(n); },
    readMerged: (_h, n) => mergedStore.get(n) ?? null,
    writeMerged: (_h, n, list) => { if (!list?.length) mergedStore.delete(n); else mergedStore.set(n, { name: n, merges: list }); },
    recordMerged: (_h, n, entry) => { const prev = mergedStore.get(n); mergedStore.set(n, { name: n, merges: [...(prev?.merges ?? []), entry] }); },
    clearMerged: (_h, n) => { mergedStore.delete(n); },
  };
  const workshop = {
    lanePlace: (_h, lane) => workerPlace(room, lane ?? null),
    roomRoot: () => room,
    leftovers: async () => false,
    currentCloseLock: () => lock,
    acquireCloseLock(_h, label) { if (lock) return { ok: false, holder: lock }; lock = label; return { ok: true, release() { if (lock === label) lock = null; } }; },
    isBoardClosing: () => false,
    boardTasks: () => [],
    otherTasks: () => ({ running: [], queued: [] }),
    clearLaneHold: () => {},
    queueCatchUp: () => {},
    setWorkerDirPath: () => {},
    beginRefresh: () => ({ isCurrent: () => true, handles: () => [handle] }),
    broadcastWorkerInfo: () => {},
    applyWorkerInfoUpdates: () => {},
    notify: () => {},
    workNote: () => {},
  };
  const actions = createLaneActions({ boards, workshop });

  // Tracked edit in nested repo blocks mergeReadiness.
  const dirtyReadiness = await actions.mergeReadiness(handle, place);
  assert.equal(dirtyReadiness.canMerge, false);
  assert.match(dirtyReadiness.disabledReason, /tracked edits/i);

  // Clean nested repo, record passing Tested: report, then Merge (keepOpen).
  g(repoDir, 'checkout', '--', 'app.txt');
  const branchSha = g(place.path, 'rev-parse', 'HEAD');
  const mainSha = g(repoDir, 'rev-parse', 'HEAD');
  await actions.recordTested(handle, place, `Tested: ${branchSha} with main ${mainSha}: tests passed`, name, 'W');

  const mergePrev = await actions.mergeLanePreview(handle, name);
  assert.equal(mergePrev.ok, true);
  const merged = await actions.mergeLane(handle, name, mergePrev.preview.snapshot);
  assert.equal(merged.ok, true);
  assert.equal(g(repoDir, 'show', 'main:app.txt'), 'v2');
  assert.equal(existsSync(place.path), true);
  assert.equal(closed.has(name), false);
  assert.equal(existsSync(sprintDir), true);

  // Catch up with main after keep-open merge, make a second commit, then Merge and Close.
  g(place.path, 'merge', '-q', '--no-ff', 'main', '-m', `[${name}] catch up with main`);
  writeFileSync(join(place.path, 'app.txt'), 'v3\n');
  g(place.path, 'add', 'app.txt');
  g(place.path, 'commit', '-q', '-m', `[${name}] v3`);
  const branchSha2 = g(place.path, 'rev-parse', 'HEAD');
  const mainSha2 = g(repoDir, 'rev-parse', 'HEAD');
  await actions.recordTested(handle, place, `Tested: ${branchSha2} with main ${mainSha2}: tests passed`, name, 'W');

  const closePrev = await actions.closeMergePreview(handle, name);
  assert.equal(closePrev.ok, true);
  const closeMerged = await actions.closeAndMerge(handle, name, closePrev.preview.snapshot);
  assert.equal(closeMerged.ok, true);
  assert.equal(g(repoDir, 'show', 'main:app.txt'), 'v3');
  assert.equal(existsSync(place.path), false);
  assert.equal(closed.has(name), true);
  assert.equal(existsSync(sprintDir), true);
});

test('room.md repo: invalid values never fall back, live add/change/remove without restart, hint, and sharedWorktree', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'lanes-repo-cases-'));
  t.after(() => { rmSync(base, { recursive: true, force: true }); });
  const initRepo = (dir) => {
    mkdirSync(dir, { recursive: true });
    const g = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
    g('init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'f.txt'), 'ok\n');
    g('add', 'f.txt');
    g('commit', '-q', '-m', 'init');
    return g;
  };

  // 1. Invalid repo values (even when room root itself IS a Git repo) must disable worker and never fall back.
  const gitRoom = join(base, 'git-room');
  initRepo(gitRoom);
  const plainDir = join(gitRoom, 'plain');
  mkdirSync(plainDir, { recursive: true });
  const outsideRepo = join(base, 'outside-repo');
  initRepo(outsideRepo);
  symlinkSync(outsideRepo, join(gitRoom, 'link-out'), 'dir');

  for (const [val, pattern] of [
    ['missing-dir', /does not exist/],
    ['plain', /not the top folder|not a Git repository/],
    ['../outside-repo', /outside the room/],
    ['link-out', /outside the room/],
  ]) {
    writeFileSync(join(gitRoom, 'room.md'), `---\ntype: app\nrepo: ${val}\n---\n`);
    const p = await workerPlace(gitRoom, '2026-12-29-x');
    assert.ok(p.disabled, `expected disabled for repo: ${val}`);
    assert.match(p.disabled, new RegExp(val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(p.disabled, pattern);
  }
  // Present empty repo: (bare, spaces, or empty quotes) in a Git room must disable worker, never inherit.
  for (const line of ['repo:', 'repo:   ', 'repo: ""']) {
    writeFileSync(join(gitRoom, 'room.md'), `---\n${line}\ntype: app\n---\n`);
    const p = await workerPlace(gitRoom, '2026-12-29-x');
    assert.ok(p.disabled, `expected disabled for "${line}"`);
    assert.match(p.disabled, /empty repo/i);
  }
  // Warm-cache regression: implicit discovery of room/child inside an enclosing Git checkout must not
  // bypass explicit repo: child validation when room/room.md sets it afterwards.
  const enclosing = join(base, 'enclosing-repo');
  initRepo(enclosing);
  const nestedRoom = join(enclosing, 'room');
  const nestedChild = join(nestedRoom, 'child');
  mkdirSync(nestedChild, { recursive: true });
  const warmImplicit = await workerPlace(nestedChild);
  assert.equal(warmImplicit.top, realpathSync(enclosing));
  writeFileSync(join(nestedRoom, 'room.md'), '---\ntype: app\nrepo: child\n---\n');
  const afterWarmCache = await workerPlace(nestedRoom);
  assert.ok(afterWarmCache.disabled, 'explicit repo: child must not reuse enclosing repo from warm cache');
  assert.match(afterWarmCache.disabled, /child/);
  assert.match(afterWarmCache.disabled, /not the top folder/);
  // Removing repo from gitRoom falls back to gitRoom itself immediately.
  writeFileSync(join(gitRoom, 'room.md'), '---\ntype: app\n---\n');
  assert.equal((await workerPlace(gitRoom)).top, realpathSync(gitRoom));

  // 2. Hint when room is not in Git, repo is unset, and direct subfolders are Git repos; never writes room.md.
  const nonGitRoom = join(base, 'non-git-room');
  mkdirSync(nonGitRoom, { recursive: true });
  const subA = join(nonGitRoom, 'app-a');
  initRepo(subA);
  const hint1 = await workerPlace(nonGitRoom);
  assert.ok(hint1.disabled);
  assert.match(hint1.disabled, /app-a/);
  assert.match(hint1.disabled, /repo: app-a/);
  assert.equal(existsSync(join(nonGitRoom, 'room.md')), false);

  const subB = join(nonGitRoom, 'app-b');
  initRepo(subB);
  const hint2 = await workerPlace(nonGitRoom);
  assert.ok(hint2.disabled);
  assert.match(hint2.disabled, /app-a/);
  assert.match(hint2.disabled, /app-b/);
  assert.match(hint2.disabled, /room\.md/);
  assert.equal(existsSync(join(nonGitRoom, 'room.md')), false);

  // 3. Adding, changing, and removing repo in room.md takes effect immediately without a restart.
  writeFileSync(join(nonGitRoom, 'room.md'), '---\ntype: app\nrepo: app-a\n---\n');
  assert.equal((await workerPlace(nonGitRoom)).top, realpathSync(subA));
  writeFileSync(join(nonGitRoom, 'room.md'), '---\ntype: app\nrepo: app-b\n---\n');
  assert.equal((await workerPlace(nonGitRoom)).top, realpathSync(subB));
  writeFileSync(join(nonGitRoom, 'room.md'), '---\ntype: app\n---\n');
  assert.ok((await workerPlace(nonGitRoom)).disabled);

  // 4. Second room opened on the same repository still gets no worker (sharedWorktree).
  writeFileSync(join(nonGitRoom, 'room.md'), '---\ntype: app\nrepo: app-a\n---\n');
  const firstCtx = { cwd: nonGitRoom, key: nonGitRoom };
  const secondCtx = { cwd: subA, key: subA };
  const hub = { rooms: new Map([[realpathSync(nonGitRoom), firstCtx], [realpathSync(subA), secondCtx]]) };
  firstCtx.hub = hub;
  secondCtx.hub = hub;
  const secondPlace = await sharedWorktree(secondCtx, await workerPlace(subA));
  assert.ok(secondPlace.disabled);
  assert.match(secondPlace.disabled, /same Git repository/);
});

test('room without repo in a subfolder of a larger Git repository keeps subfolder cwd and scoped dirty checks', async (t) => {
  const mono = mkdtempSync(join(tmpdir(), 'lanes-monorepo-'));
  t.after(() => {
    rmSync(`${mono}.worker`, { recursive: true, force: true });
    rmSync(`${mono}.workers`, { recursive: true, force: true });
    rmSync(mono, { recursive: true, force: true });
  });
  const g = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  g(mono, 'init', '-q', '-b', 'main');
  mkdirSync(join(mono, 'subroom'), { recursive: true });
  mkdirSync(join(mono, 'sibling'), { recursive: true });
  writeFileSync(join(mono, 'subroom', 'a.txt'), 'a\n');
  writeFileSync(join(mono, 'sibling', 'b.txt'), 'b\n');
  g(mono, 'add', '.');
  g(mono, 'commit', '-q', '-m', 'init');

  const subroom = join(mono, 'subroom');
  const name = '2026-12-29-sub';
  const place = await workerPlace(subroom, name);
  assert.equal(place.disabled, undefined);
  assert.equal(place.repo, undefined);
  assert.equal(place.cwd, join(place.path, 'subroom'));

  // Dirty check stays scoped to subroom/: editing sibling/ does not mark roomDirty, editing subroom/ does.
  writeFileSync(join(mono, 'sibling', 'b.txt'), 'edited sibling\n');
  assert.equal((await worktreeStatus(place)).roomDirty, false);
  writeFileSync(join(subroom, 'a.txt'), 'edited subroom\n');
  assert.equal((await worktreeStatus(place)).roomDirty, true);
});
