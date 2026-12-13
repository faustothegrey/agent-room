# LocalServices

**Promise:** Provide three independent local-only services with narrow interfaces and no coupling to board or worker internals: personal notes, a host terminal shell, and a local MCP stdio bridge.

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

- `src/notes.mjs` — personal notes CRUD and tag storage outside the room folder (`test/notes.test.mjs`).
- `src/host-shell.mjs` — loopback-only token endpoint, `node-pty` WebSocket shell, `ownHost` check, and macOS Open-in-Finder (`test/host-shell.test.mjs`).
- `src/mcp.mjs` — local MCP JSON-RPC stdio server (`list_rooms`, `list_boards`, `read_board`, `open_board`, `send_message`, `get_usage`, `list_board_queue`, `read_queued_board`) talking to the running server over `127.0.0.1` (`test/mcp.test.mjs`).

## Notes

- Each of the three services is already orthogonal with its own test suite; they share this page only to keep the top map compact.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
