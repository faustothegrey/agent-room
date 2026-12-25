import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Durations are the counter: retaining them also lets the move report all three.
export function isReadOnlyRun(env = process.env) {
  const raw = env?.AGENT_ROOM_TEST_READONLY;
  return Boolean(raw && !/^(0|false|no)$/i.test(String(raw).trim()));
}

export function updateTimings(events, slow, timings, report = console.log) {
  const slowSet = new Set(slow);
  const seen = new Set(events.map(({ data }) => data.name));
  for (const name of Object.keys(timings)) if (!seen.has(name) || slowSet.has(name)) delete timings[name];
  for (const { type, data } of events) {
    if (slowSet.has(data.name) || type !== 'test:pass' || data.skip || data.todo) continue;
    const duration = data.details?.duration_ms;
    if (typeof duration !== 'number') continue;
    if (duration <= 1000) {
      delete timings[data.name];
    } else {
      if (!timings[data.name]) {
        timings[data.name] = [];
        report('Timing counters are local to this working copy; different worktrees do not share them.');
      }
      timings[data.name].push(duration);
      if (timings[data.name].length >= 3) {
        slow.push(data.name);
        slowSet.add(data.name);
        report(`Moved to slow after three runs over 1 s (${timings[data.name].map((ms) => `${ms.toFixed(1)} ms`).join(', ')}): ${data.name}`);
        delete timings[data.name];
      }
    }
  }
}

// Tests never run the real provider CLIs: a server under test would otherwise query them for usage.
export const offlinePath = (path = process.env.PATH ?? '/usr/bin:/bin') => `${fileURLToPath(new URL('offline-clis', import.meta.url))}:${path}`;

export function writeTestGitConfig(homeDir) {
  writeFileSync(join(homeDir, '.gitconfig'), '[user]\n\tname = agent-room test\n\temail = test@agent-room.local\n');
}

export function persistTimings(events, { slow, timings, slowPath, timingsPath, env = process.env, report = console.log }) {
  if (isReadOnlyRun(env)) return false;
  updateTimings(events, slow, timings, report);
  writeFileSync(timingsPath, JSON.stringify(timings, null, 2) + '\n');
  writeFileSync(slowPath, slow.join('\n') + (slow.length ? '\n' : ''));
  return true;
}

async function main() {
  const suite = process.argv[2];
  const directory = mkdtempSync(join(tmpdir(), 'agent-room-test-'));
  writeTestGitConfig(directory);
  const report = join(directory, 'report.jsonl');
  const testDir = fileURLToPath(new URL('..', import.meta.url));
  const slowPath = join(testDir, 'slow.txt');
  const slow = readFileSync(slowPath, 'utf8').split('\n').filter(Boolean);
  const timingsPath = join(testDir, '.timings.json');
  const timings = existsSync(timingsPath) ? JSON.parse(readFileSync(timingsPath, 'utf8')) : {};
  const files = (await import('node:fs')).readdirSync(testDir).filter((name) => name.endsWith('.test.mjs')).map((name) => join(testDir, name));
  // Fast suite only: a test over 60 s fails by name; a whole run over 10 minutes (for example one kept
  // alive by a leaked timer or socket) is stopped with an error, well inside a worker's 30-minute task.
  const fast = suite === 'fast';
  const runLimitMs = 600000;
  const result = spawnSync(process.execPath, ['--test', ...(fast ? ['--test-timeout=60000'] : []), '--test-reporter=spec', `--test-reporter-destination=stdout`, `--test-reporter=${fileURLToPath(new URL('reporter.mjs', import.meta.url))}`, `--test-reporter-destination=${report}`, ...files], {
    stdio: 'inherit', env: { ...process.env, HOME: directory, PATH: offlinePath(), AGENT_ROOM_TEST_SUITE: suite, AGENT_ROOM_NO_STARTUP_CHECKS: '1' },
    ...(fast ? { timeout: runLimitMs } : {}),
  });
  if (result.error?.code === 'ETIMEDOUT') {
    // Incomplete results: leave test/slow.txt and test/.timings.json untouched.
    console.error(`\nFast test run stopped: it exceeded the ${runLimitMs / 60000}-minute run limit (a test probably left a timer, socket or process open). slow.txt and .timings.json were not updated.`);
    rmSync(directory, { recursive: true, force: true });
    process.exitCode = 1;
    return;
  }
  try {
    const events = readFileSync(report, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
    const counts = new Map();
    for (const { data } of events) counts.set(data.name, (counts.get(data.name) || 0) + 1);
    for (const [name, count] of counts) if (count > 1) console.error(`Duplicate test name (${count}): ${name}`);
    for (const name of new Set(slow)) {
      if (slow.filter((entry) => entry === name).length > 1) console.error(`Duplicate slow list entry: ${name}`);
      if (!counts.has(name)) console.error(`Unmatched slow list entry: ${name}`);
    }
    persistTimings(events, { slow, timings, slowPath, timingsPath });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  process.exitCode = result.status ?? 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
