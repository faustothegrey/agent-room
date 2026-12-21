// Enables the room's Preview picker in the framed local app without a manual <script> tag.
// The extension only adds the same tag the manual setup uses (served by the room page's own
// server), so the picker has one implementation and takes its room origin from its script URL.

const LOOPBACK = new Set(['localhost', '127.0.0.1']);
const ROOM_PATH = /^\/(?:r\/[^/]+\/)?__room$/;

const parse = (value) => { try { return new URL(value); } catch { return null; } };

// A local HTTP page: the only kind of app frame the picker is added to.
export function isLocalApp(value) {
  const url = parse(value);
  return !!url && url.protocol === 'http:' && LOOPBACK.has(url.hostname);
}

// The agent-room picker script for a top-level room page on a loopback address, or null.
export function pickerScriptFor(roomPage) {
  const url = parse(roomPage);
  if (!url || !isLocalApp(url.href) || !ROOM_PATH.test(url.pathname)) return null;
  return `${url.origin}/__preview-picker.js`;
}

// askRoom and addPickerTag run in the app frame, where Chrome sends only their source text: they
// must not use anything else from this module.

// Runs in the app frame (isolated world): asks the room page whether this frame is its active
// Preview frame. The room answers only a frame that passes its picker-message checks (the
// configured app origin and its Preview iframe's window), and only the parent's answer counts.
export function askRoom(roomOrigin, timeoutMs) {
  return new Promise((resolve) => {
    if (window.parent === window) { resolve(false); return; }
    const nonce = crypto.randomUUID();
    const onMessage = (event) => {
      if (event.source !== window.parent || event.origin !== roomOrigin) return;
      if (event.data?.type === 'agent-room:preview-ready-ok' && event.data.nonce === nonce) done(true);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    function done(ok) { clearTimeout(timer); window.removeEventListener('message', onMessage, true); resolve(ok); }
    window.addEventListener('message', onMessage, true);
    window.parent.postMessage({ type: 'agent-room:preview-ready', nonce }, roomOrigin);
  });
}

// Runs in the app frame (main world): adds the picker tag unless the picker is already there,
// counting a picker tag that has not run yet (async or deferred) as there.
export function addPickerTag(src) {
  if (window.__agentRoomPreviewPickerInstalled) return false;
  for (const tag of document.scripts) if (/__preview-picker\.js(?:\?|$)/.test(tag.src || '')) return false;
  const script = document.createElement('script');
  script.src = src;
  script.dataset.agentRoomPicker = 'extension';
  (document.head || document.documentElement).appendChild(script);
  return true;
}

// Adds the picker to a frame that loaded in a tab when it is the active Preview frame of an
// agent-room page: a local HTTP app framed directly by a loopback room page that answers its
// readiness message. documentId pins both steps to the document that loaded.
export async function enablePreviewPicker(chrome, { tabId, frameId, parentFrameId, documentId, url }, timeoutMs = 5000) {
  if (frameId === 0 || parentFrameId !== 0 || !isLocalApp(url)) return false;
  const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  const src = top && pickerScriptFor(top.url);
  if (!src) return false;
  const target = { tabId, documentIds: [documentId] };
  const [ready] = await chrome.scripting.executeScript({ target, func: askRoom, args: [new URL(src).origin, timeoutMs] });
  if (ready?.result !== true) return false;
  const [added] = await chrome.scripting.executeScript({ target, world: 'MAIN', func: addPickerTag, args: [src] });
  return added?.result === true;
}
