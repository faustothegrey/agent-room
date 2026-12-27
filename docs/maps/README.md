# Domain maps (as-is)

The top map shows agent-room's main loop: a room starts, a round runs, and its result reaches the room page or the worker. Use the domain links below to open each domain's map; detailed prose and sequence diagrams live in [docs/architecture.md](../architecture.md).

```mermaid
flowchart LR
  ServerHost["ServerHost<br/>Boots rooms & queues input"]
  RoomWiring["RoomWiring<br/>Joins domains & routes commands"]:::join
  Boards["Boards<br/>Kind policy, lifecycle & checkpoints"]
  Conversation["Conversation<br/>Runs rounds & summaries"]
  Providers["Providers<br/>Runs provider CLIs & usage"]
  Worker["Worker<br/>Queues, auto dev, worktrees & merges"]
  RoomPage["RoomPage<br/>HTTP/SSE server & browser shell"]

  ServerHost -->|boots & queues input for| RoomWiring
  RoomWiring -->|opens, saves & closes| Boards
  RoomWiring -->|runs rounds & summaries in| Conversation
  Conversation -->|runs CLI turns via| Providers
  RoomWiring <-->|streams state & takes actions from| RoomPage
  RoomWiring -->|dispatches tasks & merges to| Worker
  Worker <-->|exchanges facts & holds with| Boards

  classDef join stroke-dasharray: 5 5
```

## Domains

- [ServerHost](ServerHost.md) — boots the Node process, tracks open rooms and input queues, and handles Reload, Restart, Quit, Shutdown and web builds.
- [RoomWiring](RoomWiring.md) — joins reloadable domains, routes slash commands and HTTP requests, combines attention items, and publishes assembled room state.
- [Conversation](Conversation.md) — runs multi-agent discussion rounds and summary or closing-statement agreement using the prompt catalog and layered rulebooks.
- [Providers](Providers.md) — runs provider CLIs, owns model catalogs, records live programs, tracks token and quota usage, and runs health checks.
- [Settings](Settings.md) — validates agent and worker choices, determines where changes apply, and reads and writes shared defaults.
- [Boards](Boards.md) — owns board-kind policy per room type, board folders, lifecycle, session capture/restore, conversions, rollbacks and research lap stats.
- [Checkpoints](Checkpoints.md) — stores and lists local board checkpoints, closed markers and merged-work records from plain room roots.
- [Worker](Worker.md) — owns per-board worker queues, auto dev cycles, waiting state, Git worktrees, branch diagrams and lane merge/discard actions.
- [Schedule](Schedule.md) — stores scheduled research tasks, guards due runs by prompt health and quota floor, and evaluates delegated follow-up schedules.
- [Queue](Queue.md) — reads Markdown queued boards in `discussions/queue/`, tracks order and pending launch state, watches for new files, and launches confirmed boards.
- [RoomPage](RoomPage.md) — bridges the server–browser boundary over HTTP and SSE, renders board documents on the server, and runs the React room page.
- [Replication](Replication.md) — captures closed non-workbench boards into an immutable Git store, pairs peer servers and serves read-only snapshots.
- [LocalServices](LocalServices.md) — provides three independent local-only services: personal notes, host terminal shell and local MCP stdio bridge.

See [docs/architecture.md](../architecture.md) for the full design and [docs/agent-room-design-guidelines.md](../agent-room-design-guidelines.md) for the mapping rules.
