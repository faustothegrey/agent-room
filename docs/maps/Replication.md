# Replication

**Promise:** Capture each closed non-workbench board as an immutable Git snapshot in a separate room store, pair peer servers, transfer snapshots in the background, and serve pinned read-only peer views.

```mermaid
flowchart LR
  Store["Store<br/>Separate .agent-room/store.git"]
  Capture["Capture<br/>Snapshots closed boards on Close"]
  Pairing["Pairing<br/>Bootstrap tokens & peer config"]
  Transfer["Transfer<br/>Background push/pull & retry"]
  ReceivePin["ReceivePin<br/>Validates & pins read-only views"]

  Capture -->|writes immutable commits to| Store
  Pairing -->|authorizes peers for| Transfer
  Store -->|publishes refs via| Transfer
  Transfer -->|delivers bundles to| ReceivePin
  ReceivePin -->|stores received refs in| Store
```

## Source files

- `src/replicate.mjs` — Git snapshot storage, board capture, peer pairing, HTTP bundle transfer, background sync and read-only view pinning.

## What remains hard to draw

- Replication runs as a self-contained lifecycle domain; its protocol and crash-recovery guarantees are covered by slow integration tests.

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
