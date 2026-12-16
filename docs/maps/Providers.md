# Providers

**Promise:** Run headless provider CLI turns with session resumption, own provider model catalogs, record live programs, track token and quota usage, and run health and capability checks.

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

- `src/agents.mjs` — provider CLI adapters, model catalogs, launch flags, session resumption, title generation and live-program tracking.
- `src/usage.mjs` — per-agent token totals, quota meter readers, quota floor checks and login checks.
- `src/monitor.mjs` — scheduled and on-demand health checks, model alignment, prompt tests and capability probes.

## What remains hard to draw

- `src/agents.mjs` bundles CLI execution, model-catalog discovery and live-program PID tracking in one module.

Use the links below to navigate: [Top map](README.md) · [RoomWiring](RoomWiring.md) · Details in [docs/architecture.md](../architecture.md).
