// Board return-trip tracking and delivery: remembers when a manually started queued board should
// send its result back to its parent board, records its outcome once (on full merge, close, or
// discard), delivers one agent-room message to the parent (now, after a running turn, or on
// Continue/Resume), and reports waiting children for the parent's header.
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BOARD_RETURN_DELIVER = '\0board-return';

function realOr(p) {
  if (!p) return null;
  try { return realpathSync(p); } catch { return p; }
}

export function createBoardReturns({
  checkpointsStore,
  resolveSourceBoard,
  earliestTranscriptName,
  readCheckpoint,
  writeCheckpoint,
  checkpointSummary,
  closedBoards,
  isClosing = () => false,
  saveable = () => false,
  siblings,
  keyOf,
  ownerOf,
  originLabel,
  captureRound,
  saveCheckpoint,
  showsBoard,
  boardsWorkshop,
  note,
  log,
  toScreen,
  showHeader,
  postWorkbenchMessage,
}) {
  function returnsFile(root) {
    return join(checkpointsStore.checkpointDirectory(root), 'returns.json');
  }

  function readRecords(root) {
    const file = returnsFile(root);
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.records)) return [];
      return parsed.records.filter((r) => r && typeof r === 'object' && typeof r.id === 'string' && r.parent && r.child);
    } catch {
      return [];
    }
  }

  function writeRecords(root, records) {
    const file = returnsFile(root);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    const payload = {
      version: 1,
      root: realOr(root),
      records,
    };
    try {
      writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, file);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }

  function resolveRef(root, side) {
    if (!side?.ref) return { status: 'missing' };
    return resolveSourceBoard(root, side.ref, { transcript: side.transcript || null });
  }

  function boardTitleFor(ctx, resolved, fallback) {
    const open = siblings(ctx).find((c) => !c.stopped && c.board?.dir && realOr(c.board.dir) === realOr(resolved.dir));
    if (open?.board?.title) return open.board.title;
    const saved = readCheckpoint(ctx, resolved.key);
    if (typeof saved?.discussion?.title === 'string' && saved.discussion.title.trim()) return saved.discussion.title;
    return fallback || resolved.name;
  }

  // Registers (or updates) a waiting return record for a manually started queued child board.
  // Idempotent per child directory so launch retries never create duplicate records.
  function registerReturn(ctx, { parentRef, childDir, childRef, childTitle }) {
    const parentResolved = resolveSourceBoard(ctx.cwd, parentRef);
    if (!parentResolved || parentResolved.status !== 'found') return null;
    const childResolved = resolveSourceBoard(ctx.cwd, childRef);
    const childReal = realOr(childDir || childResolved?.dir);
    if (!childReal) return null;
    const parentReal = realOr(parentResolved.dir);
    if (parentReal === childReal) return null;

    const records = readRecords(ctx.cwd);
    const existing = records.find((r) => {
      if (r.status !== 'waiting') return false;
      const res = resolveRef(ctx.cwd, r.child);
      return res.status === 'found' && realOr(res.dir) === childReal;
    });

    const parentSide = {
      ref: parentResolved.ref,
      name: parentResolved.name,
      rootDir: parentResolved.rootDir,
      transcript: earliestTranscriptName(parentResolved.dir) || null,
      title: boardTitleFor(ctx, parentResolved, parentResolved.name),
    };
    const childSide = {
      ref: childResolved?.status === 'found' ? childResolved.ref : childRef,
      name: childResolved?.status === 'found' ? childResolved.name : childRef.split('/').at(-1),
      rootDir: childResolved?.status === 'found' ? childResolved.rootDir : (childRef.startsWith('brainstorms/') ? 'brainstorms' : 'discussions'),
      transcript: earliestTranscriptName(childReal) || null,
      title: childTitle || (childResolved?.status === 'found' ? boardTitleFor(ctx, childResolved, childResolved.name) : childRef),
    };

    if (existing) {
      existing.parent = parentSide;
      existing.child = childSide;
      writeRecords(ctx.cwd, records);
      showHeader(ctx);
      return existing;
    }

    const record = {
      id: randomUUID(),
      parent: parentSide,
      child: childSide,
      status: 'waiting',
      createdAt: new Date().toISOString(),
      result: null,
      deliveredAt: null,
      notifiedClosedAt: null,
    };
    records.push(record);
    writeRecords(ctx.cwd, records);
    showHeader(ctx);
    return record;
  }

  // Drops a waiting return for a specific child directory (used when retrying a queued start with the box unticked).
  function removeWaitingForChild(ctx, childRef) {
    const childResolved = resolveSourceBoard(ctx.cwd, childRef);
    const childReal = childResolved?.status === 'found' ? realOr(childResolved.dir) : null;
    if (!childReal) return false;
    const records = readRecords(ctx.cwd);
    const next = records.filter((r) => {
      if (r.status !== 'waiting') return true;
      const res = resolveRef(ctx.cwd, r.child);
      return !(res.status === 'found' && realOr(res.dir) === childReal);
    });
    if (next.length === records.length) return false;
    writeRecords(ctx.cwd, next);
    showHeader(ctx);
    return true;
  }

  function cancelReturn(ctx, id) {
    if (typeof id !== 'string' || !id) return false;
    const records = readRecords(ctx.cwd);
    const idx = records.findIndex((r) => r.id === id && r.status === 'waiting');
    if (idx < 0) return false;
    records.splice(idx, 1);
    writeRecords(ctx.cwd, records);
    showHeader(ctx);
    return true;
  }

  function formatReturnMessage(result) {
    const lines = [];
    let outcomeText;
    if (result.outcome === 'merged') {
      outcomeText = result.targetBranch
        ? `merged into \`${result.targetBranch}\` as \`${result.commit}\``
        : `merged as \`${result.commit}\``;
    } else if (result.outcome === 'concluded') {
      outcomeText = 'concluded';
    } else {
      outcomeText = result.reason === 'discarded'
        ? 'closed without merging (worker work discarded)'
        : 'closed without merging (unmerged worker work left on branch)';
    }
    lines.push(`Result from **${result.childTitle}** (\`${result.childRef}\`): ${outcomeText}.`);

    if (result.childKind === 'brainstorm') {
      if (result.summaryText) {
        const meta = result.summaryMeta ? ` (${result.summaryMeta})` : '';
        lines.push(`Latest summary${meta}:\n\n${result.summaryText}`);
      }
      if (result.pointer) {
        lines.push(`Transcripts: \`${result.pointer}\`.`);
      }
    } else if (result.pointer) {
      if (result.pointer.endsWith('/closing-statement.md')) {
        lines.push(`Closing statement: \`${result.pointer}\`.`);
      } else {
        lines.push(`Board folder: \`${result.pointer}\`.`);
      }
    }
    return lines.join('\n\n');
  }

  function markDelivered(root, recordId) {
    const records = readRecords(root);
    const rec = records.find((r) => r.id === recordId);
    if (!rec || rec.status === 'delivered') return false;
    rec.status = 'delivered';
    rec.deliveredAt = new Date().toISOString();
    writeRecords(root, records);
    return true;
  }

  function notifyClosedParent(ctx, record, parentResolved) {
    if (record.notifiedClosedAt) return;
    const parentTitle = boardTitleFor(ctx, parentResolved, record.parent.title);
    const notice = `Result from ${record.result.childTitle} arrived for closed board ${parentTitle}. Resume ${parentTitle} to see it.`;
    const openContexts = siblings(ctx).filter((c) => !c.stopped);
    if (openContexts.length) {
      for (const c of openContexts) note(c, notice);
    } else {
      note(ctx, notice);
    }
    const records = readRecords(ctx.cwd);
    const stored = records.find((r) => r.id === record.id);
    if (stored && stored.status === 'pending-delivery') {
      stored.notifiedClosedAt = new Date().toISOString();
      writeRecords(ctx.cwd, records);
    }
  }

  function deliverToOpenParent(openParent, record) {
    if (openParent.shownReturns?.has(record.id)) return false;
    const text = formatReturnMessage(record.result);
    const message = { speaker: 'agent-room', text };

    if (openParent.state?.workbench) {
      const label = originLabel(openParent);
      const owner = ownerOf(openParent);
      const view = postWorkbenchMessage
        ? postWorkbenchMessage(openParent, { message, origin: label, owner })
        : null;
      log(openParent, `**${message.speaker}**\n\n${message.text}\n\n`);
      (openParent.shownReturns ??= new Set()).add(record.id);
      let savedInCheckpoint = false;
      if (openParent.lastRound && saveable(openParent)) {
        saveCheckpoint(openParent, { rethrow: true });
        savedInCheckpoint = !openParent.checkpointError;
      } else if (view && openParent.board) {
        const cpKey = keyOf(openParent);
        const cp = readCheckpoint(openParent, cpKey);
        if (cp && !cp.invalid) {
          const kept = Array.isArray(cp.worker) ? cp.worker : [];
          writeCheckpoint(openParent, cpKey, { ...cp, worker: [...kept, view] });
          savedInCheckpoint = true;
        }
      }
      if (savedInCheckpoint) {
        markDelivered(openParent.cwd, record.id);
        openParent.shownReturns.delete(record.id);
      }
      showHeader(openParent);
      return true;
    }

    if (openParent.busy && openParent.say) {
      const queue = (openParent.pendingReturns ??= []);
      if (!queue.some((item) => item.recordId === record.id)) {
        queue.push({ recordId: record.id, owner: ownerOf(openParent) });
        openParent.say(BOARD_RETURN_DELIVER);
      }
      showHeader(openParent);
      return false;
    }

    openParent.state.transcript.push(message);
    log(openParent, `**${message.speaker}**\n\n${message.text}\n\n`);
    toScreen(openParent, { type: 'message', message: openParent.docs.messageView(message) });
    (openParent.shownReturns ??= new Set()).add(record.id);
    if (saveable(openParent)) {
      captureRound(openParent);
      if (!openParent.checkpointError) {
        markDelivered(openParent.cwd, record.id);
        openParent.shownReturns.delete(record.id);
      }
    } else {
      showHeader(openParent);
    }
    return true;
  }

  // Called when the queued BOARD_RETURN_DELIVER sentinel runs after a busy turn finishes.
  function deliverQueuedReturn(ctx) {
    const item = ctx.pendingReturns?.shift();
    if (!item || !showsBoard(ctx, item.owner)) return false;
    const records = readRecords(ctx.cwd);
    const rec = records.find((r) => r.id === item.recordId);
    if (!rec || rec.status !== 'pending-delivery' || !rec.result) return false;
    if (!ctx.state?.brainstorm && ctx.board && isClosing(ctx, ctx.board.name)) {
      const parentResolved = resolveRef(ctx.cwd, rec.parent);
      if (parentResolved.status === 'found') notifyClosedParent(ctx, rec, parentResolved);
      return false;
    }
    if (ctx.shownReturns?.has(rec.id)) return false;
    const text = formatReturnMessage(rec.result);
    const message = { speaker: 'agent-room', text };
    ctx.state.transcript.push(message);
    log(ctx, `**${message.speaker}**\n\n${message.text}\n\n`);
    toScreen(ctx, { type: 'message', message: ctx.docs.messageView(message) });
    (ctx.shownReturns ??= new Set()).add(rec.id);
    if (saveable(ctx)) {
      captureRound(ctx);
      if (!ctx.checkpointError) {
        markDelivered(ctx.cwd, rec.id);
        ctx.shownReturns.delete(rec.id);
      }
    } else {
      showHeader(ctx);
    }
    return true;
  }

  // Called after saveCheckpoint writes a checkpoint containing ctx's current chat/worker log:
  // marks any return messages shown in memory on this board as delivered on disk.
  function onCheckpointSaved(ctx) {
    if (!ctx?.shownReturns?.size) return 0;
    let marked = 0;
    for (const id of [...ctx.shownReturns]) {
      if (markDelivered(ctx.cwd, id)) marked++;
      ctx.shownReturns.delete(id);
    }
    return marked;
  }

  function attemptDelivery(ctx, record) {
    if (!record || record.status !== 'pending-delivery' || !record.result) return false;
    const parentResolved = resolveRef(ctx.cwd, record.parent);
    if (parentResolved.status !== 'found') {
      // Parent was deleted; stop trying to deliver.
      const records = readRecords(ctx.cwd).filter((r) => r.id !== record.id);
      writeRecords(ctx.cwd, records);
      showHeader(ctx);
      return false;
    }
    const parentIsClosing = parentResolved.rootDir === 'discussions' && isClosing(ctx, parentResolved.name);
    if (parentIsClosing) {
      notifyClosedParent(ctx, record, parentResolved);
      return false;
    }
    const parentReal = realOr(parentResolved.dir);
    const openParent = siblings(ctx).find((c) => !c.stopped && c.board?.dir && realOr(c.board.dir) === parentReal);
    if (openParent) {
      return deliverToOpenParent(openParent, record);
    }

    const isClosed = parentResolved.rootDir === 'discussions' && closedBoards(ctx).includes(parentResolved.name);
    if (isClosed) {
      notifyClosedParent(ctx, record, parentResolved);
    }
    return false;
  }

  // Delivers any pending results targeting `ctx`'s currently open board (called on Continue / Resume / Start fresh / aborted Close).
  function deliverPendingReturns(ctx) {
    if (!ctx.board?.dir) return 0;
    if (!ctx.state?.brainstorm && isClosing(ctx, ctx.board.name)) return 0;
    const targetReal = realOr(ctx.board.dir);
    const records = readRecords(ctx.cwd);
    let delivered = 0;
    for (const rec of records) {
      if (rec.status !== 'pending-delivery' || !rec.result) continue;
      const parentResolved = resolveRef(ctx.cwd, rec.parent);
      if (parentResolved.status === 'found' && realOr(parentResolved.dir) === targetReal) {
        if (deliverToOpenParent(ctx, rec)) delivered++;
      }
    }
    return delivered;
  }

  function buildChildPointer(childResolved, { isClosed = false, summary = null } = {}) {
    if (!childResolved) return { pointer: null, summaryText: null, summaryMeta: null };
    if (childResolved.kind === 'brainstorm') {
      const tDir = join(childResolved.dir, 'transcripts');
      const pointer = existsSync(tDir) ? `${childResolved.ref}/transcripts/` : `${childResolved.ref}/`;
      if (summary?.text) {
        const meta = summary.outcome === 'agreed'
          ? `agreed, by ${summary.by}`
          : `not agreed, by ${summary.by}`;
        return { pointer, summaryText: summary.text, summaryMeta: meta };
      }
      return { pointer, summaryText: null, summaryMeta: null };
    }
    const closingPath = join(childResolved.dir, 'closing-statement.md');
    if (isClosed && existsSync(closingPath)) {
      return { pointer: `${childResolved.ref}/closing-statement.md`, summaryText: null, summaryMeta: null };
    }
    return { pointer: `${childResolved.ref}/`, summaryText: null, summaryMeta: null };
  }

  function completeWaitingChild(ctx, { childDir, childRef, childTitle, childKind, outcome, commit = null, targetBranch = null, reason = null, isClosed = false, summary = null }) {
    const childReal = realOr(childDir);
    if (!childReal) return false;
    const records = readRecords(ctx.cwd);
    const matching = records.filter((r) => {
      if (r.status !== 'waiting') return false;
      const res = resolveRef(ctx.cwd, r.child);
      return res.status === 'found' && realOr(res.dir) === childReal;
    });
    if (!matching.length) return false;

    const childResolved = resolveSourceBoard(ctx.cwd, childRef) || { status: 'found', ref: childRef, dir: childDir, kind: childKind, key: childKind === 'brainstorm' ? childRef : childRef.split('/').at(-1), name: childRef.split('/').at(-1) };
    const resolved = childResolved.status === 'found' ? childResolved : { ref: childRef, dir: childDir, kind: childKind, key: childKind === 'brainstorm' ? childRef : childRef.split('/').at(-1), name: childRef.split('/').at(-1) };
    const finalTitle = childTitle || boardTitleFor(ctx, resolved, matching[0].child.title);
    const resolvedSummary = summary ?? (resolved.kind === 'brainstorm' ? checkpointSummary(readCheckpoint(ctx, resolved.key)) : null);
    const { pointer, summaryText, summaryMeta } = buildChildPointer(resolved, { isClosed, summary: resolvedSummary });

    const result = {
      outcome,
      commit,
      targetBranch,
      reason,
      childRef: resolved.ref,
      childTitle: finalTitle,
      childKind: resolved.kind || childKind || 'sprint',
      pointer,
      summaryText,
      summaryMeta,
      finishedAt: new Date().toISOString(),
    };

    for (const rec of matching) {
      rec.status = 'pending-delivery';
      rec.result = result;
    }
    writeRecords(ctx.cwd, records);

    for (const rec of matching) {
      try {
        attemptDelivery(ctx, rec);
      } catch (err) {
        note(ctx, `✗ Could not deliver result from ${finalTitle} to ${rec.parent.title}: ${err.message || err}. The result was kept so it can be retried.`, true);
      }
    }
    showHeader(ctx);
    return true;
  }

  function onBoardMerged(ctx, name, { commit, targetBranch = null } = {}) {
    const resolved = resolveSourceBoard(ctx.cwd, `discussions/${name}`);
    if (!resolved || resolved.status !== 'found') return false;
    return completeWaitingChild(ctx, {
      childDir: resolved.dir,
      childRef: resolved.ref,
      childTitle: boardTitleFor(ctx, resolved, resolved.name),
      childKind: resolved.kind,
      outcome: 'merged',
      commit,
      targetBranch,
      isClosed: false,
    });
  }

  function onBoardClosed(ctx, { dir, ref, title = null, kind = null, discarded = false, hasPendingWork = false, summary = null } = {}) {
    const outcome = (discarded || hasPendingWork) ? 'closed-without-merging' : 'concluded';
    const reason = discarded ? 'discarded' : (hasPendingWork ? 'unmerged-work' : null);
    return completeWaitingChild(ctx, {
      childDir: dir,
      childRef: ref,
      childTitle: title,
      childKind: kind,
      outcome,
      reason,
      isClosed: true,
      summary,
    });
  }

  function onBoardDeleted(ctx, { dir, ref, title = null } = {}) {
    const deletedReal = realOr(dir);
    const records = readRecords(ctx.cwd);
    if (!records.length) return false;
    let changed = false;
    const kept = [];
    const notices = [];
    for (const rec of records) {
      const childRes = resolveRef(ctx.cwd, rec.child);
      const childMatches = (childRes.status === 'found' && realOr(childRes.dir) === deletedReal)
        || (childRes.status === 'missing' && (rec.child.ref === ref || (ref && rec.child.name === ref.split('/').at(-1))));
      if (rec.status === 'waiting' && childMatches) {
        changed = true;
        notices.push({ parent: rec.parent, childTitle: title || rec.child.title });
        continue;
      }
      const parentRes = resolveRef(ctx.cwd, rec.parent);
      const parentMatches = (parentRes.status === 'found' && realOr(parentRes.dir) === deletedReal)
        || (parentRes.status === 'missing' && (rec.parent.ref === ref || (ref && rec.parent.name === ref.split('/').at(-1))));
      if (parentMatches) {
        changed = true;
        continue;
      }
      kept.push(rec);
    }
    if (!changed) return false;
    writeRecords(ctx.cwd, kept);
    for (const item of notices) {
      const parentRes = resolveRef(ctx.cwd, item.parent);
      const openParent = parentRes.status === 'found'
        ? siblings(ctx).find((c) => !c.stopped && c.board?.dir && realOr(c.board.dir) === realOr(parentRes.dir))
        : null;
      const msg = `Stopped waiting for ${item.childTitle}: the board was deleted.`;
      if (openParent) note(openParent, msg);
      else note(ctx, msg);
    }
    showHeader(ctx);
    return true;
  }

  // Returns the waiting children for `ctx`'s current board (for the parent header).
  // Reconciles missing/deleted children by ending the wait and notifying once.
  function waitingForParent(ctx, open = []) {
    if (!ctx.board?.dir) return [];
    const parentReal = realOr(ctx.board.dir);
    const records = readRecords(ctx.cwd);
    if (!records.length) return [];
    const waiting = [];
    const missingIds = new Set();
    const missingTitles = [];
    for (const rec of records) {
      if (rec.status !== 'waiting') continue;
      const parentRes = resolveRef(ctx.cwd, rec.parent);
      if (parentRes.status !== 'found' || realOr(parentRes.dir) !== parentReal) continue;
      const childRes = resolveRef(ctx.cwd, rec.child);
      if (childRes.status !== 'found') {
        missingIds.add(rec.id);
        missingTitles.push(rec.child.title);
        continue;
      }
      const openEntry = open.find((entry) => entry.active === childRes.ref);
      const childTitle = openEntry?.title || boardTitleFor(ctx, childRes, rec.child.title);
      const peekRef = childRes.rootDir === 'brainstorms'
        ? childRes.ref
        : (childRes.section ? `${childRes.section}/${childRes.name}` : childRes.name);
      waiting.push({
        id: rec.id,
        childRef: childRes.ref,
        childTitle,
        childKind: childRes.kind,
        url: openEntry?.url ?? null,
        peekRef,
      });
    }
    if (missingIds.size) {
      const next = records.filter((r) => !missingIds.has(r.id));
      writeRecords(ctx.cwd, next);
      for (const title of missingTitles) {
        note(ctx, `Stopped waiting for ${title}: the board was deleted or can no longer be found.`);
      }
    }
    return waiting;
  }

  return {
    BOARD_RETURN_DELIVER,
    returnsFile,
    readRecords,
    registerReturn,
    removeWaitingForChild,
    cancelReturn,
    onBoardMerged,
    onBoardClosed,
    onBoardDeleted,
    deliverPendingReturns,
    deliverQueuedReturn,
    onCheckpointSaved,
    waitingForParent,
    formatReturnMessage,
  };
}
