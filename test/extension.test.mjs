import assert from 'node:assert/strict';
import { test } from './helpers/test.mjs';
import { badgeText, boardUrl, hostPattern, newlyVisible, pruneHidden, serverOrigin, visibleItems } from '../extension/attention.js';
import { readFileSync } from 'node:fs';
import { PREVIEW_FRAME_NAME, addPickerTag, enablePreviewPicker, isLocalApp, pickerScriptFor } from '../extension/preview.js';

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

test('extension Preview picker targets local HTTP apps and takes its script from a loopback room page', () => {
  assert.equal(isLocalApp('http://localhost:3000/app?x=1'), true);
  assert.equal(isLocalApp('http://127.0.0.1:8080/'), true);
  assert.equal(isLocalApp('https://localhost:3000/'), false);
  assert.equal(isLocalApp('http://example.com/'), false);
  assert.equal(isLocalApp('http://localhost.example.com/'), false);
  assert.equal(pickerScriptFor('http://127.0.0.1:5566/r/my-room/__room?board=x'), 'http://127.0.0.1:5566/__preview-picker.js');
  assert.equal(pickerScriptFor('http://localhost:5566/__room'), 'http://localhost:5566/__preview-picker.js');
  assert.equal(pickerScriptFor('http://localhost:3000/'), null);
  assert.equal(pickerScriptFor('https://example.com/__room'), null);
});

test('extension adds the picker in the main world of the loaded document directly framed by a room page', async () => {
  const calls = [];
  const fakeChrome = (topUrl) => ({
    webNavigation: { getFrame: async ({ frameId }) => (frameId === 0 ? { url: topUrl } : null) },
    scripting: { executeScript: async (options) => { calls.push(options); return [{ result: true }]; } },
  });
  const frame = { tabId: 7, frameId: 12, parentFrameId: 0, documentId: 'doc-12', url: 'http://localhost:3000/' };
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/r/a/__room'), frame), true);
  assert.deepEqual(calls, [{ target: { tabId: 7, documentIds: ['doc-12'] }, world: 'MAIN', func: addPickerTag,
    args: ['http://127.0.0.1:5566/__preview-picker.js', PREVIEW_FRAME_NAME] }]);
  calls.length = 0;
  // A frame nested in the app, the top frame, a tab that is not a room page, a remote app.
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, parentFrameId: 12 }), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, frameId: 0 }), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://localhost:4000/'), frame), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, url: 'https://example.com/' }), false);
  assert.equal(calls.length, 0);
  // The room names its Preview frame as the extension expects.
  assert.match(readFileSync(new URL('../web/src/App.tsx', import.meta.url), 'utf8'), new RegExp(`id="preview-frame" name="${PREVIEW_FRAME_NAME}"`));
});

test('extension picker tag goes only into the Preview frame and only when the app does not load the picker', () => {
  const added = [];
  const doc = (existing) => ({
    querySelector: () => existing, head: { appendChild: (el) => added.push(el) },
    createElement: () => ({ dataset: {} }),
  });
  const src = 'http://127.0.0.1:5566/__preview-picker.js';
  const saved = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = { name: PREVIEW_FRAME_NAME }; globalThis.document = doc(null);
    assert.equal(addPickerTag(src, PREVIEW_FRAME_NAME), true);
    assert.deepEqual(added, [{ src, dataset: { agentRoomPicker: 'extension' } }]);
    globalThis.document = doc({});
    assert.equal(addPickerTag(src, PREVIEW_FRAME_NAME), false);
    globalThis.window = { name: PREVIEW_FRAME_NAME, __agentRoomPreviewPickerInstalled: true }; globalThis.document = doc(null);
    assert.equal(addPickerTag(src, PREVIEW_FRAME_NAME), false);
    globalThis.window = { name: 'other' };
    assert.equal(addPickerTag(src, PREVIEW_FRAME_NAME), false);
    assert.equal(added.length, 1);
  } finally {
    globalThis.window = saved.window; globalThis.document = saved.document;
  }
});
