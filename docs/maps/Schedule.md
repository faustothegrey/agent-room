# Schedule

**Promise:** Store per-room scheduled research tasks on disk, check the quota floor and provider health before and between laps, and run one-shot or recurring research boards on a workshop timer.

```mermaid
flowchart LR
  ScheduleStore["ScheduleStore<br/>Reads & validates schedule.json"]
  WorkshopTimer["WorkshopTimer<br/>Minute tick per room folder"]
  QuotaGuard["QuotaGuard<br/>Checks prompt health & quota floor"]
  TaskRunner["TaskRunner<br/>Opens or resumes research board"]
  OutcomeLog["OutcomeLog<br/>Records lastRun for UI & attention"]

  ScheduleStore -->|lists due tasks for| WorkshopTimer
  WorkshopTimer -->|triggers| TaskRunner
  TaskRunner -->|checks before & between laps| QuotaGuard
  TaskRunner -->|saves run status in| OutcomeLog
  OutcomeLog -->|writes back to| ScheduleStore
```

## Source files

- `src/scheduler.mjs` — `createScheduler` (363 lines): `getSchedule`, `saveSchedule`, `runScheduledTask`, timer lifecycle, and quota-guard integration.

## What makes this hard to draw on its own

- `scheduler.mjs` takes 28 callbacks from `ui.mjs` and depends on `boards.mjs` markers/sessions and `hub.addRoom` through shared `ctx` rather than a narrow boards interface.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
