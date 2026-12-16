# Worker

**Promise:** Run per-board worker instructions in isolated Git worktrees, drive auto dev's summary-to-worker cycle (including automatic catch-up and local merge on an agreed `FINISH` with 2+ enabled agents, keeping the board open until Close pushes), compute per-room waiting state (`waitingState`, `waitingAttention`), and manage lane holds, stop/retry controls, merge/discard/catch-up actions (`LaneActions`) and branch diagrams.

```mermaid
flowchart LR
  WorkQueue["WorkQueue<br/>Per-lane queues, concurrency & holds"]
  AutoDev["AutoDev<br/>Summary parsing, relay & pause/finish"]
  Waiting["Waiting<br/>waitingState & waitingAttention rules"]
  StopRetry["StopRetry<br/>Stop now/after, retry & report check"]
  WorkshopPort["WorkshopPort<br/>Narrow locks, holds & refresh port"]
  BoardsWorkshop["BoardsWorkshop<br/>Task, hold & log facts for Boards"]
  LaneActions["LaneActions<br/>Merge, discard, catch-up & workerInfo"]
  GitLanes["GitLanes<br/>Worktrees, status & ownership records"]
  BranchDiagram["BranchDiagram<br/>Mermaid gitGraph & mergeable status"]

  AutoDev -->|enqueues instructions in| WorkQueue
  AutoDev -->|feeds offer & pause state to| Waiting
  AutoDev -->|reads board facts via| BoardsPort["BoardsPort<br/>Plain board facts from Boards"]
  WorkQueue -->|reads eligibility & identity via| BoardsPort
  WorkQueue -->|appends reports via| TranscriptPort["Conversation<br/>appendToTranscript"]
  StopRetry -->|cancels or retries in| WorkQueue
  WorkQueue -->|prepares & inspects| GitLanes
  WorkshopPort -->|mediates locks, holds & broadcasts for| WorkQueue
  LaneActions -->|calls locks, tasks & broadcasts via| WorkshopPort
  BoardsWorkshop -->|answers tasks, holds, log & pump pause for| WorkQueue
  BoardsWorkshop -->|is called by| BoardsPort
  LaneActions -->|reads snapshots & runs Git ops via| GitLanes
  GitLanes -->|feeds status to| BranchDiagram
```

## Source files

- `src/workshop.mjs` — `createWorkshop`: per-lane queues, `PARALLEL_WORKERS`, workbench dispatch, `runWork`, auto dev (`autoDevOffer`, `startAutoDev`, `relay`, `finishAutoDev`, `autoDevMerge`, and `autoDevRoundOutcome`, the rule `ui.mjs`'s `runRound` asks whether a finished round's run is still the one deciding and whether its failed turn pauses it), `waitingState`/`waitingAttention`, stop/retry, worker/summary format checks, `laneActionsWorkshop` (Workshop port for `createLaneActions`), `boardsWorkshop` (Workshop port for `createBoards`, below), and `boards` (`workshopBoards` port for plain board facts, including whether a board is closing (`boardFacts().closing`, `isClosing`) and its rollback record (`rollbackOf`), and board-owned persistence/reporting on the summary → queued-task handoff and `runWork`). The shop (`newShop`) now holds only Workshop's state: lanes, `writing`, the Worker tab's `log`, `confirming` and locks; task records come from Boards' `workOf(ctx, name)`.
- `src/lanes.mjs` — Git helpers (`checkMergeTreeClean`, `pushDestination`, `pushBranch`), shared path/time helpers (`baseKey`, `pad`, `clock`, `real`), porcelain conflict parsing, `branchDiagram`, and `createLaneActions({ boards, workshop })` (`discardPreview`, `closeAndDiscard`, `mergeReadiness`, `mergeLanePreview`, `closeMergePreview`, `catchUpWithBranch`, `mergeLane`, `closeAndMerge` pushing the room branch by default, `refreshWorker`, `cleanupMergedOnClose`, `pushMergedOnClose`, `worktreeFingerprint`, `recordTested`, and the Boards-facing `workerFacts` port).

## Boundaries & what remains hard to draw

- `createLaneActions` connects only through the narrow `Boards` (`laneActionsBoards`) and `Workshop` (`laneActionsWorkshop`, 16 functions covering lane paths, room root, leftovers inspection, close-lock acquire/release, board/other task snapshots, hold clearing, catch-up queueing, `workerDir` updates, refresh sequencing/broadcasts, and notices) ports, exposes the narrow Boards-facing `workerFacts` port (`unmergedCommits`, `laneUnchangedAtCommit`, `isVerifiedRollbackCommit`, `leftBehindState`, `lanePresence`, `pendingWork`), treats `ctx` as an opaque handle, and is tested directly without `ui.mjs` or `ctx` in `test/lanes.test.mjs` and `test/boards-worker-facts.test.mjs`.
- `boardsWorkshop` is the only way Boards reaches the workshop: operations (`workNote`, `queueWork`, `autoDevInput`, `workerHold`, `recoverWorkerOwner`, `withPumpPaused` for rollback confirmation, `restoreWorkerLog`, `shareWorkerTab`, and the worker session per board: `endBoardWork`, `leaveBoardWorker`, `startWorkerFresh`, `resumeBoardWorker`, `workerProgress`, `forgetWorkerSession`) and plain facts (`isWriting`, `isHeldBy`, `hasBoardTask`, `hasOwnerTask`, `hasTaskFromOther`, `taskRecordState`, `runningWorkerName`, `queuedBehindHold`, `ownerTasksFinished`, and `workerLog`, which returns copies). It never returns the shop, a lane, a task list, a worker or a Map/Set. Workshop alone writes the worker and auto dev fields on `ctx` (`autoDev`, `autoDevSent`, `workReady`, `retryFailure`, `workDispatchedLen`, `workerBriefed`, `workerTree`, `workerLabel`, `workerHandoff`, `workerSeat`, and `ctx.worker` on detach and Resume) and `worker.seat`; Resume's reattach of a worker still busy with its board's tasks happens inside `resumeBoardWorker`, and `runWork` passes Boards a copy of a left worker's seat (`saveWorkerProgress`'s `left`, `rollbackReport`'s `{ logPath }`). `saveWorkerProgress` still also receives the `worker` object, unused by Boards, because the lane-preparation switch test asserts it. `ui.mjs` passes it to `createBoards` resolved when called, as Workshop is built after Boards. Tested directly in `test/boards-workshop.test.mjs`; Boards' harnesses use `test/helpers/boards-workshop-stub.mjs`.
- The summary → queued-task handoff (`autoDevOffer`, `startAutoDev`, `queueWork`, `waitingState`, `finishAutoDev`) and `runWork` read board facts and call board-owned persistence/reporting (`isWorkbenchBoard`, `leftBehind`, `rollbackReport`, `saveWorkerProgress`) only through `workshopBoards` (tested directly in `test/workshop.test.mjs`), and `runWork` appends worker prompts/reports to the originating transcript through Conversation's `appendToTranscript` (`src/room.mjs`). The broader auto-dev report/cycle loop, lane recovery, and workbench sends no longer share writes of `ctx` fields with `boards.mjs` (Boards only reads `ctx.worker.name` for a transcript's header), but Workshop still receives `workOf`, `persistWork`, `openBoard`, `runRound`, `ownerOf` and `originLabel` as callbacks through `ui.mjs`, while `lanes.mjs` still holds Git primitives, shared path/time helpers (`baseKey`, `pad`, `clock`, `real`), branch-diagram rendering and close workflows in one file.
- <a id="board-switch"></a>**Board switch while work is in flight (verified by tests).** A task keeps the owner, label, transcript and worktree it was queued with, so work from board A that finishes after the User switches to board B: writes its prompt, reply or failure only to A's transcript (`appendToTranscript`'s origin path); puts its Worker tab entry under A's owner (`origin` and `owner` are A's, so B's Worker tab doesn't show it); starts no report round and no auto-merge on either board (`runWork` builds a report only while `isCurrentOwner()`, and `pumpLane` calls `reportBack` only if `ownerOf(t.origin) === t.owner`); and on a failure offers no Retry and leaves B's own running auto dev untouched (no `retryFailure`, no pause). A's run object stays detached as it was (Boards' switch calls Workshop's `endBoardWork`, which sets `ctx.autoDev = null`; nothing resumes it). Coverage in `test/workshop.test.mjs`: "runWork keeps originating board worktree, worker session, and report destination after a board switch during lane preparation" (switch before the turn), "a worker failure that completes after a board switch …" (the worker turn held, then failed with `entry.error`, while B runs its own auto dev), "a workbench reply that completes after a board switch …" (a workbench send held at the worker turn); both switch through `endBoardWork`, and "reportBack waits until pumpLane cleanup completes … and skips after board switch" (switch after the reply, while lane cleanup is held; a synthetic owner change that leaves the old run on the context, so it tests the owner check itself). These are the contract the shared-`ctx` refactor keeps.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Conversation](Conversation.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
