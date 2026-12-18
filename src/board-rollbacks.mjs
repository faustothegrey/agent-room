// Sprint rollback requests, token-checked worker rollback reports, archive confirmation,
// Workshop rollback hooks, and header views.
// Loaded by src/boards.mjs with its version tag so Reload replaces both together.
import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';

export function createBoardRollbacks({
  rollbacksOf,
  boardRef,
  moveBoard,
  openBeside,
  resumeBoard,
  closeContext,
  boardsWorkshop,
  workerFacts,
  siblings,
  multi,
  fresh,
  log,
  note,
  toScreen,
  showHeader,
}) {
  // Rollback is an ordinary, origin-labelled worker task. Git reasoning and changes stay with
  // the worker; only the User's later, explicit command may move the discussion into archive/.
  function rollbackTask(name) {
    return `Archive with rollback for [${name}]. Work only on worker/${name}, this sprint's own branch; never merge into main or push, reset, rebase or clean the worktree.
Before changing any file (including a preliminary merge), inspect the complete history of worker/${name}, main and worker/main (the branch every discussion shared before each had its own: older [${name}] commits may be there), commit messages, parents and diffs. Find this discussion's [${name}]-labelled implementation commits, INCLUDING those already merged into main (do not restrict the search to main..worker/${name}).
Distinguish implementation commits from catch-up merges and earlier rollback/revert commits. Inspect Agent-Room-Rollback-Origin and Agent-Room-Reverted trailers, standard "This reverts commit" records, and any later reverts of those reverts. Exclude catch-up merges, earlier rollback commits, and implementation changes already undone: never revert a rollback and restore changes already removed. Do not infer the set from labels alone. If the intended set or an earlier rollback's coverage is unclear, stop and report the ambiguity BEFORE changing any file. Do not guess a merge mainline.
Identify later work by other origins that may depend on the changes, in main and in other discussions' unmerged branches (git branch --list 'worker/*'), using history, overlapping files and affected symbols/callers; report the origins, commit IDs and dependency evidence. A clean revert or passing tests do not prove there are no semantic dependencies. If dependencies make a safe rollback unclear, stop and report before changing files.
Once the set is clear, if main has commits worker/${name} lacks and the worktree has no unresolved edits or Git operation, first merge main into worker/${name} with a normal merge. Label any merge commit [${name}] catch up with main. If it clashes, do not force it or continue the rollback: leave the state intact and report the conflict for recovery by this origin. Recheck the intended set after the merge; report any new ambiguity before reverting.
Revert the intended implementation commits newest first. If a revert conflicts, stop and report it; do not force or silently abandon changes. Run npm test and read its real output. Commit the rollback on worker/${name} with a message starting "[${name}] rollback" and the trailer "Agent-Room-Rollback-Origin: ${name}", plus one "Agent-Room-Reverted: <full implementation commit ID>" trailer per commit undone. If everything was already undone, do not restore it: explain that and make a labelled empty rollback commit with the origin trailer and no reverted IDs.
Report the commit ID, the exact set undone or already undone, npm test's real output, dependencies found on other origins' work and what you could not check. Only if rollback and tests succeeded and the worktree is clean with no Git operation in progress, end the report with "Rollback ready: <full rollback commit ID>". Otherwise omit that line. Do not archive the sprint: the User must review this report and explicitly confirm archiving; the User retains the final merge into main.`;
  }

  async function requestRollback(ctx, ref) {
    const d = boardRef(join(ctx.cwd, 'discussions'), ref);
    if (!d || d.section === 'archive') return note(ctx, '✗ Choose a local sprint outside archive/ for rollback.', true);
    let origin = siblings(ctx).find((c) => c.board?.name === d.name);
    if (!origin) {
      if (!multi(ctx)) return note(ctx, '✗ Resume that sprint before requesting rollback in terminal mode.', true);
      origin = await openBeside(ctx);
      try { await resumeBoard(origin, ref); } catch (err) { closeContext(origin); throw err; }
      if (fresh(origin)) return closeContext(origin); // it couldn't open there (its note says why)
    }
    if (origin.stopped || origin.screen.workerInfo?.disabled)
      return note(ctx, '✗ This sprint\'s worker must be enabled before requesting rollback.', true);
    const rollbacks = rollbacksOf(origin);
    if (['queued', 'running'].includes(rollbacks.get(d.name)?.status)) return note(ctx, 'Rollback is already queued or running.');
    boardsWorkshop.autoDevInput(origin, 'you requested archive with rollback');
    const task = rollbackTask(d.name);
    const rollback = { id: randomBytes(6).toString('hex'), name: d.name, task, status: 'queued', report: null, commit: null };
    rollbacks.set(d.name, rollback);
    // Workshop carries only the request's token; it reports the rollback's progress by it (rollbackEntry).
    const err = boardsWorkshop.queueWork(origin, task, null, { name: d.name, id: rollback.id });
    if (typeof err === 'string') { rollbacks.delete(d.name); showHeader(origin); return; }
    showHeader(origin);
    note(ctx, `Rollback queued for [${d.name}]. Review its Worker report before confirming archive.`);
  }

  async function confirmRollbackArchive(ctx, ref) {
    const rollbacks = rollbacksOf(ctx);
    const d = boardRef(join(ctx.cwd, 'discussions'), ref);
    const rollback = d && rollbacks.get(d.name);
    if (!rollback || rollback.status !== 'ready') return note(ctx, '✗ No successful rollback report awaiting archive confirmation.', true);
    // Its own lane, where its rollback ran, must be idle; no task starts while it is confirmed.
    const { busy, value } = await boardsWorkshop.withPumpPaused(ctx, d.name, async () => {
      if (!await workerFacts.laneUnchangedAtCommit(ctx, d.name, rollback.commit))
        return note(ctx, '✗ The worker state changed since the rollback report. Resolve it and request a fresh rollback report before archiving.', true);
      if (await moveBoard(ctx, ref, 'archive', { rollbackConfirmed: true })) {
        rollbacks.delete(d.name);
        showHeader(ctx);
      }
    });
    if (busy) return note(ctx, '✗ Wait for this sprint\'s worker queue to be idle before confirming archive.', true);
    return value;
  }

  // The rollback request a Workshop token (`{ name, id }`) names, or null: the map entry with that id,
  // so a retry never updates a newer request for the same board. A token or record without an id
  // (from before ids; Reload keeps the shared queue and this map) matches only the entry it came from.
  function rollbackEntry(ctx, token) {
    const r = token?.name ? rollbacksOf(ctx).get(token.name) : null;
    return r && (token.id ? r.id === token.id : r === token) ? r : null;
  }

  // A rollback task that never ran (dropped or cancelled by a stop): its request needs review.
  function rollbackNotRun(ctx, token, report) {
    const r = rollbackEntry(ctx, token);
    if (r) Object.assign(r, { status: 'needs review', report });
    showHeader(ctx);
  }

  // The worker's final report on a rollback task (`token`, see rollbackEntry). Its request's status
  // follows it only if it is still the board's current request; the report always goes to its
  // originating transcript.
  async function rollbackReport(ctx, token, entry, left = null) {
    const name = token.name;
    const rollback = rollbackEntry(ctx, token);
    let status = 'needs review';
    if (rollback) Object.assign(rollback, { report: entry.text, status, commit: null });
    const match = /^Rollback ready: ([0-9a-f]{40,64})$/.exec(entry.text.trim().split('\n').at(-1));
    if (!entry.error && match && await workerFacts.isVerifiedRollbackCommit(ctx, name, match[1])) status = 'ready';
    const current = !!rollback && rollbackEntry(ctx, token) === rollback; // not replaced meanwhile
    if (current && status === 'ready') Object.assign(rollback, { commit: match[1], status });
    // It is a report, not a new round: the User decides whether to archive.
    // In its own discussion: the one in use, or, left meanwhile, that session's transcript.
    const m = { speaker: 'Worker rollback report', text: entry.text };
    if (left) { if (left.logPath) try { appendFileSync(left.logPath, `**${m.speaker}**\n\n${m.text}\n\n`); } catch {} }
    else {
      ctx.state.transcript.push(m);
      log(ctx, `**${m.speaker}**\n\n${m.text}\n\n`);
      toScreen(ctx, { type: 'message', message: ctx.docs.messageView(m) });
    }
    note(ctx, !current ? `This rollback report for [${name}] is from an earlier request: a newer rollback request for it is unchanged.`
      : status === 'ready'
      ? `Review the rollback report for [${name}]; then confirm archive in Explorer (switch away from it first), or /archive-rollback ${name}. Main is still yours to merge.`
      : `Rollback for [${name}] needs review: no verified successful report yet; archiving was not done.`);
    showHeader(ctx);
  }

  // Workshop port hooks for rollback requests, by the token Workshop carries (`{ name, id }`).
  // A recovery task resolving the edits of board `name`'s rollback task `task`: that request's token, or null.
  function rollbackFor(ctx, name, task) {
    const r = rollbacksOf(ctx).get(name);
    if (!r || r.task !== task) return null;
    r.id ??= randomBytes(6).toString('hex'); // a request from before ids (kept by Reload)
    return { name, id: r.id };
  }

  function rollbackRunning(ctx, token) {
    const r = rollbackEntry(ctx, token);
    if (r) r.status = 'running';
    showHeader(ctx);
  }

  const rollbackViews = (ctx) => [...rollbacksOf(ctx).values()].map(({ name, status, report, commit }) => ({ name, status, report, commit }));

  return {
    requestRollback,
    confirmRollbackArchive,
    rollbackReport,
    rollbackFor,
    rollbackRunning,
    rollbackNotRun,
    rollbackViews,
  };
}
