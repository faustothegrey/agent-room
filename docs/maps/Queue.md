# Queue

**Promise:** Read room-local Markdown queued boards from `discussions/queue/`, track UI order and pending launch state, watch for new files, and launch confirmed boards through Boards without duplicating work.

```mermaid
flowchart LR
  BoardFiles["BoardFiles<br/>Reads discussions/queue/*.md"]
  StateStore["StateStore<br/>Keeps order & pending board ref"]
  Watcher["Watcher<br/>Watches queue dir for new files"]
  Launcher["Launcher<br/>Checks confirmed text & starts via Boards"]

  BoardFiles -->|lists & parses queued boards for| Launcher
  StateStore -->|merges order & pending ref for| BoardFiles
  StateStore -->|guards retries in| Launcher
  Watcher -->|notifies screens on changes to| BoardFiles
  Launcher -->|records pending & clears on accept in| StateStore
```

## Source files

- `src/queue.mjs` — Markdown parsing (including optional `send-back: true`), queue order and pending-launch state persistence, directory watching and confirmed board launch. It supplies round-start and round-end filename snapshots and checks whether a new file can still be started. It passes the delegated appointment ID through after verifying the approved launch, so Boards can initialize the count even for a child whose launch requests no return. It tells Boards when a queued board has started or been dropped, so the Porch can update its map's link.

## What remains hard to draw

- Pending launch states (`created`, `sending`, `accepted`) live in a separate state file so restarts never silently resend or duplicate a board.
- Watcher lifecycle and queued-text delivery hooks live in `src/ui.mjs` (`RoomWiring`).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · [RoomPage](RoomPage.md) · Details in [docs/architecture.md](../architecture.md).
