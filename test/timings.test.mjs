import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { updateTimings, writeTestGitConfig } from './helpers/run-tests.mjs';

test('fast test timings count only consecutive completed passes and move after three', () => {
  const slow = ['alreadySlow'];
  const timings = { stale: [1200], alreadySlow: [1200] };
  const messages = [];
  const event = (type, duration, extra = {}) => ({ type, data: { name: 'example', details: { duration_ms: duration }, ...extra } });
  const run = (...events) => updateTimings(events, slow, timings, (message) => messages.push(message));
  run(event('test:pass', 1100));
  run(event('test:fail', 2000), event('test:pass', 2000, { skip: true }));
  assert.deepEqual(timings, { example: [1100] });
  run(event('test:pass', 1000));
  assert.deepEqual(timings, {});
  run(event('test:pass', 1100), event('test:pass', 1200), event('test:pass', 1300));
  assert.deepEqual(slow, ['alreadySlow', 'example']);
  assert.deepEqual(timings, {});
  assert.match(messages.join('\n'), /working copy/);
  assert.match(messages.join('\n'), /1100\.0 ms, 1200\.0 ms, 1300\.0 ms/);
  run(event('test:pass', 50), event('test:pass', 2000));
  assert.deepEqual(slow, ['alreadySlow', 'example']);
  assert.deepEqual(timings, {});
});

test('writeTestGitConfig provides a fallback Git identity in the temporary HOME', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'agent-room-git-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'agent-room-git-repo-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
  writeTestGitConfig(home);
  const env = { ...process.env, HOME: home };
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_CONFIG_GLOBAL']) delete env[key];
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { env, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  assert.equal(git('log', '-1', '--format=%an <%ae>'), 'agent-room test <test@agent-room.local>');
  assert.equal(git('log', '-1', '--format=%cn <%ce>'), 'agent-room test <test@agent-room.local>');
  git('config', 'user.name', 'Custom');
  git('config', 'user.email', 'custom@example.com');
  git('commit', '-q', '--allow-empty', '-m', 'override');
  assert.equal(git('log', '-1', '--format=%an <%ae>'), 'Custom <custom@example.com>');
});
