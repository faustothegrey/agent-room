import {
  DEFAULT_SETTINGS, badgeText, boardUrl, hostPattern, modeFor, newlyVisible, pruneHidden, visibleItems,
} from './attention.js';
import { enablePreviewPicker } from './preview.js';

const ALARM = 'attention';
let queue = Promise.resolve();

// Serialize polling and dismissal so a pending fetch cannot overwrite a dismissal.
function enqueue(action) {
  const result = queue.then(action);
  queue = result.catch((error) => console.error('agent-room Attention', error));
  return result;
}

async function ensureAlarm() {
  if (!await chrome.alarms.get(ALARM)) await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
}

async function setBadge(available, count) {
  await chrome.action.setBadgeBackgroundColor({ color: available ? '#334b8a' : '#666666' });
  await chrome.action.setBadgeText({ text: badgeText(available, count) });
}

async function fetchAttention(address) {
  if (!await chrome.permissions.contains({ origins: [hostPattern(address)] })) throw new Error('Server access is disabled.');
  const response = await fetch(new URL('/__attention', address), {
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Attention request returned ${response.status}.`);
  const result = await response.json();
  if (!Number.isInteger(result?.server?.pid) || !Array.isArray(result?.items)) throw new Error('Invalid attention response.');
  return result;
}

const notificationKey = (id) => `notification:${id}`;

async function notify(address, items) {
  const id = crypto.randomUUID();
  const key = notificationKey(id);
  const url = boardUrl(address, items[0].board.url);
  await chrome.storage.session.set({ [key]: url });
  try {
    await chrome.notifications.create(id, {
      type: 'basic', iconUrl: 'icon.png', title: 'agent-room',
      message: items.length === 1 ? items[0].text : `${items.length} new items in agent-room`,
    });
  } catch (error) {
    await chrome.storage.session.remove(key);
    throw error;
  }
}

async function poll({ popup = false } = {}) {
  const { settings = DEFAULT_SETTINGS, hidden } = await chrome.storage.local.get(['settings', 'hidden']);
  const { address, modes } = settings;
  const { pollState: previous } = await chrome.storage.session.get('pollState');
  let reply;
  try {
    reply = await fetchAttention(address);
  } catch {
    await chrome.storage.session.set({ pollState: previous?.address === address
      ? { ...previous, available: false } : { address, available: false, ids: [], visibleIds: [] } });
    await setBadge(false, 0);
    return { available: false };
  }

  const ids = reply.items.map(({ id }) => id);
  const server = JSON.stringify([reply.server.pid, reply.server.startedAt]);
  const current = { address, server, available: true, ids };
  const state = { address, ...pruneHidden(hidden?.address === address ? hidden : { dismissed: [], seen: [] }, ids) };
  const items = visibleItems(reply.items, modes, state);
  const incoming = newlyVisible(items, previous, current);
  const read = popup ? items.filter(({ kind }) => modeFor(kind, modes) === 'clearable').map(({ id }) => id) : [];
  const seenNow = new Set(read);
  state.seen.push(...read);
  const visibleIds = items.filter(({ id }) => !seenNow.has(id)).map(({ id }) => id);
  await chrome.storage.local.set({ hidden: state });
  await chrome.storage.session.set({ pollState: { ...current, visibleIds } });
  await setBadge(true, visibleIds.length);
  if (incoming.length) await notify(address, incoming).catch((error) => console.error('agent-room notification', error));
  return { available: true, address, server, items };
}

async function dismiss({ address, server, id }) {
  const { pollState } = await chrome.storage.session.get('pollState');
  if (pollState?.address !== address || pollState.server !== server || !pollState.ids.includes(id)) return;
  const { hidden } = await chrome.storage.local.get('hidden');
  if (!hidden.dismissed.includes(id)) {
    await chrome.storage.local.set({ hidden: { ...hidden, dismissed: [...hidden.dismissed, id] } });
  }
  const visibleIds = pollState.visibleIds.filter((visibleId) => visibleId !== id);
  await chrome.storage.session.set({ pollState: { ...pollState, visibleIds } });
  await setBadge(pollState.available, visibleIds.length);
}

async function openTab(url) {
  const { origin, pathname } = new URL(url);
  const tabs = await chrome.tabs.query({ url: `${hostPattern(origin).slice(0, -1)}${pathname.slice(1)}*` });
  // Chrome match patterns allow every port. Prefer the exact address, including its port and query.
  const tab = tabs.find((candidate) => (candidate.pendingUrl ?? candidate.url) === url);
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

chrome.runtime.onInstalled.addListener(() => { enqueue(poll); });
chrome.runtime.onStartup.addListener(() => { enqueue(poll); });
chrome.alarms.onAlarm.addListener(({ name }) => { if (name === ALARM) enqueue(poll); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) enqueue(poll);
});
chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  let result;
  if (message.type === 'popup') result = enqueue(() => poll({ popup: true }));
  else if (message.type === 'dismiss') result = enqueue(() => dismiss(message));
  else if (message.type === 'open') result = Promise.resolve().then(() => openTab(boardUrl(message.address, message.path)));
  else return false;
  result.then((value) => respond({ value }), (error) => respond({ error: error.message }));
  return true;
});
chrome.notifications.onClicked.addListener((id) => {
  enqueue(async () => {
    const key = notificationKey(id);
    const { [key]: url } = await chrome.storage.session.get(key);
    if (url) await openTab(url);
    await chrome.notifications.clear(id);
    await chrome.storage.session.remove(key);
  });
});
chrome.notifications.onClosed.addListener((id) => {
  enqueue(() => chrome.storage.session.remove(notificationKey(id)));
});

// Each load of a local app in a room's Preview frame gets the picker (SPA navigation keeps it).
chrome.webNavigation.onDOMContentLoaded.addListener((details) => {
  enablePreviewPicker(chrome, details).catch((error) => console.error('agent-room Preview picker', error));
}, { url: [{ schemes: ['http'], hostEquals: 'localhost' }, { schemes: ['http'], hostEquals: '127.0.0.1' }] });

ensureAlarm().catch((error) => console.error('agent-room alarm', error));
