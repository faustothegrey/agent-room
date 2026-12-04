# Domain maps (as-is)

These maps show agent-room's code as it is today, including its current tangles, so each refactoring step can check its boundaries. Each box opens its own page with the same CamelCase name; detailed prose and sequence diagrams stay in [docs/architecture.md](../architecture.md).

```mermaid
flowchart LR
  subgraph Server["Server (Node process)"]
    ServerHost["ServerHost<br/>Boots rooms & queues input"]
    RoomWiring["RoomWiring<br/>Joins domains & routes commands"]:::join
    Conversation["Conversation<br/>Runs rounds & summaries"]
    Providers["Providers<br/>Runs CLIs, usage & health"]
    subgraph Core["Shared ctx & callbacks (tangled today)"]
      Boards["Boards<br/>Lifecycle & checkpoints"]
      Worker["Worker<br/>Queues, auto dev & lanes"]
      Schedule["Schedule<br/>Timed research & quota guard"]
    end
    Replication["Replication<br/>Publishes & receives snapshots"]
    LocalServices["LocalServices<br/>Notes, Terminal & MCP"]
  end

  subgraph Browser["Browser (React page)"]
    RoomPage["RoomPage<br/>Screen UI, viewer & HTTP/SSE edge"]
  end

  ServerHost -->|loads & queues input for| RoomWiring
  RoomWiring -->|runs rounds via| Conversation
  RoomWiring -->|runs turns & checks via| Providers
  RoomWiring <-->|shares ctx & callbacks with| Core
  RoomWiring <-->|"streams SSE & takes HTTP/WS commands"| RoomPage
  Boards -->|publishes closed snapshots to| Replication
  RoomPage -->|opens Notes & Terminal via| LocalServices
  LocalServices -->|lists rooms & boards from| Boards
  RoomPage -.->|also derives board policy| Boards

  classDef join stroke-dasharray: 5 5
```

## Domains

- [ServerHost](ServerHost.md) — boots the server, holds room contexts and input queues, and runs Reload, Restart, Quit, Shutdown and web builds.
- [RoomWiring](RoomWiring.md) — joins every reloadable domain and routes commands and HTTP requests (and currently holds attention, rulebook and catalog rules of its own).
- [Conversation](Conversation.md) — runs one discussion round and summary agreement using the prompt catalog and layered rulebooks.
- [Providers](Providers.md) — runs provider CLIs (`claude`, `codex`, `agy`, `hermes`), tracks live programs, token totals, quota gauges and provider health.
- [Boards](Boards.md) — owns board folders, markers, lifecycle, checkpoints, conversions, rollback requests and research lap stats.
- [Worker](Worker.md) — owns per-board worker queues, auto dev cycles, Git worktrees, merge/discard/catch-up actions and branch diagrams.
- [Schedule](Schedule.md) — stores scheduled research tasks, checks the quota guard and fires workshop timers.
- [RoomPage](RoomPage.md) — bridges the server–browser boundary (`contract.d.ts`, HTTP/SSE, document viewer) and renders the React room page.
- [Replication](Replication.md) — captures closed non-workbench boards into an immutable Git store, pairs peers and serves read-only snapshots.
- [LocalServices](LocalServices.md) — provides three independent local-only services: personal notes, host terminal shell and read-only MCP bridge.

See [docs/architecture.md](../architecture.md) for the full design and [docs/agent-room-design-guidelines.md](../agent-room-design-guidelines.md) for the mapping rules.
