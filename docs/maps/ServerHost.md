# ServerHost

**Promise:** Boot one Node process serving multiple rooms, serialize each room's input queue, and manage Reload, Restart, Quit, Shutdown and web builds without losing running rooms.

```mermaid
flowchart LR
  CliArgs["CliArgs<br/>Parses flags & launch defaults"]
  RoomHub["RoomHub<br/>Tracks open rooms & contexts"]
  InputQueue["InputQueue<br/>Serializes lines per context"]
  Lifecycle["Lifecycle<br/>Reload, Restart, Quit & Shutdown"]
  WebBuilder["WebBuilder<br/>Builds & watches web bundle"]
  HttpListener["HttpListener<br/>Binds HTTP & WebSocket server"]

  CliArgs -->|starts| RoomHub
  CliArgs -->|starts| WebBuilder
  HttpListener -->|routes requests to| RoomHub
  RoomHub -->|enqueues commands in| InputQueue
  InputQueue -->|dispatches to| Lifecycle
  WebBuilder -->|signals version change to| RoomHub
```

## Source files

- `src/cli.mjs` — non-reloaded entry module owning CLI flags, room hub, input queues, process lifecycle, web builds and HTTP/WebSocket listening.

## What remains hard to draw

- `src/cli.mjs` is never hot-reloaded; it loads `src/ui.mjs` with a cache-busting tag so contexts and listeners survive Reload.
- Board-creation commands bypass `InputQueue` when opening a board beside a busy one via a predicate from `RoomWiring` / `Boards`.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
