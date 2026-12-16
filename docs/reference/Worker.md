# Worker

This file covers the Worker panel, auto dev, Merge and Close, and the worker's worktrees. Domain map: [Worker](../maps/Worker.md).

## Worker panel

- **Worker:** send implementation instructions to a separate agent. It receives only the
  instructions in this tab and remembers its earlier worker turns; it does not receive the
  Discussion chat. Supply the relevant file paths and decisions yourself. Once a sprint is
  active, its first instruction there also tells it the sprint's folder, where it writes its
  implementation notes and plans; the work itself goes in its own worktree (see
  [The worker's worktrees](#the-workers-worktrees)). A sprint's instructions run one at a time,
  in the order sent, alongside the discussion and alongside other sprints' (at most two
  worker tasks at once in a folder), with a 30-minute timeout per instruction.
  When the room is agent-room's own checkout, **Capture UI live** lets you point at interface elements while
  menus and hover behavior keep working. Press Alt+P to add the highlighted element to the Worker
  composer (or Esc to cancel); captured chips can be expanded to inspect their text, labels, tag,
  classes, position, size and ancestor path, or removed. Input and editable text is excluded. The
  clues are sent before your instruction. Multiple captures can be included in one instruction;
  they clear after a successful send or when you switch boards, and stay if sending fails.
  While the shown sprint's worker runs an instruction, the tab offers two stop buttons (hidden
  while the page peeks at another board or views a peer's, back at once on returning); each
  asks you to click it again to confirm, as Close sprint does. They act only on this
  sprint's worker: other sprints' workers and the room's agents keep running. Both cancel
  this sprint's queued instructions at once (none can start in between), listing each in the
  tab as not started, cancelled by the stop, with its full text to copy and send again, and pause
  auto dev if it is running.
  - **Stop after this task:** the running instruction finishes and is reported as usual.
  - **Stop now:** the running instruction's process group (only that task's programs) is killed
    at once. Its reply, in the Worker tab and in the chat, says what it left: uncommitted edits,
    commits whose reply was lost, or nothing in the worktree ("Stopped by the User: …"). Stopped
    while its worktree was being prepared, its worker never starts, and the result is reported
    as unknown. No Retry is offered; the sprint's next instruction tells the worker once that
    its previous one was stopped. Uncommitted edits hold the worktree for this sprint, as
    below.

## Auto dev

**Auto dev** relays instructions between the Discussion and the Worker, so you don't copy and
paste them. When the latest agreed summary's **Next step** is `Send to the Worker: "…"`, a
**Start auto dev** button appears beside it (`/autodev`). It sends that instruction to the worker as
cycle 1 of the run’s limit (5 by default), shown in the Worker tab as **Relayed from discussion**; each instruction sent is
also announced in the Discussion ("Auto dev sent the instruction "…" to the Worker (cycle n of the limit)."),
which the agents receive and the transcript keeps. The worker's full reply comes back to the Discussion as a **Worker report** and starts a round. If the worker fails, auto dev pauses with **Retry** and **Retry with…** in the Worker tab; the failure appears in the Discussion without starting a round, and the agents receive it with your next message. You can discuss it without ending that pause. A successful retry reports at the same cycle and resumes the run, unless it was restarted or ended meanwhile; another failure leaves it paused. That round is always summarized, and the summary must end with `Outcome: SEND`, `FINISH` or
`WAIT FOR USER`; passing on it accepts its quoted instruction exactly as it stands. Only an agreed
SEND summary written after the latest report sends its instruction, once; repeating earlier text
there is a deliberate retry. The run pauses, with its reason in the discussion header, on `WAIT FOR
USER`, an unagreed summary, a failed discussion turn, a message you type in either tab (while auto
dev runs, the Discussion message box placeholder notes that sending a message pauses it; a running
worker still reports, but nothing more is sent), or when the cycle limit is reached (failed attempts count;
the last report is still reviewed). When paused, the next agreed instruction and **Restart
auto dev** (or any reason the instruction can't be sent) appear above the message box, and **Restart
auto dev** starts a new run. A summary can put `Steps left: N` immediately before its Outcome line to set the limit from the plan, including the step being sent; the limit rises only when the count rises (to cycles used + N + 2, at most 15); otherwise it stays or falls, so fix rounds use up its slack. This is a guardrail, not a cost cap: a corrected count can grant more cycles. While paused, any summary asks for `Outcome: FINISH`
or `WAIT FOR USER` instead, and sends nothing. `Outcome: FINISH` means development is complete,
reviewed, and every reviewer agrees to merge it into the room's branch (a reviewer who wants you to
try or inspect it first must use `WAIT FOR USER` instead). When an agreed `FINISH` ends auto dev
(running or paused) on a sprint with at least 2 enabled discussion agents and unmerged commits on
its worker branch, agent-room runs the **Merge** path automatically on that exact
approved commit with all of its checks and without the two-click dialog: it merges locally into the
room's branch, records that the board merged work, ends auto dev as finished, and leaves the
sprint, its worktree, `worker/<name>` and the worker session open without pushing (the room branch
is pushed when you close the sprint). If newer commits land on the worker
branch while that merge is running, only the approved commit is merged locally, while the
worktree, worker branch, and sprint stay open and auto dev pauses for a fresh `FINISH`. If the
room's branch has moved ahead, it sends the built-in Catch up task first (at most 2 automatic
attempts per merge); when the merge preview was clean before catch-up, the catch-up produces only
that single clean merge commit with no extra edits, and the worker records a passing `Tested:` line
for the new tips, it continues straight to the merge without another vote. If the catch-up had conflicts (even additive ones the worker resolved), tests
failed, or any merge check blocks, it does not merge and pauses auto dev with the reason shown (the
board shows `waiting for input`), requiring a fresh agreed `FINISH` after any repair. With fewer than 2 enabled
discussion agents (or no unmerged commits), auto dev finishes without merging and you review and
merge `worker/<name>` yourself. During auto dev, each summary draft or revision is also checked before review for its `Outcome:` line (`SEND`, `FINISH` or `WAIT FOR USER` while running, with an instruction for `SEND` and any `Steps left:` line a whole number above 0 just before `Outcome:`; `FINISH` or `WAIT FOR USER` while paused). An instruction that can't be read reliably from Next step (two of them, no
closing quotation mark, multi-line inline quotes in a new summary…) or a summary whose instruction or `Outcome:` failed the format check is never sent, and the page says why (a bad `Steps left:` line alone is logged and ignored). Reload keeps a run, its cycle count, a failure pause and its retry buttons,
and what was sent; a relay whose result is lost pauses the run. Resume, Start fresh, Close sprint, Restart
and Quit room end it (a resumed sprint comes back without its run); in the terminal, New
sprint and New brainstorm do too (on the screen they leave the sprint and its run open). **Start auto dev** and **Restart auto dev** count as your approval of the next cycle and send it at any quota; before every later automatic worker task (subsequent agreed `SEND` cycles and automatic catch-up merges after `FINISH`), auto dev checks the quota meter against the room's Schedule **quota floor** (default `20%`, no Test prompt) for the worker's provider and the active discussion agents' providers. If a provider is below the floor or its reading is missing or stale, auto dev pauses with the reason: an unsent `SEND` summary stays available for **Restart auto dev** (which sends it at any quota, with the check applying again before the following cycle), and a held catch-up tells you to catch up and merge from the Worker tab. The guard never stops a running worker task and leaves instructions sent by hand unchecked; it guarantees only that quota was above the floor when the instruction was queued, not while it waits for a slot or runs (one task and its review round can overshoot). Auto dev is for sprints only, not brainstorms.

## Merge and Close

**Merge and Close** (beside **Merge** and **Close** in **Actions ▾** and each row's **`⋯`** menu in **Boards**, shown when the sprint's branch has commits not in the room's current branch) merges `worker/<name>` into the room's current branch, cleans up its worktree and branch, pushes the room branch, and closes after two clicks: it is greyed out with the reason in its tooltip while the worktree has uncommitted edits or is mid-merge/rebase/revert, a worker task is running or queued, the room is on a detached HEAD, mid-operation or has tracked edits outside `discussions/`, the merge preview is not clean, or the worker has not recorded a passing `Tested:` line for the current tips. When the room's branch has moved ahead of `worker/<name>`, it offers **Catch up with `<branch>`** instead, sending the worker a catch-up task (allowing it to resolve and commit purely additive conflicts, while stopping on any other conflict) and stopping so you can review the report before clicking **Merge** or **Merge and Close** again. The first click names the target (`Merge and Close: merge worker/<name> into <branch>`), says it will push the room branch and where, lists the commits to merge (and any untracked files in the worktree; removing the worktree also removes its gitignored files as transient, without warning about them in the dialog), shows an informational notice of any other boards in a round, running/queued worker tasks, or other branches with unmerged commits (omitted when nothing else is active and no other branches have unmerged commits; never blocks the merge or invalidates the second click), and snapshots the state (excluding gitignored files); the second click re-checks everything, runs `git merge --no-ff` under a room-wide lock shared with **Merge** and **Close and Discard** so only one merge or discard runs at a time across the room (a second request refuses immediately, naming the operation in progress; on conflict, the merge is aborted and everything stays open), removes the worktree (`git worktree remove --force`), deletes the branch (`git branch -d`), clears the lane's hold and saved worker session, pushes the room branch non-interactively (reporting if it still needs pushing), and closes with `Worker work merged into \`<branch>\` as \`<merge commit>\`.` and the push result in `closing-statement.md`. If the merge changed one of this server's own modules that Reload can't replace (`cli.mjs`, `host-shell.mjs`, `notes.mjs`), the room says so: "This merge changes …: Restart to apply it (Reload can't)." **Close and Discard** (beside Close in **Actions ▾** and each row's **`⋯`** menu in **Boards**, shown only when discarding would lose commits not in the room's current branch, tracked edits, or untracked files) closes the sprint and deletes its worker worktree and branch after two clicks (sharing the same room-wide lock with **Merge** and **Merge and Close**): it refuses while a worker task for the sprint is running or queued, or while its worktree is mid-merge, mid-rebase or mid-revert; the first click lists commits not in main, tracked edits, untracked files, and ignored files summarised by top-level folder and snapshots them; the second click re-checks the snapshot (asking again if anything changed), saves any unmerged commits to a unique `refs/discarded/<name>/<YYYYMMDD-HHMMSS>` ref (commits only, not uncommitted or ignored files), removes the worktree (`git worktree remove --force`), deletes `worker/<name>` (`git branch -D`), clears the lane's hold and saved worker session, and closes the sprint with a `Worker work discarded: …` line in `closing-statement.md`. If any step fails partway, it stops, leaves the sprint open, and reports what was and wasn't done.

## The worker's worktrees

The worker never edits the room's own files. It works in a Git worktree of the room's repository,
one per sprint: `<repo>.workers/<folder-name>/` on the branch `worker/<folder-name>` (for
agent-room: `/Users/fausto/Software/agent-room.workers/<folder-name>/`). A task
sent before a sprint's first message (when it has no name yet), use `<repo>.worker/` on
`worker/main`, the one worktree every sprint shared before. Its notes still go in the room's
sprint folder. Each worktree has its own queue: a sprint's tasks run one at a time, in the
order sent, while other sprints' tasks run in theirs. At most `PARALLEL_WORKERS` = 2 tasks run
at once in a folder (each costs a provider session's tokens, and its tests load the machine); a task
that has to wait for a free place says so in the Worker tab, and starts as soon as one ends. Each
sprint's window shows its own worker working, not the others'. You can review and merge each sprint's branch yourself (`git merge
worker/<folder-name>` in the room, **Merge**, or **Merge and Close**); auto dev with at least 2 enabled
discussion agents also runs **Merge** locally when a sprint ends on an
agreed `Outcome: FINISH` (leaving the sprint open; Close pushes the room branch; see **Auto dev** above).

- A worktree is created at its first instruction, from the room's `HEAD`, and reused after Reload
  or Restart. An existing branch is reattached. If something else is already at that folder, the
  worker refuses to run and changes nothing. A sprint folder whose name can't be a branch name
  (a space, say) has no worktree; its Worker tab says so.
- **From one shared worktree to one per sprint.** Commits already on `worker/main` stay there:
  nothing moves, drops or rewrites them. A sprint's own worktree is not created while
  `<repo>.worker/` has uncommitted edits, nor while `worker/main` has that sprint's labelled
  commits that aren't in main: its first task then fails with the reason, and you merge
  `worker/main` (or have its edits committed) first. A sprint's saved worker session continues,
  and its first instruction in the new worktree tells it its working directory has changed.
- **The Worker tab** shows the worktree of the sprint shown, then every other branch with
  commits not in main or uncommitted edits: the folder, branch and base commit, uncommitted edits,
  commits on each side, and a Mermaid `gitGraph` of that branch's local history against the room's
  current branch (from their merge-base to both tips, showing each branch's first-parent history
  plus the merges between the two branches — including repeated merges of main into the branch —
  with other merges tagged `merge`, commit labels showing short hash and subject without a leading
  `[<label>] `, at most 15 commits per side with cut-off history marked by a `+N more commits`
  node, or a plain-text note when `gitGraph` cannot draw the history faithfully). For a branch with commits not in main it also says:
  - whether it contains main's current commit, naming it, or how many of main's commits it lacks;
  - the commits its worker last reported testing together, from its reply's last
    `Tested: <branch commit> with main <main commit>: tests passed|failed` line (plain text,
    with full 40-to-64-character hex commit IDs, as the reply's last non-empty line; recorded
    only when it passes the report format check and Git agrees: the branch commit is on the
    branch, it contains the main commit, which is main's), and whether either branch has moved
    since. When tests fail, the worker may list each failing test or suite-level error on its own
    `Failed: ` line just before `Tested:` (optional; never rejects a report if omitted). A board
    whose latest recorded result is `tests failed` shows a **tests failed** chip on its Boards row
    (kept even after `main` moves until a newer `Tested:` result replaces it) and on the Schedule
    card of the scheduled run that produced it (preserving that run's own result and link after a
    later catch-up); hovering lists up to five `Failed:` entries (plus "N more listed in the reply"
    when more exist, or just "tests failed" with none), and clicking opens the board's Worker tab
    and scrolls to that reply when it is loaded. The worker gives this line after a catch-up merge and after committing on a branch that
    already contains `main` (skipping it if `HEAD` or `main` changed while tests ran). If a branch
    has no recorded result (for example when its `Tested:` line was rejected or skipped), send the
    worker: "Make no changes. First run `git rev-parse HEAD` and `git rev-parse main` and note
    both IDs. Run `npm test` and report its real output. Then run both commands again: if either
    ID changed, say so and give no `Tested:` line. Otherwise end your reply with
    `Tested: <full HEAD commit ID> with main <full main commit ID>: tests passed`, or
    `tests failed` if any test failed." This is the worker's report: agent-room doesn't run the tests itself;
  - with Git 2.38 or newer, a merge preview: "clean", or the files that would conflict
    (`git merge-tree --write-tree`). It is advice only: it can go stale as soon as either branch
    moves, and a clean merge doesn't prove the combined code works. It changes no branch,
    worktree or index, but it writes Git objects that nothing refers to (the merged tree); Git's
    own cleanup (`git gc`, which also runs by itself from time to time) removes them. With an
    older Git there is no preview.

  These checks are made again after each task and whenever the Worker tab is shown.
- Before each instruction, the discussion's branch catches up with the room's `HEAD`, by
  fast-forward only, when it is strictly behind it and its worktree is clean. Otherwise it is left
  as it is, and the tab says why. agent-room's own code never resets or rebases a
  worktree or its branch, merges into the room's branch only on **Merge** or **Merge and Close** (after you
  confirm its preview, or automatically via **Merge** when auto dev with 2+ enabled agents ends on an agreed
  `Outcome: FINISH` with every merge check passing), and deletes a worktree and branch only on **Merge and Close** or **Close
  and Discard** (after you confirm) or on plain **Close** of an already-merged, clean branch
  (treating every gitignored file in that worktree as transient and removing it). The worker
  itself may do such Git actions in its worktree when you explicitly ask (a rollback's reverts,
  merging main into its branch to catch up or for rollback, or abandoning an attempt after listing
  the edits and getting your approval).
- When a clean branch still lacks commits from `main` (including diverged history), the task tells
  the worker to merge main normally before doing its work, then to run the project's tests (`npm
  test`, if it has them), report their real output and end with its `Tested:` line. Purely
  additive conflicts (both sides only adding independent lines or blocks) may be resolved and
  committed by the worker; any other clash is not forced: the worker reports it and that
  discussion's queue holds for its recovery. An
  unfinished merge or revert holds that queue even if `git status` otherwise shows no edits. The existing
  strictly-behind fast-forward remains; agent-room does not perform a normal merge or revert itself.
- **Merging a branch into main** (via **Merge** or **Merge and Close** in **Actions ▾** or the board's **`⋯`**
  row menu in **Boards**, or by hand in the room):
  - **Merge** runs the same checks, catch-up offer and two-click preview under the room-wide lock,
    runs `git merge --no-ff`, records on the board that it merged work (with the full merge commit
    SHA), and shows the Restart notice when server files changed, then stops there: the board, its
    worktree, `worker/<name>` and the worker session stay open, and nothing is pushed. Follow-up
    instructions continue on the same worker branch, and a later **Merge** merges the new commits.
    Auto dev on a sprint with at least 2 enabled discussion agents runs this same **Merge** path
    automatically (without the two-click dialog, catching up at most twice when clean) on an agreed
    `Outcome: FINISH`, leaving the board open. Closing the board later pushes the room branch when
    its merged work is not yet upstream.
  - **Merge and Close** automates the checks below, runs `git merge --no-ff`, removes the worktree
    and branch, pushes the room branch (its confirmation says where), and closes the discussion
    after two clicks (or offers **Catch up with `<branch>`** when the room's branch has moved). When
    merging agent-room's own source into a running room, run **Reload** (or dev mode reloads it)
    afterwards.
  - To merge by hand instead: first check that the discussion has no worker task running or queued, that the room's `git
    status` shows no tracked edits outside `discussions/`, and that the Worker tab says the branch
    contains current main with a test report that is "Still current". If main has moved since,
    ask that discussion's worker to catch up with main first: then `git merge worker/<name>`
    can't conflict.
  - If you merge anyway and it clashes, Git prints `CONFLICT (content): Merge conflict in <file>`
    and `Automatic merge failed`, exits with 1, and `git status` marks the files `UU`; nothing is
    committed. `git merge --abort` puts the room back as it was. Then ask the discussion's worker
    to catch up with main, and merge again.
  - If `git merge --abort` itself fails (for example `fatal: There is no merge to abort
    (MERGE_HEAD missing)`), look at `git status` and `git diff` before anything else. In one case
    we tested (2026-11-12, a disposable repository), `git reset --merge` then put the conflicted
    file back and kept unrelated uncommitted edits, but that was one case, not a guarantee: for
    instance, it discards whatever you changed in the conflicted files after the merge started. Don't use `git reset --hard` while you have
    uncommitted work of your own in the room.
  - A merge without conflicts can still break the combined code (one side renames a function the
    other calls). The worker's tests on top of current main are the main defence; to check a merge
    yourself, `git merge --no-ff --no-commit worker/<name>`, run the tests, then `git commit` or
    `git merge --abort`.
- **Archive with rollback** (`/rollback <folder-name>`) queues one ordinary worker task for that
  discussion, in its own worktree and branch. It inspects all labelled implementation commits,
  including those already merged into main and older ones on `worker/main`, and earlier
  rollback/revert history, and looks for dependent work in main and in other discussions' branches; ambiguous sets or unsafe dependencies are reported
  before editing. The worker brings in main when needed, reverts the intended commits newest first,
  runs `npm test`, commits with the discussion label and rollback trailers, and reports its commit,
  real test output, dependencies on other origins and unchecked limits. It never reverts an earlier
  rollback to restore removed changes. A clean, successful report offers **Confirm archive after
  rollback** (two clicks, after switching away from that discussion), or `/archive-rollback <name>`.
  Nothing is archived automatically; existing Archive guards apply. Changed worker state requires
  a fresh report. Reload keeps the report; Restart loses this in-memory confirmation, so request a
  fresh report. The User keeps the final merge into main; no automatic conflict-free rollback is promised.
- The latest failed instruction in a discussion offers **Retry** with the current worker settings, or **Retry with…** to choose a provider and model. The chosen settings remain for later instructions. A retry runs ahead of later queued instructions and tells the worker the original instruction, failure, and commits made since, asking it to inspect the worktree and Git state first. The buttons return if the retry fails. They are not offered for interrupted instructions or brainstorms.
- The worker commits every completed task on its branch, with a message starting with its origin
  in brackets (`[<discussion folder name>]`) and the commit ID in its reply.
  agent-room reports commits without that label. After each turn, agent-room also checks the
  report's format against the task's Git state: `Tested:` (plain, full commit IDs, last non-empty
  line) is required when the task asked to catch up or the worker made a non-merge commit of its
  own, with no merge pending, `main`'s starting commit in `HEAD`, and `main` unchanged during the
  task (rollback tasks stay unchecked); `Docs:` (before any `Tested:` line) is required when the
  worker made a non-merge commit of its own. When a check fails, agent-room logs `Format check: …`, records a
  fingerprint of `HEAD`, the index, tracked working-tree files and untracked files, and asks the
  same worker session once for a complete corrected report with no new work (both replies and
  their usage stay visible in the Worker tab and transcript; if the retry changed files or `HEAD`,
  the changes are kept, the checks and `Tested:` recording re-run on the new state, and auto dev
  pauses for review; if the retry still fails, the report goes back to the discussion with its
  problems listed). Each instruction in the Worker tab shows its origin, and its reply goes back
  to that discussion's transcript.
- Before each discussion round, including one started by a worker report, a single chat and
  transcript notice lists other origins' completed labelled commits and changed files not yet
  reported to that discussion. Switching to it starts no agents and adds no notice. The record
  of notices survives Reload; Restart starts a fresh in-memory record.
- Defer refuses a discussion whose branch `worker/<name>` has commits absent from `main`'s
  history, or with `[origin]` commits on `worker/main` absent from it; a normal merge into main
  clears that guard (squash merges are outside this feature).
- **Leftover edits:** agent-room checks a worktree after each of its tasks and again before the
  next. If a task leaves uncommitted edits, that worktree's queue holds (other discussions' go on)
  and its origin is told; only that origin's own
  instructions go through (to finish and commit them, or to abandon them), with the first task's
  details. That discussion can't be archived or deferred meanwhile (Close is allowed as **Close with pending work**, leaving the edits and queue hold intact for rework later). Uncommitted edits of
  unknown origin hold that worktree's queue until it is clean (commit or remove them yourself); they
  are never given to a new task. Before starting work, agent-room saves the origin, full task text
  and starting commit in the worktree's private Git directory (never committed). Recovery keeps
  that original record until the folder is clean. After Restart it holds for that origin if it
  still exists; a missing or invalid record holds as unknown.
- Without a Git repository, or in one with no commit yet, the worker is disabled:
  "Worker requires a source Git repository for its isolated worktree." Discussions work as usual.
- The worker keeps scratch notes in `.worker-notes/<task>/` inside its worktree. Git ignores them
  (`.gitignore` here, and the repository's local `info/exclude` for any project); they are never
  committed, and the worker deletes them when you tell it "stage accepted". Plain **Close** of an
  already-merged, clean branch also removes `.worker-notes/` along with every other gitignored file
  when it removes the worktree.
- A worktree separates working copies; it is not a sandbox (see [Access and limits](Launch.md#access-and-limits)).
