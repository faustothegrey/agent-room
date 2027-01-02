import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { handleLine, load, reloaded, restartArgs, roomId, route, readBoardStarts, applyDelegatedSchedule, getQueue, getSchedule, resolveSourceBoard, saveQueue, saveSchedule, checkSchedule, readBoardReturns } from '../src/ui.mjs';
import { createRoom, maxLaps } from '../src/room.mjs';
import { rulebookPath } from '../src/instructions.mjs';
import { checkpoints, checkpointFile } from '../src/checkpoints.mjs';
import { docFiles, servable } from '../src/docs-files.mjs';

const MAP = '# The Porch\n\n## About the User\n\n## How the ideas connect\n\n## Open questions\n\n## Sparks\n\n## Older\n\n## Not an interest\n';

function roomFolder(t, roomType = 'app') {
  const cwd = mkdtempSync(join(tmpdir(), 'porch-'));
  if (roomType === 'data-analysis') writeFileSync(join(cwd, 'room.md'), '---\ntype: data-analysis\n---\n\nNumbers.\n');
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

// A server process's rooms on `cwd`, as cli.mjs opens them: real contexts, with agents' turns scripted.
// A second rig on the same folder stands for the process after Restart or Quit room.
async function rig(cwd, { live = false } = {}) {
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
    // live: lines sent to it run, with agents that pass, as its input loop would (for Queue's starts).
    ctx.prompts = [];
    ctx.say = !live ? () => {} : (line, _confirmed, staged, fromQueue) => {
      if (!line.startsWith('/')) ctx.prompts = script(ctx);
      ctx.running = handleLine(line, ctx, staged, fromQueue);
    };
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
    assert.deepEqual([first.screen.room.board, first.screen.room.active, first.screen.room.boardPolicy.current.kind, first.screen.room.brainstorm], ['The Porch', null, 'porch', false]);
    assert.equal(first.rulebooks.active, ['citizenship', 'group-chat', 'porch'].map((n) => readFileSync(rulebookPath(n), 'utf8').trimEnd()).join('\n\n'));

    first.events.length = 0;
    const prompts = script(first, (name, n) => (n === 1 ? 'What about tides?' : 'PASS'));
    await handleLine('I keep thinking about the sea', first);
    assert.deepEqual(first.titled, []);
    assert.deepEqual(readdirSync(join(cwd, 'porch')).sort(), ['drawings', 'files', 'map.md', 'transcripts']);
    assert.equal(readFileSync(join(cwd, 'porch/map.md'), 'utf8'), MAP);
    assert.ok(!existsSync(join(cwd, 'discussions')) && !existsSync(join(cwd, 'brainstorms')));
    assert.deepEqual([first.screen.room.board, first.screen.room.active], ['The Porch', 'porch']);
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
  assert.deepEqual(checkpoints(cwd).filter((c) => c.name.includes('porch')).map((c) => [c.name, c.title]), [['porch', 'The Porch']]);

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

test('porch: a checkpoint saved with the old title "Porch" reopens as "The Porch", and an existing "# Porch" map is not changed', async (t) => {
  const cwd = roomFolder(t);
  const oldMap = '# Porch\n\n## Open questions\n\n## Sparks\n\n## Older\n\n## Not an interest\n';
  mkdirSync(join(cwd, 'porch'));
  writeFileSync(join(cwd, 'porch/map.md'), oldMap);
  const one = await rig(cwd);
  await handleLine('/porch', one.first);
  script(one.first);
  await handleLine('old visit', one.first);

  const file = checkpointFile(cwd, 'porch');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.discussion.title = 'Porch';
  writeFileSync(file, JSON.stringify(saved));

  const two = await rig(cwd);
  await handleLine('/porch', two.first);
  assert.equal(two.first.screen.room.board, 'The Porch');
  assert.equal(readFileSync(join(cwd, 'porch/map.md'), 'utf8'), oldMap);
  script(two.first);
  await handleLine('still here', two.first);
  assert.equal(two.first.screen.room.board, 'The Porch');
  assert.equal(readFileSync(join(cwd, 'porch/map.md'), 'utf8'), oldMap);
});

test('porch: Reload updates an already-open Porch header from old "Porch" title to "The Porch" while retaining its conversation', async (t) => {
  const cwd = roomFolder(t);
  const { first } = await rig(cwd);
  await handleLine('/porch', first);
  script(first, (name, n) => (n === 1 ? 'A tide.' : 'PASS'));
  await handleLine('sea thoughts', first);
  const said = first.state.transcript.map((m) => m.text);
  const logPath = first.logPath;

  first.board.title = 'Porch';
  first.events.length = 0;
  Object.assign(first, await load(first, ''));
  first.usage = { ...first.usage, fetchQuota: async () => null };
  await reloaded(first);

  assert.equal(first.screen.room.board, 'The Porch');
  assert.equal(first.events.filter((e) => e.type === 'room').at(-1)?.room?.board, 'The Porch');
  assert.deepEqual(first.state.transcript.map((m) => m.text), said);
  assert.deepEqual(first.screen.transcript.map((m) => m.text), said);
  assert.equal(first.logPath, logPath);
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

// ── New conversation (/fresh porch) ──
// A Porch with one conversation; `update(file, prompt)` is the turn that updates the map, by the
// agent asked to. `sent` holds every prompt as [agent, prompt].
async function talkedPorch(t, update = () => 'PASS', { cwd = roomFolder(t) } = {}) {
  const r = await rig(cwd);
  await handleLine('/porch', r.first);
  const porch = r.first, file = join(cwd, 'porch/map.md'), sent = [];
  for (const a of porch.room.agents) a.turn = async (p) => {
    sent.push([a.name, p]);
    porch.sessions.get(a.name).started = true;
    return /starting a new conversation on the Porch/.test(p) ? update(file, p) : 'PASS';
  };
  await handleLine('the sea again', porch);
  return { ...r, cwd, porch, file, sent, ids: () => porch.room.agents.map((a) => porch.sessions.get(a.name).id) };
}
const edited = (file) => { writeFileSync(file, MAP.replace('## Sparks\n', '## Sparks\n- "the sea again" (2027-01-01)\n')); return 'Added the sea to Sparks.'; };
const texts = (ctx) => ctx.state.transcript.map((m) => m.text);
const transcripts = (cwd) => readdirSync(join(cwd, 'porch/transcripts')).sort();
// Its checkpoint's folder, for a write that fails (as a full disk would) while an update runs.
const lockCheckpoints = (t, cwd) => {
  const dir = dirname(checkpointFile(cwd, 'porch'));
  chmodSync(dir, 0o500);
  t.after(() => chmodSync(dir, 0o700));
  return () => chmodSync(dir, 0o700);
};
async function stillTheSame(r, was) {
  assert.deepEqual(r.ids(), was.ids);
  assert.equal(readFileSync(r.file, 'utf8'), was.map);
  assert.equal(r.porch.logPath, was.logPath);
  assert.equal(r.porch.busy, false);
  assert.equal(texts(r.porch)[0], 'the sea again');
  assert.match(texts(r.porch).at(-1), /^The new conversation didn't start: /);
}
const snapshot = (r) => ({ ids: r.ids(), map: readFileSync(r.file, 'utf8'), logPath: r.porch.logPath });

test('porch: New conversation updates the map in the current session, then clears the chat and starts every agent fresh from it, with a link to the old transcript', async (t) => {
  const r = await talkedPorch(t, edited);
  const { porch, cwd, sent } = r, before = r.ids(), old = transcripts(cwd)[0];
  assert.deepEqual(porch.screen.room.boardPolicy.current.startAnew, { disabled: false, reason: null });
  porch.events.length = sent.length = 0;
  await handleLine('/fresh porch', porch);

  assert.equal(sent.length, 1);
  assert.match(sent[0][1], new RegExp(`update \\S*/porch/map\\.md[\\s\\S]*\\(\\d{4}-\\d\\d-\\d\\d\\)[\\s\\S]*\\[transcript\\]\\(transcripts/${old}\\)`));
  assert.ok(porch.events.some((e) => e.type === 'thinking' && e.name === 'A (updating the map)'));
  const events = porch.events.map((e) => (e.type === 'message' ? e.message.speaker : e.type));
  assert.ok(events.indexOf('A') > 0 && events.indexOf('A') < events.indexOf('reset'), 'the account shows before the chat clears');

  assert.deepEqual(texts(porch), [`New conversation. A updated the map first: Added the sea to Sparks.\n\nThe previous conversation is in porch/transcripts/${old}.`]);
  assert.deepEqual(porch.events.findLast((e) => e.type === 'reset').messages.map((m) => m.speaker), ['agent-room'], 'open pages start over with that line');
  assert.match(readFileSync(r.file, 'utf8'), /"the sea again"/);
  assert.ok(r.ids().every((id, i) => id !== before[i]));
  assert.deepEqual([porch.screen.room.active, porch.screen.room.board, porch.screen.doc], ['porch', 'The Porch', 'porch/map.md']);
  assert.match(readFileSync(join(cwd, 'porch/transcripts', old), 'utf8'), /\*\*A\*\* — map update[\s\S]*Added the sea/);
  assert.deepEqual(transcripts(cwd), [old], 'no new transcript until the next message');

  await handleLine('good morning', porch);
  const files = transcripts(cwd).filter((f) => f !== old);
  assert.equal(files.length, 1);
  const text = readFileSync(join(cwd, 'porch/transcripts', files[0]), 'utf8');
  assert.ok(text.includes(old) && text.includes('good morning'));
  assert.match(sent.at(-1)[1], /read \S*\/porch\/map\.md[\s\S]*continues the Porch[\s\S]*The previous conversation is in/);
  assert.doesNotMatch(sent.at(-1)[1], /the sea again/);
});

test('porch: a five-heading map requires and gains How the ideas connect at New conversation', async (t) => {
  const fiveHeadingMap = '# The Porch\n\n## About the User\n\n## Open questions\n\n## Sparks\n\n## Older\n\n## Not an interest\n';
  let addHeading = false;
  const r = await talkedPorch(t, (file) => {
    if (!addHeading) return 'Nothing to add.';
    const text = readFileSync(file, 'utf8');
    writeFileSync(file, text.replace('## About the User\n', '## About the User\n\n## How the ideas connect\n'));
    return 'Added the How the ideas connect heading.';
  });
  writeFileSync(r.file, fiveHeadingMap);
  const was = snapshot(r);

  // Without adding the missing sixth heading, New conversation refuses and keeps the conversation.
  await handleLine('/fresh porch', r.porch);
  await stillTheSame(r, was);
  assert.match(texts(r.porch).at(-1), /had lost "How the ideas connect"/);

  // Once the agent adds the sixth heading, New conversation succeeds and the map keeps it.
  addHeading = true;
  await handleLine('/fresh porch', r.porch);
  assert.equal(readFileSync(r.file, 'utf8'), MAP);
  assert.match(texts(r.porch)[0], /Added the How the ideas connect heading\./);
});

const failures = {
  'the agent changes the map, then fails': [(file) => { edited(file); throw new Error('out of quota'); }, /A failed: out of quota/],
  'the agent is stopped': [() => { throw new Error('claude was stopped'); }, /A failed: claude was stopped/],
  'the map is missing afterwards': [(file) => { rmSync(file); return 'Tidied up.'; }, /missing after the update/],
  'the map loses a heading': [(file) => { writeFileSync(file, MAP.replace('## Older\n', '')); return 'Tidied up.'; }, /had lost "Older"/],
};
for (const [what, [update, why]] of Object.entries(failures)) {
  test(`porch: New conversation changes nothing when ${what}`, async (t) => {
    const r = await talkedPorch(t, update);
    writeFileSync(r.file, MAP + '- the User\'s own line\n');
    const was = snapshot(r);
    await handleLine('/fresh porch', r.porch);
    await stillTheSame(r, was);
    assert.match(texts(r.porch).at(-1), why);
    // The conversation goes on, also after Restart, which finds no update to undo.
    await handleLine('still here', r.porch);
    writeFileSync(r.file, MAP + '- edited later\n');
    const next = await rig(r.cwd);
    await handleLine('/porch', next.first);
    assert.deepEqual(texts(next.first), texts(r.porch));
    assert.match(readFileSync(r.file, 'utf8'), /edited later/);
  });
}

test('porch: New conversation changes nothing when its checkpoint cannot be written, before or after the update', async (t) => {
  let unlock, during = false;
  const r = await talkedPorch(t, (file) => { if (during) unlock = lockCheckpoints(t, r.cwd); return edited(file); });
  const was = snapshot(r);
  unlock = lockCheckpoints(t, r.cwd);
  const turns = r.sent.length;
  await handleLine('/fresh porch', r.porch);
  assert.equal(r.sent.length, turns, 'no agent was asked');
  await stillTheSame(r, was);
  unlock();
  during = true;
  await handleLine('/fresh porch', r.porch);
  assert.equal(r.sent.length, turns + 1);
  await stillTheSame(r, was);
  assert.match(texts(r.porch).at(-1), /EACCES/);
  assert.match(readFileSync(r.porch.logPath, 'utf8'), /not kept[\s\S]*"the sea again" \(2027/, 'what the update wrote is in the transcript');
  unlock();
  const next = await rig(r.cwd); // what was on disk all along
  await handleLine('/porch', next.first);
  assert.equal(texts(next.first)[0], 'the sea again');
  assert.equal(readFileSync(r.file, 'utf8'), was.map);
});

test('porch: a Restart during the map update brings back the old conversation and map', async (t) => {
  let reached;
  const updating = new Promise((ok) => { reached = ok; });
  const r = await talkedPorch(t, (file) => { edited(file); reached(); return new Promise(() => {}); }); // killed there
  const was = snapshot(r);
  handleLine('/fresh porch', r.porch);
  await updating;
  const next = await rig(r.cwd);
  await next.hub.addRoom(r.cwd, { context: 'd1', reopen: 'porch' });
  const [back] = next.porches();
  assert.equal(readFileSync(r.file, 'utf8'), was.map);
  assert.deepEqual(back.room.agents.map((a) => back.sessions.get(a.name).id), was.ids);
  assert.equal(texts(back)[0], 'the sea again');
  assert.match(texts(back).at(-1), /stopped during the map update[\s\S]*back as it was/);
  // Undone once: a later edit survives the next Restart.
  writeFileSync(r.file, MAP + '- later\n');
  const again = await rig(r.cwd);
  await handleLine('/porch', again.first);
  assert.match(readFileSync(r.file, 'utf8'), /later/);
  assert.equal(texts(again.first).length, texts(back).length);
});

test('porch: a Restart after New conversation, before the next message, keeps the new one, its agents and who is switched off', async (t) => {
  const r = await talkedPorch(t, edited);
  const { setAgentEnabled } = r.porch.screen;
  setAgentEnabled('A', false, true);
  await handleLine('/fresh porch', r.porch);
  assert.equal(r.sent.at(-1)[0], 'B', 'an enabled agent updates the map');
  assert.deepEqual(r.porch.state.disabledAgents, ['A']);
  const args = restartArgs(r.contexts(), {}, 5566);
  assert.equal(args.at(-1), 'porch');
  for (const off of [['A'], ['B']]) {
    if (off[0] === 'B') { setAgentEnabled('A', true, true); setAgentEnabled('B', false, true); } // saved though nothing was said yet
    const next = await rig(r.cwd);
    await handleLine('/resume porch', next.first);
    assert.deepEqual(texts(next.first), texts(r.porch));
    assert.deepEqual(next.first.state.disabledAgents, off);
    assert.match(readFileSync(r.file, 'utf8'), /"the sea again"/);
    assert.equal(transcripts(r.cwd).length, 1);
    assert.equal(next.first.screen.room.boardPolicy.current.startAnew.disabled, true);
  }
});

test('porch: messages sent during the map update wait, and go in order to the new conversation, or to this one if it fails', async (t) => {
  for (const ok of [true, false]) {
    const lines = ['/fresh porch'];
    const r = await talkedPorch(t, (file) => { lines.push('first', 'second'); if (!ok) throw new Error('no'); return edited(file); });
    while (lines.length) await handleLine(lines.shift(), r.porch); // the room's input loop (cli.mjs runRoom)
    const users = r.porch.state.transcript.filter((m) => m.speaker === 'User').map((m) => m.text);
    assert.deepEqual(users, ok ? ['first', 'second'] : ['the sea again', 'first', 'second']);
    assert.equal(transcripts(r.cwd).length, ok ? 2 : 1);
  }
});

test('porch: New conversation is refused with its reason when there is nothing to end, while the Porch is busy, or with messages waiting', async (t) => {
  const cwd = roomFolder(t);
  const { first, hub } = await rig(cwd);
  script(first);
  await handleLine('a sprint', first);
  await handleLine('/fresh porch', first);
  assert.match(notes(first).at(-1), /✗ The Porch has no conversation to end yet/);
  const { ctx: porch } = await hub.addRoom(cwd, { context: 'p' });
  const said = [];
  porch.say = (line) => { said.push(line); };
  await handleLine('/porch', porch);
  const why = () => porch.screen.room.boardPolicy.current.startAnew;
  assert.equal(why().disabled, true);
  assert.match(porch.screen.say('/fresh porch'), /have not written/);
  await handleLine('/fresh porch', porch);
  assert.match(notes(porch).at(-1), /✗ .*have not written/);
  assert.ok(!existsSync(join(cwd, 'porch')));

  let during;
  for (const a of porch.room.agents) a.turn = async () => {
    during ??= [porch.screen.say('/fresh porch'), why()];
    await handleLine('/fresh porch', first); // from another board too
    return 'PASS';
  };
  await handleLine('hello', porch);
  assert.match(during[0], /busy/);
  assert.deepEqual([during[1].disabled, /busy/.test(during[1].reason)], [true, true]);
  assert.match(notes(first).at(-1), /✗ .*busy/);
  assert.equal(why().disabled, false);
  porch.input = { pending: 1 };
  assert.match(porch.screen.say('/fresh porch'), /busy/);
  porch.input = { pending: 0 };
  assert.deepEqual(said, []);

  // Idle again: accepted, and from another board it runs on the Porch, which is then shown.
  assert.equal(porch.screen.say('/fresh porch'), undefined);
  await handleLine('/fresh porch', first);
  assert.deepEqual(said, ['/fresh porch', '/fresh porch']);
  assert.equal(lastGoto(first), pageOf(porch));
});

test('porch: with every agent switched off, New conversation is refused with its reason', async (t) => {
  const r = await talkedPorch(t, edited);
  const was = snapshot(r);
  r.porch.state.disabledAgents = ['A', 'B'];
  assert.match(r.porch.screen.say('/fresh porch'), /switched off/);
  await handleLine('/fresh porch', r.porch);
  assert.match(notes(r.porch).at(-1), /✗ .*switched off/);
  assert.equal(readFileSync(r.file, 'utf8'), was.map);
  r.porch.screen.setAgentEnabled('A', true, true);
  assert.equal(r.porch.screen.room.boardPolicy.current.startAnew.disabled, false);
});

// ── Ideas that leave the Porch ──
const QUEUED = '2027-01-01-sea-edges.md';
const IDEA = '- (2027-01-01) "the sea needs an edge"';
const withIdea = (tail) => MAP.replace('## Older\n', `## Older\n${IDEA}${tail}\n`);
const LINK = ` [queued](../discussions/queue/${QUEUED})`;
// A Porch that talked, with a board queued from it and linked in its map.
async function queuedIdea(t, { roomType = 'app', kind = 'brainstorm', sendBack = false, map = withIdea(LINK), update, live = true } = {}) {
  const cwd = roomFolder(t, roomType);
  const r = await rig(cwd, { live });
  await handleLine('/porch', r.first);
  const porch = r.first, file = join(cwd, 'porch/map.md');
  for (const a of porch.room.agents) a.turn = async (p) => {
    porch.sessions.get(a.name).started = true;
    return /starting a new conversation on the Porch/.test(p) ? update(file) : 'PASS';
  };
  await handleLine('the sea again', porch);
  writeFileSync(file, map);
  const body = 'Explore what gives a day an edge. The User said: "the sea needs an edge".';
  mkdirSync(join(cwd, 'discussions/queue'), { recursive: true });
  const queueFile = join(cwd, 'discussions/queue', QUEUED);
  writeFileSync(queueFile, `---\nkind: ${kind}\ntitle: Sea [edges]\nwhy: The User asked\nfrom: porch\nby: A\ndate: 2027-01-01\n${sendBack ? 'send-back: true\n' : ''}---\n\n${body}\n`);
  const start = (opts = {}) => saveQueue(porch, { action: 'start', id: QUEUED, expectedBody: body, ...opts });
  return { ...r, cwd, porch, file, body, queueFile, start, map: () => readFileSync(file, 'utf8'), child: (ref) => r.contexts().find((c) => c.screen.room.active === ref) };
}
const moved = (cwd, ref) => withIdea(` [moved inside to Sea \\[edges\\]](../${ref}/transcripts/${readdirSync(join(cwd, ref, 'transcripts'))[0]})`);

for (const [roomType, kind] of [['app', 'brainstorm'], ['app', 'research'], ['data-analysis', 'analysis']]) {
  test(`porch: a ${kind} board queued from the Porch starts with links both ways and a light briefing (${roomType} room)`, async (t) => {
    const r = await queuedIdea(t, { roomType, kind });
    const [row] = getQueue(r.porch).queuedBoards;
    assert.deepEqual([row.source.status, row.source.title, row.source.kind, row.source.ref], ['available', 'The Porch', 'porch', 'porch']);
    const { boardRef } = await r.start();
    assert.ok(!existsSync(r.queueFile));
    assert.equal(r.map(), moved(r.cwd, boardRef));
    const child = r.child(boardRef);
    await child.running;
    assert.deepEqual([child.screen.room.continuedFrom.title, child.screen.room.continuedFrom.url], ['The Porch', pageOf(r.porch)]);
    assert.match(child.prompts[0], /continues from the room's Porch\. The User's approved opening message governs it\. Only if something in it is unclear, look in \S*\/porch\/map\.md or \S*\/porch\/transcripts\//);
    assert.doesNotMatch(child.prompts[0], /for prior context|latest summary from the source/);
    assert.ok(child.prompts[0].includes(r.body));
    assert.deepEqual(r.porch.screen.room.trail.later.map((e) => e.ref), [boardRef]);
  });
}

test('porch: a workbench queued from the Porch gets the same light briefing for its worker, and the map its link', async (t) => {
  const r = await queuedIdea(t, { kind: 'workbench' });
  const git = (...args) => execFileSync('git', ['-C', r.cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'start');
  t.after(() => rmSync(`${r.cwd}.workers`, { recursive: true, force: true }));
  const asked = new Promise((ok) => {
    const addRoom = r.hub.addRoom;
    r.hub.addRoom = async (...args) => {
      const made = await addRoom(...args);
      const make = made.ctx.makeWorker;
      made.ctx.worker.turn = async (p) => { ok(p); return 'done\nDocs: none needed, because test.'; };
      if (make) made.ctx.makeWorker = (...a) => Object.assign(make(...a), { turn: made.ctx.worker.turn });
      return made;
    };
  });
  const { boardRef } = await r.start();
  assert.equal(r.map(), moved(r.cwd, boardRef));
  assert.match(await asked, /This workbench continues from the room's Porch\. The User's approved worker instruction governs it\. Only if/);
  for (let i = 0; i < 300 && (r.child(boardRef).screen.working || r.child(boardRef).screen.room.busyWorkers.length); i++) await new Promise((ok) => setTimeout(ok, 10));
});

test('porch: Continued from keeps naming the Porch after the board is converted, closed and archived, and however the Porch is opened', async (t) => {
  const r = await queuedIdea(t);
  const { boardRef } = await r.start();
  const child = r.child(boardRef), name = boardRef.split('/')[1];
  await child.running;
  await handleLine(`/convert ${boardRef}`, child);
  assert.deepEqual([child.screen.room.active, child.screen.room.continuedFrom.kind], [`discussions/${name}`, 'porch']);
  child.closingAgent = () => ({ name: 'W', turn: async () => 'Closed (pending-instructions.md: none).' });
  await handleLine('/close', child);
  await handleLine(`/move ${name} archive`, r.porch);
  assert.ok(existsSync(join(r.cwd, 'discussions/archive', name, '.continued-from')));
  await handleLine(`/peek archive/${name}`, r.porch);
  assert.deepEqual(r.porch.screen.peek.trail.earlier.map((e) => [e.title, e.kind, e.status]), [['The Porch', 'porch', 'available']]);
  for (const ref of ['porch', 'porch/', ' porch ']) assert.equal(resolveSourceBoard(r.cwd, ref).status, 'found');
  // Before the Porch's first message there is no folder yet: it still resolves, and links to its page.
  const bare = await rig(roomFolder(t));
  await handleLine('/porch', bare.first);
  await saveQueue(bare.first, { action: 'add', kind: 'brainstorm', title: 'X', from: 'porch', body: 'hello' });
  assert.deepEqual(getQueue(bare.first).queuedBoards.map((b) => [b.source.title, b.source.url]), [['The Porch', pageOf(bare.first)]]);
});

test('porch: dropping its queued board removes the link and keeps the idea; with no such link the map is left alone', async (t) => {
  for (const [before, after] of [[withIdea(LINK), withIdea('')], [withIdea(` —${LINK}`), withIdea('')], [withIdea(''), withIdea('')],
    [withIdea(' [queued](../discussions/queue/other.md)'), withIdea(' [queued](../discussions/queue/other.md)')]]) {
    const r = await queuedIdea(t, { map: before });
    await saveQueue(r.porch, { action: 'drop', id: QUEUED });
    assert.equal(r.map(), after);
  }
  const r = await queuedIdea(t, { map: withIdea(' [queued](../discussions/queue/other.md)') });
  await r.start();
  assert.equal(r.map(), withIdea(' [queued](../discussions/queue/other.md)'));
});

test('porch: a map that cannot be written stops neither a start nor a drop, and says so', async (t) => {
  for (const drop of [false, true]) {
    const r = await queuedIdea(t);
    chmodSync(r.file, 0o400);
    if (drop) await saveQueue(r.porch, { action: 'drop', id: QUEUED });
    else assert.ok((await r.start()).boardRef);
    assert.ok(!existsSync(r.queueFile));
    assert.equal(r.map(), withIdea(LINK));
    for (const c of r.contexts()) assert.match(notes(c).join('\n'), /✗ The Porch's map couldn't be updated \(.*EACCES/);
    assert.match(texts(r.porch).at(-1), /map couldn't be updated/, 'kept in the Porch’s chat');
  }
});

for (const drop of [false, true]) for (const ok of [true, false]) {
  test(`porch: a queued board ${drop ? 'dropped' : 'started'} during a map update that ${ok ? 'succeeds' : 'fails'} keeps its map edit`, async (t) => {
    let r, ref = null;
    const act = async () => { if (drop) await saveQueue(r.porch, { action: 'drop', id: QUEUED }); else ref = (await r.start()).boardRef; };
    r = await queuedIdea(t, { update: async (file) => {
      const read = readFileSync(file, 'utf8'); // what the agent read before the start or drop…
      await act();
      assert.equal(readFileSync(file, 'utf8'), read, 'the agent’s file is not changed under it');
      writeFileSync(file, read.replace('## Sparks\n', '## Sparks\n- new\n')); // …and writes back after it
      if (!ok) throw new Error('out of quota');
      return 'Added one.';
    } });
    await handleLine('/fresh porch', r.porch);
    const expected = drop ? withIdea('') : moved(r.cwd, ref);
    assert.equal(r.map(), ok ? expected.replace('## Sparks\n', '## Sparks\n- new\n') : expected);
    assert.equal(r.porch.state.transcript.some((m) => m.speaker === 'User'), !ok);
  });
}

test('porch: a start during a map update that Restart cuts off survives the undo, whether the start came before or after the Restart', async (t) => {
  for (const before of [true, false]) {
    let r, ref, reached;
    const cut = new Promise((ok) => { reached = ok; });
    r = await queuedIdea(t, { update: async (file) => {
      if (before) ref = (await r.start()).boardRef;
      writeFileSync(file, 'half an upd');
      reached();
      return new Promise(() => {});
    } });
    handleLine('/fresh porch', r.porch);
    await cut;
    const next = await rig(r.cwd, { live: true });
    if (!before) ref = (await saveQueue(next.first, { action: 'start', id: QUEUED, expectedBody: r.body })).boardRef; // the Porch isn't open yet
    await handleLine('/porch', next.first);
    assert.equal(r.map(), moved(r.cwd, ref));
  }
});

test('porch: a retry after Restart finds the board accepted and never links it twice', async (t) => {
  const r = await queuedIdea(t);
  const text = readFileSync(r.queueFile, 'utf8');
  const { boardRef } = await r.start();
  const once = r.map();
  const { queueStateFile } = await import('../src/ui.mjs');
  for (const map of [once, withIdea(LINK)]) { // crashed after the map edit, or just before it
    writeFileSync(r.queueFile, text);
    writeFileSync(r.file, map);
    writeFileSync(queueStateFile(r.porch), JSON.stringify({ version: 1, order: [], pending: { [QUEUED]: { boardRef, kind: 'brainstorm', at: '', status: 'accepted' } } }));
    const next = await rig(r.cwd, { live: true });
    const res = await saveQueue(next.first, { action: 'start', id: QUEUED, expectedBody: r.body });
    assert.deepEqual([res.alreadyAccepted, res.boardRef], [true, boardRef]);
    assert.equal(r.map(), once);
  }
});

test('porch: an edit made during an ordinary round is repeated when the round ends, in case an agent wrote the map meanwhile', async (t) => {
  const r = await queuedIdea(t, { map: MAP });
  let ref;
  r.porch.room.agents[0].turn = async () => {
    ref ??= (await r.start()).boardRef; // started before the agent got to the map
    writeFileSync(r.file, withIdea(LINK));
    return 'PASS';
  };
  await handleLine('let’s brainstorm that', r.porch);
  assert.equal(r.map(), moved(r.cwd, ref));
});

test('porch: it takes no results back: a direct Start and a User-scheduled one launch with send-back: true and create no return', async (t) => {
  for (const kind of ['brainstorm', 'research']) {
    const direct = await queuedIdea(t, { kind, sendBack: true });
    const { boardRef } = await direct.start({ sendBack: true });
    assert.ok(boardRef);
    assert.deepEqual(readBoardReturns(direct.cwd), []);
    assert.deepEqual(direct.porch.screen.room.waitingReturns, []);
  }
  for (const asked of [true, false]) { // approved with the file's flag, or without it: the same start
    const r = await queuedIdea(t, { sendBack: true });
    saveSchedule(r.porch, { action: 'scheduleQueue', queueId: QUEUED, startAt: '2026-12-31T10:00:00.000Z',
      approved: { kind: 'brainstorm', from: 'porch', body: r.body, sendBack: asked, researchKind: { deep: false, theoretical: false } } });
    assert.equal(getQueue(r.porch).queuedBoards[0].schedule.state, 'scheduled');
    r.porch.testPrompt = async () => ({ outcome: 'ok' });
    r.porch.usage.checkQuotaFloor = () => ({ ok: true });
    const launched = await checkSchedule(r.porch, new Date());
    await Promise.all(launched.map((x) => x?.promise ?? x));
    const [entry] = getSchedule(r.porch).queued;
    assert.deepEqual([entry.state, entry.reason], ['done', null]);
    assert.equal(r.map(), moved(r.cwd, entry.lastRun.board));
    assert.deepEqual(readBoardReturns(r.cwd), []);
  }
});

test('porch: agents can never book a start from it, even with Agents may start boards on', async (t) => {
  const r = await queuedIdea(t);
  saveSchedule(r.porch, { action: 'agentsMayStartBoards', enabled: true });
  const approved = { kind: 'brainstorm', from: 'porch', body: r.body, researchKind: { deep: false, theoretical: false } };
  const result = { outcome: 'agreed', text: `**Agreed**\n- go\n\nSchedule: discussions/queue/${QUEUED} at now` };
  const snapshot = { lineKey: `${QUEUED}@now`, queueId: QUEUED, approved };
  const outcome = applyDelegatedSchedule(r.porch, { result, snapshot, participants: ['A', 'B'] });
  assert.deepEqual([outcome.scheduled, outcome.reason], [false, 'not a discussion board']);
  assert.equal(readBoardStarts(r.porch), null);
  assert.deepEqual(getSchedule(r.porch).queued, []);
});
