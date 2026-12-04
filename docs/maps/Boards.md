# Boards

**Promise:** Own every board kind's policy per room type (markers, rulebook choice, worker/agent/summary/schedule/replication flags, creation, conversions, Close/Cancel/Peek/Delete eligibility) as well as board folders, session lifecycle, checkpoints, conversions, rollback requests and research lap stats.

```mermaid
flowchart LR
  BoardKinds["BoardKinds<br/>Table of kinds & room-type policy"]
  Lifecycle["Lifecycle<br/>Open, resume, fresh, peek & close"]
  Checkpoints["Checkpoints<br/>Save & restore sessions and chat"]
  ArchiveMove["ArchiveMove<br/>Move active, archive, deferred & delete"]
  Conversions["Conversions<br/>Brainstorm & research conversions"]
  RollbackStats["RollbackStats<br/>Rollback archive & research lap stats"]

  BoardKinds -->|gates| Lifecycle
  BoardKinds -->|gates| Conversions
  Lifecycle -->|persists via| Checkpoints
  Lifecycle -->|triggers close/delete in| ArchiveMove
  Conversions -->|rewrites markers & checkpoints in| Checkpoints
  ArchiveMove -->|checks holds & rollback in| RollbackStats
```

## Source files

- `src/board-kinds.mjs` — single authoritative table of board kinds (`sprint`, `brainstorm`, `workbench`, `research`, `analysis`) per room type (`app`, `data-analysis`) and `boardPolicyFor()` for the browser contract.
- `src/boards.mjs` — board lifecycle, checkpoints, conversions, archive/defer/delete, rollback requests and research lap stats (`createBoards`).

## Boundaries & what remains hard to draw

- **Lap limits boundary:** per-kind round lap limits (10 sprint/analysis, 20 brainstorm, 6/30 research) stay in `src/room.mjs` (`Conversation`) for now.
- `boards.mjs` still tells several stories in one 1,960-line factory and depends on callbacks from `ui.mjs` plus shared mutable `ctx`.

Use the links below to navigate: [Top map](README.md) · [Conversation](Conversation.md) · Details in [docs/architecture.md](../architecture.md).
