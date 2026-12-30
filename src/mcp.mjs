#!/usr/bin/env node
// MCP stdio service for local clients (such as Hermes Agent).
// Speaks newline-delimited JSON-RPC 2.0 over stdin/stdout with no external dependencies.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const { parseSayInput } = await import('./screen-events.mjs');
const { readCheckpoint, closedBoards } = await import('./checkpoints.mjs');
const { meterTime } = await import('./usage.mjs');
const { QUEUE_REL_DIR, checkQueuedBoardFile, createQueue, queueStateFilePath } = await import('./queue.mjs');
const { readRoomField } = await import('./boards.mjs');

export const DEFAULT_PORT = 5566;
export const ROOM_MCP_BIN = fileURLToPath(new URL('../bin/room-mcp', import.meta.url));
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const DATED = /^\d{4}-\d{2}-\d{2}-/;
const SERVER_INFO = { name: 'agent-room', version: '0.1.0' };
const DEFAULT_MESSAGE_LIMIT = 15;

export const roomsFilePath = (home = homedir()) => join(home, '.local', 'state', 'agent-room', 'rooms.json');

export const TOOLS = [
  {
    name: 'list_rooms',
    description: 'List known agent-room rooms (saved in ~/.local/state/agent-room/rooms.json plus any open on the running local server), with running status, active board, and any declared room MCP service (not verified running).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_boards',
    description: 'List open boards (in discussions/) and brainstorms (in brainstorms/) for a room folder, excluding discussions/archive/ and discussions/deferred/, with running/active status from the local server.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
      },
      required: ['root'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'read_board',
    description: 'Read a board\'s status (working, waiting for the User, or blocked/paused with its reason), recent messages, and session token totals. Reads live state from the running local server when the board is open, or saved state from disk when it is not open.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
        board: {
          type: 'string',
          description: 'Board reference: full ref (discussions/<name> or brainstorms/<name>) or bare folder name (refused if ambiguous).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum number of recent messages to return (default 15).',
        },
      },
      required: ['root', 'board'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'open_board',
    description: 'Open a board on the running local agent-room server. If the board is already open, returns its existing context without opening a duplicate; otherwise opens it in a new context (as Resume does) without closing or switching any other open context.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
        board: {
          type: 'string',
          description: 'Board reference: full ref (discussions/<name> or brainstorms/<name>) or bare folder name (refused if ambiguous).',
        },
      },
      required: ['root', 'board'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'send_message',
    description: 'Send a plain message or /summary to an already-open board on the running local agent-room server (refuses if the board is not open, and refuses every other slash command). If this call times out or returns an error, check with read_board whether the message arrived before sending it again.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
        board: {
          type: 'string',
          description: 'Board reference: full ref (discussions/<name> or brainstorms/<name>) or bare folder name (refused if ambiguous).',
        },
        text: {
          type: 'string',
          description: 'Plain message text or /summary. Every other slash command is refused.',
        },
      },
      required: ['root', 'board', 'text'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_usage',
    description: 'Read the running local server\'s cached subscription quota gauges (never runs a fresh provider probe), showing percent used, time window, and reading age per provider.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_board_queue',
    description: 'List queued board files in a room\'s discussions/queue/ directory in saved queue order, with exact file name, kind, title, why, from, by, and date.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
      },
      required: ['root'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'read_queued_board',
    description: 'Read the raw Markdown (front matter and body) of a single queued board file from a room\'s discussions/queue/ directory.',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Path to the room root folder (containing discussions/ or brainstorms/).',
        },
        fileName: {
          type: 'string',
          description: 'Queued board file name as listed by list_board_queue (e.g. 2026-12-12-slug.md) or discussions/queue/<name>.',
        },
      },
      required: ['root', 'fileName'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
];

function isDirectory(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function safeRealpath(p) {
  try { return realpathSync(p); } catch { return null; }
}

export function resolvePort(env = process.env) {
  const raw = env?.AGENT_ROOM_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  if (/^\d+$/.test(String(raw))) {
    const port = Number(raw);
    if (port >= 1 && port <= 65535) return port;
  }
  throw new Error(`AGENT_ROOM_PORT must be a port number from 1 to 65535, not "${raw}"`);
}

function readSavedRooms(file) {
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rooms) ? parsed.rooms : [];
    return list.filter((entry) => typeof entry === 'string' && entry.length > 0);
  } catch {
    return [];
  }
}

export async function fetchRunningRooms(port, fetchImpl = fetch) {
  try {
    const base = `http://127.0.0.1:${port}`;
    const get = async (path) => {
      const res = await fetchImpl(base + path, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) throw new Error('Server did not answer');
      return res.json();
    };
    const health = await get('/__health');
    if (health.app !== 'agent-room' || !Array.isArray(health.rooms) ||
        !health.rooms.every((r) => r && typeof r.id === 'string' && typeof r.root === 'string')) {
      return { reachable: false, rooms: [] };
    }
    const rooms = await Promise.all(health.rooms.map(async (r) => {
      const room = await get(`/r/${encodeURIComponent(r.id)}/__health`);
      if (room.app !== 'agent-room' || room.root !== r.root) throw new Error('Invalid room health');
      return { ...r, board: room.board };
    }));
    return { reachable: true, rooms };
  } catch {
    return { reachable: false, rooms: [] };
  }
}

function textResult(text, isError = false) {
  const result = { content: [{ type: 'text', text }] };
  if (isError) result.isError = true;
  return result;
}

export async function listRoomsTool(opts = {}) {
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const file = opts.roomsFile ?? roomsFilePath(opts.home ?? homedir());
  const saved = readSavedRooms(file);
  const { reachable, rooms: running } = await fetchRunningRooms(port, opts.fetch ?? fetch);

  const byRoot = new Map();
  for (const r of running) {
    const root = safeRealpath(r.root) ?? r.root;
    let entry = byRoot.get(root);
    if (!entry) {
      entry = { root, status: 'running', active: [] };
      byRoot.set(root, entry);
    }
    if (r.board && !entry.active.includes(r.board)) {
      entry.active.push(r.board);
    }
  }

  let skippedMissing = 0;
  for (const p of saved) {
    if (!isDirectory(p)) {
      skippedMissing++;
      continue;
    }
    const root = safeRealpath(p) ?? p;
    if (!byRoot.has(root)) {
      byRoot.set(root, {
        root,
        status: reachable ? 'not running on this server' : 'unknown',
        active: [],
      });
    }
  }

  const launcher = opts.roomMcpBin ?? ROOM_MCP_BIN;
  const rows = [...byRoot.values()].sort((a, b) => a.root.localeCompare(b.root));
  const lines = [];
  if (!reachable) {
    lines.push(`No agent-room server answered on 127.0.0.1:${port} (saved rooms' running status is unknown).`);
  }
  if (!rows.length) {
    lines.push('No rooms found.');
  } else {
    for (const r of rows) {
      const hasMcp = Boolean(readRoomField(r.root, 'mcp', { allowEmpty: true }));
      const mcpSuffix = hasMcp ? ' · MCP service declared (not verified running)' : '';
      if (r.status === 'running') {
        const active = r.active.length ? r.active.join(', ') : 'none';
        lines.push(`- ${r.root} — running, active: ${active}${mcpSuffix}`);
      } else {
        lines.push(`- ${r.root} — ${r.status}${mcpSuffix}`);
      }
      if (hasMcp) {
        lines.push(`  MCP command: ${JSON.stringify(launcher)}`);
        lines.push(`  MCP args: ${JSON.stringify([r.root])}`);
      }
    }
  }
  if (skippedMissing > 0) {
    const noun = skippedMissing === 1 ? 'folder' : 'folders';
    const verb = skippedMissing === 1 ? 'exists' : 'exist';
    lines.push(`Skipped ${skippedMissing} saved ${noun} that no longer ${verb}.`);
  }
  return textResult(lines.join('\n'));
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return p;
}

export async function listBoardsTool(args = {}, opts = {}) {
  const rawRoot = args?.root;
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
    return textResult('Missing required argument: root', true);
  }
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const home = opts.home ?? homedir();
  const resolved = resolve(expandHome(rawRoot.trim(), home));
  if (!isDirectory(resolved)) {
    return textResult(`Folder does not exist or is not a directory: ${rawRoot}`, true);
  }
  const realRoot = safeRealpath(resolved) ?? resolved;
  const discDir = join(realRoot, 'discussions');
  const brainDir = join(realRoot, 'brainstorms');
  const hasDisc = isDirectory(discDir);
  const hasBrain = isDirectory(brainDir);
  if (!hasDisc && !hasBrain) {
    return textResult(`Not a room folder (no discussions/ or brainstorms/ directory): ${realRoot}`, true);
  }

  const items = [];
  const scan = (dir, prefix, kind) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && DATED.test(entry.name)) {
        const itemKind = kind === 'sprint' && existsSync(join(dir, entry.name, '.workbench')) ? 'workbench' : kind;
        items.push({ name: entry.name, kind: itemKind, ref: `${prefix}/${entry.name}` });
      }
    }
  };
  if (hasDisc) scan(discDir, 'discussions', 'sprint');
  if (hasBrain) scan(brainDir, 'brainstorms', 'brainstorm');
  items.sort((a, b) => b.name.localeCompare(a.name) || a.kind.localeCompare(b.kind));

  const { reachable, rooms: running } = await fetchRunningRooms(port, opts.fetch ?? fetch);
  const activeSet = new Set();
  let statusLine;
  if (!reachable) {
    statusLine = `running status unknown (no server answered on port ${port})`;
  } else {
    const matched = running.filter((r) => (safeRealpath(r.root) ?? r.root) === realRoot);
    if (!matched.length) {
      statusLine = 'not running on this server';
    } else {
      for (const r of matched) if (r.board) activeSet.add(r.board);
      statusLine = activeSet.size
        ? `running (active: ${[...activeSet].join(', ')})`
        : 'running (no active board)';
    }
  }

  const lines = [`Room: ${realRoot}`, `Status: ${statusLine}`];
  if (!items.length) {
    lines.push('No open boards or brainstorms.');
  } else {
    for (const item of items) {
      const mark = activeSet.has(item.ref) ? ' [active]' : '';
      lines.push(`- ${item.name} (${item.kind})${mark}`);
    }
  }
  return textResult(lines.join('\n'));
}

function resolveRoomRoot(rawRoot, home) {
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
    return { error: 'Missing required argument: root' };
  }
  const resolved = resolve(expandHome(rawRoot.trim(), home));
  if (!isDirectory(resolved)) {
    return { error: `Folder does not exist or is not a directory: ${rawRoot}` };
  }
  const realRoot = safeRealpath(resolved) ?? resolved;
  if (!isDirectory(join(realRoot, 'discussions')) && !isDirectory(join(realRoot, 'brainstorms'))) {
    return { error: `Not a room folder (no discussions/ or brainstorms/ directory): ${realRoot}` };
  }
  return { realRoot };
}

export function resolveBoardRef(realRoot, rawBoard, runningRooms = []) {
  if (typeof rawBoard !== 'string' || !rawBoard.trim()) {
    return { error: 'Missing required argument: board' };
  }
  const cleaned = rawBoard.trim().replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('\\') || cleaned.startsWith('/')) {
    return { error: `Invalid board reference: ${rawBoard}` };
  }
  const parts = cleaned.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    return { error: `Invalid board reference: ${rawBoard}` };
  }
  const openRefs = new Set(
    runningRooms
      .filter((r) => (safeRealpath(r.root) ?? r.root) === realRoot && typeof r.board === 'string')
      .map((r) => r.board),
  );
  if (parts.length === 1) {
    const name = parts[0];
    const discRef = `discussions/${name}`;
    const brainRef = `brainstorms/${name}`;
    const hasDisc = openRefs.has(discRef) || isDirectory(join(realRoot, discRef));
    const hasBrain = openRefs.has(brainRef) || isDirectory(join(realRoot, brainRef));
    if (hasDisc && hasBrain) {
      return { error: `Board "${name}" is ambiguous: it exists as both ${discRef} and ${brainRef}. Specify the full ref.` };
    }
    if (hasDisc) return { ref: discRef, prefix: 'discussions', section: null, name, checkpointKey: name };
    if (hasBrain) return { ref: brainRef, prefix: 'brainstorms', section: null, name, checkpointKey: brainRef };
    return { error: `Board not found: ${rawBoard} in ${realRoot}` };
  }
  const [prefix] = parts;
  if ((prefix !== 'discussions' && prefix !== 'brainstorms')
      || (parts.length !== 2 && !(parts.length === 3 && (parts[1] === 'archive' || parts[1] === 'deferred')))) {
    return { error: `Invalid board reference "${rawBoard}": use discussions/<name>, brainstorms/<name>, or a bare folder name.` };
  }
  const name = parts.at(-1);
  const section = parts.length === 3 ? parts[1] : null;
  if (!openRefs.has(cleaned) && !isDirectory(join(realRoot, cleaned))) {
    return { error: `Board not found: ${rawBoard} in ${realRoot}` };
  }
  const checkpointKey = prefix === 'brainstorms' ? `brainstorms/${name}` : name;
  return { ref: cleaned, prefix, section, name, checkpointKey };
}

function fmtTokens(n) {
  const value = Number(n ?? 0);
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function formatTotalsLines(totals) {
  if (!totals || !totals.length) return ['  none recorded'];
  return totals.map((t) => {
    if (!t.turns) return `  ${t.name}: no turns yet`;
    const cost = typeof t.cost === 'number' ? ` · $${t.cost.toFixed(2)}` : '';
    return `  ${t.name}: ${t.turns} turn${t.turns === 1 ? '' : 's'} · ${fmtTokens(t.input)} in (${fmtTokens(t.cached)} cached) · ${fmtTokens(t.output)} out${cost}`;
  });
}

function formatMessagesSection(messages, limit) {
  if (!messages.length) return ['Recent messages: none'];
  const shown = messages.slice(-limit);
  const header = shown.length < messages.length
    ? `Recent messages (last ${shown.length} of ${messages.length}):`
    : `Recent messages (${shown.length}):`;
  const lines = [header];
  for (const m of shown) {
    const flags = [m.error && 'error', m.pass && 'pass'].filter(Boolean).join(', ');
    const label = flags ? `${m.speaker} (${flags})` : m.speaker;
    lines.push(`- ${label}: ${m.text ?? ''}`);
  }
  return lines;
}

function readBoardFromDisk(realRoot, resolved, limit, stateDir) {
  const saved = readCheckpoint(realRoot, resolved.checkpointKey, stateDir);
  const validSaved = saved && !saved.invalid ? saved : null;
  const isClosed = resolved.section !== null || closedBoards(realRoot, stateDir).includes(resolved.name);
  const statusText = isClosed
    ? 'not open (closed)'
    : validSaved && !validSaved.fresh
      ? 'not open (paused)'
      : 'not open (not started)';
  const title = typeof validSaved?.discussion?.title === 'string' ? validSaved.discussion.title : resolved.name;
  const rawTranscript = Array.isArray(validSaved?.state?.transcript) ? validSaved.state.transcript : [];
  const messages = rawTranscript
    .filter((m) => !m.summary)
    .map((m) => ({
      speaker: m.outcome
        ? (m.outcome === 'agreed' ? `Summary — agreed, by ${m.by}` : `Summary — not agreed: the last version, by ${m.by}`)
        : m.speaker,
      text: m.text ?? '',
      error: !!m.error,
      pass: !!m.pass,
    }));
  const totalsObj = validSaved?.totals && typeof validSaved.totals === 'object' ? validSaved.totals : null;
  const totals = totalsObj
    ? Object.entries(totalsObj).map(([name, t]) => ({
        name,
        turns: t?.turns ?? 0,
        input: t?.input ?? 0,
        cached: t?.cached ?? 0,
        output: t?.output ?? 0,
        ...(typeof t?.cost === 'number' && { cost: t.cost }),
      }))
    : [];
  const lines = [
    `Board: ${resolved.ref} (${title})`,
    `Room: ${realRoot}`,
    `Status: ${statusText}`,
    'Session tokens:',
    ...formatTotalsLines(totals),
    ...formatMessagesSection(messages, limit),
  ];
  if (!messages.length) {
    const tDir = join(realRoot, resolved.ref, 'transcripts');
    if (isDirectory(tDir)) {
      const files = readdirSync(tDir).filter((f) => f.endsWith('.md')).sort();
      const latest = files.at(-1);
      if (latest) {
        const excerpt = readFileSync(join(tDir, latest), 'utf8').trim().slice(-1500);
        if (excerpt) lines.push(`Latest transcript file (${latest}, tail):`, excerpt);
      }
    }
  }
  return lines;
}

export async function readBoardTool(args = {}, opts = {}) {
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const home = opts.home ?? homedir();
  const rootRes = resolveRoomRoot(args?.root, home);
  if (rootRes.error) return textResult(rootRes.error, true);
  const { realRoot } = rootRes;

  const limit = Number.isInteger(args?.limit) && args.limit >= 1 && args.limit <= 100
    ? args.limit
    : DEFAULT_MESSAGE_LIMIT;

  const fetchImpl = opts.fetch ?? fetch;
  const { reachable, rooms: running } = await fetchRunningRooms(port, fetchImpl);
  const boardRes = resolveBoardRef(realRoot, args?.board, running);
  if (boardRes.error) return textResult(boardRes.error, true);

  if (reachable) {
    const open = running.find((r) => (safeRealpath(r.root) ?? r.root) === realRoot && r.board === boardRes.ref);
    if (open) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/r/${encodeURIComponent(open.id)}/__board`, {
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) {
          const msg = await res.text().catch(() => `HTTP ${res.status}`);
          return textResult(`Could not read open board ${boardRes.ref}: ${msg}`, true);
        }
        const data = await res.json();
        const st = data.status ?? {};
        const statusLabel = st.state === 'working'
          ? 'working'
          : st.state === 'blocked'
            ? 'blocked/paused'
            : 'waiting for the User';
        const statusLine = st.reason ? `${statusLabel} — ${st.reason}` : statusLabel;
        const lines = [
          `Board: ${data.board ?? boardRes.ref} (${data.title ?? boardRes.name}) [${data.kind ?? 'board'}, context ${data.id ?? open.id}]`,
          `Room: ${realRoot}`,
          `Status: ${statusLine}`,
          'Session tokens:',
          ...formatTotalsLines(data.totals ?? []),
          ...formatMessagesSection(data.messages ?? [], limit),
        ];
        return textResult(lines.join('\n'));
      } catch (err) {
        return textResult(`Error reading open board ${boardRes.ref} from 127.0.0.1:${port}: ${err.message}`, true);
      }
    }
  }

  const lines = [];
  if (!reachable) {
    lines.push(`No agent-room server answered on 127.0.0.1:${port} (live status is unknown; reading saved state from disk).`);
  }
  lines.push(...readBoardFromDisk(realRoot, boardRes, limit, opts.stateDir));
  return textResult(lines.join('\n'));
}

export async function openBoardTool(args = {}, opts = {}) {
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const home = opts.home ?? homedir();
  const rootRes = resolveRoomRoot(args?.root, home);
  if (rootRes.error) return textResult(rootRes.error, true);
  const { realRoot } = rootRes;

  const fetchImpl = opts.fetch ?? fetch;
  const { reachable, rooms: running } = await fetchRunningRooms(port, fetchImpl);
  if (!reachable) {
    return textResult(`No agent-room server answered on 127.0.0.1:${port}. Start agent-room first.`, true);
  }

  const boardRes = resolveBoardRef(realRoot, args?.board, running);
  if (boardRes.error) return textResult(boardRes.error, true);

  const existing = running.find((r) => (safeRealpath(r.root) ?? r.root) === realRoot && r.board === boardRes.ref);
  if (existing) {
    return textResult(`Board ${boardRes.ref} is already open (context ${existing.id}, room ${realRoot}).`);
  }

  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/__open-board`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: realRoot, board: boardRes.ref }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => `HTTP ${res.status}`);
      return textResult(`Could not open ${boardRes.ref}: ${msg}`, true);
    }
    const opened = await res.json();
    const verb = opened.existing ? 'is already open' : 'opened in a new context';
    return textResult(`Board ${opened.board ?? boardRes.ref} ${verb} (context ${opened.id}, room ${realRoot}).`);
  } catch (err) {
    return textResult(`Error opening ${boardRes.ref} on 127.0.0.1:${port}: ${err.message}`, true);
  }
}

export async function sendMessageTool(args = {}, opts = {}) {
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const home = opts.home ?? homedir();
  const rootRes = resolveRoomRoot(args?.root, home);
  if (rootRes.error) return textResult(rootRes.error, true);
  const { realRoot } = rootRes;

  const parsed = parseSayInput(args?.text);
  if (parsed.empty) {
    return textResult('Nothing to send.', true);
  }
  if (parsed.isCommand && parsed.text !== '/summary') {
    return textResult(`Refused command "${parsed.command}": send_message only accepts plain messages and /summary.`, true);
  }

  const fetchImpl = opts.fetch ?? fetch;
  const { reachable, rooms: running } = await fetchRunningRooms(port, fetchImpl);
  if (!reachable) {
    return textResult(`No agent-room server answered on 127.0.0.1:${port}. Start agent-room first.`, true);
  }

  const boardRes = resolveBoardRef(realRoot, args?.board, running);
  if (boardRes.error) return textResult(boardRes.error, true);

  const target = running.find((r) => (safeRealpath(r.root) ?? r.root) === realRoot && r.board === boardRes.ref);
  if (!target) {
    return textResult(`Board "${boardRes.ref}" is not open in ${realRoot}. Open it with open_board first.`, true);
  }

  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/r/${encodeURIComponent(target.id)}/__say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: parsed.text, board: boardRes.ref }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => `HTTP ${res.status}`);
      return textResult(`Could not send to ${boardRes.ref}: ${msg}`, true);
    }
    const kind = parsed.text === '/summary' ? '/summary' : 'message';
    return textResult(`Sent ${kind} to ${boardRes.ref} (context ${target.id}).`);
  } catch (err) {
    return textResult(`Error sending to ${boardRes.ref} on 127.0.0.1:${port}: ${err.message}. Check read_board before sending again.`, true);
  }
}

export async function getUsageTool(opts = {}) {
  const env = opts.env ?? process.env;
  let port;
  try { port = opts.port ?? resolvePort(env); }
  catch (err) { return textResult(err.message, true); }

  const fetchImpl = opts.fetch ?? fetch;
  let data;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/__usage`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      return textResult(`Could not read usage from 127.0.0.1:${port}: HTTP ${res.status}`, true);
    }
    data = await res.json();
  } catch {
    return textResult(`No agent-room server answered on 127.0.0.1:${port}.`, true);
  }

  const now = opts.now ?? new Date();
  const providers = Array.isArray(data?.providers) ? data.providers : [];
  if (!providers.length) {
    return textResult('Quota usage: unavailable.');
  }
  const lines = ['Cached subscription quota (no fresh probe):'];
  for (const entry of providers) {
    const gauges = Array.isArray(entry.gauges) ? entry.gauges.filter((g) => typeof g?.used === 'number') : [];
    if (!gauges.length) {
      const suffix = entry.lastRefreshFailed ? ' (latest refresh failed)' : '';
      lines.push(`- ${entry.provider}: unavailable${suffix}`);
      continue;
    }
    const parts = gauges.map((g) => {
      const prefix = g.group ? `${g.group} ` : '';
      const reset = g.resets ? `, resets ${g.resets}` : '';
      return `${prefix}${g.used}% used (${g.label}${reset})`;
    });
    const age = entry.measuredAt ? meterTime(entry.measuredAt, now) : '';
    const agePart = age ? ` — reading ${age}` : '';
    const failPart = entry.lastRefreshFailed ? ' (last successful reading; latest refresh failed)' : '';
    lines.push(`- ${entry.provider}: ${parts.join(', ')}${agePart}${failPart}`);
  }
  return textResult(lines.join('\n'));
}

function resolveSafeQueueDir(realRoot) {
  const queueDir = join(realRoot, QUEUE_REL_DIR);
  if (!existsSync(queueDir)) return null;
  const realQueueDir = safeRealpath(queueDir);
  if (!realQueueDir || !isDirectory(realQueueDir)) return null;
  const rel = relative(realRoot, realQueueDir);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return realQueueDir;
}

export async function listBoardQueueTool(args = {}, opts = {}) {
  const home = opts.home ?? homedir();
  const rootRes = resolveRoomRoot(args?.root, home);
  if (rootRes.error) return textResult(rootRes.error, true);
  const { realRoot } = rootRes;

  if (!resolveSafeQueueDir(realRoot)) {
    return textResult(`No queued boards in ${realRoot}.`);
  }

  const queueStateFile = opts.queueStateFile ?? queueStateFilePath(realRoot, home);
  const queuedBoards = createQueue({}).listQueuedBoards({ root: realRoot, queueStateFile });
  if (!queuedBoards.length) {
    return textResult(`No queued boards in ${realRoot}.`);
  }

  const lines = [`Board queue for ${realRoot} (${queuedBoards.length}):`];
  for (const queuedBoard of queuedBoards) {
    const meta = [];
    if (queuedBoard.date) meta.push(`date: ${queuedBoard.date}`);
    if (queuedBoard.by) meta.push(`by: ${queuedBoard.by}`);
    if (queuedBoard.from) meta.push(`from: ${queuedBoard.from}`);
    const metaPart = meta.length ? ` | ${meta.join(', ')}` : '';
    const whyPart = queuedBoard.why ? ` — ${queuedBoard.why}` : '';
    lines.push(`- ${queuedBoard.id} [${queuedBoard.kind}] ${queuedBoard.title}${whyPart}${metaPart}`);
  }
  return textResult(lines.join('\n'));
}

export async function readQueuedBoardTool(args = {}, opts = {}) {
  const home = opts.home ?? homedir();
  const rootRes = resolveRoomRoot(args?.root, home);
  if (rootRes.error) return textResult(rootRes.error, true);
  const { realRoot } = rootRes;

  const rawFileName = args?.fileName;
  if (typeof rawFileName !== 'string' || !rawFileName.trim()) {
    return textResult('Missing required argument: fileName', true);
  }
  const prefix = 'discussions/queue/';
  const name = rawFileName.startsWith(prefix) ? rawFileName.slice(prefix.length) : rawFileName;

  const queueDir = resolveSafeQueueDir(realRoot);
  const check = checkQueuedBoardFile(queueDir, name);
  if (!check.safe) {
    return textResult(`Invalid queued board reference: ${rawFileName}`, true);
  }
  if (!check.eligible) {
    return textResult(`Queued board not found: ${name} (use list_board_queue).`, true);
  }
  try {
    return textResult(readFileSync(check.path, 'utf8'));
  } catch {
    return textResult(`Queued board not found: ${name} (use list_board_queue).`, true);
  }
}

export async function handleMessage(msg, opts = {}) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const { id, method, params } = msg;

  // Notifications carry no id and must not receive a response.
  if (!hasId) return null;

  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
  }

  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
      ? requested
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === 'list_rooms') {
      return { jsonrpc: '2.0', id, result: await listRoomsTool(opts) };
    }
    if (name === 'list_boards') {
      return { jsonrpc: '2.0', id, result: await listBoardsTool(args, opts) };
    }
    if (name === 'read_board') {
      return { jsonrpc: '2.0', id, result: await readBoardTool(args, opts) };
    }
    if (name === 'open_board') {
      return { jsonrpc: '2.0', id, result: await openBoardTool(args, opts) };
    }
    if (name === 'send_message') {
      return { jsonrpc: '2.0', id, result: await sendMessageTool(args, opts) };
    }
    if (name === 'get_usage') {
      return { jsonrpc: '2.0', id, result: await getUsageTool(opts) };
    }
    if (name === 'list_board_queue') {
      return { jsonrpc: '2.0', id, result: await listBoardQueueTool(args, opts) };
    }
    if (name === 'read_queued_board') {
      return { jsonrpc: '2.0', id, result: await readQueuedBoardTool(args, opts) };
    }
    return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } };
  }

  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function serveStdio(input = process.stdin, output = process.stdout, opts = {}) {
  const rl = createInterface({ input, crlfDelay: Infinity });
  let chain = Promise.resolve();
  const send = (res) => {
    if (res) output.write(JSON.stringify(res) + '\n');
  };
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    chain = chain.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      try {
        send(await handleMessage(msg, opts));
      } catch (err) {
        if (Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message ?? 'Internal error' } });
        }
      }
    });
  });
  return { rl, done: () => chain };
}

const isMain = process.argv[1]
  && (safeRealpath(fileURLToPath(import.meta.url)) ?? fileURLToPath(import.meta.url))
    === (safeRealpath(resolve(process.argv[1])) ?? resolve(process.argv[1]));

if (isMain) {
  serveStdio();
}
