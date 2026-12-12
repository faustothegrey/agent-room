# Checkpoints

**Promise:** Save, read and list each board's saved sessions and chat, and record which boards are closed or have merged worker work, in agent-room's local state (`~/.local/state/agent-room/paused/`), using plain room roots and board keys (never `ctx`).

```mermaid
flowchart LR
  Paths["Paths<br/>Hashed room & board file paths"]
  CheckpointStore["CheckpointStore<br/>Atomic write, read & cached list"]
  ClosedStore["ClosedStore<br/>Separate closed markers & snapshots"]
  MergedStore["MergedStore<br/>Per-board merged work records"]

  Paths -->|locates JSON files for| CheckpointStore
  Paths -->|locates closed markers for| ClosedStore
  Paths -->|locates merge records for| MergedStore
```

## Source files

- `src/checkpoints.mjs` — `checkpointDirectory`, `checkpointFile`, `checkpoints`, `clearCheckpointListCache`, `writeCheckpoint`, `readCheckpoint`, `closedDirectory`, `closedFile`, `closedEntries`, `closedBoards`, `setClosed`, `mergedDirectory`, `mergedFile`, `readMerged`, `writeMerged`, `recordMerged`, `clearMerged`.

## Interface boundary

- Takes only plain room root paths (`root`) and board keys (`name`), plus an optional `stateDir` override for isolated tests — never `ctx` or live sessions.
- Closed status (`closed/`) and merged-work records (`merged/`) are stored in separate directories so they survive checkpoint rewrites by detached workers.
- Deciding what goes into a checkpoint (`captureRound`, `saveCheckpoint`) and restoring a session from one (`loadCheckpoint`) stay in [Boards](Boards.md).
- Tested directly in `test/checkpoints.test.mjs`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
