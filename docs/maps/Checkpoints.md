# Checkpoints

**Promise:** Save, read and list each board's checkpoints, closed markers and merged-work records under `~/.local/state/agent-room/paused/` using plain room roots and board keys.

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

- `src/checkpoints.mjs` — path hashing and atomic file storage for checkpoints, closed markers and merged-work records.

## What remains hard to draw

- Closed markers and merged-work records live in separate directories so detached workers rewriting checkpoints do not overwrite them.
- Deciding what to save and restoring live sessions stay in [Boards](Boards.md); this domain holds only disk storage.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
