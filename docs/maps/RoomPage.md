# RoomPage

**Promise:** Bridge the server–browser boundary over HTTP and SSE (`contract.d.ts`), render board documents with diffs/tables/diagrams/charts on the server (`DocsServer`), and provide the interactive React room page (`web/`) using server-emitted `boardPolicy`.

```mermaid
flowchart LR
  subgraph DocsServer["DocsServer (Server HTTP, rendering & SSE)"]
    HttpFacade["HttpFacade<br/>Reloadable router & static assets"]
    ScreenRoutes["ScreenRoutes<br/>__say, __work, __merge, __schedule, __queue"]
    DocRenderer["DocRenderer<br/>Markdown diff, CSV, charts & files"]
    EventStream["EventStream<br/>resetEvent & live SSE broadcast"]
  end

  subgraph BrowserShell["RoomPage (Browser React shell, web/)"]
    RoomApp["RoomApp<br/>Boards, chats, actions & dialogs"]
    ServicePanes["ServicePanes<br/>Providers, Schedule, Notes, Terminal"]
  end

  HttpFacade -->|delegates API calls to| ScreenRoutes
  HttpFacade -->|renders documents via| DocRenderer
  EventStream -->|"streams ResetEvent (with boardPolicy)"| RoomApp
  RoomApp -->|"posts commands & actions to"| ScreenRoutes
  RoomApp -->|hosts| ServicePanes
```

## Source files

- `src/contract.d.ts` — shared TypeScript contract for SSE events, room state and `BoardPolicy`.
- `src/screen-events.mjs` — `messageView`, `roomView`, `broadcast`, `endAll`, `resetEvent` (`@ts-check`ed against `contract.d.ts`).
- `src/docs.mjs`, `src/docs-routes.mjs`, `src/docs-http.mjs`, `src/docs-next.mjs` — reloadable HTTP facade, room input routes, file serving and Vite asset serving.
- `src/docs-files.mjs` — file listing, Markdown diff, CSV formulas, Mermaid/Vega-Lite rendering, and reviewed-version storage.
- `web/src/App.tsx`, `BoardQueue.tsx`, `RoomZones.tsx`, `ChatList.tsx`, `Services.tsx`, `Settings.tsx`, `Notes.tsx`, `Terminal.tsx`, `Office.tsx`, `WorkerInfoLine.tsx` — React room page (reads server-computed `room.boardPolicy` — including per-row action decisions — and keeps only labels and confirmation wording).

## What remains hard to draw cleanly

- `docs-files.mjs` still combines file listing, Markdown diffing, CSV formula evaluation, chart/diagram handling and reviewed-versions storage in one module. Its `boardDirs` helper lists dated folders under `discussions/` (including `archive/` and `deferred/`) without filtering by kind, and intentionally stays separate from `boards.mjs`'s `listedBoards` (which includes brainstorms and classifies rows for eligibility).

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
