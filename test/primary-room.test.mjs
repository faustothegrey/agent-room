import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listRooms, restartArgs, route, setPrimaryRoom } from '../src/ui.mjs';
import { primaryRoomFile, writeDefaults, writePrimaryRoom } from '../src/settings.mjs';
import * as docs from '../src/docs.mjs';

function withTempHome(fn) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'primary-home-')));
  const prev = process.env.HOME;
  process.env.HOME = home;
  return Promise.resolve().then(() => fn(home)).finally(() => {
    if (prev === undefined) delete process.env.HOME;
    else process.env.HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });
}

function makeRoom(id, cwd, extra = {}) {
  const screen = { clients: new Set(), transcript: [], room: { folder: cwd, active: null } };
  const ctx = { id, cwd, docs, screen, noScreen: false, context: null, ...extra };
  return ctx;
}

async function startRouteServer(hub) {
  const server = createServer((req, res) => route(hub, req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    close: async () => {
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
    },
  };
}

test('root redirects (/, /__room, /__next) follow primary room, context preference, and fallback without loading', async () => {
  await withTempHome(async (home) => {
    const alpha = join(home, 'alpha');
    const beta = join(home, 'beta');
    const gamma = join(home, 'gamma');
    const betaLink = join(home, 'beta-link');
    for (const d of [alpha, beta, gamma]) mkdirSync(d, { recursive: true });
    symlinkSync(beta, betaLink);

    const ctxA = makeRoom('a1', alpha);
    const ctxBBase = makeRoom('b-base', beta);
    const ctxBSib = makeRoom('b-sib', beta, { context: 'ctx-1' });

    const hub = { noScreen: false, rooms: new Map([['a', ctxA], ['b-sib', ctxBSib], ['b-base', ctxBBase]]) };
    const { origin, close } = await startRouteServer(hub);
    try {
      // 1. No primary set: redirects to first room (alpha), keeping /__next query string.
      for (const [path, want] of [['/', '/r/a1/__room'], ['/__room', '/r/a1/__room'], ['/__next?tab=docs&x=1', '/r/a1/__room?tab=docs&x=1']]) {
        const res = await fetch(origin + path, { redirect: 'manual' });
        assert.equal(res.status, 302, path);
        assert.equal(res.headers.get('location'), want, path);
      }

      // 2. Open primary with several boards open: prefers base context even though sibling was registered first.
      writePrimaryRoom(beta);
      for (const [path, want] of [['/', '/r/b-base/__room'], ['/__room', '/r/b-base/__room'], ['/__next?foo=bar', '/r/b-base/__room?foo=bar']]) {
        const res = await fetch(origin + path, { redirect: 'manual' });
        assert.equal(res.status, 302, path);
        assert.equal(res.headers.get('location'), want, path);
      }

      // 3. Canonical folder path match: symlinked primary still resolves to beta's base context.
      writePrimaryRoom(betaLink);
      assert.equal((await fetch(origin + '/__room', { redirect: 'manual' })).headers.get('location'), '/r/b-base/__room');

      // 4. Base context closed, only sibling context left open: redirects to sibling context.
      hub.rooms.delete('b-base');
      for (const [path, want] of [['/', '/r/b-sib/__room'], ['/__room', '/r/b-sib/__room'], ['/__next?k=v', '/r/b-sib/__room?k=v']]) {
        const res = await fetch(origin + path, { redirect: 'manual' });
        assert.equal(res.status, 302, path);
        assert.equal(res.headers.get('location'), want, path);
      }

      // 5. Closed primary (gamma is not open on server): falls back to first room and never loads gamma.
      writePrimaryRoom(gamma);
      const before = hub.rooms.size;
      for (const [path, want] of [['/', '/r/a1/__room'], ['/__room', '/r/a1/__room'], ['/__next?z=9', '/r/a1/__room?z=9']]) {
        const res = await fetch(origin + path, { redirect: 'manual' });
        assert.equal(res.status, 302, path);
        assert.equal(res.headers.get('location'), want, path);
      }
      assert.equal(hub.rooms.size, before);
    } finally {
      await close();
    }
  });
});

test('POST __primary sets and clears primary, broadcasts to all open rooms, ignores client paths, and refuses foreign Origin', async () => {
  await withTempHome(async (home) => {
    const alpha = join(home, 'alpha');
    const beta = join(home, 'beta');
    for (const d of [alpha, beta]) mkdirSync(join(d, 'discussions'), { recursive: true });

    const makeLiveRoom = (id, cwd, hub) => {
      const screen = { clients: new Set(), transcript: [], room: { folder: cwd, active: null, primary: false } };
      const ctx = {
        id, cwd, hub, docs, screen, noScreen: false, context: null,
        room: { agents: [{ name: 'Ada', provider: 'claude' }] },
        worker: { name: 'Worker', provider: 'claude' },
        agentSpecs: 'claude:Ada:', workerSpec: 'claude:Worker:',
        state: { transcript: [], seen: new Map() },
        sessions: new Map(),
      };
      screen.setPrimary = (on) => setPrimaryRoom(ctx, on);
      screen.listRooms = async () => listRooms(ctx);
      return ctx;
    };

    const hub = { noScreen: false, rooms: new Map() };
    const ctxA = makeLiveRoom('alpha', alpha, hub);
    const ctxB = makeLiveRoom('beta', beta, hub);
    hub.rooms.set(alpha, ctxA);
    hub.rooms.set(beta, ctxB);

    const { origin, close } = await startRouteServer(hub);
    const openStream = async (id) => {
      const res = await fetch(`${origin}/r/${id}/__events`);
      const reader = res.body.getReader();
      let buf = '';
      const next = async () => {
        while (!buf.includes('\n\n')) {
          const { value, done } = await reader.read();
          if (done) throw new Error('stream ended');
          buf += new TextDecoder().decode(value);
        }
        const at = buf.indexOf('\n\n');
        const chunk = buf.slice(0, at);
        buf = buf.slice(at + 2);
        return JSON.parse(chunk.replace(/^data: /, ''));
      };
      const until = async (pred) => { for (;;) { const ev = await next(); if (pred(ev)) return ev; } };
      await next(); // initial reset
      return { until, close: () => reader.cancel().catch(() => {}) };
    };

    const streamA = await openStream('alpha');
    const streamB = await openStream('beta');
    try {
      // Foreign Origin is refused with 403.
      const refused = await fetch(`${origin}/r/beta/__primary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
        body: JSON.stringify({ primary: true }),
      });
      assert.equal(refused.status, 403);
      assert.equal(existsSync(primaryRoomFile()), false);

      // Setting primary on beta ignores any path in body and broadcasts to both alpha and beta.
      const setB = await fetch(`${origin}/r/beta/__primary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ primary: true, folder: '/etc/passwd' }),
      });
      assert.equal(setB.status, 200);
      assert.deepEqual(await setB.json(), { primary: true, folder: beta });
      const evA1 = await streamA.until((e) => e.type === 'room');
      const evB1 = await streamB.until((e) => e.type === 'room');
      assert.equal(evA1.room.primary, false);
      assert.equal(evB1.room.primary, true);

      // Switch room list marks beta as primary.
      const listed = await (await fetch(`${origin}/r/alpha/__rooms`)).json();
      assert.deepEqual(listed.map((r) => [r.id, !!r.primary]), [['alpha', false], ['beta', true]]);

      // Redirect takes effect at once without Reload or Restart.
      assert.equal((await fetch(`${origin}/`, { redirect: 'manual' })).headers.get('location'), '/r/beta/__room');

      // Setting primary on alpha updates beta's page so beta stops showing itself as primary.
      const setA = await fetch(`${origin}/r/alpha/__primary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ primary: true }),
      });
      assert.equal(setA.status, 200);
      assert.deepEqual(await setA.json(), { primary: true, folder: alpha });
      const evA2 = await streamA.until((e) => e.type === 'room');
      const evB2 = await streamB.until((e) => e.type === 'room');
      assert.equal(evA2.room.primary, true);
      assert.equal(evB2.room.primary, false);

      // Clearing primary on alpha notifies both rooms.
      const clearA = await fetch(`${origin}/r/alpha/__primary`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ primary: false }),
      });
      assert.equal(clearA.status, 200);
      assert.deepEqual(await clearA.json(), { primary: false, folder: null });
      const evA3 = await streamA.until((e) => e.type === 'room');
      const evB3 = await streamB.until((e) => e.type === 'room');
      assert.equal(evA3.room.primary, false);
      assert.equal(evB3.room.primary, false);
      assert.equal(existsSync(primaryRoomFile()), false);

      // Restart does not pass --open-primary on.
      const args = restartArgs([ctxA, ctxB], { 'open-primary': true, open: true, dev: false }, 5566);
      assert.equal(args.includes('--open-primary'), false);
      assert.equal(args.includes('--open'), false);
    } finally {
      await streamA.close();
      await streamB.close();
      await close();
    }
  });
});

async function runCliWithFakeOpen({ home, cwd, flags, waitForRooms = 1 }) {
  const bin = join(home, 'bin');
  const openedLog = join(home, 'opened-urls.log');
  mkdirSync(bin, { recursive: true });
  writeFileSync(openedLog, '', 'utf8');
  writeFileSync(join(bin, 'open'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(openedLog)}, process.argv.slice(2).join(' ') + '\\n');
`, { mode: 0o755 });

  const cliPath = new URL('../src/cli.mjs', import.meta.url).pathname;
  const child = spawn(process.execPath, [cliPath, '--cwd', cwd, '--port', '0', ...flags], {
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, AGENT_ROOM_NO_STARTUP_CHECKS: '1' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((done) => child.once('exit', done));

  try {
    await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`Timed out waiting for startup.\nstdout:\n${stdout}\nstderr:\n${stderr}`)), 15000);
      const check = () => {
        const roomUrls = [...stdout.matchAll(/Room screen: (http:\/\/127\.0\.0\.1:\d+\/r\/[^/]+\/__room)/g)].map((m) => m[1]);
        const opened = readFileSync(openedLog, 'utf8').trim().split('\n').filter(Boolean);
        if (roomUrls.length >= waitForRooms && opened.length >= 1) {
          clearTimeout(timer);
          done();
        }
      };
      child.once('exit', () => { clearTimeout(timer); fail(new Error(`CLI exited early.\nstdout:\n${stdout}\nstderr:\n${stderr}`)); });
      child.stdout.on('data', check);
      const poll = setInterval(check, 50);
      child.once('exit', () => clearInterval(poll));
      setTimeout(() => clearInterval(poll), 15000);
    });
    // Give a short moment to ensure no duplicate browser open happens.
    await new Promise((ok) => setTimeout(ok, 150));
    const roomUrls = [...stdout.matchAll(/Room screen: (http:\/\/127\.0\.0\.1:\d+\/r\/[^/]+\/__room)/g)].map((m) => m[1]);
    const opened = readFileSync(openedLog, 'utf8').trim().split('\n').filter(Boolean);
    const origin = new URL(roomUrls[0]).origin;
    const health = await (await fetch(`${origin}/__health`)).json();
    return { stdout, stderr, roomUrls, opened, health };
  } finally {
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((ok) => setTimeout(ok, 3000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

test('--open-primary loads valid primary and opens it once; unset and missing fall back to launch; --open alone stays on launch', { timeout: 30000 }, async () => {
  await withTempHome(async (home) => {
    const launchDir = join(home, 'launch-room');
    const primaryDir = join(home, 'primary-room');
    const missingDir = join(home, 'does-not-exist');
    mkdirSync(launchDir, { recursive: true });
    mkdirSync(primaryDir, { recursive: true });

    // 1. Valid primary room (with saved defaults): loads primary and opens its page once; keeps Discussion screen: log line.
    writeDefaults({ agents: [{ provider: 'codex', name: 'Linus', model: '' }], worker: { provider: 'claude', name: 'Worker', model: '' } }, join(home, '.config', 'agent-room', 'defaults.json'));
    writePrimaryRoom(primaryDir, join(home, '.config', 'agent-room', 'primary-room.json'));
    const valid = await runCliWithFakeOpen({ home, cwd: launchDir, flags: ['--open-primary'], waitForRooms: 2 });
    assert.match(valid.stdout, /^Discussion screen: http:\/\/127\.0\.0\.1:\d+\/__room/m);
    assert.match(valid.stdout, /\[primary-room\] Room: Linus/);
    assert.equal(valid.opened.length, 1);
    assert.equal(valid.opened[0], valid.roomUrls[1]);
    assert.deepEqual(valid.health.rooms.map((r) => r.root), [launchDir, primaryDir]);

    // 2. --open alone (even with primary set): stays on launch room, does not load primary, opens once.
    const openAlone = await runCliWithFakeOpen({ home, cwd: launchDir, flags: ['--open'], waitForRooms: 1 });
    assert.equal(openAlone.opened.length, 1);
    assert.equal(openAlone.opened[0], openAlone.roomUrls[0]);
    assert.deepEqual(openAlone.health.rooms.map((r) => r.root), [launchDir]);

    // 3. Missing primary folder: logs why and opens launch room once.
    writePrimaryRoom(missingDir, join(home, '.config', 'agent-room', 'primary-room.json'));
    const missing = await runCliWithFakeOpen({ home, cwd: launchDir, flags: ['--open-primary'], waitForRooms: 1 });
    assert.match(missing.stderr, /Primary room .* could not be opened: folder does not exist\./);
    assert.equal(missing.opened.length, 1);
    assert.equal(missing.opened[0], missing.roomUrls[0]);
    assert.deepEqual(missing.health.rooms.map((r) => r.root), [launchDir]);

    // 4. Primary path is a file, not a folder: logs why and opens launch room once.
    const filePath = join(home, 'not-a-folder.txt');
    writeFileSync(filePath, 'hello', 'utf8');
    writePrimaryRoom(filePath, join(home, '.config', 'agent-room', 'primary-room.json'));
    const notDir = await runCliWithFakeOpen({ home, cwd: launchDir, flags: ['--open-primary'], waitForRooms: 1 });
    assert.match(notDir.stderr, /Primary room .* could not be opened: path is not a folder\./);
    assert.equal(notDir.opened.length, 1);
    assert.equal(notDir.opened[0], notDir.roomUrls[0]);
    assert.deepEqual(notDir.health.rooms.map((r) => r.root), [launchDir]);

    // 5. Unset primary: opens launch room once with no error.
    writePrimaryRoom(null, join(home, '.config', 'agent-room', 'primary-room.json'));
    const unset = await runCliWithFakeOpen({ home, cwd: launchDir, flags: ['--open-primary'], waitForRooms: 1 });
    assert.equal(unset.opened.length, 1);
    assert.equal(unset.opened[0], unset.roomUrls[0]);
    assert.doesNotMatch(unset.stderr, /Primary room/);
  });
});
