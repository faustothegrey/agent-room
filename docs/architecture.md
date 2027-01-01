# agent-room architecture

agent-room is a **collaboration platform for a human and several AI agents**. The User and the
agents discuss and revise ideas around shared documents and drawings, with the conversation and
its subject visible together, and a separate worker agent carries out the User's instructions.
It is **domain-agnostic**: a room is any folder, and the work in it can be code, writing, designs
or anything else the agents can read and write.

This page describes the current design. Domain maps of the code as it is today are in
[`docs/maps/`](maps/README.md); current operating behaviour is in [`docs/reference/`](../README.md#reference)
(indexed from the [README](../README.md)); open decisions and design history are in
[`discussions/`](../discussions/README.md).

On disk (folders, saved files, storage keys), "discussion" is the old general name for a board.

## Two harnesses

Here "harness" means a deterministic engine wrapped around the agents' semantic work. agent-room
has two of them, and this page always says which one it means.

- **Provider CLI harness** (Claude Code's `claude`, OpenAI's `codex`, Google's Antigravity `agy`): **required**. It gives the
  model its basic means of acting on its environment: reading and writing files, running
  commands, searching the web, its own session memory. agent-room runs your installed,
  authenticated CLIs, on your own subscriptions.
- **Room harness** (agent-room itself, the orchestrator): steers those CLIs and makes use of what
  they can do. It runs the conversation (turn order, passes, the turn cap, summaries), the
  worker queues and worktrees, the browser screen, checkpoints and optional replication.

The core capability an agent needs is the full agent CLI. Git is needed only for the worker (its
worktree, below) and for replication between servers.

![System context: the User, agent-room, the provider CLIs, the room's folder and optional peer servers](diagrams/c4-context.svg)

![Containers and components: the room harness's modules, the provider CLIs, storage and external systems](diagrams/c4-containers.svg)

One Node process serves several rooms, one per folder. Its source modules:

| Module | Role |
|---|---|
| `src/cli.mjs` | Arguments, the server's rooms, each room's input queue, Reload, Restart, Quit room, Shutdown. Never reloaded. |
| `src/room.mjs` | The main loop: turns, unseen messages, passes, the summary procedure, closing statements and transcript append. |
| `src/ui.mjs` | Room setup, command routing, logging, launch integration and screen coordination. |
| `src/settings.mjs` | Agent and worker spec parsing, settings validation, scope planning, shared defaults (`~/.config/agent-room/defaults.json`) and primary room (`~/.config/agent-room/primary-room.json`); reloaded with the room. |
| `src/board-kinds.mjs` | Board-kind and room-type policy table (markers, display names, rulebooks, worker/agent/summary/schedule/replication flags, the round auto-summary rule, creation, conversions, move eligibility and browser eligibility). |
| `src/boards.mjs` | Sprint, brainstorm, research, analysis and workbench lifecycle, closing, and session capture/restore (reads worker Git/worktree facts through `lanes.mjs`'s `workerFacts` port, and worker tasks, holds and the Worker tab's log through `workshop.mjs`'s `boardsWorkshop` port); reloaded with the room. |
| `src/checkpoints.mjs` | Local checkpoint and closed-board storage under `~/.local/state/agent-room/paused/`; reloaded with the room. |
| `src/scheduler.mjs` | Research schedule storage, quota guard and scheduled run execution (the per-workshop timer lives in `src/ui.mjs`). |
| `src/queue.mjs` | Room-local Boards board queue: reads Markdown files in `discussions/queue/`, keeps UI order and pending launch state in `~/.local/state/agent-room/queues/`, watches for new files, verifies confirmed text on Start, and launches queued boards through Boards; reloaded with the room. |
| `src/monitor.mjs` | Quota, provider and process monitoring, health and prompt tests. |
| `src/workshop.mjs` | Worker queues, recovery and task execution, workbench instructions, auto dev and summary checks; reloaded with the room. |
| `src/lanes.mjs` | Worker worktrees, Git snapshots, merge/discard/catch-up actions, Boards-facing `workerFacts` port, worker information, test reports and branch diagrams; reloaded with the room. |
| `src/agents.mjs` | Provider adapters (Claude, Codex, agy): one CLI process per turn, launch flags, sessions, usage parsing, the record of running programs. |
| `src/docs.mjs` | Reloadable facade for screen and document routes and live events. |
| `src/docs-routes.mjs`, `src/docs-http.mjs`, `src/docs-files.mjs`, `src/docs-next.mjs` | Room endpoints, document viewer, file and library HTTP routes, terminal picker, built page assets and build version. |
| `src/screen-events.mjs`, `src/contract.d.ts` | Live SSE event helpers, room/message view shaping and the browser–server TypeScript contract. |
| `web/` | React and TypeScript room page, styles and component tests; Vite builds it into `web/dist/`. |
| `src/host-shell.mjs` | The Terminal pane's shell (this computer only): token endpoint, WebSocket, host-only checks and shell lifetime. |
| `src/replicate.mjs` | Optional replication of boards to peer servers (`--node`, `--peer`). |
| `src/usage.mjs` | Token totals and the optional quota meter. |
| `src/instructions.mjs` | Prompt builders and the instruction catalog displayed in the Instructions panel (the one source the runtime and the Instructions panel both read for discussion, worker, closing-statement and title-generation prompts). |
| `src/mcp.mjs` | Local MCP stdio service (`list_rooms`, `list_boards`, `read_board`, `open_board`, `send_message`, `get_usage`, `list_board_queue`, `read_queued_board`) for listing, reading, opening, and messaging boards, reading the board queue, and checking cached usage. |
| `src/notes.mjs` | The Notes pane: the User's own notes, kept on this computer only, never replicated nor shown to agents; served to the room's own Host and Origin (`ownHost` in `host-shell.mjs`). |

The server coordinator loads each area with the current Reload tag and binds explicit callbacks for room state and cross-area operations. Board, workshop, lane, scheduler, queue and monitor modules do not import the coordinator; shared room, workshop and server state—including timer and watcher handles—stays with the running contexts and hub. An operation already in flight can finish with the callbacks it started with.

```mermaid
flowchart LR
  CLI[cli.mjs: rooms and input] --> UI[ui.mjs: coordinator]
  UI --> B[boards.mjs: lifecycle and session capture]
  B --> CP[checkpoints.mjs: local checkpoint & closed store]
  UI --> W[workshop.mjs: worker queues and auto dev]
  UI --> L[lanes.mjs: worktrees and Git actions]
  UI --> S[scheduler.mjs: schedule and quota guard]
  UI --> Q[queue.mjs: Boards board queue]
  UI --> M[monitor.mjs: quota and provider health]
  UI --> D[docs modules: HTTP and events]
  B -. callbacks .-> UI
  W -. callbacks .-> UI
  L -. callbacks .-> UI
  S -. callbacks .-> UI
  Q -. callbacks .-> UI
  M -. callbacks .-> UI
```

The single Node server serves the built room page (see [Page URLs and bookmarks](reference/RoomPage.md#page-urls-and-bookmarks) for `/__room` and `/__next` redirects). `npm start` builds and watches `web/` in the background. A direct start builds when the page is missing or older than its sources; build failure leaves the server running. Open pages compare the built-asset version on the room event stream after a rebuild or Reload.

## Hot reload and dev mode

Edits outside `cli.mjs`, `host-shell.mjs` and `notes.mjs` can be loaded with Reload; all rulebooks are reread too. A failed load
leaves the previous code running. `cli.mjs`, `host-shell.mjs` and `notes.mjs` changes require Restart. The browser page is built from `web/`; after a Reload, open pages refresh when the built assets changed.

**Dev mode** (`--dev`, part of `npm start` and so of the Dock app) reloads by itself whenever a
module in `src/` or a rulebook is saved, as if you had pressed Reload: the conversation continues,
and the page refreshes only when its own code changed. Dev mode also builds the React shell in the background at startup and rebuilds it when files under `web/` change. `npm run build:web` builds it manually; direct `node src/cli.mjs` builds it before startup when the build is missing or older than the web sources. A failed build is reported and does not prevent the room from starting; without the build dependencies a missing build remains unavailable.

The page uses `web/src/legacy.css` and `web/src/layout.css` for its layout: the three header zones, the services rail, the Boards panel, the discussion header with its status line (on the Worker tab the worker's state, and the closing phase), the chats and composers, and the Explorer / Document side pane.

Builds write a staging directory first and swap it into `web/dist/` only on success; a build failure is reported without stopping the existing room. During the two-rename swap, an external build can briefly leave the directory absent and a request can receive a missing-build response. Old assets are not kept: an open page can receive a 404 for an old asset after a rebuild. A separate web-version field on the room event stream refreshes it after a dev rebuild or Reload when the build changed; if that signal is missed before the page connects, reload manually. Saving `cli.mjs` shows a reminder to
Restart instead. Saving `host-shell.mjs` or `notes.mjs` also needs Restart, but the save fires a
reload that silently leaves those two modules unchanged, with no reminder. Restart keeps dev mode. Saves by anyone count, including the worker's or another
agent's edits to agent-room itself, and a `git merge` into the checkout the server runs from; a
half-finished save that doesn't load leaves the previous code running.

### How hot reload works

agent-room is split into a part that never reloads and a part that reloads wholesale. The part
that never reloads is `src/cli.mjs`: it owns the arguments, the server's rooms, each room's
context (`ctx`) and input queue, and the Reload, Restart and Quit commands; changes there need
Restart. The reloadable part is `src/ui.mjs` and the modules it loads, which Reload swaps between
rounds.

The swap works around Node's module cache. A static `import './ui.mjs'` is cached forever, so an
edited file would keep exporting its old values. Instead `cli.mjs` loads ui.mjs with a dynamic
import that carries a fresh query string, `await import('./ui.mjs?v=<millis>')`: the `?v=` makes
each load a different module to the loader. The tag is `Date.now()` at every Reload (and each
room's first load), so each reload is a fresh module. `ui.mjs`'s `load()` then imports the other
modules with the same tag — `instructions.mjs`, `agents.mjs`, `room.mjs`, `docs.mjs`, `usage.mjs`,
and `replicate.mjs` under `--node` — so the whole set comes in fresh together. `load()` also loads `board-kinds.mjs`, `boards.mjs`, `checkpoints.mjs`, `lanes.mjs`, `workshop.mjs`, `scheduler.mjs`, `queue.mjs` and `monitor.mjs` with the same tag. `docs.mjs` forwards its tag to `screen-events.mjs`, `docs-files.mjs`, `docs-routes.mjs`, `docs-http.mjs` and `docs-next.mjs`, so those helpers and routes reload too. The runtime path
never uses a static import for these, because a static import of a local module stays cached and a
reload would silently miss it.

Two modules are excluded by that rule and need Restart like `cli.mjs`: `host-shell.mjs` and
`notes.mjs`, the Terminal and My notes services. They are statically imported by `docs-routes.mjs` (and the upgrade export by `docs.mjs`) without a
version tag, so a reloaded `docs.mjs` still resolves them to their cached instances: the tag
applies only to the module it is written on, never to that module's own static imports.

What must survive a reload is not in a module at all: it lives in each room's `ctx`, owned by
`cli.mjs`, so it is untouched by which module version is current — the conversation state (the
transcript and seen-message positions), the provider sessions, the transcript file path, the
viewer server and its clients, the worker queue and worktree, and the usage totals. `load()` builds
a fresh room on top of the existing `ctx` and returns only the parts that can change; `cli.mjs`
merges them back with `Object.assign`. A load that fails throws before anything is merged, so the
previous code keeps running and the rooms report the error.

The agent rulebooks are not modules. They are layered `.md` files (`rulebooks/citizenship.md`,
`rulebooks/group-chat.md` and `rulebooks/discussing.md` joined for sprint and brainstorm agents;
`rulebooks/citizenship.md`, `rulebooks/group-chat.md` and `rulebooks/researching.md` joined for
research board agents; `rulebooks/citizenship.md`, `rulebooks/group-chat.md` and
`rulebooks/analyzing.md` joined for analysis board agents; `rulebooks/citizenship.md`,
`rulebooks/group-chat.md` and `rulebooks/porch.md` joined for Porch agents; `rulebooks/citizenship.md` and
`rulebooks/worker.md` joined for the worker)
reread from disk with `readFileSync` on every load, so an edit to any layer is picked up by the
same Reload with no cache-busting.

The prompt templates in `instructions.mjs` need the same freshness, but the turn logic in
`room.mjs` and `agents.mjs` calls them through a static default import. The two are bridged by a
default-parameter pattern: `createRoom(agents, state, instr = defaultInstructions)` and
`claudeTitle(..., instr = defaultInstructions)` take the instructions as an argument. `ui.mjs`
loads the version-tagged copy (`const instr = await import('./instructions.mjs?v=…')`) and passes
it in, so the prompts reload with everything else, while the static import serves only as the
fallback for the Instructions page when no room has loaded a copy yet.

Reload itself is a message through the input queue. `/reload` (and dev mode's watcher) imports the
new `ui.mjs` once, swaps it into `cli.mjs`'s `ui`, and pushes `{ reload }` into every room's
queue. Each room applies it between its own rounds, never mid-turn: a room busy in a discussion
finishes the round with the code it started with, and only the next round uses the new code. The
browser page is built separately from `web/`; Reload compares its built-asset version and refreshes
open pages when it changes, keeping what was typed.

Dev mode (`--dev`, part of `npm start`) wraps this in a watcher: `fs.watch` on `src/` for `.mjs`
files and on `../rulebooks/` for `.md` files, debounced 300 ms so an editor's burst of save events
collapses into one reload. A save to `cli.mjs` is not reloaded — the room prints "Restart to apply
it" — because the one file the watcher cannot swap is itself.

## The main loop

The main loop is `round()` in `src/room.mjs`. When the User sends a message (optionally starting
with `@name` to address one agent):

1. The message is appended to the transcript.
2. The selected agents take turns in order, at most eight turns (`MAX_TURNS`). Each turn is a
   separate CLI process that resumes that agent's own session and is sent only the messages it
   has not yet seen (plus, on its first turn, an introduction and the discussion's briefing).
   Agents never talk to each other directly: every message goes through the transcript.
3. A reply of exactly `PASS` (or `PASS.`) counts as a pass; any other reply resets the count.
4. The round stops when every selected agent has passed in a row, when a turn fails (its error
   is shown to the User and never sent to agents), or when the cap is reached ("turn cap
   reached").

Consecutive passes are a stopping rule, not proof of agreement; reaching the cap is not proof of
failure.

What the loop needs from an agent's CLI, before any instruction it is given: headless turns, a
usable reply and a resumable session. To end by passes, it also needs instruction-following good
enough to use the `PASS` protocol. Usage data is optional.

**After a round** (`runRound()` in `src/ui.mjs`):

1. If no turn failed, and an agent spoke or auto dev is deciding, the room runs an **automatic
   summary** (`summary()` in `src/room.mjs`; see [Summary contract](#summary-contract)).
2. The round is committed to the replication store, when replication is on.
3. The sprint's checkpoint is saved (sprints only, not brainstorms), so Resume and
   Restart can continue it.
4. If auto dev is running, the agreed summary's `Outcome:` line decides whether to send the next
   instruction to the worker, finish, or pause for the User.

A round with no summary (only passes, or a failed turn) still gets steps 2 and 3; a failed turn
pauses a running auto dev.

![One discussion round as a sequence: the User's message, the agents' turns, the stopping rules and the steps after the round](diagrams/discussion-round-sequence.svg)

A reply counts as a pass after trimming whitespace. A message starting with an unknown `@name` is
rejected before it is recorded.

## How the room harness steers the CLIs

The room harness has two ways to steer a provider CLI today:

- **Launch flags**, set in `src/agents.mjs` on every turn: which tools exist and which are
  pre-approved, the sandbox, the model, session resumption.
  - Claude (`claude -p`): tools are listed explicitly with `--tools` and pre-approved with
    `--allowedTools` (including `mcp__agent_chrome__*`). `--mcp-config` wires the shared
    `bin/agent-chrome-mcp` launcher (`AGENT_ROOM_CHROME=1`) and `--strict-mcp-config` drops all
    other MCP servers and claude.ai connectors; `--chrome` is not used.
  - Codex (`codex exec`): `sandbox_mode="danger-full-access"` (no sandbox), live web search,
    `-c` overrides disabling `features.apps`, `features.computer_use`, `features.browser_use`,
    `features.browser_use_external`, and the `cua_repl` and `node_repl` MCP servers (keeping the
    normal `CODEX_HOME`), and `mcp_servers.agent_chrome` pointing to `bin/agent-chrome-mcp` with
    `AGENT_ROOM_CHROME=1`.
  - agy (`agy --output-format json`): `--dangerously-skip-permissions` and `AGENT_ROOM_CHROME=1`
    (activating the User's global `agent-chrome` MCP entry when installed); the session is a
    conversation ID, resumed with `--conversation`.

Each turn's CLI process is recorded in `~/.local/state/agent-room/programs/<pid>.json` while it
runs, so that programs left over after a crash or Restart can be found.
- **Role instructions**: the rulebooks, sent as system-level instructions on every turn
  (`--append-system-prompt` for Claude, `developer_instructions` for Codex; agy has no such
  option, so they go at the head of its prompt on its first turn and whenever they change), plus prompts the
  room harness adds to a turn (the introduction, the briefing, the summary format, auto dev's
  outcome line).

![One agent turn for each provider: command, session, instructions, tools and output](diagrams/agent-turn-providers.svg)

A third way is possible but not used: the room harness could add **tools of its own** (for
example through `--mcp-config` or a provider's equivalent). agent-room adds none today.

### Role instructions and Agent Skills

- **Role instructions** are agent-room's own protocols, layered from `.md` files:
  `rulebooks/citizenship.md` + `rulebooks/group-chat.md` + `rulebooks/discussing.md` for
  the sprint and brainstorm agents, `rulebooks/citizenship.md` + `rulebooks/group-chat.md` +
  `rulebooks/researching.md` for research board agents, `rulebooks/citizenship.md` +
  `rulebooks/group-chat.md` + `rulebooks/analyzing.md` for analysis board agents, `rulebooks/citizenship.md` +
  `rulebooks/group-chat.md` + `rulebooks/porch.md` for Porch agents, and
  `rulebooks/citizenship.md` + `rulebooks/worker.md` for the worker, plus the per-turn prompts
  above. They are always loaded, on every turn.
- **Skills** are optional [Agent Skills](https://agentskills.io/specification) packages from the
  provider or the User. agent-room ships none; a Claude agent can use the ones its CLI finds
  (the `Skill` tool is allowed). Skills are usually loaded on demand, so rules that must always
  apply stay in the role instructions. Role instructions may later become skills packages, for
  more complex scenarios; that would first need checking how each provider loads them.

## Core protocol

These behaviours are needed for the main loop to work reliably, so every agent taking part is
asked to follow them from its first turn:

1. Reply only as yourself; never write lines for others.
2. Reply exactly `PASS` when you have nothing to add.
3. Give one final text reply per turn; don't wait for input.
4. Follow the summary format and its specification exactly.

These are **instructions**: the role instructions encourage them, but nothing can guarantee
them. The code recognizes `PASS` / `PASS.` and the summary fields auto dev needs; it can't check
that an agent really had nothing to add, nor that a summary's content is right.

## Current restrictions

These are implementation facts today; changing any of them is a separate decision.

- **Every agent can run commands.** Claude agents, discussion and worker alike, get pre-approved
  `Bash`, file tools, web search and fetch, sub-agents, skills and the look-and-click Chrome tools.
  Codex runs with no sandbox and agy with `--dangerously-skip-permissions`.
- **Full filesystem access.** Agents can read and write any path. Keeping discussion agents'
  writing inside the active board's folder is an **instruction**, not a sandbox.
- **The worker needs Git** for every task, not only coding ones: it always works in a Git
  worktree of the room's repository. Without a Git repository with at least one commit, the
  worker is disabled; sprints work as usual. A worktree separates working copies; it is not
  a sandbox.

## The worker and auto dev

Each sprint has its own worker **lane**: a worker session, a queue and a worktree
`<repo>.workers/<name>/` on the branch `worker/<name>`, created at its first instruction. A
brainstorm, and a task sent before a sprint's first message, use `<repo>.worker/` on
`worker/main`. When `room.md` sets `repo: <relative-path>` to a Git repository in a subfolder of
the room, worktrees are created beside that repository and the worker's `cwd` is the top of its
worktree, while discussions, brainstorms, notes and `discussions/queue/` stay in the room's root
(outside that repository). A lane runs one task at a time, in the order sent; at most two tasks run at once in
a folder (`PARALLEL_WORKERS`). Uncommitted edits left by a task hold its lane until their origin
resolves them. agent-room's own code only adds worktrees and fast-forwards a lane with nothing of
its own; it never merges: the User reviews and merges into `main`. Worker reports task and
rollback transitions through `workshopBoards`, while Boards owns and saves those records.

**Auto dev** (`/autodev`, browser screen only) sends the latest agreed summary's instruction to
the worker; the worker's reply opens a round as a "Worker report", and the summary that follows
ends with `Outcome:` SEND (the next instruction), FINISH or WAIT FOR USER. At most five worker
cycles per start (`AUTO_DEV_CYCLES`). Anything unexpected, or the User typing, pauses it.

![The worker and auto dev: one instruction from queue to merge, and auto dev's cycle with its pause reasons](diagrams/worker-and-auto-dev.svg)

<a id="board-switch"></a>**Board switch while work is in flight (verified by tests).** A task keeps the owner, label, transcript and worktree it was queued with, so work from board A that finishes after the User switches to board B: writes its prompt, reply or failure only to A's transcript (`appendToTranscript`'s origin path); puts its Worker tab entry under A's owner (`origin` and `owner` are A's, so B's Worker tab doesn't show it); starts no report round and no auto-merge on either board (`runWork` builds a report only while `isCurrentOwner()`, and `pumpLane` calls `reportBack` only if `workshopBoards.showsBoard(t.origin, t.owner)`); and on a failure offers no Retry and leaves B's own running auto dev untouched (no `retryFailure`, no pause). A's run object stays detached as it was (Boards' switch calls Workshop's `endBoardWork`, which sets `ctx.autoDev = null`; nothing resumes it). Coverage in `test/workshop.test.mjs`: "runWork keeps originating board worktree, worker session, and report destination after a board switch during lane preparation" (switch before the turn), "a worker failure that completes after a board switch …" (the worker turn held, then failed with `entry.error`, while B runs its own auto dev), "a workbench reply that completes after a board switch …" (a workbench send held at the worker turn); both switch through `endBoardWork`, and "reportBack waits until pumpLane cleanup completes … and skips after board switch" (switch after the reply, while lane cleanup is held; a synthetic owner change, seen through its fixture's `showsBoard`, that leaves the old run on the context, so it tests the owner check itself). These are the contract the shared-`ctx` refactor keeps.

## Sprints: lifecycle and storage

A sprint's folder, `discussions/<date>-<title>/`, is created at its first message, with its
transcripts in `transcripts/`. A checkpoint on this computer after every round lets Resume and
Restart continue the same sessions; Start fresh begins new sessions from the handoff, notes and
latest summary. Sprints can be moved to `archive/` or `deferred/`. A **research board**
(`/research`) also lives in `discussions/<date>-<title>/` with a `.research` marker file that
saves its kind (Feasibility, Deep, Theoretical, or Deep · Theoretical; chosen with its first
message): its agents receive the researching rulebook and an intro naming the kind, rounds run up
to 30 laps on a Deep board and 6 otherwise, with no automatic summary
(manual `/summary` works), there is no Worker tab or auto dev, Close writes `closing-statement.md`,
and it can be scheduled in **Schedule** or deleted once closed. An **analysis board** (`/analysis`)
also lives in `discussions/<date>-<title>/` with a `.analysis` marker file: its agents receive the
analyzing rulebook (covering source analysis and the room's `knowledge/` base), rounds run up to 10
laps with no automatic summary (manual `/summary` works), there is no Worker tab or auto dev, Close
writes `closing-statement.md`, and it can be deleted once closed. A room's root may hold `room.md`
with YAML front matter (`type: data-analysis` declares a data-analysis room; absent or any other
type is an app room). `room.md` also marks a folder as an existing room for **Open room in folder…**
(which opens it directly without modifying the file); folders with `discussions/` or `brainstorms/`
but no `room.md` offer to add `type: app` or open without it, while folders with neither open from
the page only through **Create room**, which writes `room.md` (so the folder must be writable).
Opening from the terminal, Restart and Resume still work without `room.md` and never write it. When
`room.md` exists, every discussion agent is told in its first prompt to read it as context. App rooms do not offer new Analysis boards; data-analysis rooms start on a new
Analysis board, offer only Analysis, Research and Brainstorm for new work, refuse `/new` and
`/workbench`, and convert brainstorms and research boards into analysis boards (`/convert … analysis`,
removing `.research` and writing `.analysis`) instead of sprints. A **workbench** (`/workbench`)
is a special kind of sprint (worker only, no agents): it lives in `discussions/<date>-<title>/`
with a `.workbench` marker file.
A brainstorm has its own folder, `brainstorms/<date>-<title>/` (transcripts, drawings), and
checkpoint, sends no worker tasks, and can be turned into a sprint (keeping agent sessions) or
into a research board (`/convert … research`, adding `.research` and starting fresh sessions with
the researching rulebook), which moves its folder to `discussions/`.
The **Porch** is the room's one permanent board, in `porch/` (also its reference and checkpoint key).
Its state is a brainstorm's plus `porch: true`, so it shares the brainstorm paths; `openPorch` in
`src/boards.mjs` opens one at a time per folder, so there is never a second. New conversation
(`/fresh porch`) keeps map and chat in step through that one checkpoint file: during the map update it
also holds the map's earlier text (`mapBefore`), put back if the update fails or is cut off, and
replacing it with a `fresh` checkpoint is what makes the new conversation exist.
The per-kind and per-room-type policy table (markers, display names, rulebooks, worker/agent availability,
creation, conversions, Close/Cancel/Peek/Delete eligibility, and Move eligibility — `archive`, `defer`, `makeActive`) lives in `src/board-kinds.mjs`
and is sent to the browser as `boardPolicy` on `Room` (`src/contract.d.ts`); per-kind round lap
limits remain in `src/room.mjs`.

![Sprint lifecycle: unstarted, open, brainstorm, Resume, Start fresh, and moving to archive or deferred](diagrams/discussion-lifecycle.svg)

![Storage map: every file and folder agent-room or its agents read or write, and who](diagrams/storage-map.svg)

## Replication (optional)

With `--node` and `--peer`, each closed non-workbench board under `discussions/` (sprints, research boards and analysis boards) in the launch room is saved as a Git commit
in `<root>/.agent-room/store.git` (not the project's repository) and sent to paired peer servers,
which check it and show it as a read-only snapshot. Peer files are never merged into a working
board.

![Replication: capture, transfer, validation, publication and acknowledgement between paired nodes](diagrams/replication.svg)

## Summary contract

Summaries are what keep a long discussion manageable: the User, auto dev and Start fresh all rely
on them. The summary format is part of the room harness (prompts in `src/room.mjs` and
`src/ui.mjs`), not of a rulebook. This section describes the current structure; it may be revised
in future if ever needed, with extreme care.

**The procedure (enforced).** `summary()` in `src/room.mjs`: the drafter rotates from one summary
to the next. Writing or revising a version counts as accepting it; the summary is agreed when
every other agent then replies `PASS` to it. Each agent gets at most three turns
(`SUMMARY_TURNS_EACH`).

![The summary procedure: drafter rotation, agreement and the empty, failed and not agreed outcomes](diagrams/summary-procedure.svg)

**The format agents are asked to follow (contract).** `summaryFormat` in `src/instructions.mjs`:

```text
**Agreed**
- …
**Disputed**
- the point: each side's view, by name
**Open**
- the point: what it waits for: a User decision, a check, a worker report
Put a disagreement under Disputed only; under Open, don't repeat the Next step question.
**Next step**
- Answer: a question / Send to the Worker: "the instruction, word for word" / Do: an action of the User's own
**Later**
- the remaining actions in order, one short line each, each saying what it waits for
```

Empty sections are left out; at most eight points under Agreed, Disputed and Open; Next step holds
exactly one action for the User. An instruction for the worker is kept until the User confirms
it was sent, replaced or withdrawn, quoted word for word when it is the Next step (in a
sprint, its full text is also kept in the sprint's `pending-instructions.md`).

While auto dev runs, `autoDevTask` in `src/workshop.mjs` adds a last line: `Outcome: SEND`,
`Outcome: FINISH` or `Outcome: WAIT FOR USER`. While it is paused, `pausedTask` allows only
`FINISH` or `WAIT FOR USER`.

**What the code parses.** It checks form, not content:

- `PASS` (`isPass()` in `src/room.mjs`) for acceptance;
- the instruction under the **Next step** heading, either in `Send to the Worker: "…"` or as
  one contiguous `>` block quote after a line holding only `Send to the Worker:`, its `>`
  prefixes removed (`summaryInstruction()` in `src/workshop.mjs`);
- the summary's last line, `Outcome: …` (`summaryOutcome()` in `src/workshop.mjs`).

**What happens on failure.**

- No agreement within the turns: the last version is shown, marked **not agreed**; auto dev
  pauses.
- An instruction that can't be read reliably (outside Next step, more than one, neither quoted
  nor block-quoted, no closing quotation mark, a block quote broken by unquoted lines, empty): it is never sent, and the reason is shown.
- A missing or unknown `Outcome:` line while auto dev runs: the run pauses, with the reason.
- A failed summary turn: the summary stops; auto dev pauses.

**Tests.** `test/room.test.mjs` (passes, drafter rotation, agreement, not agreed, empty, failed)
and `test/ui.test.mjs` (`summaryInstruction`, `summaryOutcome`, auto dev's decisions).

How changes to the format are reviewed is a separate, open decision.
