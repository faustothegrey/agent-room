# Providers

**Promise:** Run one headless provider CLI turn with session resumption and permission flags, own provider model catalogs, record running programs, track token/quota usage, and report provider login, health and capability checks.

```mermaid
flowchart LR
  CliAdapters["CliAdapters<br/>Claude, Codex, Agy & Hermes runners"]
  ModelCatalogs["ModelCatalogs<br/>Provider model lists & alignment"]
  ProgramLog["ProgramLog<br/>Records live PIDs & leftover scan"]
  UsageLedger["UsageLedger<br/>Per-session totals & quota readings"]
  HealthMonitor["HealthMonitor<br/>Login, catalog & prompt diagnostics"]
  CapabilityProbes["CapabilityProbes<br/>Chrome & network probe runs"]

  CliAdapters -->|registers PIDs in| ProgramLog
  CliAdapters -->|reports turn usage to| UsageLedger
  CliAdapters -->|refreshes Agy list for| ModelCatalogs
  HealthMonitor -->|reads login & quotas via| UsageLedger
  HealthMonitor -->|checks models against| ModelCatalogs
  CapabilityProbes -->|probes providers via| CliAdapters
```

## Source files

- `src/agents.mjs` — provider adapters (`claude`, `codex`, `agy`, `hermes`), model catalogs (`agyModelCatalog`, `codexModelCatalog`, `modelChoices`, `modelAlignment`, `modelLabel`), launch flags, session resumption, title generation, and `~/.local/state/agent-room/programs/` tracking.
- `src/usage.mjs` — per-agent token totals, quota meter readers, `checkQuotaFloor`, login checks, and `agentUsageLine`.
- `src/monitor.mjs` — scheduled/on-demand health checks, model-catalog alignment, startup summaries, prompt tests, and capability probes.

Use the links below to navigate: [Top map](README.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
