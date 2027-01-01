# Queue and Schedule

This file covers the room-local board queue (`discussions/queue/`), scheduled research, scheduled queued boards, delegated follow-up scheduling, and the quota guard. Domain maps: [Queue](../maps/Queue.md), [Schedule](../maps/Schedule.md).

## Queue

### Queue files and state

- Each queued board is one Markdown file in `discussions/queue/` with YAML front matter (`kind`, `title`, `why`, `from`, `by`, `date`, optional `send-back: true`, plus `deep`/`theoretical` for research) and a body holding the opening message (or worker instruction for a workbench). `discussions/queue/` is never listed as a board.
- Agents in any board except the Porch (sprints, brainstorms, research, analysis, and the worker, via `rulebooks/citizenship.md`) may add real follow-up queued boards by creating one new `.md` file in the room root's `discussions/queue/` without editing or overwriting existing files. The worker writes to the room root's `discussions/queue/` using the absolute path in its prompt, never to its worktree or branch.
- Queue order and pending launch state live in `~/.local/state/agent-room/queues/<sha256 of the room folder>.json`, outside the project's working tree. Files missing from the state file land at the bottom by date, and new files added to `discussions/queue/` appear automatically without a reload. Agent-room never rewrites a queued board file it did not create or edit from the UI.

### Rows and actions

- **Queue** (open by default in **Boards**) shows each item's kind icon, title, and source board. When the source board resolves, its name is a link with a small link icon that navigates like **Continued from** (switching if open, continuing if paused, or peeking read-only if closed, archived, or deferred) without expanding the row; otherwise it appears as muted text without the icon.
- Hovering or clicking a row shows its `why` and opening text. Drag or use **Move up** / **Move down** to reorder.
- **+ Add** in the header and **Edit** in `⋯` share one form (kinds follow the room type's creation rules; research boards offer **Deep** and **Theoretical**, defaulting to Feasibility; **Send result back to source board** sets `send-back: true`). **Drop** removes the queued board. Both **Edit** and **Drop** are refused while a queued board is starting.
- **Schedule start…** in `⋯` schedules a one-shot launch through **Schedule**, and the row shows its scheduled time and state; see [Scheduled queued boards](#scheduled-queued-boards) and [Delegated follow-up scheduling](#delegated-follow-up-scheduling) under [Schedule](#schedule).

### Starting a queued board

- **Start** previews the exact text it will send and submits that previewed text for verification (if the file changed meanwhile, it refuses and shows the updated text to confirm again), then creates the board through the normal path for that kind with that text as its first message (or worker instruction on a workbench). When `from:` resolves to a single board, the Start dialog also shows **Send result back to `<parent title>`**, pre-ticked when the queue file has `send-back: true` (or from the User's earlier choice on a retry); when the parent is not a workbench, it notes that one round starts there if the board is open, idle, and above the quota floor, and that if it has unmerged work its worker first catches up and reruns the tests. The User's choice at Start wins (see [Sending results back](Boards.md#sending-results-back)).
- A queued board is deleted only once the new board has recorded the opening message in its transcript and started the round (or once a workbench queues and persists its instruction).
- Agent-room tracks explicit launch states (`created`, `sending`, `accepted`) in the queue state file:
  - `sending` is recorded before dispatching the text and `accepted` in the same step the board records or persists it; an explicit refusal clears `sending` back to `created` so an ordinary retry needs no extra confirmation.
  - On Start/retry after a reload or restart, `accepted` clears the queue entry without resending, while an unresolved `sending` never resends or clears on its own—the row and Start dialog show "This may already have been sent", link to the board, and require an explicit **Send again** confirmation to send to that same board.

### Source lineage and Delete guard

- When a queued board has a `from:` reference, starting it writes a `.continued-from` marker in the new board folder recording `from:` and, when uniquely resolved, the source's earliest transcript filename. If `from:` is missing or ambiguous at launch, `.continued-from` marks it as unverified so it never later silently attaches to another folder; launch retries reuse the recorded marker.
- Converting a brainstorm to a sprint, research board, or analysis board writes a `.from-brainstorm` marker in the moved folder so `brainstorms/<name>` links keep resolving across moves, archives, and conversions without colliding with unrelated discussions.
- When `.continued-from` resolves to a single source board, the new board's first session briefs fresh discussion agents (or the workbench worker on its first turn, leaving the approved instruction text unchanged) with the source folder path, latest summary if available, and pointers to its `transcripts/` (plus `drawings/` and `files/` if present), stating that the User's approved opening message or worker instruction governs and conflicts must be surfaced before acting. Later sessions (Resume after Close, Start fresh) rely on the board's own records.
- While any queued board file in `discussions/queue/` still references a board (including pending retries and ambiguous `from:` references matching multiple candidates), **Delete** refuses to remove that board and names the blocking queued board(s) so you can start or drop them first, or archive the board instead.

## Schedule

Open **Schedule** from the Control bar to configure one-shot and daily recurring research, scheduled queued boards, and the shared quota guard. Tasks, scheduled queued boards, delegated permissions, and the quota floor are stored per room in `~/.local/state/agent-room/schedules/<sha256 of the room folder>.json`, outside the project's working tree and `git status`.

### One-shot and daily research tasks

- **One-shot research** has an optional title, a prompt, and a local date and time. It creates a new research board each time it runs and runs again only if its date or time is edited.
- **Daily research** has an optional title, a prompt, a local time (`HH:MM`), and an on/off switch. It creates a board on its first run and reuses it thereafter: an open board keeps its live sessions, an unloaded open board resumes its saved sessions, and a closed board resumes with fresh sessions and its closing statement.
- Each task has the **Deep** and **Theoretical** toggles of a new research board (both may be on; neither is Feasibility, as is a task saved before these toggles existed), saved with the task and shown on its card. The board created on a run gets that kind in its `.research` before any agent starts, so its lap cap and intro follow it. Once a daily task has its board, the board's saved kind wins and the toggles are disabled when editing, with a hint saying why.
- If a title is omitted, the board is named from the prompt as with the **+🔬** Research icon.

### Running research tasks

- At its scheduled time, the task posts its prompt as **Scheduler** and lets the agents run until all pass. A run is skipped if a round or summary is already running in that board. Research boards stay open after the run, and a run never changes the board shown on your page (a new board simply appears in **Boards**).
- Runs happen only while agent-room is running at the scheduled time; missed research runs are not caught up. A missed one-shot remains in the panel without a missed status until edited or deleted.
- **Activity notices:** the header's **Activity** zone on every open room page shows one line when the first agent turn starts (naming the research board and adding the task title if it differs), or a red line with the same reason as **Last run** if skipped or failed before its first turn. These live notices cover starts and pre-start failures only.
- **Last run:** each task displays when it last ran and its outcome — `ran`, `skipped` (with reason), `stopped by the quota guard` (with reason), or `failed` (with error).

### Scheduled queued boards

- Any queued board (sprint, workbench, research, analysis, or brainstorm) can be scheduled to start once from its Queue row's `⋯` → **Schedule start…** dialog, which previews the exact launch details (kind, Deep/Theoretical, source board, whether it sends its result back, and exact text) alongside a local date and time (defaulting to now) and saves an appointment keyed by the queue file name. When the queue file has `send-back: true`, the dialog and Schedule card note whether it will send its result back to the resolved parent (with the same idle-round and catch-up hint for non-workbench parents), that no result will be sent if `from:` is missing, or that sending it back depends on resolving `from:` at launch.
- Unlike scheduled research, the chosen time is an **earliest start**: missed runs while agent-room is stopped or the computer is asleep still start later. Scheduled research keeps its exact-time behaviour and does not wait for queued boards.
- At or after its time, a scheduled queued board starts once:
  - no other scheduled board (research or queued) is running;
  - its launch details still match the approved snapshot;
  - the target board's providers (room defaults for a new board — discussion agents for discussion kinds, worker provider/model for a workbench — or the existing board's settings when resuming a pending board) are above the quota floor; and
  - their Test prompts pass.
  Otherwise it stays **Waiting** with the reason. Quota is checked before and after running Test prompts; stale-reading refreshes and retries after a failed Test prompt are rate-limited to once every 5 minutes.
- A scheduled launch reuses [Starting a queued board](#starting-a-queued-board) (keeping launch states, `.continued-from`, return-trip registration when the approved snapshot has `send-back: true` and `from:` resolves to one board, and deletion on acceptance), applies the same per-lap quota guard to discussion rounds, stays **Running** until the first round (or first worker task on a workbench) ends, records **Last run** with the created board reference, and posts the same Activity notices and Attention results (`scheduled-done`, `scheduled-failed`, `scheduled-skipped`).
- Changed launch details (including adding or removing `send-back: true`, or editing the queued board) mark the appointment **Needs re-approval** without sending; an earlier launch left in `sending` marks it **Needs review** and never resends. Saved appointments without a `sendBack` field count as `false`.
- **Schedule** lists each appointment as a card describing the scheduled run — **Scheduled run completed**, **Scheduled run failed: `<reason>`**, **Scheduled run stopped by the quota guard: `<reason>`**, or **Scheduled run skipped: `<reason>`** (never the board's later state) — alongside:
  - **See board's current state** when the run's board can be found across active, archived, or deferred boards (exiting Schedule, ensuring **Boards** is visible, and opening the board or its read-only Peek; otherwise showing the saved board reference as plain text); and
  - **Cancel** (or **Remove** once completed, stopped, failed, or skipped, which removes the entry and leaves any queued board in the Queue). Manual **Start** or **Drop** in the Queue also clears the appointment.

### Delegated follow-up scheduling

- **Agents may start boards**, beside the quota floor in **Schedule**, is a room setting saved across Restart and off by default. Change it from the room's own view. When it is on, a sprint, brainstorm, research, or analysis board with starts left and at least two enabled discussion agents can include one line `Schedule: discussions/queue/<file> at <now | YYYY-MM-DD HH:MM>` in its summary. The prompt shows the count and asks that the queued opening name a concrete deliverable. A workbench cannot book a start.
- A brainstorm, research, or analysis round runs one ordinary summary when everyone passes or the lap limit is reached, the switch is on, the board has a start left, at least two discussion agents are enabled, and a valid unscheduled queue file naming this board in `from:` appeared during the round. The check compares filenames at the start and end. Existing or edited files, files from another board, and boards already scheduled or starting do not trigger it. A failed turn or quota stop skips it. This applies to rounds opened by the User, a returned result, or a scheduled run. An opening round with its own delegated return summary uses just that summary, and sprints follow their usual rules. The agents may omit the `Schedule:` line and leave the queue file for later.
- At least two enabled agents must participate and agree. Agent-room books the queued board (including workbenches) through the [Scheduled queued boards](#scheduled-queued-boards) path, using the approval snapshot captured when the summary draft first introduced or changed the line. The queued file must name the source board in `from:`. The same Test prompts, quota floor, and one-at-a-time rules apply.
- When the approved queue file has `send-back: true`, a delegated discussion appointment stays **Running** through the opening summary. Research, analysis, and brainstorm boards run one summary after the opening round when it reaches completion or the lap limit, then send the final result. Sprints follow their usual automatic summary rules and send an early report. Restart recovers a saved summary or reports the interruption without rerunning the child. See [Sending results back](Boards.md#sending-results-back).
- With the same approved send-back, a delegated workbench sends its first worker task's early report when the task ends. The report includes the worker's reply, branch and commit, and any reported test results. Later instructions stay in the workbench, and the parent waits for a merge or Close result.
- Each discussion board has three starts. A board started by agents begins with zero, including a launch without `send-back`. An accepted discussion message from the User on that board resets its count to three. Commands, queued opening text, worker reports, and returned results leave the count as it was. Counts follow the board through Resume, Restart, archiving, and conversion.
- Booking and spending a start happen in the same write. Cancelling leaves the start spent, and replaying a booked summary cannot book again. The booking notice names the board and the number of starts left. The Schedule card and Queue row identify the originating board. An ignored line gets a notice explaining the reason, such as the switch being off, fewer than two agreeing agents, no starts left, an ineligible or changed queue file, or an active appointment for that file.
- Turning the switch off invalidates in-progress summaries for booking and removes agent-booked starts that have yet to begin, including during preflight Test prompts. Their queue files remain. Boards already running and starts the User booked continue. Appointments saved before the switch was introduced still load and can run.

### Test prompts and quota guard

- **Pre-run Test prompts:** before creating or resuming a board, a scheduled run sends the **Test prompt** once for each distinct provider and model among its active agents (the room's defaults for a new board; unset models use CLI default). An error or empty reply skips the run and names the provider, model, and reason in **Last run**. These prompts use quota, run in separate sessions, and stay out of Provider health.
- **Quota guard:** one **quota floor** in percent remaining (default `20%`) applies to all providers across both their 5-hour and weekly windows. After the Test prompts it checks the active agents' providers; missing or stale readings or quota below the floor skip the run before the board is created or resumed. Before each later lap it checks again, stopping the run and writing the reason in the board on failure. The same room quota floor also guards later auto dev cycles and automatic catch-up merges (without Test prompts; see [Auto dev](Worker.md#auto-dev)).
