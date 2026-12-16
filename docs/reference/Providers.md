# Providers

This file covers choosing providers and models, usage and quota gauges, provider health monitoring, and Agents' Chrome. Domain map: [Providers](../maps/Providers.md).

## Choose providers and models

The provider panels' headings name the models in use, such as **Discussion members · Claude
default, Codex default** and **Worker · Opus**: each enabled discussion agent's model and the
worker's, as their panels list them ("<provider> default" for CLI default).

The Discussion members and Worker provider panels show each current CLI session ID after its first
completed turn. You can copy an ID to resume that provider's session locally; using the same session
concurrently from another CLI may interfere with agent-room's conversation.

Expand **Discussion agents · provider & model** in Discussion, or **Worker · provider & model**
in Worker. The Discussion panel has three rows: tick two or three members, in the order they should
speak. Untick a member only after ticking its replacement. Names suggested from the provider remain
editable. If a discussion was launched with one or more than three agents, the panel keeps all its
existing rows and lets you edit them; use `--agents` to choose a different count.

The **Providers** service (opened from **Providers** on the far-left Control bar, in the half-window
Services panel with the **Boards** list panel collapsed) holds the defaults for new boards, the
members and the worker together (**✕**, **Go to the discussion**, **Providers**, or **Boards** on
the Control bar closes the panel). Before the
board starts, its changes apply to it too; after, they change only the defaults (for new
boards in this room and every other), never the running agents or worker. Below the settings,
the Provider health section is folded until opened; the whole page scrolls as one column. The
Discussion and Worker tabs' own panels work as before. Hovering or focusing **Providers** on the Control
bar shows **This room's sessions**: one line per discussion member (name · provider · the first 8
characters of its CLI session ID, or `No session yet`), plus the worker once it has a session. It
follows the room's updates (a round's new sessions appear when the round ends); full IDs are in the
Discussion and Worker tabs' panels.

Defaults save automatically to `~/.config/agent-room/defaults.json`, shared across project
folders and subsequent launches, including the Dock launcher. Dropdown selections save on change;
text edits save when committed, such as by leaving the field. A custom model choice waits for
its model ID. Invalid choices show a save error and do not replace the saved defaults.

Worker provider, name and model changes apply only to this discussion or brainstorm, starting with
the next instruction, including after a failed turn. Before work starts they also become defaults
for new ones; after work starts they do not change the defaults.
A running instruction finishes with its original settings; resend a failed instruction yourself.
Changing models keeps the provider session. Changing provider or worker name starts a fresh
session supplied with the previous Worker-tab conversation and its worktree/discussion context.

Before work starts, discussion changes also apply to the current room. After you submit a discussion
message, request a summary, or send worker instructions, changes are saved for **future rooms**;
discussion agents keep their settings. Settings shown then may describe future defaults rather
than the running sessions. Each tab saves its own choices without replacing the other tab's.

If a discussion agent fails, **Disable** appears above the conversation. It excludes that agent
from later rounds and summaries in this discussion; **Enable** brings it back with its existing
session. At least one agent must remain enabled. This choice survives Reload and Resume of the
discussion, and does not change other discussions or future-room defaults.

- **Provider:** Claude, Codex or Agy for discussion agents; Claude, Codex, Agy or Hermes for the
  worker (worker-only: selectable in **Worker · provider & model**, **Providers**, **Retry with…**,
  or `--worker hermes[:name[:model]]`). Hermes requires `hermes` on `PATH`, already configured with
  a provider. Worker runs pass `--in <worktree> --yolo --source tool` (so Hermes reads the
  worktree's `AGENTS.md`) and use an isolated `0700` `HERMES_HOME` under
  `~/.local/state/agent-room/hermes` (linking credentials from `~/.hermes` and writing a `0600`
  `config.yaml` with automatic provider fallback and Hermes memory disabled, leaving `~/.hermes`'s
  sessions, `SOUL.md` and personal memory untouched). Hermes shows no quota gauges or turn usage.
- **Model:** Claude offers Opus, Sonnet and Haiku aliases. Codex reads the visible entries in
  its local `models_cache.json` under `CODEX_HOME` or `~/.codex`. There is no live account-model
  lookup for Codex. Agy reads its available models from `agy models`. Hermes has no model catalog
  in agent-room: use CLI default (Hermes's configured default) or a custom model ID (such as
  `deepseek/deepseek-v4-pro`). If a catalog is unavailable, use CLI default or a custom model ID.
- **CLI default:** pass no model argument and let that CLI choose.
- **Custom…:** enter a model ID supported by your installed CLI and account.
- **Names:** use distinct names for the agents and worker, with letters, numbers, underscores
  or hyphens, so `@name` is unambiguous.

Explicit `--agents` and `--worker` override their respective saved defaults for that launch
without rewriting the defaults file. New discussions and brainstorms in that folder use those
launch choices until a panel change updates the corresponding default. Each open folder keeps its
own choices; another folder opened later starts from the saved defaults. The title-generation call always uses Claude's CLI default,
independently of the selected discussion and worker models.

## Usage and quota

`/usage` reports session token totals for discussion agents and the worker.
Claude's reported dollar value is an API-price equivalent, not your subscription bill.
Header gauges show **percent used**, reset times, and each provider's running count and reading age beneath its name (for example, `0 r | 2m`; hover for details). Yellow means under 30% remains; red means under 10% remains.

The server reads Claude's quota from each Claude turn's own rate-limit event (Claude runs with `--output-format stream-json --verbose`), falling back to the cached usage in `~/.claude.json` (which headless turns no longer write), the newest rate-limit event in the newest usable Codex session file under `~/.codex/sessions` (checking at most 30 files), and Agy with `agy -p /usage --output-format json`. One background cache polls every two minutes; requests never wait for Agy. After each agent or worker turn, that provider's entry is updated at once (Agy's by running `agy -p /usage`) and the gauges refresh. A reading replaces a provider's entry only when it is at least as recent. Readings retain the time the provider recorded them, so they can become stale while idle (no turn makes a new one). The quota guard rejects each provider's reading when it is over 15 minutes old or a quota window has reset since the reading; it waits for a reading taken after that reset. Set `AGENT_ROOM_METER` to use that HTTP meter's `/usage` instead. The room still works when readings are unavailable. Agy login is not monitored.

Each discussion agent and worker prompt starts with its own cumulative reported session usage and cached provider quota, including its reading age. Missing usage or quota is reported as unavailable.

Before a scheduled run's quota guard, the Claude Test prompt feeds its reply's quota reading into the local cache. The scheduled Codex Test prompt saves its own session file and refreshes the local Codex reading from disk. Provider health's Codex Test prompt still runs in an ephemeral session.

## Provider health and monitoring

The monitor panel watches agent-room's own Claude, Codex and Agy programs and Claude and Codex login, for the room
being viewed. A ⚠ right of a provider's name means a problem: **amber** when its login ends in 2
days or less, its login status is unknown (the status command failed or its output couldn't be
read; the error names the command and a fixed reason, never raw CLI output), or one of its programs is left over; **red** when logged out or the login
has expired. No ⚠ when all is fine. Hover or focus the name for the problems, then the state: the
login (for Claude, "Claude reports login ends …", from `loginExpiresAt` in `claude auth status`; for
Codex "logged in, no expiry given", from `codex login status`) and how many of this room's
programs are running now. Login is checked once per server, at startup and every 10 minutes.

Click a provider name or its ⚠ to open **Providers** and expand its health section, which covers every room on
this server. The folded health section shows ⚠ when this room’s header reports a provider problem. Its lines
are grouped under short headings (Providers, Launch environment, Model lists, Configured models,
Prompt tests, Capabilities, Operations, Sessions, Programs agent-room started, CLI processes visible to this
server, Quota meter). It lists running and leftover programs, each room's quota meter status and its measured
and checked times, and login results with the next scheduled check. **Check now** checks all three
CLI paths and versions, logins, leftovers and quota meters together; CLI checks run only on request.
For CLI, login and leftover checks, the latest error and its time remain visible separately from the
last successful result. Agy login is not monitored. The 10-minute login schedule covers only providers used in an open room; other providers are checked
only with Check now. Leftover checks continue at their usual interval; opening Providers does not run
them. The health section also shows each provider's model list source, availability, count and latest
error. Claude's list is agent-room's fixed list, Codex's is `models_cache.json`, and Agy's comes from
`agy models`. Both background Agy probes (`agy -p /usage` and `agy models`) run detached without a
controlling terminal so `agy` cannot open a login browser when token refresh fails (this relies on
`agy` behaviour seen in its logs, not documented). Check now reloads all three lists, bypassing Agy's five-minute refresh limit. It compares
each open discussion member and worker, and the saved defaults, with those lists: CLI default, in
list, not in list, list not read yet or list unavailable. Claude's list is agent-room's own, so inclusion proves little
about availability. These checks do not change configured models. Per-room operation tables show
the live provider and model for discussion turns, summaries, worker tasks, closing statements,
discussion titles, login checks and the quota meter. Closing statements use a new worker-provider
session. The session tables list the provider session IDs known to agent-room and each member's and
worker's last turn, with its outcome and latest error. A session is memory between turns, not a
running program. Turn outcomes and latest errors are kept only in memory, not in a history or log. For each provider,
**Test prompt (uses quota)** sends a tiny prompt with the chosen configured model or CLI default in a
new session and temporary empty folder. It runs on click, separately from Check now, and once per
provider at startup (below); its latest result per provider and model is kept in memory. The result
proves only that the model answered at that moment. Claude runs without tools or session persistence;
Codex uses a read-only sandbox, no web search and an ephemeral session; Agy uses its sandbox and does
not bypass permissions. Claude's reply carries its quota reading, which updates the quota gauges of
every open room at once. **Test capabilities (uses quota)** runs separately from Check now, the
startup checks and the scheduled checks (one run at a time, notifying every open room/tab when a
run starts and finishes so other tabs stay in sync), showing one line per capability and provider:
`passed`, `failed` (with its error), `couldn't verify` (with details), or `not given by agent-room`
(derived from the launch configuration in `src/agents.mjs`: desktop computer use for Claude, Codex
and Agy). All probes run independently in parallel, each in an
empty temporary folder with the CLI default model and a 90-second timeout, so one failure or timeout
does not hide the others. For **Browser use**, Claude, Codex and Agy each get a one-off probe page
served by this server with a random per-run code, and are asked to open it in a new tab, click its
button (which POSTs the code back), and close the tab. Claude runs a fresh `claude -p` with
`--mcp-config` (`agent_chrome` with `AGENT_ROOM_CHROME=1`), `--strict-mcp-config`, and only
`mcp__agent_chrome__*` and `ToolSearch` allowed (no Bash, WebFetch or file tools); Codex runs
`codex exec` with `CODEX_ROOM_ARGS`, the `agent_chrome` MCP overrides, `--ephemeral` and
`AGENT_ROOM_CHROME=1`; Agy runs with `AGY_ROOM_ARGS` and `AGENT_ROOM_CHROME=1`. Each browser probe
passes only
when the server receives that click with that run's code (the agent's reply is not evidence), stays
active until the CLI exits or times out, invalidates the code when the run finishes, and
distinguishes "page opened, button not clicked" from "page never opened". For Codex and Agy
**Network from the shell**, each provider runs once with its room launch flags (`codex exec` with
`CODEX_ROOM_ARGS` — `--json --skip-git-repo-check -c sandbox_mode="danger-full-access"` plus the
disabled `features.{apps,computer_use,browser_use,browser_use_external}` and
`mcp_servers.{cua_repl,node_repl}` overrides — and `--ephemeral`, `agy --output-format json
--dangerously-skip-permissions`) and is asked to fetch both a per-provider local probe URL on this
server and `https://api.ipify.org`, reporting `PUBLIC_IP:` or `PUBLIC_ERROR:`. Local passes only
when the server receives a GET of that provider's code (invalidated when the run finishes; the reply
is not evidence). Public compares the agent's `PUBLIC_IP` against agent-room's own simultaneous
fetch of `https://api.ipify.org` (each run makes up to three requests to `api.ipify.org`:
agent-room's reference fetch plus Codex and Agy): matching IPs pass, `PUBLIC_ERROR` fails, and an IP
mismatch, failed server fetch, or runner error/missing reply reports `couldn't verify`. Results are
kept in memory only, with their time.

**Permission mode.** Check now and the startup checks also compare, per provider, agent-room's
launch mode with what the CLI's own configuration says. Agent-room launches Claude with an
`--allowedTools` list (including `mcp__agent_chrome__*`, via `--mcp-config` and
`--strict-mcp-config`, no permission-mode flag), Codex with `-c sandbox_mode="danger-full-access"`
(which wins over `config.toml`; `codex exec` never stops for approvals), `-c` overrides
disabling `features.apps`, `features.computer_use`, `features.browser_use`,
`features.browser_use_external`, and the `cua_repl` and `node_repl` MCP servers (keeping the normal
`CODEX_HOME`), plus `agent_chrome` MCP with `AGENT_ROOM_CHROME=1`, and Agy with
`--dangerously-skip-permissions` and `AGENT_ROOM_CHROME=1` (using the global `agent-chrome` entry
if added). The files read are `~/.claude/settings.json` (or
`$CLAUDE_CONFIG_DIR/settings.json`), `~/.codex/config.toml` (or `$CODEX_HOME`) and
`~/.gemini/antigravity-cli/settings.json`. For Claude, the live mode comes from the `init` event of
the latest Claude Test prompt; it wins over the file's `permissions.defaultMode`. A missing file means no local override.
Only a mode that could block unattended work counts as a problem: Claude in `plan` mode, or a
`deny` or `ask` rule on a tool agent-room pre-approves; for Codex, a legacy top-level `profile` or
`approval_policy = "untrusted"`, both of which make Codex 0.167 refuse to start; for Agy, `plan` mode
or any `deny` rule (they still apply with `--dangerously-skip-permissions`). An unreadable file, or
a mode or approval policy agent-room doesn't recognise, makes the mode **unknown**, which counts as
a problem too. Normal yolo is not a problem. Not read: project settings in a room's folder (the Test prompt runs
in an empty temporary folder, so Claude's live mode doesn't see them either), and managed or
organization policies.

**Diagnostics (Check now only).** Two sections are filled only by an explicit **Check now**: not by
opening Providers, the startup checks, the scheduled checks or Test prompt. **Launch environment**
shows, per provider and as the server's own environment sees it: the executables on `PATH`
(`which -a`; the first is the one agent-room runs); the config folder (`$CLAUDE_CONFIG_DIR` or
`~/.claude`, `$CODEX_HOME` or `~/.codex`, `~/.gemini/antigravity-cli`) and whether it exists; which
auth and config environment variables are set (names only, never values, such as
`ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_CONFIG_DIR`, `OPENAI_API_KEY`, `CODEX_HOME`,
`GEMINI_API_KEY`), each a possible override, not proof it was used; and the auth mode, only as
`claude auth status --json` (`authMethod`) or `codex login status` (ChatGPT or API key) state it,
otherwise `unknown`; Agy's stays not monitored. **CLI processes visible to this server** lists every
running `claude`, `codex` and `agy` process `ps` shows (by executable name), with PID, elapsed time and
owner: `agent-room` when it, or its process group, is a program agent-room recorded (this server's
running programs, leftovers, or another agent-room server's records); `external` when it has a
terminal (agent-room starts CLIs detached, without one); otherwise `unknown` (such as a desktop
app's daemon). Working folders and command lines are not shown. Each of these checks shows never
checked, found, nothing found, or couldn't check with its error, and when it last ran; a failed
rerun shows the failure and keeps the previous result with its own time. Results are kept in memory
only.

**Startup checks.** When the server starts or Restarts (not on Reload), once every restored room has
loaded, it runs in the background everything Check now does except the diagnostics above, plus one Test prompt per provider with
its CLI default model. So Claude's gauge appears right away, without waiting for a Claude turn. The
problems counted are: a login that is not ok for Claude or Codex, a CLI check error, an unavailable
model list, a Codex or Agy configured or default model not in its list (Claude's list is agent-room's
own), a leftovers check error, a failed Test prompt and a permission mode that is a problem or
unknown (above). If there are any, every open room's System
messages get one line, such as "Startup checks: 2 problems (codex login, agy test prompt) · see
Providers"; nothing when all pass. The server keeps that line and sends it to pages that connect
later. A later Check now or Test prompt updates it, or clears it with "the problems are resolved".
The details are in Providers. Terminal mode (`--no-screen`) skips the startup checks, as do tests
(`AGENT_ROOM_NO_STARTUP_CHECKS`, set by the test runner).

A **leftover** is a program agent-room started that is still alive after a crash or a Restart.
Each program is written, when it starts, to `~/.local/state/agent-room/programs/<pid>.json` (PID,
start time, provider, agent name, room folder, and the PID and start time of the server that
started it), and removed when its process group ends. At startup
and every minute the server looks for entries whose program isn't one of its rooms' running
programs, whose process group is still alive, and whose server is gone (its PID isn't alive, or
is alive with another start time: reused), so another agent-room server's programs are left to it
(with, while the leader is alive, the recorded
start time; another start means the number was reused, and the entry is dropped). Its tooltip gives
the PID, agent, room folder, start time and the command to stop it, `kill -TERM -<pid>`; there is no
Stop button. A group still alive after its leader ended, or one whose server's start time can't be
read, is shown as **unverified** (a number may have been reused), with `ps -g <pid>` to look at it instead. A leftover shows in its own room's
panel, or in every room's panel when its room isn't open on this server; a provider with a leftover
shows even when no agent of the room uses it. Known limit: a crash between starting a program and
recording it leaves that program unseen.

## Agents' Chrome (Claude, Codex and Agy)

Claude, Codex and Agy agents all share a separate Google Chrome instance reserved for agents (no
agent uses your everyday Chrome), launched on demand by
[`bin/agent-chrome-mcp`](../../bin/agent-chrome-mcp) using its own profile
(`~/.local/share/agent-room/chrome-profile`) on `http://127.0.0.1:9339` and
`chrome-devtools-mcp@1.16.0`. The launcher never uses `--autoConnect` and never connects to any
other port, so your everyday Chrome stays out of reach; if port `9339` is held by another process
(not Google Chrome with that profile), it stops with an error instead of connecting.

- **Shared across rooms and agents:** all rooms and agents share this one agents' Chrome, so an
  agent can see tabs another left open. The CLIs start MCP servers at turn start, so the agents'
  Chrome opens on the first Claude, Codex or Agy turn of a session (even a text-only one) and
  stays open after the turn; agent-room does not stop it.
- **Claude:** wired automatically per turn via `--mcp-config` (`agent_chrome` server with
  `AGENT_ROOM_CHROME=1`), `--strict-mcp-config`, and `--allowedTools` including
  `mcp__agent_chrome__*` (no `--chrome` extension).
- **Codex:** wired automatically per turn via `-c mcp_servers.agent_chrome.command=…` with
  `AGENT_ROOM_CHROME=1`.
- **Agy (one-time setup):** register the launcher once globally in Agy:

  ```sh
  agy mcp add agent-chrome /absolute/path/to/agent-room/bin/agent-chrome-mcp
  ```

  agent-room sets `AGENT_ROOM_CHROME=1` on Agy turns. In Agy sessions outside agent-room
  (`AGENT_ROOM_CHROME` unset), the launcher exits `0` at once and does nothing.
