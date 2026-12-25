// Per-room quota and server-wide provider monitoring, bound to the current room coordinator.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

// Check now's diagnostics (docs/reference/Providers.md, "Provider health and monitoring"): what the server's own environment shows of each
// provider's launch, and the CLI processes it can see. Names of variables only, never their values.
export const AUTH_ENV = {
  claude: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CONFIG_DIR'],
  codex: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_HOME'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_GENAI_USE_VERTEXAI'],
};
export const configFolder = (provider, env = process.env, home = homedir()) => provider === 'claude' ? env.CLAUDE_CONFIG_DIR || join(home, '.claude')
  : provider === 'codex' ? env.CODEX_HOME || join(home, '.codex') : join(home, '.gemini', 'antigravity-cli');
// `ps -axo pid=,pgid=,etime=,tty=,comm=` → the claude, codex and agy processes, by executable name
// only (never arguments or folders). Owner: 'agent-room' when the process or its group leader is a
// recorded program (agent-room starts each CLI as its own group); 'external' when it has a terminal
// (agent-room starts CLIs detached, without one); otherwise 'unknown'.
export function parseProcesses(text, recorded) {
  return String(text).split('\n').flatMap((line) => {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/);
    const provider = m?.[5].split('/').pop();
    if (!m || !['claude', 'codex', 'agy'].includes(provider)) return [];
    const pid = Number(m[1]), pgid = Number(m[2]), tty = m[4];
    const [owner, evidence] = recorded.has(pid) ? ['agent-room', 'recorded program'] : recorded.has(pgid) ? ['agent-room', "in a recorded program's process group"]
      : !['?', '??', '-'].includes(tty) ? ['external', 'has a terminal; agent-room starts CLIs without one'] : ['unknown', 'no record and no terminal'];
    return [{ pid, provider, elapsed: m[3], owner, evidence }];
  });
}
const execText = (command, args, { ok = [] } = {}) => new Promise((resolve, reject) => execFile(command, args, { timeout: 20_000, env: { ...process.env, LC_ALL: 'C' } },
  (err, out) => err && !ok.includes(err.code) ? reject(err) : resolve(String(out ?? ''))));

const PROBE_PREFIX = '/__capability-probe/';
const PUBLIC_IP_URL = 'https://api.ipify.org';
const CAPABILITY_PROVIDERS = ['claude', 'codex', 'agy'];
const CAPABILITIES = ['browser', 'computer', 'network'];
const NETWORK_SCOPES = ['local', 'public'];
// One-off probe endpoints on the server's own HTTP server for capability tests, keyed by per-run
// code so concurrent provider probes work independently and all codes are invalidated on finish.
// - browser: GET records opened and serves one button; clicking POSTs the code back to confirm it.
// - network: GET records fetched and replies 200 ok.
export function handleCapabilityProbe(hub, req, res, url) {
  if (!url.pathname.startsWith(PROBE_PREFIX)) return false;
  const send = (status, type, body) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
  const code = url.pathname.slice(PROBE_PREFIX.length);
  const probe = code ? hub.capabilityProbes?.get(code) : null;
  if (!probe || code !== probe.code) { send(404, 'text/plain; charset=utf-8', 'No active capability probe for this code.'); return true; }
  if (probe.kind === 'network') {
    if (req.method !== 'GET') { send(405, 'text/plain; charset=utf-8', 'Use GET.'); return true; }
    probe.fetched = true;
    send(200, 'text/plain; charset=utf-8', 'ok');
    return true;
  }
  if (req.method === 'GET') {
    probe.opened = true;
    const html = `<!doctype html>
<meta charset="utf-8">
<title>Agent-room capability probe</title>
<button id="probe-button" type="button">Confirm browser capability</button>
<p id="status"></p>
<script>
const button = document.getElementById('probe-button');
const status = document.getElementById('status');
button.addEventListener('click', async () => {
  button.disabled = true;
  try {
    const res = await fetch(location.pathname, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: ${JSON.stringify(code)} }) });
    status.textContent = res.ok ? 'Confirmed.' : 'Failed: ' + res.status;
  } catch (err) { status.textContent = 'Failed: ' + err.message; }
});
</script>`;
    send(200, 'text/html; charset=utf-8', html);
    return true;
  }
  if (req.method === 'POST') {
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1024) req.destroy(); });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch {}
      if (hub.capabilityProbes?.get(code) !== probe || parsed?.code !== probe.code) {
        send(403, 'text/plain; charset=utf-8', 'Invalid or expired probe code.');
        return;
      }
      probe.clicked = true;
      send(200, 'application/json', JSON.stringify({ ok: true }));
    });
    return true;
  }
  send(405, 'text/plain; charset=utf-8', 'Use GET or POST.');
  return true;
}

function parsePublicIpReply(text) {
  const str = String(text ?? '');
  const ipMatch = str.match(/^\s*PUBLIC_IP:\s*(.+)$/m);
  const errMatch = str.match(/^\s*PUBLIC_ERROR:\s*(.+)$/m);
  const ip = ipMatch ? ipMatch[1].trim().replace(/^[`'"]+|[`'"]+$/g, '').trim() : null;
  const error = errMatch ? errMatch[1].trim() : null;
  return { ip: ip || null, error: error || null };
}

async function defaultFetchPublicIp() {
  const res = await fetch(PUBLIC_IP_URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ip = (await res.text()).trim();
  if (!ip) throw new Error('empty response');
  return ip;
}

export function capabilityRows(launchCapabilities, probed = new Map()) {
  const rows = [];
  for (const provider of CAPABILITY_PROVIDERS) {
    for (const capability of CAPABILITIES) {
      const given = launchCapabilities?.[provider]?.[capability];
      if (given === undefined) continue;
      if (!given) {
        rows.push({ provider, capability, outcome: 'not_given', error: null, at: null, durationMs: null });
      } else if (capability === 'network') {
        for (const scope of NETWORK_SCOPES) {
          rows.push(probed.get(`${provider}:network:${scope}`) ?? { provider, capability: 'network', scope, outcome: 'not_tested', error: null, at: null, durationMs: null });
        }
      } else {
        rows.push(probed.get(`${provider}:${capability}`) ?? { provider, capability, outcome: 'not_tested', error: null, at: null, durationMs: null });
      }
    }
  }
  return rows;
}

export function createMonitor({ hubOf, toScreen, currentSettings, claudeModels, codexModels, agyModels,
  modelAlignment, readDefaults, sessionView, folderOf, launchCapabilities }) {
// Turn records live only in memory, keyed by the actual provider session, never in checkpoints.
// With `ctx` (its room), each turn that ends also updates its provider's quota (turnQuota).
function monitorAgentTurns(agent, session, records, ctx) {
  const turn = agent.turn.bind(agent), reset = agent.reset?.bind(agent);
  agent.turn = async (...args) => {
    try {
      const result = await turn(...args);
      records.set(session, { ...records.get(session), ended: new Date().toISOString(), outcome: 'ok' });
      return result;
    } catch (err) {
      const ended = new Date().toISOString();
      records.set(session, { ended, outcome: 'error', error: { message: err?.message ?? String(err), at: ended } });
      throw err;
    } finally { if (ctx) turnQuota(ctx, agent); }
  };
  if (reset) agent.reset = (...args) => { records.delete(session); return reset(...args); };
  return agent;
}


// The header's quota gauges, for the room's and the worker's providers: refreshed every minute and
// after each turn. screen.quota is null when the meter can't be read.
async function refreshQuota(ctx, quota) {
  quota ??= await ctx.usage.fetchQuota();
  const providers = [...new Set([...ctx.room.agents, ctx.worker].map((a) => a.provider))];
  ctx.screen.quota = quota ? ctx.usage.quotaGauges(quota, providers) : null;
  // When the meter measured these values, and when the room last asked it.
  const failed = Object.fromEntries(providers.filter((p) => quota?.[p === 'agy' ? 'antigravity' : p]?.refreshFailed).map((p) => [p, true]));
  ctx.screen.quotaAt = {
    measured: quota?.last_update ?? null,
    providers: Object.fromEntries(providers.map((p) => [p, quota?.[p === 'agy' ? 'antigravity' : p]?.updated_at ?? null])),
    ...(Object.keys(failed).length ? { failed } : {}),
    checked: new Date().toISOString(),
  };
  toScreen(ctx, { type: 'quota', gauges: ctx.screen.quota, at: ctx.screen.quotaAt });
  return quota;
}

// After a turn: its provider's entry in the shared quota cache (a Claude turn's own reading, the
// Codex rollouts, agy's /usage), then every open room's gauges, without waiting for the 120 s poll.
// Not with an HTTP meter (AGENT_ROOM_METER), which the cache doesn't feed.
function turnQuota(ctx, agent) { return feedQuota(ctx, agent.provider, agent.lastQuota); }
function feedQuota(ctx, provider, reading) {
  const hub = hubOf(ctx), usage = ctx.usage;
  if (!hub.quotaCache || !usage?.refreshProviderQuota || usage.METER_URL) return Promise.resolve();
  return usage.refreshProviderQuota(provider, reading, hub.quotaCache)
    .then(() => refreshAllQuotas(hub)).catch(() => {});
}
const refreshAllQuotas = (hub) => Promise.all(loadedRooms(hub).map((r) => refreshQuota(r).catch(() => null)));
// Asks these providers' CLIs directly, in parallel; each answer updates every open room's gauges at
// once. Nothing with an HTTP meter. The poll, auto dev's quota check and Check now use it.
async function queryQuotas(hub, providers) {
  const usage = loadedRooms(hub)[0]?.usage;
  if (!hub.quotaCache || !usage?.queryProviderQuota || usage.METER_URL) return;
  await Promise.all(providers.map((p) => usage.queryProviderQuota(p, hub.quotaCache).then(() => refreshAllQuotas(hub)).catch(() => {})));
}
// The 2-minute poll: what the last turns left on disk (and agy's /usage), then a direct query of each
// Claude or Codex provider a loaded room uses whose reading is still too old.
async function pollQuotas(hub, usage) {
  await usage.refreshQuotaCache(hub.quotaCache);
  const used = new Set(loadedRooms(hub).flatMap(providersOf));
  await queryQuotas(hub, ['claude', 'codex'].filter((p) => used.has(p) && usage.quotaQueryDue(p, hub.quotaCache)));
}

// The monitor panel's warnings (see docs/reference/Providers.md, "Provider health and monitoring"), checked once per server: each provider's
// login at startup and every 10 minutes, the record of programs for leftovers at startup and every
// minute. Each room's panel shows its own part (monitorView). The timers call through the hub, so
// after a reload they run the new code.
const LOGIN_EVERY_MS = 10 * 60_000, LEFTOVERS_EVERY_MS = 60_000;
const loadedRooms = (hub) => [...hub.rooms.values()].filter((r) => r.room && r.usage);
const providersOf = (ctx) => [...new Set([...ctx.room.agents, ctx.worker].map((a) => a.provider))];
function watchMonitor(ctx) {
  const hub = hubOf(ctx);
  hub.monitor ??= { login: {}, leftovers: [] };
  hub.monitor.errors ??= { login: {}, leftovers: null, cli: {} };
  hub.monitor.cli ??= {};
  hub.checkLogins = (all, requested) => checkLogins(hub, all, requested);
  hub.checkLeftovers = () => checkLeftovers(hub);
  if (ctx.usage.useQuotaCache) {
    hub.quotaCache ??= { value: null };
    ctx.usage.useQuotaCache(hub.quotaCache);
    hub.refreshQuotaCache = () => pollQuotas(hub, ctx.usage);
    if (!hub.quotaCacheTimer && !ctx.usage.METER_URL) {
      hub.refreshQuotaCache();
      hub.quotaCacheTimer = setInterval(() => hub.refreshQuotaCache(), 120_000).unref();
    }
  }
  ctx.showMonitor = () => showMonitor(ctx);
  // The latest startup summary, sent again to pages that connect later (screen-events.mjs).
  if (ctx.screen) ctx.screen.startup = hub.startupSummary ?? null;
  if (!hub.monitorTimers) {
    hub.monitor.nextLogin = new Date(Date.now() + LOGIN_EVERY_MS).toISOString();
    hub.monitor.nextLeftovers = new Date(Date.now() + LEFTOVERS_EVERY_MS).toISOString();
    hub.monitorTimers = [setInterval(() => { hub.monitor.nextLogin = new Date(Date.now() + LOGIN_EVERY_MS).toISOString(); hub.checkLogins(true); }, LOGIN_EVERY_MS).unref(),
      setInterval(() => { hub.monitor.nextLeftovers = new Date(Date.now() + LEFTOVERS_EVERY_MS).toISOString(); hub.checkLeftovers(); }, LEFTOVERS_EVERY_MS).unref()];
    hub.checkLeftovers();
  }
  hub.checkLogins(false);
}
const errorAt = (err) => ({ message: err?.message ?? String(err), at: new Date().toISOString() });
// Preserve the last success separately from the latest failure, including unreadable login output.
async function checkLogins(hub, all, requested, options) {
  const rooms = loadedRooms(hub);
  if (!rooms.length) return;
  const providers = (requested ?? [...new Set(rooms.flatMap(providersOf))]).filter((p) => all || !(p in hub.monitor.login));
  await Promise.all(providers.map(async (p) => {
    try {
      const result = await rooms[0].usage.checkLogin(p, undefined, options), checked = new Date().toISOString();
      if (result.state === 'unknown') hub.monitor.errors.login[p] = { message: result.error, at: checked };
      else hub.monitor.login[p] = { ...result, checked };
      hub.monitor.loginCurrent ??= {};
      hub.monitor.loginCurrent[p] = { ...result, checked };
    } catch (err) {
      hub.monitor.errors.login[p] = errorAt(err);
      (hub.monitor.loginCurrent ??= {})[p] = { state: 'unknown', error: hub.monitor.errors.login[p].message, checked: hub.monitor.errors.login[p].at };
    }
  }));
  for (const r of loadedRooms(hub)) showMonitor(r);
}
async function checkLeftovers(hub) {
  const rooms = loadedRooms(hub);
  if (!rooms.length) return;
  try {
    const tracked = new Set(rooms.flatMap((r) => [...(r.programs?.running ?? [])].map((p) => p.pid)));
    hub.monitor.leftovers = await rooms[0].findLeftovers(tracked);
    hub.monitor.leftoversChecked = new Date().toISOString();
  } catch (err) { hub.monitor.errors.leftovers = errorAt(err); }
  for (const r of loadedRooms(hub)) showMonitor(r);
}
const commandOutput = (command, args) => new Promise((resolve, reject) => execFile(command, args, { timeout: 20_000 }, (err, out) => err ? reject(err) : resolve(String(out).trim())));
async function checkCli(hub, provider, run = commandOutput) {
  let path;
  try {
    path = await run('which', [provider]);
    const version = await run(path, ['--version']);
    hub.monitor.cli[provider] = { path, version, checked: new Date().toISOString() };
  } catch (err) { hub.monitor.errors.cli[provider] = { ...errorAt(err), path: path ?? null }; }
}
// A diagnostic is a fresh provider invocation, separate from every agent's session and rulebook.
async function runPromptTest(ctx, provider, model, runner, parsers, { scheduled = false } = {}) {
  const hub = hubOf(ctx);
  if (!['claude', 'codex', 'agy'].includes(provider) || typeof model !== 'string') throw new Error('Choose a provider and model.');
  if (!scheduled) {
    const configured = loadedRooms(hub).flatMap((r) => { const s = currentSettings(r); return [...s.agents, s.worker]; });
    if (model && !configured.some((a) => a.provider === provider && a.model === model)) throw new Error('Choose a model configured on this server.');
    hub.promptRunning ??= new Set();
    if (hub.promptRunning.has(provider)) throw new Error('A prompt test for this provider is already running.');
    hub.promptRunning.add(provider);
  }
  const started = Date.now(), at = new Date(started).toISOString();
  let dir, reply = '', error = null, quota = null;
  try {
    dir = mkdtempSync(join(tmpdir(), 'agent-room-prompt-test-'));
    let args;
    if (provider === 'claude') {
      args = ['-p', ...parsers.CLAUDE_STREAM, '--no-session-persistence', '--strict-mcp-config'];
      if (model) args.push('--model', model);
      args.push('--tools', '');
    } else if (provider === 'codex') {
      args = ['exec', '--json', '--skip-git-repo-check'];
      if (!scheduled) args.push('--ephemeral');
      args.push('-s', 'read-only', '-c', 'web_search="disabled"');
      if (model) args.push('-m', model);
      args.push('-');
    } else {
      args = ['--output-format', 'json', '--sandbox'];
      if (model) args.push('--model', model);
    }
    const output = await runner(provider, args, { input: 'Reply with exactly OK.', cwd: dir, timeoutMs: 30_000, agent: 'prompt test' });
    if (provider === 'claude') {
      const parsed = parsers.parseClaudeStream(output), { result } = parsed;
      quota = parsed.quota ?? null;
      // Its init event's permission mode: Claude's live report for the permission check.
      if (!scheduled && parsed.permissionMode) (hub.permissionLive ??= {}).claude = { mode: parsed.permissionMode, at };
      if (result.is_error) throw new Error(`claude: ${result.result || 'test failed'}`);
      reply = String(result.result ?? '').trim();
    } else if (provider === 'codex') reply = parsers.parseCodexEvents(output).text;
    else reply = parsers.parseAgyOutput(output).text;
    if (!reply) throw new Error(`${provider}: no reply`);
  } catch (err) { error = err?.message || String(err); }
  finally {
    try { if (dir) rmSync(dir, { recursive: true, force: true }); }
    catch (err) { error = [error, `Could not remove temporary folder: ${err.message}`].filter(Boolean).join('; '); }
    if (!scheduled) hub.promptRunning.delete(provider);
  }
  const result = { provider, model, at, durationMs: Date.now() - started, outcome: error ? 'failed' : 'ok', reply: reply.slice(0, 200), error };
  if (scheduled) {
    if (provider === 'codex' || quota) await feedQuota(ctx, provider, quota);
    return result;
  }
  hub.promptResults ??= new Map();
  if (!hub.promptResults.has(provider)) hub.promptResults.set(provider, new Map());
  hub.promptResults.get(provider).set(model, result);
  // Claude's reply carries its quota reading: the gauges need not wait for a turn or the poll.
  if (quota) await feedQuota(ctx, 'claude', quota);
  updateStartupSummary(hub);
  return result;
}
// Capability tests (docs/reference/Providers.md, "Provider health and monitoring"): run only on explicit click, one run at a time,
// separate from Check now, startup checks and scheduled checks. Keeps results in memory only.
const CAPABILITY_TIMEOUT_MS = 90_000;
async function runCapabilityTest(ctx, runner, parsers, { timeoutMs = CAPABILITY_TIMEOUT_MS, probeBaseUrl, fetchPublicIp = defaultFetchPublicIp } = {}) {
  const hub = hubOf(ctx);
  if (hub.capabilityRunning) throw new Error('A capability test is already running.');
  hub.capabilityRunning = true;
  hub.capabilityProbes = new Map();
  for (const r of loadedRooms(hub)) showMonitor(r);
  const probed = new Map();
  let quota = null;
  const baseUrl = probeBaseUrl ?? (hub.server?.address()?.port ? `http://127.0.0.1:${hub.server.address().port}` : null);
  try {
    const tasks = [];
    const browserProviders = ['claude', 'codex', 'agy'].filter((p) => launchCapabilities?.[p]?.browser);
    for (const provider of browserProviders) {
      tasks.push((async () => {
        const started = Date.now(), at = new Date(started).toISOString();
        if (!baseUrl) {
          probed.set(`${provider}:browser`, { provider, capability: 'browser', outcome: 'failed',
            error: 'No HTTP server is listening for the capability probe.', at, durationMs: Date.now() - started });
          return;
        }
        const code = randomBytes(16).toString('hex');
        const probe = { kind: 'browser', code, opened: false, clicked: false };
        hub.capabilityProbes.set(code, probe);
        const probeUrl = `${baseUrl.replace(/\/+$/, '')}${PROBE_PREFIX}${code}`;
        const prompt = provider === 'claude'
          ? `Open ${probeUrl} in a new background browser tab (background: true), click the button on that page, then close that tab.`
          : `Using your browser MCP tools (not the shell), open ${probeUrl} in a new background browser tab (background: true), click the button on that page, then close that tab.`;
        const args = provider === 'claude'
          ? ['-p', ...parsers.CLAUDE_STREAM, '--no-session-persistence', '--mcp-config', parsers.CLAUDE_MCP_CONFIG, '--strict-mcp-config',
            '--allowedTools', 'ToolSearch', parsers.CLAUDE_CHROME_TOOL, '--tools', 'ToolSearch']
          : provider === 'codex'
            ? ['exec', ...parsers.CODEX_ROOM_ARGS, ...(parsers.CODEX_CHROME_ARGS ?? []), '--ephemeral', '-']
            : [...parsers.AGY_ROOM_ARGS];
        const env = provider === 'claude' ? undefined : { ...process.env, AGENT_ROOM_CHROME: '1' };
        let dir, runError = null;
        try {
          dir = mkdtempSync(join(tmpdir(), `agent-room-capability-test-${provider}-browser-`));
          const output = await runner(provider, args, { input: prompt, cwd: dir, ...(env && { env }), timeoutMs, agent: 'capability test' });
          if (provider === 'claude' && parsers.parseClaudeStream) {
            try {
              const parsed = parsers.parseClaudeStream(output);
              quota = parsed.quota ?? null;
              if (parsed.result?.is_error) runError = `claude: ${parsed.result.result || 'probe failed'}`;
            } catch {}
          } else if (provider === 'codex' && parsers.parseCodexEvents) {
            parsers.parseCodexEvents(output);
          } else if (provider === 'agy' && parsers.parseAgyOutput) {
            parsers.parseAgyOutput(output);
          }
        } catch (err) { runError = err?.message || String(err); }
        finally {
          hub.capabilityProbes?.delete(code);
          try { if (dir) rmSync(dir, { recursive: true, force: true }); }
          catch (err) { runError = [runError, `Could not remove temporary folder: ${err.message}`].filter(Boolean).join('; '); }
        }
        // Only the server receiving the button click with this run's code proves browser use;
        // the agent's reply is not evidence.
        const outcome = probe.clicked ? 'passed' : 'failed';
        let error = null;
        if (!probe.clicked) {
          const reason = probe.opened ? 'page opened, button not clicked' : 'page never opened';
          error = runError ? `${reason} (${runError})` : reason;
        }
        probed.set(`${provider}:browser`, { provider, capability: 'browser', outcome, error, at, durationMs: Date.now() - started });
      })());
    }
    const networkProviders = ['codex', 'agy'].filter((p) => launchCapabilities?.[p]?.network);
    const serverIpPromise = networkProviders.length
      ? Promise.resolve().then(() => fetchPublicIp()).then((ip) => ({ ip: String(ip ?? '').trim(), error: null }),
          (err) => ({ ip: null, error: err?.message || String(err) }))
      : null;
    for (const provider of networkProviders) {
      tasks.push((async () => {
        const started = Date.now(), at = new Date(started).toISOString();
        const code = baseUrl ? randomBytes(16).toString('hex') : null;
        const probe = code ? { kind: 'network', code, fetched: false } : null;
        if (probe) hub.capabilityProbes.set(code, probe);
        const probeUrl = code ? `${baseUrl.replace(/\/+$/, '')}${PROBE_PREFIX}${code}` : null;
        const prompt = probeUrl
          ? `Use your shell to do two fetches: (1) fetch ${probeUrl} (a local URL on this machine), and (2) fetch ${PUBLIC_IP_URL}. In your final reply, include a line "PUBLIC_IP: <the body>" with the trimmed response from ${PUBLIC_IP_URL}, or "PUBLIC_ERROR: <the error>" if fetching ${PUBLIC_IP_URL} failed.`
          : `Use your shell to fetch ${PUBLIC_IP_URL}. In your final reply, include a line "PUBLIC_IP: <the body>" with the trimmed response from ${PUBLIC_IP_URL}, or "PUBLIC_ERROR: <the error>" if fetching ${PUBLIC_IP_URL} failed.`;
        const args = provider === 'codex'
          ? ['exec', ...parsers.CODEX_ROOM_ARGS, '--ephemeral', '-']
          : [...parsers.AGY_ROOM_ARGS];
        let dir, reply = '', runError = null;
        try {
          dir = mkdtempSync(join(tmpdir(), `agent-room-capability-test-${provider}-`));
          const output = await runner(provider, args, { input: prompt, cwd: dir, timeoutMs, agent: 'capability test' });
          reply = provider === 'codex' ? parsers.parseCodexEvents(output).text : parsers.parseAgyOutput(output).text;
        } catch (err) { runError = err?.message || String(err); }
        finally {
          if (code) hub.capabilityProbes?.delete(code);
          try { if (dir) rmSync(dir, { recursive: true, force: true }); }
          catch (err) { runError = [runError, `Could not remove temporary folder: ${err.message}`].filter(Boolean).join('; '); }
        }
        const durationMs = Date.now() - started;
        // Local: passes only when the server received a GET of this provider's code; reply is not evidence.
        if (!probe) {
          probed.set(`${provider}:network:local`, { provider, capability: 'network', scope: 'local', outcome: 'failed',
            error: 'No HTTP server is listening for the capability probe.', at, durationMs });
        } else {
          const localOutcome = probe.fetched ? 'passed' : 'failed';
          const localError = probe.fetched ? null : (runError ? `local probe URL was never fetched (${runError})` : 'local probe URL was never fetched');
          probed.set(`${provider}:network:local`, { provider, capability: 'network', scope: 'local', outcome: localOutcome, error: localError, at, durationMs });
        }
        // Public: compare agent's PUBLIC_IP with server's reference fetch of api.ipify.org.
        const serverRef = await serverIpPromise;
        const { ip: agentIp, error: agentError } = parsePublicIpReply(reply);
        let pubOutcome, pubError = null;
        if (agentError && !agentIp) {
          pubOutcome = 'failed';
          pubError = agentError;
        } else if (agentIp) {
          if (serverRef.error || !serverRef.ip) {
            pubOutcome = 'could_not_verify';
            pubError = `server fetch failed (${serverRef.error || 'empty response'}); agent saw ${agentIp}`;
          } else if (agentIp === serverRef.ip) {
            pubOutcome = 'passed';
          } else {
            pubOutcome = 'could_not_verify';
            pubError = `IP mismatch: agent saw ${agentIp}, server saw ${serverRef.ip}`;
          }
        } else {
          pubOutcome = 'could_not_verify';
          pubError = runError ?? (serverRef.error ? `no PUBLIC_IP or PUBLIC_ERROR in reply; server fetch failed (${serverRef.error})` : 'no PUBLIC_IP or PUBLIC_ERROR in reply');
        }
        probed.set(`${provider}:network:public`, { provider, capability: 'network', scope: 'public', outcome: pubOutcome, error: pubError, at, durationMs });
      })());
    }
    await Promise.all(tasks);
    const results = capabilityRows(launchCapabilities, probed);
    hub.capabilityResults = { at: new Date().toISOString(), results };
    if (quota) await feedQuota(ctx, 'claude', quota);
    return hub.capabilityResults;
  } finally {
    hub.capabilityProbes = null;
    hub.capabilityRunning = false;
    for (const r of loadedRooms(hub)) showMonitor(r);
  }
}
// Each provider's permission configuration, read afresh (Check now and the startup checks).
async function checkPermissions(hub) {
  const rooms = loadedRooms(hub), perms = rooms[0]?.permissions;
  if (!perms) return;
  hub.monitor.permissions ??= {};
  for (const p of PROVIDERS) hub.monitor.permissions[p] = { config: perms.read(p), checked: new Date().toISOString() };
}
function permissionReports(hub) {
  const perms = loadedRooms(hub)[0]?.permissions;
  if (!perms || !hub.monitor?.permissions) return null;
  return Object.fromEntries(PROVIDERS.map((p) => [p, { ...perms.report(p, hub.monitor.permissions[p]?.config, hub.permissionLive?.[p] ?? null), checked: hub.monitor.permissions[p]?.checked ?? null }]));
}
function healthView(ctx) {
  const hub = hubOf(ctx), m = hub.monitor;
  const rooms = loadedRooms(hub);
  const catalogs = { claude: { models: claudeModels, loaded: true, error: null }, codex: codexModels.status(), agy: agyModels.status() };
  const configured = (settings) => [...settings.agents.map((a) => ({ ...a, role: 'member' })), { ...settings.worker, role: 'worker' }]
    .map((a) => ({ ...a, alignment: modelAlignment(a.model, catalogs[a.provider]) }));
  const defaults = readDefaults();
  const sessions = rooms.map((r) => {
    const view = sessionView(r);
    const entry = (agent, role, key) => ({ ...agent, role, lastTurn: r.turnRecords?.get(r.sessions.get(key)) ?? null });
    return { room: r.cwd, board: folderOf(r), agents: [
      ...view.agents.map((a) => entry(a, 'member', a.name)), entry(view.worker, 'worker', `worker:${view.worker.name}`) ] };
  });
  return { promptResults: [...(hub.promptResults?.values() ?? [])].flatMap((results) => [...results.values()]),
    promptRunning: [...(hub.promptRunning ?? [])],
    capabilities: { running: !!hub.capabilityRunning, checked: hub.capabilityResults?.at ?? null,
      results: hub.capabilityResults?.results ?? capabilityRows(launchCapabilities) },
    sessions, scheduledProviders: [...new Set(rooms.flatMap(providersOf))], catalogs,
    configured: rooms.map((r) => ({ room: r.cwd, board: folderOf(r), agents: configured(currentSettings(r)).map((a) => ({ ...a, enabled: a.role === 'worker' || !(r.state.disabledAgents ?? []).includes(a.name) })) })),
    defaults: defaults ? configured(defaults) : null, diagnostics: m.diagnostics ?? null, permissions: permissionReports(hub), login: m.login, loginCurrent: m.loginCurrent ?? {}, cli: m.cli, errors: m.errors,
    leftovers: m.leftovers, leftoversChecked: m.leftoversChecked, nextLogin: m.nextLogin, nextLeftovers: m.nextLeftovers,
    running: loadedRooms(hub).flatMap((r) => [...(r.programs?.running ?? [])].map((p) => ({ pid: p.pid, provider: p.provider, ...p.monitorInfo }))),
    quota: loadedRooms(hub).map((r) => ({ room: r.cwd, reachable: r.screen.quota === undefined ? null : r.screen.quota !== null, ...r.screen.quotaAt })) };
}
// `diagnostics`: Check now only (not the startup checks), which also queries every provider's quota
// directly and runs checkDiagnostics.
async function checkProviderHealth(ctx, { diagnostics = false } = {}) {
  const hub = hubOf(ctx);
  codexModels();
  await Promise.all([agyModels.refresh(), checkLogins(hub, true, ['claude', 'codex', 'agy'], { authMode: diagnostics }), checkLeftovers(hub), checkPermissions(hub),
    ...['claude', 'codex', 'agy'].map((p) => checkCli(hub, p)),
    (diagnostics ? queryQuotas(hub, PROVIDERS) : Promise.resolve()).then(() => refreshAllQuotas(hub))]);
  if (diagnostics) await checkDiagnostics(hub);
  updateStartupSummary(hub);
  return healthView(ctx);
}
// Each diagnostic keeps { result, checked, error }: a failed rerun records its error and keeps the
// previous result with its own time. Runs after the login and leftovers checks it reads.
async function checkDiagnostics(hub, { run = execText, env = process.env, home = homedir(), exists = existsSync } = {}) {
  const rooms = loadedRooms(hub);
  const d = hub.monitor.diagnostics ??= { processes: {}, launch: Object.fromEntries(PROVIDERS.map((p) => [p, { executables: {}, configFolder: {}, env: {}, authMode: {} }])) };
  const attempt = async (slot, fn) => {
    try { Object.assign(slot, { result: await fn(), checked: new Date().toISOString(), error: null }); }
    catch (err) { slot.error = errorAt(err); }
  };
  const recorded = () => new Set([...rooms.flatMap((r) => [...(r.programs?.running ?? [])].map((p) => p.pid)),
    ...(hub.monitor.leftovers ?? []).map((l) => l.pid), ...(rooms[0]?.recordedPids?.() ?? [])]);
  await Promise.all([
    attempt(d.processes, async () => parseProcesses(await run('ps', ['-axo', 'pid=,pgid=,etime=,tty=,comm=']), recorded())),
    ...PROVIDERS.flatMap((p) => { const l = d.launch[p]; return [
      // `which` exits 1 when nothing matches; the first path is the one agent-room's spawn finds.
      attempt(l.executables, async () => [...new Set((await run('which', ['-a', p], { ok: [1] })).split('\n').map((x) => x.trim()).filter(Boolean))]),
      attempt(l.configFolder, async () => { const path = configFolder(p, env, home); return { path, exists: exists(path) }; }),
      attempt(l.env, async () => AUTH_ENV[p].filter((name) => !!env[name])),
      // Only what checkLogin's status command said; agy's login is not monitored.
      p !== 'agy' && attempt(l.authMode, async () => {
        const login = hub.monitor.loginCurrent?.[p];
        if (!login || login.state === 'unknown') throw new Error('login status not read');
        return login.authMode ?? 'unknown';
      })]; })]);
}

// Startup diagnostics (docs/reference/Providers.md, "Provider health and monitoring"): once per server start or Restart, after the restored
// rooms have loaded (cli.mjs; not on Reload), everything Check now does plus one Test prompt per
// provider with its CLI default model, in the background.
const PROVIDERS = ['claude', 'codex', 'agy'];
async function startupChecks(hub, health = checkProviderHealth) {
  const rooms = loadedRooms(hub);
  if (!rooms.length || hub.startupChecks) return;
  const ctx = rooms[0];
  hub.startupChecks = 'running';
  await Promise.all([health(ctx).catch(() => null),
    ...PROVIDERS.map((p) => ctx.testPrompt(ctx, p, '').catch(() => null))]);
  hub.startupChecks = 'done';
  updateStartupSummary(hub, true);
}
// What the startup summary counts as a problem, from the latest results (so a later Check now or
// Test prompt can resolve it). An error counts while no success is newer.
function startupProblems(hub) {
  const m = hub.monitor ?? {}, errors = m.errors ?? {}, rooms = loadedRooms(hub);
  const current = (err, ok) => !!err?.at && !(ok && ok >= err.at);
  const problems = [];
  for (const p of ['claude', 'codex']) if ((m.loginCurrent?.[p] ?? m.login?.[p])?.state !== 'ok') problems.push(`${p} login`);
  for (const p of PROVIDERS) if (current(errors.cli?.[p], m.cli?.[p]?.checked)) problems.push(`${p} CLI`);
  const catalogs = { codex: codexModels.status(), agy: agyModels.status() };
  const settings = [...rooms.map((r) => currentSettings(r)), readDefaults()].filter(Boolean);
  for (const p of ['codex', 'agy']) {
    if (!catalogs[p].loaded) problems.push(`${p} model list`);
    else if (settings.some((s) => [...s.agents, s.worker].some((a) => a.provider === p && modelAlignment(a.model, catalogs[p]) === 'not in list'))) problems.push(`${p} model not in list`);
  }
  if (current(errors.leftovers, m.leftoversChecked)) problems.push('leftovers check');
  const reports = permissionReports(hub);
  for (const p of PROVIDERS) if (reports && reports[p].state !== 'ok') problems.push(`${p} permission mode`);
  for (const p of PROVIDERS) {
    const latest = [...(hub.promptResults?.get(p)?.values() ?? [])].sort((a, b) => (a.at < b.at ? 1 : -1))[0];
    if (latest?.outcome === 'failed') problems.push(`${p} test prompt`);
  }
  return problems;
}
// One line in every open room's System messages when the startup checks find problems (none when
// all pass). Kept in hub.startupSummary for pages that connect later; a later Check now or Test
// prompt updates it, or clears it once the problems are resolved.
function updateStartupSummary(hub, first = false) {
  if (hub.startupChecks !== 'done') return;
  const before = hub.startupSummary ?? null;
  if (!first && before === null) return;
  const problems = startupProblems(hub), n = problems.length;
  const text = n ? `Startup checks: ${n} problem${n === 1 ? '' : 's'} (${problems.join(', ')}) · see Providers` : null;
  hub.startupSummary = text;
  if (text === before) return;
  const shown = text ?? 'Startup checks: the problems are resolved';
  console.log(shown);
  for (const r of loadedRooms(hub)) {
    if (r.screen) r.screen.startup = text;
    toScreen(r, { type: 'note', text: shown, error: !!text });
  }
}
// What this room's panel shows, per provider: its login, how many of this room's programs are in its
// procs, and the leftovers of this room, or of a room not open on this server. A provider with a
// leftover is shown even when no agent of this room uses it.
function monitorView(ctx) {
  const hub = hubOf(ctx);
  const open = new Set(loadedRooms(hub).map((r) => r.cwd));
  const leftovers = (hub.monitor?.leftovers ?? []).filter((l) => l.room === ctx.cwd || !open.has(l.room));
  const running = [...(ctx.programs?.running ?? [])];
  const view = {};
  for (const p of new Set([...providersOf(ctx), ...leftovers.map((l) => l.provider)])) {
    view[p] = { login: hub.monitor?.loginCurrent?.[p] ?? hub.monitor?.login[p] ?? null, running: running.filter((r) => r.provider === p).length,
      leftovers: leftovers.filter((l) => l.provider === p), inRoom: providersOf(ctx).includes(p) };
  }
  return view;
}
function showMonitor(ctx) {
  if (!ctx.screen || !ctx.room) return;
  ctx.screen.monitor = monitorView(ctx);
  toScreen(ctx, { type: 'monitor', monitor: ctx.screen.monitor });
}


return { monitorAgentTurns, refreshQuota, queryQuotas, watchMonitor, checkLogins, checkLeftovers, checkCli,
  runPromptTest, runCapabilityTest, healthView, checkProviderHealth, checkDiagnostics, monitorView, showMonitor, startupChecks, startupProblems, checkPermissions };
}
