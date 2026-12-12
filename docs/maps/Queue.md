# Queue

**Promise:** Read room-local Markdown jobs from `discussions/queue/`, keep their UI order and pending launch state in a separate agent-room state file, watch for newly added files without reload, and launch a confirmed job through Boards without duplicating boards or resending already-recorded text.

```mermaid
flowchart LR
  JobFiles["JobFiles<br/>Reads discussions/queue/*.md"]
  StateStore["StateStore<br/>Keeps order & pending board ref"]
  Watcher["Watcher<br/>Watches queue dir for new files"]
  Launcher["Launcher<br/>Checks confirmed text & starts via Boards"]

  JobFiles -->|lists & parses jobs for| Launcher
  StateStore -->|merges order & pending ref for| JobFiles
  StateStore -->|guards retries in| Launcher
  Watcher -->|notifies screens on changes to| JobFiles
  Launcher -->|records pending & clears on accept in| StateStore
```

## Source files

- `src/queue.mjs` — `parseJobMarkdown`, `serializeJobMarkdown`, and `createQueue` (`queueDir`, `queueStateFile`, `readState`, `writeState`, `listJobs`, `getQueue`, `saveQueue`, `startJob`, `ensureWatcher`, `stopWatcher`).

## Interface boundary

- Receives only a plain `{ root, queueStateFile }` room descriptor (never mutable `ctx` or `shop`), `boardKinds`, a narrow Boards interface (`roomType`, `startQueueJob`) owned by `src/boards.mjs`, an optional `startingFor` set per workshop, and `notify.onChange`.
- Never rewrites a `.md` job file it did not create or edit from the UI; refuses Edit and Drop while a job is starting; refuses Start if the job's body changed since the User's preview.
- Deletes a job only after Boards confirms the opening message is recorded in the board's transcript (or the workbench accepted the instruction); on retry after restart, Boards checks live state, checkpoints and `transcripts/*.md` so already-recorded jobs clear without resending.
- `src/ui.mjs` owns watcher lifecycle (`startQueueWatcher`, `stopQueueWatcherIfLast`) and `sendQueuedText`.
- Tested in `test/queue.test.mjs` and `web/src/BoardQueue.test.tsx`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · [RoomPage](RoomPage.md) · Details in [docs/architecture.md](../architecture.md).
