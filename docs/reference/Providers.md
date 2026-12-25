# Providers

This file covers choosing providers and models, usage and quota gauges, provider health monitoring, and Agents' Chrome. Domain map: [Providers](../maps/Providers.md).

## Choose providers and models

### Panels, defaults and scope

- **Panel headings and session IDs:** panel headings name the models in use (such as **Discussion members · Claude default, Codex default** and **Worker · Opus**; `"<provider> default"` for CLI default). After each agent's or worker's first completed turn, its panel shows the current CLI session ID, which you can copy to resume locally (using the same session concurrently from another CLI may interfere with agent-room's conversation).
- **Discussion and Worker tab panels:** expand **Discussion agents · provider & model** in Discussion, or **Worker · provider & model** in Worker. The Discussion panel has three rows: tick two or three members in speaking order (untick a member only after ticking its replacement; suggested names remain editable). If launched with one or more than three agents, the panel keeps all existing rows editable; use `--agents` to choose a different count.
- **Providers service panel:** Control bar → **Providers** holds defaults for new boards (discussion members and worker together; close with **✕**, **Go to the discussion**, **Providers**, or **Boards**). Before a board starts, changes apply to it too; after it starts, they change only defaults for new boards across every room, never running agents or the worker. Below the settings sits the folded Provider health section (the whole page scrolls as one column). Hovering or focusing **Providers** on the Control bar shows **This room's sessions**: one line per discussion member (`name · provider ·` first 8 characters of CLI session ID or `No session yet`), plus the worker once it has a session (updated when a round ends; full IDs live in the Discussion and Worker panels).
- **Saved defaults:** changes save automatically to `~/.config/agent-room/defaults.json`, shared across folders and subsequent launches (including the Dock launcher). Dropdowns save on change; text edits save on commit (e.g. leaving the field); a custom model choice waits for its model ID; invalid choices show a save error and do not replace saved defaults.
- **Worker settings scope:** Worker provider, name, and model changes apply only to this board starting with the next instruction (including after a failed turn). Before work starts they also become defaults for new boards; after work starts they do not change defaults. A running instruction finishes with its original settings; resend a failed instruction yourself. Changing models keeps the provider session; changing provider or worker name starts a fresh session supplied with the previous Worker-tab conversation and its worktree/discussion context.
- **Discussion settings scope:** before work starts, discussion changes apply to the current room. After you submit a discussion message, request a summary, or send worker instructions, changes save only for **future rooms** (settings shown then may describe future defaults rather than running sessions). Each tab saves its own choices without replacing the other tab's.
- **Disabling a failed agent:** if a discussion agent fails, **Disable** appears above the conversation, excluding it from later rounds and summaries in this board (**Enable** brings it back with its existing session). At least one agent must remain enabled. This choice survives Reload and Resume and does not change other boards or future-room defaults.
- **Launch overrides and titles:** explicit `--agents` and `--worker` override saved defaults for that launch without rewriting `defaults.json`; new boards in that folder use those launch choices until a panel change updates the corresponding default (each open folder keeps its own choices; another folder opened later starts from saved defaults). Title generation always uses Claude's CLI default independently of selected models.

### Providers, models and names

- **Provider:** Claude, Codex, or Agy for discussion agents; Claude, Codex, Agy, or Hermes for the worker (worker-only: selectable in **Worker · provider & model**, **Providers**, **Retry with…**, or `--worker hermes[:name[:model]]`).
  - Hermes requires `hermes` on `PATH` configured with a provider. Worker runs pass `--in <worktree> --yolo --source tool` (so Hermes reads the worktree's `AGENTS.md`) and use an isolated `0700` `HERMES_HOME` under `~/.local/state/agent-room/hermes` (linking credentials from `~/.hermes` and writing a `0600` `config.yaml` with automatic provider fallback and Hermes memory disabled, leaving `~/.hermes`'s sessions, `SOUL.md`, and personal memory untouched). Hermes shows no quota gauges or turn usage.
- **Model:** Claude offers Opus, Sonnet, and Haiku aliases. Codex reads visible entries in its local `models_cache.json` under `CODEX_HOME` or `~/.codex` (no live account-model lookup). Agy reads available models from `agy models`. Hermes has no model catalog in agent-room: use CLI default (Hermes's configured default) or a custom model ID (such as `deepseek/deepseek-v4-pro`). If a catalog is unavailable, use CLI default or a custom model ID.
- **CLI default:** pass no model argument and let that CLI choose.
- **Custom…:** enter a model ID supported by your installed CLI and account.
- **Names:** use distinct names for agents and worker with letters, numbers, underscores, or hyphens so `@name` is unambiguous.

## Usage and quota

- `/usage` reports session token totals for discussion agents and the worker. Claude's reported dollar value is an API-price equivalent, not your subscription bill.
- Header gauges show **percent used**, reset times, and each provider's running count and reading age beneath its name (e.g. `0 r | 2m`; hover for details). Yellow means under 30% remains; red means under 10% remains.
- **Quota sources and polling:**
  - Claude: each turn's rate-limit event (`--output-format stream-json --verbose`), falling back to cached usage in `~/.claude.json` (which headless turns no longer write).
  - Codex: newest rate-limit event in the newest usable session file under `~/.codex/sessions` (checking at most 30 files).
  - Agy: `agy -p /usage --output-format json`.
  - One background cache polls every 2 minutes; requests never wait for Agy. After each agent or worker turn, that provider's entry updates at once (Agy via `agy -p /usage`) and gauges refresh. A reading replaces an entry only when at least as recent, and keeps the time the provider recorded it.
  - **Direct queries** ask the Claude or Codex CLI for the account's current usage, without a model turn: `claude -p /usage --output-format json --no-session-persistence --strict-mcp-config --tools ""` (its English text is parsed; text that isn't recognised is a failed query, never 0%) and `codex app-server` (`account/rateLimits/read`). Each runs detached in a temporary empty folder with a 30-second timeout. They run, for each provider separately:
    - on the 2-minute poll, after the disk read, when a provider used by an open room has no valid reading, or one over 1 hour old or from before a reset of one of its windows;
    - when auto dev's quota check finds a reading it can't use (see [Auto dev quota guard](Worker.md#auto-dev-quota-guard));
    - on **Check now**, for all providers.
  - The last two also refresh Agy, through its usual command. Triggers that coincide share one query per provider, and each answer updates the gauges in every open room at once. Agy's 2-minute poll and turn-end reads join a query already running too. A failed query keeps the last valid reading and its time; the poll then waits 10 minutes before querying Claude or Codex again (auto dev and **Check now** don't wait, and Agy is still polled every 2 minutes).
  - The quota guard rejects a provider's reading when it is over 15 minutes old or a quota window has reset since the reading, waiting for a reading taken after that reset.
  - Set `AGENT_ROOM_METER` to use that HTTP meter's `/usage` instead; no direct queries run then. The room still works when readings are unavailable.
- **Per-prompt usage line:** each discussion agent and worker prompt starts with its own cumulative reported session usage and cached provider quota (including reading age; missing values are reported as unavailable).
- **Scheduled Test prompts:** before a scheduled run's quota guard, the Claude Test prompt feeds its reply's quota reading into the local cache; the scheduled Codex Test prompt saves its own session file and refreshes the local Codex reading from disk (Provider health's Codex Test prompt still runs in an ephemeral session).

## Provider health and monitoring

### Monitor panel and login checks

- The header's monitor panel watches agent-room's own Claude, Codex, and Agy programs and Claude/Codex login for the viewed room. A `⚠` right of a provider's name means a problem:
  - **Amber:** login ends in 2 days or less, login status is unknown (status command failed or output couldn't be read; error names the command and a fixed reason, never raw CLI output), or a leftover program exists.
  - **Red:** logged out or login expired.
  - No `⚠` when all is fine.
- Hover or focus a provider name for problems and state: login (`"Claude reports login ends …"` from `loginExpiresAt` in `claude auth status`; `"logged in, no expiry given"` from `codex login status`) and how many of this room's programs are running. Agy login is not monitored.
- Login is checked once per server at startup and every 10 minutes (covering only providers used in an open room; other providers are checked only with **Check now**).
- Clicking a provider name or its `⚠` opens **Providers** with its server-wide health section expanded (the folded section shows `⚠` when this room's header reports a problem). Lines are grouped under short headings: Providers, Launch environment, Model lists, Configured models, Prompt tests, Capabilities, Operations, Sessions, Programs agent-room started, CLI processes visible to this server, and Quota meter.
- **Check now** checks all three CLI paths and versions (CLI checks run only on request), logins, leftovers, and quota together, asking all three providers' CLIs for their current usage (see [Usage and quota](#usage-and-quota)); for CLI, login, and leftover checks, the latest error and its time remain visible separately from the last successful result. Leftover checks continue at their usual 1-minute interval; opening Providers does not run them.

### Model lists, operations and sessions

- **Model lists:** shows each provider's source (Claude: agent-room's fixed list; Codex: `models_cache.json`; Agy: `agy models`), availability, count, and latest error. Both background Agy probes (`agy -p /usage` and `agy models`) run detached without a controlling terminal so `agy` cannot open a login browser when token refresh fails (relies on observed `agy` behaviour, not documented). **Check now** reloads all three lists, bypassing Agy's 5-minute refresh limit.
- **Configured models:** compares open discussion members, workers, and saved defaults against those lists (`CLI default`, `in list`, `not in list`, `list not read yet`, or `list unavailable`). Claude's list is agent-room's own, so inclusion proves little about availability. These checks do not change configured models.
- **Operations and sessions:** per-room operation tables show the live provider and model for discussion turns, summaries, worker tasks, closing statements (which use a new worker-provider session), discussion titles, login checks, and the quota meter. Session tables list known provider session IDs and each member's and worker's last turn outcome and latest error (kept in memory only, not in a history or log; a session is memory between turns, not a running program).

### Prompt tests and capability probes

- **Test prompt (uses quota):** per provider, sends a tiny prompt with the chosen configured model or CLI default in a new session and temporary empty folder. Runs on click (separately from Check now) and once per provider at startup; latest result per provider and model is kept in memory and proves only that the model answered at that moment. Claude runs without tools or session persistence (and its reply carries its quota reading, updating every open room's gauges at once); Codex uses a read-only sandbox, no web search, and an ephemeral session; Agy uses its sandbox and does not bypass permissions.
- **Test capabilities (uses quota):** runs separately from Check now, startup checks, and scheduled checks (one run at a time, syncing start/finish across open rooms and tabs). Shows one line per capability and provider: `passed`, `failed` (with error), `couldn't verify` (with details), or `not given by agent-room` (derived from `src/agents.mjs`: desktop computer use for Claude, Codex, and Agy). All probes run independently in parallel in empty temporary folders with the CLI default model and a 90-second timeout; results are kept in memory only, with their time:
  - **Browser use** (Claude, Codex, Agy): each gets a one-off probe page served by this server with a random per-run code and is asked to open it in a new background tab, click its button (POSTing the code back), and close the tab. Claude runs a fresh `claude -p` with `--mcp-config` (`agent_chrome` with `AGENT_ROOM_CHROME=1`), `--strict-mcp-config`, and only `mcp__agent_chrome__*` and `ToolSearch` allowed (no Bash, WebFetch, or file tools); Codex runs `codex exec` with `CODEX_ROOM_ARGS`, `agent_chrome` MCP overrides, `--ephemeral`, and `AGENT_ROOM_CHROME=1`; Agy runs with `AGY_ROOM_ARGS` and `AGENT_ROOM_CHROME=1`. Passes only when the server receives the click with that run's code (agent reply is not evidence), stays active until the CLI exits or times out, invalidates the code when finished, and distinguishes "page opened, button not clicked" from "page never opened".
  - **Network from the shell** (Codex, Agy): runs once with room launch flags (`codex exec` with `CODEX_ROOM_ARGS` — `--json --skip-git-repo-check -c sandbox_mode="danger-full-access"` plus disabled `features.{apps,computer_use,browser_use,browser_use_external}` and `mcp_servers.{cua_repl,node_repl}` — and `--ephemeral`; `agy --output-format json --dangerously-skip-permissions`) to fetch both a per-provider local probe URL on this server and `https://api.ipify.org`, reporting `PUBLIC_IP:` or `PUBLIC_ERROR:`. Local passes only when the server receives the GET with that provider's code (invalidated on finish; reply is not evidence). Public compares `PUBLIC_IP` against agent-room's simultaneous fetch of `https://api.ipify.org` (up to three requests per run): matching IPs pass, `PUBLIC_ERROR` fails, and an IP mismatch, failed server fetch, or runner error/missing reply reports `couldn't verify`.

### Permission mode

Check now and startup checks compare agent-room's launch mode per provider against the CLI's own config files:

- **Launch modes:** Claude uses `--allowedTools` (including `mcp__agent_chrome__*`, via `--mcp-config` and `--strict-mcp-config`, no permission-mode flag); Codex uses `-c sandbox_mode="danger-full-access"` (wins over `config.toml`; `codex exec` never stops for approvals), `-c` overrides disabling `features.apps`, `features.computer_use`, `features.browser_use`, `features.browser_use_external`, `cua_repl`, and `node_repl` (keeping normal `CODEX_HOME`), plus `agent_chrome` MCP with `AGENT_ROOM_CHROME=1`; Agy uses `--dangerously-skip-permissions` and `AGENT_ROOM_CHROME=1` (using the global `agent-chrome` entry if added).
- **Files read:** `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`), `~/.codex/config.toml` (or `$CODEX_HOME`), and `~/.gemini/antigravity-cli/settings.json`. For Claude, the live mode from the `init` event of the latest Claude Test prompt wins over `permissions.defaultMode`. A missing file means no local override. Not read: project settings in a room's folder (the Test prompt runs in an empty temporary folder so Claude's live mode doesn't see them either) and managed/organization policies.
- **Problems:** only modes that could block unattended work count as problems — Claude in `plan` mode or a `deny`/`ask` rule on a pre-approved tool; Codex with a legacy top-level `profile` or `approval_policy = "untrusted"` (both make Codex 0.167 refuse to start); Agy in `plan` mode or any `deny` rule (they still apply with `--dangerously-skip-permissions`); or an unreadable file / unrecognised mode or approval policy (**unknown**). Normal yolo is not a problem.

### Diagnostics (Check now only)

Two sections are filled only by an explicit **Check now** (not by opening Providers, startup checks, scheduled checks, or Test prompt); each shows `never checked`, `found`, `nothing found`, or `couldn't check` with its error and last-run time (a failed rerun keeps the previous result with its own time; kept in memory only):

- **Launch environment:** per provider as seen by the server's environment — executables on `PATH` (`which -a`; first is the one agent-room runs), config folder (`$CLAUDE_CONFIG_DIR` or `~/.claude`, `$CODEX_HOME` or `~/.codex`, `~/.gemini/antigravity-cli`) and whether it exists, which auth/config environment variables are set (names only, never values, such as `ANTHROPIC_API_KEY`, `ANTHROPIC_BASE_URL`, `CLAUDE_CONFIG_DIR`, `OPENAI_API_KEY`, `CODEX_HOME`, `GEMINI_API_KEY`; possible override, not proof of use), and auth mode as stated by `claude auth status --json` (`authMethod`) or `codex login status` (ChatGPT or API key; otherwise `unknown`; Agy stays not monitored).
- **CLI processes visible to this server:** every running `claude`, `codex`, and `agy` process `ps` shows (by executable name, never working folders or command lines), with PID, elapsed time, and owner: `agent-room` (matches a recorded program or process group from this or another agent-room server), `external` (has a terminal; agent-room starts CLIs detached without one), or `unknown` (e.g. a desktop app's daemon).

### Startup checks

When the server starts or Restarts (not on Reload), once every restored room has loaded, it runs in the background everything **Check now** does except the two diagnostics sections above and the direct quota queries (the usual poll decides those), plus one Test prompt per provider with its CLI default model (so Claude's gauge appears immediately).

- **Counted problems:** non-ok Claude or Codex login, CLI check error, unavailable model list, Codex or Agy configured/default model not in its list, leftovers check error, failed Test prompt, or a problem/unknown permission mode.
- Any problems add one line to every open room's System messages (e.g. `"Startup checks: 2 problems (codex login, agy test prompt) · see Providers"`; nothing when all pass), kept for pages that connect later and updated or cleared (`"the problems are resolved"`) by a later Check now or Test prompt.
- Skipped in terminal mode (`--no-screen`) and in tests (`AGENT_ROOM_NO_STARTUP_CHECKS`, set by the test runner).

### Leftover programs

- A **leftover** is a program agent-room started that is still alive after a crash or Restart. Each program is recorded on start in `~/.local/state/agent-room/programs/<pid>.json` (PID, start time, provider, agent name, room folder, and server PID/start time) and removed when its process group ends.
- At startup and every minute, the server scans for entries not among its own running programs whose process group is still alive and whose server is gone (PID dead or reused with a different start time), leaving another agent-room server's programs alone; if a live leader has a different start time (reused PID), the entry is dropped.
- The tooltip shows PID, agent, room folder, start time, and `kill -TERM -<pid>` (no Stop button). A process group still alive after its leader ended, or whose server start time can't be read, is shown as **unverified** (PID may be reused) with `ps -g <pid>` instead.
- A leftover appears in its own room's panel, or in every room's panel if its room is not open on this server (even when no agent in the room uses that provider). Known limit: a crash between starting a program and recording it leaves that program unseen.

## Agents' Chrome (Claude, Codex and Agy)

Claude, Codex, and Agy agents share a separate Google Chrome instance reserved for agents (never your everyday Chrome), launched on demand in the background (`open -gna`) by [`bin/agent-chrome-mcp`](../../bin/agent-chrome-mcp) using profile `~/.local/share/agent-room/chrome-profile` on `http://127.0.0.1:9339` and `chrome-devtools-mcp@1.16.0`. The launcher never uses `--autoConnect` and never connects to any other port; if port `9339` is held by another process (not Google Chrome with that profile), it stops with an error.

- **Headless by default:** the launcher starts Chrome with `--headless`, so agents' Chrome opens no windows. If a Google Chrome using that profile is already listening on port `9339` (headless or visible), the launcher reuses it and starts nothing new.
- **Shared across rooms and agents:** all rooms and agents share this one instance, so an agent can see tabs another left open. Because CLIs start MCP servers at turn start, agents' Chrome opens on the first Claude, Codex, or Agy turn of a session (even a text-only one) and stays open after the turn; agent-room does not stop it.
- **Claude:** wired automatically per turn via `--mcp-config` (`agent_chrome` server with `AGENT_ROOM_CHROME=1`), `--strict-mcp-config`, and `--allowedTools` including `mcp__agent_chrome__*` (no `--chrome` extension).
- **Codex:** wired automatically per turn via `-c mcp_servers.agent_chrome.command=…` with `AGENT_ROOM_CHROME=1`.
- **Agy (one-time setup):** register the launcher once globally in Agy:

  ```sh
  agy mcp add agent-chrome /absolute/path/to/agent-room/bin/agent-chrome-mcp
  ```

  agent-room sets `AGENT_ROOM_CHROME=1` on Agy turns. In Agy sessions outside agent-room (`AGENT_ROOM_CHROME` unset), the launcher exits `0` at once and does nothing.
- **Quitting agents' Chrome:** from the agent-room folder, run:

  ```sh
  bin/agent-chrome-mcp --quit
  ```

  It signals a process only when all of these hold: it is the listener on port `9339`; its executable is Google Chrome's own (`…/Google Chrome.app/Contents/MacOS/Google Chrome`); its command line has the argument `--user-data-dir=~/.local/share/agent-room/chrome-profile` exactly (the same two checks the launcher makes before connecting); and, because `ps` cannot show arguments that contain spaces reliably, the profile's `SingletonLock` (a symlink Chrome keeps as `<hostname>-<pid>` while it holds the profile) names that listener's pid. Only `--quit` uses the lock; launching and reconnecting do not. Outcomes:

  - nothing listens on `9339`: it says so and exits `0`;
  - another process holds the port, or the lock is missing or names another pid: it signals nothing, prints an error and exits non-zero;
  - verified agents' Chrome: it sends it a normal quit signal (`SIGTERM`) and waits up to 10 seconds. If Chrome exits, it says what it stopped and exits `0`; if Chrome is still running, it says so and exits non-zero.

  `--quit` works without `AGENT_ROOM_CHROME`. The next Claude, Codex or Agy turn starts agents' Chrome again, headless. Quitting closes the tabs open in it, which can interrupt an agent working in one; the profile folder keeps Chrome's saved data and is used on the next start.
- **Visible Chrome on request:** only when you explicitly want to use agents' Chrome yourself, for example to sign in to a site for the agents, run `bin/agent-chrome-mcp --quit`, then launch it visibly with the same profile and port:

  ```sh
  open -na "Google Chrome" --args "--user-data-dir=$HOME/.local/share/agent-room/chrome-profile" --remote-debugging-port=9339 --no-first-run --no-default-browser-check
  ```

  This is a new Chrome process on the same saved profile, not the headless one made visible: the tabs agents had open, and their live page state, are not carried over. Agents reuse this visible instance while it runs. Whether a sign-in made here still works in the later headless runs depends on Chrome and on the site, so ask an agent to check before relying on it. When you are done, run `bin/agent-chrome-mcp --quit` again; the next agent turn starts it headless.
