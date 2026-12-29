# Boards

This file covers sprints, brainstorms, workbenches, research and analysis boards, saved files, checkpoints, room types, conversions, and Close. Domain maps: [Boards](../maps/Boards.md), [Checkpoints](../maps/Checkpoints.md).

## Sprints and saved files

The room root is the folder the agents work in (`--cwd`, or the directory you launched from). Opening a room creates no board records there.

Your first message asks Claude for a short title (using no tools or saved session; 30-second timeout, falling back to a date-and-time name on error or timeout; occupied names get `-2`, `-3`, …). Only after the title attempt does agent-room create the folder under `discussions/` and its transcript, then send the message to the discussion agents with their writing path. If folder or transcript creation fails, the message stays for you to resend and is not delivered to the agents.

```text
<root>/
  discussions/
    2026-11-02-a-topic/
      notes.md                 # written by agents when needed
      drawings/                # optional
      closing-statement.md     # written on Close, for the next session
      pending-instructions.md   # unsent worker instructions, when needed
      transcripts/
        session-2026-11-02-1014.md
    archive/                   # finished sprints, moved here whole
      2026-10-21-another-topic/
    deferred/                  # postponed sprints, moved here whole
```

- Worker turns and other log entries before the first discussion message remain in memory until that message creates the transcript; a worker-only session therefore has no saved transcript if the room ends before a discussion starts.
- Peeking at a closed board (or choosing **Peek files**) does not switch the active board; clicking an active row, **Continue**, **Resume**, or **Start fresh** does.
- Display-title editing is not available yet; see [remaining decisions](../../discussions/archive/2026-11-02-discussions-and-folders/discussions.md).
- `/pause`, `/reopen`, `/continue`, and `/autosummary` are no longer commands: they answer with a hint instead of reaching the agents.

### Archive, defer and delete

- Each local sprint row's **`⋯`** menu in **Boards** offers **Archive** and **Defer** (or `/move <folder-name> archive|deferred`), moving the whole board into `discussions/archive/` or `discussions/deferred/` (created when first needed, listed under **Archived · Deferred**). **Make active** (`/move archive/<folder-name> active`) moves it back while leaving it closed until Resume.
- Archive and Defer require a closed sprint (reason shown in a tooltip). New sprint names also skip names already taken in `archive/` and `deferred/`.
- Closed sprints and workbenches in `discussions/archive/` and `discussions/deferred/` offer **Delete** (two clicks, or `/delete archive/<folder-name>` / `/delete deferred/<folder-name>`), removing the folder, its checkpoint, and any finished rollback entry from this room (previous Git commits and copies already received by peers may still contain it). Active sprints offer no Delete.
- **Delete** refuses if:
  - a `worker/<name>` branch or worktree exists (make the board active to use **Merge and Close** or **Close and Discard** first);
  - a worker task or rollback is running or queued; or
  - any queued board in `discussions/queue/` still links to the board (including ambiguous `from:` references).

### Sessions

"Session" has two meanings:

- **Provider session:** one continuous conversation with an agent's or worker's CLI (Claude Code under `~/.claude/projects/`, Codex in its own folder, etc.; the provider may compact older turns). Agent-room stores only its ID in the board's checkpoint. Continue hands the same IDs back; Close drops them so Resume starts fresh from `closing-statement.md`; Start fresh also starts new sessions. Each sprint has its own agent sessions and worker session (in its own worktree; see [The worker's worktrees](Worker.md#the-workers-worktrees)). Separate sessions and worktrees isolate memories and uncommitted work, not files: every agent and worker can still read the whole root.
- **Board session:** the stretch recorded in one transcript (`transcripts/session-<date>-<time>.md`). Resume and Restart continue it; a fresh start (first message, Start fresh, or Resume without a checkpoint) begins a new one.

### Multiple open boards

- On the screen, a folder can have several boards (sprints and brainstorms) open at once, each with its own agent sessions, chat, auto dev, worker session, worktree, and queue (at most two worker tasks run at once in a folder). Switching boards while one waits for its worker sends the task's report back to its own board.
- Clicking an open row (or **Continue** in `⋯`) shows it as it is, even during a round, without restarting anything. An unstarted open board shows **Go to** in its menu. For row state labels, see [Row states and warnings](RoomPage.md#row-states-and-warnings).
- The **+🏃**, **+🔧**, **+📊**, **+🔬**, and **+💡** icons (or `/new`, `/workbench`, `/analysis`, `/research`, `/brainstorm`) open a new board beside the current one right away without waiting for an in-progress round or summary (reusing an unstarted board in place only when it is not busy). Continue, Resume, and Start fresh likewise open beside already-open boards.
- **Quit room** ends the room, and Restart brings back every open non-empty sprint and brainstorm from its checkpoint.
- Only closed non-workbench boards replicate; replication sends the closing statement (including any pending-work line) but never the worker branch or worktree.

### Closing a board

**Close** (in **Actions ▾**, each row's **`⋯`** menu, or `/close`) is labelled **Close with pending work** when the sprint's worker branch has unmerged commits or uncommitted edits, and also works on a paused sprint's row. For **Merge and Close** and **Close and Discard**, see [Merge and Close](Worker.md#merge-and-close).

- **Waiting for worker:** Close refuses new worker instructions and waits for queued and running tasks. While waiting, its row in **Boards** (in the active or archived/deferred list) and, when on screen, its header show **closing · waiting for worker** (offering **Cancel close** only during this phase), then **closing · writing statement**. Tasks queued behind an unresolved-edits hold can never start, so Close refuses at once and names them instead of waiting.
- **Already-merged cleanup:** if the worker worktree or branch is already merged (no commits outside the room's current branch) and clean (no tracked edits, no untracked files, no Git operation in progress), plain **Close** removes them automatically under the room-wide lock (`git worktree remove --force`, `git branch -d`, clearing the lane hold and saved worker session; treating all gitignored files including `.worker-notes/` and `node_modules/` as transient) and appends `Worker worktree and branch removed (already merged).` to `closing-statement.md`. If cleanup fails partway or another merge/discard holds the lock, Close still finishes and reports what was and wasn't removed.
- **Pushing merged work:** whenever a sprint or workbench (plain **Close** or **Close with pending work**) has recorded merged work whose commit is not yet on the remote tracking branch, Close pushes the room branch non-interactively (60-second limit, never force-pushing) to its configured upstream or `origin`, skipping the push if the commit is already upstream (for example, pushed by another board's Close) and clearing the record. If pushing fails, Close still finishes and reports plainly in the room notice and `closing-statement.md` (for sprints) that the branch still needs pushing and why.
- **Pending work:** **Close with pending work** leaves the worker branch and worktree intact (branch, commits, uncommitted, untracked, and ignored files) for later rework. Unresolved worker edits do not prevent Close (the queue hold stays intact for Resume).
- **Closing statement:** a one-off agent using the sprint's **Worker · provider & model** (neither discussion agents nor the worker's own session) reads the notes and transcripts and writes `closing-statement.md` pointing to `pending-instructions.md` (system messages name its provider and model on start and close; its format — non-empty, not `PASS`, naming `pending-instructions.md` — is checked and retried once in the same session, logging `Format check: …`; Close fails if the retry is still wrong, keeping the previous statement). When the branch has pending work, agent-room appends `Worker work pending on <node or host>: \`worker/<name>\`, N commits not in main, uncommitted edits: yes/no, worktree \`<path>\`.` to `closing-statement.md`. Agent-room then ends the sessions and marks the sprint closed.
- If Close fails or is cancelled, the sprint stays open or paused and can be retried.

### Terminal mode and per-sprint worker sessions

- In terminal mode, only one sprint is open at a time (its single input cannot switch sprints) and `/new` works between rounds, ending the current session (keeping its checkpoint) so your next message starts a new sprint.
- **Each sprint keeps its own worker session** (in terminal mode too). When a session ends via New sprint, Resume, Start fresh, or New brainstorm, running or queued worker tasks finish in that sprint's own worktree and worker session, reporting to its transcript, Worker-tab entries, and checkpoint (with a marker line in the Worker tab). The sprint you switch to gets its saved worker session (Resume; the same one if tasks are still running) or a fresh one (New sprint, Start fresh, or Resume from a closing statement or pending handoff). A brainstorm's worker session is never carried into a sprint, nor vice versa.
- In terminal mode, one room runs one worker task at a time, so a task sent after switching starts once the earlier sprint's task ends.
- After **Start fresh**, a task still running from the earlier session reports to that earlier session's transcript and the Worker tab without replacing the fresh session's worker in the checkpoint; its token usage is not counted in any sprint's totals.

### Brainstorms, workbenches and conversions

- **Brainstorms** (**+💡** or `/brainstorm`): use the same agents, turns, and `PASS` rules, with folders under `brainstorms/<date>-<title>/` (`transcripts/`, `drawings/`, `files/`). Names never collide across `discussions/` or `brainstorms/` (including `archive/` and `deferred/`). Checkpoints are saved under `brainstorms/<name>` with no worker part, so Resume (`/resume brainstorms/<name>`), Close, and Restart work as for sprints. Agents write nothing except drawings in `drawings/`, may read the project, and propose turning the brainstorm into a sprint when tangible output is needed. Brainstorms send no worker tasks (the Worker tab says "Turn this brainstorm into a sprint to send work." and refuses instructions), have no auto dev or automatic summary (manual **Summarize** works), use a 20-lap cap, and are not replicated. Typing in a room with no board still starts a sprint (in app rooms).
  - **Archive and defer (brainstorms):** a closed brainstorm's `⋯` menu offers **Archive** and **Defer** (`/move brainstorms/<name> archive|deferred`), moving the folder into `brainstorms/archive/` or `brainstorms/deferred/` while keeping its checkpoint under `brainstorms/<name>` (open brainstorms cannot be moved). In **Archived · Deferred**, clicking peeks read-only and `⋯` offers **Resume**, **Peek files**, **Peek chat & files**, **Make active** (`/move brainstorms/archive/<name> active`), the other of **Archive** / **Defer**, **Start fresh**, and **Delete** (make active first to convert). `/resume` and `/fresh` on `brainstorms/archive/<name>` or `brainstorms/deferred/<name>` make it active first; `/peek` peeks in place. **Delete** (`/delete brainstorms/<name>`, or in `archive/` / `deferred/`) removes both the folder and its checkpoint, and refuses an open brainstorm.
  - **Start fresh on a brainstorm** (`/fresh brainstorms/<name>`): starts new agent sessions briefed from its latest summary (marked when not agreed) or, with none, pointed at its `transcripts/` to read first.
- **Turn brainstorm into a sprint** (`⋯` or **Actions ▾**, two clicks; `/convert brainstorms/<name>`): moves `brainstorms/<name>/` to `discussions/<name>/` (never overwriting an existing folder) and moves its checkpoint. Agents keep their sessions and are told once in their next prompt of the new folder and sprint rules (immediately if open, at Resume if closed); the worker starts fresh at the first task.
- **Turn research board into a sprint** (`⋯` or **Actions ▾**, two clicks; `/convert discussions/<name>`): keeps the folder and documents, removes `.research`, ends the research sessions, and starts the same agents fresh under the sprint rulebooks pointed at the research notes, transcripts, and latest summary. Refused while a round or summary is running; recurring scheduled tasks linked to the board are turned off and reported. Archived or deferred research must be made active first.
- **Workbenches** (**+🔧**, **New workbench** in **Actions ▾**, or `/workbench`): for one small fix. The first message gets a title from Claude (or from attached filenames if files-only), creates `discussions/<date>-<title>/` with a `.workbench` marker, and goes straight to the worker as its first instruction (later messages also go straight to the worker; **📎 Attach** works on any instruction, saving into `files/` before queuing). Each instruction includes a short prompt asking the worker to keep changes and commits small, say what to check on screen, and say plainly if a request needs a sprint instead. Workbenches show only the **Worker** chat (no Discussion tab, discussion-members panel, Summarize, or Auto dev). **Close**, **Merge**, **Merge and Close** (or **Catch up with `<branch>`**), and **Close and Discard** keep all their existing checks and worktree/branch handling, skip only the closing-statement agent, and write no `closing-statement.md`. **Resume** on a closed workbench works without `closing-statement.md` and restores its worker conversation. Workbenches are never replicated.

### Checkpoints, Continue, Resume and Start fresh

- **Checkpoints:** after every round, `/summary`, and worker task, and when a session ends (Close, New sprint, Quit room, Restart), agent-room saves a local checkpoint under `~/.local/state/agent-room/paused/` (separated by root folder, not replicated): agent and worker provider session IDs, chat and unread-message positions, Worker-tab entries, provider/model choices, and usage totals (discussion state is as of the latest round). Close removes the saved provider IDs; the closed flag is persisted separately. Sprints from before this flag and open sprints left behind by a restart are treated as paused.
- **Continue / Resume** (row `⋯` menu, **Resume** in the peek banner, or `/resume <folder-name>`): works between rounds for any board not on screen. Clicking an active row switches directly; the menu reads **Continue** for open/paused sprints and **Resume** for closed sprints and closed brainstorms (open brainstorms show **Go to**):
  - **Open in another board:** shown as it is (during a round too, from its row).
  - **Paused with checkpoint:** continues with the same agent and worker sessions and chat.
  - **Closed:** clears the closed flag and starts new agent and worker sessions with `closing-statement.md` in each agent's first prompt (or a pending `handoff.md` if absent).
  - **Without a checkpoint:** requests no title; your next message starts a fresh session from its closing statement (or pending handoff) and notes in a new transcript.
  - **Archived or deferred** (`/resume archive/<folder-name>`): moved back to active first.
  - The tooltip names which case applies. On screen it opens beside open boards; in terminal mode the current session ends first without waiting for its worker tasks (saving its checkpoint, clearing the chat, and giving discussion agents fresh CLI sessions while the worker continues the resumed sprint's own session). An unusable checkpoint (invalid or missing provider session) is kept, the room stays as it was, and the error suggests **Start fresh**. Continuing requires the providers' original local session storage (failing without a silent fresh start if unresumable) and is subject to provider context compaction and changes to files, models, or rulebooks.
- **Start fresh** (row `⋯` menu, two clicks; `/fresh <folder-name>`): discards saved sessions and chat; starts new agent and worker sessions from `closing-statement.md` (or pending `handoff.md`) and notes, briefed with the checkpoint's latest summary (marked when not agreed; none without a checkpoint). Until the first round, a small checkpoint holds only that summary so an intervening Restart or Resume still briefs with it. Old conversations are not replayed.

### Interrupted worker tasks and recovery

- **Discussion rounds on Resume or Restart:** Quit room and Restart let an in-progress round finish first (or fail after 30 seconds) so it is saved in the checkpoint. After a crash, if the transcript grew after the checkpoint, Resume notes the line where the missing part starts and marks the transcript. Because an unchanged transcript does not prove nothing was lost, every restore also tells each agent (in its next prompt only) that it was restored from that checkpoint time and any later turns it remembers are not in the room's record. A Claude session whose first turn never completed gets a new ID.
- **Worker tasks on Resume or Restart:** the checkpoint records each worker task when queued and as soon as it starts (with its branch's starting commit). After Quit, Restart, or a crash, Resume reports each interrupted task in the Worker tab and as one agent-room message in the chat, stating what the worktree shows now: uncommitted edits (holding the queue as usual), commits made before the reply was lost, nothing left in the worktree, or "Result unknown: … Check the worktree" when it stopped before its starting commit was recorded.
- Queued tasks are reported as not started and are never re-sent. The next instruction from that board tells the worker once that its previous instruction was interrupted.
- A task from a board without a full checkpoint yet (after Start fresh, or Resume from a closing statement or pending handoff before the first message) is recorded in a small checkpoint so these recovery records survive; the discussion still starts from that statement or handoff. Tasks sent before a new board's first message (which names and creates it) remain unrecorded.

### Switching and opening rooms

- **Switch room…** (in the Room header menu) lists this server's rooms with their root folders, active boards, and open page counts (refreshed on click; rooms of other server processes are not listed). Each room appears under **Switch this tab to** (the room you leave keeps running) and **Open in new window**. The current room is disabled (`(current)`), and any room with a page already open on any device (provisional) is disabled (`(open in another window)`). Opening a room URL by hand or choosing the same room simultaneously in two windows is not blocked.
- **Open room in folder…** opens the macOS folder chooser (cancelling changes nothing), using saved agent defaults if present or the current room's choices:
  1. If the folder already has a room loaded on this server, it opens in a new window unless already open in another window (shown in a dialog).
  2. Otherwise, if `room.md` exists in the folder, it opens directly as an existing room in a new window with no confirmation, regardless of what its front matter contains, and never modifies the file.
  3. Otherwise, if `discussions/` or `brainstorms/` exists in the folder, a dialog notes that the folder already holds a room without `room.md` and offers **Cancel**, **Open without adding it** (writing nothing), or **Add room.md and open** (writing the `type: app` template without overwriting an existing file), opening it as an existing room.
  4. Otherwise (neither `room.md` nor boards), a dialog asks **Create a room in …?** with a **Data analysis room** checkbox (off by default). **Create room** always writes `room.md` (`type: data-analysis` when ticked, otherwise `type: app`, both with a short placeholder description and a `## Folders` section; there is no UI to change room type afterwards). Because **Create room** writes `room.md`, a folder with neither `room.md` nor boards opens from the page only through **Create room** and must be writable (any write error is reported and no room is opened); an existing `room.md` is never overwritten, and if one appears between the dialog and creation, the room opens with that file and is reported as existing. Opening a folder from the terminal (as well as Restart and Resume) still works without `room.md` and never writes it.
  Confirmation dialogs require a one-time token from the server's chooser so a page cannot name an arbitrary folder. Two rooms in the same Git repository would share worktrees, so the room opened later gets no worker (explained in its Worker tab).

### Room types (`room.md`)

A room's root folder may hold a `room.md` file with a YAML front-matter header and a free-text description of the room (including a `## Folders` section in the template written by **Create room** or **Add room.md and open**). `room.md` marks a folder as an existing room when opened from the page via **Open room in folder…**; opening from the terminal, Restart, and Resume still work without `room.md` and never write it. When `room.md` exists, every discussion agent (sprint, brainstorm, research, analysis) is told in its first prompt to read it as context about the room.

- **App room** (no `room.md`, or any `type` other than `data-analysis`): new work offers Sprints (**+🏃**, `/new`), Workbenches (**+🔧**, `/workbench`), Research (**+🔬**, `/research`), and Brainstorms (**+💡**, `/brainstorm`). It does not offer **+📊**, **New analysis**, or `/analysis` (any existing Analysis boards stay listed and can be reopened).
- **Data-analysis room** (`type: data-analysis` in `room.md` front matter): new work offers only Analysis (**+📊**, `/analysis`), Research (**+🔬**, `/research`), and Brainstorms (**+💡**, `/brainstorm`). Sprint and workbench creation controls are hidden and `/new` and `/workbench` are refused. Opening the room starts on a new Analysis board, so sending the first message starts one. Brainstorms and research boards offer **Turn into an analysis board** (`/convert <ref> analysis`) instead of **Turn into a sprint**. Existing sprints and workbenches stay listed and can still be reopened, peeked, closed, and archived.
- **Launch command** (optional, any room type): `previewCommand: <command>` in the front matter, on one line, such as `previewCommand: cd app && npm run dev -- --port 3000`. Matching outer quotes are removed. **Preview** shows it next to the app address with a **Copy** button, for you to run in a terminal; agent-room never runs it ([Preview and Focus mode](RoomPage.md#preview-and-focus-mode)). Edits show after the room page reloads.
