import assert from 'node:assert/strict';
import { test } from './helpers/test.mjs';
import { badgeText, boardUrl, hostPattern, newlyVisible, pruneHidden, serverOrigin, visibleItems } from '../extension/attention.js';

const item = (id, kind, at = '2026-11-30T09:00:00Z') => ({ id, kind, at });
const hidden = { dismissed: [], seen: [] };

test('extension visibility uses per-kind modes and keeps dismissal separate from seeing an item', () => {
  const items = [
    item('a', 'auto-dev-paused'), item('b', 'worker-failed'), item('c', 'summary-waiting'),
    item('d', 'round-ended'), item('e', 'scheduled-done'), item('f', 'scheduled-failed'),
    item('g', 'scheduled-skipped', '2026-11-30T10:00:00Z'),
  ];
  const state = { dismissed: ['b', 'expired dismissal'], seen: ['a', 'd', 'e', 'f', 'expired seen'] };
  const ids = (list) => list.map(({ id }) => id);
  assert.deepEqual(ids(visibleItems(items, {}, state)), ['g', 'a', 'c']);
  assert.deepEqual(ids(visibleItems(items, { 'auto-dev-paused': 'none', 'scheduled-done': 'sticky', 'worker-failed': 'clearable' }, state)), ['g', 'c', 'e']);
  assert.deepEqual(pruneHidden(state, ids(items)), { dismissed: ['b'], seen: ['a', 'd', 'e', 'f'] });
  const next = item('new round', 'round-ended');
  assert.deepEqual(visibleItems([next], {}, state), [next]);
});

test('extension badge shows the visible count, clears at zero, and replaces stale counts when offline', () => {
  assert.equal(badgeText(true, 7), '7');
  assert.equal(badgeText(true, 0), '');
  assert.equal(badgeText(false, 7), '!');
});

test('extension notifications use new reported IDs across successful polls on the same server', () => {
  const prior = { address: 'http://localhost:5566', available: true, server: '[4,"start"]', ids: ['previous', 'filtered before'] };
  const visible = [
    item('previous', 'round-ended', '2026-11-30T11:00:00Z'),
    item('filtered before', 'worker-failed', '2026-11-30T10:00:00Z'),
    item('newer', 'summary-waiting', '2026-11-30T09:00:00Z'),
    item('long run', 'scheduled-done', '2026-11-30T06:00:00Z'),
  ];
  assert.deepEqual(newlyVisible(visible, prior, prior), visible.slice(2));
  assert.deepEqual(newlyVisible(visible, undefined, prior), []);
  assert.deepEqual(newlyVisible(visible, { ...prior, available: false }, prior), []);
  assert.deepEqual(newlyVisible(visible, prior, { ...prior, server: '[5,"restart"]' }), []);
  assert.deepEqual(newlyVisible(visible, prior, { ...prior, address: 'http://localhost:5567' }), []);
  assert.deepEqual(newlyVisible(visible, { ...prior, ids: visible.map(({ id }) => id) }, prior), []);
});

test('extension scopes host access to the configured hostname and room links to the configured origin', () => {
  const address = serverOrigin(' https://example.com:5566/ ');
  assert.equal(address, 'https://example.com:5566');
  assert.equal(hostPattern(address), 'https://example.com/*');
  assert.equal(boardUrl(address, '/r/room/__room'), 'https://example.com:5566/r/room/__room');
  assert.throws(() => boardUrl(address, '//elsewhere.test/__room'), /Invalid room URL/);
  assert.throws(() => boardUrl(address, '/__shutdown'), /Invalid room URL/);
  assert.throws(() => serverOrigin('http://user:secret@localhost:5566'));
  assert.throws(() => serverOrigin('http://localhost:5566/__room'));
});
