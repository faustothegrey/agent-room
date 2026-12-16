# LocalServices

**Promise:** Provide three independent local-only services with no coupling to board or worker internals: personal notes, a host terminal shell and a local MCP stdio bridge.

```mermaid
flowchart LR
  NotesService["NotesService<br/>Per-room personal notes & tags"]
  HostShell["HostShell<br/>Local-only PTY WebSocket & Finder"]
  McpBridge["McpBridge<br/>Local stdio bridge for rooms, boards, queue, chat & usage"]
  LocalState["LocalState<br/>Outside-room storage on this host"]

  NotesService -->|reads & writes| LocalState
  HostShell -->|spawns shell in room folder| LocalState
  McpBridge -->|reads saved rooms, checkpoints, queue state & local server HTTP| LocalState
```

## Source files

- `src/notes.mjs` — per-room personal notes and tag storage outside the room folder.
- `src/host-shell.mjs` — loopback-only PTY WebSocket shell and macOS Open-in-Finder helper.
- `src/mcp.mjs` — local MCP JSON-RPC stdio server talking to the running server over loopback HTTP.

## What remains hard to draw

- Three independent local-only services share this page only to keep the top map compact.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
