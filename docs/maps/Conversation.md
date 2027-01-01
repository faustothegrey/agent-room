# Conversation

**Promise:** Run one multi-agent discussion round and summary or closing-statement agreement using one prompt catalog and layered rulebooks.

```mermaid
flowchart LR
  RoundLoop["RoundLoop<br/>Turns, @mentions, passes & lap cap"]
  SummaryLoop["SummaryLoop<br/>Drafter rotation, agreement & format retry"]
  ClosingTurn["ClosingTurn<br/>Single-agent closing statement"]
  TranscriptLog["TranscriptLog<br/>Appends turns & reports to transcript"]
  PromptCatalog["PromptCatalog<br/>Prompt builders & displayed templates"]
  Rulebooks["Rulebooks<br/>Layered markdown per role & board kind"]

  PromptCatalog -->|supplies prompts to| RoundLoop
  PromptCatalog -->|supplies format to| SummaryLoop
  PromptCatalog -->|supplies prompt to| ClosingTurn
  Rulebooks -->|layered into system instructions for| RoundLoop
  RoundLoop -->|hands transcript to| SummaryLoop
  RoundLoop -->|records turns alongside| TranscriptLog
```

## Source files

- `src/room.mjs` — discussion rounds, summary agreement, closing statements, the single turn for the Porch's map update, unseen-message tracking, lap caps and transcript appends.
- `src/instructions.mjs` — prompt builders, rulebook layering and the read-only catalog shown in the Instructions panel.
- `rulebooks/*.md` — layered role instructions per agent role and board kind.
- `src/ui.mjs` — the shared end-of-round path invokes one summary when the normal sprint rule, delegated opening return, or queued follow-up rule applies.

## What remains hard to draw

- Per-kind round lap limits (10 sprint/analysis, 20 brainstorm, 3 Porch, 6/30 research) live in `src/room.mjs` rather than `src/board-kinds.mjs`.

Use the links below to navigate: [Top map](README.md) · [Boards](Boards.md) · [Worker](Worker.md) · Details in [docs/architecture.md](../architecture.md).
