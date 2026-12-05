import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordRoom, load, reloaded, route, roomId } from '../src/ui.mjs';
import { writeCheckpoint } from '../src/checkpoints.mjs';
import { refreshQuotaCache } from '../src/usage.mjs';
import {
  TOOLS,
  listRoomsTool,
  listBoardsTool,
  readBoardTool,
  openBoardTool,
  sendMessageTool,
  getUsageTool,
} from '../src/mcp.mjs';

const MCP_BIN = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url));

async function withMockServer(roomsProvider, fn) {
  const server = createServer((req, res) => {
    const rooms = typeof roomsProvider === 'function' ? roomsProvider() : roomsProvider;
    if (req.url === '/__health' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'agent-room', rooms: rooms.map(({ id, root, pages }) => ({ id, root, pages })) }));
      return;
    }
    const match = /^\/r\/([^/]+)\/__health$/.exec(req.url);
    const room = match && rooms.find((r) => r.id === decodeURIComponent(match[1]));
    if (room && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'agent-room', root: room.root, board: room.board }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    return await fn(port);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

async function unusedPort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

test('mcp room recording stores canonical realpath, deduplicates, and never removes entries', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-record-')));
  try {
    const file = join(dir, 'state', 'rooms.json');
    const roomA = join(dir, 'room-a');
    const roomB = join(dir, 'room-b');
    const linkA = join(dir, 'room-a-link');
    mkdirSync(roomA);
    mkdirSync(roomB);
    symlinkSync(roomA, linkA);

    recordRoom(linkA, file);
    recordRoom(roomA, file);
    recordRoom(roomB, file);
    rmSync(roomA, { recursive: true, force: true });
    // Recording another room never removes roomA even though roomA was deleted.
    const roomC = join(dir, 'room-c');
    mkdirSync(roomC);
    recordRoom(roomC, file);

    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(saved, [roomA, roomB, roomC]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp list_rooms merges saved and running rooms, skips missing folders, and handles unreachable server', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-rooms-')));
  try {
    const roomsFile = join(dir, 'rooms.json');
    const runningRoom = join(dir, 'alpha');
    const stoppedRoom = join(dir, 'beta');
    const serverOnlyRoom = join(dir, 'gamma');
    const missingRoom = join(dir, 'deleted-room');
    for (const d of [runningRoom, stoppedRoom, serverOnlyRoom]) mkdirSync(d);

    writeFileSync(roomsFile, JSON.stringify([runningRoom, stoppedRoom, missingRoom]) + '\n');

    await withMockServer([
      { id: 'a1', root: runningRoom, board: 'discussions/2026-11-22-live-topic', pages: 1 },
      { id: 'g1', root: serverOnlyRoom, board: null, pages: 0 },
    ], async (port) => {
      const res = await listRoomsTool({ port, roomsFile });
      assert.equal(res.isError, undefined);
      const text = res.content[0].text;
      assert.match(text, new RegExp(`${runningRoom} — running, active: discussions/2026-11-22-live-topic`));
      assert.match(text, new RegExp(`${stoppedRoom} — not running on this server`));
      assert.match(text, new RegExp(`${serverOnlyRoom} — running, active: none`));
      assert.doesNotMatch(text, /deleted-room/);
      assert.match(text, /Skipped 1 saved folder that no longer exists\./);
    });

    const deadPort = await unusedPort();
    const offline = await listRoomsTool({ port: deadPort, roomsFile });
    assert.equal(offline.isError, undefined);
    const offlineText = offline.content[0].text;
    assert.match(offlineText, new RegExp(`No agent-room server answered on 127\\.0\\.0\\.1:${deadPort}`));
    assert.match(offlineText, new RegExp(`${runningRoom} — unknown`));
    assert.match(offlineText, new RegExp(`${stoppedRoom} — unknown`));
    assert.match(offlineText, /Skipped 1 saved folder that no longer exists\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp list_boards lists open dated discussions and brainstorms and matches active status by realpath', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-discs-')));
  try {
    const room = join(dir, 'proj');
    const roomLink = join(dir, 'proj-link');
    const plain = join(dir, 'not-a-room');
    mkdirSync(join(room, 'discussions', '2026-11-22-open-one'), { recursive: true });
    mkdirSync(join(room, 'discussions', 'archive', '2026-11-01-old-one'), { recursive: true });
    mkdirSync(join(room, 'discussions', 'deferred', '2026-11-02-later-one'), { recursive: true });
    mkdirSync(join(room, 'discussions', 'not-dated'), { recursive: true });
    writeFileSync(join(room, 'discussions', 'README.md'), '# index\n');
    mkdirSync(join(room, 'brainstorms', '2026-11-21-wild-idea'), { recursive: true });
    mkdirSync(join(room, 'brainstorms', 'misc'), { recursive: true });
    mkdirSync(plain);
    symlinkSync(room, roomLink);

    // Running on server (matched through symlink via realpath)
    await withMockServer([
      { id: 'p1', root: room, board: 'discussions/2026-11-22-open-one', pages: 1 },
    ], async (port) => {
      const res = await listBoardsTool({ root: roomLink }, { port });
      assert.equal(res.isError, undefined);
      const text = res.content[0].text;
      assert.match(text, new RegExp(`Room: ${room}`));
      assert.match(text, /Status: running/);
      assert.match(text, /2026-11-22-open-one \(sprint\) \[active\]/);
      assert.match(text, /2026-11-21-wild-idea \(brainstorm\)(?! \[active\])/);
      assert.doesNotMatch(text, /2026-11-01-old-one/);
      assert.doesNotMatch(text, /2026-11-02-later-one/);
      assert.doesNotMatch(text, /not-dated/);
      assert.doesNotMatch(text, /README\.md/);
      assert.doesNotMatch(text, /misc/);
    });

    // Server answers without this room
    await withMockServer([], async (port) => {
      const res = await listBoardsTool({ root: room }, { port });
      assert.equal(res.isError, undefined);
      assert.match(res.content[0].text, /Status: not running on this server/);
    });

    // No server answers
    const deadPort = await unusedPort();
    const offline = await listBoardsTool({ root: room }, { port: deadPort });
    assert.equal(offline.isError, undefined);
    assert.match(offline.content[0].text, new RegExp(`running status unknown \\(no server answered on port ${deadPort}\\)`));

    // Non-room folder returns an error
    const bad = await listBoardsTool({ root: plain }, { port: deadPort });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Not a room folder/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp stdio server handles initialize, ping, tools/list, and tools/call over JSON-RPC', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-stdio-')));
  try {
    const home = join(dir, 'home');
    const room = join(dir, 'room');
    mkdirSync(join(home, '.local', 'state', 'agent-room'), { recursive: true });
    mkdirSync(join(room, 'discussions', '2026-11-22-stdio-test'), { recursive: true });
    writeFileSync(join(home, '.local', 'state', 'agent-room', 'rooms.json'), JSON.stringify([room]) + '\n');

    await withMockServer([
      { id: 'r1', root: room, board: 'discussions/2026-11-22-stdio-test', pages: 1 },
    ], async (port) => {
      const child = spawn(process.execPath, [MCP_BIN], {
        env: { ...process.env, HOME: home, AGENT_ROOM_PORT: String(port) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const responses = [];
      let buf = '';
      let wake = null;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) {
            responses.push(JSON.parse(line));
            wake?.();
          }
        }
      });
      const nextMsg = async () => {
        while (!responses.length) await new Promise((r) => { wake = r; });
        return responses.shift();
      };
      const send = (obj) => child.stdin.write(JSON.stringify(obj) + '\n');

      try {
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
        const init = await nextMsg();
        assert.equal(init.id, 1);
        assert.equal(init.result.protocolVersion, '2025-11-25');
        assert.deepEqual(init.result.capabilities, { tools: {} });

        // Notification: must produce no response
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'ping' });
        const pong = await nextMsg();
        assert.equal(pong.id, 2);
        assert.deepEqual(pong.result, {});

        send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
        const listed = await nextMsg();
        assert.equal(listed.id, 3);
        assert.deepEqual(
          listed.result.tools.map((t) => t.name),
          ['list_rooms', 'list_boards', 'read_board', 'open_board', 'send_message', 'get_usage'],
        );

        send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_rooms', arguments: {} } });
        const roomsRes = await nextMsg();
        assert.equal(roomsRes.id, 4);
        assert.match(roomsRes.result.content[0].text, new RegExp(`${room} — running, active: discussions/2026-11-22-stdio-test`));

        send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'list_boards', arguments: { root: room } } });
        const discsRes = await nextMsg();
        assert.equal(discsRes.id, 5);
        assert.match(discsRes.result.content[0].text, /2026-11-22-stdio-test \(sprint\) \[active\]/);

        send({ jsonrpc: '2.0', id: 6, method: 'unknown/method' });
        const errRes = await nextMsg();
        assert.equal(errRes.id, 6);
        assert.equal(errRes.error.code, -32601);
      } finally {
        child.stdin.end();
        await new Promise((done) => child.once('exit', done));
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Helper: an in-process agent-room HTTP server using the real route(), ui.mjs, boards.mjs, and docs-routes.mjs.
async function withRealServer(cwd, fn) {
  const realCwd = realpathSync(cwd);
  const server = createServer((req, res) => route(hub, req, res));
  const hub = { rooms: new Map(), quotaCache: { value: null }, server, quotaCacheTimer: {} };
  const make = async (context) => {
    const key = realCwd + (context ? `#${context}` : '');
    const ctx = {
      cwd: realCwd,
      hub,
      context: context ?? null,
      key,
      id: roomId(key),
      agentSpecs: 'claude:Ada,codex:Bob',
      workerSpec: 'claude:Worker',
      noScreen: false,
      state: { transcript: [], seen: new Map() },
      sessions: new Map(),
      events: [],
      queued: [],
    };
    const loaded = await load(ctx, `?mcp=${Date.now()}_${Math.random()}`);
    Object.assign(ctx, loaded);
    for (const a of ctx.room.agents) {
      a.turn = async () => 'PASS';
      a.reset = () => {};
    }
    ctx.worker.turn = async () => 'done';
    ctx.docs = {
      ...ctx.docs,
      broadcast: (screen, ev) => {
        ctx.events.push(ev);
      },
    };
    ctx.say = (line) => { ctx.queued.push(line); };
    hub.rooms.set(key, ctx);
    await reloaded(ctx);
    return ctx;
  };
  hub.addRoom = async (folder, { context } = {}) => ({ ctx: await make(context) });
  const first = await make(null);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    return await fn({ port, hub, first });
  } finally {
    for (const c of hub.rooms.values()) {
      clearInterval(c.quotaTimer);
      clearInterval(c.scheduleTimer);
    }
    await new Promise((done) => server.close(done));
  }
}

test('mcp open_board opens in a new context without disturbing other boards, and calling twice leaves one context', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-open-')));
  try {
    const boardA = '2026-12-05-board-a';
    const boardB = '2026-12-05-board-b';
    const shared = '2026-12-05-shared-name';
    mkdirSync(join(dir, 'discussions', boardA), { recursive: true });
    mkdirSync(join(dir, 'discussions', boardB), { recursive: true });
    mkdirSync(join(dir, 'discussions', shared), { recursive: true });
    mkdirSync(join(dir, 'brainstorms', shared), { recursive: true });

    await withRealServer(dir, async ({ port, hub, first }) => {
      // Open boardA first via open_board
      const openA = await openBoardTool({ root: dir, board: boardA }, { port });
      assert.equal(openA.isError, undefined, openA.content[0].text);
      assert.match(openA.content[0].text, /discussions\/2026-12-05-board-a opened in a new context/);
      const ctxA = [...hub.rooms.values()].find((r) => r.board?.name === boardA);
      assert.ok(ctxA);

      // Open boardB by full ref: leaves boardA undisturbed and sends no goto to boardA or first
      const openB1 = await openBoardTool({ root: dir, board: `discussions/${boardB}` }, { port });
      assert.equal(openB1.isError, undefined, openB1.content[0].text);
      assert.match(openB1.content[0].text, /discussions\/2026-12-05-board-b opened in a new context/);
      const contextsAfterFirst = [...hub.rooms.values()].filter((r) => r.board?.name === boardB);
      assert.equal(contextsAfterFirst.length, 1);
      const idB = contextsAfterFirst[0].id;
      assert.equal(first.events.some((e) => e.type === 'goto'), false);
      assert.equal(ctxA.events.some((e) => e.type === 'goto'), false);
      assert.equal(ctxA.board?.name, boardA);

      // Calling open_board a second time for boardB returns the existing context without opening a duplicate
      const openB2 = await openBoardTool({ root: dir, board: boardB }, { port });
      assert.equal(openB2.isError, undefined, openB2.content[0].text);
      assert.match(openB2.content[0].text, new RegExp(`already open \\(context ${idB}`));
      assert.equal([...hub.rooms.values()].filter((r) => r.board?.name === boardB).length, 1);
      assert.equal(ctxA.board?.name, boardA);

      // Ambiguous bare name (exists in both discussions/ and brainstorms/) is refused
      const ambig = await openBoardTool({ root: dir, board: shared }, { port });
      assert.equal(ambig.isError, true);
      assert.match(ambig.content[0].text, /ambiguous/i);

      // Full ref resolves the ambiguity
      const brainOpen = await openBoardTool({ root: dir, board: `brainstorms/${shared}` }, { port });
      assert.equal(brainOpen.isError, undefined, brainOpen.content[0].text);
      assert.match(brainOpen.content[0].text, /brainstorms\/2026-12-05-shared-name opened in a new context/);
    });

    // Server not running says so plainly
    const deadPort = await unusedPort();
    const offline = await openBoardTool({ root: dir, board: boardA }, { port: deadPort });
    assert.equal(offline.isError, true);
    assert.match(offline.content[0].text, new RegExp(`No agent-room server answered on 127\\.0\\.0\\.1:${deadPort}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp send_message targets only the named open board, refuses unopened boards, and enforces /__say command parsing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-send-')));
  try {
    const boardA = '2026-12-05-alpha';
    const boardB = '2026-12-05-beta';
    const boardClosed = '2026-12-05-not-open';
    for (const name of [boardA, boardB, boardClosed]) {
      mkdirSync(join(dir, 'discussions', name), { recursive: true });
    }

    // Tool description warns to check read_board after timeout/error before resending
    const sendToolDef = TOOLS.find((t) => t.name === 'send_message');
    assert.ok(sendToolDef);
    assert.match(sendToolDef.description, /read_board/);
    assert.match(sendToolDef.description, /timeout|error/i);

    await withRealServer(dir, async ({ port, hub }) => {
      await openBoardTool({ root: dir, board: boardA }, { port });
      await openBoardTool({ root: dir, board: boardB }, { port });
      const ctxA = [...hub.rooms.values()].find((r) => r.board?.name === boardA);
      const ctxB = [...hub.rooms.values()].find((r) => r.board?.name === boardB);
      assert.ok(ctxA && ctxB);

      // Send to boardB reaches ONLY boardB
      const res1 = await sendMessageTool({ root: dir, board: boardB, text: 'Hello beta' }, { port });
      assert.equal(res1.isError, undefined, res1.content[0].text);
      assert.deepEqual(ctxB.queued, ['Hello beta']);
      assert.deepEqual(ctxA.queued, []);

      // /summary passes
      const resSummary = await sendMessageTool({ root: dir, board: `discussions/${boardA}`, text: ' /summary ' }, { port });
      assert.equal(resSummary.isError, undefined, resSummary.content[0].text);
      assert.deepEqual(ctxA.queued, ['/summary']);
      assert.deepEqual(ctxB.queued, ['Hello beta']);

      // Leading-space /close is refused
      const resClose = await sendMessageTool({ root: dir, board: boardA, text: ' /close' }, { port });
      assert.equal(resClose.isError, true);
      assert.match(resClose.content[0].text, /Refused command "\/close"/);
      assert.deepEqual(ctxA.queued, ['/summary']);

      // Plain message mentioning /close mid-text passes
      const resMid = await sendMessageTool({ root: dir, board: boardA, text: 'Please do not run /close yet' }, { port });
      assert.equal(resMid.isError, undefined, resMid.content[0].text);
      assert.deepEqual(ctxA.queued, ['/summary', 'Please do not run /close yet']);

      // Send to a board that is not open is refused
      const resUnopened = await sendMessageTool({ root: dir, board: boardClosed, text: 'Hello?' }, { port });
      assert.equal(resUnopened.isError, true);
      assert.match(resUnopened.content[0].text, /not open/i);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp read_board reads live status, messages, and tokens from open context and saved state from disk when unopened', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-read-')));
  const stateDir = join(dir, 'state');
  try {
    const openName = '2026-12-05-live-board';
    const diskName = '2026-12-05-disk-board';
    mkdirSync(join(dir, 'discussions', openName), { recursive: true });
    mkdirSync(join(dir, 'discussions', diskName), { recursive: true });

    writeCheckpoint(dir, diskName, {
      version: 1,
      root: dir,
      at: '2026-12-05T09:00:00.000Z',
      discussion: { name: diskName, title: 'Saved Disk Board' },
      state: {
        transcript: [
          { speaker: 'User', text: 'Question on disk' },
          { speaker: 'Ada', text: 'Hidden summary draft', summary: true },
          { speaker: 'Ada', text: 'Answer on disk' },
        ],
      },
      totals: { Ada: { turns: 2, input: 1500, cached: 500, output: 300, cost: 0.12 } },
    }, stateDir);

    await withRealServer(dir, async ({ port, hub }) => {
      await openBoardTool({ root: dir, board: openName }, { port });
      const ctx = [...hub.rooms.values()].find((r) => r.board?.name === openName);
      ctx.state.transcript.push(
        { speaker: 'User', text: 'What is the plan?' },
        { speaker: 'Ada', text: 'Hidden turn', summary: true },
        { speaker: 'Ada', text: 'Ship step 1.' },
      );
      ctx.totals = { Ada: { turns: 3, input: 4200, cached: 1200, output: 800, cost: 0.25 } };
      ctx.autoDev = { status: 'paused', reason: 'Waiting for user decision on port' };

      const blockedRes = await readBoardTool({ root: dir, board: openName }, { port, stateDir });
      assert.equal(blockedRes.isError, undefined, blockedRes.content[0].text);
      const blockedText = blockedRes.content[0].text;
      assert.match(blockedText, /Status: blocked\/paused — Waiting for user decision on port/);
      assert.match(blockedText, /Ada: 3 turns · 4\.2k in \(1\.2k cached\) · 800 out · \$0\.25/);
      assert.match(blockedText, /- User: What is the plan\?/);
      assert.match(blockedText, /- Ada: Ship step 1\./);
      assert.doesNotMatch(blockedText, /Hidden turn/);

      // Working status
      ctx.autoDev = null;
      ctx.screen.thinking = 'Ada';
      const workingRes = await readBoardTool({ root: dir, board: openName }, { port, stateDir });
      assert.match(workingRes.content[0].text, /Status: working — Ada is thinking/);

      // Unopened board read from disk
      const diskRes = await readBoardTool({ root: dir, board: diskName }, { port, stateDir });
      assert.equal(diskRes.isError, undefined, diskRes.content[0].text);
      const diskText = diskRes.content[0].text;
      assert.match(diskText, /Status: not open \(paused\)/);
      assert.match(diskText, /Ada: 2 turns · 1\.5k in \(500 cached\) · 300 out · \$0\.12/);
      assert.match(diskText, /- User: Question on disk/);
      assert.match(diskText, /- Ada: Answer on disk/);
      assert.doesNotMatch(diskText, /Hidden summary draft/);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp get_usage matches server cached reading, age, unavailable providers, and failed refresh marker without probing', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-usage-')));
  try {
    mkdirSync(join(dir, 'discussions'), { recursive: true });
    await withRealServer(dir, async ({ port, hub, first }) => {
      const measuredAt = '2026-12-05T09:50:00.000Z';
      const now = new Date('2026-12-05T10:05:00.000Z'); // 15m after measuredAt

      // Seed cache via refreshQuotaCache: claude succeeds, codex succeeds, agy fails (no reading)
      await refreshQuotaCache(hub.quotaCache, [
        async () => ({
          ok: true,
          source: 'claude-stream',
          updated_at: measuredAt,
          parsed: {
            current_session: { used_percent: 42, resets: '14:00' },
            current_week_all_models: { used_percent: 18 },
          },
        }),
        async () => ({
          ok: true,
          source: 'codex-rollout',
          updated_at: measuredAt,
          parsed: {
            five_hour_limit: { used_percent: 25 },
          },
        }),
        async () => ({ ok: false, source: 'agy-json' }),
      ]);
      // Second refresh: claude fails (retains last success and marks refreshFailed), codex succeeds
      await refreshQuotaCache(hub.quotaCache, [
        async () => ({ ok: false, source: 'claude-json' }),
        async () => ({
          ok: true,
          source: 'codex-rollout',
          updated_at: measuredAt,
          parsed: {
            five_hour_limit: { used_percent: 25 },
          },
        }),
        async () => ({ ok: false, source: 'agy-json' }),
      ]);

      // Ensure screen.quota is synced from the cache (as refreshQuota does) without any live probe
      first.screen.quota = first.usage.quotaGauges(hub.quotaCache.value, ['claude', 'codex']);
      first.screen.quotaAt = {
        measured: hub.quotaCache.value.last_update,
        providers: { claude: measuredAt, codex: measuredAt },
        failed: { claude: true },
        checked: now.toISOString(),
      };

      let probed = false;
      hub.refreshQuotaCache = () => { probed = true; };

      const res = await getUsageTool({ port, now });
      assert.equal(res.isError, undefined, res.content[0].text);
      assert.equal(probed, false);
      const text = res.content[0].text;
      assert.match(text, /claude: 42% used \(5h.*\), 18% used \(week\) — reading 15m old \(last successful reading; latest refresh failed\)/);
      assert.match(text, /codex: 25% used \(5h\) — reading 15m old(?! \(last successful)/);
      assert.match(text, /agy: unavailable/);
    });

    const deadPort = await unusedPort();
    const offline = await getUsageTool({ port: deadPort });
    assert.equal(offline.isError, true);
    assert.match(offline.content[0].text, new RegExp(`No agent-room server answered on 127\\.0\\.0\\.1:${deadPort}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp send_message rejects stale target with 409 when context switched boards before dispatch', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-stale-')));
  try {
    const boardA = '2026-12-05-board-a';
    const boardB = '2026-12-05-board-b';
    mkdirSync(join(dir, 'discussions', boardA), { recursive: true });
    mkdirSync(join(dir, 'discussions', boardB), { recursive: true });

    await withRealServer(dir, async ({ port, hub }) => {
      await openBoardTool({ root: dir, board: boardA }, { port });
      await openBoardTool({ root: dir, board: boardB }, { port });
      const ctxA = [...hub.rooms.values()].find((r) => r.board?.name === boardA);
      const ctxB = [...hub.rooms.values()].find((r) => r.board?.name === boardB);
      assert.ok(ctxA && ctxB);

      // After send_message resolves ctxA for boardA, switch ctxA's active board to boardB
      // right before the POST to /r/<id>/__say reaches the server.
      let sayStatus = null;
      const racingFetch = async (url, init) => {
        if (String(url).endsWith('/__say')) {
          ctxA.screen.room = { ...ctxA.screen.room, active: `discussions/${boardB}` };
          const res = await fetch(url, init);
          sayStatus = res.status;
          return res;
        }
        return fetch(url, init);
      };

      const staleRes = await sendMessageTool(
        { root: dir, board: boardA, text: 'Should not arrive' },
        { port, fetch: racingFetch },
      );
      assert.equal(sayStatus, 409);
      assert.equal(staleRes.isError, true);
      assert.match(staleRes.content[0].text, /Board changed/);
      assert.deepEqual(ctxA.queued, []);
      assert.deepEqual(ctxB.queued, []);

      // UI requests without a `board` field continue to dispatch as before.
      const uiRes = await fetch(`http://127.0.0.1:${port}/r/${encodeURIComponent(ctxA.id)}/__say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'From UI' }),
      });
      assert.equal(uiRes.status, 204);
      assert.deepEqual(ctxA.queued, ['From UI']);
      assert.deepEqual(ctxB.queued, []);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp /__open-board returns 409 naming the room when the room is not loaded on the server', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-unloaded-')));
  try {
    const loadedRoom = join(dir, 'loaded');
    const unloadedRoom = join(dir, 'unloaded');
    const boardName = '2026-12-05-remote-topic';
    mkdirSync(join(loadedRoom, 'discussions'), { recursive: true });
    mkdirSync(join(unloadedRoom, 'discussions', boardName), { recursive: true });

    await withRealServer(loadedRoom, async ({ port, hub }) => {
      const beforeCount = hub.rooms.size;

      // Direct HTTP check for 409 naming the room
      const httpRes = await fetch(`http://127.0.0.1:${port}/__open-board`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: unloadedRoom, board: `discussions/${boardName}` }),
      });
      assert.equal(httpRes.status, 409);
      const body = await httpRes.text();
      assert.ok(body.includes(unloadedRoom), `expected room path in 409 body, got: ${body}`);
      assert.equal(hub.rooms.size, beforeCount);

      // Via MCP open_board tool
      const toolRes = await openBoardTool({ root: unloadedRoom, board: boardName }, { port });
      assert.equal(toolRes.isError, true);
      assert.ok(toolRes.content[0].text.includes(unloadedRoom), toolRes.content[0].text);
      assert.equal(hub.rooms.size, beforeCount);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
