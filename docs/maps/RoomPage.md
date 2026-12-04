# RoomPage

**Promise:** Bridge the server–browser boundary over HTTP and SSE (`contract.d.ts`), render board documents with diffs/tables/diagrams/charts, and provide the interactive React room page.

```mermaid
flowchart LR
  subgraph ServerEdge["Server HTTP & SSE edge"]
    HttpFacade["HttpFacade<br/>Reloadable router & static assets"]
    ScreenRoutes["ScreenRoutes<br/>__say, __work, __merge, __schedule"]
    DocRenderer["DocRenderer<br/>Markdown diff, CSV, charts & files"]
    EventStream["EventStream<br/>resetEvent & live SSE broadcast"]
  end

  subgraph BrowserShell["Browser React shell (web/)"]
    RoomApp["RoomApp<br/>Boards, chats, actions & dialogs"]
    ServicePanes["ServicePanes<br/>Providers, Schedule, Notes, Terminal"]
  end

  HttpFacade -->|delegates API calls to| ScreenRoutes
  HttpFacade -->|renders documents via| DocRenderer
  EventStream -->|"streams ResetEvent / ScreenEvent"| RoomApp
  RoomApp -->|"posts commands & actions to"| ScreenRoutes
  RoomApp -->|hosts| ServicePanes
```

## Source files

- `src/contract.d.ts` — shared TypeScript contract for SSE events, room state and actions.
- `src/screen-events.mjs` — `messageView`, `broadcast`, `endAll`, `resetEvent` (`@ts-check`ed against `contract.d.ts`).
- `src/docs.mjs`, `src/docs-routes.mjs`, `src/docs-http.mjs`, `src/docs-next.mjs` — reloadable HTTP facade, room input routes, file serving and Vite asset serving.
- `src/docs-files.mjs` — file listing, Markdown diff, CSV formulas, Mermaid/Vega-Lite rendering, and reviewed-version storage.
- `web/src/App.tsx`, `RoomZones.tsx`, `ChatList.tsx`, `Services.tsx`, `Settings.tsx`, `Notes.tsx`, `Terminal.tsx`, `Office.tsx`, `WorkerInfoLine.tsx` — React room page.

## What makes this hard to draw cleanly

- `docs-files.mjs` combines file listing, Markdown diffing, CSV formula evaluation, chart/diagram handling and reviewed-versions storage, while `web/src/App.tsx` re-derives board-kind policy (worker eligibility, conversions, Close, Delete) instead of receiving eligibility over `contract.d.ts`.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
