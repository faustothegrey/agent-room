# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, combine domain signals for `/__attention` (`attentionItems`), own the per-workshop schedule timer wiring, and publish assembled room state (`roomView`, `boardPolicy`) to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  AttentionJoin["AttentionJoin<br/>Joins waiting & schedule outcomes"]
  ScheduleAdapter["ScheduleAdapter<br/>Binds narrow Boards & timer hooks"]
  CallbackBags["CallbackBags<br/>Binds Boards & Worker callbacks"]

  Loader -->|wires| CallbackBags
  Loader -->|wires| ScheduleAdapter
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  CommandRouter -->|calls domains via| CallbackBags
  HttpRouter -->|builds list via| AttentionJoin
  HttpRouter -->|calls domains via| CallbackBags
```

## Source files

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine`, `route`, `attentionItems` (joining Worker's `waitingState`/`waitingAttention` with Schedule's `readSchedule` and Boards' titles), `startScheduler`/`stopSchedulerIfLast` timer wiring, `header` (delegating to `screen-events.mjs`'s typed `roomView`), `openList`, and thin re-exports of moved symbols for tests.

## What remains hard to draw

- `Schedule` now connects through a narrow interface (`{ root, scheduleFile }`, Boards ops, Providers hooks, notify), and `ui.mjs` holds no domain rules of its own, but it still mediates shared mutable `ctx` and callback bags between `boards`, `workshop` and `lanes` (remaining Step 5 slices).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · [Schedule](Schedule.md) · [Providers](Providers.md) · Details in [docs/architecture.md](../architecture.md).
