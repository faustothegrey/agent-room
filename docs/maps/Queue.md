# Queue

**Promise:** Read room-local Markdown queued boards from `discussions/queue/`, keep their UI order and pending launch state in a separate agent-room state file, watch for newly added files without reload, and launch a confirmed queued board through Boards without duplicating boards or resending already-recorded text.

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

- `src/queue.mjs` — `queueStateFilePath`, `checkQueuedBoardFile`, `parseQueuedBoardMarkdown`, `serializeQueuedBoardMarkdown`, and `createQueue` (`queueDir`, `queueStateFile`, `readState`, `writeState`, `listQueuedBoards`, `getQueue`, `saveQueue`, `startQueuedBoard`, `ensureWatcher`, `stopWatcher`).

## Interface boundary

- Receives only a plain `{ root, queueStateFile }` room descriptor (never mutable `ctx` or `shop`), `boardKinds`, a narrow Boards interface (`roomType`, `boardUrlFor`, `startQueuedBoard`) owned by `src/boards.mjs`, an optional `startingFor` set per workshop, and `notify.onChange`.
- Never rewrites a `.md` queued board file it did not create or edit from the UI; refuses Edit and Drop while a queued board is starting; refuses Start if the queued board's body changed since the User's preview.
- Tracks explicit launch states (`created` → `sending` → `accepted`) in `pending[id]` in the queue state file without text-matching transcripts: records `sending` before dispatching text, records `accepted` in the same step the board records the opening message or queues/persists a workbench instruction, and clears `sending` back to `created` on an explicit refusal. On retry after a restart, `accepted` clears the queued board without resending; an unresolved `sending` never resends or clears on its own (returns HTTP 409 `ambiguous` and requires explicit **Send again** confirmation).
- `src/ui.mjs` owns watcher lifecycle (`startQueueWatcher`, `stopQueueWatcherIfLast`) and `sendQueuedText`.
- Tested in `test/queue.test.mjs` and `web/src/BoardQueue.test.tsx`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · [RoomPage](RoomPage.md) · Details in [docs/architecture.md](../architecture.md).
