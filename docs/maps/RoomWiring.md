# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to their owners, combine attention signals, and publish assembled room state.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  DomainPorts["DomainPorts<br/>Binds narrow ports & helper bags"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  AttentionJoin["AttentionJoin<br/>Combines waiting, round & schedule items"]
  TimersWatchers["TimersWatchers<br/>Schedule timer & queue watcher"]

  Loader -->|wires| DomainPorts
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  Loader -->|starts| TimersWatchers
  CommandRouter -->|calls domains via| DomainPorts
  HttpRouter -->|calls domains via| DomainPorts
  HttpRouter -->|builds list via| AttentionJoin
```

## Source files

- `src/ui.mjs` — room setup and reload adoption, command and HTTP routing, attention aggregation, schedule/queue timer wiring and room-state publication. It connects a delegated launch's opening round and summary or first worker task to Boards before resolving the scheduled run. It compares queue filenames around eligible discussion rounds and asks Queue and Schedule whether a new follow-up should trigger a summary. It passes the summary participants and the approved queue snapshot to Schedule for delegated bookings.
- `src/cli.mjs` and `src/ui.mjs` carry the queued opening's origin through the input loop. The opening-message callback resets Schedule's board count when it records accepted human input.

## What remains hard to draw

- `src/ui.mjs` passes a helper and `lanes.mjs` callback bag to `createWorkshop` rather than narrow ports.
- `src/ui.mjs` reads Workshop's shop directly to render busy workers and stop buttons in the room header.
- Boards and Worker share one `ctx` whose owner changes on board switch (see [board switch contract](../architecture.md#board-switch)).
- `load` adopts room-wide Maps (`closing`, `rollbacks`, `work`) by reference so in-flight contexts survive Reload.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · [Schedule](Schedule.md) · [Queue](Queue.md) · [Providers](Providers.md) · [Settings](Settings.md) · Details in [docs/architecture.md](../architecture.md).
