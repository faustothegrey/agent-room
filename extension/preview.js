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

// The name the room gives its Preview iframe (web/src/App.tsx): the frame sees it as window.name.
export const PREVIEW_FRAME_NAME = 'agent-room-preview';

// Runs in the app frame (main world): adds the picker tag to the Preview frame unless the picker
// is already there.
export function addPickerTag(src, frameName) {
  if (window.name !== frameName) return false;
  if (window.__agentRoomPreviewPickerInstalled || document.querySelector('script[data-agent-room-picker]')) return false;
  const script = document.createElement('script');
  script.src = src;
  script.dataset.agentRoomPicker = 'extension';
  (document.head || document.documentElement).appendChild(script);
  return true;
}

// Adds the picker to a frame that loaded in a tab when it is the Preview frame of an agent-room
// page: a local HTTP app framed directly by a loopback room page, under the Preview frame's name.
// documentId pins the injection to the document that loaded, not a later one in the same frame.
export async function enablePreviewPicker(chrome, { tabId, frameId, parentFrameId, documentId, url }) {
  if (frameId === 0 || parentFrameId !== 0 || !isLocalApp(url)) return false;
  const top = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  const src = top && pickerScriptFor(top.url);
  if (!src) return false;
  const [added] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [documentId] }, world: 'MAIN', func: addPickerTag, args: [src, PREVIEW_FRAME_NAME],
  });
  return added?.result === true;
}
