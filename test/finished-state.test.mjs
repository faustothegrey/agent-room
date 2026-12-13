import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleLine, load, reloaded, route } from '../src/ui.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function makeGitRoom(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, 'init', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# test\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function until(fn, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function createGitRoomServer(t, { cwd = makeGitRoom('finished-state-'), worker } = {}) {
  const ownDir = !cwd._borrowed;
  if (ownDir) {
    t.after(() => {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(`${cwd}.workers`, { recursive: true, force: true });
      rmSync(`${cwd}.worker`, { recursive: true, force: true });
    });
  }

  const baseKey = realpathSync(cwd);
  const hub = { rooms: new Map(), startedAt: '2026-12-13T10:00:00.000Z' };
  let nextNum = 0;

  const makeCtx = async (context = null) => {
    const key = baseKey + (context ? `#${context}` : '');
    const id = `r${++nextNum}`;
    const ctx = {
      cwd,
      key,
      id,
      context,
      hub,
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      sessions: new Map(),
      totals: new Map(),
      state: { transcript: [], seen: new Map() },
      screen: {
        clients: new Set(),
        transcript: [],
        worker: [],
        doc: null,
        thinking: null,
        status: null,
        busy: false,
        say: null,
        work: null,
      },
      closingAgent: () => ({ name: 'W', turn: async () => 'Closed (pending-instructions.md: none).' }),
      scheduleFile: join(cwd, 'schedule.json'),
    };
    Object.assign(ctx, await load(ctx, ''));
    ctx.usage = { ...ctx.usage, fetchQuota: async () => null, checkQuotaFloor: () => ({ ok: true }) };
    ctx.suggestTitle = async (text) => ({ title: text });
    await reloaded(ctx);

    const queued = [];
    ctx.queued = queued;
    ctx.say = (line) => { queued.push(line); };
    ctx.screen.say = ctx.say;

    let latestRoom = ctx.docs.resetEvent(ctx.screen).room;
    let workerInfo = ctx.screen.workerInfo ?? null;
    ctx.screen.clients.add({
      write(chunk) {
        if (!chunk.startsWith('data: ')) return;
        const ev = JSON.parse(chunk.slice(6));
        if (ev.type === 'room' || ev.type === 'reset') latestRoom = ev.room;
        if (ev.type === 'workerinfo') workerInfo = ev.info;
      },
      end() {},
    });
    ctx.latestRoom = () => latestRoom;
    ctx.latestWorkerInfo = () => workerInfo;

    if (worker && ctx.worker) ctx.worker.turn = worker;
    hub.rooms.set(key, ctx);
    return ctx;
  };

  const first = await makeCtx(null);
  const server = createServer((req, res) => route(hub, req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const drainQueued = async (ctx = first) => {
    for (let i = 0; i < 40; i++) {
      while (ctx.queued.length) await handleLine(ctx.queued.shift(), ctx);
      if (ctx.workQueue) await ctx.workQueue.catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      if (!ctx.queued.length && !ctx.screen.working && !ctx.busy && (ctx.workPending ?? 0) === 0) break;
    }
  };

  const attention = async () => {
    const res = await fetch(`${baseUrl}/__attention`);
    assert.equal(res.status, 200);
    return res.json();
  };

  return { cwd, hub, first, makeCtx, drainQueued, attention };
}

function wireScriptedAgents(ctx, repliesRef) {
  const next = async () => (repliesRef.length ? repliesRef.shift() : 'PASS');
  ctx.room.agents[0].turn = next;
  ctx.room.agents[1].turn = next;
}

async function runAutoDevFinish({ ctx, drainQueued, replies, disableSecond = false }) {
  if (disableSecond) ctx.state.disabledAgents = ['B'];
  const sendSummary = '**Agreed**\n- ready\n\n**Next step**\n- Send to the Worker: "implement feature"\n\nSteps left: 1\nOutcome: SEND';
  const finishSummary = '**Agreed**\n- Feature implemented and verified\n\n**Next step**\n- Do: check the feature on screen\n\nOutcome: FINISH';
  if (disableSecond) {
    replies.push('Plan agreed.', 'PASS', sendSummary);
  } else {
    replies.push('Plan agreed.', 'PASS', 'PASS', sendSummary, 'PASS');
  }
  await handleLine('Start feature', ctx);
  if (disableSecond) {
    replies.push('Looks good, ready to merge.', 'PASS', finishSummary);
  } else {
    replies.push('Looks good, ready to merge.', 'PASS', 'PASS', finishSummary, 'PASS');
  }
  await handleLine('/autodev', ctx);
  await until(() => ctx.queued.length > 0);
  await drainQueued(ctx);
}

test('finished state: live auto-merge, restart, Close/Resume, branch cleanup, and ending on new activity', async (t) => {
  const replies = [];
  let ctxRef = null;
  const srv = await createGitRoomServer(t, {
    worker: async () => {
      const name = ctxRef.board.name;
      const tree = `${ctxRef.cwd}.workers/${name}`;
      writeFileSync(join(tree, 'feature.txt'), 'done\n');
      git(tree, 'add', 'feature.txt');
      git(tree, 'commit', '-q', '-m', `[${name}] add feature`);
      const head = git(tree, 'rev-parse', 'HEAD');
      const main = git(ctxRef.cwd, 'rev-parse', 'main');
      return `Implemented feature.\nDocs: none needed, because test.\nTested: ${head} with main ${main}: tests passed`;
    },
  });
  ctxRef = srv.first;
  wireScriptedAgents(srv.first, replies);

  const openOf = (ctx) => ctx.latestRoom().open.find((o) => o.current);
  const myAttention = async (attentionFn, cwd) => (await attentionFn()).items.filter((i) => i.room.folder === cwd);

  // 1. Live transition: auto dev finishes on agreed Outcome: FINISH and auto-merges -> finished (not waitingForInput), no summary-waiting Attention item.
  await runAutoDevFinish({ ctx: srv.first, drainQueued: srv.drainQueued, replies });
  const name = srv.first.board.name;
  assert.equal(srv.first.latestRoom().autoDev.status, 'finished');
  assert.equal(openOf(srv.first).finished, true);
  assert.equal(openOf(srv.first).waitingForInput, false);
  assert.equal(openOf(srv.first).workReady, false);
  assert.equal((await myAttention(srv.attention, srv.cwd)).some((i) => i.kind === 'summary-waiting'), false);

  // 2. Restart after merge: fresh server restores from checkpoint -> still finished, no summary-waiting Attention item.
  const restartDir = srv.cwd;
  const restartSrv = await (async () => {
    const baseKey = realpathSync(restartDir);
    const hub = { rooms: new Map(), startedAt: '2026-12-13T11:00:00.000Z' };
    const ctx = {
      cwd: restartDir,
      key: baseKey,
      id: 'r-restart',
      context: null,
      hub,
      agentSpecs: 'claude:A,claude:B',
      workerSpec: 'claude:W',
      sessions: new Map(),
      totals: new Map(),
      state: { transcript: [], seen: new Map() },
      screen: { clients: new Set(), transcript: [], worker: [], doc: null, thinking: null, status: null, busy: false, say: null, work: null },
      scheduleFile: join(restartDir, 'schedule.json'),
    };
    Object.assign(ctx, await load(ctx, ''));
    ctx.usage = { ...ctx.usage, fetchQuota: async () => null, checkQuotaFloor: () => ({ ok: true }) };
    await reloaded(ctx);
    let latestRoom = ctx.docs.resetEvent(ctx.screen).room;
    ctx.screen.clients.add({
      write(chunk) {
        if (!chunk.startsWith('data: ')) return;
        const ev = JSON.parse(chunk.slice(6));
        if (ev.type === 'room' || ev.type === 'reset') latestRoom = ev.room;
      },
      end() {},
    });
    ctx.latestRoom = () => latestRoom;
    hub.rooms.set(baseKey, ctx);
    const server = createServer((req, res) => route(hub, req, res));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const { port } = server.address();
    return {
      ctx,
      attention: async () => (await fetch(`http://127.0.0.1:${port}/__attention`)).json(),
    };
  })();

  await handleLine(`/resume ${name}`, restartSrv.ctx);
  await until(() => !!restartSrv.ctx.screen.workerInfo && openOf(restartSrv.ctx)?.finished === true);
  assert.equal(openOf(restartSrv.ctx).finished, true);
  assert.equal(openOf(restartSrv.ctx).waitingForInput, false);
  assert.equal((await myAttention(restartSrv.attention, restartDir)).some((i) => i.kind === 'summary-waiting'), false);

  // 3. Merge followed by branch cleanup (worktree + branch removed): refreshWorker + restart still confirm finished via merge record.
  const tree = `${restartDir}.workers/${name}`;
  git(restartDir, 'worktree', 'remove', '--force', tree);
  git(restartDir, 'branch', '-d', `worker/${name}`);
  await restartSrv.ctx.screen.refreshWorker();
  await until(() => !(restartSrv.ctx.screen.workerInfo?.cleanLanes ?? []).includes(name));
  assert.equal(openOf(restartSrv.ctx).finished, true);
  assert.equal(openOf(restartSrv.ctx).waitingForInput, false);

  // 4. Close/Resume (leave session via /new in single-context mode -> /resume from checkpoint after branch cleanup): still finished.
  restartSrv.ctx.noScreen = true;
  await handleLine('/new', restartSrv.ctx);
  await handleLine(`/resume ${name}`, restartSrv.ctx);
  restartSrv.ctx.noScreen = false;
  await until(() => openOf(restartSrv.ctx)?.active === `discussions/${name}` && openOf(restartSrv.ctx)?.finished === true);
  assert.equal(openOf(restartSrv.ctx).finished, true);
  assert.equal(openOf(restartSrv.ctx).waitingForInput, false);

  // 5. Any new discussion message ends finished.
  wireScriptedAgents(restartSrv.ctx, ['Noted.', 'PASS', 'PASS']);
  await handleLine('Follow-up question', restartSrv.ctx);
  assert.equal(openOf(restartSrv.ctx).finished, false);
});

test('finished state: pending merge stays work ready live and is not finished after restart', async (t) => {
  const replies = [];
  let ctxRef = null;
  const srv = await createGitRoomServer(t, {
    worker: async () => {
      const name = ctxRef.board.name;
      const tree = `${ctxRef.cwd}.workers/${name}`;
      writeFileSync(join(tree, 'pending.txt'), 'unmerged\n');
      git(tree, 'add', 'pending.txt');
      git(tree, 'commit', '-q', '-m', `[${name}] pending work`);
      const head = git(tree, 'rev-parse', 'HEAD');
      const main = git(ctxRef.cwd, 'rev-parse', 'main');
      return `Implemented pending work.\nDocs: none needed, because test.\nTested: ${head} with main ${main}: tests passed`;
    },
  });
  ctxRef = srv.first;
  wireScriptedAgents(srv.first, replies);

  const openOf = (ctx) => ctx.latestRoom().open.find((o) => o.current);

  // 1 enabled agent -> FINISH stops at manual review (workReady), does not auto-merge.
  await runAutoDevFinish({ ctx: srv.first, drainQueued: srv.drainQueued, replies, disableSecond: true });
  const name = srv.first.board.name;
  assert.equal(openOf(srv.first).workReady, true);
  assert.equal(openOf(srv.first).finished, false);
  assert.equal(openOf(srv.first).waitingForInput, false);

  // After a restart (fresh context resuming checkpoint), workReady is cleared and branch still has unmerged commits -> NOT finished.
  const baseKey = realpathSync(srv.cwd);
  const hub = { rooms: new Map(), startedAt: '2026-12-13T11:00:00.000Z' };
  const restarted = {
    cwd: srv.cwd,
    key: baseKey,
    id: 'r-pending-restart',
    context: null,
    hub,
    agentSpecs: 'claude:A,codex:B',
    workerSpec: 'claude:W',
    sessions: new Map(),
    totals: new Map(),
    state: { transcript: [], seen: new Map() },
    screen: { clients: new Set(), transcript: [], worker: [], doc: null, thinking: null, status: null, busy: false, say: null, work: null },
    scheduleFile: join(srv.cwd, 'schedule.json'),
  };
  Object.assign(restarted, await load(restarted, ''));
  await reloaded(restarted);
  let latestRoom = restarted.docs.resetEvent(restarted.screen).room;
  restarted.screen.clients.add({
    write(chunk) {
      if (!chunk.startsWith('data: ')) return;
      const ev = JSON.parse(chunk.slice(6));
      if (ev.type === 'room' || ev.type === 'reset') latestRoom = ev.room;
    },
    end() {},
  });
  restarted.latestRoom = () => latestRoom;
  hub.rooms.set(baseKey, restarted);

  await handleLine(`/resume ${name}`, restarted);
  await until(() => !!restarted.screen.workerInfo);
  assert.equal(openOf(restarted).workReady, false);
  assert.equal(openOf(restarted).finished, false);
  assert.equal(openOf(restarted).waitingForInput, true);
});

test('finished state: agreed FINISH whose work was discarded is not finished', async (t) => {
  const replies = [];
  let ctxRef = null;
  const srv = await createGitRoomServer(t, {
    worker: async () => {
      const name = ctxRef.board.name;
      const tree = `${ctxRef.cwd}.workers/${name}`;
      writeFileSync(join(tree, 'discard-me.txt'), 'discarded\n');
      git(tree, 'add', 'discard-me.txt');
      git(tree, 'commit', '-q', '-m', `[${name}] discarded work`);
      const head = git(tree, 'rev-parse', 'HEAD');
      const main = git(ctxRef.cwd, 'rev-parse', 'main');
      return `Implemented work.\nDocs: none needed, because test.\nTested: ${head} with main ${main}: tests passed`;
    },
  });
  ctxRef = srv.first;
  wireScriptedAgents(srv.first, replies);

  const openOf = (ctx) => ctx.latestRoom().open.find((o) => o.current);

  // 1 enabled agent -> FINISH without merging (workReady).
  await runAutoDevFinish({ ctx: srv.first, drainQueued: srv.drainQueued, replies, disableSecond: true });
  const name = srv.first.board.name;
  assert.equal(openOf(srv.first).workReady, true);
  assert.equal(openOf(srv.first).finished, false);

  // Discard the worker worktree and branch without merging.
  const tree = `${srv.cwd}.workers/${name}`;
  git(srv.cwd, 'worktree', 'remove', '--force', tree);
  git(srv.cwd, 'branch', '-D', `worker/${name}`);

  // Restart / resume from checkpoint: branch is gone and no merge record exists -> NOT finished.
  const baseKey = realpathSync(srv.cwd);
  const hub = { rooms: new Map(), startedAt: '2026-12-13T11:00:00.000Z' };
  const restarted = {
    cwd: srv.cwd,
    key: baseKey,
    id: 'r-discard-restart',
    context: null,
    hub,
    agentSpecs: 'claude:A,codex:B',
    workerSpec: 'claude:W',
    sessions: new Map(),
    totals: new Map(),
    state: { transcript: [], seen: new Map() },
    screen: { clients: new Set(), transcript: [], worker: [], doc: null, thinking: null, status: null, busy: false, say: null, work: null },
    scheduleFile: join(srv.cwd, 'schedule.json'),
  };
  Object.assign(restarted, await load(restarted, ''));
  await reloaded(restarted);
  let latestRoom = restarted.docs.resetEvent(restarted.screen).room;
  restarted.screen.clients.add({
    write(chunk) {
      if (!chunk.startsWith('data: ')) return;
      const ev = JSON.parse(chunk.slice(6));
      if (ev.type === 'room' || ev.type === 'reset') latestRoom = ev.room;
    },
    end() {},
  });
  restarted.latestRoom = () => latestRoom;
  hub.rooms.set(baseKey, restarted);

  await handleLine(`/resume ${name}`, restarted);
  await until(() => !!restarted.screen.workerInfo);
  assert.equal(openOf(restarted).finished, false);
  assert.equal(openOf(restarted).waitingForInput, true);
});
