# Schedule

**Promise:** Store per-room scheduled research tasks, guard due runs by time, prompt health and quota floor, trigger runs through Boards, and evaluate a summary's delegated follow-up schedule.

```mermaid
flowchart LR
  ScheduleStore["ScheduleStore<br/>Reads & validates schedule.json"]
  SummaryBooking["SummaryBooking<br/>Checks room switch, agreement and board count"]
  DueCheck["DueCheck<br/>Matches local time & prevents catch-up"]
  QuotaGuard["QuotaGuard<br/>Checks prompt health & quota floor"]
  TaskRunner["TaskRunner<br/>Starts scheduled boards and recovers interrupted appointments"]
  OutcomeLog["OutcomeLog<br/>Records lastRun & notifies screens"]

  SummaryBooking -->|saves appointment and spends a start together| ScheduleStore
  ScheduleStore -->|lists due tasks for| DueCheck
  DueCheck -->|triggers| TaskRunner
  TaskRunner -->|checks before & between laps| QuotaGuard
  TaskRunner -->|saves run status in| OutcomeLog
  OutcomeLog -->|writes back to| ScheduleStore
```

## Source files

- `src/scheduler.mjs` — schedule storage, due checks, quota guard, scheduled run execution, attention items and delegated follow-up decisions. It stores the room's agent-start switch, each board's remaining starts, and the summaries already booked. Disabling the switch removes unstarted delegated appointments, including during preflight. It waits for the opening round and summary or the first worker task, and asks Boards to recover a delegated return when it finds an interrupted appointment.

## What remains hard to draw

- The per-workshop interval timer and summary-draft sequencing live in `src/ui.mjs` (`RoomWiring`), while `src/scheduler.mjs` owns the rules and state.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
