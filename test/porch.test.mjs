import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleLine, load, reloaded, restartArgs, roomId, route, readBoardStarts } from '../src/ui.mjs';
import { createRoom, maxLaps } from '../src/room.mjs';
import { rulebookPath } from '../src/instructions.mjs';
import { checkpoints, checkpointFile } from '../src/checkpoints.mjs';
import { docFiles, servable } from '../src/docs-files.mjs';

const MAP = '# Porch\n\n## Open questions\n\n## Sparks\n\n## Older\n\n## Not an interest\n';

function roomFolder(t, roomType = 'app') {
  const cwd = mkdtempSync(join(tmpdir(), 'porch-'));
  if (roomType === 'data-analysis') writeFileSync(join(cwd, 'room.md'), '---\ntype: data-analysis\n---\n\nNumbers.\n');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

// A server process's rooms on `cwd`, as cli.mjs opens them: real contexts, with agents' turns scripted.
// A second rig on the same folder stands for the process after Restart or Quit room.
async function rig(cwd) {
  const hub = { rooms: new Map() };
  const base = realpathSync(cwd);
  hub.addRoom = async (_folder, { context = null, reopen } = {}) => {
    const key = base + (context ? `#${context}` : '');
    const ctx = { cwd, key, id: roomId(key), context, hub, agentSpecs: 'claude:A,claude:B', workerSpec: 'claude:W', sessions: new Map(),
      state: { transcript: [], seen: new Map(), ...(!context && !reopen && existsSync(join(cwd, 'room.md')) ? { analysis: true } : {}) },
      scheduleFile: join(cwd, '.schedule.json') };
    hub.rooms.set(key, ctx);
    Object.assign(ctx, await load(ctx, ''));
    ctx.usage = { ...ctx.usage, fetchQuota: async () => null };
    ctx.titled = [];
    ctx.suggestTitle = async (text) => { ctx.titled.push(text); return { title: text }; };
    await reloaded(ctx);
    ctx.say = () => {};
    ctx.events = [];
    ctx.screen.clients.add({ write(chunk) { if (chunk.startsWith('data: ')) ctx.events.push(JSON.parse(chunk.slice(6))); }, end() {} });
    if (reopen) await handleLine(`/resume ${reopen}`, ctx); // as cli.mjs does
    return { ctx };
  };
  const { ctx: first } = await hub.addRoom(cwd);
  const contexts = () => [...hub.rooms.values()];
  return { hub, first, contexts, porches: () => contexts().filter((c) => c.state.porch) };
}
// What agents reply, and the prompts they get; each turn starts its session, as the real CLI does.
function script(ctx, reply = () => 'PASS') {
  const prompts = [];
  for (const a of ctx.room.agents) a.turn = async (p) => { prompts.push(p); ctx.sessions.get(a.name).started = true; return reply(a.name, prompts.length); };
  return prompts;
}
const notes = (ctx) => ctx.events.filter((e) => e.type === 'note').map((e) => e.text);
const lastGoto = (ctx) => ctx.events.filter((e) => e.type === 'goto').at(-1)?.url;
const pageOf = (ctx) => `/r/${ctx.id}/__room`;

for (const roomType of ['app', 'data-analysis']) {
  test(`porch (${roomType} room): opening it writes nothing; the first message creates porch/ and its map without naming it, with the Porch rulebook and no summary`, async (t) => {
    const cwd = roomFolder(t, roomType);
    const before = readdirSync(cwd);
    const { first } = await rig(cwd);
    await handleLine('/porch', first);
    assert.deepEqual(readdirSync(cwd), before);
    assert.deepEqual([first.screen.room.board, first.screen.room.active, first.screen.room.boardPolicy.current.kind, first.screen.room.brainstorm], ['Porch', null, 'porch', false]);
    assert.equal(first.rulebooks.active, ['citizenship', 'group-chat', 'porch'].map((n) => readFileSync(rulebookPath(n), 'utf8').trimEnd()).join('\n\n'));

    first.events.length = 0;
    const prompts = script(first, (name, n) => (n === 1 ? 'What about tides?' : 'PASS'));
    await handleLine('I keep thinking about the sea', first);
    assert.deepEqual(first.titled, []);
    assert.deepEqual(readdirSync(join(cwd, 'porch')).sort(), ['drawings', 'files', 'map.md', 'transcripts']);
    assert.equal(readFileSync(join(cwd, 'porch/map.md'), 'utf8'), MAP);
    assert.ok(!existsSync(join(cwd, 'discussions')) && !existsSync(join(cwd, 'brainstorms')));
    assert.deepEqual([first.screen.room.board, first.screen.room.active], ['Porch', 'porch']);
    assert.match(prompts[0], /You are on the room's Porch.*rulebooks\/porch\.md/);
    assert.match(prompts[0], /This is the Porch[\s\S]*\/porch\/map\.md/);
    assert.doesNotMatch(prompts[0], /brainstorm|continues the Porch/);
    assert.ok(!first.state.transcript.some((m) => m.speaker === 'Summary'));
    // The map is announced to open pages before the first reply, without a reset.
    const types = first.events.map((e) => e.type);
    assert.deepEqual(first.events.find((e) => e.type === 'doc'), { type: 'doc', file: 'porch/map.md', background: true });
    assert.ok(types.indexOf('doc') < types.indexOf('message') && !types.includes('reset'));
    assert.equal(readBoardStarts(first), null, 'the Porch has no board starts');
  });
}

test('porch: an existing map.md is never overwritten', async (t) => {
  const cwd = roomFolder(t);
  mkdirSync(join(cwd, 'porch'));
  writeFileSync(join(cwd, 'porch/map.md'), 'mine');
  const { first } = await rig(cwd);
  await handleLine('/porch', first);
  script(first);
  await handleLine('hello', first);
  assert.equal(readFileSync(join(cwd, 'porch/map.md'), 'utf8'), 'mine');
});

test('porch: there is never a second one: opened twice at once, from two pages before the first message, or again later', async (t) => {
  const { first, hub, porches, contexts } = await rig(roomFolder(t));
  script(first);
  await handleLine('a sprint', first); // a started board: the Porch opens beside it
  const { ctx: second } = await hub.addRoom(first.cwd, { context: 'd9' });
  script(second);
  await handleLine('another sprint', second);
  await Promise.all([handleLine('/porch', first), handleLine('/porch', second), handleLine('/porch', first), handleLine('/resume porch', second)]);
  assert.equal(porches().length, 1);
  assert.equal(contexts().length, 3);
  const [porch] = porches();
  assert.deepEqual([lastGoto(first), lastGoto(second)], [pageOf(porch), pageOf(porch)]);

  await handleLine('/porch', porch); // already here
  await handleLine('/new', porch); // never reused, even before its first message
  assert.equal(porches()[0], porch);
  assert.match(notes(porch).join('\n'), /The Porch is the board in use here/);
  script(porch);
  await handleLine('hello', porch);
  await handleLine('/porch', first);
  assert.equal(porches().length, 1);
  assert.equal(first.screen.room.open.filter((o) => o.kind === 'porch').length, 1);
});

test('porch: a failed opening leaves no second context and the next one works', async (t) => {
  const { first, hub, porches } = await rig(roomFolder(t));
  script(first);
  await handleLine('a sprint', first);
  const addRoom = hub.addRoom;
  hub.addRoom = async () => { throw new Error('no room'); };
  await assert.rejects(handleLine('/porch', first), /no room/);
  hub.addRoom = addRoom;
  await handleLine('/porch', first);
  assert.equal(porches().length, 1);
});

test('porch: its chat and agent sessions survive Restart while another board is selected, and Quit room', async (t) => {
  const cwd = roomFolder(t);
  const one = await rig(cwd);
  script(one.first);
  await handleLine('a sprint', one.first);
  await handleLine('/porch', one.first);
  const [porch] = one.porches();
  script(porch, (name, n) => (n === 1 ? 'A spark.' : 'PASS'));
  await handleLine('remember the sea', porch);
  const sessions = ['A', 'B'].map((n) => porch.sessions.get(n).id);
  assert.deepEqual(checkpoints(cwd).filter((c) => c.name.includes('porch')).map((c) => [c.name, c.title]), [['porch', 'Porch']]);

  // Restart: the new process gets one flag per open board; the Porch's reference is `porch`.
  const args = restartArgs(one.contexts(), {}, 5566);
  const room = JSON.parse(args[args.indexOf('--room') + 1]);
  assert.equal(room.reopen, 'porch');
  const two = await rig(cwd);
  await two.hub.addRoom(cwd, { context: room.context, reopen: room.reopen });
  const [restored] = two.porches();
  assert.deepEqual(restored.state.transcript.map((m) => m.text), porch.state.transcript.map((m) => m.text));
  assert.deepEqual(['A', 'B'].map((n) => restored.sessions.get(n).id), sessions);
  assert.equal(restored.screen.doc, 'porch/map.md');
  assert.match(restored.rulebooks.active, /# Porch rules/);
  const prompts = script(restored);
  await handleLine('still there?', restored);
  assert.match(prompts[0], /restored this Porch from its checkpoint/);
  assert.equal(readdirSync(join(cwd, 'porch/transcripts')).length, 1);

  // Quit room, opened again: the row's /porch continues it too, in the room's empty context.
  const three = await rig(cwd);
  await handleLine('/porch', three.first);
  assert.deepEqual(['A', 'B'].map((n) => three.first.sessions.get(n).id), sessions);
  assert.equal(three.first.state.transcript.length, restored.state.transcript.length);
  assert.equal(JSON.parse(JSON.stringify(restartArgs([three.first], {}, 1))).at(-1), 'porch');
});

test('porch: with no usable checkpoint, agents start fresh and are pointed to the map and transcripts', async (t) => {
  const cwd = roomFolder(t);
  const one = await rig(cwd);
  await handleLine('/porch', one.first);
  script(one.first);
  await handleLine('first visit', one.first);
  for (const damage of [(f) => writeFileSync(f, '{broken'), (f) => rmSync(f)]) {
    damage(checkpointFile(cwd, 'porch'));
    const next = await rig(cwd);
    await handleLine('/porch', next.first);
    assert.deepEqual([next.first.state.transcript.length, next.first.screen.room.active, next.first.screen.doc], [0, 'porch', 'porch/map.md']);
    const prompts = script(next.first);
    await handleLine('back again', next.first);
    assert.match(prompts[0], /read \S*\/porch\/map\.md[\s\S]*continues the Porch[\s\S]*\/porch\/transcripts\//);
  }
  assert.equal(readdirSync(join(cwd, 'porch/transcripts')).length, 3);
});

test('porch: at most 3 laps per User message', async () => {
  let turns = 0;
  const agent = (name) => ({ name, turn: async () => { turns++; return 'and another thing'; } });
  const state = { transcript: [], seen: new Map(), brainstorm: true, porch: true };
  assert.equal(maxLaps(state), 3);
  const seen = [];
  await createRoom([agent('A'), agent('B')], state).round('hm', { onNotice: (n) => seen.push(n) });
  assert.deepEqual([turns, seen], [6, ['(lap cap reached)']]);
});

test('porch: commands that would close, move, convert, delete or summarize it are refused, from it and from another board', async (t) => {
  const cwd = roomFolder(t);
  const { first, porches } = await rig(cwd);
  script(first);
  await handleLine('a sprint', first);
  await handleLine('/porch', first);
  const [porch] = porches();
  const refused = async (ctx, line, why) => {
    ctx.events.length = 0;
    await handleLine(line, ctx);
    const said = ctx.events.find((e) => e.type === 'note' && e.error)?.text ?? '';
    assert.match(said, /^✗ The Porch /, line);
    assert.match(said, why, line);
    assert.ok(porches().includes(porch) && !porch.stopped, line);
  };
  for (const line of ['/cancel', '/close']) await refused(porch, line, /closed/); // before the first message too
  script(porch);
  await handleLine('hello', porch);
  const files = readdirSync(join(cwd, 'porch'));
  await refused(porch, '/close', /closed/);
  await refused(porch, '/cancel', /closed/);
  await refused(porch, '/summary', /summaries/);
  await refused(porch, '/autodev', /auto dev/);
  for (const ctx of [porch, first]) {
    await refused(ctx, '/close porch', /closed/);
    await refused(ctx, '/move porch archive', /archived/);
    await refused(ctx, '/move porch deferred', /deferred/);
    await refused(ctx, '/delete porch', /deleted/);
    await refused(ctx, '/fresh porch', /fresh/);
    await refused(ctx, '/peek porch', /\/porch/);
    for (const to of ['', ' research', ' analysis']) await refused(ctx, `/convert porch${to}`, /another board/);
  }
  assert.deepEqual(readdirSync(join(cwd, 'porch')), files);
  porch.events.length = 0;
  porch.screen.work('do this');
  assert.match(notes(porch).join('\n'), /The Porch has no worker/);
  const policy = porch.screen.room.boardPolicy;
  assert.deepEqual([policy.current.canClose, policy.current.canCancel, policy.current.canSummarize, policy.current.hasWorkerTab, policy.current.conversions],
    [false, false, false, false, []]);
});

test('porch: a queued board written during its round triggers no summary, and its attachments join files already there', async (t) => {
  const cwd = roomFolder(t);
  mkdirSync(join(cwd, 'porch/files'), { recursive: true });
  writeFileSync(join(cwd, 'porch/files/old.txt'), 'old');
  const { first } = await rig(cwd);
  await handleLine('/porch', first);
  writeFileSync(first.scheduleFile, JSON.stringify({ agentsMayStartBoards: true, tasks: [] }));
  script(first, (name, n) => {
    if (n > 1) return 'PASS';
    mkdirSync(join(cwd, 'discussions/queue'), { recursive: true });
    writeFileSync(join(cwd, 'discussions/queue/2027-01-01-x.md'), '---\nkind: brainstorm\ntitle: X\nwhy: y\nfrom: porch\nby: A\ndate: 2027-01-01\n---\n\nHello\n');
    return 'PASS';
  });
  const folder = mkdtempSync(join(tmpdir(), 'porch-staged-'));
  await handleLine('see this', first, { folder, placeIn: (dir) => { writeFileSync(join(dir, 'new.txt'), 'new'); return 'see this\nfiles/new.txt'; } });
  assert.deepEqual(readdirSync(join(cwd, 'porch/files')).sort(), ['new.txt', 'old.txt']);
  assert.equal(first.state.transcript[0].text, 'see this\nfiles/new.txt');
  assert.ok(!first.state.transcript.some((m) => m.summary || m.speaker === 'Summary'));
});

test('porch: in the terminal it takes the place of the board in use, and the next sprint gets the sprint rulebook again', async (t) => {
  const { first } = await rig(roomFolder(t));
  first.noScreen = true;
  script(first);
  await handleLine('a sprint', first);
  const sprint = first.board.name;
  for (const back of ['/new', `/fresh ${sprint}`, '/brainstorm']) {
    await handleLine('/porch', first);
    assert.deepEqual([first.state.porch, /# Porch rules/.test(first.rulebooks.active)], [true, true], back);
    await handleLine(back, first);
    assert.equal(first.state.porch, undefined, back);
    assert.doesNotMatch(first.rulebooks.active, /# Porch rules/, back);
  }
});

test('porch: porch/ is a board folder in the document list and served even where Git ignores it', async (t) => {
  const cwd = roomFolder(t);
  execFileSync('git', ['init', '-q'], { cwd });
  writeFileSync(join(cwd, '.gitignore'), 'porch/\n');
  const { first, hub } = await rig(cwd);
  await handleLine('/porch', first);
  script(first);
  await handleLine('hello', first);
  const files = docFiles(cwd).filter((f) => f.startsWith('porch/'));
  assert.ok(files.includes('porch/map.md') && files.some((f) => f.startsWith('porch/transcripts/')));
  assert.ok(servable(cwd, 'porch/map.md', {}));
  const server = createServer((req, res) => route(hub, req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/r/${first.id}/porch/map.md`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /Open questions/);
});
