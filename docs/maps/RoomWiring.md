# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, and publish assembled room state (`roomView`, `boardPolicy`) to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  CallbackBags["CallbackBags<br/>Binds cross-domain callbacks"]

  Loader -->|wires| CallbackBags
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  CommandRouter -->|calls domains via| CallbackBags
  HttpRouter -->|calls domains via| CallbackBags
```

## Source files

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine`, `route`, `header` (delegating to `screen-events.mjs`'s typed `roomView`), `openList`, and thin re-exports of moved symbols for tests.

## What remains hard to draw

- `ui.mjs` no longer holds board-kind rulebook choice, `waitingState`/attention rules, or provider model catalogs, but it still mediates shared mutable `ctx` and large callback bags across `boards`, `workshop`, `lanes` and `scheduler` (Step 5).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · [Providers](Providers.md) · Details in [docs/architecture.md](../architecture.md).
