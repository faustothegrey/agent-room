# Room page

This file covers the browser room page layout (header, tabs, Boards list, Side pane, documents, pointing, Focus mode, Office, Attention API) and the Chrome attention badge. Domain map: [RoomPage](../maps/RoomPage.md).

## Page URLs and bookmarks

The React page is served at `__room` in each room; `__next` redirects there, and its assets use room-relative `__next/` addresses. Root `/`, `/__room`, and `/__next` (keeping `/__next`'s query string) redirect to the primary room's `/__room` if it is open (preferring its base context when several boards are open in that folder), otherwise to the first room's `/__room`; room-specific `__next` bookmarks redirect to that room's `/__room`.

## The header

The header has three zones:

- **Room (blue):** **`<folder name> ▾`** (the last part of the room's root path), whose menu holds **Switch room…**, **Open room in folder…**, **Make primary room** (or **Primary room ✓** when already primary; hidden on read-only pages), **Peers…**, and **Quit room**. Hover or focus the room name for the full **root folder** and, when replication is on, its replication line. Under the room name is the server machine's short name (hostname up to the first dot, or LAN IPv4 address; long names are cut with `…`), kept while the server is down, an amber `⚠` to its right when a replication peer is unreachable (hover for how many; hidden while the server is down; click to open **Peers…**), and the **Voice** announcements switch (`🔇 Voice` / `🔊 Voice`).
- **Activity (green, always shown above 600px; hidden when empty at 600px or less):** system messages on the left (latest two lines, errors in red, full text on hover, kept across board switches), and on the right every open sprint whose worker is working, one per line as `<title> · Worker is working` (the shown sprint included). A live discussion, summary, or closing-statement agent failure stays pinned above the system messages until dismissed; newer failures replace it and count earlier undismissed failures. Reloading clears the pinned line.
- **Monitoring (amber):** the monitor panel with subscription usage gauges (stacked in rows at 600px wide or less) and per-provider health warnings (see [Usage and quota](Providers.md#usage-and-quota) and [Provider health and monitoring](Providers.md#provider-health-and-monitoring)).

Additional header behaviour:

- **Collapsible header:** a `▴`/`▾` button at the right end of the discussion header collapses and expands the whole header on all widths (including while peeking or with a service open). The choice is remembered per browser; with nothing saved, it starts collapsed at 600px wide or less and expanded above that. While collapsed, the header stays mounted so voice announcements, the Server menu in the left bar, and the room/peers dialogs keep working, and the busy bar stays visible at the top of the page. While collapsed, the button turns into an amber `⚠` (with the reason in its tooltip and accessible name) when the header holds a pinned agent failure, an error system message that arrived since the header was last open, a provider health warning, or an unreachable peer; clicking it expands the header. The page uses `100dvh` (with `100vh` fallback) and `interactive-widget=resizes-content` so it fits the visible screen on mobile browsers.
- **Busy bar:** a thin bar on the header's bottom edge (or at the top of the page while the header is collapsed) moves while an action you started on screen is in progress (a page request, or a command such as Resume, Close, Summarize, or Reload waiting or running for more than 0.3 seconds). It turns red for 1.5 seconds on failure. It is not shown for agents thinking or the worker working.
- **Version snapshot:** the server version is the checkout's commit and start time, such as `4cb41bd · started 12:28` (with `+` for uncommitted changes outside `discussions/`). After a Reload it adds `· reloaded 12:41 (commit)`, again with `+` if needed. Both are snapshots taken then, never read live; hover for full dates and the checkout's folder.
- **Voice announcements:** opt-in spoken board checkpoints (off by default, remembered in that browser, synced across tabs). When on, the room tab you last brought to the front announces live server checkpoint events for every open board of that room: worker started (when a task starts running, not when queued), worker finished (not when stopped with **Stop now**), worker failed (combined with the pause sentence when a failure pauses auto dev), auto dev paused, sprint finished (when an agreed `FINISH` board is merged and reaches `finished`), and entering the Boards list's `waiting for input` or `ready for auto dev` states (once on entering the state; a round ending in neither state stays silent, and worker-failure / auto-dev-pause announcements speak alone). Each board's language (English or Italian) follows the User's latest substantive message on that board (short replies such as "OK" or "yep", slash commands, and agent or worker messages keep the last clear language; defaults to English). On macOS, the owning tab requests a short WAV clip from `POST __voice` synthesized with `say` using the best installed Premium or Enhanced voice for that language (each clip is deleted after it is served); if `say`, the voice, or audio playback is unavailable, it falls back to browser `speechSynthesis` with `lang` set to `en` or `it`. Worker checkpoints stay bound to the task's own board (using that board's latest clear language while it is open, or the task's captured language once it is no longer open). Switching to another app preserves ownership on the last active room tab; a visible tab in an unfocused window does not claim ownership merely by becoming visible or reloading; switching to another room's tab hands over; and two tabs of the same room coordinate in the browser so only the owning tab requests and plays each checkpoint once. Turning announcements off or losing ownership stops active and queued audio immediately and invalidates in-flight clip requests so late responses never play or trigger fallback; loading or reloading a tab never replays earlier checkpoints.
- **Menus:** only one header, Actions, or row menu is open at a time. Agent settings live inside their tabs.

## Board layout and panes

### Discussion header

The discussion header spans both the Discussion/Worker pane and the Side pane (side by side or stacked), above their tab bars:

- To the right of **Actions ▾**, it shows the board's title prefixed with its type icon (🏃 sprint, 🔧 workbench, 📊 analysis, 🔬 research, 💡 brainstorm, 🪑 The Porch; hover for the type; **New sprint**, **New workbench**, **New analysis board**, **New research board**, or **New brainstorm** before its first message), its tab status (who is thinking, your turn — replaced on the Discussion tab by the board's row state when its primary state is `finished`, `work ready`, `ready for auto dev`, or `waiting for input`, with any merge-blocked or waiting reason on hover, while other states such as `idle · no changes` keep `your turn` and the Worker tab keeps its own status — closing phase, peeking/read-only, or worker working/idle), and any active **auto dev** status (running cycle and phase, paused with reason, or a 10-second `Auto dev finished` notice on a live transition to `finished` that hides `your turn` and the board state on the Discussion tab and ends early on board switch, `reset`, `thinking`, or leaving `finished`; loading, reconnecting, or switching to an already finished board shows the board state straight away). At the far right end sits the `▴`/`▾` (or amber `⚠` when collapsed with a warning) button to collapse and expand the top header.
- At 600px wide or less (outside Focus mode), the room page uses a single-pane phone layout below the title row (which stays visible above every pane, showing a one-line title with a single-line status + auto dev label underneath, both cut with `…` when long; **Continued from** / **Source unavailable** and any **Trail** move into **Actions ▾**, which also appears during Peek when the peeked board has a trail):
  - Starts on the conversation with the Side pane and Boards closed; **◫ Side pane** (and file links, `[[…]]` references, or **Show** buttons) opens the Side pane full width, and **`✕`** returns to the conversation.
  - A **`☰`** button at the left of the title row (carrying the server status dot) opens the Control bar entries (**Server**, **Boards**, **Providers**, **Instructions**, **Schedule**, **My notes**, **Terminal**, **Office**) as a full-width list; choosing **Boards** or a service opens it full width, and choosing a board or closing Boards/the service returns to the conversation (tapping **`☰`** again closes the menu).
  - Switching panes keeps the conversation's draft and exact scroll position on both **Discussion** and **Worker**, without overwriting saved desktop pane sizes or open/closed choices; widening past 600px restores the desktop layout and keeps the draft.
  - The composer places **📎** (where Attach exists: Discussion, and Worker on workbenches), the message field, the hold-to-talk **🎤** button (when supported), and a **Send** button (matching Enter's action and disabled states; Enter still works) on one row, with attachment chips and extra controls wrapping above.
- On boards started from the queue with a `from:` source (discussion boards and workbenches alike; hidden while peeking or viewing a peer), it shows a **Continued from `<title>`** link (opening or switching to the Porch for a board from it; otherwise switching if open, continuing a paused active board with no open page, or peeking read-only for closed, archived, or deferred sources) or muted **Source unavailable** text (with the original `from:` path on hover) when the source is missing, unverified, or ambiguous.
- On a board (live or peeked, closed, archived, or deferred) with a breadcrumb trail, a compact **`Trail: …`** control sits beside the title (for example `Trail: 2 earlier · ⚠ changed by 1 later`; moved into **Actions ▾** on phones, including during Peek). It opens a list of earlier and later boards with title, verb, and reason (plain text), placing `changes` from later boards first and marked with `⚠`. Clicking an available entry opens that board the same way **Continued from** does (switch, continue, or peek); unavailable links are muted with the original path on hover. The control is hidden when there is no trail or when a live board's only trail entry is the generic source already shown as **Continued from** (in Peek, where **Continued from** is hidden, that source appears in the trail). Trail lookups are cached per room and refreshed when a board closes, moves, is deleted, or starts from the queue with a source link (keeping any visible Peek trail fresh too).
- A new board waiting for its first message has a blue header and a **New · waiting for first message** pill (**New · waiting for first instruction** on a workbench). New sprints, brainstorms, analysis boards, and research boards also explain in the empty chat and composer that the first message starts and names the board; the Porch instead invites you to say what's on your mind.
- **Actions ▾** groups the current board’s actions above a divider. It holds **Summarize**, **[New conversation](Boards.md#new-conversation)** (on the Porch, in place of Summarize), **Turn into a sprint** (for a brainstorm or research board), **Turn into research** (for a brainstorm), **Close** (**Close with pending work** when the worker branch has unmerged commits or uncommitted edits; **Close brainstorm** for a brainstorm), **Merge** and **Merge and Close** (or **Catch up with `<branch>`** when the branch has commits not in the room's current branch), and **Close and Discard** (when discarding would lose commits not in the room's current branch, tracked edits, or untracked files). Below the divider, **New sprint**, **New workbench**, **New analysis**, **New research**, and **New brainstorm** appear in that order where the room allows them and the board accepts input. If creating a board would end the current session and clear its chat, click the action again to confirm. On phones, **Continued from**, **Trail**, and **Waiting for** appear below the actions when available. Dividers appear only between visible groups.

### Discussion and Worker tabs

- The **Discussion / Worker tab bar** switches between **Discussion** and **Worker**, with **◫ Side pane** on the right when the side pane is closed.
- On a workbench, only the **Worker** chat is shown (no **Discussion** tab, discussion-members panel, **Summarize**, or Auto dev). On a research or analysis board, only the **Discussion** tab is shown (no **Worker** tab or Auto dev).
- For discussion turn order, `@name`, passes, and lap caps, see [Turns and passes](Conversation.md#turns-and-passes).
- Both chats follow new messages while scrolled to the bottom and offer a scroll-to-end button otherwise; the Worker chat keeps its place when switching tabs.
- The room page and its document viewer use a dark theme regardless of the system theme.

### Attachments (**📎 Attach**)

- **📎 Attach** (under the Discussion message box in sprints, brainstorms, analysis boards, and research boards, and under the Worker message box in workbenches) adds files of any type via the file picker to your next message, including the first. Each file waits there, removable with `✕`. Attaching alone never starts a turn.
- You can send files alone; for a first message with only files, the title is based on their names.
- Sending saves files into the board's `files/` folder (created if missing; taken names become `name-2.ext`, `name-3.ext`, …, never overwritten) and appends their paths (e.g. `Attached: files/sketch.png`) for the agents and transcript, or for the worker and Worker chat on a workbench.
- Limits: at most 25 MB per file and 250 MB together per message. Upload and validation errors leave the text and attachments in the box. If the board folder or transcript can't be created after upload, the room discards the uploaded copies and names them in the retry note (the workbench composer also keeps its draft and attachments for retry).
- In Discussion, messages beginning with `/` cannot carry attachments. Workbench instructions can start with a path such as `/api/x` and include attachments.

### Voice input (hold to talk)

- A hold-to-talk button sits beside both the Discussion and Worker message boxes in desktop and phone layouts. It is hidden when `navigator.mediaDevices` or `MediaRecorder` is unavailable (such as over plain HTTP from another device on the LAN) and disabled whenever its message box is disabled.
- Press and hold (with pointer capture, or Space/Enter when focused; key repeat is ignored) to record with `getUserMedia` + `MediaRecorder`, and release to stop and transcribe via `POST /__transcribe` (raw `audio/webm`, `audio/ogg`, or `audio/mp4` up to 10 MB, one transcription at a time through the sibling `LocalTTS` project).
- While requesting microphone permission and waiting for `MediaRecorder`'s `start` event, the button shows a distinct **Starting…** state (and compact `◌` indicator); it switches to **Recording…** and starts the 300 ms minimum-hold clock only once recording actually starts. Releasing, pressing `Esc`, blurring, or cancelling during **Starting…** (including before permission is granted or before `start` fires) discards the hold and stops the microphone.
- Presses shorter than 300 ms after recording starts, pointer cancel, unexpected pointer-capture loss, window blur, button blur during a keyboard hold, or `Esc` while recording discard the clip; after a normal release, blur and capture loss have no effect (and button blur does not affect pointer holds). Recordings stop automatically at 2 minutes and transcribe. Microphone tracks are always stopped afterwards, including on unmount.
- The button shows distinct starting, recording, and transcribing states and briefly reports errors (permission denied, no speech — including empty output or bracketed markers such as `[BLANK_AUDIO]` — or the server's reason).
- Transcribed text is inserted into the box's latest draft at its current cursor with natural spacing, keeping existing, selected, and newly typed text, and never sends automatically. If you sent a typed message while transcribing — including the first message of a new discussion board or first instruction of a new workbench that names the board in place — the text is still inserted into that same box's new draft; if you switched to a different board, it is discarded.

## Control bar and Services panel

The far-left vertical **Control bar** (below the header, beside the **Services panel** and board area) holds **Server**, **Boards**, and six services: **Providers**, **Instructions** (the prompt catalog), **Schedule**, **My notes**, **Office**, and on local pages (`127.0.0.1` or `localhost`) **Terminal**.

- Clicking a service opens it in the **Services panel** (one at a time, taking half the window right next to the Control bar), pushing the board area to the right half where it stays usable (**Explorer**/**Document** stay open as they are, and temporary narrower widths never overwrite saved divider or list sizes) and collapsing the **Boards** list to its thin strip.
- Clicking another service switches to it; clicking the open service's button again, **Boards**, or **`✕`** closes the panel and restores the **Boards** list's previous open or collapsed state.
- Closing or switching services hides the panel without asking: unsaved **My notes** edits stay and a running **Terminal** shell keeps running (marked by a green dot on the **Terminal** button).
- Opening a service never interrupts running rounds or worker tasks, and clicking **Discussion** or **Worker** never closes the open service.
- Clicking a provider name or its `⚠` in the header's monitor panel also opens **Providers** here with its health section expanded.

### Office

Control bar → **Office** (available on every page) shows a pixel-art room with the current board's discussion agents at their desks, a coffee spot, a door, and the worker's workbench (or just the worker at the workbench on a workbench board). Driven purely by existing browser events: the speaking agent's screen lights up with a `typing…` bubble, agents that passed gather at the coffee spot with a steaming mug, waiting agents show `z z`, failed agents show `💥` with a grey screen, everyone faces the door when control returns to you, and the worker hammers with sparks while working. Uses the CC0 MetroCity character pack by JIK-A-4.

### Server status

**Server** (the first entry of the Control bar, with its status dot as icon) shows whether the server is up (its label turns red when down) and opens a menu with **Reload**, **Restart**, and **Shutdown server** (see [Launch](Launch.md#reload-restart-quit-room-and-shutdown-server)). Hover or focus it for uptime, port, version, and process details; the menu and details open to the bar's right. Its dot pulses green on each 3-second heartbeat answer and turns red when the server stops answering, reloading the page automatically when a server answers again on that address.

## Boards panel

The left **Boards** list panel is collapsible to a `«`/`»` strip and resizable by dragging its divider (both remembered per browser). Dragging it below 80px collapses it; reopening restores its pre-drag width.

### Creation icons and Cancel

- Section headers have creation icons: **+🏃** (sprint) and **+🔧** (workbench) in Sprints, **+📊** in Analysis, **+🔬** in Research, and **+💡** in Brainstorms. They stay visible when their sections are collapsed.
- When a second click is required, the armed icon is highlighted and a warning appears under the header.
- Before the first message, **Cancel** in the header closes the new board and returns to the board it was opened from (or another open board if that one has closed). In an empty room, Cancel on a new brainstorm, workbench, analysis board, or research board leaves the room empty.
- Each `not started` row in **Boards** (for any board kind) also has a one-click **`✕`** button to remove that board without leaving the board on screen (hidden on started or busy rows and on read-only pages; disabled with the server's reason on hover when that board holds the room's replication while other boards are open). If a first message is already queued or being named for that board, the message wins and the board stays; once removed, later messages or worker instructions to it are refused.

### Sections

The **🪑 The Porch** row is fixed at the top, above the sections, even before its first use. Clicking it opens [the Porch](Boards.md#the-porch) or switches to it. It shows `ongoing` during a round and has no `⋯` menu, and the Porch is not listed anywhere else.

Collapsible sections in **Boards**:

- **Sprints** (open by default): active sprints (🏃) and workbenches (🔧).
- **Analysis**: active analysis boards (`.analysis` in `discussions/<date>-<title>/`, 📊), with sprint-like row states and `⋯` actions **Continue** / **Resume**, **Peek files**, **Close**, **Archive**, **Defer**, **Start fresh**, **Delete** (no worker actions).
- **Research**: active research boards (`.research` in `discussions/<date>-<title>/`, 🔬), with sprint-like row states and `⋯` actions **Continue** / **Resume**, **Peek files**, **Close**, **Archive**, **Defer**, **Turn into a sprint**, **Start fresh**, **Delete**, **Move up** / **Move down** (no worker actions). Each row shows its kind badge (**Deep**, **Theoretical**, or **Deep · Theoretical**; none for Feasibility), total recorded laps (counts above 30 highlighted; saved in `.research-stats.json`, surviving restarts and moves; older boards without recorded prior laps show `≥`), last round's start, and next enabled daily run (or `—`).
- **Brainstorms** (open by default): active brainstorms (💡).
- **Queue** (open by default): room-local board queue; see [Queue](QueueAndSchedule.md#queue).
- **Archived · Deferred** (folded by default with count): archived and deferred sprints and workbenches (**Make active**, **Delete** when closed), analysis and research boards (**Make active**, **Delete**), and brainstorms (labelled `archived brainstorm` or `deferred brainstorm`).
- **Received from peers** (folded by default with count, when replication is on and peers have sprints).

Files directly in `discussions/` that aren't dated folders (such as [`discussions/README.md`](../../discussions/README.md)) are listed under "This room's own documents", with no Continue or Resume button.

### Row states and warnings

Each row shows its display title (saved title, or the folder name without its leading date and with spaces; hover for the folder path) and the first matching state:

1. `ongoing` — a round or summary is running, a worker task is running or queued, or the board is closing.
2. `closed`
3. `waiting for input` (conflict) — the worker worktree has unresolved conflicts (hover for `Worker conflict: <files>`).
4. `not started` — no message sent yet.
5. `waiting for input` (in memory only; shows `idle` after restart) — paused auto dev (including blocked auto-merge or catch-up conflicts, even when Restart auto dev is offered), a worker failure offering Retry, an agreed summary instruction that can't be sent, or a latest agreed summary with a non-empty Next step that isn't a usable offer (except a finished auto dev summary with `Outcome: FINISH`). Hover for the pause reason, failure, or error.
6. `ready for auto dev` (in memory only; shows `idle` after restart) — a usable Start auto dev offer when none of the above apply.
7. `work ready` (in memory only; shows `idle` after restart; never on workbenches or sprints without auto dev) — auto dev finished on an agreed `Outcome: FINISH` summary without auto-merging (e.g. fewer than 2 enabled discussion agents or no unmerged commits) and nothing has happened since except the built-in Catch up task; cleared by a new discussion message or any other worker task. Shows `work ready · mergeable`, `work ready · needs catch-up`, or `work ready · merge blocked` (reason on hover) when the worker branch has unmerged commits, or omits the suffix when it has none.
8. `finished` (durable; survives restart and Continue/Resume) — the last transcript entry is an agreed `Outcome: FINISH` summary, nothing newer has happened since (ended by any new discussion message or worker task), and the work is merged (worker branch has no unmerged commits or uncommitted edits, or if deleted, the board's merge record or room branch history confirms the merge). A `FINISH` whose work still needs merging or was discarded is not `finished`, and a finished board does not raise a `summary-waiting` Attention item.
9. `idle` — the row on screen is highlighted without a separate label.

Rows also show `· worker working`, the closing phase, `merged` or `no changes`, any amber worker warning (`⚠ Worker: 2 commits not merged into main · uncommitted changes`; `worker/main` or non-active unmerged branches appear above the active list), and a red conflict warning (`⚠ Worker conflict: <files>`) under the row (including closed sprints) whenever the worktree has unresolved conflicts and no worker task is running or queued.

- Worker branch status is rechecked after each worker task, when expanding **Boards**, clicking **Worker**, opening **Actions ▾** or a row's **`⋯`** menu, returning to the window (at most once every 5 seconds), and when **Merge**, **Merge and Close**, **Close and Discard**, or **Catch up** fails.
- Active sprints and brainstorms each keep your drag-and-drop / **Move up** / **Move down** order per room in this browser.

### Clicking rows and menus

- Clicking an **active** row switches to it. Clicking a **closed** sprint or **closed** brainstorm (active, archived, or deferred) peeks at it read-only — **chat and files** together, without starting any agent or worker session.
- Secondary row actions (**Resume** / **Continue**, **Peek files**, **Close**, **Merge**, **Merge and Close**, **Close and Discard**, **Archive**, **Defer**, **Make active**, **Turn into a sprint**, **Start fresh**, **Delete**, **Move up** / **Move down**, rollback, and peers' **View chat**) live in each row's **`⋯`** menu.

### Peek

While peeking (a closed board's chat and files, **Peek files**, or a peer's received files):

- A **Back to current** button appears directly below the **Boards** header (as an amber **`↩`** button when **Boards** is collapsed), the peeked row is tinted amber in **Boards**, an amber dot marks **Explorer**, **Explorer** shows an amber banner ("Looking at `<name>` · **Back to current**"), and **Document**'s path line names the peeked board.
- While peeking at a closed board's chat, the **Discussion header** is also tinted amber with an amber **"Peeking · read-only"** status pill on both tabs; the Discussion composer refuses normal messages and attachments (allowing slash commands) and the Worker composer is disabled, both with a read-only placeholder. Use **Back to current** to return, or **Resume** in the board's **`⋯`** menu to reopen it.

## Side pane (Explorer, Document and Preview)

**Explorer**, **Document**, and **Preview** are mutually exclusive tabs shown one at a time.

### Layout, close and split orientation

- Click **`✕`** in the side pane header to close it so Discussion/Worker takes the full Main panel; click **◫ Side pane** in the Discussion/Worker header to reopen it to the last selected tab. Clicking a `[[D4]]` / diagram / chart reference, a file link, or a **📄 Show …** button in chat while closed reopens it to **Document** (and highlights the reference).
- Click **`⇅`/`⇆`** beside **`✕`** to switch between side-by-side and stacked (conversation above, side pane below), dragging the divider in either direction. Dragging the side pane below 80px collapses it; reopening restores its pre-drag size.
- Open/closed state, orientation, and divider size are remembered per board in this browser (keyed by room and board folder name, preserved across Archive, Defer, and Turn into a sprint). A board with no saved layout yet copies the layout on screen the first time it is shown; peeking or viewing a peer's chat shows that board's saved layout if it has one without saving changes.

### Explorer

- Switch trees with `[ Board | Room checkout | Worker copy ]` (Worker copy is coming soon); a line underneath shows the folder and branch. **Board** shows the active (or peeked) board's files. **Room checkout** shows the room's root checkout, excluding hidden and gitignored files (non-board files in `discussions/`, such as `discussions/README.md`, remain reachable).
- On local pages (`127.0.0.1` or `localhost`) and local trees (not received peer boards), an **Open in Finder** button on the path line opens the shown tree's root in macOS Finder, and a quiet button on each folder row opens that folder without expanding or collapsing it, so files can be dragged in from Finder or the Desktop.
- Code, config, and other text files open as plain text in Document; supported images and PDFs stay viewable; undisplayable files are greyed out ("can't be shown here").
- **Transcripts** live in each board's `transcripts/` folder under **Explorer**. On an earlier session's transcript, **Send to agents** asks the discussion agents to read it as background without resuming its sessions.

### Document

- **Document** shows the chosen file with its path and is disabled until a file is chosen; each tab keeps its place when you switch.
- The Document bar names the shown file by its board (with its folder's other files in a `▾` menu, **Send to agents** on an earlier session's transcript, and **Follow mentions**), and the browser tab is named after it. In narrow panes, the filename shortens with an ellipsis (hover for full path) and the Document bar and side-pane tabs wrap as needed.
- The chosen document stays selected when agents edit other files, and open documents check for changes every two seconds and update in place (keeping scroll position, chosen tool, and drawn marks; adding the first table, diagram, or chart to a prose-only document reloads the pane). Browsing is available during agent turns and does not notify the agents.

### Changes since review

- For Markdown documents shown in the room (not transcripts or received snapshots), Document compares the current file against the last version you marked reviewed, stored per room and document in `~/.local/state/agent-room/reviewed/` (outside the repo, surviving restarts and leaving `git status` clean).
- Before your first **Mark reviewed**, changes are tracked from the version shown when you first opened the document ("Tracking changes since you first opened this document"); thereafter the bar reads "N changes since you reviewed".
- Change-tracking marks are hidden by default so the page reads as the current document (a document opened in its own tab outside the room has no review bar and always shows the clean view). When there are changes, a **Show changes** toggle button appears in the review bar between the change count and **Mark reviewed** (hidden when there are 0 changes). It starts off each time a document is opened or reloaded and is not remembered, while keeping its state through in-place updates (agent saves and **Mark reviewed**).
- With **Show changes** on, inserted words are highlighted and deleted words or removed paragraphs are struck through in place; changed table cells and diagram boxes (by id) get a changed highlight (a diagram whose connections changed, or a changed chart, is flagged as a whole); cells or boxes that no longer exist appear in a "Removed since review" list at the top. Document-authored strikethrough (`~~text~~`) stays visible in both states.
- Tracked changes remain available across messages, turns, and saves until you click **Mark reviewed**, which records the exact version shown (by hash, so a newer save on disk stays unreviewed; if the shown version is no longer in the server's recent-versions store, Mark reviewed leaves the reviewed version unchanged and says so).

### Tables, diagrams, charts and pointing

- **Tables (```` ```csv ````):** rendered with column letters and row numbers (```` ```csv runs ```` names it `runs`). Cells starting with `=` evaluate formulas: cell references, `+ - * /`, and `SUM`, `AVERAGE`, `MIN`, or `MAX` over a range (`=SUM(B2:B8)`), with `#REF`, `#CYCLE`, `#DIV/0`, or `#VALUE` errors. Click a cell to point at it: a removable chip (`✕`) appears by the message box and your next message ends with one `[pointing at: …]` line naming the cell, value, row/column labels, and formula (commands never carry it). `[[D4]]` or `[[runs!D4]]` in chat highlights that cell on hover and reopens Document on click.
- **Prose passages:** in any Markdown document, selecting prose and releasing the mouse (with the Point tool, or where there is no toolbar) adds a short chip (hover for full text) and appends `[pointing at: passage in …, under "…", paragraph N: "…"]` with collapsed whitespace. Selections whose location and quote exceed 4,000 characters are not sent; the pane asks for a shorter passage. When showing changes since review, deleted words cannot be selected and are omitted from the quote, and removed paragraphs shown in place are not counted in the paragraph number.
- **Diagrams (```` ```mermaid ````):** drawn with Mermaid (loaded only when needed; errors show Mermaid's message). In a flowchart, click a box to point at it (`[pointing at: diagram box Worker ("The worker") in …]`), and `[[Worker]]` in chat highlights the box by its source id (`Worker` in `Worker[The worker]`).
- **Charts (```` ```vega-lite ````):** drawn as an SVG chart with Vega-Lite (loaded only when needed; `data` may be inline `values` or a `url` next to the document; errors show the message). Click a bar or point to point at it (`[pointing at: chart point day: 16 Nov, runs: 42 in …]`), and `[[16 Nov]]` in chat highlights every mark with a field of that value.
- **Marking up:** documents with tables, diagrams, or charts get a top-right toolbar: **Point**, **Pen**, **Circle**, and **Arrow**. Each finished mark points at what it covers (an arrow: what its tip is on) as a chip such as "✎ circled Worker". Marks stay across saves and **Mark reviewed** refreshes until **Clear marks** or a manual reload, and are never saved. `Esc` returns to Point.

### Files named in the chat

A path the room has, written in a message (`notes.md` or `drawings/flow.svg` for the current board, or a full path from the root), becomes a link that opens it in Document. When an agent or worker message names files, buttons by the message box offer them (**📄 Show notes.md**; `✕` dismisses, your next message clears them). With **Follow mentions** on (Document's bar; off by default, remembered per browser), the first file named opens at once instead.

### Preview and Focus mode

- Open **Preview** to load a local web app (`http://` or `https://`, such as `http://localhost:3000`) in a frame alongside the conversation (normal layout stays the default).
- If the room's `room.md` sets `previewCommand` ([setup](Boards.md#room-types-roommd)), **Preview** shows that command under the app address, even before anything is loaded, with a **Copy** button that copies it verbatim. The button shows **Copied** only once the browser's clipboard has accepted it. If the clipboard is unavailable or refuses, a notice asks you to select the command and copy it yourself. Run it in your terminal to start the app, then click **Load**. It is shown as plain text and never run by agent-room. Each room page shows its own room's command, and rooms without one show no command or Copy button.
- Click **◱ Focus** in **Preview** or **Document**'s bar to fill the window with the app or shown document under a thin room bar (showing the board and either the app host/route or the document's path) while the conversation and composer sit in a floating panel:
  - Drag the panel by its header bar ("Room / — Collapse") and resize it with its top-right handle; position and size are kept inside the window (if smaller than its minimum size, the window wins so the header and Collapse stay reachable) and remembered across collapse/reopen and reloads in Preview or Document Focus alike.
  - Click **— Collapse** to shrink the panel to a left-edge tab (counting new messages); click the tab or press `Esc` (when focus is in the room, not inside the app or document frame) to reopen it.
  - Click **◱ Focus (on)** in the room bar to return to the normal layout without reloading the frame. Document Focus also exits automatically if no document is shown (e.g. after switching boards).
- With **Follow mentions** on, files named by an agent or worker never exit Focus mode; an explicit click on a file or reference exits Preview Focus to open **Document**, while in Document Focus it switches or highlights the document and stays in Focus.
- In Document Focus, pointing uses Document's own gestures (prose selection, cell/box/mark clicks, Pen/Circle/Arrow) without a **◎ Point** button or tab capture, keeping the panel collapsed when pointing while collapsed so points are ready on reopen.
- To follow SPA navigation (`pushState`, `replaceState`, `popstate`, `hashchange`) in the room bar and enable **◎ Point** in Preview, the app needs agent-room's picker script. The script is served by agent-room, does nothing outside a frame, and exchanges `postMessage` only with the room origin from its script URL; the room accepts messages only from the configured app origin and active preview frame. There are two ways to load it:
  - **Automatically, with the [Chrome extension](#chrome-attention-badge):** when a room page on `localhost` or `127.0.0.1` shows an `http://localhost…` or `http://127.0.0.1…` app in Preview, the extension adds the same `<script src="…/__preview-picker.js">` tag (from the room page's own server) to that app page, in the page itself rather than the extension's sandbox. It does so each time a frame directly inside the room page loads a local page (Load, a reload or a link inside the app), after asking the room page whether that frame is its active Preview: the room answers only a frame that passes the same checks as picker messages (the configured app origin and its Preview frame's window), and the extension accepts only the room page's answer. SPA navigation keeps the loaded picker. Other frames (inside the app, or beside Preview in the room page, even on the app's origin) and local pages in their own tabs are not changed. If the app already loads the picker, or has a picker tag that has not run yet (`async` or `defer`), the extension adds nothing. A Preview opened before the extension was loaded or reloaded needs **Load** again.
  - **Manually:** paste the `<script src="http://…/__preview-picker.js"></script>` line shown in **Preview** into your dev app. This also works in other browsers, for HTTPS apps and for hosts other than `localhost` and `127.0.0.1`.
  - Either way the script comes from the room's address: an app whose Content Security Policy blocks scripts from that origin blocks the added tag and the manual line alike, unless the policy allows the room's origin.

### Point in Preview

- Click **◎ Point** in the Preview toolbar or Focus room bar to pick an element in the framed app. It requests (or reuses) Chrome tab capture (`preferCurrentTab`), verifies that the captured stream is this room's tab via Region Capture (`CropTarget.fromElement` / `cropTo` on the preview frame), collapses the floating Focus panel, and arms the picker.
- While armed, the script highlights elements under the pointer and intercepts only the next click (`Esc` in the app, clicking **◎ Point** again, or clicking the collapsed edge tab cancels), then disarms.
- On a pick, the room hides both the collapsed edge tab and panel, waits for a clean paint before grabbing the frame, crops around the element with padding and a highlight outline, adds the PNG as an ordinary **📎** attachment (saved into `files/` on Send), adds `[pointing at: element <tag> "<text>" (<selector>) at <route>]` to the draft, and reopens the Focus panel without sending.
- If tab capture is declined, unsupported, or a different tab/window/screen is selected, sharing stops immediately and the room falls back to the pointing line with a notice that no image was attached.

## Attention API

`GET /__attention` returns `{ server: { pid, startedAt }, items }` for toolbar clients across every room on the server. Each item has a stable `id`, `room` (title and folder), `board` (title, name — null if no board exists — and relative `__room` URL), `kind`, one-line `text`, and ISO `at`:

- Open boards report `auto-dev-paused`, `worker-failed`, or `summary-waiting` while waiting for input. An idle sprint, brainstorm, or research board reports `round-ended` after all agents pass or the lap cap is reached. A waiting item takes priority over the same board's round ending.
- Each scheduled task reports its latest result as `scheduled-done`, `scheduled-failed` (failed or stopped), or `scheduled-skipped`. Scheduled rounds use the scheduled result, linking to the open board recorded on the run when available or to the room page if closed or unavailable.
- Board activity is held in memory; scheduled results come from the saved schedule. The client controls visibility and dismissal. The endpoint is read-only and accepts cross-origin reads from Chrome extension origins.

## Chrome attention badge

The optional **agent-room Attention** extension shows which boards and scheduled runs need your attention across one server, and loads the Preview picker into local apps automatically. It requires Chrome 120 or later and runs directly from [`extension/`](../../extension/).

1. In Chrome, open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and select the checkout's `extension/` folder. Pin **agent-room Attention** from Chrome's Extensions menu to keep the badge in view.
2. The default server is `http://127.0.0.1:5566`. If agent-room prints a different port or host, open **Settings** from the popup and save that server address (Chrome asks for access for another host). The gray `!` badge means the extension cannot reach the attention endpoint.
3. For macOS notification banners, open **System Settings → Notifications → Google Chrome**, turn on **Allow notifications**, and choose a banner or alert style (allow Chrome to send notifications if prompted; see [Apple's Notifications settings guide](https://support.apple.com/guide/mac-help/mchl205da693/mac)).
4. After updating the checkout, open `chrome://extensions` and click **Reload** on the extension's card. Your settings and dismissals are saved in Chrome.

- The popup lists newest items first, with the start time for scheduled runs. Click an item to open its board, or **Dismiss** to hide that event.
- Defaults: **Sticky** = paused auto dev, worker failures, summaries waiting for input; **Clearable** = round endings and all scheduled outcomes (opening the popup clears them from the badge while leaving them readable in the popup); **None** hides and silences a kind.
- Chrome polls every 30 seconds and when the popup opens. Each poll can send one notification for new visible events (clicking opens the newest new item's board). The first successful poll after startup, reload, or reconnection establishes the baseline for notifications.
- The extension also enables **◎ Point** and route tracking in Preview for local HTTP apps ([Preview and Focus mode](#preview-and-focus-mode)). For this it uses Chrome's `webNavigation` and `scripting` permissions on `localhost` and `127.0.0.1` (Chrome may describe `webNavigation` as reading your browsing history); after updating to this version, **Reload** the extension.
