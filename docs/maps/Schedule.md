# Schedule

**Promise:** Store per-room scheduled research tasks on disk, decide when a task is due (time, prompt health, quota floor), ask Boards to start or resume a scheduled research board through a narrow interface, and record run outcomes for the UI and attention list.

```mermaid
flowchart LR
  ScheduleStore["ScheduleStore<br/>Reads & validates schedule.json"]
  DueCheck["DueCheck<br/>Matches local time & prevents catch-up"]
  QuotaGuard["QuotaGuard<br/>Checks prompt health & quota floor"]
  TaskRunner["TaskRunner<br/>Requests research run via Boards"]
  OutcomeLog["OutcomeLog<br/>Records lastRun & notifies screens"]

  ScheduleStore -->|lists due tasks for| DueCheck
  DueCheck -->|triggers| TaskRunner
  TaskRunner -->|checks before & between laps| QuotaGuard
  TaskRunner -->|saves run status in| OutcomeLog
  OutcomeLog -->|writes back to| ScheduleStore
```

## Source files

- `src/scheduler.mjs` — `createScheduler`: `scheduleFile`, `readSchedule`, `writeSchedule`, `broadcastSchedule`, `getSchedule`, `saveSchedule`, `runScheduledTask`, `checkSchedule`.

## Interface boundary

- Receives only a plain `{ root, scheduleFile }` room descriptor (never mutable `ctx` or `shop`), `boardKinds.isSchedulable`, a narrow Boards interface (`listSchedulableBoards`, `boardKindOfRef`, `inspectResearchBoard`, `runResearchBoard`) owned by `src/boards.mjs`, provider hooks (`testPrompt`, `fetchQuota`, `checkQuotaFloor`), and optional screen notifications (`onChange`, `onNotice`).
- `src/ui.mjs` owns the per-workshop interval timer (`startScheduler`, `stopSchedulerIfLast`) and calls `checkSchedule` on each tick.
- Tested directly without `ui.mjs` or `ctx` in `test/scheduler.test.mjs`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
