# RoomWiring

**Promise:** Join the reloadable domains into one live room, route slash commands and HTTP requests to the owning domain, and publish room state to open pages.

```mermaid
flowchart LR
  Loader["Loader<br/>Reloads modules & builds ctx"]
  CommandRouter["CommandRouter<br/>Dispatches /commands & rounds"]
  HttpRouter["HttpRouter<br/>Routes /r/room & /__attention"]
  CallbackBags["CallbackBags<br/>Binds 150+ cross-domain callbacks"]
  LeakedRules["LeakedRules<br/>waitingState, rulebook & catalogs"]

  Loader -->|wires| CallbackBags
  Loader -->|binds| CommandRouter
  Loader -->|binds| HttpRouter
  CommandRouter -->|calls domains via| CallbackBags
  HttpRouter -->|reads state & calls| LeakedRules
```

## Source files

- `src/ui.mjs` — room setup (`load`, `reloaded`), `handleLine`, `route`, `openList`, `waitingState`, `attentionItems`, and provider model catalogs.

## What makes this hard to draw as pure wiring

- `ui.mjs` is not pure joining code today: it owns `waitingState`/attention precedence rules, board-kind rulebook selection, and Agy/Codex model catalogs, while mediating a circular web of 63/46/28/17 callbacks and one shared mutable `ctx` across `boards`, `workshop`, `lanes` and `scheduler`.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
