# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, and publish room state (including `boardPolicy`) to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  CallbackBags["CallbackBags<br/>Binds 150+ cross-domain callbacks"]
  LeakedRules["LeakedRules<br/>waitingState & model catalogs"]

  Loader -->|wires| CallbackBags
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  CommandRouter -->|calls domains via| CallbackBags
  HttpRouter -->|reads state & calls| LeakedRules
```

## Source files

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine`, `route`, `openList`, `waitingState`, `attentionItems`, and provider model catalogs.

## What makes this hard to draw as pure wiring

- Board-kind rulebook choice and eligibility now delegate to `src/board-kinds.mjs`, but `ui.mjs` still owns `waitingState`/attention precedence rules and Agy/Codex model catalogs while mediating shared mutable `ctx` and callback bags across `boards`, `workshop`, `lanes` and `scheduler`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
