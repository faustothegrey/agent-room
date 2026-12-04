# Boards

**Promise:** Own every board's folder, kind marker, room-type rules, session lifecycle (create, resume, peek, fresh, close, move, convert, delete), checkpoints, rollback requests and research lap stats.

```mermaid
flowchart LR
  RoomTypePolicy["RoomTypePolicy<br/>room.md type & board-kind markers"]
  Lifecycle["Lifecycle<br/>Open, resume, fresh, peek & close"]
  Checkpoints["Checkpoints<br/>Save & restore sessions and chat"]
  ArchiveMove["ArchiveMove<br/>Move active, archive, deferred & delete"]
  Conversions["Conversions<br/>Brainstorm & research conversions"]
  RollbackStats["RollbackStats<br/>Rollback archive & research lap stats"]

  RoomTypePolicy -->|gates| Lifecycle
  RoomTypePolicy -->|gates| Conversions
  Lifecycle -->|persists via| Checkpoints
  Lifecycle -->|triggers close/delete in| ArchiveMove
  Conversions -->|rewrites markers & checkpoints in| Checkpoints
  ArchiveMove -->|checks holds & rollback in| RollbackStats
```

## Source files

- `src/boards.mjs` — all parts above (1,960 lines, `createBoards`).

## What makes this hard to draw as one story

- `boards.mjs` tells several independent stories in one factory (room type, board kinds, lifecycle, checkpoints, conversions, rollback, research stats) and depends on 63 callbacks from `ui.mjs` plus shared mutable `ctx`, reaching into `workshop`, `lanes`, `scheduler` and `replicate` internals.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
