# Providers

**Promise:** Run one headless provider CLI turn with session resumption and permission flags, record running programs, track token/quota usage, and report provider login, health and capability checks.

```mermaid
flowchart LR
  CliAdapters["CliAdapters<br/>Claude, Codex, Agy & Hermes runners"]
  ProgramLog["ProgramLog<br/>Records live PIDs & leftover scan"]
  UsageLedger["UsageLedger<br/>Per-session totals & quota readings"]
  HealthMonitor["HealthMonitor<br/>Login, catalog & prompt diagnostics"]
  CapabilityProbes["CapabilityProbes<br/>Chrome & network probe runs"]

  CliAdapters -->|registers PIDs in| ProgramLog
  CliAdapters -->|reports turn usage to| UsageLedger
  HealthMonitor -->|reads login & quotas via| UsageLedger
  HealthMonitor -->|runs isolated turns via| CliAdapters
  CapabilityProbes -->|probes providers via| CliAdapters
```

## Source files

- `src/agents.mjs` — provider adapters (`claude`, `codex`, `agy`, `hermes`), launch flags, session resumption, title generation, `validateSettings`, and `~/.local/state/agent-room/programs/` tracking.
- `src/usage.mjs` — per-agent token totals, quota meter readers, `checkQuotaFloor`, login checks, and `agentUsageLine`.
- `src/monitor.mjs` — scheduled/on-demand health checks, model-catalog alignment, startup summaries, prompt tests, and capability probes.

## Notes

- Provider model catalogs (`agyModelCatalog`, `codexModelCatalog`) currently still live in `src/ui.mjs` rather than `src/agents.mjs`.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
