// Board return-trip tracking and delivery: remembers when a manually started queued board should
// send its result back to its parent board, records its outcome once (on full merge, close, or
// discard), delivers one agent-room message to the parent (now, after a running turn, or on
// Continue/Resume), and reports waiting children for the parent's header.
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const BOARD_RETURN_DELIVER = '\0board-return';
export const BOARD_RETURN_ROUND = '\0board-return-round';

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
  openBoard = null,
  runRound = null,
  hasPendingInput = (c) => (c?.input?.pending ?? 0) > 0,
  checkReturnQuota = null,
  checkReturnLapQuota = null,
  returnRoundPrompt = '',
  waitForCloseLock = null,
  inspectReturnCatchUp = null,
  catchUpWithBranch = null,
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

  function markRoundStarted(root, recordIds) {
    const idSet = new Set(recordIds);
    const records = readRecords(root);
    const started = [];
    const now = new Date().toISOString();
    for (const rec of records) {
      if (!idSet.has(rec.id) || rec.roundStartedAt) continue;
      rec.roundStartedAt = now;
      started.push(rec.id);
    }
    if (started.length) writeRecords(root, records);
    return started;
  }

  function markCatchUpStarted(root, recordIds) {
    const idSet = new Set(recordIds);
    const records = readRecords(root);
    const started = [];
    const now = new Date().toISOString();
    for (const rec of records) {
      if (!idSet.has(rec.id) || rec.catchUpStartedAt || rec.roundStartedAt) continue;
      rec.catchUpStartedAt = now;
      started.push(rec.id);
    }
    if (started.length) writeRecords(root, records);
    return started;
  }

  function isSprintBoard(ctx) {
    return !!(ctx?.board && !ctx.state?.brainstorm && !ctx.state?.workbench && !ctx.state?.research && !ctx.state?.analysis);
  }

  function postChatNoticeOrQueue(ctx, text) {
    const message = { speaker: 'agent-room', text };
    if (!ctx.state?.brainstorm && ctx.board && isClosing(ctx, ctx.board.name)) {
      note(ctx, text);
      return;
    }
    if (ctx.busy && ctx.say) {
      (ctx.pendingReturns ??= []).push({ message, owner: ownerOf(ctx) });
      ctx.say(BOARD_RETURN_DELIVER);
      return;
    }
    log(ctx, `**${message.speaker}**\n\n${message.text}\n\n`);
    ctx.state.transcript.push(message);
    toScreen(ctx, { type: 'message', message: ctx.docs.messageView(message) });
    if (saveable(ctx)) captureRound(ctx);
    else showHeader(ctx);
  }

  function enqueueRoundSentinel(openParent) {
    if (!openParent.returnRoundQueued && openParent.say) {
      openParent.returnRoundQueued = true;
      openParent.say(BOARD_RETURN_ROUND);
    }
  }

  function hasUserPendingInput(ctx) {
    if (typeof ctx?.input?.hasPendingExcluding === 'function') {
      return ctx.input.hasPendingExcluding(BOARD_RETURN_ROUND);
    }
    return hasPendingInput(ctx);
  }

  async function prepareMergedReturnRound(openParent) {
    const owner = ownerOf(openParent);
    try {
      try {
        if (waitForCloseLock) await waitForCloseLock(openParent);
      } catch {}
      if (openParent.stopped || !showsBoard(openParent, owner) || !isEligibleForReturnRound(openParent)) {
        openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner);
        return;
      }

      const filterFresh = () => {
        const records = readRecords(openParent.cwd);
        const byId = new Map(records.map((r) => [r.id, r]));
        const transcript = openParent.state?.transcript ?? [];
        return (openParent.pendingReturnRounds ?? []).filter((item) => {
          if (item.owner !== owner || item.afterCatchUp) return false;
          const rec = byId.get(item.recordId);
          if (!rec || rec.roundStartedAt || rec.catchUpStartedAt) return false;
          const after = transcript.slice(item.transcriptIndex + 1);
          return !after.some((m) => !m?.returnId);
        });
      };

      let eligible = filterFresh();
      if (!eligible.length) {
        openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner || item.afterCatchUp);
        return;
      }

      let info = null;
      if (isSprintBoard(openParent) && inspectReturnCatchUp && catchUpWithBranch) {
        try {
          info = await inspectReturnCatchUp(openParent, openParent.board.name);
        } catch (err) {
          info = { needsCatchUp: true, canCatchUp: false, reason: err.message || String(err), branch: null, targetBranch: null };
        }
      }

      if (openParent.stopped || !showsBoard(openParent, owner) || !isEligibleForReturnRound(openParent)) {
        openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner);
        return;
      }
      eligible = filterFresh();
      if (!eligible.length) return;

      if (!info?.needsCatchUp) {
        enqueueRoundSentinel(openParent);
        return;
      }

      if (!info.canCatchUp) {
        const reasonLine = info.targetBranch
          ? `Automatic catch-up with \`${info.targetBranch}\` could not run: ${info.reason}`
          : `Automatic catch-up could not run: ${info.reason}`;
        for (const item of eligible) item.catchUpSkippedReason = reasonLine;
        enqueueRoundSentinel(openParent);
        return;
      }

      // Catch-up is needed and possible: check quota for worker + enabled discussion agents first.
      const providers = [...new Set([
        openParent.worker?.provider,
        ...enabledDiscussionAgents(openParent).map((a) => a.provider),
      ].filter(Boolean))];
      if (checkReturnQuota && providers.length) {
        const quotaCheck = await checkReturnQuota(openParent, providers);
        if (openParent.stopped || !showsBoard(openParent, owner) || !isEligibleForReturnRound(openParent)) {
          openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner);
          return;
        }
        eligible = filterFresh();
        if (!eligible.length) return;
        if (!quotaCheck.ok) {
          openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner || item.afterCatchUp);
          const msg = `Didn't catch up or start a round for the returned result: ${quotaCheck.reason}.`;
          log(openParent, `_(${msg})_\n\n`);
          note(openParent, msg, true);
          return;
        }
      }

      const recordIds = markCatchUpStarted(openParent.cwd, eligible.map((item) => item.recordId));
      openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner || item.afterCatchUp);
      if (!recordIds.length) return;

      const notice = `Catching up ${info.branch} with ${info.targetBranch} and rerunning tests because of the returned result…`;
      log(openParent, `_(${notice})_\n\n`);
      note(openParent, notice);

      const active = { owner, recordIds };
      openParent.activeReturnCatchUp = active;
      try {
        await catchUpWithBranch(openParent, openParent.board.name, {
          returnCatchUp: true,
          onDone: (res) => {
            if (openParent.activeReturnCatchUp === active) openParent.activeReturnCatchUp = null;
            if (openParent.stopped || !showsBoard(openParent, owner)) return;
            if (res?.stopped) {
              const stopText = res.reply
                ? `Catch-up after the returned result was stopped by the User.\n\n${res.reply}`
                : 'Catch-up after the returned result was stopped by the User.';
              postChatNoticeOrQueue(openParent, stopText);
              return;
            }
            const reportText = res?.error
              ? `Worker catch-up failed: ${res.error}`
              : `Worker catch-up report:\n\n${res?.reply || '(no reply)'}`;
            if (isEligibleForReturnRound(openParent) && openParent.say) {
              (openParent.pendingReturnRounds ??= []).push({
                recordIds: [...active.recordIds],
                owner,
                afterCatchUp: true,
                catchUpReport: reportText,
              });
              enqueueRoundSentinel(openParent);
            } else {
              postChatNoticeOrQueue(openParent, reportText);
            }
          },
        });
      } catch (err) {
        if (openParent.activeReturnCatchUp === active) openParent.activeReturnCatchUp = null;
        const reasonLine = info.targetBranch
          ? `Automatic catch-up with \`${info.targetBranch}\` could not run: ${err.message || err}`
          : `Automatic catch-up could not run: ${err.message || err}`;
        (openParent.pendingReturnRounds ??= []).push({
          recordIds,
          owner,
          afterCatchUp: true,
          catchUpSkippedReason: reasonLine,
        });
        enqueueRoundSentinel(openParent);
      }
    } finally {
      openParent.returnPrepPending = false;
    }
  }

  function enabledDiscussionAgents(ctx) {
    if (!ctx || ctx.state?.workbench) return [];
    const disabled = ctx.state?.disabledAgents ?? [];
    return (ctx.room?.agents ?? []).filter((a) => !disabled.includes(a.name));
  }

  function isEligibleForReturnRound(ctx) {
    if (!ctx || ctx.stopped || !ctx.board) return false;
    if (ctx.state?.workbench) return false;
    if (!ctx.state?.brainstorm && isClosing(ctx, ctx.board.name)) return false;
    if (ctx.busy) return false;
    if (hasUserPendingInput(ctx)) return false;
    if (ctx.autoDev?.status === 'running') return false;
    if (!enabledDiscussionAgents(ctx).length) return false;
    return true;
  }

  function alreadyInParent(ctx, recordId) {
    if (!ctx || !recordId) return false;
    if (ctx.shownReturns?.has(recordId)) return true;
    if ((ctx.state?.transcript ?? []).some((m) => m?.returnId === recordId)) return true;
    if (ctx.state?.workbench) {
      if (boardsWorkshop?.workerLog?.(ctx, { origin: originLabel(ctx) })?.some((m) => m?.returnId === recordId)) return true;
      if (ctx.board) {
        const cp = readCheckpoint(ctx, keyOf(ctx));
        if (Array.isArray(cp?.worker) && cp.worker.some((m) => m?.returnId === recordId)) return true;
      }
    }
    return false;
  }

  function queueReturnRound(openParent, recordId, transcriptIndex, { merged = false } = {}) {
    if (!runRound || !returnRoundPrompt || !openParent.say) return false;
    if (openParent.activeReturnCatchUp && showsBoard(openParent, openParent.activeReturnCatchUp.owner)) {
      const added = markCatchUpStarted(openParent.cwd, [recordId]);
      if (added.length) openParent.activeReturnCatchUp.recordIds.push(recordId);
      return true;
    }
    if (!isEligibleForReturnRound(openParent)) return false;
    const queue = (openParent.pendingReturnRounds ??= []);
    if (!queue.some((item) => item.recordId === recordId)) {
      queue.push({ recordId, transcriptIndex, owner: ownerOf(openParent), merged });
    }
    if (merged && isSprintBoard(openParent) && inspectReturnCatchUp && catchUpWithBranch) {
      if (!openParent.returnPrepPending) {
        openParent.returnPrepPending = true;
        Promise.resolve().then(() => prepareMergedReturnRound(openParent)).catch((err) => {
          openParent.returnPrepPending = false;
          note(openParent, `✗ Could not prepare catch-up after returned result: ${err.message || err}`, true);
        });
      }
      return true;
    }
    if (!openParent.returnPrepPending) enqueueRoundSentinel(openParent);
    return true;
  }

  async function runBoardReturnRound(ctx) {
    ctx.returnRoundQueued = false;
    if (ctx.returnPrepPending) {
      // A merged result is being prepared for this board: preserve all pending results;
      // preparation will re-queue BOARD_RETURN_ROUND once it finishes (or after catch-up).
      return false;
    }
    if (ctx.activeReturnCatchUp && showsBoard(ctx, ctx.activeReturnCatchUp.owner)) {
      const currentOwner = ownerOf(ctx);
      const stillPending = [];
      for (const item of (ctx.pendingReturnRounds ?? []).splice(0)) {
        if (item.owner === currentOwner && !item.afterCatchUp && item.recordId) {
          const added = markCatchUpStarted(ctx.cwd, [item.recordId]);
          if (added.length) ctx.activeReturnCatchUp.recordIds.push(item.recordId);
        } else {
          stillPending.push(item);
        }
      }
      ctx.pendingReturnRounds = stillPending;
      return false;
    }
    const queued = (ctx.pendingReturnRounds ?? []).splice(0);
    if (!queued.length || !runRound || !returnRoundPrompt) return false;
    const currentOwner = ownerOf(ctx);
    const forHere = queued.filter((item) => showsBoard(ctx, item.owner) && item.owner === currentOwner);
    if (!forHere.length) return false;

    const afterCatchUpReports = forHere.map((item) => item.catchUpReport).filter(Boolean);
    const showFallbackReports = () => {
      for (const reportText of afterCatchUpReports) postChatNoticeOrQueue(ctx, reportText);
    };

    if (!isEligibleForReturnRound(ctx)) {
      showFallbackReports();
      return false;
    }

    const filterEligible = () => {
      const records = readRecords(ctx.cwd);
      const byId = new Map(records.map((r) => [r.id, r]));
      const transcript = ctx.state?.transcript ?? [];
      return forHere.filter((item) => {
        if (item.afterCatchUp) {
          const ids = Array.isArray(item.recordIds) ? item.recordIds : [];
          return ids.some((id) => {
            const rec = byId.get(id);
            return rec && !rec.roundStartedAt;
          });
        }
        const rec = byId.get(item.recordId);
        if (!rec || rec.roundStartedAt) return false;
        // Skip if agents or User already had a turn/message since this result arrived.
        const after = transcript.slice(item.transcriptIndex + 1);
        if (after.some((m) => !m?.returnId)) return false;
        return true;
      });
    };

    let eligible = filterEligible();
    if (!eligible.length) return false;

    const activeProviders = [...new Set(enabledDiscussionAgents(ctx).map((a) => a.provider).filter(Boolean))];
    if (checkReturnQuota && activeProviders.length) {
      const quotaCheck = await checkReturnQuota(ctx, activeProviders);
      if (ctx.stopped || !showsBoard(ctx, currentOwner) || !isEligibleForReturnRound(ctx)) {
        if (!ctx.stopped && showsBoard(ctx, currentOwner)) showFallbackReports();
        return false;
      }
      eligible = filterEligible();
      if (!eligible.length) return false;
      if (!quotaCheck.ok) {
        showFallbackReports();
        const msg = `Didn't start a round for the returned result: ${quotaCheck.reason}.`;
        log(ctx, `_(${msg})_\n\n`);
        note(ctx, msg, true);
        return false;
      }
    }

    const allIds = [...new Set(eligible.flatMap((item) => (item.afterCatchUp ? (item.recordIds ?? []) : [item.recordId])))];
    const startedIds = markRoundStarted(ctx.cwd, allIds);
    if (!startedIds.length) return false;

    const extraParts = [];
    const skippedReasons = [...new Set(eligible.map((item) => item.catchUpSkippedReason).filter(Boolean))];
    for (const reason of skippedReasons) extraParts.push(reason);
    const reports = eligible.map((item) => item.catchUpReport).filter(Boolean);
    for (const rep of reports) extraParts.push(rep);
    const promptText = extraParts.length ? `${returnRoundPrompt}\n\n${extraParts.join('\n\n')}` : returnRoundPrompt;

    if (!ctx.logPath && openBoard) {
      const opened = await openBoard(ctx, promptText);
      if (!opened) return false;
    }

    const beforeLap = checkReturnLapQuota
      ? async (lap) => {
          const providers = [...new Set(enabledDiscussionAgents(ctx).map((a) => a.provider).filter(Boolean))];
          if (!providers.length) return null;
          return checkReturnLapQuota(ctx, providers, lap);
        }
      : null;

    await runRound(promptText, ctx, { speaker: 'agent-room', run: null, beforeLap });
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

  function deliverToOpenParent(openParent, record, { allowRound = false } = {}) {
    if (alreadyInParent(openParent, record.id)) {
      if (!openParent.shownReturns?.has(record.id)) markDelivered(openParent.cwd, record.id);
      return false;
    }
    const text = formatReturnMessage(record.result);
    const message = { speaker: 'agent-room', text, returnId: record.id };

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

    log(openParent, `**${message.speaker}**\n\n${message.text}\n\n`);
    openParent.state.transcript.push(message);
    const transcriptIndex = openParent.state.transcript.length - 1;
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
    if (allowRound && !record.roundStartedAt && !record.catchUpStartedAt) {
      queueReturnRound(openParent, record.id, transcriptIndex, { merged: record.result?.outcome === 'merged' });
    }
    return true;
  }

  // Called when the queued BOARD_RETURN_DELIVER sentinel runs after a busy turn finishes.
  function deliverQueuedReturn(ctx) {
    const item = ctx.pendingReturns?.shift();
    if (!item || !showsBoard(ctx, item.owner)) return false;
    if (item.message) {
      if (!ctx.state?.brainstorm && ctx.board && isClosing(ctx, ctx.board.name)) return false;
      log(ctx, `**${item.message.speaker}**\n\n${item.message.text}\n\n`);
      ctx.state.transcript.push(item.message);
      toScreen(ctx, { type: 'message', message: ctx.docs.messageView(item.message) });
      if (saveable(ctx)) captureRound(ctx);
      else showHeader(ctx);
      return true;
    }
    const records = readRecords(ctx.cwd);
    const rec = records.find((r) => r.id === item.recordId);
    if (!rec || rec.status !== 'pending-delivery' || !rec.result) return false;
    if (!ctx.state?.brainstorm && ctx.board && isClosing(ctx, ctx.board.name)) {
      const parentResolved = resolveRef(ctx.cwd, rec.parent);
      if (parentResolved.status === 'found') notifyClosedParent(ctx, rec, parentResolved);
      return false;
    }
    if (alreadyInParent(ctx, rec.id)) {
      if (!ctx.shownReturns?.has(rec.id)) markDelivered(ctx.cwd, rec.id);
      return false;
    }
    const text = formatReturnMessage(rec.result);
    const message = { speaker: 'agent-room', text, returnId: rec.id };
    log(ctx, `**${message.speaker}**\n\n${message.text}\n\n`);
    ctx.state.transcript.push(message);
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
      return deliverToOpenParent(openParent, record, { allowRound: true });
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
    BOARD_RETURN_ROUND,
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
    runBoardReturnRound,
    onCheckpointSaved,
    waitingForParent,
    formatReturnMessage,
  };
}
