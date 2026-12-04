# Checkpoints

**Promise:** Save, read and list each board's saved sessions and chat, and record which boards are closed, in agent-room's local state (`~/.local/state/agent-room/paused/`), using plain room roots and board keys (never `ctx`).

```mermaid
flowchart LR
  Paths["Paths<br/>Hashed room & board file paths"]
  CheckpointStore["CheckpointStore<br/>Atomic write, read & cached list"]
  ClosedStore["ClosedStore<br/>Separate closed markers & snapshots"]

  Paths -->|locates JSON files for| CheckpointStore
  Paths -->|locates closed markers for| ClosedStore
```

## Source files

- `src/checkpoints.mjs` — `checkpointDirectory`, `checkpointFile`, `checkpoints`, `clearCheckpointListCache`, `writeCheckpoint`, `readCheckpoint`, `closedDirectory`, `closedFile`, `closedEntries`, `closedBoards`, `setClosed`.

## Interface boundary

- Takes only plain room root paths (`root`) and board keys (`name`), plus an optional `stateDir` override for isolated tests — never `ctx` or live sessions.
- Closed status is stored in a separate `closed/` directory so a board remains closed even when its checkpoint file is absent or updated by a detached worker.
- Deciding what goes into a checkpoint (`captureRound`, `saveCheckpoint`) and restoring a session from one (`loadCheckpoint`) stay in [Boards](Boards.md).
- Tested directly in `test/checkpoints.test.mjs`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
