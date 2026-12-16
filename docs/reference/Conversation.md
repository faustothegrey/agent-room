# Conversation

This file covers discussion turns, passes, lap caps, summaries, and auto-summarize. Domain map: [Conversation](../maps/Conversation.md).

## Turns and passes

- **Discussion:** send messages to the brainstorming agents. Enter sends; Shift+Enter adds
  a line. Start with `@name` to address one agent. Agents take turns in the configured order,
  stopping when everyone passes consecutively, a turn fails, or the lap cap is reached (10 laps in a
  sprint or analysis board, 20 in a brainstorm, and on a research board 30 when it is Deep and 6 otherwise; one lap
  is each selected agent speaking once).
  Passes are hidden in the chat and retained in the transcript. Replies appear when complete.

## Summaries

**Summarize**, or `/summary`, asks the discussion agents to agree a summary by points under
**Agreed**, **Disputed**, **Open**, **Next step** and **Later**, leaving out empty sections, with at most
eight points under Agreed, Disputed and Open. Disagreements go under Disputed only; Open records
what each point waits for and does not repeat the Next step question. **Next step** holds exactly one action for you: `Answer:`
a question, `Send to the Worker: "…"` with a one-line instruction word for word (a multi-line
instruction must instead follow `Send to the Worker:` alone on its line as a `>` block quote; saved
summaries in the old multi-line inline form still resume), or
`Do:` an action of your own; **Later** lists the remaining actions in order. An instruction for the worker is kept until
you say it was sent, replaced or withdrawn. In a sprint, under Later it is referred to by
name, with its full text in the sprint's `pending-instructions.md`; in a brainstorm, where
agents write no notes, this applies to sprints only (see below). The format and what the code reads from it are
in [the summary contract](../architecture.md#summary-contract). The drafter rotates between summaries. Writing
or revising counts as accepting that version; every other agent must pass on it for agreement.
Each draft or revision (never a reviewer's `PASS`) is checked for format before the next agent
reviews it: on problems, agent-room logs `Format check: …` and asks the same agent once for a
complete corrected summary, so only the corrected reply becomes the version the others review
(both replies and their usage stay in the transcript; if the agent answers the retry with `PASS`,
the retry counts as failed and its first reply stays the version; if the retry still fails, the
summary goes on with its problems logged).
Each agent gets at most three turns. Without agreement, the last revision is shown as
**not agreed**. Only the result appears in the chat; the exchange is retained in the transcript.
In a brainstorm, summaries work the same way, but their prompt leaves out the sentence about
`pending-instructions.md`: a worker instruction lives only in the chat (and its transcript) until the
brainstorm becomes a sprint.

**Auto-summarize** is always on in sprints (not in brainstorms, where you can still run
**Summarize** or `/summary` yourself). After a discussion round where an agent spoke and none
failed, it runs the same summary process, adding up to three turns per agent. It does not run after
a round of only passes.
