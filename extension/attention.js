export const DEFAULT_ADDRESS = 'http://127.0.0.1:5566';
export const KINDS = {
  'auto-dev-paused': { label: 'Auto dev paused', mode: 'sticky' },
  'worker-failed': { label: 'Worker failed', mode: 'sticky' },
  'summary-waiting': { label: 'Summary waiting', mode: 'sticky' },
  'round-ended': { label: 'Discussion round ended', mode: 'clearable' },
  'scheduled-done': { label: 'Scheduled run finished', mode: 'clearable' },
  'scheduled-failed': { label: 'Scheduled run failed or stopped', mode: 'clearable' },
  'scheduled-skipped': { label: 'Scheduled run skipped', mode: 'clearable' },
};
export const DEFAULT_SETTINGS = { address: DEFAULT_ADDRESS, modes: {} };

export function modeFor(kind, modes) {
  return Object.hasOwn(KINDS, kind) ? modes[kind] ?? KINDS[kind].mode : 'none';
}

export function serverOrigin(value) {
  const input = value.trim();
  const url = new URL(input);
  if (!/^https?:\/\/[^/?#\\]+\/?$/i.test(input) || url.username || url.password) {
    throw new Error('Enter an HTTP or HTTPS server address, including its port if needed.');
  }
  return url.origin;
}

export function hostPattern(address) {
  const url = new URL(address);
  return `${url.protocol}//${url.hostname}/*`;
}

export function boardUrl(address, path) {
  const url = new URL(path, address);
  if (url.origin !== address || url.username || url.password || !/^\/(?:r\/[^/]+\/)?__room$/.test(url.pathname)) {
    throw new Error('Invalid room URL.');
  }
  return url.href;
}

export function visibleItems(items, modes, hidden) {
  const dismissed = new Set(hidden.dismissed);
  const seen = new Set(hidden.seen);
  return items.filter(({ id, kind }) => {
    const mode = modeFor(kind, modes);
    return !dismissed.has(id) && (mode === 'sticky' || (mode === 'clearable' && !seen.has(id)));
  }).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function pruneHidden(hidden, reportedIds) {
  const reported = new Set(reportedIds);
  return {
    dismissed: hidden.dismissed.filter((id) => reported.has(id)),
    seen: hidden.seen.filter((id) => reported.has(id)),
  };
}

export function badgeText(available, count) {
  return available ? (count ? String(count) : '') : '!';
}

export function newlyVisible(visible, previous, current) {
  if (!previous?.available || previous.address !== current.address || previous.server !== current.server) return [];
  const known = new Set(previous.ids);
  return visible.filter(({ id }) => !known.has(id));
}
