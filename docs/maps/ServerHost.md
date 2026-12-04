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

- `src/cli.mjs` — the single non-reloaded entry module holding all parts above.

## Notes

- `cli.mjs` is never hot-reloaded; it loads `ui.mjs` with a cache-busting tag on Reload and keeps room contexts, hub state and HTTP/WebSocket listeners alive across reloads.
- Board-creation commands bypass `InputQueue` when opening a board beside a busy one, via a predicate exported from `ui.mjs` / `boards.mjs`.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
