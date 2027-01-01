# Launch

This file covers launch options and slash commands, the macOS Dock launcher, Reload/Restart/Quit/Shutdown, and access and limits. Domain map: [ServerHost](../maps/ServerHost.md).

## Launch options and commands

Agent specifications use `provider[:name[:model]]`; discussion agents are comma-separated.
Without saved defaults or overrides, they are `claude,codex` and the worker is `claude:Worker`.

```sh
node src/cli.mjs --cwd ~/Software/some-project
node src/cli.mjs --agents claude:Ada:opus,codex:Linus --worker codex:Worker
node src/cli.mjs --port 6000
node src/cli.mjs --no-screen
node src/cli.mjs --open
node src/cli.mjs --open-primary
node src/cli.mjs --help
```

`--port 0` requests any available port; the usual default is 5566. `--open` opens the launch room's page even without an interactive terminal. `--open-primary` loads the primary room (if set in `~/.config/agent-room/primary-room.json` and not already open, using saved agent defaults or the launch room's settings) after the launch room and any restored rooms, then opens that room's page once in the browser (falling back to the launch room if no primary is set, or if its folder is missing or fails to open, logging the reason). Restart never passes `--open-primary` on.

| Command | Effect |
|---|---|
| `/docs` | Browse documents; in terminal mode, ↑/↓ selects, Enter opens, Esc leaves the picker. |
| `/resume <folder-name>` | Show an open sprint, continue a paused checkpoint, or reopen a closed sprint with fresh sessions from its closing statement. `archive/…` or `deferred/…` is made active first; `brainstorms/<folder-name>` (and `brainstorms/archive/…`, `brainstorms/deferred/…`) resumes a brainstorm (making it active first if archived or deferred). |
| `/fresh <folder-name>` | Start fresh: new sessions there, from its closing statement or pending handoff, notes and its checkpoint's latest summary; the saved sessions and chat are discarded. `brainstorms/<folder-name>` (and `brainstorms/archive/…`, `brainstorms/deferred/…`, made active first): from its latest summary or its transcripts. |
| `/new` | On the screen, open a new sprint beside this one (which stays open). In the terminal, end this session; your next message starts a new sprint. Its worker tasks finish in its own worker session; the new sprint's worker starts fresh. Refused in data-analysis rooms. |
| `/close` | Close the sprint shown; `/close <folder-name>` also closes a paused one. Waits for its worker, writes a closing statement (appending a pending-work line if the branch has unmerged commits or uncommitted edits), and keeps the worker branch and worktree intact (refuses immediately if tasks are queued behind an unresolved-edits hold). |
| `/porch` | Open the room's one [Porch](Boards.md#the-porch), or switch to it if it is open (on the screen beside this one; in the terminal, ending this session). `/resume porch` does the same. |
| `/fresh porch` | Start a [new conversation](Boards.md#new-conversation) on the Porch: one agent updates its map, then the chat clears and every agent gets a new session. Refused, with the reason, while the Porch is busy or before you have written in the current conversation. |
| `/brainstorm` | Start a brainstorm (on the screen beside this one; in the terminal, ending this session). Its first message names it in `brainstorms/`. |
| `/analysis` | Start an analysis board in a data-analysis room (`type: data-analysis` in `room.md`; refused in app rooms). On the screen it opens beside this one; in the terminal it ends this session. Its first message names it in `discussions/<date>-<title>/` with a `.analysis` marker. Agents get `citizenship.md` + `group-chat.md` + `analyzing.md` (they do the analysis themselves and maintain reusable source facts in the room's `knowledge/` folder), up to 10 laps per message, no worker or Auto dev, manual `/summary` and [automatic summaries for queued follow-ups](QueueAndSchedule.md#delegated-follow-up-scheduling), and Close writes `closing-statement.md`. |
| `/research` | Start a research board (on the screen beside this one; in the terminal, ending this session). Its first message names it in `discussions/<date>-<title>/` with a `.research` marker that saves its kind: on the screen, the **Deep** and **Theoretical** toggles beside the message box (shown only before the first message; both may be on, neither is Feasibility) go with that first message, and the kind can't be changed afterwards. A marker with no kind (older boards, a brainstorm turned into research) is Feasibility. Agents get `citizenship.md` + `group-chat.md` + `researching.md`, an opening prompt naming the kind and which of its sections apply, up to 30 laps per message on a Deep board and 6 otherwise, no worker or Auto dev, manual `/summary` and [automatic summaries for queued follow-ups](QueueAndSchedule.md#delegated-follow-up-scheduling), and Close writes `closing-statement.md`. New research can also be scheduled in **Schedule**. |
| `/convert brainstorms/<folder-name>` | Turn into a sprint (app rooms only): the folder moves to `discussions/`, the agents keep their sessions and are told. |
| `/convert discussions/<folder-name>` | Turn a research board into a sprint in the same folder (app rooms only), with fresh agent sessions and sprint rules; linked recurring tasks are turned off. |
| `/convert brainstorms/<folder-name> analysis` | Turn into an analysis board (data-analysis rooms only): the folder moves to `discussions/` with a `.analysis` marker, old sessions end, and the same agents start fresh with `analyzing.md`, reading its `transcripts/` and latest summary. |
| `/convert discussions/<folder-name> analysis` | Turn a research board into an analysis board in the same folder (data-analysis rooms only): removes `.research`, writes `.analysis`, starts fresh sessions with `analyzing.md`, and turns off linked recurring tasks. |
| `/convert brainstorms/<folder-name> research` | Turn into research: the folder moves to `discussions/` with a `.research` marker (a Feasibility board), old sessions end, and the same agents start fresh with the research rulebook, reading its `transcripts/` and latest summary. Refused while a round or summary is running. |
| `/delete <ref>` | Delete a closed brainstorm (`brainstorms/<folder-name>`, `brainstorms/archive/…`, `brainstorms/deferred/…`), closed research or analysis board (`<folder-name>`, `archive/…`, `deferred/…`), or closed archived/deferred sprint or workbench (`archive/<folder-name>`, `deferred/<folder-name>`), removing its folder, checkpoint and any finished rollback entry from this room (refuses if a `worker/<name>` branch/worktree, worker task, or running/queued rollback remains). |
| `/rollback <folder-name>` | Queue Archive with rollback as a worker task; review its report before archiving. |
| `/archive-rollback <folder-name>` | Explicitly confirm archive after a successful rollback report (switch away first). |
| `/move <folder-name> active\|archive\|deferred` | Move a closed sprint or closed brainstorm (`brainstorms/<folder-name>`, `brainstorms/archive/…`, `brainstorms/deferred/…`) into `archive/` or `deferred/`, or move it back to active without reopening it. |
| `/summary` | Request an agreed summary. |
| `/autodev` | Start (or restart) auto dev from the latest agreed summary's worker instruction. |
| `/usage` | Show session tokens and subscription quotas. |
| `/reload` | Reload source modules and all agent rulebooks; retain conversation and provider sessions. |
| `/restart` | Screen only: a new server process on the same port, with every room, each resuming its discussion in use from its checkpoint. |
| `/quit` | Quit room: end this room only, closing every discussion open in its folder and stopping its running agent and worker programs. |
| `/shutdown` | Screen only: Shutdown server, ending every room (the same as `POST /__shutdown`). |

## macOS Dock launcher

### Building the launcher and icon

Build or replace the launcher after quitting its existing instance:

```sh
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/Agent Room.app" # osacompile ignores -s (stay open) when updating an app
osacompile -s -o "$HOME/Applications/Agent Room.app" scripts/dock-launcher.applescript
```

Give it the room's icon (requires `rsvg-convert` via `brew install librsvg`; keep the mark in `scripts/icon.svg` and `web/public/favicon.svg` in sync; re-signing is required after changing the bundle):

```sh
app="$HOME/Applications/Agent Room.app"; icons="$(mktemp -d)/applet.iconset"; mkdir "$icons"
for s in 16 32 128 256 512; do
  rsvg-convert -w $s -h $s scripts/icon.svg -o "$icons/icon_${s}x${s}.png"
  rsvg-convert -w $((s*2)) -h $((s*2)) scripts/icon.svg -o "$icons/icon_${s}x${s}@2x.png"
done
iconutil -c icns "$icons" -o "$app/Contents/Resources/applet.icns"
plutil -remove CFBundleIconName "$app/Contents/Info.plist"
codesign --force --sign - "$app"
```

### Behaviour and logs

- Drag `Agent Room.app` into the Dock. It serves nothing itself: the server is one `node src/cli.mjs` process for all rooms.
- If a server already answers on port `5566` (wherever started and in whatever folder), the app opens `/__room`, which redirects to the primary room if open, otherwise the first room; otherwise it runs `npm start -- --open-primary` in `/Users/fausto/Software/agent-room` without replication, loading and opening the primary room if set (to replicate with `charon`, add `--node Mac --peer charon=http://192.168.178.70:5566` to the script and rebuild; rebuild the Dock app once after updating to `--open-primary`, and rebuild too if the checkout changes). Only the app reuses a running process: `npm start` in a terminal still picks a free port when `5566` is taken.
- The app follows the server's 3-second heartbeat, waiting for a slow or busy server while its remembered process is still alive. Closing the browser leaves the server running (clicking the Dock icon opens a new tab); Restart keeps the app running. When the server stops (Shutdown server or quitting its last room), the app quits too; quitting the app from the Dock shuts the server down via `POST /__shutdown`.
- The script checks for `node`, `claude`, and `codex` through a login shell with Homebrew and `~/.local/bin` paths. Its log is `~/Library/Logs/agent-room.log` (replaced on each launch); if a server it started fails to start or ends with an error, an alert shows the log's tail. Transcripts remain in their own folders.

## Reload, Restart, Quit room and Shutdown server

- **Reload:** loads code and rulebook edits across every room (each between its own rounds, waiting behind an ongoing round and its automatic summary) without losing conversations. Open pages refresh automatically when built assets changed, keeping what you were typing.
- **Restart:** click twice to replace the server process on the same address, for changes Reload cannot load (such as `cli.mjs`, `host-shell.mjs`, or `notes.mjs`). It acts on the whole server: the new process brings back every room with its current agents and worker, resuming each active board from its latest checkpoint (the same agent and worker sessions and chat, as of its last round; see [Checkpoints, Continue, Resume and Start fresh](Boards.md#checkpoints-continue-resume-and-start-fresh)), and open pages reload automatically.
- **Quit room:** click twice to end this room only, closing every board open in its folder. It waits up to 30 seconds for an in-progress round (and lines queued before it), then stops agents mid-turn (ending the round as failed) and stops running agent and worker programs before clearing state; interrupted workers, mid-turn agents, and unstarted queued instructions are reported on screen and in the log. Other rooms keep running; when the last room quits, the server ends.
  - Provider programs run in separate process groups; cleanup sends `SIGTERM`, then `SIGKILL` after 5 seconds, stopping child commands too (commands that deliberately detach into a new session escape this group and require OS supervision).
- **Shutdown server:** click twice to end every room, then the server. The button, Dock Quit, `/shutdown`, and `curl` all use `POST /__shutdown` (from a room page's own host and origin).
  - If any room has a running discussion round or worker instruction, Shutdown and Restart list those rooms and require confirmation (running workers may be stopped at once, leaving partial changes): the page asks before retrying, unconfirmed endpoint requests return HTTP 409 (confirmation uses `?confirmed=yes`), and the Dock launcher shows a native Cancel / Shutdown dialog (Cancel leaves both running). Otherwise Shutdown and Restart start immediately; each room ends as with Quit room within 30 seconds.

## Access and limits

- **Filesystem and CLI permissions:** agents have full filesystem access; keeping discussion output inside the active board is an instruction, not a sandbox, and the worker may edit files and run commands where asked.
  - Claude gets pre-approved Bash, file tools, web search/fetch, sub-agents, skills, and allowed look-and-click Chrome tools, with strict MCP configuration (not your claude.ai connectors).
  - Codex runs without a sandbox and with live web search configured.
  - Agy runs with `--dangerously-skip-permissions` and also loads its own local instructions; its rulebook is prefixed to the first prompt and resent when it changes.
- **Network and LAN access:** the server listens on `0.0.0.0`, so devices on the LAN can open its printed IP address and send instructions to local agents. This version has no authentication — use it on a trusted LAN. Browser input endpoints require JSON requests and the room's own Origin when supplied.
- **Local service restrictions:**
  - **Terminal** is loopback-only: its token and WebSocket requests are refused unless from loopback with Host `localhost`, `127.0.0.1`, or `[::1]` and (for WebSocket) a matching Origin and the server's random token (as in ghostty-web's demo server). It runs with your account's rights; any local program sending those headers can reach it.
  - **My notes** works from the room's own addresses (`localhost`, `127.0.0.1`, `[::1]`, this machine's hostname and `.local` name, or its IPv4 addresses; Tailscale MagicDNS names are excluded), requiring a matching Origin when sent and JSON for changes; notes stay stored on the agent-room computer.
  - **Voice input (`POST /__transcribe`)** transcribes push-to-talk recordings using the sibling `LocalTTS` checkout beside the main `agent-room` checkout by default; set `AGENT_ROOM_LOCALTTS` to override the `LocalTTS` folder path (needed when running from a worker worktree). The route requires the room's own host, a matching `http://<host>` Origin, and a raw `audio/webm`, `audio/ogg`, or `audio/mp4` body up to 10 MB, and runs one transcription at a time (deleting its private temporary file afterwards). Because browsers only expose `navigator.mediaDevices` and `MediaRecorder` in secure contexts (`localhost` / `127.0.0.1` or HTTPS), the hold-to-talk button is hidden when opening a room over plain HTTP from another LAN device; although browsers expose the microphone on HTTPS, `/__transcribe` currently accepts only `http://<host>` origins.
- **Current limits:** no remote stop, no automatic crash recovery (Resume each board from its checkpoint), and no streaming reply display. Discussion-to-worker relay exists only as [auto dev](Worker.md#auto-dev) from the screen; automatic merge runs only under the conditions in [Automatic merge on `FINISH`](Worker.md#automatic-merge-on-finish).
