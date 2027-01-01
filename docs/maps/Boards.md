# Boards

**Promise:** Own board-kind policy per room type and govern how every board opens, changes, saves checkpoints, handles rollbacks and closes.

```mermaid
flowchart LR
  BoardKinds["BoardKinds<br/>Kind & room-type policy table"]
  Lifecycle["Lifecycle<br/>Open, resume, close, move & delete"]
  SessionSnap["SessionSnap<br/>Capture, save & restore checkpoints"]
  Conversions["Conversions<br/>Brainstorm & research conversions"]
  Rollback["Rollback<br/>Rollback requests & reports"]
  BoardsRoom["BoardsRoom<br/>Room-wide closing, rollbacks & tasks"]
  Worker["Worker<br/>External worker & lane actions"]

  BoardKinds -->|gates| Lifecycle
  BoardKinds -->|gates| Conversions
  Lifecycle -->|persists checkpoints via| SessionSnap
  Conversions -->|rewrites markers & state via| SessionSnap
  Lifecycle -->|checks rollback holds in| Rollback
  Lifecycle -->|records close & task state in| BoardsRoom
  Lifecycle <-->|"exchanges holds, board facts & Git state with"| Worker
```

## Source files

- `src/board-kinds.mjs` — authoritative table of board kinds per room type, browser `boardPolicy` shaping, and auto-summary / round-attention rules.
- `src/board-conversions.mjs` — brainstorm and research board conversions (folder moves, marker and checkpoint rewrites, schedule disabling, and failure rollback).
- `src/board-rollbacks.mjs` — sprint rollback task requests, token-checked worker rollback reports, archive confirmation, Workshop rollback hooks and header views.
- `src/board-close.mjs` — named-board closing (waiting for worker tasks, closing statements, worktree cleanup/push, checkpoint and closed-marker persistence, replication snapshots, and cancellation).
- `src/board-continued-from.mjs` — reading, resolving and formatting board-to-board links, including to the Porch (`.continued-from` markers, briefing context, and `closing-statement.md` `## Breadcrumbs` forward and reverse lookups).
- `src/board-returns.mjs` — return records store a delegated appointment and its opening summary or first worker task evidence for Restart recovery. Research, analysis, and brainstorm openings can complete the wait. Sprints and workbenches send an early report under a separate ID and keep waiting for the final result. Merged results can trigger catch-up, and the header handles cancelling a wait and missing children.
- `src/boards.mjs` — board lifecycle, session capture/restore, archive/defer/delete, the room's single Porch (opening, map creation, new conversations with their map update and undo, the map's links to boards that left it, and refused commands), research lap stats, room-wide state and narrow domain ports. It resolves start-count records by board reference and earliest transcript, and coordinates count initialization and deletion with Schedule.
- `src/checkpoints.mjs` — local checkpoint, closed-marker and merged-work file storage (see [Checkpoints](Checkpoints.md)).

## What remains hard to draw

- Per-kind round lap limits (10 sprint/analysis, 20 brainstorm, 3 Porch, 6/30 research) live in `src/room.mjs` (`Conversation`) rather than `src/board-kinds.mjs`.
- `src/boards.mjs` still holds lifecycle, session capture/restore and research lap stats in one factory module.
- Boards and Worker share one `ctx` across board switches; work in flight stays on its origin board (see [board switch contract](../architecture.md#board-switch)), and Reload copies `ctx.worker` during `Object.assign`.
- `listedBoards` (all board kinds with policy eligibility) stays separate from `docs-files.mjs`'s `boardDirs` (raw `discussions/` folder listing).

Use the links below to navigate: [Top map](README.md) · [Checkpoints](Checkpoints.md) · [Schedule](Schedule.md) · [Queue](Queue.md) · [Worker](Worker.md) · [Conversation](Conversation.md) · Details in [docs/architecture.md](../architecture.md).
