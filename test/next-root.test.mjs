import { test } from './helpers/test.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import vm from 'node:vm';
import { route } from '../src/ui.mjs';
import * as docs from '../src/docs.mjs';

test('root React page redirects to the first room like the legacy page in UI and terminal modes', async () => {
  for (const noScreen of [false, true]) {
    const screen = { clients: new Set(), transcript: [] };
    const ctx = { id: 'first', cwd: process.cwd(), docs, screen, noScreen };
    const hub = { noScreen, rooms: new Map([['first', ctx]]) };
    const server = createServer((req, res) => route(hub, req, res));
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      for (const page of ['__room', '__next']) {
        const res = await fetch(`${origin}/${page}`, { redirect: 'manual' });
        assert.equal(res.status, 302); assert.equal(res.headers.get('location'), `/r/first/__room`);
      }
      hub.rooms.clear();
      assert.equal((await fetch(origin + '/__next', { redirect: 'manual' })).status, 404);
    } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
  }
});

test('preview picker script is served at /__preview-picker.js and reports SPA routes to its script origin', async () => {
  const screen = { clients: new Set(), transcript: [] };
  const ctx = { id: 'first', cwd: process.cwd(), docs, screen, noScreen: false };
  const hub = { noScreen: false, rooms: new Map([['first', ctx]]) };
  const server = createServer((req, res) => route(hub, req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let script;
  try {
    const res = await fetch(`${origin}/__preview-picker.js`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/javascript/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
    script = await res.text();
    assert.equal((await fetch(`${origin}/r/first/__preview-picker.js`)).status, 200);
    assert.equal((await fetch(`${origin}/__preview-picker.js`, { method: 'POST' })).status, 405);
  } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }

  // Standalone tab (window.parent === window): does nothing.
  const standalonePosts = [];
  const standaloneWin = {
    location: { pathname: '/', search: '', hash: '' },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    postMessage(...args) { standalonePosts.push(args); },
  };
  standaloneWin.window = standaloneWin;
  standaloneWin.parent = standaloneWin;
  vm.runInNewContext(script, {
    window: standaloneWin,
    document: { currentScript: { src: `${origin}/__preview-picker.js` }, scripts: [] },
    location: standaloneWin.location,
    history: standaloneWin.history,
    URL,
  });
  assert.equal(standalonePosts.length, 0);

  // Framed app: reports initial route, pushState, replaceState, popstate, hashchange, and valid ping.
  const posted = [];
  const listeners = new Map();
  const parentWin = { postMessage(msg, targetOrigin) { posted.push({ msg: JSON.parse(JSON.stringify(msg)), targetOrigin }); } };
  const loc = { pathname: '/', search: '', hash: '' };
  const hist = {
    pushState(_s, _t, url) {
      const u = new URL(url, 'http://localhost:3000');
      loc.pathname = u.pathname; loc.search = u.search; loc.hash = u.hash;
      return 'pushed';
    },
    replaceState(_s, _t, url) {
      const u = new URL(url, 'http://localhost:3000');
      loc.pathname = u.pathname; loc.search = u.search; loc.hash = u.hash;
      return 'replaced';
    },
  };
  const win = {
    parent: parentWin,
    location: loc,
    history: hist,
    innerWidth: 1200,
    innerHeight: 700,
    devicePixelRatio: 2,
    addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, []).get(type)).push(fn); },
    removeEventListener(type, fn) { const list = listeners.get(type); if (list) { const idx = list.indexOf(fn); if (idx >= 0) list.splice(idx, 1); } },
  };
  win.window = win;
  const targetEl = {
    nodeType: 1,
    tagName: 'BUTTON',
    id: 'term-bank',
    className: 'panel-btn',
    innerText: '  Term   Bank  ',
    getAttribute() { return null; },
    getBoundingClientRect() { return { left: 960, top: 140, width: 220, height: 200 }; },
  };
  const fakeDoc = {
    currentScript: { src: `${origin}/__preview-picker.js` },
    scripts: [],
    documentElement: { appendChild(node) { node.parentNode = fakeDoc.documentElement; }, removeChild(node) { node.parentNode = null; } },
    createElement() { return { style: {}, setAttribute() {}, appendChild() {}, parentNode: null }; },
    elementFromPoint() { return targetEl; },
  };
  vm.runInNewContext(script, {
    window: win,
    document: fakeDoc,
    location: loc,
    history: hist,
    URL,
  });

  assert.deepEqual(posted, [{ msg: { type: 'agent-room:preview-route', route: '/' }, targetOrigin: origin }]);
  assert.equal(hist.pushState({}, '', '/scenes/solar-system?mode=edit'), 'pushed');
  assert.equal(hist.replaceState({}, '', '/scenes/solar-system?mode=play'), 'replaced');
  loc.pathname = '/scenes'; loc.search = ''; loc.hash = '';
  for (const fn of listeners.get('popstate') ?? []) fn();
  loc.hash = '#terms';
  for (const fn of listeners.get('hashchange') ?? []) fn();

  // Ping from wrong origin is ignored; ping from roomOrigin re-reports current route.
  for (const fn of listeners.get('message') ?? []) {
    fn({ origin: 'http://evil.example', source: parentWin, data: { type: 'agent-room:preview-ping' } });
    fn({ origin, source: parentWin, data: { type: 'agent-room:preview-ping' } });
  }

  assert.deepEqual(posted, [
    { msg: { type: 'agent-room:preview-route', route: '/' }, targetOrigin: origin },
    { msg: { type: 'agent-room:preview-route', route: '/scenes/solar-system?mode=edit' }, targetOrigin: origin },
    { msg: { type: 'agent-room:preview-route', route: '/scenes/solar-system?mode=play' }, targetOrigin: origin },
    { msg: { type: 'agent-room:preview-route', route: '/scenes' }, targetOrigin: origin },
    { msg: { type: 'agent-room:preview-route', route: '/scenes#terms' }, targetOrigin: origin },
    { msg: { type: 'agent-room:preview-route', route: '/scenes#terms' }, targetOrigin: origin },
  ]);

  // Point mode: wrong origin is ignored; valid start intercepts one click and then disarms.
  posted.length = 0;
  for (const fn of listeners.get('message') ?? []) {
    fn({ origin: 'http://evil.example', source: parentWin, data: { type: 'agent-room:preview-point-start' } });
  }
  assert.equal((listeners.get('click') ?? []).length, 0);

  for (const fn of listeners.get('message') ?? []) {
    fn({ origin, source: parentWin, data: { type: 'agent-room:preview-point-start' } });
  }
  assert.equal((listeners.get('click') ?? []).length, 1);
  let prevented = false, stopped = false, stoppedImmediate = false;
  for (const fn of [...(listeners.get('click') ?? [])]) {
    fn({
      clientX: 980,
      clientY: 160,
      target: targetEl,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stoppedImmediate = true; },
    });
  }
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(stoppedImmediate, true);
  assert.equal((listeners.get('click') ?? []).length, 0, 'disarms right after the picked click');
  assert.deepEqual(posted, [{
    msg: {
      type: 'agent-room:preview-picked',
      selector: '#term-bank',
      tag: 'button',
      text: 'Term Bank',
      rect: { x: 960, y: 140, width: 220, height: 200 },
      viewport: { width: 1200, height: 700, dpr: 2 },
      route: '/scenes#terms',
    },
    targetOrigin: origin,
  }]);

  // Escape inside the framed app cancels pointing and notifies the room.
  posted.length = 0;
  for (const fn of listeners.get('message') ?? []) {
    fn({ origin, source: parentWin, data: { type: 'agent-room:preview-point-start' } });
  }
  for (const fn of [...(listeners.get('keydown') ?? [])]) {
    fn({ key: 'Escape', preventDefault() {}, stopPropagation() {}, stopImmediatePropagation() {} });
  }
  assert.equal((listeners.get('click') ?? []).length, 0);
  assert.deepEqual(posted, [{ msg: { type: 'agent-room:preview-point-cancelled' }, targetOrigin: origin }]);
});
