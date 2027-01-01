# Conversation

This file covers discussion turns, passes, lap caps, summaries, and auto-summarize. Domain map: [Conversation](../maps/Conversation.md).

## Turns and passes

Send messages to the discussion agents in the **Discussion** tab: `Enter` sends; `Shift+Enter` adds a line. Start with `@name` to address one agent.

- Agents take turns in configured order, stopping when everyone passes consecutively, a turn fails, or the lap cap is reached (one lap is each selected agent speaking once):
  - **10 laps** on a sprint or analysis board
  - **20 laps** on a brainstorm
  - **3 laps** on [the Porch](Boards.md#the-porch)
  - **30 laps** on a Deep research board (**6 laps** on other research boards)
- Passes are hidden in the chat and retained in the transcript. Replies appear when complete.

## Summaries

### Summary format and procedure

**Summarize** (or `/summary`) asks the discussion agents to agree a summary under **Agreed**, **Disputed**, **Open**, **Next step**, and **Later** (see [the summary contract](../architecture.md#summary-contract) for what the code parses). The Porch and workbenches have no summaries.

- Empty sections are omitted; at most eight points under **Agreed**, **Disputed**, and **Open**. Disagreements go under **Disputed** only; **Open** records what each point waits for and does not repeat the **Next step** question.
- **Next step** holds exactly one action for you: `Answer:` a question, `Send to the Worker: "…"` with a one-line instruction word for word (a multi-line instruction must follow `Send to the Worker:` alone on its line as a `>` block quote; saved summaries in the old multi-line inline form still resume), or `Do:` an action of your own. **Later** lists remaining actions in order.
- A worker instruction is kept until you say it was sent, replaced, or withdrawn. In a sprint, under **Later** it is referred to by name with its full text in `pending-instructions.md`.
- **Agreement and format check:** the drafter rotates between summaries. Writing or revising counts as accepting that version; every other agent must pass on it for agreement. Each draft or revision (never a reviewer's `PASS`) is checked for format before the next agent reviews it: on problems, agent-room logs `Format check: …` and asks the same agent once for a complete corrected summary so only the corrected reply goes to reviewers (both replies and their usage stay in the transcript; answering the retry with `PASS` counts as failed and keeps the first reply; if the retry still fails, the summary proceeds with its problems logged).
- Each agent gets at most three turns. Without agreement, the last revision is shown as **not agreed**. Only the result appears in chat; the exchange stays in the transcript.

### Brainstorm summaries

In a brainstorm (where agents write no notes), summaries work the same way, except the prompt omits `pending-instructions.md`: any worker instruction lives only in the chat and its transcript until the brainstorm becomes a sprint.

### Auto-summarize

- In sprints, **Auto-summarize** runs after a round in which at least one agent spoke and none failed, using the same summary procedure (up to three turns per agent). A round of only passes skips it.
- In brainstorms, research, and analysis, a round opened by the User, a returned result, or a scheduled run can end with one [summary for a queued follow-up](QueueAndSchedule.md#delegated-follow-up-scheduling). It requires an eligible new queue file and at least one start left. **Summarize** and `/summary` also work between rounds.
