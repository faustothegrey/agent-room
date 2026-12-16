# Schedule

**Promise:** Store per-room scheduled research tasks on disk, decide when a task is due (time, prompt health, quota floor), ask Boards to start or resume a scheduled research board through a narrow interface, record run outcomes for the UI and attention list, and decide a summary's delegated follow-up: which queued-board snapshot a summary keeps, and whether its agreed `Schedule:` line is accepted.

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

- `src/scheduler.mjs` — `createScheduler`: `scheduleFile`, `readSchedule`, `writeSchedule`, `broadcastSchedule`, `getSchedule`, `saveSchedule`, `runScheduledTask`, `checkSchedule`, `scheduledAttention` (turns tasks' and queued boards' `lastRun` into attention items); follow-up grants (`getFollowUpGrant`, `setFollowUpGrant`, `isGrantSpent`, `activeFollowUpGrant`, `isSummarySpent`) and a summary's delegated follow-up: `parseSummarySchedule`, `nextDraftSnapshot` (the queued-board snapshot after each summary draft: consecutive drafts naming the same queue file and time keep the first; a different valid line takes a new one; a draft with no valid line clears it; a pass or failed turn leaves it), `delegatedScheduleRequest` (the request for `scheduleDelegatedQueue`, or the ignore reason and its note text, writing nothing) and `scheduleDelegatedQueue` (books it and spends the grant).

## Interface boundary

- Receives only a plain `{ root, scheduleFile }` room descriptor (never mutable `ctx` or `shop`), `boardKinds.isSchedulable`, a narrow Boards interface (`listSchedulableBoards`, `boardKindOfRef`, `inspectResearchBoard`, `inspectQueuedBoard`, `runResearchBoard`, and for delegated follow-ups `currentBoard` and `fromNamesCurrentBoard`) owned by `src/boards.mjs`, a narrow Queue interface (`inspectQueuedBoard`, `startQueuedBoard`), provider hooks (`testPrompt`, `fetchQuota`, `checkQuotaFloor`), and optional screen notifications (`onChange`, `onNotice`).
- `src/ui.mjs` owns the per-workshop interval timer (`startScheduler`, `stopSchedulerIfLast`) and calls `checkSchedule` on each tick. For a summary it keeps the sequencing: `runSummary` passes each draft to `nextDraftSnapshot`, and `applyDelegatedSchedule` passes the grant captured at the summary's start and the board's active one (resolved by Schedule's `activeFollowUpGrant` from plain facts read in `ui.mjs`) to `delegatedScheduleRequest`, then shows its note or books through `scheduleDelegatedQueue`, clears `ctx.state.allowScheduledFollowUp` and refreshes the header.
- Tested directly without `ui.mjs` or `ctx` in `test/scheduler.test.mjs`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
