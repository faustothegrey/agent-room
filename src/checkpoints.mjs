// Local checkpoint and closed-board storage under ~/.local/state/agent-room/paused/.
// Takes plain room roots and board keys (never ctx); decides nothing about session contents.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const BRAINSTORMS = 'brainstorms';
const DEFAULT_STATE_DIR = () => join(homedir(), '.local', 'state', 'agent-room', 'paused');

// Local application data, never in the discussion's replicated files. The folder keeps its former
// name, paused/: checkpoints saved by the former Pause are read as they are.
export function checkpointDirectory(root, stateDir = DEFAULT_STATE_DIR()) {
  return join(stateDir, createHash('sha256').update(realpathSync(root)).digest('hex'));
}

export function checkpointFile(root, name, stateDir = DEFAULT_STATE_DIR()) {
  return join(checkpointDirectory(root, stateDir), createHash('sha256').update(name).digest('hex') + '.json');
}

// Explicit closes are local lifecycle state, separate from checkpoints (which keep changing as
// detached worker tasks finish). Missing markers, including discussions from older versions, mean paused.
export function closedDirectory(root, stateDir = DEFAULT_STATE_DIR()) {
  return join(checkpointDirectory(root, stateDir), 'closed');
}

export function closedFile(root, name, stateDir = DEFAULT_STATE_DIR()) {
  return join(closedDirectory(root, stateDir), createHash('sha256').update(name).digest('hex'));
}

export function closedEntries(root, stateDir = DEFAULT_STATE_DIR()) {
  const dir = closedDirectory(root, stateDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^[a-f0-9]{64}$/.test(f)).flatMap((f) => {
    try {
      const text = readFileSync(join(dir, f), 'utf8');
      return [text.startsWith('{') ? JSON.parse(text) : { name: text }];
    } catch { return []; }
  });
}

export function closedBoards(root, stateDir = DEFAULT_STATE_DIR()) {
  return closedEntries(root, stateDir).map((entry) => entry.name);
}

export function setClosed(root, name, closed, snapshot = null, stateDir = DEFAULT_STATE_DIR()) {
  const file = closedFile(root, name, stateDir);
  if (closed) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(
        temp,
        snapshot ? JSON.stringify({ name, snapshot: { discussion: snapshot.board ?? snapshot.discussion, commit: snapshot.commit, parent: snapshot.parent } }) : name,
        { mode: 0o600 },
      );
      renameSync(temp, file);
    } finally { if (existsSync(temp)) unlinkSync(temp); }
  } else {
    try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
}

// Boards that have merged worker work into the room's branch (used by Close to decide whether to
// push the room branch). Stored separately from checkpoints so checkpoint updates never clear it.
export function mergedDirectory(root, stateDir = DEFAULT_STATE_DIR()) {
  return join(checkpointDirectory(root, stateDir), 'merged');
}

export function mergedFile(root, name, stateDir = DEFAULT_STATE_DIR()) {
  return join(mergedDirectory(root, stateDir), createHash('sha256').update(name).digest('hex'));
}

export function readMerged(root, name, stateDir = DEFAULT_STATE_DIR()) {
  const file = mergedFile(root, name, stateDir);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

export function writeMerged(root, name, merges, stateDir = DEFAULT_STATE_DIR()) {
  if (!Array.isArray(merges) || !merges.length) return clearMerged(root, name, stateDir);
  const file = mergedFile(root, name, stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ name, merges }), { mode: 0o600 });
    renameSync(temp, file);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

export function recordMerged(root, name, entry, stateDir = DEFAULT_STATE_DIR()) {
  const prev = readMerged(root, name, stateDir);
  const merges = Array.isArray(prev?.merges) ? [...prev.merges, entry] : [entry];
  writeMerged(root, name, merges, stateDir);
}

export function clearMerged(root, name, stateDir = DEFAULT_STATE_DIR()) {
  const file = mergedFile(root, name, stateDir);
  try { unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') throw err; }
}

const listedCheckpoints = new Map(); // file → { stamp, entry }: the header lists them often

export function clearCheckpointListCache() {
  listedCheckpoints.clear();
}

// [{ name, at, kind: 'full' | 'fresh', title }], for the page's Resume tooltips and row titles.
// A brainstorm's name is its key, "brainstorms/<name>"; the Porch's is "porch".
export function checkpoints(root, stateDir = DEFAULT_STATE_DIR()) {
  const dir = checkpointDirectory(root, stateDir);
  if (!existsSync(dir)) return [];
  const realRoot = realpathSync(root);
  return readdirSync(dir).filter((f) => f.endsWith('.json')).flatMap((f) => {
    const file = join(dir, f);
    try {
      const { mtimeMs, size } = statSync(file), stamp = `${mtimeMs}:${size}`;
      const had = listedCheckpoints.get(file);
      if (had?.stamp === stamp) return had.entry;
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      const entry = saved.version === 1 && saved.root === realRoot && typeof saved.discussion?.name === 'string'
        ? [{
          name: (saved.brainstorm && !saved.porch ? `${BRAINSTORMS}/` : '') + saved.discussion.name,
          at: saved.at,
          kind: saved.fresh ? 'fresh' : 'full',
          ...(saved.fresh && { summary: !!saved.summary }),
          title: typeof saved.discussion.title === 'string' ? saved.discussion.title : saved.discussion.name,
        }] : [];
      listedCheckpoints.set(file, { stamp, entry });
      return entry;
    } catch { return []; }
  });
}

export function writeCheckpoint(root, name, data, stateDir = DEFAULT_STATE_DIR()) {
  const file = checkpointFile(root, name, stateDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
    renameSync(temp, file); // replaces the previous one at once
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}

export function readCheckpoint(root, name, stateDir = DEFAULT_STATE_DIR()) {
  const file = checkpointFile(root, name, stateDir);
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return { invalid: true }; }
}
