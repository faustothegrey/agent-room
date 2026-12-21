import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_CHROME_LAUNCHER, CLAUDE_CHROME_TOOL, CLAUDE_MCP_CONFIG, claudeTitle, permissionReport, readPermissionConfig, createAgyAgent, createClaudeAgent, createCodexAgent, createHermesAgent, parseAgyOutput, parseClaudeStream, parseHermesOutput, prepareHermesConfig, prepareHermesHome, findLeftovers, parseCodexEvents, probeProcess, recordProgram, run } from '../src/agents.mjs';
import { validateSettings } from '../src/ui.mjs';

// A fake runner that records each call and returns scripted stdout.
function fakeRunner(outputs) {
  const calls = [];
  const runner = async (command, args, opts) => {
    calls.push({ command, args, input: opts.input });
    return outputs[calls.length - 1];
  };
  return { calls, runner };
}

test('claude: first turn creates the session, later turns resume it, writes anywhere and has Bash', async () => {
  const { calls, runner } = fakeRunner([
    JSON.stringify({ result: 'hi', is_error: false }),
    JSON.stringify({ result: 'again', is_error: false }),
  ]);
  const agent = createClaudeAgent({ name: 'A', runner });
  assert.equal(await agent.turn('p1'), 'hi');
  assert.equal(await agent.turn('p2'), 'again');
  const id = calls[0].args[calls[0].args.indexOf('--session-id') + 1];
  assert.ok(id);
  assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], id);
  for (const c of calls) {
    assert.deepEqual(c.args.slice(-12), ['--tools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Task', 'Skill', 'ToolSearch', 'Bash']);
    assert.ok(!c.args.includes('--permission-mode'));
    const i = c.args.indexOf('--allowedTools');
    const allowed = c.args.slice(i + 1, c.args.indexOf('--tools'));
    assert.deepEqual(allowed.slice(0, 10), ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'WebSearch', 'WebFetch', 'Task', 'Skill', 'ToolSearch']);
    // Writes and Bash are pre-approved (owner's call).
    assert.ok(allowed.includes('Bash'));
    assert.ok(allowed.includes(CLAUDE_CHROME_TOOL));
    assert.ok(!allowed.some((t) => t.startsWith('mcp__claude-in-chrome')));
    assert.ok(!c.args.includes('--chrome'));
    assert.ok(c.args.includes('--strict-mcp-config'));
    const mcpIdx = c.args.indexOf('--mcp-config');
    assert.ok(mcpIdx >= 0);
    assert.equal(c.args[mcpIdx + 1], CLAUDE_MCP_CONFIG);
    const mcpCfg = JSON.parse(c.args[mcpIdx + 1]);
    assert.equal(mcpCfg.mcpServers?.agent_chrome?.command, AGENT_CHROME_LAUNCHER);
    assert.equal(mcpCfg.mcpServers?.agent_chrome?.env?.AGENT_ROOM_CHROME, '1');
  }
  assert.equal(calls[0].input, 'p1');
});

test('claude: an error result throws and does not mark the session started', async () => {
  const { calls, runner } = fakeRunner([
    JSON.stringify({ result: 'boom', is_error: true }),
    JSON.stringify({ result: 'ok', is_error: false }),
  ]);
  const agent = createClaudeAgent({ name: 'A', runner });
  await assert.rejects(agent.turn('p1'), /boom/);
  await agent.turn('p2');
  assert.ok(calls[1].args.includes('--session-id'));
});

test('claude: a session that a turn left behind ("already in use") is resumed, keeping its work', async () => {
  const calls = [];
  const session = { id: 'dbf385e1-cf7b-44eb-82b1-e2e868fcc74d' };
  const runner = async (command, args) => {
    calls.push(args);
    if (args.includes('--session-id')) throw new Error(`claude exited with code 1: Error: Session ID ${session.id} is already in use.`);
    return JSON.stringify({ result: 'resumed', is_error: false });
  };
  const agent = createClaudeAgent({ name: 'W', runner, session });
  assert.equal(await agent.turn('p1'), 'resumed');
  assert.equal(calls[0][calls[0].indexOf('--session-id') + 1], session.id);
  assert.equal(calls[1][calls[1].indexOf('--resume') + 1], session.id);
  assert.equal(session.started, true);
  // Any other failure, or one on a started session, is not retried.
  const other = createClaudeAgent({ name: 'X', runner: async () => { throw new Error('claude exited with code 1: boom'); } });
  await assert.rejects(other.turn('p'), /boom/);
  let n = 0;
  const started = createClaudeAgent({ name: 'Y', session: { id: 's', started: true }, runner: async () => { n++; throw new Error('Session ID s is already in use.'); } });
  await assert.rejects(started.turn('p'), /already in use/);
  assert.equal(n, 1);
});

test('codex: resumes the thread it was given and runs without a sandbox every call', async () => {
  const first = [
    '{"type":"thread.started","thread_id":"t-1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
  ].join('\n');
  const second = '{"type":"item.completed","item":{"type":"agent_message","text":"42"}}';
  const { calls, runner } = fakeRunner([first, second]);
  const agent = createCodexAgent({ name: 'B', runner });
  assert.equal(await agent.turn('p1'), 'ok');
  assert.equal(await agent.turn('p2'), '42');
  assert.deepEqual(calls[0].args.slice(0, 1), ['exec']);
  assert.deepEqual(calls[1].args.slice(0, 2), ['exec', 'resume']);
  assert.ok(calls[1].args.includes('t-1'));
  for (const c of calls) {
    assert.ok(c.args.includes('sandbox_mode="danger-full-access"'));
    assert.ok(c.args.includes('web_search="live"'));
  }
});

test('codex: disables apps, computer_use, browser_use, and cua_repl/node_repl and enables agent_chrome on fresh and resumed launches', async () => {
  const first = '{"type":"thread.started","thread_id":"t-override"}\n{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}';
  const second = '{"type":"item.completed","item":{"type":"agent_message","text":"ok2"}}';
  const calls = [];
  const runner = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return calls.length === 1 ? first : second;
  };
  const agent = createCodexAgent({ name: 'B', runner });
  await agent.turn('fresh');
  await agent.turn('resumed');
  assert.deepEqual(calls[0].args.slice(0, 1), ['exec']);
  assert.deepEqual(calls[1].args.slice(0, 2), ['exec', 'resume']);
  const expected = [
    'features.apps=false',
    'features.computer_use=false',
    'features.browser_use=false',
    'features.browser_use_external=false',
    'mcp_servers.cua_repl={command="/usr/bin/true", enabled=false}',
    'mcp_servers.node_repl={command="/usr/bin/true", enabled=false}',
    `mcp_servers.agent_chrome.command=${JSON.stringify(AGENT_CHROME_LAUNCHER)}`,
    'mcp_servers.agent_chrome.startup_timeout_sec=60',
    'mcp_servers.agent_chrome.env_vars=["AGENT_ROOM_CHROME"]',
  ];
  for (const c of calls) {
    assert.equal(c.opts.env?.AGENT_ROOM_CHROME, '1');
    assert.equal(c.opts.env?.CODEX_HOME, process.env.CODEX_HOME);
    const overrides = [];
    for (let i = 0; i < c.args.length - 1; i++) {
      if (c.args[i] === '-c') overrides.push(c.args[i + 1]);
    }
    for (const flag of expected) {
      assert.ok(overrides.includes(flag), `missing -c ${flag} in ${JSON.stringify(c.args)}`);
    }
  }
});

test('agy: passes AGENT_ROOM_CHROME=1 in env on fresh and resumed launches', async () => {
  const calls = [];
  const runner = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return JSON.stringify({ status: 'SUCCESS', conversation_id: 'conv-1', response: 'ok' });
  };
  const agent = createAgyAgent({ name: 'Agy', runner });
  await agent.turn('first');
  await agent.turn('second');
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].args.includes('--conversation'));
  assert.ok(calls[1].args.includes('--conversation'));
  for (const c of calls) {
    assert.equal(c.opts.env?.AGENT_ROOM_CHROME, '1');
  }
});

test('agent-chrome-mcp launcher: exits 0 when AGENT_ROOM_CHROME is unset, and refuses a port held by another process', async () => {
  const execLauncher = (env) => new Promise((resolve) => {
    execFile(AGENT_CHROME_LAUNCHER, [], { env, timeout: 10_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
  // Unset AGENT_ROOM_CHROME -> exits 0 immediately without starting Chrome.
  const unsetEnv = { ...process.env };
  delete unsetEnv.AGENT_ROOM_CHROME;
  const skipped = await execLauncher(unsetEnv);
  assert.equal(skipped.code, 0);

  // Port 9339 held by another process (not Google Chrome with this HOME's chrome-profile) -> refuses with clear error.
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-chrome-test-home-'));
  let server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ Browser: 'Fake/1.0' }));
  });
  let listening = false;
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(9339, '127.0.0.1', () => { listening = true; resolve(); });
    }).catch((err) => {
      if (err?.code !== 'EADDRINUSE') throw err;
      server = null;
    });
    const refused = await execLauncher({ ...process.env, HOME: fakeHome, AGENT_ROOM_CHROME: '1' });
    assert.notEqual(refused.code, 0, 'launcher must refuse to connect to another process on port 9339');
    assert.match(refused.stderr, /port 9339.*refusing to connect/i);
  } finally {
    if (listening && server) {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    }
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('agent-chrome-mcp launcher: gives up within its wall-clock deadline when the port never answers', async () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'agent-chrome-stubs-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-chrome-home-'));
  const callLog = join(stubDir, 'curl-calls.txt');
  try {
    const writeStub = (name, body) => {
      const p = join(stubDir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    };
    writeStub('lsof', 'exit 1');
    writeStub('open', 'exit 0');
    writeStub('curl', `echo call >> ${JSON.stringify(callLog)}; sleep 0.4; exit 7`);
    const res = await new Promise((resolve) => {
      execFile(AGENT_CHROME_LAUNCHER, [], {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          AGENT_ROOM_CHROME: '1',
          AGENT_ROOM_CHROME_WAIT_SECONDS: '1',
        },
        timeout: 15_000,
      }, (err, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
      });
    });
    const calls = readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean).length;
    assert.notEqual(res.code, 0);
    assert.match(res.stderr, /timed out after 1s/i);
    // Wall-clock deadline stops after a few slow curl attempts (1 pre-check + 1-3 wait attempts),
    // never looping for 40 fixed sleep iterations.
    assert.ok(calls >= 2 && calls <= 5, `expected 2..5 curl attempts within 1s wall-clock deadline, got ${calls}`);
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('agent-chrome-mcp launcher: launches Google Chrome headless with the agents profile and port', async () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'agent-chrome-stubs-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-chrome-home-'));
  const openLog = join(stubDir, 'open-args.txt');
  try {
    const writeStub = (name, body) => {
      const p = join(stubDir, name);
      writeFileSync(p, `#!/bin/sh\n${body}\n`);
      chmodSync(p, 0o755);
    };
    // Always-failing lsof and curl are symlinks to /usr/bin/false: only `open` needs a new script.
    symlinkSync('/usr/bin/false', join(stubDir, 'lsof'));
    symlinkSync('/usr/bin/false', join(stubDir, 'curl'));
    writeStub('open', `for a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(openLog)}; done; exit 0`);
    await new Promise((resolve) => {
      execFile(AGENT_CHROME_LAUNCHER, [], {
        env: {
          ...process.env,
          HOME: fakeHome,
          PATH: `${stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          AGENT_ROOM_CHROME: '1',
          AGENT_ROOM_CHROME_WAIT_SECONDS: '0',
        },
        timeout: 10_000,
      }, () => resolve());
    });
    const args = readFileSync(openLog, 'utf8').split('\n').filter(Boolean);
    assert.deepEqual(args.slice(0, 3), ['-gna', 'Google Chrome', '--args']);
    const chromeArgs = args.slice(3);
    assert.ok(chromeArgs.includes('--headless'), `expected --headless in ${JSON.stringify(chromeArgs)}`);
    assert.ok(chromeArgs.includes(`--user-data-dir=${join(fakeHome, '.local/share/agent-room/chrome-profile')}`));
    assert.ok(chromeArgs.includes('--remote-debugging-port=9339'));
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

const runLauncherQuit = (env) => new Promise((resolve) => {
  execFile(AGENT_CHROME_LAUNCHER, ['--quit'], { env, timeout: 15_000 }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
  });
});

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('agent-chrome-mcp --quit: reports no listener and exits 0, and refuses to signal a non-Chrome listener on port 9339', async () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'agent-chrome-stubs-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-chrome-home-'));
  const bystander = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    const env = { ...process.env, HOME: fakeHome, PATH: `${stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };
    delete env.AGENT_ROOM_CHROME;

    // Nothing listens on port 9339 (lsof finds nothing).
    symlinkSync('/usr/bin/false', join(stubDir, 'lsof'));
    const idle = await runLauncherQuit(env);
    assert.equal(idle.code, 0);
    assert.match(idle.stdout, /nothing is listening on port 9339/);

    // Port 9339 held by a process that is not agents' Chrome (a `sleep`, as the real ps reports it).
    rmSync(join(stubDir, 'lsof'));
    writeFileSync(join(stubDir, 'lsof'), `#!/bin/sh\necho ${bystander.pid}\n`);
    chmodSync(join(stubDir, 'lsof'), 0o755);
    const refused = await runLauncherQuit(env);
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /port 9339 is held by another process.*not stopping it/);
    assert.ok(isAlive(bystander.pid), '--quit must not signal a process that is not agents\' Chrome');
  } finally {
    bystander.kill();
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('agent-chrome-mcp --quit: stops only a listener whose executable is Google Chrome with the exact agents profile and whose pid that profile\'s SingletonLock names', async () => {
  const stubDir = mkdtempSync(join(tmpdir(), 'agent-chrome-stubs-'));
  const fakeHome = mkdtempSync(join(tmpdir(), 'agent-chrome-home-'));
  const target = spawn('sleep', ['30'], { stdio: 'ignore' });
  const exited = new Promise((resolve) => target.once('exit', (code, signal) => resolve(signal)));
  try {
    const exe = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const profile = join(fakeHome, '.local/share/agent-room/chrome-profile');
    // One script serves as both lsof (the stand-in's pid listens on 9339) and ps (it reports the
    // stand-in as Google Chrome, with the profile chosen by PS_PROFILE).
    const stub = join(stubDir, 'stub');
    writeFileSync(stub, [
      '#!/bin/sh',
      `case "$(basename "$0")" in lsof) echo ${target.pid}; exit 0 ;; esac`,
      `case "$*" in *comm=*) echo ${JSON.stringify(exe)} ;; *) echo ${JSON.stringify(exe)} "--user-data-dir=$PS_PROFILE" --remote-debugging-port=9339 ;; esac`,
      '',
    ].join('\n'));
    chmodSync(stub, 0o755);
    symlinkSync(stub, join(stubDir, 'lsof'));
    symlinkSync(stub, join(stubDir, 'ps'));
    const env = { ...process.env, HOME: fakeHome, PATH: `${stubDir}:${process.env.PATH ?? '/usr/bin:/bin'}` };
    delete env.AGENT_ROOM_CHROME;

    // Chrome, but with a profile whose path only starts with the agents' profile: refused.
    const prefix = await runLauncherQuit({ ...env, PS_PROFILE: `${profile}-other` });
    assert.notEqual(prefix.code, 0);
    assert.ok(isAlive(target.pid));

    // Chrome with the exact profile on its command line, but ownership of the profile is not
    // corroborated by its SingletonLock ("<hostname>-<pid>"): missing, or naming another pid.
    const noLock = await runLauncherQuit({ ...env, PS_PROFILE: profile });
    assert.notEqual(noLock.code, 0);
    assert.match(noLock.stderr, /not confirmed to own .*SingletonLock is missing.*not stopping it/);
    assert.ok(isAlive(target.pid));
    mkdirSync(profile, { recursive: true });
    const lock = join(profile, 'SingletonLock');
    for (const other of [`host-${target.pid + 1}`, `host-1${target.pid}`, `host-${target.pid}0`]) {
      rmSync(lock, { force: true });
      symlinkSync(other, lock);
      const wrongLock = await runLauncherQuit({ ...env, PS_PROFILE: profile });
      assert.notEqual(wrongLock.code, 0, `lock ${other} must not confirm pid ${target.pid}`);
      assert.match(wrongLock.stderr, new RegExp(`SingletonLock is ${other}, not <hostname>-${target.pid}; not stopping it`));
      assert.ok(isAlive(target.pid));
    }
    rmSync(lock, { force: true });
    symlinkSync(`host-${target.pid}`, lock);

    const stopped = await runLauncherQuit({ ...env, PS_PROFILE: profile });
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stdout, new RegExp(`stopped agents' Chrome \\(pid ${target.pid}\\) on port 9339`));
    assert.equal(await exited, 'SIGTERM');
  } finally {
    target.kill();
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('codex events: last agent_message wins, noise lines are ignored, turn.failed throws', () => {
  const out = [
    'not json',
    '{"type":"item.completed","item":{"type":"error","message":"deprecated flag"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"final"}}',
  ].join('\n');
  assert.equal(parseCodexEvents(out).text, 'final');
  assert.throws(() => parseCodexEvents('{"type":"turn.failed","error":{"message":"quota"}}'), /quota/);
});

test('a recreated agent on the same session object resumes instead of starting over', async () => {
  const session = {};
  const c = fakeRunner([JSON.stringify({ result: 'hi' }), JSON.stringify({ result: 'again' })]);
  await createClaudeAgent({ name: 'A', runner: c.runner, session }).turn('p1');
  await createClaudeAgent({ name: 'A', runner: c.runner, session }).turn('p2');
  assert.equal(c.calls[1].args[c.calls[1].args.indexOf('--resume') + 1], session.id);

  const codexSession = {};
  const x = fakeRunner(['{"type":"thread.started","thread_id":"t-9"}', '']);
  await createCodexAgent({ name: 'B', runner: x.runner, session: codexSession }).turn('p1');
  await createCodexAgent({ name: 'B', runner: x.runner, session: codexSession }).turn('p2');
  assert.deepEqual(x.calls[1].args.slice(0, 2), ['exec', 'resume']);
  assert.ok(x.calls[1].args.includes('t-9'));
});

test('the rulebook goes in as system-level instructions on every turn, for both providers', async () => {
  const rules = 'Rule one.\nSay "PASS" when done.';
  const c = fakeRunner([JSON.stringify({ result: 'a' }), JSON.stringify({ result: 'b' })]);
  const claude = createClaudeAgent({ name: 'A', runner: c.runner, instructions: rules });
  await claude.turn('p1');
  await claude.turn('p2');
  for (const call of c.calls) {
    assert.equal(call.args[call.args.indexOf('--append-system-prompt') + 1], rules);
    assert.deepEqual(call.args.slice(-12), ['--tools', 'Read', 'Grep', 'Glob', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Task', 'Skill', 'ToolSearch', 'Bash']);
  }

  const x = fakeRunner(['{"type":"thread.started","thread_id":"t-1"}', '']);
  const codex = createCodexAgent({ name: 'B', runner: x.runner, instructions: rules });
  await codex.turn('p1');
  await codex.turn('p2');
  for (const call of x.calls) {
    assert.ok(call.args.includes('developer_instructions="Rule one.\\nSay \\"PASS\\" when done."'));
  }
});

test('each turn reports its usage: claude from its JSON result, codex from turn.completed', async () => {
  const c = fakeRunner([JSON.stringify({
    result: 'hi', total_cost_usd: 0.02,
    usage: { input_tokens: 2, cache_creation_input_tokens: 2499, cache_read_input_tokens: 1670, output_tokens: 5 },
  })]);
  const claude = createClaudeAgent({ name: 'A', runner: c.runner });
  await claude.turn('p');
  assert.deepEqual(claude.lastUsage, { input: 4171, cached: 1670, output: 5, cost: 0.02 });

  const x = fakeRunner([[
    '{"type":"thread.started","thread_id":"t-1"}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}',
    '{"type":"turn.completed","usage":{"input_tokens":15973,"cached_input_tokens":7168,"output_tokens":5,"reasoning_output_tokens":0}}',
  ].join('\n'), '{"type":"item.completed","item":{"type":"agent_message","text":"again"}}']);
  const codex = createCodexAgent({ name: 'B', runner: x.runner });
  await codex.turn('p1');
  assert.deepEqual(codex.lastUsage, { input: 15973, cached: 7168, output: 5 });
  await codex.turn('p2'); // no turn.completed this time: no stale usage from the previous turn
  assert.equal(codex.lastUsage, null);
});

// Lines as claude -p --output-format stream-json --verbose printed them (2.1.318, 2026-11-27), trimmed.
const STREAM = [
  '{"type":"system","subtype":"init","session_id":"s"}',
  '{"type":"assistant","message":{"content":[{"type":"text","text":"OK"}]}}',
  '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795780200,"rateLimitType":"five_hour","unifiedWindows":{"five_hour":{"utilization":0.05,"resetsAt":1795780200,"status":"allowed"},"seven_day":{"utilization":0.31,"resetsAt":1796194800,"status":"allowed"}}}}',
  '{"type":"result","subtype":"success","is_error":false,"result":"OK","total_cost_usd":0.01,"usage":{"input_tokens":2,"output_tokens":4}}',
].join('\n');

test('parseClaudeStream: the result event, and the rate-limit windows scaled from 0-1 to percent', () => {
  const { result, quota } = parseClaudeStream(STREAM, 1795770000000);
  assert.equal(result.result, 'OK');
  assert.deepEqual(quota, { received_at: 1795770000000, five_hour: { used_percent: 5, resets_at: 1795780200 }, seven_day: { used_percent: 31, resets_at: 1796194800 } });
  // A lone JSON object (the json format) is read as the result; no event, no reading.
  assert.deepEqual(parseClaudeStream(JSON.stringify({ result: 'hi', is_error: false })), { result: { result: 'hi', is_error: false }, quota: null });
  // A window without a utilization is left out; one with neither gives no reading.
  const partial = STREAM.replace('"utilization":0.31,', '');
  assert.deepEqual(Object.keys(parseClaudeStream(partial).quota), ['received_at', 'five_hour']);
  assert.equal(parseClaudeStream(partial.replace('"utilization":0.05,', '')).quota, null);
  assert.throws(() => parseClaudeStream('{"type":"system"}\nnot json'), /no result/);
});

test('claude turns run with stream-json and carry the turn quota reading out', async () => {
  const { calls, runner } = fakeRunner([STREAM, JSON.stringify({ result: 'no events', is_error: false })]);
  const agent = createClaudeAgent({ name: 'A', runner });
  assert.equal(await agent.turn('p'), 'OK');
  assert.deepEqual(calls[0].args.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.equal(agent.lastQuota.five_hour.used_percent, 5);
  assert.deepEqual(agent.lastUsage, { input: 2, cached: 0, output: 4, cost: 0.01 });
  await agent.turn('p2');
  assert.equal(agent.lastQuota, null); // no stale reading from the previous turn
  const title = fakeRunner([STREAM]);
  await claudeTitle('x', { runner: title.runner });
  assert.ok(title.calls[0].args.includes('stream-json'));
});

test('claude worker: Bash is available and pre-approved', async () => {
  const { calls, runner } = fakeRunner([JSON.stringify({ result: 'done', is_error: false })]);
  const agent = createClaudeAgent({ name: 'W', runner });
  assert.equal(await agent.turn('fix it'), 'done');
  const { args } = calls[0];
  assert.equal(args.at(-1), 'Bash');
  const allowed = args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--tools'));
  assert.ok(allowed.includes('Bash'));
});

test('claudeTitle: one claude call with no tools and no saved session; the first line, unquoted', async () => {
  const { calls, runner } = fakeRunner([JSON.stringify({ result: '"Pendulum lessons."\nextra', is_error: false })]);
  const { title } = await claudeTitle('plan the pendulum lessons', { runner });
  assert.equal(title, 'Pendulum lessons');
  assert.deepEqual(calls[0].args.slice(-2), ['--tools', '']);
  assert.ok(calls[0].args.includes('--no-session-persistence'));
  assert.ok(!calls[0].args.includes('--allowedTools'));
  assert.match(calls[0].input, /plan the pendulum lessons/);
  await assert.rejects(claudeTitle('x', { runner: async () => JSON.stringify({ result: '  ', is_error: false }) }), /empty title/);
  await assert.rejects(claudeTitle('x', { runner: async () => JSON.stringify({ result: 'no', is_error: true }) }), /claude: no/);
});

test('selected models are passed to the provider on initial and resumed turns', async () => {
  for (const [create, model, flag, outputs] of [
    [createClaudeAgent, 'opus', '--model', ['{"result":"hi"}', '{"result":"again"}']],
    [createCodexAgent, 'gpt-6.1-sol', '-m', ['{"type":"thread.started","thread_id":"t"}', '']],
  ]) {
    const { calls, runner } = fakeRunner(outputs);
    const agent = create({ name: 'A', model, runner });
    await agent.turn('first'); await agent.turn('second');
    for (const call of calls) assert.equal(call.args[call.args.indexOf(flag) + 1], model);
  }
});

test('a working directory given as a function is read at each turn (the worker\'s worktree)', async () => {
  const seen = [];
  const runner = async (command, args, opts) => { seen.push(opts.cwd); return command === 'claude' ? JSON.stringify({ result: 'ok', session_id: 's' }) : ''; };
  let dir = '/one';
  const claude = createClaudeAgent({ name: 'W', runner, cwd: () => dir });
  const codex = createCodexAgent({ name: 'X', runner, cwd: () => dir });
  await claude.turn('a');
  dir = '/two';
  await claude.turn('b');
  await codex.turn('c');
  assert.deepEqual(seen, ['/one', '/two', '/two']);
  const fixed = createClaudeAgent({ name: 'A', runner, cwd: '/room' });
  await fixed.turn('d');
  assert.equal(seen.at(-1), '/room');
});

// The record of programs, for leftovers after a crash or a Restart.
test('a recorded program: written at spawn with its start, removed when its process group ends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'programs-'));
  const procs = new Set();
  const turn = run('sh', ['-c', 'sleep 0.3; echo done'], { procs, record: { agent: 'A', room: '/room', dir } });
  const [proc] = procs;
  const entry = JSON.parse(readFileSync(join(dir, `${proc.pid}.json`), 'utf8'));
  assert.deepEqual({ ...entry, started: typeof entry.started, server: { ...entry.server, started: typeof entry.server.started } },
    { pid: proc.pid, started: 'string', provider: 'sh', agent: 'A', room: '/room', server: { pid: process.pid, started: 'string' } });
  assert.ok(Math.abs(Date.parse(entry.started) - Date.now()) < 5000);
  // The server's start is this process's, as ps reports it.
  assert.ok(Math.abs(Date.parse(entry.server.started) - (await probeProcess(process.pid)).startedAt) <= 5000);
  assert.equal(await turn, 'done\n');
  assert.deepEqual(readdirSync(dir), []);
  // Without `record` nothing is written.
  await run('true', [], { record: undefined });
});

test('run: a program that exits 0 without reading its input rejects; a non-zero exit is reported as before', async () => {
  // Larger than any pipe buffer, so the write can't simply land in it.
  const input = 'x'.repeat(8 * 1024 * 1024);
  await assert.rejects(run('true', [], { input }), /true could not send the complete prompt/);
  await assert.rejects(run('sh', ['-c', 'exit 3'], { input }), /sh exited with code 3/);
});

test('run: with empty input, an error from stdin never fails a successful exit', async () => {
  const procs = new Set();
  const turn = run('true', [], { procs });
  const [proc] = procs;
  proc.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  assert.equal(await turn, '');
});

test('leftovers: not in this server\'s procs and group alive, with the same start; reused PIDs and gone groups dropped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'programs-'));
  const now = Date.now();
  const at = (ms) => new Date(ms).toISOString();
  const entry = (pid, started) => recordProgram({ pid, started: at(started), provider: 'claude', agent: 'A', room: '/r' }, dir);
  entry(101, now); entry(102, now); entry(103, now - 3600_000); entry(104, now); entry(105, now); entry(106, now);
  writeFileSync(join(dir, '107.json'), '{"pid": 1'); // cut short by a crash
  const probes = {
    101: { group: true, leader: true, startedAt: now - 1000 }, // ours, left over
    102: { group: true, leader: true, startedAt: now }, // ours, still running in this server
    103: { group: true, leader: true, startedAt: now - 60_000 }, // the number was reused by another program
    104: { group: true, leader: false, startedAt: null }, // leader gone, group alive: unverified
    105: { group: false, leader: false, startedAt: null }, // gone
    106: { group: false, leader: true, startedAt: now }, // a lone process with that number, not our group
  };
  const found = await findLeftovers(new Set([102]), { dir, probe: async (pid) => probes[pid] });
  assert.deepEqual(found.map((f) => [f.pid, f.unverified]), [[101, false], [104, true]]);
  assert.deepEqual(readdirSync(dir).sort(), ['101.json', '102.json', '104.json']);
});

test('leftovers: another live server\'s program is not one; a server PID reused by another process counts as gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'programs-'));
  const now = Date.now();
  const at = (ms) => new Date(ms).toISOString();
  const entry = (pid, server) => recordProgram({ pid, started: at(now), provider: 'codex', agent: 'B', room: '/r', server: { pid: server, started: at(now - 600_000) } }, dir);
  entry(201, 901); entry(202, 902); entry(203, 903); entry(204, 904);
  const program = { group: true, leader: true, startedAt: now };
  const probes = {
    201: program, 202: program, 203: program, 204: program,
    901: { group: true, leader: true, startedAt: now - 600_000 + 2000 }, // that server, still running
    902: { group: false, leader: true, startedAt: now - 60_000 }, // its number, reused by another process
    903: { group: false, leader: false, startedAt: null }, // gone
    904: { group: true, leader: true, startedAt: null }, // alive, start unreadable
  };
  const found = await findLeftovers(new Set(), { dir, probe: async (pid) => probes[pid] });
  assert.deepEqual(found.map((f) => [f.pid, f.unverified]), [[202, false], [203, false], [204, true]]);
  assert.deepEqual(readdirSync(dir).sort(), ['201.json', '202.json', '203.json', '204.json']); // 201 kept for its server
});

test('a record is written through a temporary file; a scan ignores an incomplete one and never deletes it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'programs-'));
  const now = Date.now();
  const alive = { group: true, leader: true, startedAt: now };
  const probe = async (pid) => (pid === 301 ? alive : { group: false, leader: false, startedAt: null });
  // Another server, mid-write: half a record under its temporary name.
  const temp = '302.json.4242.tmp';
  writeFileSync(join(dir, temp), '{"pid": 302, "sta');
  recordProgram({ pid: 301, started: new Date(now).toISOString(), provider: 'claude', agent: 'A', room: '/r', server: { pid: 999, started: new Date(now).toISOString() } }, dir);
  // Only the renamed record: this write left no temporary file of its own.
  assert.deepEqual(readdirSync(dir).sort(), ['301.json', temp]);
  const found = await findLeftovers(new Set(), { dir, probe });
  assert.deepEqual(found.map((f) => [f.pid, f.agent, f.unverified]), [[301, 'A', false]]);
  assert.equal(readFileSync(join(dir, temp), 'utf8'), '{"pid": 302, "sta');
  assert.deepEqual(readdirSync(dir).sort(), ['301.json', temp]);
});

test('leftovers with real processes: a live group is found until it ends; a reused PID (other start) is not', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'programs-'));
  const procs = new Set();
  const turn = run('sleep', ['30'], { procs, record: { agent: 'W', room: '/r', dir }, timeoutMs: 60_000 });
  const [proc] = procs;
  const p = await probeProcess(proc.pid);
  assert.equal(p.group, true); assert.equal(p.leader, true);
  assert.ok(Math.abs(p.startedAt - Date.now()) < 5000);
  assert.deepEqual(await findLeftovers(new Set([proc.pid]), { dir }), []); // in procs: not a leftover
  assert.deepEqual(await findLeftovers(new Set(), { dir }), []); // its server (this process) still runs
  // The server's number recorded with a day-older start: this process merely reuses it, so that server is gone.
  const file = join(dir, `${proc.pid}.json`);
  const entry = JSON.parse(readFileSync(file, 'utf8'));
  const day = new Date(Date.now() - 86_400_000).toISOString();
  writeFileSync(file, JSON.stringify({ ...entry, server: { pid: process.pid, started: day } }));
  assert.deepEqual((await findLeftovers(new Set(), { dir })).map((f) => [f.pid, f.agent, f.unverified]), [[proc.pid, 'W', false]]);
  // The same number recorded with an hour-older start: another program now has it.
  writeFileSync(file, JSON.stringify({ ...entry, server: { pid: process.pid, started: day }, started: new Date(Date.now() - 3600_000).toISOString() }));
  assert.deepEqual(await findLeftovers(new Set(), { dir }), []);
  assert.equal(existsSync(file), false);
  proc.stopGroup('SIGTERM');
  await assert.rejects(turn, /stopped/);
});

test('a timeout that fires after the program exited, before it was reaped, throws nothing', async () => {
  // Blocking the event loop lets the program exit unreaped; the timeout then fires first (macOS: kill EPERM).
  const uncaught = [], keep = (err) => uncaught.push(err);
  process.on('uncaughtException', keep);
  try {
    const turn = run('true', [], { timeoutMs: 20 });
    const until = Date.now() + 300; while (Date.now() < until) {}
    await turn.catch(() => {}); // timed out, or finished if the program was reaped first
    await new Promise((done) => setTimeout(done, 50));
  } finally { process.off('uncaughtException', keep); }
  assert.deepEqual(uncaught.map((err) => err.message), []);
});


test('agy turns resume and resend changed rulebooks, including after session serialization', async () => {
  const output = JSON.stringify({ status: 'SUCCESS', conversation_id: 'c1', response: ' hello\n',
    usage: { input_tokens: 100, cache_read_tokens: 30, output_tokens: 15, thinking_tokens: 10 } });
  const { calls, runner } = fakeRunner([output, output, output, output, output]);
  let session = {};
  let agent = createAgyAgent({ name: 'A', model: 'model-one', instructions: 'rules one', session, runner });
  assert.equal(await agent.turn('first'), 'hello');
  assert.deepEqual(agent.lastUsage, { input: 100, cached: 30, output: 15 });
  await agent.turn('second');
  session = JSON.parse(JSON.stringify(session)); // checkpoint round trip
  agent = createAgyAgent({ name: 'A', model: 'model-one', instructions: 'rules one', session, runner });
  await agent.turn('third');
  agent = createAgyAgent({ name: 'A', instructions: 'rules two', session, runner });
  await agent.turn('fourth');
  agent.reset();
  await agent.turn('fifth');
  assert.deepEqual(calls.map((c) => c.input), ['rules one\n\nfirst', 'second', 'third', 'rules two\n\nfourth', 'rules two\n\nfifth']);
  assert.deepEqual(calls[0].args, ['--output-format', 'json', '--dangerously-skip-permissions', '--model', 'model-one']);
  assert.deepEqual(calls[1].args, [...calls[0].args, '--conversation', 'c1']);
  assert.deepEqual(calls[3].args, ['--output-format', 'json', '--dangerously-skip-permissions', '--conversation', 'c1']);
  assert.ok(!calls[4].args.includes('--conversation'));
  assert.ok(calls.every((c) => c.command === 'agy' && !c.args.includes('--print-timeout')));
});

test('agy errors do not record rules or leave stale usage', async () => {
  assert.throws(() => parseAgyOutput('{"status":"ERROR","error":"bad"}'), /agy: bad/);
  assert.throws(() => parseAgyOutput('bad'), /agy: non-JSON output \(unrecognized error\)/);
  const session = { conversationId: 'old', receivedInstructions: 'old' };
  const { calls, runner } = fakeRunner(['{"status":"ERROR","error":"bad"}', '{"status":"SUCCESS","response":"ok"}',
    '{"status":"SUCCESS","conversation_id":"old","response":"ok"}']);
  const agent = createAgyAgent({ name: 'Worker', instructions: 'new', session, runner });
  await assert.rejects(agent.turn('one'), /agy: bad/);
  await assert.rejects(agent.turn('two'), /missing conversation ID/);
  assert.equal(agent.lastUsage, null);
  assert.equal(session.receivedInstructions, 'old');
  await agent.turn('three');
  assert.ok(calls.every((c) => c.input.startsWith('new\n\n')));
});


test('agy non-JSON diagnostics are short and do not echo authentication data', () => {
  for (const text of ['Error: authentication failed bearer SECRET-123', 'API_KEY=private-value',
    'unlabelled-private-credential-' + 'x'.repeat(5000)]) {
    assert.throws(() => parseAgyOutput(text), (err) => {
      assert.match(err.message, /agy: non-JSON output/);
      assert.ok(err.message.length < 120);
      assert.doesNotMatch(err.message, /SECRET-123|private-value|unlabelled|xxx/);
      return true;
    });
  }
  assert.throws(() => parseAgyOutput('Network connection failed'), /connection error/);
});

test('run gives `started` the process as soon as it is spawned (the worker\'s Stop now stops only its own)', async () => {
  let started = null;
  const turn = run('sh', ['-c', 'echo ok'], { started: (p) => { started = p; } });
  assert.equal(typeof started?.stopGroup, 'function'); // already, before the program ends
  assert.equal(await turn, 'ok\n');
});

test('parseClaudeStream: the init event\'s permission mode, when it reports one', () => {
  assert.equal(parseClaudeStream(STREAM.replace('"session_id":"s"', '"session_id":"s","permissionMode":"plan"')).permissionMode, 'plan');
  assert.equal('permissionMode' in parseClaudeStream(STREAM), false);
});

test('permission check: launch modes against each CLI\'s config, problems only where unattended work could block', () => {
  const reader = (text) => () => { if (text instanceof Error) throw text; return text; };
  const missing = Object.assign(new Error('gone'), { code: 'ENOENT' });
  const read = (provider, text) => readPermissionConfig(provider, '/f', reader(text));
  const verdict = (provider, text, live) => { const r = permissionReport(provider, read(provider, text), live); return [r.state, r.problems]; };
  // A missing file is no local override; an unreadable or unparseable one is unknown.
  for (const p of ['claude', 'codex', 'agy']) {
    assert.deepEqual(read(p, missing), { file: '/f', found: false });
    assert.deepEqual(verdict(p, missing), ['ok', []]);
    assert.equal(verdict(p, Object.assign(new Error('denied'), { code: 'EACCES' }))[0], 'unknown');
  }
  assert.equal(verdict('claude', '{ not json')[0], 'unknown');
  assert.equal(permissionReport('claude', null).state, 'unknown');
  // Claude: deny or ask rules on pre-approved tools, a plan mode (live wins over the file), unknown modes.
  const claude = (permissions, live) => verdict('claude', JSON.stringify({ permissions }), live);
  assert.deepEqual(claude({ defaultMode: 'bypassPermissions', allow: ['Bash'] }), ['ok', []]);
  assert.deepEqual(claude({ deny: ['Bash(rm:*)', 'NotebookEdit'], ask: ['mcp__agent_chrome', 'mcp__agent_chrome__click'] }), ['problem', ['deny rule Bash(rm:*)', 'ask rule mcp__agent_chrome', 'ask rule mcp__agent_chrome__click']]);
  assert.deepEqual(claude({ defaultMode: 'plan' }), ['problem', ['permission mode plan: tools never run']]);
  assert.deepEqual(claude({ defaultMode: 'plan' }, { mode: 'default', at: 't' }), ['ok', []]);
  assert.deepEqual(claude({}, { mode: 'plan', at: 't' })[0], 'problem');
  assert.deepEqual(claude({}, { mode: 'strange', at: 't' }), ['unknown', ['permission mode strange not recognised']]);
  // Codex: -c overrides sandbox_mode; a legacy profile or "untrusted" makes codex refuse to start (0.167).
  assert.deepEqual(verdict('codex', 'approval_policy = "never"\nsandbox_mode = "read-only"\n[profiles.x]\nprofile = "x"\n'), ['ok', []]);
  assert.equal(permissionReport('codex', read('codex', 'approval_policy = "on-request"')).mode, 'approval_policy on-request · sandbox_mode not set (overridden)');
  assert.deepEqual(verdict('codex', 'profile = "work"\n'), ['problem', ['legacy profile = "work": codex refuses to start']]);
  assert.deepEqual(verdict('codex', "approval_policy = 'untrusted'"), ['problem', ['approval_policy "untrusted": codex refuses to start']]);
  assert.equal(verdict('codex', 'approval_policy = "granular"')[0], 'unknown');
  // Agy: deny rules still apply with --dangerously-skip-permissions; allow and ask rules don't block.
  assert.deepEqual(verdict('agy', JSON.stringify({ permissions: { allow: ['command(tail)'], ask: ['command(rm)'] } })), ['ok', []]);
  assert.deepEqual(verdict('agy', JSON.stringify({ permissions: { deny: ['command(git push)'] } })), ['problem', ['deny rule command(git push)']]);
  // Agy modes: default, accept-edits and auto are normal, plan is a problem, anything else unknown.
  for (const mode of ['default', 'accept-edits', 'auto']) assert.deepEqual(verdict('agy', JSON.stringify({ permissions: { defaultMode: mode } })), ['ok', []]);
  assert.deepEqual(verdict('agy', JSON.stringify({ permissions: { defaultMode: 'plan' } })), ['problem', ['permission mode plan: plans wait for review']]);
  assert.deepEqual(verdict('agy', JSON.stringify({ permissions: { defaultMode: 'strange' } })), ['unknown', ['permission mode strange not recognised']]);
});

test('hermes: parses stdout + stderr session_id, builds args, resumes, and isolates HERMES_HOME', async () => {
  assert.deepEqual(parseHermesOutput('  hello world \n', '↻ Resumed session old\n\nsession_id: 20261128_221552_200870\n'),
    { sessionId: '20261128_221552_200870', text: 'hello world', usage: null });
  assert.throws(() => parseHermesOutput('hello', ''), /hermes: missing session ID/);
  assert.throws(() => parseHermesOutput('   ', '\nsession_id: s1\n'), /hermes: empty response/);
  assert.throws(() => parseHermesOutput('', 'Error: HTTP 404 model not found\n\nsession_id: s1\n'), /hermes: HTTP 404 model not found/);

  const calls = [];
  const outputs = [
    { stdout: 'first reply\n', stderr: '\nsession_id: s-one\n' },
    { stdout: 'second reply\n', stderr: '↻ Resumed session s-one\n\nsession_id: s-one\n' },
    { stdout: 'third reply\n', stderr: '\nsession_id: s-two\n' },
    { stdout: 'fourth reply\n', stderr: '\nsession_id: s-two\n' },
    { stdout: 'fifth reply\n', stderr: '\nsession_id: s-three\n' },
  ];
  const runner = async (command, args, opts) => { calls.push({ command, args, opts }); return outputs[calls.length - 1]; };
  let session = {};
  let agent = createHermesAgent({ name: 'Worker', model: 'deepseek/deepseek-v4-pro', cwd: () => '/tmp/wt', instructions: 'rules one', session, runner, hermesHome: '/tmp/hhome' });
  assert.equal(await agent.turn('first'), 'first reply');
  assert.equal(agent.lastUsage, null);
  await agent.turn('second');
  session = JSON.parse(JSON.stringify(session)); // checkpoint round trip
  agent = createHermesAgent({ name: 'Worker', model: 'deepseek/deepseek-v4-pro', cwd: '/tmp/wt', instructions: 'rules one', session, runner, hermesHome: '/tmp/hhome' });
  await agent.turn('third');
  agent = createHermesAgent({ name: 'Worker', cwd: '/tmp/wt', instructions: 'rules two', session, runner, hermesHome: '/tmp/hhome' });
  await agent.turn('fourth');
  agent.reset();
  await agent.turn('fifth');

  assert.deepEqual(calls[0].args, ['chat', '--yolo', '--source', 'tool', '--in', '/tmp/wt', '-m', 'deepseek/deepseek-v4-pro', '-q', 'rules one\n\nfirst', '-Q']);
  assert.deepEqual(calls[1].args, ['chat', '--yolo', '--source', 'tool', '--in', '/tmp/wt', '-m', 'deepseek/deepseek-v4-pro', '--resume', 's-one', '-q', 'second', '-Q']);
  assert.deepEqual(calls[2].args, ['chat', '--yolo', '--source', 'tool', '--in', '/tmp/wt', '-m', 'deepseek/deepseek-v4-pro', '--resume', 's-one', '-q', 'third', '-Q']);
  assert.deepEqual(calls[3].args, ['chat', '--yolo', '--source', 'tool', '--in', '/tmp/wt', '--resume', 's-two', '-q', 'rules two\n\nfourth', '-Q']);
  assert.deepEqual(calls[4].args, ['chat', '--yolo', '--source', 'tool', '--in', '/tmp/wt', '-q', 'rules two\n\nfifth', '-Q']);
  for (const c of calls) {
    assert.equal(c.command, 'hermes');
    assert.ok(!c.args.includes('--worktree'));
    assert.ok(!c.args.includes('--provider'));
    assert.ok(!c.args.includes('--ignore-rules'));
    assert.equal(c.opts.env.HERMES_HOME, '/tmp/hhome');
    assert.equal(c.opts.captureStderr, true);
  }
});

test('hermes: failed turns reject with useful error and do not record session or rules', async () => {
  const session = { sessionId: 'old', receivedInstructions: 'old' };
  let n = 0;
  const runner = async () => {
    n++;
    if (n === 1) throw Object.assign(new Error('hermes exited with code 1: session_id: x'), { code: 1, stdout: 'HTTP 404: Model not found\n', stderr: '\nsession_id: x\n' });
    if (n === 2) return { stdout: 'ok', stderr: '' };
    return { stdout: 'good', stderr: '\nsession_id: new-id\n' };
  };
  const agent = createHermesAgent({ name: 'Worker', cwd: '/tmp/wt', instructions: 'new', session, runner, hermesHome: '/tmp/hhome' });
  await assert.rejects(agent.turn('one'), /hermes exited with code 1: HTTP 404: Model not found/);
  await assert.rejects(agent.turn('two'), /hermes: missing session ID/);
  assert.equal(session.sessionId, 'old');
  assert.equal(session.receivedInstructions, 'old');
  assert.equal(await agent.turn('three'), 'good');
  assert.equal(session.sessionId, 'new-id');
  assert.equal(session.receivedInstructions, 'new');
});

test('hermes: prepareHermesConfig and prepareHermesHome disable fallback and memory with tight permissions', () => {
  const cleaned = prepareHermesConfig('model:\n  default: deepseek/deepseek-v4-pro\n  provider: nous\nfallback_providers:\n  - provider: anthropic\n    model: claude\nfallback_model:\n  provider: openai\n  model: gpt-5\nmemory:\n  memory_enabled: true\n  user_profile_enabled: true\n  provider: mem0\n');
  assert.match(cleaned, /provider: nous/);
  assert.match(cleaned, /^fallback_providers: \[\]$/m);
  assert.match(cleaned, /^memory:\n  memory_enabled: false\n  user_profile_enabled: false\n  provider: ""$/m);
  assert.doesNotMatch(cleaned, /provider: anthropic|provider: openai|fallback_model|memory_enabled: true|mem0/);

  const base = mkdtempSync(join(tmpdir(), 'hermes-home-test-'));
  try {
    const src = join(base, 'src'), dst = join(base, 'dst');
    mkdirSync(join(src, 'shared'), { recursive: true });
    writeFileSync(join(src, '.env'), 'KEY=1\n');
    writeFileSync(join(src, 'auth.json'), '{}\n');
    writeFileSync(join(src, 'config.yaml'), 'model:\n  provider: nous\nfallback_providers:\n  - provider: openai\n    model: gpt-5\nmemory:\n  memory_enabled: true\n');
    prepareHermesHome({ sourceHome: src, workerHome: dst });
    assert.equal(statSync(dst).mode & 0o777, 0o700);
    assert.equal(statSync(join(dst, 'config.yaml')).mode & 0o777, 0o600);
    assert.ok(lstatSync(join(dst, '.env')).isSymbolicLink());
    assert.ok(lstatSync(join(dst, 'auth.json')).isSymbolicLink());
    assert.ok(lstatSync(join(dst, 'shared')).isSymbolicLink());
    const written = readFileSync(join(dst, 'config.yaml'), 'utf8');
    assert.match(written, /provider: nous/);
    assert.match(written, /^fallback_providers: \[\]$/m);
    assert.match(written, /memory_enabled: false/);
    assert.doesNotMatch(written, /gpt-5|memory_enabled: true/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('validateSettings allows hermes for worker only and allows slash in model IDs', () => {
  const valid = validateSettings({
    agents: [{ provider: 'claude', name: 'Claude', model: '' }],
    worker: { provider: 'hermes', name: 'Worker', model: 'deepseek/deepseek-v4-pro' },
  });
  assert.equal(valid.worker.provider, 'hermes');
  assert.equal(valid.worker.model, 'deepseek/deepseek-v4-pro');
  assert.throws(() => validateSettings({
    agents: [{ provider: 'hermes', name: 'Hermes', model: '' }],
    worker: { provider: 'claude', name: 'Worker', model: '' },
  }), /Choose Claude, Codex or Agy\./);
});
