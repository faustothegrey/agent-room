import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleLine, load, reloaded, route } from '../src/ui.mjs';

function makeGitRoom(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(dir, 'README.md'), '# test\n');
  git('add', '.');
  git('commit', '-m', 'init');
  return dir;
}

async function createRoomServer(t, { withGit = true, worker } = {}) {
  const cwd = withGit ? makeGitRoom('safety-net-') : mkdtempSync(join(tmpdir(), 'safety-net-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(`${cwd}.workers`, { recursive: true, force: true });
    rmSync(`${cwd}.worker`, { recursive: true, force: true });
  });

  const baseKey = realpathSync(cwd);
  const hub = { rooms: new Map(), startedAt: '2026-12-04T10:00:00.000Z' };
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
      agentSpecs: 'claude:A,codex:B',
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
    const notes = [];
    ctx.screen.clients.add({
      write(chunk) {
        if (!chunk.startsWith('data: ')) return;
        const ev = JSON.parse(chunk.slice(6));
        if (ev.type === 'room' || ev.type === 'reset') latestRoom = ev.room;
        if (ev.type === 'note') notes.push(ev);
      },
      end() {},
    });
    ctx.latestRoom = () => latestRoom;
    ctx.capturedNotes = notes;

    if (worker && ctx.worker) ctx.worker.turn = worker;
    hub.rooms.set(key, ctx);
    return ctx;
  };

  hub.addRoom = async (_folder, { context } = {}) => ({ ctx: await makeCtx(context ?? null) });
  const first = await makeCtx(null);

  const server = createServer((req, res) => route(hub, req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const drainQueued = async () => {
    for (let more = true; more;) {
      more = false;
      for (const c of [...hub.rooms.values()]) {
        while (c.queued.some((l) => l !== '/quit')) {
          more = true;
          const idx = c.queued.findIndex((l) => l !== '/quit');
          await handleLine(c.queued.splice(idx, 1)[0], c);
        }
      }
    }
  };

  const attention = async () => {
    const res = await fetch(`${base}/__attention`);
    assert.equal(res.status, 200);
    return res.json();
  };

  const post = (ctx, path, body) => fetch(`${base}/r/${ctx.id}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify(body),
  });

  const get = (ctx, path) => fetch(`${base}/r/${ctx.id}${path}`);

  return { cwd, hub, first, base, drainQueued, attention, post, get };
}

async function until(fn, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

test('waitingState and attention: real summary-to-offer transitions, terminal FINISH outcome, worker failure, and paused auto dev precedence', async (t) => {
  let workerHandler = async () => 'Implemented X.\nDocs: none needed, because test.';
  const { first, drainQueued, attention, post } = await createRoomServer(t, {
    withGit: true,
    worker: (p) => workerHandler(p),
  });

  let replies = [];
  const nextReply = async () => (replies.length ? replies.shift() : 'PASS');
  first.room.agents[0].turn = nextReply;
  first.room.agents[1].turn = nextReply;

  const currentOpen = () => first.latestRoom().open.find((o) => o.current);
  const myAttention = async () => (await attention()).items.filter((i) => i.room.folder === first.cwd);

  // 1. Real round -> agreed auto-summary with non-worker Next step => summary-waiting.
  replies = [
    'We need a user decision.',
    'PASS',
    'PASS',
    '**Agreed**\n- narrowed to two options\n\n**Next step**\n- Answer: option A or B?',
    'PASS',
  ];
  await handleLine('Design choices', first);
  assert.equal(currentOpen().waitingForInput, true);
  assert.equal(currentOpen().readyForAutoDev, false);
  assert.equal(currentOpen().workReady, false);
  assert.deepEqual(
    (await myAttention()).map((i) => [i.kind, i.text]),
    [['summary-waiting', 'Summary has a next step for your review']],
  );

  // 2. Real /summary with empty worker instruction => summary-waiting with offer error reason.
  replies = ['**Agreed**\n- ready\n\n**Next step**\n- Send to the Worker: ""', 'PASS'];
  await handleLine('/summary', first);
  assert.equal(currentOpen().waitingForInput, true);
  assert.equal(currentOpen().waitingReason, 'its quoted instruction is empty');
  assert.equal(currentOpen().readyForAutoDev, false);
  assert.deepEqual(
    (await myAttention()).map((i) => [i.kind, i.text]),
    [['summary-waiting', 'its quoted instruction is empty']],
  );

  // 3. Real /summary with a valid worker instruction => readyForAutoDev (not waitingForInput).
  replies = ['**Agreed**\n- plan agreed\n\n**Next step**\n- Send to the Worker: "implement X"', 'PASS'];
  await handleLine('/summary', first);
  assert.equal(currentOpen().waitingForInput, false);
  assert.equal(currentOpen().readyForAutoDev, true);
  assert.equal(first.latestRoom().autoDev.offer?.text, 'implement X');
  assert.equal((await myAttention()).some((i) => i.kind === 'summary-waiting'), false);

  // 4. Real /autodev -> worker finishes -> review summary ends with Outcome: FINISH + merge next step
  //    => workReady is true, autoDev is finished, and terminal FINISH does not trigger waitingForInput/summary-waiting.
  replies = [
    'Looks good, ready to merge.',
    'PASS',
    'PASS',
    '**Agreed**\n- X is implemented\n\n**Next step**\n- Review and merge the worker branch\n\nOutcome: FINISH',
    'PASS',
  ];
  await handleLine('/autodev', first);
  await until(() => first.queued.length > 0);
  await drainQueued();
  assert.equal(first.latestRoom().autoDev.status, 'finished');
  assert.equal(currentOpen().workReady, true);
  assert.equal(currentOpen().waitingForInput, false);
  assert.equal(currentOpen().readyForAutoDev, false);
  assert.equal((await myAttention()).some((i) => i.kind === 'summary-waiting'), false);

  // 5. Manual worker instruction (via POST /__work) that fails => worker-failed in openList and /__attention.
  workerHandler = async () => { throw new Error('disk full\nstack details'); };
  const workRes = await post(first, '/__work', { text: 'run cleanup' });
  assert.equal(workRes.status, 204);
  await until(() => !!first.latestRoom().retryId && !currentOpen().workerBusy);
  assert.equal(currentOpen().waitingForInput, true);
  assert.equal(currentOpen().waitingReason, 'Worker failed: disk full\nstack details');
  assert.deepEqual(
    (await myAttention()).map((i) => [i.kind, i.text]),
    [['worker-failed', 'Worker failed: disk full']],
  );

  // 6. Auto dev run whose worker fails: BOTH retryFailure and autoDev paused are active,
  //    and auto-dev-paused takes precedence over worker-failed in waitingState and /__attention.
  replies = ['**Agreed**\n- next task\n\n**Next step**\n- Send to the Worker: "fix Y"', 'PASS'];
  await handleLine('/summary', first);
  workerHandler = async () => { throw new Error('compile error'); };
  await handleLine('/autodev', first);
  await until(() => first.latestRoom().autoDev.status === 'paused' && !currentOpen().workerBusy);
  assert.ok(first.latestRoom().retryId);
  assert.equal(currentOpen().waitingForInput, true);
  assert.match(currentOpen().waitingReason, /worker failed/i);
  assert.deepEqual(
    (await myAttention()).map((i) => [i.kind, i.text]),
    [['auto-dev-paused', 'the worker failed: Retry or Retry with…']],
  );
  await first.workQueue?.catch(() => {});
});

test('schedule HTTP endpoints: create task on disk, reject workbench board, and disable linked recurring task on /convert', async (t) => {
  const { cwd, hub, first, post, get } = await createRoomServer(t, { withGit: false });

  const wirePass = () => {
    for (const c of hub.rooms.values()) {
      for (const a of c.room?.agents ?? []) a.turn = async () => 'PASS';
      if (c.worker) c.worker.turn = async () => 'done\nDocs: none needed, because test.';
    }
  };
  wirePass();

  // Create a research board via surviving /research command + first message.
  await handleLine('/research', first);
  wirePass();
  await handleLine('Investigate caching', first);
  const researchBoard = first.latestRoom().active.slice('discussions/'.length);
  assert.equal(existsSync(join(cwd, 'discussions', researchBoard, '.research')), true);

  // Place a workbench folder on disk: GET /__schedule excludes it and POST /__schedule rejects it.
  const workbenchBoard = '2026-11-21-small-fix';
  mkdirSync(join(cwd, 'discussions', workbenchBoard), { recursive: true });
  writeFileSync(join(cwd, 'discussions', workbenchBoard, '.workbench'), 'workbench\n');

  const initialRes = await get(first, '/__schedule');
  assert.equal(initialRes.status, 200);
  const initial = await initialRes.json();
  assert.equal(initial.boards.some((b) => b.name === workbenchBoard), false);

  const badRes = await post(first, '/__schedule', {
    action: 'add',
    board: workbenchBoard,
    prompt: 'Should fail',
    time: '09:00',
  });
  assert.equal(badRes.status, 400);
  assert.match(await badRes.text(), /Workbenches cannot be scheduled/);

  // POST /__schedule adds a recurring task and persists schedule.json on disk.
  const addRes = await post(first, '/__schedule', {
    action: 'add',
    kind: 'recurring',
    title: 'Daily caching scan',
    days: ['mon'],
    time: '09:00',
    prompt: 'Check caching again',
  });
  assert.equal(addRes.status, 200);
  const saved = await addRes.json();
  assert.equal(saved.tasks.length, 1);
  assert.equal(saved.tasks[0].enabled, true);
  assert.equal(existsSync(join(cwd, 'schedule.json')), true);

  // Link the recurring task to the research board on disk (as the scheduler does after its first run).
  const scheduleData = JSON.parse(readFileSync(join(cwd, 'schedule.json'), 'utf8'));
  scheduleData.tasks[0].board = researchBoard;
  writeFileSync(join(cwd, 'schedule.json'), JSON.stringify(scheduleData));

  // Converting the research board into a sprint disables its linked recurring task (visible via GET /__schedule and on disk).
  await handleLine(`/convert discussions/${researchBoard}`, first);
  assert.equal(existsSync(join(cwd, 'discussions', researchBoard, '.research')), false);

  const afterRes = await get(first, '/__schedule');
  assert.equal(afterRes.status, 200);
  const after = await afterRes.json();
  assert.equal(after.tasks.length, 1);
  assert.equal(after.tasks[0].enabled, false);
  const onDisk = JSON.parse(readFileSync(join(cwd, 'schedule.json'), 'utf8'));
  assert.equal(onDisk.tasks[0].enabled, false);
});
