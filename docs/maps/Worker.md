# Worker

**Promise:** Run per-board worker instructions in isolated Git worktrees, drive auto dev's summary-to-worker cycle, compute per-room waiting state (`waitingState`, `waitingAttention`), and manage lane holds, stop/retry controls, merge/discard/catch-up actions and branch diagrams.

```mermaid
flowchart LR
  WorkQueue["WorkQueue<br/>Per-lane queues, concurrency & holds"]
  AutoDev["AutoDev<br/>Summary parsing, relay & pause/finish"]
  Waiting["Waiting<br/>waitingState & waitingAttention rules"]
  StopRetry["StopRetry<br/>Stop now/after, retry & report check"]
  GitLanes["GitLanes<br/>Worktrees, status & ownership records"]
  CloseActions["CloseActions<br/>Merge, discard & catch-up previews"]
  BranchDiagram["BranchDiagram<br/>Mermaid gitGraph & mergeable status"]

  AutoDev -->|enqueues instructions in| WorkQueue
  AutoDev -->|feeds offer & pause state to| Waiting
  StopRetry -->|cancels or retries in| WorkQueue
  WorkQueue -->|prepares & inspects| GitLanes
  CloseActions -->|reads snapshots & cleans| GitLanes
  GitLanes -->|feeds status to| BranchDiagram
```

## Source files

- `src/workshop.mjs` — `createWorkshop`: per-lane queues, `PARALLEL_WORKERS`, workbench dispatch, auto dev (`autoDevOffer`, `startAutoDev`, `relay`, `finishAutoDev`), `waitingState`/`waitingAttention` (no longer reads checkpoints or the schedule; `attentionItems` lives in `src/ui.mjs`), stop/retry, and worker/summary format checks.
- `src/lanes.mjs` — `createLaneActions`, Git helpers, shared path/time helpers (`baseKey`, `pad`, `clock`, `real`), porcelain conflict parsing, `workerInfo`, `branchDiagram`, and `closeAndMerge` / `closeAndDiscard` / `catchUpWithBranch`.

## What makes this hard to draw as one story

- `workshop.mjs` and `lanes.mjs` still share mutable `ctx` and `shop` state with `boards.mjs` through callback bags from `ui.mjs`, while `lanes.mjs` mixes low-level Git primitives, branch-diagram rendering and destructive close workflows in one file.

Use the links below to navigate: [Top map](README.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
