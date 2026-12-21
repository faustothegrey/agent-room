import assert from 'node:assert/strict';
import { test } from './helpers/test.mjs';
import { badgeText, boardUrl, hostPattern, newlyVisible, pruneHidden, serverOrigin, visibleItems } from '../extension/attention.js';
import { addPickerTag, askRoom, enablePreviewPicker, isLocalApp, pickerScriptFor } from '../extension/preview.js';

// Chrome injects a function by its source text alone, without this module's scope.
const asInjected = (fn) => new Function(`return (${fn.toString()})`)();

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

test('extension asks the room first, then adds the picker in the main world of the loaded document', async () => {
  const calls = [];
  const fakeChrome = (topUrl, ready = true) => ({
    webNavigation: { getFrame: async ({ frameId }) => (frameId === 0 ? { url: topUrl } : null) },
    scripting: { executeScript: async (options) => { calls.push(options); return [{ result: options.func === askRoom ? ready : true }]; } },
  });
  const frame = { tabId: 7, frameId: 12, parentFrameId: 0, documentId: 'doc-12', url: 'http://localhost:3000/' };
  const target = { tabId: 7, documentIds: ['doc-12'] };
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/r/a/__room'), frame), true);
  assert.deepEqual(calls, [
    { target, func: askRoom, args: ['http://127.0.0.1:5566', 5000] },
    { target, world: 'MAIN', func: addPickerTag, args: ['http://127.0.0.1:5566/__preview-picker.js'] },
  ]);
  calls.length = 0;
  // The room does not answer (not its active Preview frame): nothing is added.
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room', false), frame), false);
  assert.deepEqual(calls.map(({ func }) => func), [askRoom]);
  calls.length = 0;
  // A frame nested in the app, the top frame, a tab that is not a room page, a remote app.
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, parentFrameId: 12 }), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, frameId: 0 }), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://localhost:4000/'), frame), false);
  assert.equal(await enablePreviewPicker(fakeChrome('http://127.0.0.1:5566/__room'), { ...frame, url: 'https://example.com/' }), false);
  assert.equal(calls.length, 0);
});

test('extension readiness check accepts only the parent room page answering with its nonce', async () => {
  const saved = globalThis.window;
  const run = async (answer) => {
    const listeners = new Set();
    const parent = {
      postMessage(data, origin) {
        assert.equal(origin, 'http://127.0.0.1:5566');
        assert.equal(data.type, 'agent-room:preview-ready');
        for (const event of answer(data.nonce)) setTimeout(() => listeners.forEach((l) => l(event)), 0);
      },
    };
    globalThis.window = { parent, addEventListener: (_t, l) => listeners.add(l), removeEventListener: (_t, l) => listeners.delete(l) };
    return asInjected(askRoom)('http://127.0.0.1:5566', 50);
  };
  const ok = (nonce) => ({ type: 'agent-room:preview-ready-ok', nonce });
  try {
    assert.equal(await run((nonce) => [{ source: globalThis.window.parent, origin: 'http://127.0.0.1:5566', data: ok(nonce) }]), true);
    assert.equal(await run((nonce) => [
      { source: {}, origin: 'http://127.0.0.1:5566', data: ok(nonce) },
      { source: globalThis.window.parent, origin: 'http://localhost:5566', data: ok(nonce) },
      { source: globalThis.window.parent, origin: 'http://127.0.0.1:5566', data: ok('other') },
    ]), false);
    globalThis.window = {}; globalThis.window.parent = globalThis.window;
    assert.equal(await asInjected(askRoom)('http://127.0.0.1:5566', 50), false);
  } finally {
    globalThis.window = saved;
  }
});

test('extension picker tag is skipped when the app loads the picker or has a picker tag yet to run', () => {
  const added = [];
  const doc = (scripts) => ({
    scripts, head: { appendChild: (el) => added.push(el) },
    createElement: () => ({ dataset: {} }),
  });
  const src = 'http://127.0.0.1:5566/__preview-picker.js';
  const add = asInjected(addPickerTag);
  const saved = { window: globalThis.window, document: globalThis.document };
  try {
    globalThis.window = {}; globalThis.document = doc([{ src: 'http://localhost:3000/app.js' }, { src: '' }]);
    assert.equal(add(src), true);
    assert.deepEqual(added, [{ src, dataset: { agentRoomPicker: 'extension' } }]);
    globalThis.document = doc([{ src: 'http://127.0.0.1:5566/__preview-picker.js?v=1' }]); // e.g. async or deferred, not run yet
    assert.equal(add(src), false);
    globalThis.window = { __agentRoomPreviewPickerInstalled: true }; globalThis.document = doc([]);
    assert.equal(add(src), false);
    assert.equal(added.length, 1);
  } finally {
    globalThis.window = saved.window; globalThis.document = saved.document;
  }
});
