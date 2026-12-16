# Room page

This file covers the browser room page layout (header, tabs, Boards list, Side pane, documents, pointing, Focus mode, Office, Attention API) and the Chrome attention badge. Domain map: [RoomPage](../maps/RoomPage.md).

## Page URLs and bookmarks

The React page is served at `__room` in each room; `__next` redirects there, and its assets use room-relative `__next/` addresses. Root `/__next` redirects to the first room’s `/__room`; room-specific `__next` bookmarks redirect to that room’s `/__room`.

## The header

The header has three zones. **Room** (blue): **`<folder name> ▾`** (the last part of the room's root
path), whose menu holds **Switch room…**, **Open room in folder…**, **Peers…** and **Quit room**;
hover or focus the room name for the full **root folder** and, when replication is on, its
replication line. Under the room name is the server machine's short name (its hostname up to the
first dot, or its LAN IPv4 address; long names are cut with …), kept while the server is down. An
amber ⚠ to its right means a replication peer is unreachable (hover for how many; hidden while the
server is down); click it to open **Peers…**. **Activity** (green, always shown): system messages on the left (the latest two lines, with errors in red and the full text on hover, kept across board switches), and on the right every open sprint whose worker is working, one per line,
as `<title> · Worker is working` (the shown sprint included). A live discussion, summary or closing-statement agent failure stays pinned above the system messages until dismissed; newer failures replace it and count earlier undismissed failures. Reloading clears the pinned line. **Monitoring** (amber): the monitor panel, with the subscription usage gauges
and a warning per provider (below).

A thin **busy bar** on the header's bottom edge moves while an action you started on the screen is
still going on: a request of this page, or a command (Resume, Close, Summarize, Reload…) that has
been waiting or running for more than 0.3 seconds. It turns red for 1.5 seconds when the action
fails; the error is shown as before. It is not shown for agents thinking or the worker working.

The version is the commit
of agent-room's checkout when the server started and its start time, such as `4cb41bd · started
12:28`, with `+` when the checkout had uncommitted changes (outside `discussions/`). After a
Reload it adds `· reloaded 12:41 (commit)`, again with `+` if needed. Both are snapshots taken
then, never read live; hover for the full dates and the checkout's folder. Agent settings live inside their tabs.

Only one header, Actions or row menu is open at a time.

## Board layout and panes

- **Discussion header:** spans both the Discussion/Worker pane and the Side pane (side by side or stacked), above their tab bars. To the right of **Actions ▾**, it shows the selected board's title prefixed with its type icon (🏃 sprint, 🔧 workbench, 📊 analysis, 🔬 research, 💡 brainstorm; hover the icon for the type; **New brainstorm**, **New workbench**, **New analysis board**, **New research board**, or **New sprint** before its first message), its tab status (who is thinking, your turn, closing phase, peeking/read-only, or worker working/idle), any active **auto dev** status (running cycle and phase, paused with reason, or finished), and, on boards started from the queue with a `from:` source (discussion boards and workbenches alike, hidden while peeking or viewing a peer), a **Continued from `<title>`** link (which follows the source board's row navigation: switches to the open board if open, continues a paused active board with no open page, or opens read-only Peek for closed, archived or deferred sources) or muted **Source unavailable** text (with the original `from:` path on hover) when the source is missing, unverified or ambiguous. A new board waiting for its first message has a blue header and a **New · waiting for first message** pill (**New · waiting for first instruction** on a workbench). New sprints, brainstorms, analysis boards and research boards also explain in the empty chat and composer that the first message starts and names the board. **Actions ▾** holds **Summarize**, **Allow one scheduled follow-up** (on discussion boards—sprints, brainstorms, research and analysis, not workbenches—allowing agents to schedule one queued follow-up, workbench included, via an agreed summary; shown as a pill in the header while on and saved with the board across restarts), **New workbench**, **New analysis**, **New research**, **Turn into a sprint** (for a brainstorm or research board) and **Turn into research** (for a brainstorm), **Close** (**Close with pending work** when the worker branch has unmerged commits or uncommitted edits; **Close brainstorm** for a brainstorm), **Merge** and **Merge and Close** (or **Catch up with `<branch>`**, when the sprint's or workbench's branch has commits not in the room's current branch), and **Close and Discard** (when discarding would lose commits not in the room's current branch, tracked edits, or untracked files).
- **Discussion / Worker tab bar:** switches between **Discussion** and **Worker**, with **◫ Side pane** on the right when the side pane is closed. On a workbench (a special kind of sprint with only the worker and no agents), only the **Worker** chat is shown (no **Discussion** tab, discussion-members panel, **Summarize**, or Auto dev). On a research or analysis board, only the **Discussion** tab is shown (no **Worker** tab or Auto dev).
- **Discussion:** see [Turns and passes](Conversation.md#turns-and-passes) for turn order, `@name`, passes and lap caps.
  **📎 Attach** (under the Discussion message box in sprints, brainstorms, analysis boards, and research boards,
  and under the Worker message box in workbenches) adds files
  of any type to your next message, including the first. Each file waits there, removable with ✕.
  You can send files alone. For a first message with only files, the title is based on their names.
  Sending saves them into the board's `files/` folder (created if
  missing; a taken name becomes `name-2.ext`, `name-3.ext`, …, never overwritten) and appends
  their paths to the message, e.g. `Attached: files/sketch.png`, for the agents and the
  transcript, or for the worker and the Worker chat on a workbench. Each file can be at most 25 MB, and 250 MB together per message. Upload and
  validation errors leave the text and attachments in the box. If the board folder or transcript
  can't be created after upload, the room discards the uploaded copies and names them in the retry note.
  The workbench composer also keeps its draft and attachments for retry in this case.
  Attaching alone never starts a turn. Use the file picker to add files. In Discussion,
  messages beginning with `/` cannot carry attachments. Workbench instructions can start
  with a path such as `/api/x` and include attachments.
- Both chats follow new messages while scrolled to the bottom and offer a scroll-to-end button otherwise; the Worker chat keeps its place when switching tabs.
- The room page and its document viewer use a dark theme regardless of the system theme.

## Control bar and Services panel

- **Control bar & Services panel** (far-left vertical rail below the header, beside the **Services panel** and the board area — **Boards** list, **Discussion/Worker**, and **Side pane**): **Server** (see **Server status** below), then **Boards** plus six services — **Providers**, **Instructions** (the prompt catalog), **Schedule** (scheduled tasks), **My notes**, **Office**, and on local pages (`127.0.0.1` or `localhost`) **Terminal**. Clicking a service opens it in the **Services panel** (one at a time, taking half the window right next to the Control bar), pushing the board area to the right half where it stays usable (with **Explorer**/**Document** left open as it is, and temporary narrower widths never overwriting saved divider or list sizes) and collapsing the **Boards** list to its thin strip. Clicking another service switches to it; clicking the open service's button again, **Boards**, or **`✕`** closes the panel and restores the **Boards** list's previous open or collapsed state. Closing or switching services only hides the panel without asking: unsaved **My notes** edits stay and a running **Terminal** shell keeps running (marked by a green dot on the **Terminal** Control bar button). Opening a service never interrupts running rounds or worker tasks, and clicking **Discussion** or **Worker** never closes the open service. Clicking a provider name or its `⚠` in the header's monitor panel also opens **Providers** here with its health section expanded.
- **Office** (Control bar → **Office**, available on every page): a playful pixel-art room showing the current board's discussion agents at their desks, a coffee spot, a door, and the worker's workbench (or just the worker at the workbench on an agent-less workbench board). Driven purely by the room's existing browser events: the speaking agent's screen lights up with a `typing…` bubble, agents that passed in the current round gather at the coffee spot with a steaming mug, waiting agents show `z z`, failed agents show `💥` with a grey screen, everyone faces the door when control returns to you, and the worker hammers with sparks while working. Uses the CC0 MetroCity character pack by JIK-A-4.
- **Server status:** **Server**, the first entry of the Control bar (its dot as the icon), shows
  whether the server is up (its label turns red when down); its menu holds **Reload**, **Restart**
  and **Shutdown server**. Hover or focus it for how long, on which port and at which version (and
  its process, in the tooltip); the menu and details open to the bar's right. Its dot pulses green on each
  answer and turns red when the server stops. The page asks every three seconds; it says when
  the server stops answering, and reloads when a server answers again on that address.

See [Launch](Launch.md#reload-restart-quit-room-and-shutdown-server) for Reload, Restart, Quit room and Shutdown server.

## Boards panel

- **Boards** (left list panel, collapsible to a `«`/`»` strip and resizable by dragging its divider, both remembered per browser): Dragging it below 80px collapses it; reopening restores its pre-drag width.
  - The section headers have creation icons: **+🏃** for a sprint and **+🔧** for a workbench in Sprints, **+📊** in Analysis, **+🔬** in Research, and **+💡** in Brainstorms. They remain visible when their sections are collapsed. When a second click is required, the armed icon is highlighted and a warning appears under the header. Before the first message, **Cancel** in the header closes the new board and returns to the board it was opened from (or another open board if that one has closed). In an empty room, Cancel on a new brainstorm, workbench, analysis board or research board leaves the room empty.
  - Each research row shows its kind as a badge (**Deep**, **Theoretical** or **Deep · Theoretical**; none for a plain Feasibility board), its total recorded laps, the last round's start, and the next enabled daily run (or `—` when none is scheduled); counts above 30 are highlighted. Counts are saved in the board's `.research-stats.json` and survive restarts and moves. Older boards whose prior lap counts were not recorded show `≥` because their transcripts do not contain enough information to reconstruct every lap.
  - Sections: **Sprints** (active sprints — showing 🏃 — and workbenches, showing 🔧), **Analysis** (active analysis boards, marked with `.analysis` in `discussions/<date>-<title>/`, showing 📊, with row states like a sprint and `⋯` actions **Continue** / **Resume**, **Peek files**, **Close**, **Archive**, **Defer**, **Start fresh**, **Delete** — no worker actions), **Research** (active research boards, marked with `.research` in `discussions/<date>-<title>/`, showing 🔬, with row states like a sprint and `⋯` actions **Continue** / **Resume**, **Peek files**, **Close**, **Archive**, **Defer**, **Turn into a sprint**, **Start fresh**, **Delete**, **Move up** / **Move down** — no worker actions), **Brainstorms** (active brainstorms), **Queue** (room-local board queue; see [Queue](QueueAndSchedule.md#queue)), **Archived · Deferred** (folded by default; includes archived and deferred sprints and workbenches with **Make active** and **Delete** when closed, analysis and research boards with **Make active** and **Delete**, and brainstorms), and **Received from peers** (when replication is on).
  - Organized into collapsible sections: **Sprints** (active, open by default), **Brainstorms** (open by default), **Archived · Deferred** (folded by default with count), and **Received from peers** (folded by default with count, when peers have sprints).
  - Each row shows its display title (saved title, or the folder name without its leading date and with spaces; hover for the folder path; sprints show 🏃, workbenches show 🔧), its state — the first that applies among `ongoing` (a round or summary is running, a worker task is running or queued, or it is closing), `closed`, `waiting for input` when the worker worktree has unresolved conflicts (hover the state label for `Worker conflict: <files>`), `not started` (no message sent yet), `waiting for input` (in memory only: paused auto dev — including when auto-merge is blocked or a catch-up had conflicts, and even when Restart auto dev is offered — a worker failure offering Retry, an agreed summary instruction that can't be sent, or a latest agreed summary with a non-empty Next step that isn't a usable offer, except a finished auto dev summary with `Outcome: FINISH`; hover the state label for the pause reason, failure or error; shows `idle` after a restart), `ready for auto dev` (in memory only: a usable Start auto dev offer when none of the above apply; shows `idle` after a restart), `work ready` (in memory only: auto dev finished on an agreed `Outcome: FINISH` summary without auto-merging — for example with fewer than 2 enabled discussion agents or no unmerged commits — and nothing has happened since except the built-in Catch up task; cleared by a new discussion message or any other worker task; shows `work ready · mergeable`, `work ready · needs catch-up`, or `work ready · merge blocked` with the reason on hover when the worker branch has unmerged commits, or omits the merge suffix when it has none; never shown on workbenches or sprints without auto dev; shows `idle` after a restart), `finished` (derived from durable facts, so it survives a restart and Continue/Resume: the last transcript entry is an agreed `Outcome: FINISH` summary, nothing newer has happened since — ended by any new discussion message or worker task — and the work is merged, meaning the worker branch exists with no commits outside the room's branch and no uncommitted edits, or if the branch no longer exists the board's merge record or room branch history confirms the merge; a `FINISH` whose work still needs merging or was discarded is not `finished`, and a finished board does not raise a `summary-waiting` Attention item), and `idle` (the row on screen is highlighted without a separate label) — plus `· worker working`, the closing phase, `merged` or `no changes`, any amber worker warning (`⚠ Worker: 2 commits not merged into main · uncommitted changes`; `worker/main` or non-active unmerged branches appear above the active list), and a red conflict warning (`⚠ Worker conflict: <files>`) under the row (including closed sprints) whenever the worktree has unresolved conflicts and no worker task is running or queued for that sprint. Worker branch status is rechecked after each worker task, when expanding the **Boards** list panel, when clicking the **Worker** tab, when opening **Actions ▾** or a board row's **`⋯`** menu, when returning to the window (at most once every 5 seconds), and when **Merge**, **Merge and Close**, **Close and Discard** or **Catch up** fails. Active sprints and brainstorms each keep your drag-and-drop / **Move up** / **Move down** order per room in this browser.
  - Clicking an **active** board's row switches to it (like Go to / Continue). Clicking a **closed** sprint or **closed** brainstorm (active, archived or deferred) peeks at it read-only — **chat and files** together, without starting any agent or worker session. Archived and deferred brainstorms appear in **Archived · Deferred** labelled `archived brainstorm` or `deferred brainstorm`. Secondary row actions (**Resume** / **Continue**, **Peek files**, **Close**, **Merge**, **Merge and Close**, **Close and Discard**, **Archive**, **Defer**, **Make active**, **Turn into a sprint**, **Start fresh**, **Delete**, **Move up** / **Move down**, rollback, and peers' **View chat**) live in each row's **`⋯`** menu.
  - **Peek**: while peeking (a closed board's chat and files, **Peek files**, or a peer's received files), a **Back to current** button appears directly below the **Boards** header (as an amber **`↩`** button when **Boards** is collapsed), the peeked row is tinted amber in **Boards**, an amber dot marks the **Explorer** tab, **Explorer** shows an amber banner ("Looking at `<name>` · **Back to current**"), and **Document**'s path line names the peeked board. While peeking at a closed board's chat, the **Discussion header** is also tinted amber with an amber **"Peeking · read-only"** status pill on both the Discussion and Worker tabs; the Discussion message box refuses normal messages and attachments (allowing slash commands) and the Worker message box is disabled, both with a read-only placeholder (use **Back to current** to return, or **Resume** in the board's **`⋯`** menu to reopen it).

Files directly in `discussions/` that aren't dated folders (in this project, its index
[`discussions/README.md`](../../discussions/README.md)) are listed under "This room's own documents",
with no Continue or Resume button.

## Side pane (Explorer, Document and Preview)

- **Side pane** (**Explorer**, **Document** and **Preview** — mutually exclusive tabs, one at a time):
  - **Close, reopen, and split orientation.** Click **`✕`** in the side pane header to close the side pane so Discussion/Worker takes the full Main panel; click **◫ Side pane** in the Discussion/Worker header to reopen it to the last selected tab. Clicking a `[[D4]]` / diagram / chart reference, a file link, or a **📄 Show …** button in chat while the side pane is closed reopens it to **Document** (and highlights the reference). Click **`⇅`/`⇆`** beside **`✕`** to switch the Main panel between side-by-side and stacked (conversation above, side pane below), dragging the divider in either direction; dragging the side pane below 80px collapses it and reopening restores its pre-drag size; side-pane open/closed state, orientation, and divider size are remembered per board in this browser (keyed by room and board folder name, preserved across Archive, Defer, and Turn into a sprint; a board with no saved layout yet copies the layout on screen the first time it is shown, and peeking or viewing a peer's chat shows that board's saved layout if it has one without saving changes).
  - In **Explorer**, view one tree at a time, chosen with the bar `[ Board | Room checkout | Worker copy ]` (Worker copy is coming soon). Under the bar, a line shows the folder and branch. **Board** shows the active (or peeked) board's files. **Room checkout** shows the room's root checkout, excluding hidden and gitignored files (non-board files in `discussions/`, such as `discussions/README.md`, remain reachable). On local pages (`127.0.0.1` or `localhost`) and local trees (not received peer boards), an **Open in Finder** button on the path line opens the shown tree's root in macOS Finder, and a quiet button on each folder row opens that folder without expanding or collapsing the row, so files can be dragged in from Finder or the Desktop. Code, config, and other text files open as plain text in Document; supported images and PDFs stay viewable; files that cannot be displayed are greyed out ("can't be shown here").
  - In **Document**, view the chosen file with its path. Each tab keeps its place when you switch; Document is disabled until a file is chosen. The chosen document stays selected when agents edit other files, and open documents check for changes every two seconds and update in place (keeping scroll position, the chosen tool and drawn marks; adding the first table, diagram or chart to a prose-only document reloads the pane). Drag the divider to resize the panes. Browsing is available during agent turns and does not notify the agents.
  - **Changes since review.** For Markdown documents shown in the room (not transcripts or received snapshots), Document compares the current file against the last version you marked reviewed (stored per room and document in `~/.local/state/agent-room/reviewed/`, outside the repo so it survives restarts and leaves `git status` clean). Before your first **Mark reviewed**, changes are tracked from the version shown when you first opened the document, and a bar at the top says "Tracking changes since you first opened this document"; thereafter it reads "N changes since you reviewed". Inserted words are highlighted and deleted words or removed paragraphs are struck through in place; changed table cells and diagram boxes (by id) get a changed highlight (a diagram whose connections changed, or a changed chart, is flagged as a whole); and cells or boxes that no longer exist appear in a "Removed since review" list at the top. Changes remain shown across messages, turns and saves until you click **Mark reviewed**, which records the exact version shown in the pane (identified by its hash, so a newer save that lands on disk meanwhile stays unreviewed; if the shown version is no longer in the server's recent-versions store, Mark reviewed leaves the reviewed version unchanged and says so).
  - **Tables and pointing.** A ```` ```csv ```` block in a Markdown document shows as a table with
    column letters and row numbers (```` ```csv runs ```` names it `runs`). A cell starting with `=` is a
    formula: cell references, `+ - * /`, and `SUM`, `AVERAGE`, `MIN` or `MAX` over a range (`=SUM(B2:B8)`);
    errors show as `#REF`, `#CYCLE`, `#DIV/0` or `#VALUE`. Click a cell to point at it: a chip appears by
    the message box, and your next message ends with one `[pointing at: …]` line naming the cell, its value,
    its row and column labels and its formula (✕ on a chip drops it; commands never carry it). A
    `[[D4]]` or `[[runs!D4]]` in the chat highlights that cell in the shown document while you hover it, and clicking it reopens the side pane to Document if closed.
    In any Markdown document, selecting a passage of prose and releasing the mouse (with the Point tool,
    or where there is no toolbar) points at it the same way: a short chip appears by the message box
    (hover for the full text), and your next message carries `[pointing at: passage in …, under "…", paragraph N: "…"]`
    with the location and the full quote (whitespace collapsed). Selections whose location and quote
    exceed 4,000 characters are not sent; the pane asks for a shorter passage instead. When a document
    shows changes since review, deleted words cannot be selected and are omitted from the quote, and
    removed paragraphs shown in place are not counted in the paragraph number.
  - **Diagrams.** A ```` ```mermaid ```` block is drawn as a diagram (Mermaid, loaded only for documents
    that have one; a diagram with an error shows Mermaid's message). In a flowchart, click a box to point
    at it the same way (`[pointing at: diagram box Worker ("The worker") in …]`), and `[[Worker]]` in the
    chat highlights that box: a box's name is its id in the source (`Worker` in `Worker[The worker]`).
  - **Charts.** A ```` ```vega-lite ```` block (a Vega-Lite JSON spec; its `data` can be inline `values` or a
    `url` to a file next to the document) is drawn as an SVG chart, with Vega loaded only for documents
    that have one; a spec with an error shows the message. Click a bar or point to point at it
    (`[pointing at: chart point day: 16 Nov, runs: 42 in …]`), and `[[16 Nov]]` in the chat highlights
    every mark with a field of that value.
  - **Marking up.** A document with tables, diagrams or charts gets a small toolbar (top right): **Point**
    (clicking, as above), **Pen**, **Circle** and **Arrow** draw over the document, and each finished mark
    points at what it covers (an arrow: what its tip is on), as a chip such as "✎ circled Worker". Marks
    stay on the page across saves and **Mark reviewed** refreshes until **Clear marks** or a manual reload, and are never saved. Esc returns to Point.
  - **Files named in the chat.** A path the room has, written in a message (`notes.md` or
    `drawings/flow.svg` for the current discussion's files, or a full path from the root), becomes a link
    that shows it in Document. When a new message from an agent or the worker names files, buttons by the
    message box offer them (**📄 Show notes.md**; ✕ dismisses, your next message clears them). With
    **Follow mentions** on (Document's bar; off by default, remembered by this browser only), the first
    file named is shown at once instead; otherwise the chosen document stays as it is.
  - **Preview & Focus mode.** Open **Preview** to load a local web app (`http://` or `https://`, such as `http://localhost:3000`) in a frame alongside the conversation (normal layout stays the default). Click **◱ Focus** in **Preview** or in **Document**'s bar to fill the window with the app or shown document under a thin room bar (showing the board and either the app host/route or the document's path) while the conversation and message box sit in a floating panel; drag the panel by its header bar (its "Room / — Collapse" strip) and resize it with the small handle in its top-right corner, with its position and size kept while the panel stays inside the window (smaller than its minimum size, the window wins so the header and Collapse stay reachable), remembered across collapse/reopen and reloads, in Preview or Document Focus alike. Click **— Collapse** to shrink the panel to a left-edge tab (which counts new messages) and click the tab to reopen it (`Esc` also reopens it when focus is in the room, not inside the app or document frame). Click **◱ Focus (on)** in the room bar to return to the normal layout without reloading the frame; Document Focus also leaves automatically if no document is shown (for example after switching boards). With **Follow mentions** on, files named by an agent or the worker never exit Focus mode; an explicit click on a file or reference exits Preview Focus to open **Document**, while in Document Focus it switches or highlights the document and stays in Focus. In Document Focus, pointing uses Document's own gestures (passage selection, cell/box/mark clicks, Pen/Circle/Arrow) without a **◎ Point** button or tab capture, and keeps the panel collapsed when pointing while collapsed so the points are ready in the draft on reopen. To have the room bar follow SPA navigation (`pushState`, `replaceState`, `popstate`, `hashchange`) and enable **◎ Point** in Preview, paste the `<script src="http://…/__preview-picker.js"></script>` line shown in **Preview** into your dev app: the script is served by agent-room, does nothing outside a frame, and exchanges `postMessage` only with the room origin from its script URL; the room accepts messages only from the configured app origin and active preview frame.
  - **Point in Preview.** Click **◎ Point** in the Preview toolbar or Focus room bar to pick an element in the framed app. Clicking **◎ Point** requests (or reuses) Chrome tab capture (`preferCurrentTab`), verifies that the captured stream is this room's tab via Region Capture (`CropTarget.fromElement` / `cropTo` on the preview frame), collapses the floating Focus panel, and arms the picker. While Point is on, the script highlights elements under the pointer and intercepts only the next click (`Esc` in the app, clicking **◎ Point** again, or clicking the collapsed edge tab cancels), then disarms so the app works normally again. On a pick, the room hides the collapsed edge tab as well as the panel, waits for a clean paint before grabbing the frame, crops around the element with padding and a highlight outline, adds the PNG as an ordinary **📎** attachment (saved into `files/` on Send), adds `[pointing at: element <tag> "<text>" (<selector>) at <route>]` to the draft, and reopens the Focus panel without sending anything. If tab capture is declined, unsupported, or a different tab/window/screen is selected, sharing is stopped immediately and the room falls back to the pointing line with a notice that no image was attached.
- **Transcripts** are in each discussion's (and brainstorm's) `transcripts/` folder, under **Explorer**. On an
  earlier session's transcript, **Send to agents** asks the discussion agents to read it as
  background; it does not resume its sessions.

The Document bar names the shown file by its board (with its folder's other files in a ▾ menu, Send to agents on an earlier session's transcript, and Follow mentions), and the browser tab is named after it. In narrow panes, the filename can shorten with an ellipsis (hover to see the full path), and the Document bar and side-pane tabs wrap as needed.

## Attention API

- **Attention API** for toolbar clients. `GET /__attention` returns `{ server: { pid, startedAt }, items }` for every room on the server. Each item has a stable `id`, `room` with a title and folder, `board` with a title, name and relative `__room` URL, `kind`, one-line `text` and ISO `at`. A board name can be null when no board has been created.
  - Open boards report `auto-dev-paused`, `worker-failed` or `summary-waiting` while waiting for input. An idle sprint, brainstorm or research board reports `round-ended` after all agents pass or the lap cap is reached. A waiting item takes priority over the same board's round ending.
  - Each scheduled task reports its latest result as `scheduled-done`, `scheduled-failed` (failed or stopped), or `scheduled-skipped`. Scheduled rounds use the scheduled result. A result links to the open board recorded on the run when available, or to the room page if that board is closed or unavailable.
  - Board activity is held in memory, and scheduled results come from the saved schedule. The client controls visibility and dismissal. The endpoint is read-only and accepts cross-origin reads from Chrome extension origins.

## Chrome attention badge

The optional **agent-room Attention** extension shows which boards and scheduled runs need your
attention across one server. It requires Chrome 120 or later and runs directly from the
[`extension/`](../../extension/) folder.

1. In Chrome, open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked**, and
   select the checkout's `extension/` folder. Pin **agent-room Attention** from Chrome's Extensions
   menu to keep the badge in view.
2. The default server is `http://127.0.0.1:5566`. If agent-room prints a different port or host,
   open **Settings** from the popup and save that server address. Chrome asks for access when you
   configure another host. The gray `!` badge means the extension cannot reach the attention endpoint.
3. To see notification banners on macOS, open **System Settings → Notifications → Google Chrome**,
   turn on **Allow notifications**, and choose a banner or alert style. If Chrome asks to send
   notifications first, allow it. [Apple's Notifications settings guide](https://support.apple.com/guide/mac-help/mchl205da693/mac)
4. After updating the checkout, open `chrome://extensions` and click **Reload** on the extension's
   card to pick up the new files. Your settings and dismissals are saved in Chrome.

The popup lists newest items first, with the start time for scheduled runs. Click an item to open
its board, or **Dismiss** to hide that event. The default **Sticky** events are paused auto dev,
worker failures and summaries waiting for input. The default **Clearable** events are round endings
and all scheduled outcomes. Opening the popup clears those events from the badge while leaving
them readable in that popup. **None** hides and silences a kind.

Chrome polls every 30 seconds and when the popup opens. Each poll can send one notification for
new visible events. Clicking it opens the newest new item's board. The first successful poll after
startup, reload, or reconnection establishes the baseline for notifications.
