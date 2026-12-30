# Settings

**Promise:** Validate agent and worker choices, determine where changes apply, and read and write shared defaults and the primary room choice.

```mermaid
flowchart LR
  Specs["Specs<br/>Parse & format agent/worker specs"]
  Validator["Validator<br/>Check providers, names & models"]
  Planner["Planner<br/>Scope rules for unstarted vs started boards"]
  DefaultsStore["DefaultsStore<br/>Read & atomically write defaults.json & primary-room.json"]

  Specs -->|feeds specs to| Planner
  Validator -->|checks choices for| Planner
  Validator -->|checks loaded file for| DefaultsStore
```

## Source files

- `src/settings.mjs` — spec parsing and formatting, settings validation, pure scope planning (`planSettings`), and reading and atomic writing of `~/.config/agent-room/defaults.json` and `~/.config/agent-room/primary-room.json`.

## What remains hard to draw

- `src/settings.mjs` is stateless and holds nothing in `ctx`; [RoomWiring](RoomWiring.md) gathers live room state and applies the plan. `saveSettings` writes defaults only after validation and `load` succeed; on a started board, the Providers tab's `saveDefaultSettings` writes them after validation, without calling `load`.

Use the links below to navigate: [Top map](README.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
