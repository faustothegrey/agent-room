import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isReadOnlyRun, persistTimings, updateTimings } from './helpers/run-tests.mjs';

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

test('AGENT_ROOM_TEST_READONLY skips updating slow.txt and .timings.json while ordinary runs keep promoting', () => {
  assert.equal(isReadOnlyRun({}), false);
  assert.equal(isReadOnlyRun({ AGENT_ROOM_TEST_READONLY: '0' }), false);
  assert.equal(isReadOnlyRun({ AGENT_ROOM_TEST_READONLY: 'false' }), false);
  assert.equal(isReadOnlyRun({ AGENT_ROOM_TEST_READONLY: 'no' }), false);
  assert.equal(isReadOnlyRun({ AGENT_ROOM_TEST_READONLY: '1' }), true);
  assert.equal(isReadOnlyRun({ AGENT_ROOM_TEST_READONLY: 'true' }), true);

  const dir = mkdtempSync(join(tmpdir(), 'agent-room-timings-'));
  try {
    const slowPath = join(dir, 'slow.txt');
    const timingsPath = join(dir, '.timings.json');
    const initialSlow = 'alreadySlow\n';
    const initialTimings = JSON.stringify({ borderTest: [1100, 1200] }, null, 2) + '\n';
    writeFileSync(slowPath, initialSlow);
    writeFileSync(timingsPath, initialTimings);

    const thirdSlowPass = [{ type: 'test:pass', data: { name: 'borderTest', details: { duration_ms: 1300 } } }];

    // Read-only verification run: 3rd >1s pass must not touch slow.txt or .timings.json.
    const roSlow = ['alreadySlow'];
    const roTimings = { borderTest: [1100, 1200] };
    const roMessages = [];
    const wroteRo = persistTimings(thirdSlowPass, {
      slow: roSlow, timings: roTimings, slowPath, timingsPath,
      env: { AGENT_ROOM_TEST_READONLY: '1' },
      report: (m) => roMessages.push(m),
    });
    assert.equal(wroteRo, false);
    assert.equal(readFileSync(slowPath, 'utf8'), initialSlow);
    assert.equal(readFileSync(timingsPath, 'utf8'), initialTimings);
    assert.deepEqual(roSlow, ['alreadySlow']);
    assert.deepEqual(roTimings, { borderTest: [1100, 1200] });
    assert.deepEqual(roMessages, []);

    // Ordinary run: 3rd >1s pass promotes borderTest into slow.txt and clears its counter.
    const slow = ['alreadySlow'];
    const timings = { borderTest: [1100, 1200] };
    const messages = [];
    const wrote = persistTimings(thirdSlowPass, {
      slow, timings, slowPath, timingsPath,
      env: {},
      report: (m) => messages.push(m),
    });
    assert.equal(wrote, true);
    assert.equal(readFileSync(slowPath, 'utf8'), 'alreadySlow\nborderTest\n');
    assert.equal(readFileSync(timingsPath, 'utf8'), '{}\n');
    assert.match(messages.join('\n'), /Moved to slow after three runs over 1 s.*borderTest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
