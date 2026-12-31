# Worker

This file covers the Worker panel, auto dev, Merge and Close, and the worker's worktrees. Domain map: [Worker](../maps/Worker.md).

## Worker panel

Send implementation instructions to a separate worker agent. It receives only the instructions in this tab (remembering its earlier worker turns, never the Discussion chat), so supply relevant file paths and decisions yourself. Once a sprint is active, its first instruction also tells it the sprint's folder for implementation notes and plans; the work itself goes in its own worktree (see [The worker's worktrees](#the-workers-worktrees)). A sprint's instructions run one at a time in the order sent, alongside the discussion and other sprints (at most two worker tasks at once in a folder), with a 30-minute timeout per instruction.

### Capture UI live

When the room is agent-room's own checkout, **Capture UI live** lets you point at interface elements while menus and hover behaviour keep working:

- Press `Alt+P` to add the highlighted element to the Worker composer (or `Esc` to cancel). Input and editable text is excluded.
- Captured chips can be expanded (showing text, labels, tag, classes, position, size, and ancestor path) or removed.
- Multiple captures can be included in one instruction; the clues are sent before your instruction, clear after a successful send or board switch, and stay if sending fails.

### Stopping a running worker

While the shown sprint's worker runs an instruction, the tab offers two confirmed (two-click) stop buttons (hidden while peeking or viewing a peer, restored on return). They affect only this sprint's worker; both cancel this sprint's queued instructions at once (listing each in the tab as not started with its full text to copy and resend) and pause auto dev if running:

- **Stop after this task:** the running instruction finishes and reports normally.
- **Stop now:** kills the running instruction's process group at once. Its reply in the Worker tab and chat says what it left (uncommitted edits, commits whose reply was lost, or nothing: "Stopped by the User: …"). If stopped during worktree preparation, the worker never starts and the result is reported as unknown. No Retry is offered; the sprint's next instruction tells the worker once that its previous one was stopped, and uncommitted edits hold the worktree as usual.

### Retrying failed instructions

The latest failed instruction in a sprint offers **Retry** (current worker settings) or **Retry with…** (choose provider and model, which then become the sprint's worker settings). A retry runs ahead of later queued instructions and tells the worker the original instruction, failure, and commits made since, asking it to inspect the worktree and Git state first. The buttons return if the retry fails. They are not offered for brainstorms or for interrupted instructions (see [Interrupted worker tasks and recovery](Boards.md#interrupted-worker-tasks-and-recovery)).

## Auto dev

**Auto dev** relays instructions between Discussion and Worker (sprints only, not brainstorms). When the latest agreed summary's **Next step** is `Send to the Worker: "…"`, **Start auto dev** appears beside it (`/autodev`).

### Cycle and summary outcomes

- Starting sends the instruction as cycle 1 of the run's limit (5 by default), shown in the Worker tab as **Relayed from discussion** and announced in Discussion (`Auto dev sent the instruction "…" to the Worker (cycle n of the limit).`) for the agents and transcript.
- The worker's full reply returns to Discussion as a **Worker report** and starts a round, which is always summarized with a final `Outcome:` line (`SEND`, `FINISH`, or `WAIT FOR USER` while running; `FINISH` or `WAIT FOR USER` while paused). Passing on a summary accepts its quoted instruction verbatim.
- Only an agreed `SEND` summary written after the latest report sends its instruction (once; repeating earlier text is a deliberate retry).
- **Dynamic cycle limit:** a summary may put `Steps left: N` immediately before `Outcome:` to set the limit from the plan (including the step being sent). The limit rises only when the count rises (to `cycles used + N + 2`, at most 15); otherwise it stays or falls so fix rounds consume slack. This is a guardrail, not a cost cap.
- **Summary format checks:** during auto dev, each summary draft or revision is checked before review for its `Outcome:` line (and an instruction for `SEND`, plus any `Steps left:` whole number above 0 just before `Outcome:`). Unreadable instructions (two of them, missing closing quote, multi-line inline quotes in a new summary, …) or failed `Outcome:` checks are never sent and the page says why (a bad `Steps left:` line alone is logged and ignored).

### Pausing, failures and lifecycle

- **Worker failure:** pauses auto dev with **Retry** and **Retry with…** in the Worker tab; the failure appears in Discussion without starting a round (agents receive it with your next message, and you can discuss it without ending the pause). A successful retry reports at the same cycle and resumes the run unless restarted or ended meanwhile; another failure leaves it paused.
- **Other pause reasons** (shown in the discussion header): `WAIT FOR USER`, an unagreed summary, a failed discussion turn, a message you type in either tab (the Discussion placeholder warns that sending pauses auto dev; a running worker still reports, but nothing more is sent), or reaching the cycle limit (failed attempts count; the last report is still reviewed).
- When paused, the next agreed instruction and **Restart auto dev** (or the reason it can't be sent) appear above the message box; **Restart auto dev** starts a new run.
- **Reload and exit:** Reload keeps a run, its cycle count, failure pause/retry buttons, and what was sent (a relay whose result is lost pauses the run). Resume, Start fresh, Close sprint, Restart, and Quit room end it (a resumed sprint comes back without its run); in terminal mode, New sprint and New brainstorm end it too (on screen they leave the sprint and its run open).

### Automatic merge on `FINISH`

- `Outcome: FINISH` means development is complete, reviewed, and every reviewer agrees to merge it into the room's branch (a reviewer who wants you to try or inspect it first must use `WAIT FOR USER`).
- When an agreed `FINISH` ends auto dev (running or paused) on a sprint with at least 2 enabled discussion agents and unmerged commits on its worker branch, agent-room runs the **Merge** path automatically on that exact approved commit (all merge checks, no two-click dialog): it merges locally, records the merged work on the board, ends auto dev as finished, and leaves the sprint, worktree, `worker/<name>`, and worker session open without pushing (Close pushes the room branch).
- If newer commits land on the worker branch while that merge runs, only the approved commit is merged locally while the sprint stays open and auto dev pauses for a fresh `FINISH`.
- If the room's branch has moved ahead, auto dev sends the built-in Catch up task first (at most 2 automatic attempts per merge). When the merge preview was clean before catch-up, the catch-up produces only that single clean merge commit with no extra edits, and the worker records a passing `Tested:` line for the new tips, it continues straight to the merge without another vote. If catch-up had conflicts (even additive ones the worker resolved), tests failed, or any merge check blocks, it does not merge and pauses auto dev with the reason (`waiting for input`), requiring a fresh agreed `FINISH` after repair.
- With fewer than 2 enabled discussion agents (or no unmerged commits), auto dev finishes without merging and you review and merge `worker/<name>` yourself.

### Auto dev quota guard

- **Start auto dev** and **Restart auto dev** count as your approval of the next cycle and send it at any quota.
- Before every later automatic worker task (subsequent agreed `SEND` cycles and automatic catch-up merges after `FINISH`), auto dev checks the quota meter against the room's Schedule **quota floor** (default `20%`, no Test prompt) for the worker's and active discussion agents' providers.
- If a provider's reading is missing, over 15 minutes old, or from before a reset of one of its windows, auto dev first asks the CLIs of all such providers for their current usage, in parallel and once (up to about 30 seconds; not with `AGENT_ROOM_METER`), then checks again. Stopping auto dev or closing the room meanwhile ends it there.
- If a provider is below the floor or its reading is still missing or stale, auto dev pauses with the reason: an unsent `SEND` summary stays available for **Restart auto dev**, and a held catch-up tells you to catch up and merge from the Worker tab.
- The guard never stops a running worker task, leaves manual instructions unchecked, and guarantees only that quota was above the floor when queued (one task and its review round can overshoot).

## Merge and Close

**Merge**, **Merge and Close**, and **Close and Discard** live in **Actions ▾** and each row's **`⋯`** menu in **Boards** and share a room-wide lock so only one merge or discard runs at a time across the room (a second request refuses immediately, naming the operation in progress).

### Merge and Merge and Close

Shown when the board's branch has commits not in the room's current branch:

- **Eligibility:** greyed out (with the reason in its tooltip) while the worktree has uncommitted edits or is mid-merge/rebase/revert, a worker task is running or queued, the room is on a detached HEAD, mid-operation, or has tracked edits outside `discussions/`, the merge preview is not clean, or the worker has not recorded a passing `Tested:` line for the current tips.
- **Catch up:** when the room's branch has moved ahead of `worker/<name>`, **Catch up with `<branch>`** is offered instead, sending the worker a catch-up task (allowing it to resolve and commit purely additive conflicts, while stopping on any other conflict) so you can review the report before merging. The same built-in catch-up task also runs automatically (subject to the room's quota floor) when a waited-on child board merges into the room's branch and returns its result to an open, idle parent sprint with unmerged commits of its own, before the parent's discussion round starts (see [Sending results back](Boards.md#sending-results-back)); it is distinguished from auto-merge catch-ups and never merges the parent's branch or affects auto dev.
- **First click (preview):** names the target (`merge worker/<name> into <branch>`), lists the commits to merge and any untracked worktree files (and for **Merge and Close**, says it will push the room branch and where; removing the worktree also drops its gitignored files as transient without warning), shows an informational notice of any other boards in a round, running/queued worker tasks, or other branches with unmerged commits (omitted when none; never blocks or invalidates the second click), and snapshots the state (excluding gitignored files).
- **Second click — Merge:** re-checks everything, runs `git merge --no-ff` under the room-wide lock (on conflict, aborts and leaves everything open), records the full merge commit SHA on the board, and stops there: the board, worktree, `worker/<name>`, and worker session stay open and nothing is pushed. Follow-up instructions continue on the same branch.
- **Second click — Merge and Close:** runs the same merge, then removes the worktree (`git worktree remove --force`), deletes `worker/<name>` (`git branch -d`), clears the lane hold and saved worker session, pushes the room branch non-interactively (reporting if it still needs pushing), and closes with `Worker work merged into \`<branch>\` as \`<merge commit>\`.` and the push result in `closing-statement.md`.
- **Restart / Reload notices:** if a merge changed one of this server's non-reloadable modules (`cli.mjs`, `host-shell.mjs`, `notes.mjs`), the room reports `"This merge changes …: Restart to apply it (Reload can't)."`. When merging other agent-room source into a running room, run **Reload** (or let dev mode reload it).

### Close and Discard

Shown only when discarding would lose commits not in the room's current branch, tracked edits, or untracked files:

- Refuses while a worker task for the board is running or queued, or while its worktree is mid-merge, mid-rebase, or mid-revert.
- **First click:** lists commits not in main, tracked edits, untracked files, and ignored files summarised by top-level folder, and snapshots them.
- **Second click:** re-checks the snapshot (asking again if anything changed), saves any unmerged commits to a unique `refs/discarded/<name>/<YYYYMMDD-HHMMSS>` ref (commits only, not uncommitted or ignored files), removes the worktree (`git worktree remove --force`), deletes `worker/<name>` (`git branch -D`), clears the lane hold and saved worker session, and closes the board with a `Worker work discarded: …` line in `closing-statement.md`.
- If any step fails partway, it stops, leaves the board open, and reports what was and wasn't done.

### Merging by hand

- Check that the board has no worker task running or queued, the room's `git status` has no tracked edits outside `discussions/`, and the Worker tab shows the branch contains current main with a "Still current" test report (otherwise ask the worker to catch up first so `git merge worker/<name>` cannot conflict).
- If a manual merge conflicts (`CONFLICT (content): Merge conflict in <file>` and `Automatic merge failed`, exiting with 1, `UU` in `git status`), nothing is committed: run `git merge --abort`, ask the worker to catch up, and merge again.
- If `git merge --abort` itself fails (e.g. `MERGE_HEAD missing`), inspect `git status` and `git diff` first. `git reset --merge` may restore conflicted files while keeping unrelated uncommitted edits, though it discards edits made to conflicted files after the merge started; avoid `git reset --hard` when you have uncommitted work in the room.
- A conflict-free merge can still break combined code. To test before committing, run `git merge --no-ff --no-commit worker/<name>`, run the tests, then `git commit` or `git merge --abort`.

## The worker's worktrees

The worker never edits the room's own files. It works in a per-sprint Git worktree: `<repo>.workers/<folder-name>/` on branch `worker/<folder-name>` (tasks sent before a sprint's first message use `<repo>.worker/` on `worker/main`). Notes still go in the room's sprint folder. When `room.md` sets `repo: <relative-path>` to a nested Git repository inside the room, worktrees still go beside that repository (`<repo>.workers/<folder-name>/` and `<repo>.worker/`), the worker's working directory is the top of its worktree (linking only that repository's `node_modules`), and discussions, brainstorms, notes, and the queue stay in the room's root. Adding, changing, or removing `repo` takes effect at the next instruction without a restart — change `repo` only when no worker branch has pending work.

### Queues, creation and legacy `worker/main` guard

- Each worktree has its own FIFO queue; at most `PARALLEL_WORKERS` = 2 tasks run at once in a folder (waiting tasks say so in the Worker tab and start as soon as a slot frees). Each sprint's window shows its own worker working.
- A worktree is created at its first instruction from the room's `HEAD` and reused across Reload and Restart (an existing branch is reattached). If something else already occupies that folder, the worker refuses and changes nothing. A sprint folder whose name is not a valid branch name gets no worktree (explained in the Worker tab).
- **Legacy `worker/main` guard:** commits already on `worker/main` are never moved, dropped, or rewritten. A sprint's own worktree is not created while `<repo>.worker/` has uncommitted edits or while `worker/main` has that sprint's labelled commits absent from main; its first task fails with the reason until `worker/main` is merged or its edits committed. Once created, a saved worker session continues and its first instruction in the new worktree notes the directory change.
- Without a Git repository, or in one with no commit yet, the worker is disabled ("Worker requires a source Git repository for its isolated worktree."); discussions work as usual.
- The worker keeps scratch notes in `.worker-notes/<task>/` inside its worktree (gitignored via `.gitignore` and local `info/exclude`, never committed, deleted when you tell it "stage accepted", and removed with the worktree on plain **Close** of an already-merged, clean branch).
- A worktree separates working copies; it is not a sandbox (see [Access and limits](Launch.md#access-and-limits)).

### Worker tab status, `Tested:` reports and merge preview

The Worker tab shows the current sprint's worktree followed by every other branch with unmerged commits or uncommitted edits: folder, branch, base commit, uncommitted edits, commits on each side, and a Mermaid `gitGraph` against the room's current branch (from merge-base to both tips: first-parent history plus merges between the two branches — including repeated merges of main into the branch — with other merges tagged `merge`, commit labels showing short hash and subject without leading `[<label>] `, capped at 15 commits per side with `+N more commits`, or a plain-text note when `gitGraph` cannot draw it faithfully). Checks re-run after each task and whenever the Worker tab is shown.

For branches with commits not in main, the tab also shows:

- Whether it contains main's current commit (or how many commits of main it lacks).
- **Test report (`Tested:`):** recorded from the worker reply's last non-empty line `Tested: <branch commit> with main <main commit>: tests passed|failed` (plain text, full 40-to-64-char hex IDs, accepted only when it passes the format check and Git confirms the branch commit is on the branch and contains main's commit), plus whether either branch has moved since.
  - Optional `Failed: ` lines immediately before `Tested:` list failing tests or suite errors (never rejects a report if omitted). A board whose latest recorded result is `tests failed` shows a **tests failed** chip on its Boards row (kept even after `main` moves until a newer `Tested:` result replaces it) and on the Schedule card of the scheduled run that produced it (preserving that run's own result and link after a later catch-up); hovering lists up to five `Failed:` entries (plus "N more listed in the reply" when more exist, or just "tests failed" with none), and clicking opens the Worker tab scrolled to that reply when loaded.
  - The worker gives `Tested:` after a catch-up merge and after committing on a branch that already contains `main` (skipping it if `HEAD` or `main` changed while tests ran). Agent-room does not run tests itself. If a branch has no recorded result, send the worker: "Make no changes. First run `git rev-parse HEAD` and `git rev-parse main` and note both IDs. Run `npm test` and report its real output. Then run both commands again: if either ID changed, say so and give no `Tested:` line. Otherwise end your reply with `Tested: <full HEAD commit ID> with main <full main commit ID>: tests passed`, or `tests failed` if any test failed."
- **Merge preview** (Git 2.38+): `"clean"` or conflicting files via `git merge-tree --write-tree`. Advice only (can go stale if either branch moves, and a clean merge does not prove combined code works); writes unreferenced Git tree objects cleaned up by `git gc`. Older Git omits the preview.

### Catch-up, commit labels, report checks and notices

- **Fast-forward & Git boundaries:** before each instruction, a strictly-behind clean branch fast-forwards to the room's `HEAD`; otherwise it is left as is and the tab says why. Agent-room's own code never resets or rebases a worktree or branch, merges into the room's branch only via [Merge and Close](#merge-and-close) (or [Auto dev](#automatic-merge-on-finish)), and deletes a worktree/branch only on **Merge and Close**, **Close and Discard**, or plain **Close** of an already-merged, clean branch. The worker itself may run Git actions in its worktree only when explicitly asked (rollback reverts, catch-up merges, or abandoning an attempt after listing edits and getting approval).
- **Catch-up merge:** when a clean branch lacks commits from `main` (including diverged history), the task tells the worker to merge `main` normally before its work, run tests, and end with `Tested:`. Purely additive conflicts (both sides only adding independent lines or blocks) may be resolved and committed by the worker; any other conflict is reported without forcing and holds that board's queue for recovery. An unfinished merge or revert holds the queue even if `git status` shows no edits.
- **Commit labels and report format checks:** the worker commits with `[<discussion folder name>]` at the start of the message and reports the commit ID (agent-room reports unlabelled commits). After each turn, agent-room checks the report against Git state: `Tested:` is required after a catch-up request or non-merge worker commit (when no merge is pending, `main`'s starting commit is in `HEAD`, and `main` didn't move; rollback tasks stay unchecked); `Docs:` (before any `Tested:` line) is required after a non-merge worker commit. On failure, agent-room logs `Format check: …`, fingerprints `HEAD`, index, tracked, and untracked files, and asks the same worker session once for a corrected report with no new work (both replies and their usage stay visible in the Worker tab and transcript; if the retry changed files or `HEAD`, changes are kept, checks re-run, and auto dev pauses; if it still fails, the report goes to Discussion with its problems listed). Each instruction in the Worker tab shows its origin, and its reply goes to that board's transcript.
- **Cross-board commit notices:** before each discussion round (including one started by a worker report), a single chat and transcript notice lists other boards' completed labelled commits and changed files not yet reported to this board. Switching boards adds no notice. The record survives Reload; Restart starts a fresh in-memory record.

### Leftover edits, Defer guard and Archive with rollback

- **Leftover edits:** agent-room checks a worktree after each task and before the next. Uncommitted edits hold that worktree's queue (other boards continue) and notify its origin; only that origin's instructions go through (with the first task's details) to finish/commit or abandon them, and the board cannot be archived or deferred meanwhile (**Close with pending work** is still allowed). Uncommitted edits of unknown origin hold the queue until cleaned manually. Before starting work, agent-room saves the origin, full task text, and starting commit in the worktree's private Git directory (never committed) until the folder is clean; after Restart it holds for that origin if still valid, otherwise as unknown.
- **Defer guard:** Defer refuses a board whose `worker/<name>` branch has commits absent from `main` (or `[origin]` commits on `worker/main` absent from `main`); a normal merge clears the guard (squash merges are outside this feature).
- **Archive with rollback** (`/rollback <folder-name>`): queues an ordinary worker task in the board's own worktree/branch to inspect all labelled implementation commits (including merged ones and older `worker/main` commits), earlier rollback/revert history, and dependent work in `main` or other branches (reporting ambiguous sets or unsafe dependencies before editing). The worker brings in `main` when needed, reverts the intended commits newest first (never reverting an earlier rollback to restore removed changes), runs `npm test`, commits with the board label and rollback trailers, and reports its commit, test output, dependencies, and unchecked limits. A clean, successful report offers **Confirm archive after rollback** (two clicks, after switching away) or `/archive-rollback <name>`. Nothing is archived automatically; existing Archive guards apply; changed worker state requires a fresh report; Reload keeps the report, while Restart loses the in-memory confirmation. The User keeps the final merge into `main`; no automatic conflict-free rollback is promised.
