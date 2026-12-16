# Domain maps (as-is)

These maps show agent-room's code as it is today, including its current tangles, so each refactoring step can check its boundaries. Mermaid boxes are not clickable in the viewer — use the page links under each diagram to open a domain's map; detailed prose and sequence diagrams stay in [docs/architecture.md](../architecture.md).

```mermaid
flowchart LR
  subgraph Server["Server (Node process)"]
    ServerHost["ServerHost<br/>Boots rooms & queues input"]
    RoomWiring["RoomWiring<br/>Joins domains & routes commands"]:::join
    Conversation["Conversation<br/>Runs rounds & summaries"]
    Providers["Providers<br/>Runs CLIs, usage & health"]
    Schedule["Schedule<br/>Timed research & quota guard"]
    Queue["Queue<br/>Room-local board queue & launch"]
    LaneActions["LaneActions<br/>Merge, discard, catch-up & workerInfo"]
    subgraph Core["Boards ↔ Workshop (narrow ports, one ctx)"]
      Boards["Boards<br/>Kind policy, lifecycle & checkpoints"]
      Worker["Worker<br/>Queues, auto dev & holds"]
    end
    DocsServer["DocsServer<br/>HTTP routes, doc rendering & SSE"]
    Checkpoints["Checkpoints<br/>Local checkpoint & closed store"]
    Replication["Replication<br/>Publishes & receives snapshots"]
    LocalServices["LocalServices<br/>Notes, Terminal & MCP"]
  end

  subgraph Browser["Browser (React page)"]
    RoomPage["RoomPage<br/>Screen UI, viewer & actions"]
  end

  ServerHost -->|loads & queues input for| RoomWiring
  RoomWiring -->|runs rounds via| Conversation
  RoomWiring -->|runs turns & checks via| Providers
  RoomWiring -->|ticks & routes /__schedule to| Schedule
  RoomWiring -->|watches & routes /__queue to| Queue
  RoomWiring -->|routes merge, discard & catch-up to| LaneActions
  Schedule -->|starts or resumes research via| Boards
  Queue -->|starts & checks acceptance via| Boards
  Schedule -->|checks prompt health & quota via| Providers
  LaneActions -->|closes & clears sessions via| Boards
  LaneActions -->|locks, holds & broadcasts via| Worker
  Worker -->|reads board facts & saves progress via| Boards
  Boards -->|asks tasks, holds & worker sessions via| Worker
  Worker -->|appends worker reports via| Conversation
  RoomWiring -->|wires ports & helpers for| Core
  RoomWiring -->|emits state & boardPolicy to| DocsServer
  DocsServer <-->|"streams SSE & takes HTTP/WS commands"| RoomPage
  Boards -->|stores checkpoints & closed state in| Checkpoints
  Boards -->|publishes closed snapshots to| Replication
  RoomPage -->|opens Notes & Terminal via| LocalServices
  LocalServices -->|lists rooms & boards from| Boards

  classDef join stroke-dasharray: 5 5
```

## Domains

Use these links to open each domain's map:

- [ServerHost](ServerHost.md) — boots the server, holds room contexts and input queues, and runs Reload, Restart, Quit, Shutdown and web builds.
- [RoomWiring](RoomWiring.md) — joins every reloadable domain, routes commands and HTTP requests, combines `attentionItems`, owns the schedule timer wiring, and publishes assembled state.
- [Conversation](Conversation.md) — runs one discussion round and summary agreement using the prompt catalog and layered rulebooks (still holds per-kind lap limits).
- [Providers](Providers.md) — runs provider CLIs (`claude`, `codex`, `agy`, `hermes`), owns provider model catalogs, tracks live programs, token totals, quota gauges and provider health.
- [Boards](Boards.md) — owns board-kind policy (`board-kinds.mjs`), board folders, lifecycle, session capture/restore, conversions, rollback requests, research lap stats, and Schedule's, LaneActions', and Workshop's narrow Boards ports.
- [Checkpoints](Checkpoints.md) — stores and lists local board checkpoints and separate closed-board markers (`src/checkpoints.mjs`, takes plain room roots).
- [Worker](Worker.md) — owns per-board worker queues, auto dev cycles, `waitingState`/`waitingAttention`, Git worktrees, branch diagrams, and `LaneActions` (`src/lanes.mjs`, connected via narrow Boards and Workshop ports).
- [Schedule](Schedule.md) — stores scheduled research tasks, checks prompt health and the quota guard, and requests runs through Boards' narrow interface.
- [Queue](Queue.md) — reads Markdown queued boards in `discussions/queue/`, keeps order and pending launch state in a separate state file, watches for new files, and starts confirmed queued boards through Boards' narrow interface.
- [RoomPage](RoomPage.md) — covers both `DocsServer` (server-side HTTP routes, document rendering, SSE) and the browser React shell (`web/`), joined by `contract.d.ts`.
- [Replication](Replication.md) — captures closed non-workbench boards into an immutable Git store, pairs peers and serves read-only snapshots.
- [LocalServices](LocalServices.md) — provides three independent local-only services: personal notes, host terminal shell and local MCP bridge.

See [docs/architecture.md](../architecture.md) for the full design and [docs/agent-room-design-guidelines.md](../agent-room-design-guidelines.md) for the mapping rules.
