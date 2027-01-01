// Board return-trip tracking and delivery: keeps the parent waiting for one final result,
// can deliver an independent early report, and routes both through the parent's board lifecycle.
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
  workerBranchState = null,
  reportedWorkerTests = null,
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

  // The final delivery keeps its original fields and ID on the record so existing checkpoints
  // still recognize it. An early report carries the same delivery fields under its own ID.
  function findDelivery(records, id) {
    const record = records.find((r) => r.id === id || (r.early && r.early.id === id));
    if (!record) return null;
    return { record, delivery: record.id === id ? record : record.early };
  }

  function pendingDelivery(delivery) {
    return delivery?.status === 'pending-delivery' && !!delivery.result;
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

  // Registers (or updates) a waiting return record for a queued child board.
  // Idempotent per child directory so launch retries never create duplicate records.
  function registerReturn(ctx, { parentRef, childDir, childRef, childTitle, delegated = null }) {
    const parentResolved = resolveSourceBoard(ctx.cwd, parentRef);
    if (!parentResolved || parentResolved.status !== 'found') return null;
    if (parentResolved.kind === 'porch') return null; // the Porch takes no results back
    const childResolved = resolveSourceBoard(ctx.cwd, childRef);
    const childReal = realOr(childDir || childResolved?.dir);
    if (!childReal) return null;
    const parentReal = realOr(parentResolved.dir);
    if (parentReal === childReal) return null;

    const records = readRecords(ctx.cwd);
    const sameChild = records.filter((r) => {
      if (!delegated && r.status !== 'waiting') return false;
      const res = resolveRef(ctx.cwd, r.child);
      return res.status === 'found' && realOr(res.dir) === childReal;
    });
    const sameAppointment = delegated && sameChild.find((r) => r.delegated?.appointmentId === delegated.appointmentId);
    if (sameAppointment) return sameAppointment;
    const existing = sameChild.find((r) => r.status === 'waiting');
    if (delegated && !existing && sameChild.length) return sameChild.at(-1);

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
      if (delegated) existing.delegated = delegated;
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
      ...(delegated && { delegated }),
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
    if (result.outcome === 'early-report') {
      return `Early report from **${result.childTitle}** (\`${result.childRef}\`):\n\n${result.text}`;
    }
    if (result.outcome === 'opening-round') {
      return `Result from **${result.childTitle}** (\`${result.childRef}\`): first round.\n\n${result.text}`;
    }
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

  function markDelivered(root, deliveryId) {
    const records = readRecords(root);
    const delivery = findDelivery(records, deliveryId)?.delivery;
    if (!pendingDelivery(delivery)) return false;
    delivery.status = 'delivered';
    delivery.deliveredAt = new Date().toISOString();
    writeRecords(root, records);
    return true;
  }

  function markRoundStarted(root, deliveryIds) {
    const records = readRecords(root);
    const started = [];
    const now = new Date().toISOString();
    for (const id of deliveryIds) {
      const delivery = findDelivery(records, id)?.delivery;
      if (!delivery || delivery.roundStartedAt) continue;
      delivery.roundStartedAt = now;
      started.push(id);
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
        const transcript = openParent.state?.transcript ?? [];
        return (openParent.pendingReturnRounds ?? []).filter((item) => {
          if (item.owner !== owner || item.afterCatchUp) return false;
          const delivery = findDelivery(records, item.recordId)?.delivery;
          if (!delivery || delivery.roundStartedAt || delivery.catchUpStartedAt) return false;
          const after = transcript.slice(item.transcriptIndex + 1);
          return !after.some((m) => !m?.returnId);
        });
      };

      let eligible = filterFresh();
      if (!eligible.length) {
        openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner || item.afterCatchUp);
        return;
      }
      if (eligible.every((item) => item.roundOnly)) {
        enqueueRoundSentinel(openParent);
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

      if (eligible.every((item) => item.roundOnly) || !info?.needsCatchUp) {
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

      const catchUpIds = eligible.filter((item) => !item.roundOnly).map((item) => item.recordId);
      if (!catchUpIds.length) {
        enqueueRoundSentinel(openParent);
        return;
      }
      const recordIds = markCatchUpStarted(openParent.cwd, catchUpIds);
      openParent.pendingReturnRounds = (openParent.pendingReturnRounds ?? []).filter((item) => item.owner !== owner || item.afterCatchUp);
      if (!recordIds.length) return;
      // Early reports can share the subsequent round without triggering or claiming catch-up.
      recordIds.push(...eligible.filter((item) => item.roundOnly).map((item) => item.recordId));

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

  function queueReturnRound(openParent, recordId, transcriptIndex, { merged = false, roundOnly = false } = {}) {
    if (!runRound || !returnRoundPrompt || !openParent.say) return false;
    if (openParent.activeReturnCatchUp && showsBoard(openParent, openParent.activeReturnCatchUp.owner)) {
      const activeIds = openParent.activeReturnCatchUp.recordIds;
      if (roundOnly) {
        if (isEligibleForReturnRound(openParent) && !activeIds.includes(recordId)) activeIds.push(recordId);
      } else if (markCatchUpStarted(openParent.cwd, [recordId]).length) {
        activeIds.push(recordId);
      }
      return true;
    }
    if (!isEligibleForReturnRound(openParent)) return false;
    const queue = (openParent.pendingReturnRounds ??= []);
    if (!queue.some((item) => item.recordId === recordId)) {
      queue.push({ recordId, transcriptIndex, owner: ownerOf(openParent), merged, roundOnly });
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
          const activeIds = ctx.activeReturnCatchUp.recordIds;
          if (item.roundOnly ? !activeIds.includes(item.recordId) : markCatchUpStarted(ctx.cwd, [item.recordId]).length) {
            activeIds.push(item.recordId);
          }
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
      const transcript = ctx.state?.transcript ?? [];
      return forHere.filter((item) => {
        if (item.afterCatchUp) {
          const ids = Array.isArray(item.recordIds) ? item.recordIds : [];
          return ids.some((id) => {
            const delivery = findDelivery(records, id)?.delivery;
            return delivery && !delivery.roundStartedAt;
          });
        }
        const delivery = findDelivery(records, item.recordId)?.delivery;
        if (!delivery || delivery.roundStartedAt) return false;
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

  function notifyClosedParent(ctx, record, delivery, parentResolved) {
    if (delivery.notifiedClosedAt) return;
    const parentTitle = boardTitleFor(ctx, parentResolved, record.parent.title);
    const label = delivery === record ? 'Result' : 'Early report';
    const notice = `${label} from ${delivery.result.childTitle} arrived for closed board ${parentTitle}. Resume ${parentTitle} to see it.`;
    const openContexts = siblings(ctx).filter((c) => !c.stopped);
    if (openContexts.length) {
      for (const c of openContexts) note(c, notice);
    } else {
      note(ctx, notice);
    }
    const records = readRecords(ctx.cwd);
    const stored = findDelivery(records, delivery.id)?.delivery;
    if (pendingDelivery(stored)) {
      stored.notifiedClosedAt = new Date().toISOString();
      writeRecords(ctx.cwd, records);
    }
  }

  function deliverToOpenParent(openParent, delivery, { live = false, fromQueue = false } = {}) {
    const { id, result } = delivery;
    if (alreadyInParent(openParent, id)) {
      if (!openParent.shownReturns?.has(id)) markDelivered(openParent.cwd, id);
      return false;
    }
    const message = { speaker: 'agent-room', text: formatReturnMessage(result), returnId: id };

    if (openParent.state?.workbench) {
      const label = originLabel(openParent);
      const owner = ownerOf(openParent);
      const view = postWorkbenchMessage
        ? postWorkbenchMessage(openParent, { message, origin: label, owner })
        : null;
      log(openParent, `**${message.speaker}**\n\n${message.text}\n\n`);
      (openParent.shownReturns ??= new Set()).add(id);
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
        markDelivered(openParent.cwd, id);
        openParent.shownReturns.delete(id);
      }
      showHeader(openParent);
      return true;
    }

    if (!fromQueue && openParent.busy && openParent.say) {
      const queue = (openParent.pendingReturns ??= []);
      if (!queue.some((item) => item.recordId === id)) {
        queue.push({ recordId: id, owner: ownerOf(openParent) });
        openParent.say(BOARD_RETURN_DELIVER);
      }
      showHeader(openParent);
      return false;
    }

    log(openParent, `**${message.speaker}**\n\n${message.text}\n\n`);
    openParent.state.transcript.push(message);
    const transcriptIndex = openParent.state.transcript.length - 1;
    toScreen(openParent, { type: 'message', message: openParent.docs.messageView(message) });
    (openParent.shownReturns ??= new Set()).add(id);
    if (saveable(openParent)) {
      captureRound(openParent);
      if (!openParent.checkpointError) {
        markDelivered(openParent.cwd, id);
        openParent.shownReturns.delete(id);
      }
    } else {
      showHeader(openParent);
    }
    const early = result.outcome === 'early-report';
    if (live && (!early || delivery.allowRound) && !delivery.roundStartedAt && !delivery.catchUpStartedAt) {
      queueReturnRound(openParent, id, transcriptIndex, { merged: result.outcome === 'merged', roundOnly: early });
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
    const found = findDelivery(readRecords(ctx.cwd), item.recordId);
    if (!found || !pendingDelivery(found.delivery)) return false;
    const { record, delivery } = found;
    if (!ctx.state?.brainstorm && ctx.board && isClosing(ctx, ctx.board.name)) {
      const parentResolved = resolveRef(ctx.cwd, record.parent);
      if (parentResolved.status === 'found') notifyClosedParent(ctx, record, delivery, parentResolved);
      return false;
    }
    return deliverToOpenParent(ctx, delivery, { fromQueue: true });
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

  function openContextFor(ctx, dir) {
    const realDir = realOr(dir);
    return siblings(ctx).find((c) => !c.stopped && c.board?.dir && realOr(c.board.dir) === realDir);
  }

  function attemptDelivery(ctx, record, delivery, { live = true } = {}) {
    if (!pendingDelivery(delivery)) return false;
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
      notifyClosedParent(ctx, record, delivery, parentResolved);
      return false;
    }
    const openParent = openContextFor(ctx, parentResolved.dir);
    if (openParent) {
      return deliverToOpenParent(openParent, delivery, { live });
    }

    const isClosed = parentResolved.rootDir === 'discussions' && closedBoards(ctx).includes(parentResolved.name);
    if (isClosed) {
      notifyClosedParent(ctx, record, delivery, parentResolved);
    }
    return false;
  }

  function tryDelivery(ctx, record, delivery, options) {
    try {
      attemptDelivery(ctx, record, delivery, options);
    } catch (err) {
      const label = delivery === record ? 'result' : 'early report';
      note(ctx, `✗ Could not deliver ${label} from ${delivery.result.childTitle} to ${record.parent.title}: ${err.message || err}. The ${label} was kept so it can be retried.`, true);
    }
  }

  // Delivers any pending results targeting `ctx`'s currently open board (called on Continue / Resume / Start fresh / aborted Close).
  function deliverPendingReturns(ctx) {
    if (!ctx.board?.dir) return 0;
    if (!ctx.state?.brainstorm && isClosing(ctx, ctx.board.name)) return 0;
    const targetReal = realOr(ctx.board.dir);
    const records = readRecords(ctx.cwd);
    let delivered = 0;
    for (const rec of records) {
      const pending = [rec.early, rec].filter(pendingDelivery);
      if (!pending.length) continue;
      const parentResolved = resolveRef(ctx.cwd, rec.parent);
      if (parentResolved.status === 'found' && realOr(parentResolved.dir) === targetReal) {
        for (const delivery of pending) {
          if (deliverToOpenParent(ctx, delivery)) delivered++;
        }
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

  function waitingForChild(root, records, childDir) {
    const childReal = realOr(childDir);
    if (!childReal) return [];
    return records.filter((r) => {
      if (r.status !== 'waiting') return false;
      const res = resolveRef(root, r.child);
      return res.status === 'found' && realOr(res.dir) === childReal;
    });
  }

  function recordEarlyReport(ctx, { childDir, text, allowRound = false, returnId = null }) {
    if (typeof text !== 'string' || !text.trim()) return false;
    const records = readRecords(ctx.cwd);
    const matching = waitingForChild(ctx.cwd, records, childDir).filter((record) =>
      !record.early && (!returnId || record.id === returnId));
    if (!matching.length) return false;

    for (const record of matching) {
      const child = resolveRef(ctx.cwd, record.child);
      record.early = {
        id: randomUUID(),
        status: 'pending-delivery',
        result: {
          outcome: 'early-report',
          childTitle: boardTitleFor(ctx, child, record.child.title),
          childRef: child.ref,
          text,
        },
        allowRound: allowRound === true,
        deliveredAt: null,
        notifiedClosedAt: null,
        roundStartedAt: null,
        catchUpStartedAt: null,
      };
      clearOpeningEvidence(record);
    }
    writeRecords(ctx.cwd, records);
    for (const record of matching) tryDelivery(ctx, record, record.early);
    return true;
  }

  function earlyReportWasShown(ctx, record) {
    const { id, status } = record.early;
    if (status === 'delivered') return true;
    const parent = resolveRef(ctx.cwd, record.parent);
    if (parent.status !== 'found') return false;
    if (alreadyInParent(openContextFor(ctx, parent.dir), id)) return true;
    const saved = readCheckpoint(ctx, parent.key);
    return [saved?.state?.transcript, saved?.worker].some((messages) =>
      Array.isArray(messages) && messages.some((m) => m?.returnId === id));
  }

  function publishFinalResult(ctx, records, matching, result, options) {
    for (const rec of matching) {
      if (rec.early && !earlyReportWasShown(ctx, rec)) delete rec.early;
      clearOpeningEvidence(rec);
      rec.status = 'pending-delivery';
      rec.result = result;
    }
    writeRecords(ctx.cwd, records);
    for (const rec of matching) tryDelivery(ctx, rec, rec, options);
    showHeader(ctx);
    return true;
  }

  function clearOpeningEvidence(record) {
    if (!record.delegated) return;
    delete record.delegated.summary;
    delete record.delegated.workerTask;
  }

  function pendingDelegatedReturn(record) {
    return record?.status === 'waiting' && !!record.delegated && !record.early;
  }

  function pendingDelegatedDiscussion(record) {
    return pendingDelegatedReturn(record) && record.delegated.kind !== 'workbench';
  }

  function finishDelegatedDiscussion(ctx, returnId, round = {}, { interrupted = false } = {}) {
    const records = readRecords(ctx.cwd);
    const record = records.find((r) => r.id === returnId);
    if (!pendingDelegatedDiscussion(record) || !record.delegated.started) return false;
    const child = resolveRef(ctx.cwd, record.child);
    if (child.status !== 'found') return false;

    const saved = record.delegated.summary;
    round = saved?.round ?? round;
    const reasons = [];
    if (round.failedError) reasons.push(`A discussion turn failed: ${round.failedError}`);
    if (round.stoppedReason) reasons.push(round.stoppedReason);
    if (round.ending === 'lap cap reached') reasons.push('The opening round reached its lap limit.');
    if (saved?.text) {
      if (saved.outcome !== 'agreed') reasons.push('The summary was not agreed.');
    } else if (interrupted) {
      reasons.push('The opening round or its summary was interrupted by Restart. No completed summary was saved.');
    } else if (saved?.status === 'failed') {
      reasons.push('A summary turn failed. No completed summary was saved.');
    } else if (saved?.status === 'empty') {
      reasons.push('No summary was produced because the drafter had nothing to summarize.');
    } else if (round.failedError || round.stoppedReason) {
      reasons.push('No summary was run.');
    } else if (record.delegated.kind === 'sprint' && !saved && round.ending === 'all passed' && !round.spoke) {
      reasons.push('No automatic summary was produced because everyone passed.');
    } else {
      reasons.push('No summary was produced.');
    }
    const text = [
      reasons.length && `Incomplete: ${reasons.join(' ')}`,
      saved?.text,
    ].filter(Boolean).join('\n\n');

    if (record.delegated.kind === 'sprint') {
      return recordEarlyReport(ctx, { childDir: child.dir, returnId, text: `The sprint is waiting for the User.\n\n${text}` });
    }
    return publishFinalResult(ctx, records, [record], {
      outcome: 'opening-round',
      childTitle: boardTitleFor(ctx, child, record.child.title),
      childRef: child.ref,
      childKind: child.kind,
      text,
      finishedAt: new Date().toISOString(),
    }, { live: !interrupted });
  }

  async function finishDelegatedWorkbench(ctx, returnId, result = {}) {
    const records = readRecords(ctx.cwd);
    const record = records.find((r) => r.id === returnId);
    if (!pendingDelegatedReturn(record) || record.delegated.kind !== 'workbench' || !record.delegated.started) return false;
    let child = resolveRef(ctx.cwd, record.child);
    if (child.status !== 'found' || isClosing(ctx, child.name) || closedBoards(ctx).includes(child.name)) return false;

    const task = record.delegated.workerTask ?? {};
    const outcome = task.outcome ?? result;
    const after = task.outcome && task.after ? task.after : (await workerBranchState?.(ctx, child.name)) ?? task.after;
    const reply = task.reply ?? (result.error ? null : result.reply);
    const tested = reportedWorkerTests?.(reply);
    // The child may have moved or begun closing while its worktree was being read.
    child = resolveRef(ctx.cwd, record.child);
    if (child.status !== 'found' || isClosing(ctx, child.name) || closedBoards(ctx).includes(child.name)) return false;
    const incomplete = task.restarted && !task.outcome
      ? 'The first worker task was interrupted by Restart.'
      : outcome.stopped ? 'The first worker task was stopped by the User.'
        : outcome.error ? `The first worker task failed: ${outcome.error}` : null;
    const comparable = task.before?.fingerprint && after?.fingerprint;
    const changed = comparable && (task.before.fingerprint !== after.fingerprint
      || task.before.commit !== after.commit || task.before.branch !== after.branch);
    const location = 'changes are still on the worker branch or in its worktree. They are unmerged and absent from the parent’s checkout.';
    const text = [
      incomplete && `Incomplete: ${incomplete}`,
      after?.branch ? `Branch: \`${after.branch}\`.` : 'The worker branch could not be determined.',
      after?.commit ? `Latest commit: \`${after.commit}\`.` : 'No branch commit was available.',
      comparable ? (changed ? `The ${location}` : 'The first worker task made no changes to the branch or worktree.')
        : `The starting and ending branch state could not both be read. Any ${location}`,
      tested ? `Worker-reported tests: ${tested.result}.${tested.failed?.length ? `\n\n${tested.failed.map((line) => `- ${line}`).join('\n')}` : ''}`
        : 'No test result was reported.',
      reply ? `Worker reply:\n\n${reply}` : 'No worker reply was saved.',
    ].filter(Boolean).join('\n\n');
    return recordEarlyReport(ctx, { childDir: child.dir, returnId, text, allowRound: !task.restarted });
  }

  function delegatedOpeningReturn(ctx, returnId, kind) {
    const read = () => {
      const records = readRecords(ctx.cwd);
      return { records, record: records.find((r) => r.id === returnId) };
    };
    const saveWorkerProgress = (progress) => {
      const { records, record } = read();
      if (!pendingDelegatedReturn(record) || !record.delegated.started || record.delegated.kind !== 'workbench') return;
      record.delegated.workerTask = { ...record.delegated.workerTask, ...progress };
      try {
        writeRecords(ctx.cwd, records);
      } catch (err) {
        note(ctx, `✗ Could not save the early workbench report: ${err.message || err}`, true);
      }
    };
    return {
      accept() {
        const { records, record } = read();
        if (!pendingDelegatedReturn(record) || record.delegated.started) return;
        record.delegated.started = true;
        writeRecords(ctx.cwd, records);
      },
      needsSummary() {
        const { record } = read();
        return pendingDelegatedDiscussion(record) && record.delegated.started && record.delegated.kind !== 'sprint';
      },
      saveSummary({ status, result }, round) {
        const { records, record } = read();
        if (!pendingDelegatedDiscussion(record) || !record.delegated.started) return;
        // Save the opening summary before the child checkpoints or the parent sees a result.
        record.delegated.summary = { status, text: result?.text, outcome: result?.outcome, round };
        writeRecords(ctx.cwd, records);
      },
      saveWorkerProgress,
      finish(result) {
        if (kind !== 'workbench') return finishDelegatedDiscussion(ctx, returnId, result);
        const { record } = read();
        if (!record?.delegated.workerTask?.outcome) {
          saveWorkerProgress({
            outcome: { error: result.error, stopped: result.stopped },
            ...(!result.error && result.reply && { reply: result.reply }),
          });
        }
        return finishDelegatedWorkbench(ctx, returnId, result);
      },
    };
  }

  function recoverDelegatedReturn(ctx, appointmentId) {
    const records = readRecords(ctx.cwd);
    const record = records.find((r) => r.delegated?.appointmentId === appointmentId);
    if (!record) return;
    if (record.delegated.kind !== 'workbench') return finishDelegatedDiscussion(ctx, record.id, {}, { interrupted: true });
    if (!pendingDelegatedReturn(record) || !record.delegated.started) return;
    // Keep recovery quiet even if an aborted Close delays delivery until after this check.
    record.delegated.workerTask = { ...record.delegated.workerTask, restarted: true };
    writeRecords(ctx.cwd, records);
    return finishDelegatedWorkbench(ctx, record.id);
  }

  function finishWorkbenchReturnAfterCloseAborted(ctx) {
    const records = waitingForChild(ctx.cwd, readRecords(ctx.cwd), ctx.board?.dir);
    for (const rec of records) {
      const task = rec.delegated?.workerTask;
      if (rec.delegated?.kind === 'workbench' && (task?.outcome || task?.restarted) && !rec.early) {
        finishDelegatedWorkbench(ctx, rec.id).catch((err) => note(ctx, `✗ Could not send the early workbench report: ${err.message || err}`, true));
      }
    }
  }

  function completeWaitingChild(ctx, { childDir, childRef, childTitle, childKind, outcome, commit = null, targetBranch = null, reason = null, isClosed = false, summary = null }) {
    const records = readRecords(ctx.cwd);
    const matching = waitingForChild(ctx.cwd, records, childDir);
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

    return publishFinalResult(ctx, records, matching, result);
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
    recordEarlyReport,
    delegatedOpeningReturn,
    recoverDelegatedReturn,
    finishWorkbenchReturnAfterCloseAborted,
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
