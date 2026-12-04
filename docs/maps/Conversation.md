# Conversation

**Promise:** Run one multi-agent discussion round (turn order, unseen-message slices, `PASS` stopping, lap cap) and summary/closing-statement agreement using one authoritative prompt catalog and layered rulebooks.

```mermaid
flowchart LR
  RoundLoop["RoundLoop<br/>Turns, @mentions, passes & lap cap"]
  SummaryLoop["SummaryLoop<br/>Drafter rotation, agreement & format retry"]
  ClosingTurn["ClosingTurn<br/>Single-agent closing statement"]
  PromptCatalog["PromptCatalog<br/>Prompt builders & displayed templates"]
  Rulebooks["Rulebooks<br/>Layered markdown per role & board kind"]

  PromptCatalog -->|supplies prompts to| RoundLoop
  PromptCatalog -->|supplies format to| SummaryLoop
  PromptCatalog -->|supplies prompt to| ClosingTurn
  Rulebooks -->|layered into system instructions for| RoundLoop
  RoundLoop -->|hands transcript to| SummaryLoop
```

## Source files

- `src/room.mjs` — `round()`, `summary()`, `closingStatement()`, `isPass()`, unseen-message tracking and lap caps.
- `src/instructions.mjs` — prompt builders, `RULEBOOK_LAYERS`, and the read-only catalog shown in the Instructions service.
- `rulebooks/*.md` — layered role instructions (`citizenship.md`, `group-chat.md`, `discussing.md`, `researching.md`, `analyzing.md`, `worker.md`).

Back to [Top map](README.md) · Details in [docs/architecture.md](../architecture.md).
