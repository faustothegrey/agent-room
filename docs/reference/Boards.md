# Boards

This file covers sprints, brainstorms, workbenches, research and analysis boards, saved files, checkpoints, room types, conversions, and Close. Domain maps: [Boards](../maps/Boards.md), [Checkpoints](../maps/Checkpoints.md).

## Sprints and saved files

The root is the folder the agents work in (`--cwd`, or the directory you launched from).
Opening a room creates no sprint records there.

Your first message asks Claude for a short title, using no tools or saved session.
Only after the title attempt does agent-room create the sprint folder (under `discussions/`) and transcript,
then send the message to the discussion agents with their writing path. Title generation has
30 seconds; an error or timeout uses a date-and-time folder name. Occupied names get `-2`,
`-3`, and so on. If folder or transcript creation fails, the message is shown for you to resend
and is not delivered to the agents.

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

**Archive and deferred.** Each local sprint row's **`⋯`** menu in **Boards** has **Archive** and **Defer**
actions (or `/move <folder-name> archive|deferred`), which move the whole sprint, documents and
transcripts, into `discussions/archive/` or `discussions/deferred/`; **Make active**
(`/move archive/<folder-name> active`) moves it back. `archive/` and `deferred/` are created when
first needed, and listed in the folded **Archived · Deferred** section of **Boards**.
Archive and Defer require a closed sprint, with the reason in a tooltip. Make active leaves it
closed until Resume. Closed sprints and workbenches in `discussions/archive/` and
`discussions/deferred/` also offer **Delete** in their **`⋯`** menu (two clicks, or
`/delete archive/<folder-name>` / `/delete deferred/<folder-name>`), removing the folder, its
checkpoint and any finished rollback entry from this room (previous Git commits and copies already
received by peers may still contain it); Delete refuses if a `worker/<name>` branch or worktree
exists (make the board active to use **Merge and Close** or **Close and Discard** first), if a
worker task or rollback is running or queued, or if any queued board in `discussions/queue/` still
links to the board (including ambiguous `from:` references). Active sprints offer no Delete. New sprint names also
skip names already taken in `archive/` and `deferred/`.

**Sessions.** The word has two meanings here. A **provider session** is one continuous
conversation with an agent's or the worker's CLI (Claude Code, Codex): what was said, read and
replied in it, as the provider keeps it (it may compact older turns). The provider stores it on
this machine (Claude Code under `~/.claude/projects/`, Codex in its own folder); agent-room keeps
only its ID, in the sprint's checkpoint (below). Continue on a paused sprint hands the same
IDs back, so the conversation continues with its memory. Close drops the IDs; Resume then starts
new sessions from the closing statement. Start fresh also starts new sessions. Each sprint has its own agent sessions
and its own worker session, which works in that sprint's own worktree (see
[The worker's worktrees](Worker.md#the-workers-worktrees)). Separate sessions and worktrees keep memories
and uncommitted work apart, not files: every agent and worker can still read the whole root. A
**sprint session** is the stretch of a sprint recorded in one transcript
(`transcripts/session-<date>-<time>.md`): Resume and Restart continue it; a fresh start (the first
message, Start fresh, or Resume without a checkpoint) begins a new one.

**Several open sprints** (on the screen). A folder can have
several sprints open at once, each with its own agents' sessions, chat and auto dev, and its
own worker session, worktree and queue (below): their worker tasks run at the same time, at most
two at once. You can switch sprint while one waits for its worker task: the window shows one
sprint, the one what you type goes to, and the task's report still goes back to its own. One window shows one of them; **Boards** highlights the one on screen and shows each row's state (`ongoing`, `closed`, `not started`, `waiting for input`, `ready for auto dev`, `work ready`, `finished`, or `idle`). Clicking an open row (or choosing **Continue** in its **`⋯`** menu) shows an open one as
it is, during a round too: its agents carry on, nothing is restarted. An open sprint that hasn't started (no message
yet) shows **Go to** in its menu instead, which only shows it. The **+🏃**, **+🔧**, **+📊**, **+🔬** and **+💡** icons (in their section headers in **Boards**, or `/new`, `/workbench`, `/analysis`, `/research` and `/brainstorm`) run right away without waiting for a round or summary in progress on the board on screen: they open the new board beside it while the old board's round and summary finish on their own (reusing an unstarted board in place only when it is not busy). Continue, Resume
and Start fresh open any other sprint or brainstorm beside the open ones; several brainstorms
can be open at once. **Close** (in **Actions ▾** and each row's **`⋯`** menu in **Boards**, or `/close`) is labelled **Close with pending work** when the sprint's worker branch has commits not in main or uncommitted edits, and also works on a paused
sprint's row. When the sprint has a worker worktree or branch that is already merged (no commits outside the room's current branch) and clean (no tracked edits, no untracked files and no Git operation in progress), plain **Close** cleans up the worktree and branch automatically under the room-wide lock (`git worktree remove --force`, `git branch -d`, clearing the lane's hold and saved worker session) and appends `Worker worktree and branch removed (already merged).` to `closing-statement.md`. This cleanup treats every gitignored file in a merged worker worktree (including `.worker-notes/` and `node_modules/`) as transient and removes it with the worktree. If cleanup fails partway or another merge/discard holds the lock, the sprint still closes and reports what was and wasn't removed in the room and in the closing statement. Whenever a board (sprint or workbench, whether plain **Close** or **Close with pending work**) has recorded merged work whose commit is not yet on the remote tracking branch, Close pushes the room branch non-interactively (with a 60-second time limit, never force-pushing) to its configured upstream or `origin`, skipping the push if the recorded commit is already upstream (for example, pushed by another board's Close) and clearing the record. If the push fails, Close still closes and reports plainly in the room notice and in `closing-statement.md` (for sprints) that the room branch still needs pushing and why. Otherwise, **Close with pending work** keeps the worker branch and worktree exactly as they are (branch, commits, uncommitted, untracked and ignored files) for rework later. It refuses new worker instructions and waits for its queued and running tasks;
while Close runs, its row in **Boards** (in the active or archived/deferred list) and, when it is on screen, its header status show **closing · waiting for worker** while waiting for worker tasks (with **Cancel close** offered only during this waiting phase), then **closing · writing statement** until Close ends. Tasks queued behind an unresolved-edits hold can never start, so Close refuses at once and names them instead of waiting. A one-off
agent with the provider and model set in that sprint's **Worker · provider & model** panel
(not the discussion agents, nor the worker's own session) then reads the sprint's notes and
transcripts and writes a closing statement pointing to `pending-instructions.md` (the system messages name its provider and model, when it starts and when the sprint is closed; its format — non-empty, not `PASS`, and naming `pending-instructions.md` — is checked and retried once in the same session if needed, logging `Format check: …`, and Close fails if the retry is still wrong, keeping the previous statement); when the branch has pending work, agent-room appends `Worker work pending on <node or host>: \`worker/<name>\`, N commits not in main, uncommitted edits: yes/no, worktree \`<path>\`.` to `closing-statement.md`. agent-room writes the one
current `closing-statement.md`, ends the sessions and marks the sprint closed. Unresolved worker
edits do not prevent Close: the worktree's queue hold stays as it is, and resuming the sprint later finds the edits still there. (For **Merge and Close** and **Close and Discard**, see [Merge and Close](Worker.md#merge-and-close).) If Close fails or is cancelled, the sprint stays open or paused and
can be retried. **Quit room** ends the room, and Restart brings back every open sprint and
brainstorm from its checkpoint (not empty ones). Only closed sprints replicate; replication sends the closing statement (including any pending-work line) but never the worker branch or worktree. Each sprint keeps its own worker settings and
session. In the terminal one sprint is open at
a time, as described next: its one input can't switch between sprints.

**New sprint** in the terminal (`/new`) works between rounds. It ends this
room's session the way Resume does (below; its checkpoint is kept). Nothing is created yet: your
next message gets a title and creates the new sprint's folder, as in a fresh room.

**Each sprint keeps its own worker session**, in the terminal too. When a sprint's session
ends here (New sprint, Resume, Start fresh, New brainstorm), nothing waits for its worker:
its tasks still running or queued finish in that sprint's own worktree and worker session, their
reports go to its transcript, Worker-tab entries and checkpoint, and the Worker tab gets a marker
line. The sprint you switch to gets its own worker session: the one its checkpoint saved
(Resume; the very same one if its tasks are still running), or a fresh one (New sprint, Start
fresh, or a Resume from a closing statement or pending handoff). A brainstorm's worker session is never carried into a sprint,
nor a sprint's into a brainstorm. In the terminal one room still runs one worker task at a
time, so a task you send after switching starts when the earlier sprint's task has ended. Close
instead waits for the sprint's own queued and running tasks before ending its worker session.
After Start fresh, a task still running from the earlier session reports to that session's
transcript (in the same folder) and the Worker tab, not to the fresh session; it doesn't replace
the fresh session's worker in the checkpoint. Its token usage isn't counted in any sprint's
totals.

**+💡** (in the Brainstorms header of **Boards**, or `/brainstorm`) starts a conversation with
the same agents, turns and `PASS` rules. Its first message gets a title from Claude and a folder,
as a sprint's does, but under `brainstorms/` at the root: `brainstorms/<date>-<title>/`, holding
`transcripts/`, `drawings/` if the agents draw, and `files/` if you attach files. A name is never one already taken in
`discussions/` (`archive/` and `deferred/` included) or in `brainstorms/archive/` and `brainstorms/deferred/`, nor a sprint's one taken in `brainstorms/` (`archive/` and `deferred/` included).
It saves checkpoints like a sprint (below), under the key `brainstorms/<name>` in every section and with no worker
part, so Resume (`/resume brainstorms/<name>`), Close and Restart work as for sprints. The agents
are told it is a brainstorm: they write nothing except drawings in its `drawings/`, may read the
project, and propose turning it into a sprint when something else tangible is wanted. A
brainstorm sends no work: while one is shown, the Worker tab says "Turn this brainstorm into a
sprint to send work." and refuses instructions; there is no auto dev or automatic
summary (manual **Summarize** works), and the lap cap is 20. Brainstorms are not replicated to
peers. Typing in a room with no board still starts a sprint.

**Archive and defer (brainstorms).** A closed brainstorm's **`⋯`** menu in **Boards** offers **Archive**
and **Defer** (or `/move brainstorms/<name> archive|deferred`), moving the whole folder into
`brainstorms/archive/` or `brainstorms/deferred/` (created when first needed) while keeping its
checkpoint under `brainstorms/<name>`; open brainstorms cannot be moved. Archived and deferred
brainstorms are listed in the folded **Archived · Deferred** section (labelled `archived brainstorm`
or `deferred brainstorm`); clicking one peeks read-only (chat and files), and its **`⋯`** menu offers
**Resume**, **Peek files**, **Peek chat & files**, **Make active** (`/move brainstorms/archive/<name> active`),
the other of **Archive** / **Defer**, **Start fresh**, and **Delete** (make it active first before
**Turn into a sprint**). `/resume` and `/fresh` on `brainstorms/archive/<name>` or
`brainstorms/deferred/<name>` make it active first; `/peek` peeks in place; `/delete` removes the
folder and checkpoint.

**Turn into a sprint** (in an active brainstorm row's **`⋯`** menu in **Boards** or in **Actions ▾**, two clicks; `/convert
brainstorms/<name>`) moves `brainstorms/<name>/` to `discussions/<name>/`, never over an existing
folder (checked as it moves: then nothing moves), and its checkpoint to the sprint's key. The
agents keep their sessions: each is told once, in its next prompt, the new folder and that the
sprint rules apply from then on (an open one carries on at once; a closed one, at its Resume).
The worker starts fresh at the sprint's first task. **Start fresh** on a brainstorm (`/fresh
brainstorms/<name>`) starts new agent sessions briefed from its latest summary (marked when it
wasn't agreed) or, with none, pointed at its `transcripts/` to read first, as the source that a
summary may leave details out of. **Delete** (`/delete brainstorms/<name>`, or in `archive/` / `deferred/`) refuses an open brainstorm.

**Turn a research board into a sprint** (its active Boards row’s **`⋯`** menu or **Actions ▾**, two clicks; `/convert discussions/<name>`) keeps the folder and its documents, removes `.research`, and ends the research sessions. The same agents start fresh under the sprint rulebooks, pointed to the research notes, transcripts and latest summary. It is refused while a round or summary is running. Recurring scheduled tasks linked to the board are turned off and reported. Archived or deferred research must be made active first.

**New workbench** (**+🔧** in the Sprints header of **Boards**, **New workbench** in **Actions ▾**, or `/workbench`) opens a workbench for one small fix. Its first message gets a title from Claude, creates `discussions/<date>-<title>/` with a `.workbench` marker file inside it (so closed, archived and deferred workbenches stay recognised, and show 🔧 in **Boards**), and goes straight to the worker as its first instruction, never as a discussion round. Later messages go straight to the worker. Use **📎 Attach** on any instruction, including the first. The files are saved in the workbench’s `files/` folder before the instruction is queued. If the first message contains only files, their names supply the title prompt. Each workbench instruction includes a short prompt paragraph asking the worker to keep the change and its commits small, say what to check on screen, and say plainly when a request is big enough to need a sprint instead. A workbench shows only the **Worker** chat (no **Discussion** tab, discussion-members panel, **Summarize**, or Auto dev). **Close**, **Merge**, **Merge and Close** (or **Catch up with `<branch>`**), and **Close and Discard** keep all their existing checks and worktree/branch handling, skip only the closing-statement agent, and write no `closing-statement.md`. **Resume** on a closed workbench works without `closing-statement.md` and restores its worker conversation. Workbenches are never replicated to peers.

**Every sprint saves itself.** After every round (with or without its summary), every
`/summary` and every worker task, and when its session ends (Close, New sprint, Quit room,
Restart), agent-room saves the sprint's checkpoint on this machine: the provider session IDs
of its agents and its worker, its chat and unread-message positions, its own entries in the Worker
tab, its provider/model choices and usage totals. The discussion part is as of the end of its
latest round. Checkpoints are private local files under `~/.local/state/agent-room/paused/`,
separated by root folder; they are not replicated to peers. Close removes the saved provider IDs;
the closed flag is persisted separately. Sprints from before this flag, and open sprints
left behind by a restart, are paused. **Boards** rows show `ongoing`, `closed`, `not started`,
`waiting for input`, `ready for auto dev`, `work ready` (in memory only; `idle` after a restart), `finished` (survives restarts when the last agreed summary is `Outcome: FINISH` and the work is merged), or `idle`, as appropriate; archived and deferred rows also show `closed` when applicable.

**Continue** / **Resume** (in a board row's **`⋯`** menu in **Boards**, or **Resume** in the peek banner, or `/resume <folder-name>`), for
any sprint not on screen, works between rounds. Clicking an active row switches directly; the menu action reads **Continue** for open or paused sprints and **Resume** for closed sprints (and closed brainstorms; open brainstorms show **Go to**):
- open in another board of this folder: it is only shown, as it is (during a round too, from its row);
- paused with a checkpoint: it continues there, with the same agent and worker sessions and its chat;
- closed: it clears the closed flag and starts new agent and worker sessions, with the closing
  statement in each agent's first prompt; if it is absent, a pending `handoff.md` is used instead;
- without one: no title is requested and your next message starts a fresh session from its
  closing statement or pending handoff and notes, in a new session transcript;
- an archived or deferred one (`/resume archive/<folder-name>`) is first moved back to the active
  sprints.

The button's tooltip says which case applies. On the screen it opens beside the open boards;
in the terminal the session in use ends first, without waiting for its worker tasks (see above; its
checkpoint is saved; the chat clears, and the discussion agents get fresh CLI sessions; the worker
continues the resumed sprint's own session). A checkpoint that can't be used (invalid,
or a provider session missing) is kept, the room stays as it was, and the error suggests Start
fresh. Continuing a paused sprint needs the providers' original local session
storage; if a provider cannot resume its session, its turn fails without a silent fresh start.
This is native session continuation, subject to provider context compaction and changes to files,
models or rulebooks.

**What a Resume or Restart reports.** Quit room and Restart let the round in progress end first (or
fail, after 30 seconds), so it is in the checkpoint. After a crash, a round may have been cut off:
when the transcript file grew after the checkpoint, Resume says so, with the line where the part
missing from the restored chat starts, and marks the transcript. An unchanged transcript doesn't
prove nothing was lost (a provider may have recorded part of a turn that was never logged), so every
restore also tells each agent, in its next prompt only, that it was restored from the checkpoint of
that time and that any turns it remembers after that are not in the room's record. A Claude session
whose first turn never completed gets a new ID.

The checkpoint also records each worker task: when it is queued, and as soon as it starts (then
with its branch's commit at that moment). After Quit, Restart or a crash, Resume reports in the
Worker tab and, as one agent-room message, in the chat, each task that was interrupted, with what
the worktree shows now: uncommitted edits (the queue holds as usual), commits made before the reply
was lost, nothing left in the worktree, or "Result unknown: … Check the worktree" when it stopped
before its starting commit was recorded. A task still queued is reported as not started; nothing is
re-sent. The next instruction from that discussion tells the worker, once, that its previous
instruction was interrupted. A task from a discussion that has no full checkpoint yet (after Start
fresh, or a Resume from its closing statement or pending handoff, before the first message) is recorded in a small checkpoint
that holds these records; the discussion still starts from that statement or handoff. What remains
unrecorded: tasks sent before a new discussion's first message, which names and creates it (a
brainstorm sends none).

**Start fresh** (in a row's **`⋯`** menu; two clicks; `/fresh
<folder-name>`) discards the saved sessions and chat: new agent and worker sessions start from the
closing statement (or pending handoff if there is no statement) and notes, briefed with the checkpoint's latest summary, marked when it wasn't agreed (none
without a checkpoint). Until the fresh session's first round, a small checkpoint holds only that
summary, so a Restart or Resume in between still briefs with it. Old conversations are not replayed.

`/pause`, `/reopen`, `/continue` and `/autosummary` are no longer commands: they answer with a
hint instead of reaching the agents.


Peeking at a closed board (or choosing **Peek files**) does not switch the one in use; clicking an active row, **Continue**, **Resume**, or **Start fresh** does. Display-title
editing is not available yet; see [remaining decisions](../../discussions/2026-11-02-discussions-and-folders/discussions.md).

Worker turns and other log entries before the first discussion message remain in memory until
that message creates the transcript. A worker-only session therefore has no saved transcript
if the room ends before a discussion starts.

**Switch room…** lists this server's rooms, showing their root folders, active discussions and
how many room pages are open on each. Each room appears twice:
under **Switch this tab to**, which opens it in the current tab (the room you leave keeps running
with its conversation intact), and under **Open in new window**, which opens it in a new browser
window and leaves this one on its own room, so several rooms can be worked on side by side.
The current room is disabled and marked "(current)"; any other room with a page already open is
disabled and marked "(open in another window)", so the chooser doesn't open a room twice. Pages
on any device count (provisional). Opening a room's URL by hand, or two windows choosing the same
room at once, is still possible, and nothing checks when a page connects. The list refreshes each
time you click the button. Rooms of other agent-room processes (another port, another machine) are
not listed.

**Open room in folder…** opens the Mac folder chooser. If the folder already has a room on this
server, that room opens in a new browser window, unless a page already shows it: then a dialog
says it is already open in another window, and no window opens. If it has none, a dialog asks
**Create a room in …?**, with a **Data analysis room** checkbox (off by default): **Create room**
adds the room to this server and opens it in a new window (writing `room.md` with
`type: data-analysis` and a short placeholder description when the checkbox is ticked and the folder
does not already have a `room.md`), **Cancel** creates nothing. There is no control to change a
room's type afterwards. The new room uses saved agent defaults if present, otherwise the current
room's choices. Create room can only create the room for the folder the server's own chooser just
returned (a one-time token), so a page can't name a folder. Two rooms in the same Git repository would
share the worker's worktrees: the room opened later there gets no worker, and its Worker tab says why.
Cancelling the chooser leaves everything as it was.

### Room types (`room.md`)

A room's root folder may hold a `room.md` file with a YAML front-matter header and a free-text
description of the room. When `room.md` exists, every discussion agent (sprint, brainstorm, research,
analysis) is told in its first prompt to read it as context about the room.

- **App room** (no `room.md`, or any `type` other than `data-analysis`): new work offers Sprints
  (**+🏃**, `/new`), Workbenches (**+🔧**, `/workbench`), Research (**+🔬**, `/research`), and
  Brainstorms (**+💡**, `/brainstorm`). It does not offer **+📊**, **New analysis**, or `/analysis`
  (any existing Analysis boards stay listed and can be reopened).
- **Data-analysis room** (`type: data-analysis` in `room.md` front matter): new work offers only
  Analysis (**+📊**, `/analysis`), Research (**+🔬**, `/research`), and Brainstorms (**+💡**,
  `/brainstorm`). Sprint and workbench creation controls are hidden and `/new` and `/workbench` are
  refused. Opening the room starts on a new Analysis board, so sending the first message starts one.
  Brainstorms and research boards offer **Turn into an analysis board** (`/convert <ref> analysis`)
  instead of **Turn into a sprint**. Existing sprints and workbenches stay listed and can still be
  reopened, peeked, closed, and archived.
