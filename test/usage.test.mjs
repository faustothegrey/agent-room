import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chmod, mkdtemp, mkdir, writeFile, readFile, utimes, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addUsage, agentUsageLine, checkLogin, checkQuotaFloor, fetchQuota, parseClaudeAuth, parseCodexLogin, formatUsage, quotaGauges, quotaSummary, usageReport, readClaudeQuota, readCodexQuota, parseAgyQuota, refreshQuotaCache, useQuotaCache, claudeStreamQuota, refreshProviderQuota, parseClaudeUsage, parseCodexRateLimits, queryClaudeQuota, queryCodexQuota, queryProviderQuota, quotaQueryDue } from '../src/usage.mjs';

// The shape the quota meter returned on 2026-10-20 (trimmed).
const QUOTA = {
  claude: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { current_session: { used_percent: 70, resets: '2:20pm' }, current_week_all_models: { used_percent: 31, resets: 'Oct 21 at 9am' } } },
  codex: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { five_hour_limit: { used_percent: 20, resets: '13:44' }, weekly_limit: { used_percent: 3, resets: '07:44 on 27 Oct' } } },
  last_update: '2026-10-20 13:44:46',
};

test('totals add up turn by turn; cost only when some turn had one', () => {
  let t = addUsage(undefined, { input: 1000, cached: 400, output: 50, cost: 0.01 });
  t = addUsage(t, { input: 3200, cached: 0, output: 70, cost: 0.02 });
  t = addUsage(t, null);
  assert.deepEqual({ ...t, cost: +t.cost.toFixed(2) }, { turns: 2, input: 4200, cached: 400, output: 120, cost: 0.03 });
  assert.equal(addUsage(undefined, { input: 5, cached: 0, output: 1 }).cost, undefined);
  assert.equal(formatUsage(t), '4.2k in · 120 out · $0.03');
  assert.equal(formatUsage({ input: 999, cached: 0, output: 5 }), '999 in · 5 out');
});

test('quota summary covers only the room\'s providers, and skips unavailable ones', () => {
  assert.equal(quotaSummary(QUOTA, ['claude', 'codex']), 'claude 70% 5h / 31% week · codex 20% 5h / 3% week');
  assert.equal(quotaSummary(QUOTA, ['codex']), 'codex 20% 5h / 3% week');
  assert.equal(quotaSummary({ ...QUOTA, claude: { ok: false } }, ['claude', 'codex']), 'codex 20% 5h / 3% week');
  assert.equal(quotaSummary(null, ['claude']), '');
});

test('the /usage report lists each agent and the quotas, or says the meter is unreachable', () => {
  const agents = [{ name: 'Claude', provider: 'claude' }, { name: 'Codex', provider: 'codex' }];
  const totals = { Claude: { turns: 2, input: 4200, cached: 400, output: 120, cost: 0.03 } };
  const report = usageReport({ totals, agents, quota: QUOTA });
  assert.match(report, /Claude +2 turns · 4\.2k in \(400 cached\) · 120 out · \$0\.03 at API prices/);
  assert.match(report, /Codex +no turns yet/);
  assert.match(report, /claude +5h 70% used \(at 20 Oct 14:20\) · week 31% used/);
  assert.match(report, /updated 2026-10-20 13:44:46/);
  assert.match(usageReport({ totals, agents, quota: null, url: 'http://x' }), /meter at http:\/\/x is not reachable/);
});

test('fetchQuota reads the meter, and returns null when it is down', async () => {
  const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(QUOTA)); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await fetchQuota(url), QUOTA);
  server.close();
  assert.equal(await fetchQuota(url, 500), null);
});

test('quota gauges: one per window, for the room\'s providers only, in their order', () => {
  const quota = {
    claude: { ok: true, parsed: { current_session: { used_percent: 20, resets: '2:59pm' }, current_week_all_models: { used_percent: 6 } } },
    codex: { ok: true, parsed: { five_hour_limit: { used_percent: 8, resets: '13:31' }, weekly_limit: { used_percent: 26 } } },
    last_update: '2026-10-20 12:00:00',
  };
  assert.deepEqual(quotaGauges(quota, ['codex', 'claude']), [
    { provider: 'codex', label: '5h', used: 8, resets: '20 Oct 13:31' },
    { provider: 'codex', label: 'week', used: 26, resets: null },
    { provider: 'claude', label: '5h', used: 20, resets: '20 Oct 14:59' },
    { provider: 'claude', label: 'week', used: 6, resets: null },
  ]);
  assert.deepEqual(quotaGauges({ codex: { ok: false } }, ['codex']), []);
});

test('reset dates share a local 24-hour format without changing the clock or zone', () => {
  const cases = [
    ['10:59pm (Europe/Rome)', '2026-11-08 18:00:00', '8 Nov 22:59 (Europe/Rome)'],
    ['3:59am (Europe/Rome)', '2026-11-08 23:05:21', '9 Nov 03:59 (Europe/Rome)'],
    ['Nov 11 at 7:59am (Europe/Rome)', '2026-11-08 23:05:21', '11 Nov 07:59 (Europe/Rome)'],
    ['01:59 on 9 Nov', '2026-11-08 23:05:21', '9 Nov 01:59'],
    ['07:45 on 11 Nov', '2026-11-08 23:05:21', '11 Nov 07:45'],
    ['12am', '2026-12-31 23:00:00', '1 Jan 00:00'],
    ['12pm', '2026-11-08 10:00:00', '8 Nov 12:00'],
    ['13:44', '2026-10-20 13:44:46', '20 Oct 13:44'],
    ['unknown reset', '2026-11-08 23:05:21', 'unknown reset'],
  ];
  for (const [resets, last_update, expected] of cases) {
    const quota = { claude: { ok: true, parsed: { current_session: { used_percent: 20, resets } } }, last_update };
    assert.equal(quotaGauges(quota, ['claude'])[0].resets, expected);
    assert.ok(usageReport({ totals: {}, agents: [{ name: 'A', provider: 'claude' }], quota }).includes('(at ' + expected + ')'));
  }
});

test('claude login: from loginExpiresAt in claude auth status; ending in 2 days or less, expired, logged out, unreadable', () => {
  const now = Date.parse('2026-11-11T10:00:00Z');
  const status = (o) => JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', ...o });
  assert.deepEqual(parseClaudeAuth(status({ loginExpiresAt: '2026-12-08T05:24:23.660Z' }), now), { state: 'ok', expiresAt: '2026-12-08T05:24:23.660Z' });
  assert.equal(parseClaudeAuth(status({ loginExpiresAt: '2026-11-13T10:00:00Z' }), now).state, 'ending');
  assert.equal(parseClaudeAuth(status({ loginExpiresAt: '2026-11-13T10:00:01Z' }), now).state, 'ok');
  assert.equal(parseClaudeAuth(status({ loginExpiresAt: '2026-11-11T09:59:00Z' }), now).state, 'expired');
  assert.deepEqual(parseClaudeAuth(status({}), now), { state: 'ok', expiresAt: null });
  assert.deepEqual(parseClaudeAuth(JSON.stringify({ loggedIn: false }), now), { state: 'out' });
  assert.equal(parseClaudeAuth('Logged in', now).state, 'unknown');
  assert.equal(parseClaudeAuth('Logged in', now).error, 'claude auth status --json: output not JSON');
  assert.equal(parseClaudeAuth('{}', now).state, 'unknown');
  assert.equal(parseClaudeAuth(status({ loginExpiresAt: 'soon' }), now).error, 'claude auth status --json: login expiry unreadable');
});

test('codex login: logged in with no expiry, logged out, or unknown', () => {
  assert.deepEqual(parseCodexLogin('Logged in using ChatGPT\n'), { state: 'ok', expiresAt: null });
  assert.deepEqual(parseCodexLogin('\nNot logged in\n'), { state: 'out' });
  assert.equal(parseCodexLogin('something else').error, 'codex login status: output not recognised');
});

test('checkLogin: a command that fails or times out is unknown, with fixed error; a logged-out exit code still reads', async () => {
  const exec = (result) => (command, args, options, done) => done(...result);
  const missing = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' });
  assert.deepEqual(await checkLogin('codex', exec([missing])), { state: 'unknown', error: 'codex login status: not found' });
  const killed = Object.assign(new Error('timed out'), { code: null, killed: true });
  assert.deepEqual(await checkLogin('claude', exec([killed])), { state: 'unknown', error: 'claude auth status --json: timed out' });
  const denied = Object.assign(new Error('spawn claude EACCES'), { code: 'EACCES' });
  assert.deepEqual(await checkLogin('claude', exec([denied])), { state: 'unknown', error: 'claude auth status --json: failed to run' });
  const out = Object.assign(new Error('exit 1'), { code: 1 });
  assert.deepEqual(await checkLogin('claude', exec([out, '{"loggedIn": false}', ''])), { state: 'out' });
  assert.deepEqual(await checkLogin('codex', exec([null, '', 'Logged in using ChatGPT\n'])), { state: 'ok', expiresAt: null });
  assert.deepEqual(await checkLogin('codex', exec([out, '', 'boom'])), { state: 'unknown', error: 'codex login status: exit 1' });
});


test('agy gauges use Antigravity model windows and hide missing data', () => {
  const quota = { ...QUOTA, antigravity: { ok: true, parsed: { models: [
    { window: 'weekly', used_percent: 12, resets: 'in 12h' }, { window: '5h', used_percent: 5 },
    { window: 'weekly', used_percent: 30, resets: 'in 4h' }, { window: 'other', used_percent: 99 },
    { window: '5h', used_percent: 'bad' },
  ] } } };
  assert.deepEqual(quotaGauges(quota, ['agy']), [
    { provider: 'agy', label: '5h', used: 5, resets: null },
    { provider: 'agy', label: 'week', used: 30, resets: 'in 4h' },
  ]);
  assert.equal(quotaSummary(quota, ['agy']), 'agy 5% 5h / 30% week');
  assert.deepEqual(quotaGauges({ antigravity: { ok: false, parsed: quota.antigravity.parsed } }, ['agy']), []);
  assert.deepEqual(quotaGauges({ antigravity: { ok: true, parsed: {} } }, ['agy']), []);
});

test('agy login is unmonitored without invoking a command', async () => {
  assert.deepEqual(await checkLogin('agy', () => { throw new Error('must not run'); }), { state: 'unmonitored' });
});

test('agy grouped gauges show Gemini and Argon while summaries retain all models', () => {
  const quota = { last_update: '2026-11-14 10:30:00', antigravity: { ok: true, parsed: {
    groups: {
      gemini: { windows: { '5h': { used_percent: 3, resets: '2pm' }, weekly: { used_percent: 10, resets: 'Nov 19 at 3pm' } } },
      argon: { windows: { weekly: { used_percent: 20, resets: 'Nov 20 at 4pm' } } },
      '3p': { windows: { weekly: { used_percent: 80, resets: 'Nov 21 at 5pm' } } },
    },
    models: [ { group: 'gemini', window: '5h', used_percent: 3 }, { group: 'gemini', window: 'weekly', used_percent: 10 },
      { group: 'argon', window: 'weekly', used_percent: 20 }, { group: '3p', window: 'weekly', used_percent: 80, resets: 'Nov 21 at 5pm' } ],
  } } };
  assert.deepEqual(quotaGauges(quota, ['agy']), [
    { provider: 'agy', group: 'gemini', label: '5h', used: 3, resets: '14 Nov 14:00' },
    { provider: 'agy', group: 'gemini', label: 'week', used: 10, resets: '19 Nov 15:00' },
    { provider: 'agy', group: 'argon', label: 'week', used: 20, resets: '20 Nov 16:00' },
  ]);
  assert.equal(quotaSummary(quota, ['agy']), 'agy 3% 5h / 80% week');
  assert.match(usageReport({ totals: {}, agents: [{ name: 'A', provider: 'agy' }], quota }), /agy.*week 80% used/i);
});

test('agentUsageLine formats only the agent\'s own totals and provider quota, with none yet / quota unavailable for missing data', () => {
  const gauges = quotaGauges(QUOTA, ['claude', 'codex']);
  const sameDay = new Date(2026, 9, 20, 14, 0); // 2026-10-20
  const nextDay = new Date(2026, 9, 21, 9, 0);  // 2026-10-21

  // Full line: cumulative totals + own provider's quota + same-day HH:MM meter time; no codex figures.
  const line = agentUsageLine({
    total: { turns: 12, input: 1400000, cached: 1200000, output: 18000, cost: 1.5 },
    provider: 'claude', gauges, measured: QUOTA.last_update, now: sameDay,
  });
  assert.equal(line, '[your reported usage this session: 12 turns, 1400.0k in (1200.0k cached) / 18.0k out · claude quota 70% used 5h / 31% used week, reading 15m old]');
  assert.doesNotMatch(line, /codex|\$/);

  // Singular turn, small counts, and previous-day meter time includes the date.
  assert.equal(
    agentUsageLine({ total: { turns: 1, input: 500, cached: 0, output: 120 }, provider: 'codex', gauges, measured: QUOTA.last_update, now: nextDay }),
    '[your reported usage this session: 1 turn, 500 in (0 cached) / 120 out · codex quota 20% used 5h / 3% used week, reading 1155m old]',
  );

  // Missing usage and/or missing quota: never show zeros for missing data.
  assert.equal(
    agentUsageLine({ total: undefined, provider: 'claude', gauges, measured: null, now: sameDay }),
    '[your reported usage this session: none yet · claude quota 70% used 5h / 31% used week]',
  );
  assert.equal(
    agentUsageLine({ total: { turns: 0, input: 0, cached: 0, output: 0 }, provider: 'agy', gauges, measured: QUOTA.last_update, now: sameDay }),
    '[your reported usage this session: none yet · quota unavailable]',
  );
  assert.equal(
    agentUsageLine({ total: { turns: 2, input: 4200, cached: 400, output: 120 }, provider: 'claude', gauges: null, measured: null }),
    '[your reported usage this session: 2 turns, 4.2k in (400 cached) / 120 out · quota unavailable]',
  );

  // Unavailable session usage (e.g. a detached worker from another discussion) says "usage unavailable", not "none yet".
  assert.equal(
    agentUsageLine({ total: undefined, usageUnavailable: true, provider: 'claude', gauges, measured: QUOTA.last_update, now: sameDay }),
    '[your reported usage this session: usage unavailable · claude quota 70% used 5h / 31% used week, reading 15m old]',
  );
  assert.equal(
    agentUsageLine({ usageUnavailable: true, provider: 'agy', gauges: null, measured: null }),
    '[your reported usage this session: usage unavailable · quota unavailable]',
  );

  // Agy grouped gauges (Gemini and Argon).
  const agyQuota = { last_update: '2026-11-14 10:30:00', antigravity: { ok: true, parsed: {
    groups: {
      gemini: { windows: { '5h': { used_percent: 3 }, weekly: { used_percent: 10 } } },
      argon: { windows: { weekly: { used_percent: 20 } } },
    },
  } } };
  assert.equal(
    agentUsageLine({ total: null, provider: 'agy', gauges: quotaGauges(agyQuota, ['agy']), measured: agyQuota.last_update, now: new Date(2026, 10, 14, 11, 0) }),
    '[your reported usage this session: none yet · agy quota gemini 3% used 5h / 10% used week, argon 20% used week, reading 30m old]',
  );
});

test('checkQuotaFloor: passes above floor, fails below floor on 5h or weekly, and rejects missing or stale meter readings', () => {
  const now = new Date(2026, 9, 20, 13, 50, 0).getTime(); // 5m14s after QUOTA.last_update
  const freshQuota = {
    claude: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { current_session: { used_percent: 40 }, current_week_all_models: { used_percent: 20 } } },
    codex: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { five_hour_limit: { used_percent: 50 }, weekly_limit: { used_percent: 10 } } },
    antigravity: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { groups: {
      gemini: { windows: { '5h': { used_percent: 10 }, weekly: { used_percent: 30 } } },
      argon: { windows: { weekly: { used_percent: 40 } } },
    } } },
    last_update: '2026-10-20 13:44:46',
  };
  assert.deepEqual(checkQuotaFloor(freshQuota, ['claude', 'codex', 'agy'], 50, { now }), { ok: true });
  // Below 50% remaining on 5h (used 51% -> 49% remaining)
  const low5h = { ...freshQuota, claude: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { current_session: { used_percent: 51 }, current_week_all_models: { used_percent: 10 } } } };
  assert.equal(checkQuotaFloor(low5h, ['claude', 'codex'], 50, { now }).ok, false);
  assert.match(checkQuotaFloor(low5h, ['claude', 'codex'], 50, { now }).reason, /claude 5h has 49% remaining \(below 50% floor\)/);
  // Below 50% remaining on weekly (agy argon used 60% -> 40% remaining)
  const lowWeek = { ...freshQuota, antigravity: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { groups: {
    gemini: { windows: { '5h': { used_percent: 10 }, weekly: { used_percent: 10 } } },
    argon: { windows: { weekly: { used_percent: 60 } } },
  } } } };
  assert.equal(checkQuotaFloor(lowWeek, ['agy'], 50, { now }).ok, false);
  assert.match(checkQuotaFloor(lowWeek, ['agy'], 50, { now }).reason, /agy \(argon\) week has 40% remaining/);
  // Missing meter or missing timestamp
  assert.match(checkQuotaFloor(null, ['claude'], 50, { now }).reason, /missing/);
  assert.match(checkQuotaFloor({ ...freshQuota, claude: { ...freshQuota.claude, updated_at: '' } }, ['claude'], 50, { now }).reason, /timestamp is missing/);
  // Stale reading (> 15m old)
  const staleNow = new Date(2026, 9, 20, 14, 5, 0).getTime();
  assert.equal(checkQuotaFloor(freshQuota, ['claude'], 50, { now: staleNow }).ok, false);
  assert.match(checkQuotaFloor(freshQuota, ['claude'], 50, { now: staleNow }).reason, /stale/);
  // Missing provider window
  const missingWeek = { ...freshQuota, codex: { ok: true, updated_at: '2026-10-20 13:44:46', parsed: { five_hour_limit: { used_percent: 10 } } } };
  assert.equal(checkQuotaFloor(missingWeek, ['codex'], 50, { now }).ok, false);
  assert.match(checkQuotaFloor(missingWeek, ['codex'], 50, { now }).reason, /codex weekly quota reading is missing/);
});


test('internal readers preserve provider reading times and parse quota windows', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-test-'));
  try {
    const claude = join(dir, '.claude.json');
    await writeFile(claude, JSON.stringify({ oauthAccount: { accountUuid: 'a' }, cachedUsageUtilization: { accountUuid: 'a', fetchedAtMs: 1700000000000, utilization: { five_hour: { utilization: 20, resets_at: '2023-11-14T22:14:00Z' }, seven_day: { utilization: 30 } } } }));
    const c = await readClaudeQuota(claude);
    assert.equal(c.updated_at, '2023-11-14T22:13:20.000Z');
    assert.equal(c.parsed.current_session.used_percent, 20);
    await mkdir(join(dir, 'sessions'));
    const event = (timestamp, used) => JSON.stringify({ timestamp, payload: { rate_limits: { primary: { used_percent: used, window_minutes: 300 }, secondary: { used_percent: 10, window_minutes: 10080 } } } });
    await writeFile(join(dir, 'sessions', 'a.jsonl'), [event('2026-01-01T00:00:00Z', 20), event('2026-01-02T00:00:00Z', 40)].join('\n'));
    const x = await readCodexQuota(join(dir, 'sessions'));
    assert.equal(x.updated_at, '2026-01-02T00:00:00.000Z');
    assert.equal(x.parsed.five_hour_limit.used_percent, 40);
    const agy = parseAgyQuota({ command: { data: { groups: [{ name: 'Gemini', buckets: [{ id: 'gemini-5h', remaining_fraction: 0.75 }] }] } } }, 1700000000000);
    assert.equal(agy.parsed.groups.gemini.windows['5h'].used_percent, 25);
    assert.equal(agy.updated_at, '2023-11-14T22:13:20.000Z');
    assert.match(checkQuotaFloor({ claude: c, last_update: new Date().toISOString() }, ['claude'], 50, { now: Date.parse('2023-11-14T23:13:20Z') }).reason, /claude.*60m old/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});


test('background quota cache returns immediately while Agy is pending and retains last success', async () => {
  const cache = { value: null }; useQuotaCache(cache);
  let release; const pending = new Promise((resolve) => { release = resolve; });
  const updating = refreshQuotaCache(cache, [async () => ({ ok: true, updated_at: '2026-01-01' }), async () => ({ ok: false }), () => pending]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await fetchQuota()).claude.updated_at, '2026-01-01');
  release({ ok: false }); await updating;
  await refreshQuotaCache(cache, [async () => ({ ok: false }), async () => ({ ok: false }), async () => ({ ok: false })]);
  assert.equal((await fetchQuota()).claude.updated_at, '2026-01-01');
  useQuotaCache({ value: null });
});


test('a Claude turn reading becomes the claude entry, and an older reading never replaces a newer one', async () => {
  const turn = claudeStreamQuota({ received_at: Date.parse('2026-11-27T07:00:00Z'), five_hour: { used_percent: 5, resets_at: 1795780200 }, seven_day: { used_percent: 31.4 } });
  assert.equal(turn.ok, true); assert.equal(turn.source, 'claude-stream'); assert.equal(turn.updated_at, '2026-11-27T07:00:00.000Z');
  assert.equal(turn.parsed.current_session.used_percent, 5);
  assert.equal(turn.parsed.current_session.resets_at, new Date(1795780200 * 1000).toISOString());
  assert.equal(turn.parsed.current_week_all_models.used_percent, 31);
  assert.equal(claudeStreamQuota({ received_at: 1 }).ok, false);
  const cache = { value: null }, used = [];
  const readers = { claude: async () => { used.push('claude'); return { ok: false }; }, codex: async () => { used.push('codex'); return { ok: true, updated_at: '2026-11-27T06:00:00Z' }; }, agy: async () => { used.push('agy'); return { ok: false }; } };
  await refreshProviderQuota('claude', { received_at: Date.parse('2026-11-27T07:00:00Z'), five_hour: { used_percent: 5 } }, cache, readers);
  await refreshProviderQuota('codex', null, cache, readers);
  assert.deepEqual(used, ['codex']); // no reader (and no agy -p /usage) for a Claude turn with a reading
  assert.equal(cache.value.claude.source, 'claude-stream');
  assert.equal(cache.value.codex.updated_at, '2026-11-27T06:00:00Z');
  // An older ~/.claude.json reading is kept out; a newer one replaces the turn reading.
  const old = { ok: true, source: 'claude.json', updated_at: '2026-11-27T06:59:00.000Z', parsed: {} };
  await refreshQuotaCache(cache, [async () => old, async () => ({ ok: false }), async () => ({ ok: false })]);
  assert.equal(cache.value.claude.source, 'claude-stream');
  assert.equal(cache.value.codex.updated_at, '2026-11-27T06:00:00Z');
  await refreshQuotaCache(cache, [async () => ({ ...old, updated_at: '2026-11-27T07:01:00.000Z' }), async () => ({ ok: false }), async () => ({ ok: false })]);
  assert.equal(cache.value.claude.source, 'claude.json');
  await refreshProviderQuota('agy', null, cache, readers);
  assert.deepEqual(used, ['codex', 'agy']);
});

test('Codex reads at most 30 newest files and stops after the first with a valid event', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-files-'));
  try {
    const event = (used) => JSON.stringify({ timestamp: '2026-01-01T00:00:00Z', payload: { rate_limits: { primary: { used_percent: used } } } });
    for (let i = 0; i < 32; i++) {
      const path = join(dir, `${i}.jsonl`);
      await writeFile(path, i === 1 || i === 31 ? event(i) : '{}');
      await utimes(path, new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000));
    }
    const read = [];
    const result = await readCodexQuota(dir, async (path, encoding) => { read.push(path); return readFile(path, encoding); });
    assert.equal(result.parsed.five_hour_limit.used_percent, 31);
    assert.deepEqual(read, [join(dir, '31.jsonl')]);
    await writeFile(join(dir, '31.jsonl'), '{}');
    await utimes(join(dir, '31.jsonl'), new Date(1700000031000), new Date(1700000031000));
    read.length = 0;
    assert.equal((await readCodexQuota(dir, async (path, encoding) => { read.push(path); return readFile(path, encoding); })).ok, false);
    assert.equal(read.length, 30);
    assert.ok(!read.includes(join(dir, '1.jsonl')));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('quota guard rejects a window after its reset until a later reading arrives', async () => {
  const measured = '2026-11-26T12:00:00Z', reset = '2026-11-26T12:05:00Z';
  const quota = { claude: { ok: true, updated_at: measured, parsed: {
    current_session: { used_percent: 20, resets_at: reset }, current_week_all_models: { used_percent: 10 },
  } } };
  assert.equal(checkQuotaFloor(quota, ['claude'], 50, { now: Date.parse('2026-11-26T12:04:00Z') }).ok, true);
  assert.match(checkQuotaFloor(quota, ['claude'], 50, { now: Date.parse('2026-11-26T12:05:00Z') }).reason, /claude 5h.*reset/);
  quota.claude.updated_at = '2026-11-26T12:06:00Z';
  assert.equal(checkQuotaFloor(quota, ['claude'], 50, { now: Date.parse('2026-11-26T12:07:00Z') }).ok, true);
  const http = { codex: { ok: true, updated_at: '2026-11-26 12:00:00', parsed: {
    five_hour_limit: { used_percent: 20 }, weekly_limit: { used_percent: 10, resets: '12:05' },
  } } };
  const server = createServer((req, res) => res.end(JSON.stringify(http)));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const reading = await fetchQuota(`http://127.0.0.1:${server.address().port}`);
    assert.match(checkQuotaFloor(reading, ['codex'], 50, { now: new Date(2026, 10, 26, 12, 6).getTime() }).reason, /codex week.*reset/);
  } finally { server.close(); }
  const agy = { antigravity: { ok: true, updated_at: measured, parsed: { groups: {
    gemini: { windows: { '5h': { used_percent: 1 }, weekly: { used_percent: 1 } } },
    argon: { windows: { weekly: { used_percent: 1, resets_at: reset } } },
  } } } };
  assert.match(checkQuotaFloor(agy, ['agy'], 50, { now: Date.parse('2026-11-26T12:06:00Z') }).reason, /agy \(argon\) week.*reset/);
});

test('auth mode: only known labels, never key text (even short plain tokens); only when asked', async () => {
  const { authModeOf } = await import('../src/usage.mjs');
  const shortTok = 'sk-ant-tok12345';
  assert.equal(authModeOf('claude', '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'), 'claude.ai (firstParty)');
  assert.equal(authModeOf('claude', '{"loggedIn":true,"authMethod":"api_key","apiProvider":"bedrock"}'), 'API key (Bedrock)');
  assert.equal(authModeOf('claude', '{"loggedIn":true,"authMethod":"claude.ai"}'), 'claude.ai');
  assert.equal(authModeOf('claude', '{"loggedIn":true}'), 'unknown');
  assert.equal(authModeOf('claude', JSON.stringify({ loggedIn: true, authMethod: shortTok, apiProvider: 'firstParty' })), 'unknown');
  assert.equal(authModeOf('claude', JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: shortTok })), 'claude.ai');
  assert.equal(authModeOf('claude', '{"authMethod":"sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}'), 'unknown');
  assert.equal(authModeOf('claude', `not json ${shortTok}`), 'unknown');
  assert.equal(authModeOf('codex', '', 'Logged in using ChatGPT\n'), 'ChatGPT');
  assert.equal(authModeOf('codex', '', `Logged in using an API key - ${shortTok}\n`), 'API key');
  assert.equal(authModeOf('codex', '', `Unexpected status ${shortTok}\n`), 'unknown');
  assert.equal(authModeOf('codex', '', 'Not logged in\n'), 'unknown');
  const exec = (result) => (command, args, options, done) => done(...result);
  assert.deepEqual(await checkLogin('codex', exec([null, '', 'Logged in using ChatGPT\n'])), { state: 'ok', expiresAt: null });
  assert.deepEqual(await checkLogin('codex', exec([null, '', 'Logged in using ChatGPT\n']), { authMode: true }), { state: 'ok', expiresAt: null, authMode: 'ChatGPT' });
});

test('background agy probes run detached without a controlling terminal (/dev/tty)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-tty-test-'));
  try {
    const bin = join(dir, 'bin');
    const log = join(dir, 'tty.log');
    const resultPath = join(dir, 'result.json');
    const harness = join(dir, 'harness.mjs');
    await mkdir(bin);
    const fakeAgy = join(bin, 'agy');
    await writeFile(fakeAgy, [
      '#!/bin/sh',
      'if ( : < /dev/tty ) 2>/dev/null; then tty=1; else tty=0; fi',
      'printf \'%s\\t%s\\n\' "$1" "$tty" >> "$AGY_TTY_LOG"',
      'if [ "$1" = "models" ]; then',
      '  printf \'gemini-test\\tGemini Test\\n\'',
      'elif [ "$1" = "-p" ]; then',
      '  printf \'{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini","buckets":[{"id":"gemini-5h","name":"5h","remaining_fraction":0.8}]}]}}}\\n\'',
      'fi',
      '',
    ].join('\n'));
    await chmod(fakeAgy, 0o755);
    await writeFile(harness, [
      'import { execFileSync } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'import { pathToFileURL } from "node:url";',
      'const [usagePath, uiPath, outPath] = process.argv.slice(2);',
      'writeFileSync(outPath, JSON.stringify({ started: true }));',
      'execFileSync("agy", ["control"]);',
      'const { readAgyQuota } = await import(pathToFileURL(usagePath).href);',
      'const { agyModelCatalog } = await import(pathToFileURL(uiPath).href);',
      'const quota = await readAgyQuota();',
      'const catalog = agyModelCatalog();',
      'await catalog.refresh();',
      'writeFileSync(outPath, JSON.stringify({ started: true, quota, catalog: catalog.status() }));',
      '',
    ].join('\n'));

    const usagePath = fileURLToPath(new URL('../src/usage.mjs', import.meta.url));
    const uiPath = fileURLToPath(new URL('../src/ui.mjs', import.meta.url));
    const scriptArgs = process.platform === 'darwin'
      ? ['-q', '/dev/null', process.execPath, harness, usagePath, uiPath, resultPath]
      : ['-q', '-e', '-c', [process.execPath, harness, usagePath, uiPath, resultPath].map((s) => `'${s.replace(/'/g, "'\\''")}'`).join(' '), '/dev/null'];
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}`, AGY_TTY_LOG: log };
    const runResult = await new Promise((resolve) => {
      // stdin must be /dev/null ('ignore'), not a socket/pipe, or macOS script fails tcgetattr with ENOTSUP.
      const child = spawn('script', scriptArgs, { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ err: new Error('script timed out'), stdout, stderr }); }, 15_000);
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', (err) => { clearTimeout(timer); resolve({ err, stdout, stderr }); });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        const err = code === 0 ? null : new Error(`script exited ${code ?? signal}: ${stderr.trim()}`);
        resolve({ err, stdout, stderr });
      });
    });

    let result = null;
    try { result = JSON.parse(await readFile(resultPath, 'utf8')); } catch {}
    if (!result?.started) {
      return t.skip(`could not start a pseudo-terminal with script: ${runResult.err?.message || runResult.stderr || 'unknown error'}`);
    }
    assert.ifError(runResult.err);

    const entries = (await readFile(log, 'utf8')).trim().split('\n').map((line) => line.split('\t'));
    const ttyFor = (cmd) => entries.find(([c]) => c === cmd)?.[1];
    assert.equal(ttyFor('control'), '1', 'positive control under script must be able to open /dev/tty');
    assert.equal(result.quota?.ok, true);
    assert.equal(result.quota.parsed.groups.gemini.windows['5h'].used_percent, 20);
    assert.equal(ttyFor('-p'), '0', 'readAgyQuota must not reach /dev/tty');
    assert.equal(result.catalog?.loaded, true);
    assert.deepEqual(result.catalog.models, [{ id: 'gemini-test', label: 'Gemini Test' }]);
    assert.equal(ttyFor('models'), '0', 'agyModelCatalog must not reach /dev/tty');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseClaudeUsage reads both windows and their resets, and refuses text it does not recognise', () => {
  const now = Date.parse('2026-12-24T19:36:00Z');
  const session = 'Current session: 2% used · 6m of 5h · resets Dec 25 at 12:30am (Europe/Rome)';
  const week = 'Current week (all models): 0% used · day 2 of 7 · resets Dec 30 at 8am (Europe/Rome)';
  const text = `You are currently using your subscription\n\n${session}\n${week}\n\nLast 7d · 25%  Start fresh`;
  const q = parseClaudeUsage(text, now);
  assert.equal(q.ok, true);
  assert.equal(q.updated_at, '2026-12-24T19:36:00.000Z');
  assert.equal(q.parsed.current_session.used_percent, 2);
  assert.equal(q.parsed.current_session.resets_at, '2026-12-24T23:30:00.000Z');
  assert.equal(q.parsed.current_week_all_models.used_percent, 0);
  assert.equal(q.parsed.current_week_all_models.resets_at, '2026-12-30T07:00:00.000Z');
  assert.deepEqual(quotaGauges({ claude: q }, ['claude']).map((g) => [g.label, g.used]), [['5h', 2], ['week', 0]]);

  const reset = (value, at = now) => parseClaudeUsage(`Current session: 1% used · resets ${value}\n${week}`, at).parsed?.current_session.resets_at;
  assert.equal(reset('Jan 2 at 8:15pm (America/New_York)'), '2027-01-03T01:15:00.000Z', 'the next year');
  assert.equal(reset('11pm (Europe/Rome)'), '2026-12-24T22:00:00.000Z', 'later today');
  assert.equal(reset('1am (Europe/Rome)'), '2026-12-25T00:00:00.000Z', 'tomorrow');
  assert.equal(reset('Jul 1 at 12pm (Europe/Rome)', Date.parse('2026-06-30T10:00:00Z')), '2026-07-01T10:00:00.000Z', 'summer time');
  assert.equal(parseClaudeUsage(`Current session: 0% used\n${week}`, now).parsed.current_session.resets_at, undefined);

  for (const bad of [undefined, '', 'Usage is unavailable', session, week, `Current session: unknown\n${week}`, `Current session: % used\n${week}`,
    `Current session: 2% used · resets soon\n${week}`, `Current session: 2% used · resets Dec 25 at 1am (Nowhere/Land)\n${week}`]) {
    const failed = parseClaudeUsage(bad, now);
    assert.equal(failed.ok, false, String(bad));
    assert.deepEqual(quotaGauges({ claude: failed }, ['claude']), []);
  }
});

test('parseCodexRateLimits maps windows by their length, and refuses output it does not recognise', () => {
  const now = Date.parse('2026-12-24T19:36:00Z');
  const q = parseCodexRateLimits({ rateLimits: { limitId: 'codex', planType: 'pro',
    primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1798160000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 1798560000 } } }, now);
  assert.equal(q.ok, true);
  assert.equal(q.updated_at, '2026-12-24T19:36:00.000Z');
  assert.equal(q.parsed.five_hour_limit.used_percent, 12);
  assert.equal(q.parsed.five_hour_limit.resets_at, new Date(1798160000 * 1000).toISOString());
  assert.equal(q.parsed.weekly_limit.used_percent, 40);
  assert.equal(q.parsed.plan_type, 'pro');
  const weekOnly = parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1798560000 }, secondary: null } }, now);
  assert.deepEqual([weekOnly.parsed.five_hour_limit, weekOnly.parsed.weekly_limit.used_percent], [undefined, 5]);
  for (const bad of [undefined, {}, { rateLimits: null }, { rateLimits: { primary: null, secondary: null } }, { rateLimits: { primary: { usedPercent: null } } },
    { rateLimits: { primary: { usedPercent: '' } } }, { rateLimits: { limitId: 'other', primary: { usedPercent: 5, windowDurationMins: 300 } } }]) {
    assert.equal(parseCodexRateLimits(bad, now).ok, false, JSON.stringify(bad));
  }
});

const HOUR = 3600_000;
const claudeEntry = (at, resetsAt) => ({ ok: true, updated_at: new Date(at).toISOString(), parsed: {
  current_session: { used_percent: 5, ...(resetsAt && { resets_at: new Date(resetsAt).toISOString() }) }, current_week_all_models: { used_percent: 5 } } });
const codexEntry = (at) => ({ ok: true, updated_at: new Date(at).toISOString(), parsed: { five_hour_limit: { used_percent: 5 }, weekly_limit: { used_percent: 5 } } });

test('a direct query is due when a reading is missing, over an hour old or from before a reset, each provider on its own clock', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const due = (value) => ['claude', 'codex'].filter((p) => quotaQueryDue(p, { value }, now));
  assert.deepEqual(due(null), ['claude', 'codex']);
  assert.deepEqual(due({ claude: { ok: false }, codex: codexEntry(now) }), ['claude']);
  assert.deepEqual(due({ claude: claudeEntry(now - HOUR), codex: codexEntry(now - 2 * 60_000) }), [], 'an hour old exactly is still fresh');
  assert.deepEqual(due({ claude: claudeEntry(now - 2 * 60_000), codex: codexEntry(now - HOUR - 1) }), ['codex']);
  assert.deepEqual(due({ claude: claudeEntry(now - 10 * 60_000, now - 60_000), codex: codexEntry(now) }), ['claude'], 'the window reset since the reading');
  assert.deepEqual(due({ claude: claudeEntry(now - 10 * 60_000, now + 60_000), codex: codexEntry(now) }), []);
});

test('coinciding triggers share one direct query per provider; a failure keeps the old reading and delays only the poll', async () => {
  const old = claudeEntry(Date.now() - 2 * HOUR), cache = { value: { claude: old, codex: codexEntry(Date.now() - 2 * HOUR) } };
  let calls = 0, answer;
  const readers = { claude: () => { calls++; return new Promise((resolve) => { answer = resolve; }); }, codex: async () => codexEntry(Date.now()) };
  const both = [queryProviderQuota('claude', cache, readers), queryProviderQuota('claude', cache, readers), queryProviderQuota('codex', cache, readers)];
  assert.equal(calls, 1);
  answer({ ok: false });
  await Promise.all(both);
  assert.equal(cache.value.claude.updated_at, old.updated_at);
  assert.deepEqual(cache.value.claude.parsed, old.parsed);
  assert.equal(cache.value.claude.refreshFailed, true);
  assert.equal(quotaQueryDue('codex', cache), false, 'codex was refreshed');
  // The poll's disk read finds the same old reading: still marked as not refreshed.
  await refreshQuotaCache(cache, [async () => old, async () => ({ ok: false }), async () => ({ ok: false })]);
  assert.equal(cache.value.claude.refreshFailed, true);

  const failedAt = cache.queryFailed.claude;
  assert.equal(quotaQueryDue('claude', cache, failedAt + 10 * 60_000 - 1), false);
  assert.equal(quotaQueryDue('claude', cache, failedAt + 10 * 60_000), true);

  // Another caller (auto dev, Check now) may query during the delay; success ends it.
  const again = queryProviderQuota('claude', cache, readers);
  assert.equal(calls, 2);
  answer(claudeEntry(Date.now()));
  await again;
  assert.equal(cache.value.claude.refreshFailed, undefined);
  assert.equal(quotaQueryDue('claude', cache, Date.now() + HOUR + 60_000), true, 'no delay left from the earlier failure');
});

test('direct queries run the CLIs in an empty temporary folder and leave no process or folder behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-quota-')), path = process.env.PATH, config = process.env.CLAUDE_CONFIG_DIR;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = async (pid) => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20)); return !alive(pid); };
  const { existsSync } = await import('node:fs');
  const fake = async (name, body) => {
    await writeFile(join(dir, name), `#!${process.execPath}
const { writeFileSync, readdirSync } = require('node:fs');
const log = (more) => writeFileSync(${JSON.stringify(join(dir, 'log'))}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), cwd: process.cwd(), files: readdirSync('.'), ...more }));
${body}`);
    await chmod(join(dir, name), 0o755);
  };
  const log = async () => JSON.parse(await readFile(join(dir, 'log'), 'utf8'));
  const text = 'Current session: 7% used · resets 11pm (UTC)\nCurrent week (all models): 3% used · resets 11pm (UTC)';
  const id = '0e63473b-74eb-49fb-b207-2eb180f8111b', sessions = join(dir, 'session-env');
  for (const name of [id, 'another']) { await mkdir(join(sessions, name), { recursive: true }); await writeFile(join(sessions, name, 'starter'), ''); }
  process.env.PATH = `${dir}:${path}`; process.env.CLAUDE_CONFIG_DIR = dir;
  try {
    await fake('claude', `log(); console.log(JSON.stringify({ type: 'result', session_id: '${id}', is_error: false, result: ${JSON.stringify(text)} }));`);
    const claude = await queryClaudeQuota();
    assert.deepEqual([claude.ok, claude.parsed.current_session.used_percent, claude.parsed.current_week_all_models.used_percent], [true, 7, 3]);
    assert.deepEqual([existsSync(join(sessions, id)), existsSync(join(sessions, 'another'))], [false, true], 'only its own session folder is removed');
    let ran = await log();
    assert.deepEqual(ran.args, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--strict-mcp-config', '--tools', '']);
    assert.deepEqual(ran.files, []);
    assert.equal(existsSync(ran.cwd), false);
    await fake('claude', `console.log(JSON.stringify({ is_error: true, result: ${JSON.stringify(text)} }));`);
    assert.equal((await queryClaudeQuota()).ok, false);

    // Answers only in the protocol's order, among notifications, and starts a program of its own that
    // would outlive it.
    await fake('codex', `
const child = require('node:child_process').spawn('sleep', ['60'], { stdio: 'inherit' });
const seen = [];
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line); seen.push(m.method); log({ child: child.pid, seen });
  const reply = (x) => process.stdout.write(JSON.stringify(x) + '\\n');
  if (m.method === 'initialize') { reply({ method: 'some/notification', params: {} }); reply({ id: m.id, result: { userAgent: 'x' } }); }
  if (m.method === 'account/rateLimits/read') reply({ id: m.id, result: { rateLimits: { primary: { usedPercent: 9, windowDurationMins: 300, resetsAt: 1798160000 }, secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1798560000 } } } });
}).on('close', () => process.exit(0));`);
    const codex = await queryCodexQuota();
    assert.deepEqual([codex.ok, codex.parsed.five_hour_limit.used_percent, codex.parsed.weekly_limit.used_percent], [true, 9, 4]);
    ran = await log();
    assert.deepEqual([ran.args, ran.files, ran.seen], [['app-server'], [], ['initialize', 'initialized', 'account/rateLimits/read']]);
    assert.equal(existsSync(ran.cwd), false);
    assert.ok(await gone(ran.pid) && await gone(ran.child), 'nothing it started survives');

    // Never answers: stopped at the timeout.
    await fake('codex', 'log(); setInterval(() => {}, 1000);');
    assert.equal((await queryCodexQuota({ timeoutMs: 300 })).ok, false);
    ran = await log();
    assert.ok(await gone(ran.pid));
    assert.equal(existsSync(ran.cwd), false);
    await fake('codex', 'process.exit(1);');
    assert.equal((await queryCodexQuota()).ok, false);
  } finally {
    process.env.PATH = path;
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = config;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the poll and Check now query directly and update every open room; never with AGENT_ROOM_METER', async () => {
  const usage = await import('../src/usage.mjs');
  const { createMonitor } = await import('../src/monitor.mjs');
  const { offlinePath } = await import('./helpers/run-tests.mjs');
  const catalog = { status: () => ({ loaded: true, checked: 'x', models: [], error: null }), refresh: async () => {} };
  const make = (value, { providers = ['claude', 'codex'], meter = null } = {}) => {
    const queried = [], events = [];
    const m = createMonitor({ hubOf: (c) => c.hub, toScreen: (c, e) => { if (e.type === 'quota') events.push([c.cwd, e.gauges]); },
      currentSettings: () => ({ agents: [], worker: { provider: 'claude', model: '' } }), claudeModels: [], codexModels: Object.assign(() => [], catalog), agyModels: catalog,
      modelAlignment: () => 'as saved', readDefaults: () => null, sessionView: () => ({ agents: [], worker: {} }), folderOf: () => null });
    const hub = { rooms: new Map(), quotaCache: { value }, quotaCacheTimer: {}, monitorTimers: [] };
    const read = (p, entry) => async () => { queried.push(p); return entry(Date.now()); };
    const readers = { claude: read('claude', claudeEntry), codex: read('codex', codexEntry), agy: read('agy', () => ({ ok: false })) };
    const roomUsage = { ...usage, METER_URL: meter, checkLogin: async () => ({ state: 'ok' }), fetchQuota: async () => hub.quotaCache.value,
      refreshQuotaCache: (cache) => usage.refreshQuotaCache(cache, [async () => ({ ok: false }), async () => ({ ok: false }), async () => ({ ok: false })]),
      queryProviderQuota: (p, cache) => usage.queryProviderQuota(p, cache, readers) };
    for (const cwd of ['/a', '/b']) {
      hub.rooms.set(cwd, { cwd, hub, usage: roomUsage, room: { agents: providers.map((provider) => ({ name: provider, provider })) }, worker: { name: 'W', provider: providers[0] },
        screen: { clients: new Set(), transcript: [] }, programs: { running: new Set() }, findLeftovers: async () => [], recordedPids: () => [], state: {}, sessions: new Map() });
    }
    const ctx = hub.rooms.get('/a');
    m.watchMonitor(ctx);
    return { m, hub, ctx, queried, events };
  };
  const path = process.env.PATH;
  process.env.PATH = offlinePath();
  try {
    const now = Date.now();
    // Only the stale provider, then nothing while fresh.
    const poll = make({ claude: claudeEntry(now - 2 * HOUR), codex: codexEntry(now) });
    await poll.hub.refreshQuotaCache();
    assert.deepEqual(poll.queried, ['claude']);
    assert.deepEqual([...new Set(poll.events.map(([cwd]) => cwd))], ['/a', '/b']);
    await poll.hub.refreshQuotaCache();
    assert.deepEqual(poll.queried, ['claude']);

    // Only providers a loaded room uses.
    const claudeOnly = make(null, { providers: ['claude'] });
    await claudeOnly.hub.refreshQuotaCache();
    assert.deepEqual(claudeOnly.queried, ['claude']);

    // Check now: all of them, however fresh, even in the delay after a failure; startup checks: none.
    const check = make({ claude: claudeEntry(now), codex: codexEntry(now) }, { providers: ['claude'] });
    check.hub.quotaCache.queryFailed = { codex: now };
    await check.m.checkProviderHealth(check.ctx);
    assert.deepEqual(check.queried, []);
    await check.m.checkProviderHealth(check.ctx, { diagnostics: true });
    assert.deepEqual(check.queried.sort(), ['agy', 'claude', 'codex']);
    assert.ok(check.events.some(([cwd]) => cwd === '/b'));

    const metered = make(null, { meter: 'http://127.0.0.1:1' });
    await metered.hub.refreshQuotaCache();
    await metered.m.checkProviderHealth(metered.ctx, { diagnostics: true });
    await metered.m.queryQuotas(metered.hub, ['claude', 'codex']);
    assert.deepEqual(metered.queried, []);
  } finally { process.env.PATH = path; }
});

// A monitor over one room, with this usage module and no timers of its own unless a test asks.
async function agyMonitor(usage, hub) {
  const { createMonitor } = await import('../src/monitor.mjs');
  const catalog = { status: () => ({ loaded: true, checked: 'x', models: [], error: null }), refresh: async () => {} };
  const m = createMonitor({ hubOf: (c) => c.hub, toScreen: () => {}, currentSettings: () => ({ agents: [], worker: { provider: 'agy', model: '' } }),
    claudeModels: [], codexModels: Object.assign(() => [], catalog), agyModels: catalog, modelAlignment: () => 'as saved', readDefaults: () => null,
    sessionView: () => ({ agents: [], worker: {} }), folderOf: () => null });
  const ctx = { cwd: '/a', hub, usage, room: { agents: [{ name: 'A', provider: 'agy' }] }, worker: { name: 'W', provider: 'agy' },
    screen: { clients: new Set(), transcript: [] }, programs: { running: new Set() }, findLeftovers: async () => [], recordedPids: () => [], state: {}, sessions: new Map() };
  hub.rooms = new Map([['/a', ctx]]);
  m.watchMonitor(ctx);
  return { m, ctx };
}

test('a poll, a turn end and Check now that overlap launch one Agy query', async () => {
  const usage = await import('../src/usage.mjs');
  const { offlinePath } = await import('./helpers/run-tests.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'agy-shared-')), path = process.env.PATH, log = join(dir, 'log'), go = join(dir, 'go');
  // Its /usage answers only once the test says so, so that all three triggers overlap.
  await writeFile(join(dir, 'agy'), `#!/bin/sh
[ "$1" = "-p" ] || exit 0
echo "$*" >> '${log}'
while [ ! -e '${go}' ]; do sleep 0.02; done
echo '{"status":"SUCCESS","command":{"data":{"groups":[{"name":"Gemini","buckets":[{"id":"gemini-5h","remaining_fraction":0.8}]}]}}}'
`);
  await chmod(join(dir, 'agy'), 0o755);
  process.env.PATH = `${dir}:${offlinePath()}`;
  try {
    const hub = { quotaCache: { value: null }, quotaCacheTimer: {}, monitorTimers: [] };
    const { m, ctx } = await agyMonitor({ ...usage, METER_URL: null, checkLogin: async () => ({ state: 'ok' }), fetchQuota: async () => hub.quotaCache.value }, hub);
    const agent = m.monitorAgentTurns({ name: 'A', provider: 'agy', turn: async () => 'done' }, 'session', new Map(), ctx);
    const poll = hub.refreshQuotaCache();
    await agent.turn('x');
    const check = m.checkProviderHealth(ctx, { diagnostics: true });
    await new Promise((r) => setTimeout(r, 100));
    await writeFile(go, '');
    await Promise.all([poll, check]);
    assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['-p /usage --output-format json']);
    assert.equal(hub.quotaCache.value.antigravity.parsed.groups.gemini.windows['5h'].used_percent, 20);
    // Once it has answered, the next trigger asks again.
    await usage.refreshProviderQuota('agy', null, hub.quotaCache);
    assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 2);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
});

test('the poll queries Agy again 2 minutes after a failure', async (t) => {
  const usage = await import('../src/usage.mjs');
  t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-25T12:00:00Z') });
  const hub = { quotaCache: { value: null }, monitorTimers: [] };
  let calls = 0;
  const idle = async () => { do await new Promise((r) => setImmediate(r)); while (hub.quotaCache.running); };
  await agyMonitor({ ...usage, METER_URL: null, checkLogin: async () => ({ state: 'ok' }), fetchQuota: async () => hub.quotaCache.value,
    refreshQuotaCache: (cache) => usage.refreshQuotaCache(cache, [async () => ({ ok: false }), async () => ({ ok: false }), async () => { calls++; return { ok: false }; }]) }, hub);
  await idle();
  assert.equal(calls, 1);
  assert.equal(hub.quotaCache.queryFailed.antigravity, Date.now());
  t.mock.timers.tick(119_999); await idle();
  assert.equal(calls, 1);
  t.mock.timers.tick(1); await idle();
  assert.equal(calls, 2);
});
