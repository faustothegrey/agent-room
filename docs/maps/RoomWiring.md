# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, combine domain signals for `/__attention` (`attentionItems`), own the per-workshop schedule timer wiring, and publish assembled room state (`roomView`, `boardPolicy`) to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  AttentionJoin["AttentionJoin<br/>Joins waiting & schedule outcomes"]
  ScheduleAdapter["ScheduleAdapter<br/>Binds narrow Boards & timer hooks"]
  LanePorts["LanePorts<br/>Passes Boards & Workshop ports"]
  CallbackBags["CallbackBags<br/>Binds Boards & Workshop callbacks"]

  Loader -->|wires| CallbackBags
  Loader -->|wires| ScheduleAdapter
  Loader -->|wires| LanePorts
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  CommandRouter -->|calls domains via| CallbackBags
  HttpRouter -->|builds list via| AttentionJoin
  HttpRouter -->|calls domains via| CallbackBags
```

## Source files

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine` (including `AUTO_DEV_MERGE`), `route`, `attentionItems` (joining Worker's `waitingState`/`waitingAttention` with Schedule's `readSchedule` and Boards' titles), `startScheduler`/`stopSchedulerIfLast` timer wiring, `queueModule.createQueue` and `startQueueWatcher`/`stopQueueWatcherIfLast` watcher wiring (plus `sendQueuedText` waiting for real transcript recording), `laneModule.createLaneActions({ boards: laneActionsBoards, workshop: laneActionsWorkshop })`, wiring `mergeReadiness`, `catchUpWithBranch`, `mergeLane` and `checkMergeTreeClean` from `lanes.mjs` into `workshop` and `cleanupMergedOnClose`/`pushMergedOnClose` into `boards`, `header` (delegating to `screen-events.mjs`'s typed `roomView`), `openList`, and thin re-exports of moved symbols for tests.

## What remains hard to draw

- `Schedule` and `LaneActions` connect through narrow domain ports (`ui.mjs` passes no callback bag to either), `Boards` reads worker Git/worktree facts through `LaneActions`'s `workerFacts` port, Workshop's summary → queued-task handoff and `runWork` read plain board facts and call board-owned persistence/reporting through `workshopBoards`, Workshop's auto-merge receives `mergeReadiness`, `catchUpWithBranch`, `mergeLane` and `checkMergeTreeClean` from `lanes.mjs` via `ui.mjs`'s callback bag, and `ui.mjs` still holds a few domain rules of its own (the follow-up grant lookup, `activeFollowUpGrant`, and `attentionItems`' round-ended and scheduled-run rules; the round auto-summary rule now lives in `board-kinds.mjs`'s `shouldAutoSummarizeRound`, the failed-round auto dev pause in Workshop's `autoDevRoundOutcome`, and the summary's queued-board snapshot and `Schedule:` acceptance in Schedule's `nextDraftSnapshot` and `delegatedScheduleRequest`); it also still mediates shared mutable `ctx` and callback bags between `boards` and the remaining parts of `workshop`.
- Because that shared `ctx` changes owner when the User switches boards, work in flight keeps its origin board's owner and transcript and the switched-to board gets no report round, Retry or auto dev pause from it; the verified contract and its tests are in Worker's [board switch](Worker.md#board-switch).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · [Schedule](Schedule.md) · [Queue](Queue.md) · [Providers](Providers.md) · Details in [docs/architecture.md](../architecture.md).
