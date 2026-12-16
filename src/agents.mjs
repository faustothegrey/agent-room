// Provider adapters. Each agent is { name, provider, turn(prompt) -> Promise<string> }.
// One CLI process per turn; the provider's own session id carries memory between turns.
// That id lives in `session`, a plain object owned by the caller, so it survives a code reload.
// Claude and Codex receive instructions each turn; agy receives them in the prompt when changed.
// Agents get full filesystem access (the owner's call): Claude has pre-approved Bash,
// and Codex runs with no sandbox. Keeping to the active discussion's folder is left to their instructions.
// Access settings apply on every turn for discussion agents and the worker.
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as defaultInstructions from './instructions.mjs';

// Separate Chrome launcher shared by Claude, Codex and Agy (its own profile on 127.0.0.1:9339).
export const AGENT_CHROME_LAUNCHER = fileURLToPath(new URL('../bin/agent-chrome-mcp', import.meta.url));
// Claude: Bash and the file, web and sub-agent built-ins, plus the agents' Chrome MCP server
// (`agent_chrome`, all tools). --strict-mcp-config drops all other MCP servers and claude.ai
// connectors (Gmail, Calendar, Drive, Docs).
const CLAUDE_TOOLS = ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Task', 'Skill', 'ToolSearch', 'Bash'];
export const CLAUDE_CHROME_TOOL = 'mcp__agent_chrome__*';
export const CLAUDE_MCP_CONFIG = JSON.stringify({
  mcpServers: {
    agent_chrome: {
      command: AGENT_CHROME_LAUNCHER,
      env: { AGENT_ROOM_CHROME: '1' },
    },
  },
});
// Headless claude refuses anything that would need a permission prompt, so these are pre-approved.
// The plain tool names allow any path. The read tools are listed too: inside the working directory
// they need no approval, but outside it they do.
const CLAUDE_ALLOWED = ['Read', 'Grep', 'Glob', 'Write', 'Edit', 'WebSearch', 'WebFetch', 'Task', 'Skill', 'ToolSearch', CLAUDE_CHROME_TOOL, 'Bash'];
export const CODEX_ROOM_ARGS = [
  '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="danger-full-access"',
  '-c', 'features.apps=false',
  '-c', 'features.computer_use=false',
  '-c', 'features.browser_use=false',
  '-c', 'features.browser_use_external=false',
  '-c', 'mcp_servers.cua_repl={command="/usr/bin/true", enabled=false}',
  '-c', 'mcp_servers.node_repl={command="/usr/bin/true", enabled=false}',
];
export const CODEX_CHROME_ARGS = [
  '-c', `mcp_servers.agent_chrome.command=${JSON.stringify(AGENT_CHROME_LAUNCHER)}`,
  '-c', 'mcp_servers.agent_chrome.startup_timeout_sec=60',
  '-c', 'mcp_servers.agent_chrome.env_vars=["AGENT_ROOM_CHROME"]',
];
export const AGY_ROOM_ARGS = ['--output-format', 'json', '--dangerously-skip-permissions'];
export const HERMES_ROOM_ARGS = ['chat', '--yolo', '--source', 'tool'];
// Capabilities agent-room grants each provider via its launch flags (one source of truth for
// Providers' capability tests). No provider is launched with desktop computer-use tools. Claude
// isn't tested for shell network here, so `network` is recorded only for Codex and Agy.
export const LAUNCH_CAPABILITIES = {
  claude: { browser: true, computer: false },
  codex: { browser: true, computer: false, network: true },
  agy: { browser: true, computer: false, network: true },
};

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
// An agent's working directory: a path, or a function giving it at each turn (the worker's worktree,
// which exists only from its first instruction on).
const at = (cwd) => (typeof cwd === 'function' ? cwd() : cwd);

// Run a command with `input` on stdin; resolve with stdout, reject on non-zero exit or timeout,
// or if it exits 0 before all of a non-empty input was sent.
// `procs` (a Set, optional) holds the process while it runs, so its room can stop it (Quit room).
// `record` ({ agent, room, dir? }, optional) writes the program in the record of programs (below)
// until its process group ends. `started` (optional) is given the process as soon as it is spawned
// (the worker's Stop now stops only its own task's).
export function run(command, args, { input = '', cwd, env, captureStderr = false, timeoutMs = DEFAULT_TIMEOUT_MS, procs, record, started } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, { cwd, ...(env && { env }), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.provider = command;
    if (record && proc.pid) recordProgram({ pid: proc.pid, started: new Date().toISOString(), provider: command, agent: record.agent, room: record.room, server: SERVER }, record.dir);
    const forget = () => { if (record && proc.pid) forgetProgram(proc.pid, record.dir); };
    procs?.add(proc);
    // Keep the group tracked even if the provider exits before its commands.
    // Nothing left to stop: ESRCH (no group), or EPERM, which macOS gives when every member is an
    // exited, not yet reaped process (as when a timeout fires just as the program ends).
    proc.stopGroup = (signal) => { try { process.kill(-proc.pid, signal); } catch (e) { if (e.code !== 'ESRCH' && e.code !== 'EPERM') throw e; } };
    proc.groupAlive = () => { try { process.kill(-proc.pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
    started?.(proc);
    proc.on('close', () => { if (!proc.groupAlive()) { procs?.delete(proc); forget(); } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.stopGroup('SIGKILL');
      reject(new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    proc.stdout.on('data', (d) => { stdout += d; });
    proc.stderr.on('data', (d) => { stderr += d; });
    proc.on('error', (err) => { clearTimeout(timer); procs?.delete(proc); forget(); reject(err); });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      const result = captureStderr ? { stdout, stderr } : stdout;
      if (code === 0) {
        // Exited 0: with input, only once all of it was sent; an error closing an empty stdin is harmless.
        if (!input) resolve(result);
        else sent.then((err) => (err ? reject(new Error(`${command} could not send the complete prompt: ${err.message}`)) : resolve(result)));
      } else if (code === null) reject(new Error(`${command} was stopped (${signal})`));
      else {
        const err = new Error(`${command} exited with code ${code}: ${stderr.trim().slice(-500)}`);
        if (captureStderr) Object.assign(err, { code, stdout, stderr });
        reject(err);
      }
    });
    // Errors writing stdin (EPIPE when the program exits before reading it) are kept, not thrown.
    const sent = new Promise((done) => {
      proc.stdin.on('error', (err) => done(err));
      proc.stdin.on('finish', () => done(null));
      proc.stdin.on('close', () => done(proc.stdin.writableFinished ? null : new Error('stdin closed early')));
    });
    proc.stdin.end(input);
  });
}

// The record of agent-room's programs on this computer, so that those still alive after a crash or a
// Restart (leftovers) can be found: one small file per program, <pid>.json, so that several servers
// never write the same file. Known limit: a crash between the spawn and the write leaves that
// program unrecorded, so unseen.
// The server that started a program (this process): its PID and start time, so that the programs
// of another agent-room server still running are not taken for leftovers.
const SERVER = { pid: process.pid, started: new Date(Date.now() - process.uptime() * 1000).toISOString() };
export const programsDirectory = () => join(homedir(), '.local', 'state', 'agent-room', 'programs');
// Written whole or not at all: first to a temporary file, unique to this server, that the scan
// (findLeftovers) neither reads nor deletes, then renamed to <pid>.json; so another server scanning
// meanwhile never sees, and deletes, half a record.
export function recordProgram(entry, dir = programsDirectory()) {
  const temp = join(dir, `${entry.pid}.json.${process.pid}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(temp, JSON.stringify(entry) + '\n');
    renameSync(temp, join(dir, `${entry.pid}.json`));
  } catch { try { unlinkSync(temp); } catch {} }
}
// The PIDs of every recorded program, of any agent-room server (Check now's process list).
export function recordedPids(dir = programsDirectory()) {
  try { return readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)).map((n) => Number(n.slice(0, -5))); } catch { return []; }
}
export function forgetProgram(pid, dir = programsDirectory()) {
  try { unlinkSync(join(dir, `${pid}.json`)); } catch {}
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
// A process's group and leader, and when the leader started (ms, from ps; null if unknown).
export async function probeProcess(pid) {
  const group = alive(-pid), leader = alive(pid);
  const startedAt = !leader ? null : await new Promise((done) => execFile('ps', ['-o', 'lstart=', '-p', String(pid)],
    { env: { ...process.env, LC_ALL: 'C' }, timeout: 5000 }, (err, out) => done(err ? null : Date.parse(out.trim()) || null)));
  return { group, leader, startedAt };
}
// ps gives the start to the second; the record is written just after the spawn.
const SAME_START_MS = 5000;
// The recorded programs left over: not in `tracked` (the pids in this server's rooms' procs), their
// process group still alive, and the server that started them gone (its PID not alive, or alive with
// another start time: reused). While the leader is alive it must have the recorded start time
// (otherwise its number was reused and the entry is dropped); a group alive after its leader ended
// is a possible leftover, `unverified`, as is one whose server's start can't be read. Entries whose
// group is gone are dropped.
const sameStart = (ms, iso) => Math.abs(ms - Date.parse(iso)) <= SAME_START_MS;
// 'running', 'gone' or 'unknown' (alive, start unreadable). A record without a server (written
// before servers were recorded) counts as gone.
async function serverState(server, probe) {
  if (!server?.pid) return 'gone';
  const s = await probe(server.pid);
  if (!s.leader) return 'gone';
  if (s.startedAt === null) return 'unknown';
  return sameStart(s.startedAt, server.started) ? 'running' : 'gone';
}
export async function findLeftovers(tracked, { dir = programsDirectory(), probe = probeProcess } = {}) {
  let names = [];
  try { names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n)); } catch {}
  const found = [];
  for (const name of names) {
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { entry = null; }
    const pid = Number(name.slice(0, -5));
    if (entry?.pid !== pid) { forgetProgram(pid, dir); continue; } // unreadable
    const p = await probe(pid);
    if (!p.group) { forgetProgram(pid, dir); continue; }
    if (tracked.has(pid)) continue;
    const server = await serverState(entry.server, probe);
    if (server === 'running') continue; // another server's program, still in its hands
    if (p.leader && p.startedAt !== null) {
      if (!sameStart(p.startedAt, entry.started)) { forgetProgram(pid, dir); continue; }
      found.push({ ...entry, unverified: server === 'unknown' });
    } else found.push({ ...entry, unverified: true });
  }
  return found;
}

export function createClaudeAgent({ name, model, cwd, timeoutMs, instructions, runner = run, session = {} }) {
  session.id ??= randomUUID();
  const agent = {
    name,
    provider: 'claude',
    lastUsage: null,
    // The turn's quota reading (parseClaudeStream), for the shared quota cache; null if it had none.
    lastQuota: null,
    // A fresh CLI session from the next turn on (Resume or Start fresh elsewhere); `session` is kept, emptied.
    reset() { session.id = randomUUID(); session.started = false; },
    async turn(prompt) {
      agent.lastUsage = null;
      agent.lastQuota = null;
      const call = () => {
        const args = ['-p', ...CLAUDE_STREAM];
        args.push(session.started ? '--resume' : '--session-id', session.id);
        if (model) args.push('--model', model);
        if (instructions) args.push('--append-system-prompt', instructions);
        args.push('--mcp-config', CLAUDE_MCP_CONFIG, '--strict-mcp-config', '--allowedTools', ...CLAUDE_ALLOWED);
        // --tools is variadic, so it must come last: the prompt goes on stdin.
        args.push('--tools', ...CLAUDE_TOOLS);
        return runner('claude', args, { input: prompt, cwd: at(cwd), timeoutMs, agent: name });
      };
      // A first turn that never completed (stopped, timed out, failed) may still have created the
      // session, with its work so far: claude then refuses the same --session-id, and it is resumed.
      const out = await call().catch((err) => {
        if (session.started || !String(err?.message).includes(`Session ID ${session.id} is already in use`)) throw err;
        session.started = true;
        return call();
      });
      const { result, quota } = parseClaudeStream(out);
      agent.lastQuota = quota;
      if (result.is_error) throw new Error(`claude: ${result.result || 'turn failed'}`);
      session.started = true;
      agent.lastUsage = claudeUsage(result);
      return String(result.result ?? '').trim();
    },
  };
  return agent;
}

// A short title for a new discussion, from the User's first message: one claude call with no tools
// at all (so it can't write anything) and no saved session. Resolves to { title, usage }.
export async function claudeTitle(message, { runner = run, cwd, timeoutMs = TITLE_TIMEOUT_MS } = {}, instr = defaultInstructions) {
  const prompt = instr.titlePrompt(message);
  const args = ['-p', ...CLAUDE_STREAM, '--no-session-persistence', '--strict-mcp-config', '--tools', ''];
  const { result } = parseClaudeStream(await runner('claude', args, { input: prompt, cwd, timeoutMs, agent: 'title' }));
  if (result.is_error) throw new Error(`claude: ${result.result || 'title failed'}`);
  const title = String(result.result ?? '').split('\n')[0].replace(/^["'*\s]+|["'*.\s]+$/g, '').slice(0, 80);
  if (!title) throw new Error('claude gave an empty title');
  return { title, usage: claudeUsage(result) };
}
// One measured title took 4.5s (2026-11-02); past this the date-and-time name is used instead.
const TITLE_TIMEOUT_MS = 30 * 1000;

// Claude runs with stream-json: one event per line. Its `result` event holds what `--output-format
// json` printed alone (a lone JSON object without a type is read the same way); its
// `rate_limit_event` holds the subscription's 5-hour and weekly windows, straight from the API's
// response headers. Returns { result, quota } (and permissionMode, from the `init` event, when it
// reports one): quota is { received_at, five_hour?, seven_day? }, each
// window { used_percent (0-100, from a 0-1 utilization), resets_at (Unix seconds) }, or null.
export const CLAUDE_STREAM = ['--output-format', 'stream-json', '--verbose'];
export function parseClaudeStream(stdout, now = Date.now()) {
  let result = null, quota = null, permissionMode = null;
  for (const line of String(stdout).split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type === 'result' || (event && event.type === undefined && 'result' in event)) result = event;
    if (event?.type === 'system' && event.subtype === 'init' && typeof event.permissionMode === 'string') permissionMode = event.permissionMode;
    const windows = event?.type === 'rate_limit_event' ? event.rate_limit_info?.unifiedWindows : null;
    if (windows) {
      const reading = { received_at: now };
      for (const key of ['five_hour', 'seven_day']) {
        const w = windows[key], used = Number(w?.utilization);
        if (w?.utilization != null && Number.isFinite(used)) reading[key] = { used_percent: used * 100, ...(Number.isFinite(Number(w.resetsAt)) && { resets_at: Number(w.resetsAt) }) };
      }
      if (reading.five_hour || reading.seven_day) quota = reading;
    }
  }
  if (!result) throw new Error('claude: no result in its output');
  return permissionMode ? { result, quota, permissionMode } : { result, quota };
}

// Permission modes (docs/reference/Providers.md, "Provider health and monitoring"): how agent-room launches each CLI, and what the CLI's own
// configuration says (for Claude also the live `init` event's permissionMode, from a Test prompt).
// A missing file is no local override; an unreadable one makes the mode "unknown". Only what could
// block unattended work, compared with the launch mode, is a problem: normal yolo is not.
export const LAUNCH_MODES = {
  claude: `--allowedTools ${CLAUDE_ALLOWED.filter((t) => !t.startsWith('mcp__')).join(', ')} and ${CLAUDE_CHROME_TOOL} (via --mcp-config --strict-mcp-config); no permission-mode flag`,
  codex: 'sandbox_mode="danger-full-access" (-c, over config.toml); exec never stops for approvals; apps, computer_use, browser_use, browser_use_external, cua_repl and node_repl disabled; agent_chrome MCP enabled (AGENT_ROOM_CHROME=1)',
  agy: '--dangerously-skip-permissions; AGENT_ROOM_CHROME=1 (uses global agent-chrome MCP if added)',
};
export const permissionFiles = (home = homedir(), env = process.env) => ({
  claude: join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'),
  codex: join(env.CODEX_HOME || join(home, '.codex'), 'config.toml'),
  agy: join(home, '.gemini', 'antigravity-cli', 'settings.json'),
});
// The keys that matter from one provider's file: { file, found, mode?, deny?, ask?, sandbox?,
// approval?, profile? }, or { file, error } when it can't be read or parsed.
export function readPermissionConfig(provider, file = permissionFiles()[provider], read = readFileSync) {
  let text;
  try { text = read(file, 'utf8'); }
  catch (err) { return err?.code === 'ENOENT' ? { file, found: false } : { file, error: err?.message ?? String(err) }; }
  try {
    if (provider === 'codex') {
      // Only top-level keys (before the first [table]) can change the launch mode; values are strings.
      const top = {};
      for (const line of text.split('\n')) {
        if (/^\s*\[/.test(line)) break;
        const m = line.match(/^\s*([A-Za-z_]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/);
        if (m) top[m[1]] = m[2] ?? m[3] ?? m[4];
      }
      return { file, found: true, sandbox: top.sandbox_mode ?? null, approval: top.approval_policy ?? null, profile: top.profile ?? null };
    }
    const p = JSON.parse(text)?.permissions ?? {};
    const list = (v) => (Array.isArray(v) ? v.map(String) : []);
    return { file, found: true, mode: typeof p.defaultMode === 'string' ? p.defaultMode : null, deny: list(p.deny), ask: list(p.ask) };
  } catch (err) { return { file, error: `could not parse it: ${err?.message ?? err}` }; }
}
const CLAUDE_MODES = ['default', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto'];
const AGY_MODES = ['default', 'accept-edits', 'auto']; // agy --mode's values (and plan, a problem)
// One provider's verdict from its config reading and (Claude) live mode { mode, at }:
// { launch, state: 'ok' | 'problem' | 'unknown', mode, problems }.
export function permissionReport(provider, config, live = null) {
  const report = { launch: LAUNCH_MODES[provider], config: config ?? null, live, state: 'ok', mode: null, problems: [] };
  const problem = (text) => { report.problems.push(text); if (report.state === 'ok') report.state = 'problem'; };
  if (!config) { report.state = 'unknown'; report.problems.push('not checked yet'); return report; }
  if (config.error) { report.state = 'unknown'; report.problems.push(`${config.file} unreadable: ${config.error}`); }
  if (provider === 'claude') {
    report.mode = live?.mode ?? (config.error ? null : config.mode ?? 'default');
    if (report.mode === 'plan') problem('permission mode plan: tools never run');
    else if (report.mode && !CLAUDE_MODES.includes(report.mode)) { report.state = 'unknown'; report.problems.push(`permission mode ${report.mode} not recognised`); }
    // A deny or ask rule on a pre-approved tool refuses it (headless claude can't ask).
    const tool = (rule) => rule.replace(/\(.*$/s, '').trim();
    const hits = (rule) => CLAUDE_ALLOWED.some((t) => t === tool(rule) || t.startsWith(tool(rule) + '__') || (t.endsWith('*') && tool(rule).startsWith(t.slice(0, -1))));
    for (const kind of ['deny', 'ask']) for (const rule of config[kind] ?? []) if (hits(rule)) problem(`${kind} rule ${rule}`);
  } else if (provider === 'codex' && !config.error) {
    report.mode = `approval_policy ${config.approval ?? 'not set'} · sandbox_mode ${config.sandbox ?? 'not set'} (overridden)`;
    if (config.profile) problem(`legacy profile = "${config.profile}": codex refuses to start`);
    if (config.approval === 'untrusted') problem('approval_policy "untrusted": codex refuses to start');
    else if (config.approval && !['never', 'on-request'].includes(config.approval)) { report.state = 'unknown'; report.problems.push(`approval_policy "${config.approval}" not recognised`); }
  } else if (provider === 'agy' && !config.error) {
    report.mode = config.mode ?? 'default';
    // Deny rules still apply with --dangerously-skip-permissions (agy's changelog), and plans wait for review.
    if (report.mode === 'plan') problem('permission mode plan: plans wait for review');
    else if (!AGY_MODES.includes(report.mode)) { report.state = 'unknown'; report.problems.push(`permission mode ${report.mode} not recognised`); }
    for (const rule of config.deny ?? []) problem(`deny rule ${rule}`);
  }
  return report;
}

// Every adapter reports a turn's usage as { input, cached, output, cost? }: input counts all prompt
// tokens (cached ones included), cost is claude's API-price equivalent in USD, not a subscription bill.
function claudeUsage({ usage: u, total_cost_usd: cost }) {
  if (!u) return null;
  const cached = u.cache_read_input_tokens ?? 0;
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + cached;
  return { input, cached, output: u.output_tokens ?? 0, ...(typeof cost === 'number' && { cost }) };
}

export function createCodexAgent({ name, model, cwd, timeoutMs, instructions, runner = run, session = {} }) {
  const agent = {
    name,
    provider: 'codex',
    lastUsage: null,
    reset() { delete session.threadId; },
    async turn(prompt) {
      agent.lastUsage = null;
      // `exec resume` has no -s flag, so the sandbox is set through -c on every call: none at all
      // (any file, any command, network). Web search is live rather than cached.
      const args = session.threadId ? ['exec', 'resume'] : ['exec'];
      args.push(...CODEX_ROOM_ARGS, ...CODEX_CHROME_ARGS, '-c', 'web_search="live"');
      if (model) args.push('-m', model);
      // -c takes TOML; a JSON string is a valid TOML basic string.
      if (instructions) args.push('-c', `developer_instructions=${JSON.stringify(instructions)}`);
      if (session.threadId) args.push(session.threadId);
      args.push('-');
      const out = await runner('codex', args, { input: prompt, cwd: at(cwd), env: { ...process.env, AGENT_ROOM_CHROME: '1' }, timeoutMs, agent: name });
      const { threadId: id, text, usage } = parseCodexEvents(out);
      if (id) session.threadId = id;
      agent.lastUsage = usage;
      return text;
    },
  };
  return agent;
}

// Codex --json prints one event per line. The reply is the last agent_message; the usage is in
// turn.completed (its input_tokens already include the cached ones).
export function parseCodexEvents(stdout) {
  let threadId = null;
  let text = '';
  let usage = null;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === 'thread.started') threadId = event.thread_id;
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') text = event.item.text;
    if (event.type === 'turn.failed') throw new Error(`codex: ${event.error?.message || 'turn failed'}`);
    if (event.type === 'turn.completed' && event.usage) {
      const u = event.usage;
      usage = { input: u.input_tokens ?? 0, cached: u.cached_input_tokens ?? 0, output: u.output_tokens ?? 0 };
    }
  }
  return { threadId, text: text.trim(), usage };
}

// agy reads its prompt on stdin and returns one JSON object per invocation.
export function parseAgyOutput(stdout) {
  let result;
  try { result = JSON.parse(stdout); } catch {
    // Never echo unstructured output: even unlabeled text can contain authentication data.
    // Classify common failures with fixed text instead, and cap the inspected input.
    const text = String(stdout).slice(0, 2000);
    const detail = /auth|login|credential|token|api.?key/i.test(text) ? 'authentication error'
      : /rate.?limit|quota/i.test(text) ? 'quota or rate limit error'
        : /network|connect|timeout/i.test(text) ? 'connection error'
          : /model/i.test(text) ? 'model error' : 'unrecognized error';
    throw new Error(`agy: non-JSON output (${detail}); details withheld`);
  }
  if (result.status !== 'SUCCESS') throw new Error(`agy: ${result.error || 'turn failed'}`);
  const u = result.usage;
  return { conversationId: result.conversation_id, text: String(result.response ?? '').trim(),
    usage: u ? { input: u.input_tokens ?? 0, cached: u.cache_read_tokens ?? 0, output: u.output_tokens ?? 0 } : null };
}

export function createAgyAgent({ name, model, cwd, timeoutMs, instructions, runner = run, session = {} }) {
  const agent = {
    name, provider: 'agy', lastUsage: null,
    reset() { delete session.conversationId; delete session.receivedInstructions; },
    async turn(prompt) {
      agent.lastUsage = null;
      const args = [...AGY_ROOM_ARGS];
      if (model) args.push('--model', model);
      if (session.conversationId) args.push('--conversation', session.conversationId);
      const rules = instructions ?? '';
      const includeRules = !session.conversationId || session.receivedInstructions !== rules;
      const input = includeRules && rules ? `${rules}\n\n${prompt}` : prompt;
      const out = await runner('agy', args, { input, cwd: at(cwd), env: { ...process.env, AGENT_ROOM_CHROME: '1' }, timeoutMs, agent: name });
      const result = parseAgyOutput(out);
      if (!result.conversationId) throw new Error('agy: missing conversation ID');
      session.conversationId = result.conversationId;
      session.receivedInstructions = rules;
      agent.lastUsage = result.usage;
      return result.text;
    },
  };
  return agent;
}

// Dedicated HERMES_HOME for agent-room worker runs: keeps sessions (state.db) and SOUL.md
// separate from the user's personal ~/.hermes, links existing credentials (.env, auth.json,
// shared/), and copies config.yaml with automatic provider fallback and memory disabled.
export const hermesWorkerHome = (home = homedir()) => join(home, '.local', 'state', 'agent-room', 'hermes');
export function prepareHermesConfig(yamlText) {
  const kept = [];
  let skipping = false;
  for (const line of String(yamlText ?? '').split('\n')) {
    if (skipping) {
      if (/^\s*$/.test(line) || /^\s/.test(line)) continue;
      skipping = false;
    }
    if (/^(?:fallback_providers|fallback_model|memory)\s*:/.test(line)) { skipping = true; continue; }
    kept.push(line);
  }
  const body = kept.join('\n').replace(/\s+$/, '');
  return (body ? `${body}\n` : '') + 'fallback_providers: []\nmemory:\n  memory_enabled: false\n  user_profile_enabled: false\n  provider: ""\n';
}
export function prepareHermesHome({ sourceHome = process.env.HERMES_HOME || join(homedir(), '.hermes'), workerHome = hermesWorkerHome() } = {}) {
  mkdirSync(workerHome, { recursive: true, mode: 0o700 });
  chmodSync(workerHome, 0o700);
  const same = resolve(sourceHome) === resolve(workerHome);
  if (!same) {
    for (const item of ['.env', 'auth.json', 'shared']) {
      const src = join(sourceHome, item), dst = join(workerHome, item);
      let dstExists = false;
      try { lstatSync(dst); dstExists = true; } catch {}
      if (!dstExists && existsSync(src)) {
        try { symlinkSync(src, dst); } catch {}
      }
    }
  }
  let rawConfig = '';
  try { rawConfig = readFileSync(join(sourceHome, 'config.yaml'), 'utf8'); } catch {}
  const temp = join(workerHome, `config.yaml.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, prepareHermesConfig(rawConfig), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, join(workerHome, 'config.yaml'));
  } catch (err) {
    try { unlinkSync(temp); } catch {}
    throw err;
  }
  return workerHome;
}

// `hermes chat -q … -Q` prints the final reply on stdout and `session_id: <id>` on stderr.
export function parseHermesOutput(stdout, stderr = '') {
  const errText = String(stderr ?? '');
  const outText = String(stdout ?? '').trim();
  const errLine = errText.match(/^\s*Error:\s*(.+)$/m);
  if (!outText && errLine) throw new Error(`hermes: ${errLine[1].trim()}`);
  let sessionId = null;
  for (const line of errText.split('\n')) {
    const m = line.match(/^\s*session_id:\s*([A-Za-z0-9_-]+)\s*$/);
    if (m) sessionId = m[1];
  }
  if (!sessionId) throw new Error('hermes: missing session ID');
  if (!outText) throw new Error('hermes: empty response');
  return { sessionId, text: outText, usage: null };
}

export function createHermesAgent({ name, model, cwd, timeoutMs, instructions, runner = run, session = {}, hermesHome }) {
  const agent = {
    name, provider: 'hermes', lastUsage: null,
    reset() { delete session.sessionId; delete session.receivedInstructions; },
    async turn(prompt) {
      agent.lastUsage = null;
      const dir = at(cwd);
      const workerHome = hermesHome ?? prepareHermesHome();
      const args = [...HERMES_ROOM_ARGS];
      if (dir) args.push('--in', dir);
      if (model) args.push('-m', model);
      if (session.sessionId) args.push('--resume', session.sessionId);
      const rules = instructions ?? '';
      const includeRules = !session.sessionId || session.receivedInstructions !== rules;
      const query = includeRules && rules ? `${rules}\n\n${prompt}` : prompt;
      args.push('-q', query, '-Q');
      let out;
      try {
        out = await runner('hermes', args, { cwd: dir, timeoutMs, agent: name, env: { ...process.env, HERMES_HOME: workerHome }, captureStderr: true });
      } catch (err) {
        if (err && typeof err === 'object' && ('stdout' in err || 'stderr' in err)) {
          const stderrDetail = String(err.stderr ?? '').replace(/^\s*session_id:\s*\S+\s*$/gm, '').trim();
          const stdoutDetail = String(err.stdout ?? '').trim();
          const detail = (stderrDetail || stdoutDetail || String(err.stderr ?? '').trim()).slice(-500);
          const prefix = err.code != null ? `hermes exited with code ${err.code}` : 'hermes';
          throw new Error(detail ? `${prefix}: ${detail}` : prefix);
        }
        throw err;
      }
      const stdout = typeof out === 'string' ? out : out?.stdout;
      const stderr = typeof out === 'string' ? '' : out?.stderr;
      const result = parseHermesOutput(stdout, stderr);
      session.sessionId = result.sessionId;
      session.receivedInstructions = rules;
      agent.lastUsage = result.usage;
      return result.text;
    },
  };
  return agent;
}

const FACTORIES = { claude: createClaudeAgent, codex: createCodexAgent, agy: createAgyAgent, hermes: createHermesAgent };

export function createAgent(provider, options) {
  const factory = FACTORIES[provider];
  if (!factory) throw new Error(`Unknown provider "${provider}". Known: ${Object.keys(FACTORIES).join(', ')}`);
  return factory(options);
}

// ── Provider model catalogs ─────────────────────────────────────
// Run detached (no controlling terminal, own process group killed on timeout) so agy cannot open a login browser.
const runDetached = (command, args, { cwd, timeout } = {}, done) => {
  run(command, args, { cwd, timeoutMs: timeout }).then((stdout) => done(null, stdout), (err) => done(err));
};
// Refresh in the background at most once every five minutes, including after a failed lookup.
// Keep the previous list while refreshing; an unavailable catalog still allows a custom ID.
export function agyModelCatalog(exec = runDetached, now = Date.now) {
  let models = [], lastAttempt = -Infinity, pending = null, loaded = false, lastError = null, checked = null;
  const start = () => {
    lastAttempt = now();
    let finish;
    pending = new Promise((resolve) => { finish = resolve; });
    const done = (err, stdout = '') => {
      checked = new Date(now()).toISOString();
      if (err) { loaded = false; lastError = { message: err.message ?? String(err), at: checked }; }
      else {
        models = String(stdout).split('\n').flatMap((line) => {
          const [id, label] = line.trim().split('\t');
          return label && /^[A-Za-z0-9._[\]()-]+$/.test(id) ? [{ id, label: label.trim() }] : [];
        });
        loaded = true;
      }
      pending = null;
      finish();
    };
    const result = pending;
    try { exec('agy', ['models'], { timeout: 5000 }, done); } catch (err) { done(err); }
    return result;
  };
  const catalog = () => {
    if (!pending && now() - lastAttempt >= 5 * 60_000) start();
    return models;
  };
  catalog.status = () => ({ models, loaded, checked, error: lastError });
  catalog.refresh = async () => { if (pending) await pending; await start(); };
  return catalog;
}
export const agyModels = agyModelCatalog();
export function codexModelCatalog(read = readFileSync, now = Date.now) {
  let models = [], loaded = false, checked = null, error = null;
  const refresh = () => {
    checked = new Date(now()).toISOString();
    try {
      const cache = JSON.parse(read(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json'), 'utf8'));
      models = cache.models.filter((m) => m.visibility === 'list' && typeof m.slug === 'string').map((m) => ({ id: m.slug, label: m.display_name || m.slug }));
      loaded = true;
    } catch (err) { loaded = false; error = { message: err.message ?? String(err), at: checked }; }
    return loaded ? models : [];
  };
  refresh.status = () => ({ models, loaded, checked, error });
  return refresh;
}
export const codexModels = codexModelCatalog();
export const claudeModels = ['opus', 'sonnet', 'haiku'].map((id) => ({ id, label: id[0].toUpperCase() + id.slice(1) }));
export function modelChoices() {
  return { claude: claudeModels, codex: codexModels(), agy: agyModels(), hermes: [] };
}
export function modelAlignment(model, catalog) {
  if (!model) return 'CLI default';
  if (!catalog) return 'custom';
  if (!catalog.loaded) return catalog.checked ? 'list unavailable' : 'list not read yet';
  return catalog.models.some((m) => m.id === model) ? 'in list' : 'not in list';
}
// A model's name for the tab titles: its label in the catalog (or its ID), "<Provider> default" for the CLI default.
export function modelLabel(provider, model) {
  if (!model) return `${provider[0].toUpperCase() + provider.slice(1)} default`;
  return modelChoices()[provider]?.find((m) => m.id === model)?.label ?? model;
}
