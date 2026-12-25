import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const uiUrl = pathToFileURL(resolve(process.cwd(), 'src/ui.mjs')).href;
const offlineClis = resolve(process.cwd(), 'test/helpers/offline-clis'); // As offlinePath in run-tests.mjs.

const FIXTURE_SCRIPT = `
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { handleLine, load, reloaded, route } from ${JSON.stringify(uiUrl)};

const dir = process.env.FIXTURE_DIR;
const roomType = process.env.FIXTURE_ROOM_TYPE;
const baseKey = realpathSync(dir);
const hub = { rooms: new Map(), startedAt: new Date().toISOString() };
let nextNum = 0;
let captured = [];

const wireAgents = (c) => {
  for (const agent of c.room?.agents ?? []) agent.turn = async () => 'PASS';
  if (c.worker) c.worker.turn = async () => 'done\\nDocs: none needed, because test.';
};

const makeCtx = async (context = null) => {
  const key = baseKey + (context ? '#' + context : '');
  const id = 'r' + (++nextNum);
  const ctx = {
    cwd: dir, key, id, context, hub,
    agentSpecs: 'claude:A,codex:B',
    workerSpec: 'claude:W',
    sessions: new Map(),
    totals: new Map(),
    state: { transcript: [], seen: new Map(), ...(roomType === 'data-analysis' ? { analysis: true } : {}) },
    screen: { clients: new Set(), transcript: [], worker: [], doc: null, thinking: null, status: null, busy: false, say: null, work: null, nextDist: dir },
    closingAgent: () => ({ name: 'W', turn: async () => 'Closed board (pending-instructions.md: none).' }),
  };
  Object.assign(ctx, await load(ctx, ''));
  ctx.usage = { ...ctx.usage, fetchQuota: async () => null, checkQuotaFloor: () => ({ ok: true }) };
  ctx.suggestTitle = async (text) => ({ title: text });
  await reloaded(ctx);
  wireAgents(ctx);
  ctx.screen.say = (line) => handleLine(line, ctx).then(() => wireAgents(ctx));
  ctx.say = ctx.screen.say;
  ctx.screen.work = () => {};
  ctx.screen.clients.add({
    write(chunk) {
      if (!chunk.startsWith('data: ')) return;
      captured.push({ id, ev: JSON.parse(chunk.slice(6)) });
    },
    end() {},
  });
  hub.rooms.set(key, ctx);
  return ctx;
};

hub.addRoom = async (_folder, { context } = {}) => ({ ctx: await makeCtx(context ?? null) });
let current = await makeCtx(null);

const server = createServer((req, res) => {
  if (req.url === '/__fixture/reset' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(current.docs.resetEvent(current.screen)));
    return;
  }
  if (req.url === '/__fixture/handle' && req.method === 'POST') {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', async () => {
      try {
        const { text } = JSON.parse(raw);
        captured = [];
        await handleLine(text, current);
        wireAgents(current);
        const events = captured.filter((item) => item.id === current.id).map((item) => item.ev);
        const gotoEv = events.findLast((ev) => ev.type === 'goto');
        if (gotoEv?.url) {
          const targetId = gotoEv.url.match(/\\/r\\/([^/]+)\\//)?.[1];
          const target = [...hub.rooms.values()].find((c) => c.id === targetId);
          if (target) current = target;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ events, navigated: !!gotoEv, reset: current.docs.resetEvent(current.screen) }));
      } catch (err) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(String(err?.stack ?? err));
      }
    });
    return;
  }
  route(hub, req, res);
});

server.listen(0, '127.0.0.1', () => {
  process.stdout.write('READY ' + server.address().port + '\\n');
});
`;

export async function startBoardContractFixture({ roomType, initialFiles }) {
  const dir = mkdtempSync(join(tmpdir(), `board-contract-${roomType}-`));
  if (roomType === 'data-analysis') {
    writeFileSync(join(dir, 'room.md'), '---\ntype: data-analysis\n---\n\nPersonal finances.\n');
  }
  for (const [rel, content] of Object.entries(initialFiles)) {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }

  const child = spawn(process.execPath, ['--input-type=module', '-e', FIXTURE_SCRIPT], {
    cwd: process.cwd(),
    env: { ...process.env, HOME: dir, PATH: `${offlineClis}:${process.env.PATH}`, FIXTURE_DIR: dir, FIXTURE_ROOM_TYPE: roomType, AGENT_ROOM_NO_STARTUP_CHECKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolvePort, rejectPort) => {
    let out = '', err = '';
    child.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/READY (\d+)/);
      if (m) resolvePort(Number(m[1]));
    });
    child.stderr.on('data', (d) => { err += d; });
    child.once('exit', (code) => rejectPort(new Error(`Fixture exited (${code}): ${err || out}`)));
  });

  const origin = `http://127.0.0.1:${port}`;
  const roomBase = `${origin}/r/r1/`;

  return {
    origin,
    roomBase,
    hasFile: (rel) => existsSync(join(dir, rel)),
    async stop() {
      child.kill('SIGTERM');
      await new Promise((done) => (child.exitCode !== null ? done() : child.once('exit', done)));
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    },
  };
}
