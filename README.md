# agent-room

agent-room is a collaboration platform for a human and several AI agents. You and the agents
discuss and revise ideas around shared documents and drawings, with the conversation and its
subject visible together, and a separate worker agent carries out your instructions in its own
Git worktree. It is domain-agnostic: a room is any folder, holding any kind of work. Agents run
through your installed Claude Code, Codex and Antigravity (`agy`) CLIs (and optionally Hermes Agent
`hermes` for the worker), using their existing authentication and
subscriptions.

How it works (the two harnesses, the main loop, the core protocol, the summary contract, hot reload,
current restrictions) is described in [docs/architecture.md](docs/architecture.md); current
behaviour is documented in [docs/reference/](#reference).

## Start a room

Requires Node.js 20 or newer and the installed, authenticated CLI commands for the providers you use (`claude`, `codex` or `agy`, plus `hermes` on `PATH` configured with a provider if you use Hermes for the worker).
The default sprint uses both providers; Claude also supplies new board titles.
Browser opening, the folder chooser and the Dock launcher use macOS commands.

```sh
npm install
npm start
```

`npm start` runs in dev mode (see [Working on the project](#working-on-the-project)); the Dock
app runs it too. Without dev mode, use `node src/cli.mjs`.

The browser opens the discussion screen, normally at `http://127.0.0.1:5566/__room`.
If that port is occupied, the server uses a free one and prints its address.
One server process runs several rooms, one per folder (identified by its real path, so a symbolic
link can't open a second room there). Each room has its own address, `/r/<room>/__room`, and its
own agents, worker, discussion, transcript, pages and input queue: a round in one room never
waits for another. `/__room` opens the primary room if it is open on the server, otherwise the first room. Every request names its room, and the
server serves each room's files only from inside its folder (no `../`, and no symbolic link leading
out of it). In the log, each room's lines start with `[<folder name>]`. The starting
terminal shows a log; interact with the room in the browser. When output is piped, the
address is printed without opening a browser unless `--open` or `--open-primary` is supplied.

For terminal input instead, use `npm run terminal`. There is no worker input in terminal
mode; `/docs` opens a document separately in the browser.

## A quick tour

- **The screen:** a three-zone header, a far-left Control bar for boards and local services, the
  conversation pane, and a side pane for browsing files, reviewing documents, and previewing a local
  app — see [RoomPage.md](docs/reference/RoomPage.md#the-header).
- **Boards:** sprints, workbenches, research boards, analysis boards, and brainstorms can run side
  by side in one room, with saved files and local checkpoints, beside the room's one Porch for free
  conversation — see
  [Boards.md](docs/reference/Boards.md#sprints-and-saved-files).
- **Conversation & summaries:** discussion agents take turns around your messages and produce
  agreed summaries — see [Conversation.md](docs/reference/Conversation.md#turns-and-passes) and
  [Summaries](docs/reference/Conversation.md#summaries).
- **Worker & auto dev:** a separate worker agent carries out implementation instructions in its own
  Git worktree, and auto dev can relay agreed instructions back and forth — see
  [Worker.md](docs/reference/Worker.md#worker-panel) and [Auto dev](docs/reference/Worker.md#auto-dev).

## Reference

Current behaviour is described in `docs/reference/`, one place per rule. Document behaviour changes
in the relevant file under `docs/reference/`, not in `README.md`.

| Area | Reference & main headings | Covers |
|---|---|---|
| Room page | [RoomPage.md](docs/reference/RoomPage.md) — [Header](docs/reference/RoomPage.md#the-header), [Layout](docs/reference/RoomPage.md#board-layout-and-panes), [Control bar](docs/reference/RoomPage.md#control-bar-and-services-panel), [Boards panel](docs/reference/RoomPage.md#boards-panel), [Side pane](docs/reference/RoomPage.md#side-pane-explorer-document-and-preview), [Attention API](docs/reference/RoomPage.md#attention-api), [Chrome badge](docs/reference/RoomPage.md#chrome-attention-badge) | Page URLs, header, tabs, Boards list, Peek, Explorer/Document/Preview, pointing, Focus mode, Office, Attention API and Chrome extension. |
| Boards | [Boards.md](docs/reference/Boards.md) — [Sprints and saved files](docs/reference/Boards.md#sprints-and-saved-files), [Interrupted worker recovery](docs/reference/Boards.md#interrupted-worker-tasks-and-recovery), [The Porch](docs/reference/Boards.md#the-porch), [Room types](docs/reference/Boards.md#room-types-roommd) | Sprints, brainstorms, the Porch, workbenches, research and analysis boards, checkpoints, Resume/Start fresh, interrupted worker recovery, conversions, Close and `room.md`. |
| Conversation | [Conversation.md](docs/reference/Conversation.md) — [Turns and passes](docs/reference/Conversation.md#turns-and-passes), [Summaries](docs/reference/Conversation.md#summaries) | Discussion turns, `@name`, passes, lap caps, agreed summaries and auto-summarize. |
| Providers | [Providers.md](docs/reference/Providers.md) — [Choose providers](docs/reference/Providers.md#choose-providers-and-models), [Usage and quota](docs/reference/Providers.md#usage-and-quota), [Provider health](docs/reference/Providers.md#provider-health-and-monitoring), [Agents' Chrome](docs/reference/Providers.md#agents-chrome-claude-codex-and-agy) | Provider and model selection, defaults, token/quota gauges, health/permission/capability checks, leftovers and shared Agents' Chrome. |
| Worker | [Worker.md](docs/reference/Worker.md) — [Worker panel](docs/reference/Worker.md#worker-panel), [Auto dev](docs/reference/Worker.md#auto-dev), [Merge and Close](docs/reference/Worker.md#merge-and-close), [Worktrees](docs/reference/Worker.md#the-workers-worktrees) | Worker tab, Capture UI live, Stop controls, auto dev cycles, Merge / Merge and Close / Close and Discard, rollbacks and worktrees. |
| Queue | [QueueAndSchedule.md#queue](docs/reference/QueueAndSchedule.md#queue) | Room-local board queue (`discussions/queue/`), agent-queued follow-ups, launch verification and `.continued-from`. |
| Schedule | [QueueAndSchedule.md#schedule](docs/reference/QueueAndSchedule.md#schedule) — [Delegated follow-up](docs/reference/QueueAndSchedule.md#delegated-follow-up-scheduling) | One-shot and daily research, scheduled queued boards, delegated follow-up scheduling and the quota guard. |
| Replication | [Replication.md](docs/reference/Replication.md) — [Replicate sprints](docs/reference/Replication.md#replicate-sprints-between-nodes) | Pairing peer servers, closed-sprint snapshots in `.agent-room/`, background sync and read-only peer views. |
| Local services | [LocalServices.md](docs/reference/LocalServices.md) — [MCP service](docs/reference/LocalServices.md#mcp-service-hermes), [My notes](docs/reference/LocalServices.md#my-notes), [Terminal](docs/reference/LocalServices.md#terminal) | Local MCP stdio bridge for Hermes, per-room personal notes with tags, and the loopback-only host shell. |
| Launch | [Launch.md](docs/reference/Launch.md) — [Options and commands](docs/reference/Launch.md#launch-options-and-commands), [Dock launcher](docs/reference/Launch.md#macos-dock-launcher), [Reload/Restart/Quit](docs/reference/Launch.md#reload-restart-quit-room-and-shutdown-server), [Access and limits](docs/reference/Launch.md#access-and-limits) | CLI flags, slash commands, macOS Dock app, Reload/Restart/Quit/Shutdown and access/security limits. |

## Working on the project

Read [AGENT.md](AGENT.md) for contribution rules, [docs/architecture.md](docs/architecture.md)
for the design (including [hot reload and dev mode](docs/architecture.md#hot-reload-and-dev-mode)),
and [docs/maps/README.md](docs/maps/README.md) for the domain maps of the code. The agent rulebooks
apply only to agents started by the room in their respective roles; they are not instructions for
someone editing agent-room's source.

See [AGENT.md](AGENT.md) (rule 6) for the fast/slow test suites and `AGENT_ROOM_TEST_READONLY=1`.
`npm test` also runs the TypeScript check of opted-in JavaScript; in the fast suite, a test running
longer than 60 seconds fails by name, and a whole run longer than 10 minutes (for example one kept
alive by a leaked timer or socket) stops with an error and a non-zero exit without updating
`test/slow.txt` or `test/.timings.json`. Tests exercise provider arguments with fake runners, round
logic, HTTP endpoints, settings persistence across CLI restarts, and screen/terminal coordination;
they do not establish live provider access or browser appearance.

For unfinished decisions, historical designs and deferred research, start at
[the discussions index](discussions/README.md).
