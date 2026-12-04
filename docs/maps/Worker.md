# Worker

**Promise:** Run per-board worker instructions in isolated Git worktrees, drive auto dev's summary-to-worker cycle, and manage lane holds, stop/retry controls, merge/discard/catch-up actions and branch diagrams.

```mermaid
flowchart LR
  WorkQueue["WorkQueue<br/>Per-lane queues, concurrency & holds"]
  AutoDev["AutoDev<br/>Summary parsing, relay & pause/finish"]
  StopRetry["StopRetry<br/>Stop now/after, retry & report check"]
  GitLanes["GitLanes<br/>Worktrees, status & ownership records"]
  CloseActions["CloseActions<br/>Merge, discard & catch-up previews"]
  BranchDiagram["BranchDiagram<br/>Mermaid gitGraph & mergeable status"]

  AutoDev -->|enqueues instructions in| WorkQueue
  StopRetry -->|cancels or retries in| WorkQueue
  WorkQueue -->|prepares & inspects| GitLanes
  CloseActions -->|reads snapshots & cleans| GitLanes
  GitLanes -->|feeds status to| BranchDiagram
```

## Source files

- `src/workshop.mjs` — `createWorkshop` (934 lines): per-lane queues, `PARALLEL_WORKERS`, workbench dispatch, auto dev (`autoDevOffer`, `startAutoDev`, `relay`, `finishAutoDev`), stop/retry, and worker/summary format checks.
- `src/lanes.mjs` — `createLaneActions` and Git helpers (1,301 lines): worktrees, porcelain conflict parsing, `workerInfo`, `branchDiagram`, and `closeAndMerge` / `closeAndDiscard` / `catchUpWithBranch`.

## What makes this hard to draw as one story

- `workshop.mjs` (46 callbacks) and `lanes.mjs` (17 callbacks) share mutable `ctx` and `shop` state with `boards.mjs` and `ui.mjs` (which also holds `waitingState`), while `lanes.mjs` mixes low-level Git primitives, branch-diagram rendering and destructive close workflows in one file.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
