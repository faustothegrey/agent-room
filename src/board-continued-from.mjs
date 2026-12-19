// Reading, resolving and formatting a board's "continued from" source link.
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';

const isRealDirectory = (p) => { try { const st = lstatSync(p); return !st.isSymbolicLink() && st.isDirectory(); } catch { return false; } };
const isRealFile = (p) => { try { const st = lstatSync(p); return !st.isSymbolicLink() && st.isFile(); } catch { return false; } };
const isWithinDir = (childReal, parentReal) => {
  const rel = relative(parentReal, childReal);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
};

export function createBoardContinuedFrom({
  SECTIONS,
  DATED,
  BRAINSTORMS,
  FROM_BRAINSTORM_MARKER,
  CONTINUED_FROM_MARKER,
  boardKindAt,
  readCheckpointSummary,
}) {
  const isFromBrainstormDir = (dir, realDir = null) => {
    if (!dir) return false;
    const marker = join(dir, FROM_BRAINSTORM_MARKER);
    if (!isRealFile(marker)) return false;
    if (!realDir) return true;
    try { return isWithinDir(realpathSync(marker), realDir); } catch { return false; }
  };

  // Resolves a board reference (brainstorms/<name>, discussions/<name>, with or without archive/ or
  // deferred/) across active, archive/, and deferred/ within the same board kind. A brainstorms/...
  // ref also matches discussions/{,archive/,deferred/}<name> only when .from-brainstorm is present.
  // Rejects symlinks and verifies resolved paths stay inside the room's board folders.
  function resolveSourceBoard(root, ref, { transcript = null } = {}) {
    if (!root || typeof root !== 'string' || typeof ref !== 'string') return { status: 'missing' };
    const trimmed = ref.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0')) return { status: 'missing' };
    const parts = trimmed.split('/');
    let rootDir, section = null, name;
    if (parts.length === 2) {
      [rootDir, name] = parts;
    } else if (parts.length === 3) {
      [rootDir, section, name] = parts;
      if (!SECTIONS.includes(section)) return { status: 'missing' };
    } else {
      return { status: 'missing' };
    }
    if (rootDir !== BRAINSTORMS && rootDir !== 'discussions') return { status: 'missing' };
    if (!name || !DATED.test(name) || name === '.' || name === '..' || name.includes('..') || basename(name) !== name) {
      return { status: 'missing' };
    }
    if (transcript !== null && transcript !== undefined) {
      if (typeof transcript !== 'string' || !transcript || /[\\/\0]/.test(transcript) || transcript === '.' || transcript === '..' || basename(transcript) !== transcript) {
        return { status: 'missing' };
      }
    }
    let realRoomRoot;
    try { realRoomRoot = realpathSync(root); } catch { return { status: 'missing' }; }
    const candidates = [];
    const collect = (parentKind, requireFromBrainstorm = false) => {
      const parentPath = join(root, parentKind);
      if (!isRealDirectory(parentPath)) return;
      let realParent;
      try { realParent = realpathSync(parentPath); } catch { return; }
      if (!isWithinDir(realParent, realRoomRoot)) return;
      for (const sec of [null, ...SECTIONS]) {
        if (sec) {
          const secPath = join(parentPath, sec);
          if (!isRealDirectory(secPath)) continue;
          let realSec;
          try { realSec = realpathSync(secPath); } catch { continue; }
          if (!isWithinDir(realSec, realParent)) continue;
        }
        const dir = join(parentPath, sec ?? '', name);
        if (!isRealDirectory(dir)) continue;
        let realDir;
        try { realDir = realpathSync(dir); } catch { continue; }
        if (!isWithinDir(realDir, realParent)) continue;
        if (requireFromBrainstorm && !isFromBrainstormDir(dir, realDir)) continue;
        const candidateRef = sec ? `${parentKind}/${sec}/${name}` : `${parentKind}/${name}`;
        candidates.push({
          ref: candidateRef,
          dir,
          realDir,
          name,
          section: sec,
          rootDir: parentKind,
          kind: boardKindAt(dir, parentKind),
          key: parentKind === BRAINSTORMS ? `${BRAINSTORMS}/${name}` : name,
          ...(requireFromBrainstorm && { fromBrainstorm: true }),
        });
      }
    };
    if (rootDir === BRAINSTORMS) {
      collect(BRAINSTORMS, false);
      collect('discussions', true);
    } else {
      collect('discussions', false);
    }
    const hasConfinedTranscript = (c) => {
      const tDir = join(c.dir, 'transcripts');
      const tFile = join(tDir, transcript);
      if (!isRealDirectory(tDir) || !isRealFile(tFile)) return false;
      try { return isWithinDir(realpathSync(tFile), c.realDir); } catch { return false; }
    };
    const filtered = (transcript ? candidates.filter(hasConfinedTranscript) : candidates)
      .map(({ realDir: _realDir, ...rest }) => rest);
    if (filtered.length === 0) return { status: 'missing' };
    if (filtered.length === 1) return { status: 'found', ...filtered[0] };
    return { status: 'ambiguous', candidates: filtered };
  }

  function earliestTranscriptName(boardDir) {
    const tDir = join(boardDir, 'transcripts');
    if (!isRealDirectory(tDir)) return null;
    let entries;
    try { entries = readdirSync(tDir, { withFileTypes: true }); } catch { return null; }
    const files = entries
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort();
    return files[0] ?? null;
  }

  // Whether any transcript file in boardDir/transcripts/ contains a recorded message or turn
  // (beyond the session header and system italic lines written when openBoard creates the file).
  function hasRecordedTranscriptTurn(boardDir) {
    const tDir = join(boardDir, 'transcripts');
    if (!isRealDirectory(tDir)) return false;
    let entries;
    try { entries = readdirSync(tDir, { withFileTypes: true }); } catch { return true; }
    const headerOrNotice = /^(?:#\s|Room:\s|Root:\s|_\(.+\)_$)/;
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      let text;
      try { text = readFileSync(join(tDir, e.name), 'utf8'); } catch { return true; }
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (!headerOrNotice.test(line)) return true;
      }
    }
    return false;
  }

  function formatContinuedFrom({ from, status, transcript = null }) {
    const cleanFrom = String(from ?? '').replace(/[\r\n]+/g, ' ').trim();
    const lines = [`from: ${cleanFrom}`, `status: ${status}`];
    if (status === 'verified' && transcript) lines.push(`transcript: ${transcript}`);
    return lines.join('\n') + '\n';
  }

  function readContinuedFrom(dir) {
    if (!dir) return null;
    const file = join(dir, CONTINUED_FROM_MARKER);
    if (!existsSync(file)) return null;
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { return null; }
    const fields = {};
    for (const line of text.split(/\r?\n/)) {
      const m = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (m) fields[m[1].toLowerCase()] = m[2].trim();
    }
    const from = fields.from ?? '';
    if (!from) return null;
    const rawStatus = (fields.status ?? 'verified').toLowerCase();
    const status = rawStatus === 'verified' ? 'verified'
      : rawStatus === 'ambiguous' ? 'ambiguous'
      : rawStatus === 'missing' ? 'missing'
      : 'unverified';
    const transcript = fields.transcript || null;
    return { from, status, transcript };
  }

  function resolveContinuedFrom(root, dir) {
    const link = readContinuedFrom(dir);
    if (!link) return null;
    if (link.status !== 'verified') {
      return { status: 'missing', from: link.from, unverified: true, reason: link.status };
    }
    const resolved = resolveSourceBoard(root, link.from, { transcript: link.transcript });
    return { ...resolved, from: link.from, transcript: link.transcript };
  }

  function formatSourceContinuation(root, dir, { forWorker = false } = {}) {
    const resolved = resolveContinuedFrom(root, dir);
    if (!resolved || resolved.status !== 'found') return '';
    const transcriptsDir = join(resolved.dir, 'transcripts');
    const hasTranscripts = isRealDirectory(transcriptsDir);
    const extras = ['drawings', 'files']
      .filter((sub) => isRealDirectory(join(resolved.dir, sub)))
      .map((sub) => `${join(resolved.dir, sub)}/`);
    const pointers = [
      ...(hasTranscripts ? [`${transcriptsDir}/`] : []),
      ...extras,
    ];
    const pointerText = pointers.length
      ? ` Read its ${hasTranscripts ? `transcripts${extras.length ? ' and attachments/drawings' : ''}` : 'attachments/drawings'} in ${pointers.join(', ')} for prior context.`
      : '';
    const subject = forWorker ? 'This workbench' : 'This board';
    const authority = forWorker
      ? "The User's approved worker instruction governs this workbench; if later discussion in the source board conflicts with it, surface the conflict before acting."
      : "The User's approved opening message governs this board; if later discussion in the source board conflicts with it, surface the conflict before acting.";
    const summary = readCheckpointSummary(root, resolved.key);
    const summaryBlock = !summary ? '' : `\n\nThe latest summary from the source board (${summary.outcome === 'agreed' ? `agreed, by ${summary.by}` : `**not agreed**: the last version, by ${summary.by}; treat its points as proposals`}):\n\n${summary.text}`;
    return `${subject} continues from ${resolved.dir}.${pointerText} ${authority}${summaryBlock}`;
  }

  return {
    resolveSourceBoard,
    earliestTranscriptName,
    hasRecordedTranscriptTurn,
    formatContinuedFrom,
    readContinuedFrom,
    resolveContinuedFrom,
    formatSourceContinuation,
  };
}
