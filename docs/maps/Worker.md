# Worker

**Promise:** Run per-board worker instructions in isolated Git worktrees, drive auto dev's summary-to-worker cycle and waiting state, and merge, discard or catch up lanes.

```mermaid
flowchart LR
  AutoDev["AutoDev<br/>Summary relay, cycles & pause/finish"]
  WorkQueue["WorkQueue<br/>Per-lane queues, holds & stop/retry"]
  Waiting["Waiting<br/>Per-room waiting & attention state"]
  GitLanes["GitLanes<br/>Worktrees, status & branch diagrams"]
  LaneActions["LaneActions<br/>Merge, discard, catch-up & workerInfo"]
  Boards["Boards<br/>Board facts, closing & persistence"]
  Conversation["Conversation<br/>Transcripts & report rounds"]

  AutoDev -->|enqueues summary instructions in| WorkQueue
  AutoDev -->|feeds offer & pause state to| Waiting
  WorkQueue -->|prepares & runs in| GitLanes
  WorkQueue -->|appends reports via appendToTranscript to| Conversation
  WorkQueue <-->|"exchanges board facts, holds & task transitions with"| Boards
  LaneActions -->|merges, discards & catches up via| GitLanes
  LaneActions -->|locks & clears holds via laneActionsWorkshop in| WorkQueue
  LaneActions <-->|"closes boards, records merges & answers Git facts for"| Boards
```

## Source files

- `src/workshop.mjs` — per-lane queues, task execution, auto dev, waiting and attention, and stop and retry controls. On a delegated workbench's opening task, it saves the reply and before-and-after branch state through the board return.
- `src/lanes.mjs` — Git worktree primitives (including optional `repo` resolution from `room.md` via `boards.mjs`'s `readRoomField`), branch and worktree snapshots, worker test report checks, and merge/discard/catch-up workflows (`LaneActions`).
- `src/lane-diagram.mjs` — Mermaid `gitGraph` branch-diagram rendering for worker lanes.

## What remains hard to draw

- Boards and Worker keep their fields on one shared `ctx`; `openContexts` and `recordOwnerContext` pass context handles, and `saveWorkerProgress` passes an unused `worker` object.
- Switching boards while work is in flight keeps the task on its origin board with no report round, Retry or auto dev pause on the new board (see [board switch contract](../architecture.md#board-switch)).
- `src/lanes.mjs` bundles Git primitives, shared path/time helpers, worker report checks and merge/discard workflows in one file.
- `createWorkshop` receives a callback bag from `src/lanes.mjs`, Schedule, Conversation and generic helpers through `RoomWiring`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Conversation](Conversation.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
