# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, combine domain signals for `/__attention` (`attentionItems`), own the per-workshop schedule timer wiring, and publish assembled room state (`roomView`, `boardPolicy`) to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  AttentionJoin["AttentionJoin<br/>Joins waiting & schedule outcomes"]
  ScheduleAdapter["ScheduleAdapter<br/>Binds narrow Boards & timer hooks"]
  LanePorts["LanePorts<br/>Passes LaneActions, Boards & Workshop ports"]
  CallbackBags["CallbackBags<br/>Binds helpers & lanes callbacks"]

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

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine` (including `AUTO_DEV_MERGE`), `route`, `attentionItems` (joining Worker's `waitingState`/`waitingAttention`, `board-kinds.mjs`'s `shouldShowRoundAttention`, Schedule's `scheduledAttention` and Boards' titles), `startScheduler`/`stopSchedulerIfLast` timer wiring, `queueModule.createQueue` and `startQueueWatcher`/`stopQueueWatcherIfLast` watcher wiring (plus `sendQueuedText` waiting for real transcript recording), `laneModule.createLaneActions({ boards: laneActionsBoards, workshop: laneActionsWorkshop })`, Workshop's `boardsWorkshop` port passed to `createBoards` (each call resolved when made, as Workshop is built after Boards), Boards' room-wide store (`ctx.boardsRoom`, created or shared by `load`, adopting by reference the `closing`, `rollbacks` and `work` Maps a room built by earlier code kept in the workshop, and putting them back on that workshop so a sibling of that code still running during the Reload shares them; `contexts` is a number, so it is copied, not shared), wiring `mergeReadiness`, `catchUpWithBranch`, `mergeLane` and `checkMergeTreeClean` from `lanes.mjs` into `workshop` and `cleanupMergedOnClose`/`pushMergedOnClose` into `boards`, `header` (delegating to `screen-events.mjs`'s typed `roomView`), `openList`, and thin re-exports of moved symbols for tests.

## What remains hard to draw

- `Schedule` and `LaneActions` connect through narrow domain ports (`ui.mjs` passes no callback bag to either), `Boards` reads worker Git/worktree facts through `LaneActions`'s `workerFacts` port, Workshop's summary → queued-task handoff and `runWork` read plain board facts and call board-owned persistence/reporting through `workshopBoards`, Workshop's auto-merge receives `mergeReadiness`, `catchUpWithBranch`, `mergeLane` and `checkMergeTreeClean` from `lanes.mjs` via `ui.mjs`'s callback bag, and `ui.mjs` now delegates its former domain rules (the round auto-summary and round-ended attention rules live in `board-kinds.mjs`'s `shouldAutoSummarizeRound` and `shouldShowRoundAttention`, the failed-round auto dev pause in Workshop's `autoDevRoundOutcome`, and the follow-up grant lookup, scheduled-run attention, summary queued-board snapshot and `Schedule:` acceptance in Schedule's `activeFollowUpGrant`, `scheduledAttention`, `nextDraftSnapshot` and `delegatedScheduleRequest`); Boards and Workshop now reach each other only through their ports (`workshopBoards`, `boardsWorkshop`): `ui.mjs` passes Workshop no Boards callback, only `lanes.mjs`'s callbacks, Schedule's `readSchedule`, Conversation's `appendTranscript`/`defaultFormattedTurn` and generic helpers (listed in [Worker](Worker.md)), and passes Boards its own `ownerOf`, `originLabel`, `siblings` and `runRound`; `/autodev failure` only calls Workshop's `autoDevFailure`; and `ui.mjs` itself still reads the shop for the header's busy workers and stop buttons.
- Because that shared `ctx` changes owner when the User switches boards, work in flight keeps its origin board's owner and transcript and the switched-to board gets no report round, Retry or auto dev pause from it; the verified contract and its tests are in Worker's [board switch](Worker.md#board-switch).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · [Schedule](Schedule.md) · [Queue](Queue.md) · [Providers](Providers.md) · Details in [docs/architecture.md](../architecture.md).
