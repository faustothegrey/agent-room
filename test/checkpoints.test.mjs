import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkpointDirectory,
  checkpointFile,
  checkpoints,
  clearCheckpointListCache,
  closedBoards,
  closedDirectory,
  closedEntries,
  closedFile,
  clearMerged,
  mergedDirectory,
  mergedFile,
  readCheckpoint,
  readMerged,
  recordMerged,
  setClosed,
  writeCheckpoint,
} from '../src/checkpoints.mjs';

function makeStoreFixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'checkpoints-unit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'room');
  const stateDir = join(base, 'state');
  mkdirSync(root, { recursive: true });
  return { root, realRoot: realpathSync(root), stateDir };
}

test('checkpoints: write, read, and list full, fresh, and brainstorm checkpoints with plain room root', (t) => {
  const { root, realRoot, stateDir } = makeStoreFixture(t);
  clearCheckpointListCache();

  assert.equal(readCheckpoint(root, '2026-12-04-missing', stateDir), null);
  assert.deepEqual(checkpoints(root, stateDir), []);

  writeCheckpoint(root, '2026-12-04-alpha', {
    version: 1,
    root: realRoot,
    at: '2026-12-04T10:00:00.000Z',
    discussion: { name: '2026-12-04-alpha', title: 'Alpha sprint' },
    sessions: [['A', { started: true }]],
  }, stateDir);

  writeCheckpoint(root, '2026-12-04-fresh', {
    version: 1,
    root: realRoot,
    at: '2026-12-04T11:00:00.000Z',
    discussion: { name: '2026-12-04-fresh', title: 'Fresh sprint' },
    fresh: true,
    summary: { text: 'Prior summary', outcome: 'agreed', by: 'A' },
  }, stateDir);

  writeCheckpoint(root, 'brainstorms/2026-12-04-idea', {
    version: 1,
    root: realRoot,
    at: '2026-12-04T12:00:00.000Z',
    brainstorm: true,
    discussion: { name: '2026-12-04-idea', title: 'Idea brainstorm' },
  }, stateDir);

  // Wrong root in another checkpoint file is ignored when listing.
  writeCheckpoint(root, '2026-12-04-other-room', {
    version: 1,
    root: '/some/other/room',
    at: '2026-12-04T13:00:00.000Z',
    discussion: { name: '2026-12-04-other-room', title: 'Other' },
  }, stateDir);

  const loaded = readCheckpoint(root, '2026-12-04-alpha', stateDir);
  assert.equal(loaded.discussion.title, 'Alpha sprint');
  assert.deepEqual(loaded.sessions, [['A', { started: true }]]);
  assert.ok(checkpointFile(root, '2026-12-04-alpha', stateDir).startsWith(checkpointDirectory(root, stateDir)));

  const listed = checkpoints(root, stateDir).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(listed, [
    { name: '2026-12-04-alpha', at: '2026-12-04T10:00:00.000Z', kind: 'full', title: 'Alpha sprint' },
    { name: '2026-12-04-fresh', at: '2026-12-04T11:00:00.000Z', kind: 'fresh', summary: true, title: 'Fresh sprint' },
    { name: 'brainstorms/2026-12-04-idea', at: '2026-12-04T12:00:00.000Z', kind: 'full', title: 'Idea brainstorm' },
  ]);
});

test('checkpoints: closed status is stored separately from checkpoints (closed without checkpoint, with snapshot, and reopen)', (t) => {
  const { root, stateDir } = makeStoreFixture(t);

  assert.deepEqual(closedBoards(root, stateDir), []);
  assert.equal(readCheckpoint(root, '2026-12-04-no-cp', stateDir), null);

  // Closed without any checkpoint file present.
  setClosed(root, '2026-12-04-no-cp', true, null, stateDir);
  assert.ok(existsSync(closedFile(root, '2026-12-04-no-cp', stateDir)));
  assert.ok(closedFile(root, '2026-12-04-no-cp', stateDir).startsWith(closedDirectory(root, stateDir)));
  assert.deepEqual(closedBoards(root, stateDir), ['2026-12-04-no-cp']);
  assert.deepEqual(closedEntries(root, stateDir), [{ name: '2026-12-04-no-cp' }]);

  // Closed with replication snapshot metadata.
  setClosed(root, '2026-12-04-snap', true, { board: '2026-12-04-snap', commit: 'abc123', parent: 'def456' }, stateDir);
  const entries = closedEntries(root, stateDir).sort((a, b) => a.name.localeCompare(b.name));
  assert.deepEqual(entries, [
    { name: '2026-12-04-no-cp' },
    { name: '2026-12-04-snap', snapshot: { discussion: '2026-12-04-snap', commit: 'abc123', parent: 'def456' } },
  ]);

  // Reopening removes the closed marker (idempotent when already absent).
  setClosed(root, '2026-12-04-no-cp', false, null, stateDir);
  setClosed(root, '2026-12-04-no-cp', false, null, stateDir);
  assert.deepEqual(closedBoards(root, stateDir), ['2026-12-04-snap']);
});

test('checkpoints: corrupt checkpoint and closed files degrade safely without crashing list or read', (t) => {
  const { root, stateDir } = makeStoreFixture(t);
  clearCheckpointListCache();

  const cpFile = checkpointFile(root, '2026-12-04-broken', stateDir);
  mkdirSync(checkpointDirectory(root, stateDir), { recursive: true });
  writeFileSync(cpFile, '{not-json');

  assert.deepEqual(readCheckpoint(root, '2026-12-04-broken', stateDir), { invalid: true });
  assert.deepEqual(checkpoints(root, stateDir), []);

  const cFile = closedFile(root, '2026-12-04-broken', stateDir);
  mkdirSync(closedDirectory(root, stateDir), { recursive: true });
  writeFileSync(cFile, '{broken-json');
  assert.deepEqual(closedEntries(root, stateDir), []);
  assert.deepEqual(closedBoards(root, stateDir), []);
});

test('checkpoints: merged work record is stored separately, appends across merges, and clears cleanly', (t) => {
  const { root, stateDir } = makeStoreFixture(t);
  const name = '2026-12-12-merge-rec';

  assert.equal(readMerged(root, name, stateDir), null);

  recordMerged(root, name, { mergeCommit: '1111111', targetBranch: 'main', at: '2026-12-12T10:00:00.000Z' }, stateDir);
  assert.ok(existsSync(mergedFile(root, name, stateDir)));
  assert.ok(mergedFile(root, name, stateDir).startsWith(mergedDirectory(root, stateDir)));
  assert.deepEqual(readMerged(root, name, stateDir), {
    name,
    merges: [{ mergeCommit: '1111111', targetBranch: 'main', at: '2026-12-12T10:00:00.000Z' }],
  });

  // A second merge appends to the board's record.
  recordMerged(root, name, { mergeCommit: '2222222', targetBranch: 'main', at: '2026-12-12T11:00:00.000Z' }, stateDir);
  assert.deepEqual(readMerged(root, name, stateDir), {
    name,
    merges: [
      { mergeCommit: '1111111', targetBranch: 'main', at: '2026-12-12T10:00:00.000Z' },
      { mergeCommit: '2222222', targetBranch: 'main', at: '2026-12-12T11:00:00.000Z' },
    ],
  });

  clearMerged(root, name, stateDir);
  clearMerged(root, name, stateDir); // idempotent
  assert.equal(readMerged(root, name, stateDir), null);
});
