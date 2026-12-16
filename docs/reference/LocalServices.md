# Local services

This file covers agent-room's local-only services: the MCP stdio service (Hermes), personal notes (**My notes**), and the host shell (**Terminal**). Domain map: [LocalServices](../maps/LocalServices.md).

## MCP service (Hermes)

`src/mcp.mjs` provides a local MCP service over stdio (`node src/mcp.mjs`) for local clients such as Hermes Agent. Whenever a server opens a room, it records the room's canonical root folder in `~/.local/state/agent-room/rooms.json` (never removing entries automatically). All tools talk to the running server on `127.0.0.1` (`AGENT_ROOM_PORT`, default `5566`) and report plainly when no server answers. Tools that take `board` accept either a full ref (`discussions/<name>` or `brainstorms/<name>`) or a bare folder name (refused if ambiguous):

- `list_rooms`: lists saved rooms (skipping folders that no longer exist) plus rooms open on the running local server (`/__health` and per-room health endpoints), with each room's running status and active board.
- `list_boards(root)`: lists open dated folders in `discussions/` and `brainstorms/` (not `discussions/archive/` or `discussions/deferred/`) without reading file contents, marking the active board or brainstorm when that room is running on the server.
- `read_board(root, board)`: reports the board's status (working, waiting for the User, or blocked/paused with the UI's reason), recent messages, and session token totals. Open boards are read from their own context (`/r/<id>/__board`); unopened boards are read from saved checkpoints and transcripts on disk.
- `open_board(root, board)`: for a room already loaded on the server, returns the existing context if the board is already open without opening a duplicate; otherwise opens it in a new context (`/__open-board`, as Resume does) without closing or switching any other open context. Refuses with 409 if the room is not loaded on the server.
- `send_message(root, board, text)`: posts to `/r/<id>/__say` of that board's open context only (refused if the board isn't open, or with 409 if the context switched to another board before dispatch). Accepts plain messages and `/summary` only, refusing every other slash command using `/__say`'s own input parsing.
- `get_usage()`: returns the running server's cached subscription quota gauges (`/__usage`, never a fresh provider probe), with percent used, time window, reading age, `"unavailable"` when missing, and a marker when a value is the last successful reading after a failed refresh.
- `list_board_queue(root)`: lists queued board files in `discussions/queue/` (when that directory resolves inside the room) in saved queue order, with exact file name, kind, title, why, from, by, and date (omitting launch status).
- `read_queued_board(root, fileName)`: reads the raw Markdown (front matter and body) of a single eligible regular queued board file in `discussions/queue/`, accepting either the bare file name or `discussions/queue/<name>`.

To register it in Hermes, add an entry under `mcp_servers` in `~/.hermes/config.yaml` (set `env.AGENT_ROOM_PORT` if your server runs on a port other than `5566`):

```yaml
mcp_servers:
  agent-room:
    command: node
    args:
      - /path/to/agent-room/src/mcp.mjs
    env:
      AGENT_ROOM_PORT: "5566"
```

## My notes

Control bar → **My notes** (available from this computer or the room's own LAN addresses, not Tailscale MagicDNS names; see [Access and limits](Launch.md#access-and-limits)) holds your own free-text notes for this room's folder, separate from a board's `notes.md`:

- **Editor and list:** includes **New**, a note list (title and last-saved date), and an editor with **Save**, **Remove** (confirms inside the panel first), and **💡 Brainstorm**. A note's first line is its title (or `Untitled` when it is a tag line). Notes are saved only by **Save**.
- **Tags:** add tags as the whole last non-empty line using `#word` or `#[words with spaces]` separated by spaces (anything else on that line makes it ordinary text). Tags display in lowercase with duplicates counted once and bracketed tags space-trimmed/collapsed; each tag gets a consistent derived color on note rows and in the filter bar above the list (click a filter tag to filter, click again to clear).
- **💡 Brainstorm:** starts a brainstorm with the entire current editor text in its message box, closing My notes and keeping unsaved edits without changing the saved note. Unavailable for a blank note or when a board cannot be created, and asks for the same second click as the Brainstorms header when needed.
- **Unsaved changes:** closing or switching services hides the panel without asking and keeps unsaved edits. Unsaved changes are never dropped without asking: the panel opens and asks before switching notes, clicking **New**, or switching board or room in this window; leaving or reloading triggers the browser's leave-page warning; automatic refresh after a code change keeps them and reopens **My notes**.
- **Storage:** Markdown files on the agent-room computer in `~/.local/share/agent-room/notes/<hash of the room folder>/`, one per note, named by time and random letters (never the title): never in the room's folder, never replicated, and not shown to agents.

## Terminal

Control bar → **Terminal** (local pages only: `127.0.0.1` or `localhost`; see [Access and limits](Launch.md#access-and-limits)) opens a shell on this computer in the room's folder using [ghostty-web](https://github.com/coder/ghostty-web). Opening it starts a fresh shell fitted to the Services panel (refitting on window resize); switching services or closing the panel hides the terminal while keeping the shell running (shown by a green dot on the **Terminal** Control bar button). Click **End shell** inside the panel to stop it (reloading the page or stopping the server also ends it).
