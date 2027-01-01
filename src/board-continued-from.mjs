// Reading, resolving and formatting board-to-board links (.continued-from and closing-statement.md ## Breadcrumbs).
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
  PORCH,
  isPorchRef,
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

  // Parses a board path from the room root (brainstorms/<name>, discussions/<name>, with or
  // without archive/ or deferred/). Returns null for invalid or unsafe paths.
  function parseBoardRef(ref) {
    if (typeof ref !== 'string') return null;
    const trimmed = ref.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed.includes('\\') || trimmed.includes('\0')) return null;
    const parts = trimmed.split('/');
    let rootDir, section = null, name;
    if (parts.length === 2) {
      [rootDir, name] = parts;
    } else if (parts.length === 3) {
      [rootDir, section, name] = parts;
      if (!SECTIONS.includes(section)) return null;
    } else {
      return null;
    }
    if (rootDir !== BRAINSTORMS && rootDir !== 'discussions') return null;
    if (!name || !DATED.test(name) || name === '.' || name === '..' || name.includes('..') || basename(name) !== name) {
      return null;
    }
    return { rootDir, section, name, ref: trimmed };
  }

  // Resolves a board reference (brainstorms/<name>, discussions/<name>, with or without archive/ or
  // deferred/) across active, archive/, and deferred/ within the same board kind. A brainstorms/...
  // ref also matches discussions/{,archive/,deferred/}<name> only when .from-brainstorm is present.
  // Rejects symlinks and verifies resolved paths stay inside the room's board folders.
  // `porch` is the room's one Porch: always there, never moved, so `transcript` doesn't matter. It
  // resolves for navigation and lineage only: it takes no returns (board-returns.mjs) and books no
  // delegated starts (boardStartIdentity).
  function resolveSourceBoard(root, ref, { transcript = null } = {}) {
    if (!root || typeof root !== 'string') return { status: 'missing' };
    if (isPorchRef(ref)) {
      const dir = join(root, PORCH);
      if (existsSync(dir) && !isRealDirectory(dir)) return { status: 'missing' };
      return { status: 'found', ref: PORCH, dir, name: PORCH, section: null, rootDir: null, kind: 'porch', key: PORCH };
    }
    const parsed = parseBoardRef(ref);
    if (!parsed) return { status: 'missing' };
    const { rootDir, name } = parsed;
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
    if (resolved.kind === 'porch') {
      return `${forWorker ? 'This workbench' : 'This board'} continues from the room's Porch. The User's approved ${forWorker ? 'worker instruction' : 'opening message'} governs it. `
        + `Only if something in it is unclear, look in ${join(resolved.dir, 'map.md')} or ${join(resolved.dir, 'transcripts')}/; otherwise there is no need to read them.`;
    }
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

  // Tolerantly parses optional `## Breadcrumbs` links from closing-statement.md text.
  // Accepts `builds on` and `changes` verbs, with `—`, `–`, or ` -- ` between path and reason.
  // Ignores malformed lines, unknown verbs, and non-board paths.
  function parseBreadcrumbs(text) {
    if (typeof text !== 'string' || !text) return [];
    if (!text.toLowerCase().includes('breadcrumbs')) return [];
    const crumbs = [];
    let inSection = false;
    let fence = null;
    for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
      const line = rawLine.trim();
      const fenceMatch = /^(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1][0];
        else if (line.startsWith(fence.repeat(3)) && /^[`~]+$/.test(line)) fence = null;
        continue;
      }
      if (fence) continue;
      if (/^#{1,6}\s/.test(line)) {
        inSection = /^##\s+Breadcrumbs(?:\s+#+)?\s*$/i.test(line);
        continue;
      }
      if (!inSection || !line) continue;
      const match = /^[-*]\s+(builds on|changes)\s*:\s*(.+?)(?:\s*[—–]\s*|\s+--\s+)(.+)$/i.exec(line);
      if (!match) continue;
      const verb = match[1].toLowerCase();
      const from = match[2].trim().replace(/^`([^`]+)`$/, '$1').trim().replace(/\/+$/, '');
      const reason = match[3].trim();
      if (!from || !reason || /\s/.test(from) || !parseBoardRef(from)) continue;
      crumbs.push({ verb, from, reason });
    }
    return crumbs;
  }

  function readBreadcrumbs(dir) {
    if (!dir) return [];
    const file = join(dir, 'closing-statement.md');
    if (!isRealFile(file)) return [];
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { return []; }
    return parseBreadcrumbs(text);
  }

  // Returns `{ earlier, later }` for a board directory in `root`:
  // - `earlier`: resolved `## Breadcrumbs` from closing-statement.md plus `.continued-from`
  //   (dropping `.continued-from` when a crumb already resolves to that same board).
  //   Unresolved links are returned with `status: 'unavailable'`; self-links are ignored.
  // - `later`: reverse lookup computed by scanning other boards in `root` (never stored).
  function boardBreadcrumbs(root, dir) {
    if (!root || !dir || !isRealDirectory(dir)) return { earlier: [], later: [] };
    const realCache = new Map();
    const realOf = (p) => {
      if (realCache.has(p)) return realCache.get(p);
      let r = null;
      try { r = realpathSync(p); } catch { r = null; }
      realCache.set(p, r);
      return r;
    };
    const realRoomRoot = realOf(root);
    const realTarget = realOf(dir);
    if (!realRoomRoot || !realTarget || !isWithinDir(realTarget, realRoomRoot)) {
      return { earlier: [], later: [] };
    }

    const availableEntry = (verb, reason, from, target) => ({
      verb,
      reason,
      from,
      status: 'available',
      ref: target.ref,
      dir: target.dir,
      name: target.name,
      section: target.section,
      rootDir: target.rootDir,
      kind: target.kind,
      key: target.key,
    });

    const earlier = [];
    const seenCrumbDirs = new Set();
    for (const crumb of readBreadcrumbs(dir)) {
      const resolved = resolveSourceBoard(root, crumb.from);
      if (resolved.status === 'found') {
        const resolvedReal = realOf(resolved.dir);
        if (!resolvedReal || resolvedReal === realTarget) continue;
        seenCrumbDirs.add(resolvedReal);
        earlier.push(availableEntry(crumb.verb, crumb.reason, crumb.from, resolved));
      } else if (resolved.status === 'ambiguous') {
        if (resolved.candidates.some((c) => realOf(c.dir) === realTarget)) continue;
        earlier.push({ verb: crumb.verb, reason: crumb.reason, from: crumb.from, status: 'unavailable' });
      } else {
        earlier.push({ verb: crumb.verb, reason: crumb.reason, from: crumb.from, status: 'unavailable' });
      }
    }

    const cf = resolveContinuedFrom(root, dir);
    if (cf) {
      if (cf.status === 'found') {
        const cfReal = realOf(cf.dir);
        if (cfReal && cfReal !== realTarget && !seenCrumbDirs.has(cfReal)) {
          earlier.push(availableEntry('continued from', null, cf.from, cf));
        }
      } else if (cf.status === 'ambiguous') {
        if (!cf.candidates?.some((c) => realOf(c.dir) === realTarget)) {
          earlier.push({ verb: 'continued from', reason: null, from: cf.from, status: 'unavailable' });
        }
      } else {
        earlier.push({ verb: 'continued from', reason: null, from: cf.from, status: 'unavailable' });
      }
    }

    const later = [];
    for (const rootDir of ['discussions', BRAINSTORMS]) {
      const parentPath = join(root, rootDir);
      if (!isRealDirectory(parentPath)) continue;
      const realParent = realOf(parentPath);
      if (!realParent || !isWithinDir(realParent, realRoomRoot)) continue;
      for (const section of [null, ...SECTIONS]) {
        const secPath = section ? join(parentPath, section) : parentPath;
        if (section) {
          if (!isRealDirectory(secPath)) continue;
          const realSec = realOf(secPath);
          if (!realSec || !isWithinDir(realSec, realParent)) continue;
        }
        let entries;
        try { entries = readdirSync(secPath, { withFileTypes: true }); } catch { continue; }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (!e.isDirectory() || e.isSymbolicLink() || !DATED.test(e.name)) continue;
          const otherDir = join(secPath, e.name);
          const otherReal = realOf(otherDir);
          if (!otherReal || otherReal === realTarget || !isWithinDir(otherReal, realParent)) continue;
          const otherInfo = () => ({
            ref: section ? `${rootDir}/${section}/${e.name}` : `${rootDir}/${e.name}`,
            dir: otherDir,
            name: e.name,
            section,
            rootDir,
            kind: boardKindAt(otherDir, rootDir),
            key: rootDir === BRAINSTORMS ? `${BRAINSTORMS}/${e.name}` : e.name,
          });
          let info = null;
          let matchedCrumb = false;
          for (const crumb of readBreadcrumbs(otherDir)) {
            const resolved = resolveSourceBoard(root, crumb.from);
            if (resolved.status === 'found' && realOf(resolved.dir) === realTarget) {
              matchedCrumb = true;
              info ??= otherInfo();
              later.push(availableEntry(crumb.verb, crumb.reason, crumb.from, info));
            }
          }
          if (!matchedCrumb) {
            const otherCf = resolveContinuedFrom(root, otherDir);
            if (otherCf && otherCf.status === 'found' && realOf(otherCf.dir) === realTarget) {
              info ??= otherInfo();
              later.push(availableEntry('continued from', null, otherCf.from, info));
            }
          }
        }
      }
    }

    return { earlier, later };
  }

  function formatChangedLater(root, dir, { hasClosingStatement = true, trail = null } = {}) {
    if (!root || !dir) return '';
    const { later } = trail ?? boardBreadcrumbs(root, dir);
    const changes = later.filter((entry) => entry.verb === 'changes');
    if (!changes.length) return '';
    const lines = changes.map((entry) => `- ${entry.ref} — ${entry.reason}`);
    const note = hasClosingStatement
      ? 'these may replace decisions in the closing statement below'
      : 'these may replace earlier decisions from this board';
    return `Later boards changed ideas from this board (${note}):\n${lines.join('\n')}`;
  }

  return {
    resolveSourceBoard,
    earliestTranscriptName,
    hasRecordedTranscriptTurn,
    formatContinuedFrom,
    readContinuedFrom,
    resolveContinuedFrom,
    formatSourceContinuation,
    parseBreadcrumbs,
    readBreadcrumbs,
    boardBreadcrumbs,
    formatChangedLater,
  };
}
