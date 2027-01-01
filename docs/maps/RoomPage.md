# RoomPage

**Promise:** Bridge the server–browser boundary over HTTP and SSE (`contract.d.ts`), render board documents on the server, and provide the interactive React room page driven by server-emitted `boardPolicy`.

```mermaid
flowchart LR
  subgraph DocsServer["DocsServer (Server HTTP, rendering & SSE)"]
    HttpFacade["HttpFacade<br/>Reloadable router & static assets"]
    ScreenRoutes["ScreenRoutes<br/>__say, __work, __merge, __schedule, __queue"]
    DocRenderer["DocRenderer<br/>Markdown diff, CSV, charts & files"]
    EventStream["EventStream<br/>resetEvent & live SSE broadcast"]
  end

  subgraph BrowserShell["RoomPage (Browser React shell, web/)"]
    RoomApp["RoomApp<br/>Room shell, chats, actions & dialogs"]
    BoardList["BoardList<br/>Sidebar sections, ordering & row actions"]
    ServicePanes["ServicePanes<br/>Providers, Schedule, Notes, Terminal"]
  end

  HttpFacade -->|delegates API calls to| ScreenRoutes
  HttpFacade -->|renders documents via| DocRenderer
  EventStream -->|"streams ResetEvent (with boardPolicy)"| RoomApp
  RoomApp -->|"posts commands & actions to"| ScreenRoutes
  RoomApp -->|hosts| BoardList
  RoomApp -->|hosts| ServicePanes
```

## Source files

- `src/contract.d.ts` — shared TypeScript contract for SSE events, room state and `BoardPolicy`.
- `src/screen-events.mjs` — typed room/message view shaping and live SSE broadcast helpers.
- `src/docs.mjs`, `src/docs-routes.mjs`, `src/docs-http.mjs`, `src/docs-next.mjs` — reloadable HTTP facade, room input routes, file serving and Vite asset serving.
- `src/docs-files.mjs` — file listing, Markdown diffs, CSV formulas, Mermaid/Vega-Lite rendering and reviewed-version storage.
- `web/src/` — React room page (`App.tsx`), sidebar board list with the Porch's fixed row (`BoardList.tsx`, `BoardQueue.tsx`, `boardRowStatus.ts`), hold-to-talk voice input (`VoiceInputButton.tsx`) and service panes reading server-computed `boardPolicy`. Schedule renders and saves the room’s Agents may start boards switch in `Services.tsx`.

## What remains hard to draw

- `src/docs-files.mjs` bundles file listing, Markdown diffing, CSV formula evaluation, chart rendering and reviewed-version storage in one module.
- `docs-files.mjs`'s `boardDirs` lists raw `discussions/` folders without kind filtering, intentionally separate from `boards.mjs`'s `listedBoards`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · Details in [docs/architecture.md](../architecture.md).
