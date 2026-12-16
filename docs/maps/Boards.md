# Boards

**Promise:** Own every board kind's policy per room type (markers, display names, rulebook choice, worker/agent/summary/schedule/replication flags, creation, conversions, Close/Cancel/Peek/Delete and Move eligibility) as well as board folders, session lifecycle, checkpoints, conversions, rollback requests, research lap stats, and the narrow Schedule-, LaneActions-, and Workshop-facing ports.

```mermaid
flowchart LR
  BoardKinds["BoardKinds<br/>Table of kinds & room-type policy"]
  Lifecycle["Lifecycle<br/>Open, resume, fresh, peek & close"]
  SessionSnap["SessionSnap<br/>captureRound, save & loadCheckpoint"]
  ArchiveMove["ArchiveMove<br/>Move active, archive, deferred & delete"]
  Conversions["Conversions<br/>Brainstorm & research conversions"]
  Rollback["Rollback<br/>Rollback requests, reports & archive"]
  ResearchStats["ResearchStats<br/>Per-board research lap counts & next run"]
  ScheduleBridge["ScheduleBridge<br/>Narrow Schedule-facing board ops"]
  LaneActionsPort["LaneActionsPort<br/>Narrow LaneActions-facing board port"]
  WorkshopPort["WorkshopPort<br/>Plain board facts for Worker handoff"]
  BoardsRoom["BoardsRoom<br/>Room-wide closing, rollbacks & task records"]
  BoardsWorkshop["Worker's boardsWorkshop<br/>Task, hold & Worker-log facts"]

  BoardKinds -->|gates| Lifecycle
  BoardKinds -->|gates| ArchiveMove
  BoardKinds -->|gates| Conversions
  BoardKinds -->|classifies refs for| ScheduleBridge
  BoardKinds -->|supplies eligibility to| WorkshopPort
  Lifecycle -->|persists via| SessionSnap
  Lifecycle -->|triggers close/delete in| ArchiveMove
  Conversions -->|rewrites markers & state via| SessionSnap
  ArchiveMove -->|checks holds & rollback in| Rollback
  Lifecycle -->|records laps in| ResearchStats
  ScheduleBridge -->|starts or resumes via| Lifecycle
  ScheduleBridge -->|reads titles & agents via| SessionSnap
  LaneActionsPort -->|closes & clears sessions via| Lifecycle
  LaneActionsPort -->|strips worker sessions via| SessionSnap
  Lifecycle -->|keeps Close state & task records in| BoardsRoom
  Rollback -->|keeps requests in| BoardsRoom
  WorkshopPort -->|answers closing & rollback lookups from| BoardsRoom
  Lifecycle -->|asks tasks, holds & Worker log of| BoardsWorkshop
  Rollback -->|queues & confirms with the pump paused via| BoardsWorkshop
```

## Source files

- `src/board-kinds.mjs` — single authoritative table of board kinds (`sprint`, `brainstorm`, `workbench`, `research`, `analysis`) per room type (`app`, `data-analysis`), `boardPolicyFor()` for the browser contract, and `shouldAutoSummarizeRound()`, the rule `ui.mjs`'s `runRound` asks whether a finished round is summarized automatically (an auto-summary kind, a reply or an active auto dev decision, no failed turn, no early stop).
- `src/boards.mjs` — board lifecycle, session capture/restore (`captureRound`, `saveCheckpoint`, `loadCheckpoint`, delegating disk storage to `src/checkpoints.mjs`), conversions, archive/defer/delete, rollback requests, research lap stats, Schedule's narrow Boards interface (`listSchedulableBoards`, `boardKindOfRef`, `inspectResearchBoard`, `runScheduledResearchBoard`, and `currentBoardFacts`/`fromNamesBoard` for a summary's delegated follow-up), Queue's narrow Boards interface (`boardUrlForRef`, `startQueueBoard`), LaneActions' narrow Boards port (`laneActionsBoards`, including `readMerged`/`writeMerged`/`recordMerged`/`clearMerged`), Workshop's narrow Boards port (`workshopBoards`: `boardFacts` (including `closing`), `showsBoard`, `boardOwner`, `boardLabel`, `boardClosing`, `openContexts`, `openWorkbench`, `recordOwnerContext`, `startReportRound`, `markStarted`, `hasBoard`, `isWorkbenchBoard`, `isClosing`, `leftBehind`, `saveWorkerProgress`; one call per task-record transition, each saved inside Boards: `taskQueued` (a strict save that leaves no record if it fails), `taskStarted` (returns copies of `at` and of the interrupted records), `taskBase`, `interruptedTold`, `taskEnded`, `taskNotStarted`, `taskCancelled`; and the rollback request's progress by its `{ name, id }` token: `rollbackFor`, `rollbackRunning`, `rollbackNotRun`, `rollbackReport`, which update the map entry only when the id matches (a token without an id, from before Reload, only the entry it came from)), the header's `closingStates`/`rollbackViews`, and `newBoardsRoom`: Boards' own room-wide state (`ctx.boardsRoom`: `closing`, `rollbacks`, `work` task records, `contexts`), shared by the folder's contexts by reference so it survives Reload. Reads tasks, holds and the Worker tab's log, and queues or confirms worker work, only through Worker's `boardsWorkshop` port (see [Worker](Worker.md)). Calls `cleanupMergedOnClose` and `pushMergedOnClose` on Close, and reads worker Git/worktree facts only through Worker's `workerFacts` port (`unmergedCommits`, `laneUnchangedAtCommit`, `isVerifiedRollbackCommit`, `leftBehindState`, `lanePresence`, `pendingWork`).
- Local checkpoint and closed-board file storage lives in [Checkpoints](Checkpoints.md) (`src/checkpoints.mjs`).

## Boundaries & what remains hard to draw

- **Lap limits boundary:** per-kind round lap limits (10 sprint/analysis, 20 brainstorm, 6/30 research) stay in `src/room.mjs` (`Conversation`) for now.
- `boards.mjs` still combines lifecycle, conversions, rollback and research lap stats in one factory. It no longer reads or writes Workshop's `shop`, lanes or tasks, nor the worker and auto dev fields on `ctx` or `worker.seat`: when it ends, switches, resumes, starts fresh, converts or closes a board it asks Workshop through `boardsWorkshop` (`endBoardWork`, `leaveBoardWorker` from `detachWorker`, `resumeBoardWorker`, `startWorkerFresh`, `workerProgress` for the checkpoint, `forgetWorkerSession` for LaneActions' cleanup), and `saveLeftWorker` gets a copy of a left worker's seat from `saveWorkerProgress`. Workshop now reaches Boards only through `workshopBoards`, which answers from Boards' own `ownerOf`, `originLabel`, `siblings`, `openBoard` and `runRound` (received from `ui.mjs`). Boards alone updates and saves the task and rollback records; Workshop holds only ids, its own record copies and rollback tokens. `openContexts` and `recordOwnerContext` still return context handles. Its `Object.assign(ctx, loaded)` after a reload of the room code still sets `ctx.worker` from `load`'s result.
- Switching boards (the reset sets `ctx.autoDev`, `retryFailure` and `workReady` back and points the context at the new board's owner and transcript) leaves work in flight from the old board reporting to that board only, with no round, Retry or auto dev pause on the new one: see Worker's [board switch contract and its tests](Worker.md#board-switch).
- **`listedBoards` vs `docs-files.mjs`'s `boardDirs` (kept separate):** `boards.mjs`'s `listedBoards` includes brainstorms alongside `discussions/` boards and classifies every row by kind (`board-kinds.mjs`) for policy and action eligibility, whereas `docs-files.mjs`'s `boardDirs` lists dated folders under `discussions/` (including `archive/` and `deferred/`) without filtering by kind. They serve different jobs and intentionally stay separate.

Use the links below to navigate: [Top map](README.md) · [Checkpoints](Checkpoints.md) · [Schedule](Schedule.md) · [Queue](Queue.md) · [Worker](Worker.md) · [Conversation](Conversation.md) · Details in [docs/architecture.md](../architecture.md).
