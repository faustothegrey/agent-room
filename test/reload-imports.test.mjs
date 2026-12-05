import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { RESTART_ONLY } from '../src/lanes.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SRC_DIR = join(REPO_ROOT, 'src');

test('reloadable modules in src/ do not statically import named exports from other reloadable modules', () => {
  const restartOnly = new Set(RESTART_ONLY);
  const files = readdirSync(SRC_DIR).filter((f) => f.endsWith('.mjs')).sort();
  const staticNamedImportRe = /^\s*import\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\}\s+from\s+['"]\.\/([^'"]+\.mjs)['"]/gm;
  const violations = [];

  for (const file of files) {
    if (restartOnly.has(file)) continue;
    const text = readFileSync(join(SRC_DIR, file), 'utf8');
    for (const match of text.matchAll(staticNamedImportRe)) {
      const target = match[1];
      if (!restartOnly.has(target)) {
        violations.push(`${file}: static named import from reloadable module ./${target}: ${match[0].trim()}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});

test('Reload succeeds when unversioned room.mjs in cache lacks appendToTranscript and reloaded Workshop uses the new appendToTranscript', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reload-room-export-'));
  const roomDir = join(root, 'room');
  t.after(() => {
    delete globalThis.__reloadAppendProbe;
    rmSync(`${roomDir}.worker`, { recursive: true, force: true });
    rmSync(`${roomDir}.workers`, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });

  for (const name of ['src', 'rulebooks']) cpSync(join(REPO_ROOT, name), join(root, name), { recursive: true });
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(root, 'node_modules'), 'dir');

  // 1. Prime Node's ESM cache with an unversioned room.mjs that lacks appendToTranscript (simulating pre-6b server start).
  const roomFile = join(root, 'src/room.mjs');
  const fullRoomSource = readFileSync(roomFile, 'utf8');
  const strippedRoomSource = fullRoomSource.replace(/export function appendToTranscript[\s\S]*?\n\}\n/, '');
  assert.notEqual(strippedRoomSource, fullRoomSource);
  assert.ok(!strippedRoomSource.includes('appendToTranscript'));
  writeFileSync(roomFile, strippedRoomSource);

  const cachedRoom = await import(pathToFileURL(roomFile).href);
  assert.equal(cachedRoom.appendToTranscript, undefined);

  // 2. Restore the new room.mjs on disk (with appendToTranscript + a probe) and run a versioned Reload.
  globalThis.__reloadAppendProbe = [];
  const probedRoomSource = fullRoomSource.replace(
    'export function appendToTranscript({ originPath, activePath, detached = false, roomLog, chunk }) {',
    'export function appendToTranscript({ originPath, activePath, detached = false, roomLog, chunk }) {\n  globalThis.__reloadAppendProbe?.push({ originPath, activePath, detached });',
  );
  writeFileSync(roomFile, probedRoomSource);

  const nextUi = await import(`${pathToFileURL(join(root, 'src/ui.mjs')).href}?v=reload-6b`);

  // 3. Verify the reloaded Workshop writes a worker report through the new versioned appendToTranscript.
  mkdirSync(roomDir, { recursive: true });
  const git = (...args) => execFileSync('git', ['-C', roomDir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args]).toString().trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(roomDir, 'base.txt'), 'base\n');
  git('add', 'base.txt');
  git('commit', '-q', '-m', 'init');

  const boardName = '2026-12-05-reload-check';
  const boardDir = join(roomDir, 'discussions', boardName);
  mkdirSync(join(boardDir, 'transcripts'), { recursive: true });
  const originLog = join(boardDir, 'transcripts', 'session.md');
  writeFileSync(originLog, '# Reload check\n\n');

  const ctx = {
    cwd: roomDir,
    agentSpecs: 'claude:A',
    workerSpec: 'claude:W',
    board: { name: boardName, dir: boardDir, title: 'Reload check' },
    logPath: originLog,
    state: { transcript: [], seen: new Map() },
    sessions: new Map(),
    totals: {},
    noScreen: true,
    out: () => {},
  };
  Object.assign(ctx, await nextUi.load(ctx, '?v=reload-6b'));
  ctx.usage = { ...ctx.usage, fetchQuota: async () => null };
  ctx.worker.turn = async () => 'Reloaded report.\nDocs: none needed, because test.';

  nextUi.queueWork(ctx, 'check reloaded appendToTranscript');
  await ctx.workQueue;

  assert.ok(globalThis.__reloadAppendProbe.length >= 2, 'new appendToTranscript was called by reloaded Workshop');
  assert.match(readFileSync(originLog, 'utf8'), /Reloaded report\./);
});

test('Reload succeeds and /move <sprint> deferred still checks unmerged commits via workerFacts', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'reload-worker-facts-'));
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

  const name = '2026-12-05-reload-defer';
  mkdirSync(join(root, 'discussions', name), { recursive: true });
  const cpMod = await import('../src/checkpoints.mjs');
  cpMod.setClosed(root, name, true);

  // Versioned import simulating /reload of ui.mjs -> boards.mjs + workshop.mjs + lanes.mjs.
  const reloadedUi = await import(`../src/ui.mjs?v=reload-worker-facts-${Date.now()}`);
  const place = await reloadedUi.workerPlace(root, name);
  await reloadedUi.ensureWorktree(place);
  writeFileSync(join(place.path, 'change.txt'), 'unmerged\n');
  git(place.path, 'add', 'change.txt');
  git(place.path, 'commit', '-q', '-m', `[${name}] pending work`);
  const sha = git(place.path, 'rev-parse', 'HEAD');

  const notes = [];
  const ctx = {
    cwd: root,
    board: null,
    state: { transcript: [], seen: new Map() },
    sessions: new Map(),
    screen: { clients: new Set(), transcript: [], worker: [] },
    docs: { broadcast: (_screen, ev) => { if (ev.type === 'note') notes.push(ev.text); } },
    noScreen: true,
    print: () => {},
  };

  await reloadedUi.handleLine(`/move ${name} deferred`, ctx);
  assert.match(notes.at(-1), new RegExp(`${name} can't be deferred: commits on worker/${name} are not merged into main: ${sha}`));
});
