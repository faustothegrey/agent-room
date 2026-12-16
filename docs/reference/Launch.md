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
node src/cli.mjs --help
```

`--port 0` requests any available port; the usual default is 5566.

| Command | Effect |
|---|---|
| `/docs` | Browse documents; in terminal mode, ↑/↓ selects, Enter opens, Esc leaves the picker. |
| `/resume <folder-name>` | Show an open sprint, continue a paused checkpoint, or reopen a closed sprint with fresh sessions from its closing statement. `archive/…` or `deferred/…` is made active first; `brainstorms/<folder-name>` (and `brainstorms/archive/…`, `brainstorms/deferred/…`) resumes a brainstorm (making it active first if archived or deferred). |
| `/fresh <folder-name>` | Start fresh: new sessions there, from its closing statement or pending handoff, notes and its checkpoint's latest summary; the saved sessions and chat are discarded. `brainstorms/<folder-name>` (and `brainstorms/archive/…`, `brainstorms/deferred/…`, made active first): from its latest summary or its transcripts. |
| `/new` | On the screen, open a new sprint beside this one (which stays open). In the terminal, end this session; your next message starts a new sprint. Its worker tasks finish in its own worker session; the new sprint's worker starts fresh. Refused in data-analysis rooms. |
| `/close` | Close the sprint shown; `/close <folder-name>` also closes a paused one. Waits for its worker, writes a closing statement (appending a pending-work line if the branch has unmerged commits or uncommitted edits), and keeps the worker branch and worktree intact (refuses immediately if tasks are queued behind an unresolved-edits hold). |
| `/brainstorm` | Start a brainstorm (on the screen beside this one; in the terminal, ending this session). Its first message names it in `brainstorms/`. |
| `/analysis` | Start an analysis board in a data-analysis room (`type: data-analysis` in `room.md`; refused in app rooms). On the screen it opens beside this one; in the terminal it ends this session. Its first message names it in `discussions/<date>-<title>/` with a `.analysis` marker. Agents get `citizenship.md` + `group-chat.md` + `analyzing.md` (they do the analysis themselves and maintain reusable source facts in the room's `knowledge/` folder), up to 10 laps per message, no worker, no Auto dev, no automatic summary (manual `/summary` works), and Close writes `closing-statement.md`. |
| `/research` | Start a research board (on the screen beside this one; in the terminal, ending this session). Its first message names it in `discussions/<date>-<title>/` with a `.research` marker that saves its kind: on the screen, the **Deep** and **Theoretical** toggles beside the message box (shown only before the first message; both may be on, neither is Feasibility) go with that first message, and the kind can't be changed afterwards. A marker with no kind (older boards, a brainstorm turned into research) is Feasibility. Agents get `citizenship.md` + `group-chat.md` + `researching.md`, an opening prompt naming the kind and which of its sections apply, up to 30 laps per message on a Deep board and 6 otherwise, no worker, no Auto dev, no automatic summary (manual `/summary` works), and Close writes `closing-statement.md`. New research can also be scheduled in **Schedule**. |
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

Build or replace the launcher after quitting its existing instance:

```sh
mkdir -p "$HOME/Applications"
rm -rf "$HOME/Applications/Agent Room.app" # osacompile ignores -s (stay open) when updating an app
osacompile -s -o "$HOME/Applications/Agent Room.app" scripts/dock-launcher.applescript
```

Then give it the room's icon. The Dock artwork in `scripts/icon.svg` places the mark
from `web/public/favicon.svg` on a light rounded tile. Keep the mark in both files in
sync. Building the icon requires `rsvg-convert` (`brew install librsvg`). Re-signing is
required after changing the bundle:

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

Drag the app into the Dock. The app serves nothing itself: the server is one agent-room process
(`node src/cli.mjs`), which is the web server and every room's conversation and agents' sessions.
If such a process already answers on port 5566 (wherever it was started, and in whatever folder),
the app opens its first room's page. Otherwise it runs
`npm start -- --open` in the fixed project path `/Users/fausto/Software/agent-room`, without
replication. To replicate with charon again (reusing the saved pairing), add
`--node Mac --peer charon=http://192.168.178.70:5566` to that command in the script and rebuild the
app; rebuild it too if the checkout changes.
Only the app reuses a running process: `npm start` in a terminal still moves to a free port when
5566 is taken.

The app then follows the process's heartbeat every three seconds. The process keeps running when
you close the browser window: clicking the Dock icon again opens its page in a new tab. Restart
keeps the app running. When the process stops (Shutdown server, or quitting its last room), the
app quits too; quitting the app from the Dock shuts the server down the same way (`POST /__shutdown`).

The script checks for `node`, `claude` and `codex` through a login shell with Homebrew and
`~/.local/bin` paths. Its log is `~/Library/Logs/agent-room.log`, replaced on each launch.
If a process the app started fails to start or ends with an error, an alert shows the log's tail. Discussion transcripts remain in their
own folders.

## Reload, Restart, Quit room and Shutdown server

- **Reload:** load code and rulebook edits between discussion commands without losing the
  current conversation. Open pages refresh by themselves when the page's own code changed,
  keeping what you were typing. An update from the code before each discussion had its own worker
  queue can't be reloaded: Reload (and dev mode's) is refused in every room with "This update
  changes the worker's queues: Restart to apply it (Reload can't).", and so is opening another
  discussion in a folder meanwhile; everything goes on with the previous code until Restart.
- **Restart:** click twice to replace the server process on the same address, for changes Reload
  can't load (such as `cli.mjs`). It acts on the whole server: the new process brings back every
  room, each with its current agents and worker, and resumes each one's discussion in use from its
  latest checkpoint (below): the same agent and worker sessions and chat, as of its last round.
  Open pages reload by themselves. Reload also applies to every room, each between its own rounds.
- **Quit room:** click twice to end this room only, closing every discussion open in its folder. It waits for the round in progress (and lines
  queued before it) for at most 30 seconds; then the room's agents are stopped mid-turn, so the
  round ends as failed. Its running agent and worker programs are stopped before its state goes; a
  worker stopped in the middle of an instruction, agents stopped mid-turn, or queued instructions
  not started are reported on the screen and in the log. The server's other rooms keep running;
  when the last room quits, the server ends.
  Provider programs run in separate process groups; cleanup stops their child commands too
  (SIGTERM, then SIGKILL after 5 seconds). Commands that deliberately detach into a new session
  escape this group; stopping those would require OS supervision.

- **Shutdown server:** click twice to end every room, then the server. The button, the Dock app's
  Quit and `curl` all use the server's address `POST /__shutdown` (from a room page's own host and
  origin); typing `/shutdown` in a room does the same. If any room has a discussion round or worker instruction running, Shutdown and Restart first list those rooms and require confirmation. Running workers may be stopped at once, leaving partial changes. The page asks before retrying; unconfirmed requests to the endpoint return HTTP 409 with the warning (confirmation uses `?confirmed=yes`). The Dock launcher shows the same warning in a native Cancel / Shutdown dialog; Cancel leaves both the launcher and server running. Otherwise Shutdown and Restart start at once; each
  room then ends as with Quit room, within the same 30 seconds. Reload waits behind an ongoing
  round and its automatic summary.

## Access and limits

Agents have full filesystem access. Keeping brainstorming output inside the active discussion
is an instruction, not a sandbox. The worker may edit files and run commands where you ask.

Claude discussion agents and workers get pre-approved Bash, file tools, web search/fetch,
sub-agents, skills, and the allowed look-and-click Chrome tools.
Claude uses strict MCP configuration rather than your claude.ai connectors. Codex discussion
agents and workers run without a sandbox and with live web search configured. Agy discussion agents
and workers use `--dangerously-skip-permissions`; Agy also loads its own local instructions. Its
rulebook is prefixed to the first prompt and sent again when it changes.

The server listens on `0.0.0.0`: devices on the LAN can open its printed IP address and
send instructions to local agents. This version has no authentication; use it on a trusted LAN. Browser input endpoints require the room's own origin
when supplied and JSON requests. The **Terminal** service is for this computer only: its token
and WebSocket requests are refused unless they come from a loopback address, name the server
as `localhost`, `127.0.0.1` or `[::1]`, and (for the WebSocket) carry a matching Origin and the
server's random token, as in ghostty-web's demo server. It runs with your account's rights, like
the agents; any program on this computer that sends those headers can reach it. The **My notes**
service works from the room's own addresses, like the rest of the room: every request must name the
server by one of them (`localhost`, `127.0.0.1`, `[::1]`, this machine's hostname and `.local`
name, or its IPv4 addresses; Tailscale MagicDNS names are not among them), an Origin, when sent,
must match that Host, and its changes must be JSON. Notes stay stored on the agent-room computer. There is no remote stop,
automatic recovery after a crash (Resume each discussion from its checkpoint), streaming reply
display, or live app preview. Discussion-to-worker relay exists only as [auto dev](Worker.md#auto-dev), started from the screen; auto-merge and push run only when auto dev with at least 2
enabled discussion agents ends on an agreed `Outcome: FINISH` and every merge check passes (with
fewer than 2 agents, or outside auto dev, merging stays manual).
