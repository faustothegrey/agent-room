// Templates shared by the runtime and the Instructions panel live here. Rulebooks remain in
// their own files; other runtime-only framing may live at its call site. Builders fill the
// displayed {placeholders} with live values.

// The rulebook layers, joined as system instructions and re-read on Reload. They stay as files
// (hot-reloadable); the panel reads their current text, the registry points at them by `ref`.
export const RULEBOOKS = {
  citizenship: 'citizenship.md',
  'group-chat': 'group-chat.md',
  discussing: 'discussing.md',
  researching: 'researching.md',
  analyzing: 'analyzing.md',
  porch: 'porch.md',
  worker: 'worker.md',
};
export const RULEBOOK_LAYERS = {
  discussing: ['citizenship', 'group-chat', 'discussing'],
  researching: ['citizenship', 'group-chat', 'researching'],
  analyzing: ['citizenship', 'group-chat', 'analyzing'],
  porch: ['citizenship', 'group-chat', 'porch'],
  worker: ['citizenship', 'worker'],
};
export const rulebookPath = (name) => new URL(`../rulebooks/${RULEBOOKS[name]}`, import.meta.url);

export const fill = (template, values) => template.replace(/\{([\w-]+)\}/g, (match, key) =>
  Object.hasOwn(values, key) ? String(values[key]) : match);

// ── Discussion / brainstorming / research / analysis agents ────────────────────────────────

// `research`: false, 'analysis', 'porch', or the research board's kind ({ deep, theoretical }; true or {} is Feasibility).
export function intro(agent, agents, research = false) {
  const base = { name: agent.name, participants: agents.map((a) => a.name).join(', '), order: agents.map((a) => a.name).join(', then ') };
  if (research === 'analysis') return fill(ANALYSIS_INTRO, base);
  if (research === 'porch') return fill(PORCH_INTRO, base);
  const kind = research === true ? {} : research || {};
  return fill(research ? RESEARCH_INTRO : INTRO, { ...base,
    kind: researchKindLabel(kind), effort: kind.deep ? 'Deep' : 'Feasibility', output: kind.theoretical ? 'Theoretical' : 'Feasibility' });
}
// "Feasibility", "Deep", "Theoretical" or "Deep · Theoretical".
export const researchKindLabel = (kind) => [kind?.deep && 'Deep', kind?.theoretical && 'Theoretical'].filter(Boolean).join(' · ') || 'Feasibility';
export const INTRO = `You are {name}, one of several AI agents in a group conversation with a human user.
Participants: the User, {participants}.
After each User message, agents take turns in this order: {order}, until all of them pass in a row.
You are a brainstorming agent started by agent-room: your rulebooks are rulebooks/citizenship.md, rulebooks/group-chat.md and rulebooks/discussing.md, in your system instructions.
When you have nothing to add, reply exactly PASS.`;
export const RESEARCH_INTRO = `You are {name}, one of several AI agents in a group conversation with a human user.
Participants: the User, {participants}.
After each User message, agents take turns in this order: {order}, until all of them pass in a row.
You are a researching agent started by agent-room: your rulebooks are rulebooks/citizenship.md, rulebooks/group-chat.md and rulebooks/researching.md, in your system instructions.
This research board's kind is {kind}, chosen when it was created: in rulebooks/researching.md, follow the {effort} section for the effort and the {output} section for the output.
When you have nothing to add, reply exactly PASS.`;
export const ANALYSIS_INTRO = `You are {name}, one of several AI agents in a group conversation with a human user.
Participants: the User, {participants}.
After each User message, agents take turns in this order: {order}, until all of them pass in a row.
You are an analyzing agent started by agent-room: your rulebooks are rulebooks/citizenship.md, rulebooks/group-chat.md and rulebooks/analyzing.md, in your system instructions.
When you have nothing to add, reply exactly PASS.`;
export const PORCH_INTRO = `You are {name}, one of several AI agents in a group conversation with a human user.
Participants: the User, {participants}.
After each User message, agents take turns in this order: {order}, until all of them pass in a row.
You are on the room's Porch, started by agent-room: your rulebooks are rulebooks/citizenship.md, rulebooks/group-chat.md and rulebooks/porch.md, in your system instructions.
When you have nothing to add, reply exactly PASS.`;

export function summaryFormat(brainstorm) {
  return fill(SUMMARY_FORMAT, { 'next-step-tail': summaryTail(brainstorm) });
}
const summaryTail = (brainstorm) => brainstorm
    ? 'Quote its latest version word for word when it is the Next step.'
    : "Quote its latest version word for word when it is the Next step; under Later refer to it by name,\nwith its full text kept in the sprint's pending-instructions.md.";
export const SUMMARY_FORMAT = `Write it briefly and by points, in this format (leave out a section that would be empty):
**Agreed**
- …
**Disputed**
- the point: each side's view, by name
**Open**
- the point: what it waits for: a User decision, a check, a worker report
Put a disagreement under Disputed only; under Open, don't repeat the Next step question.
**Next step**
- Answer: a question / Send to the Worker: "the instruction, word for word" / Do: an action of the User's own
Next step contains exactly one action for the User, labelled Answer, Send to the Worker or Do as appropriate.
Use Send to the Worker: "…" only for a one-line instruction; a multi-line instruction must follow "- Send to the Worker:" alone on its line, as a block quote with every line starting with >.
**Later**
- the remaining actions in order, one short line each, each saying what it waits for
Keep each instruction for the worker until the User confirms it was sent, replaced or withdrawn.
{next-step-tail}
At most 8 points in all under Agreed, Disputed and Open. Reply with the summary only.`;

export function draftTask(brainstorm, extra) {
  return fill(SUMMARY_DRAFT, { 'next-step-tail': summaryTail(brainstorm), extra: extra ? `\n${extra}` : '' });
}
export const SUMMARY_DRAFT = `The User asked for a summary of the discussion since the last summary (or since the start).
${SUMMARY_FORMAT}{extra}`;

export function reviewTask(author, brainstorm, extra) {
  return fill(SUMMARY_REVIEW, { author, 'next-step-tail': summaryTail(brainstorm), extra: extra ? `\n${extra}` : '' });
}
export const SUMMARY_REVIEW = `The User asked for a summary. The latest message from {author} above is the current version.
If you accept it as it is, reply exactly PASS. Otherwise reply with a complete revised summary
(not a list of changes); your revision counts as your acceptance of it.
${SUMMARY_FORMAT}{extra}`;

export const SUMMARY_AGENT_STARTS = `The room allows agents to start boards. Remaining starts for this board: {remaining}. The queued opening text must name a concrete deliverable.
If you agree to schedule a queued board whose from: names this board, add one line at the end (before any Outcome line):
Schedule: discussions/queue/<file> at <now | YYYY-MM-DD HH:MM>`;

// The per-turn framing that carries the messages an agent has not seen yet (room.mjs promptFor).
export const NEW_MESSAGES = `New messages since your last turn:

{messages}{task}

Your reply as {name}:`;

// One sentence after a Resume or Restart (ui.mjs).
export const RESTORED = `agent-room restored this {what} from its checkpoint of {when}. If you remember turns after that, they are not in the room's record.`;

// Given to each agent with its first prompt, once the discussion's folder exists (ui.mjs briefing).
export const BRIEFING = `This is a new sprint. Its folder is {dir}: create, read and write this sprint's documents (notes, drawings) there. The room's root, {root}, holds the work itself.`;
export const RESEARCH_BRIEFING = `This is a new research board. Its folder is {dir}: create, read and write this board's documents (quest.md, learnings.md, drawings) there. The room's root, {root}, holds the work itself.`;
export const ANALYSIS_BRIEFING = `This is a new analysis board. Its folder is {dir}: create, read and write this board's documents there. The room's root, {root}, holds the source documents and the shared knowledge base in knowledge/.`;
export const PORCH_BRIEFING = `This is the Porch, this room's one board for free conversation and growing ideas. Its folder is {dir}: write only map.md there, and drawings in drawings/ (and a queued board when the User asks for one, per your rulebook). You may read the project in the room's root, {root}. Before replying, read {dir}/map.md.`;
export const PORCH_CONTINUED = `This session continues the Porch from earlier ones. Their transcripts are in {dir}/transcripts/: open one only when a topic returns.`;
// The one turn before a new conversation on the Porch (boards.mjs newPorchConversation).
export const PORCH_MAP_TASK = `The User is starting a new conversation on the Porch. Before this one ends, don't answer the messages above: update {map} from this conversation.
- The map should already be current: this is the last check before every agent starts fresh from it. Could a new agent tell what the User decided, what is still open, and why an older idea might matter again? Add or correct what is missing, including ideas the User brought or reacted to. In Older, say what was decided or why an idea was parked, and what could bring it back if the User gave a reason. If nothing is missing and all six headings are present, change nothing.
- Write one line per entry, quoting the User's own phrase, with the date ({date}) and a link to this conversation: [transcript]({transcript}).
- Keep Open questions and Sparks together to about 12 lines, by moving the least recently touched entries to Older. Never delete entries from Older or Not an interest.
- Put a topic under Not an interest only if the User said so. Respect the User's own edits to the map.
- Keep links to queued boards (../discussions/queue/…) and to boards. If a linked board has moved (into archive/ or deferred/, or from brainstorms/ to discussions/ once converted), correct its link.
- Under About the User, add only what the User said about themselves on the Porch and would want kept, in a few lines. Never infer anything. It may stay empty.
- Keep the map's six headings: About the User, How the ideas connect, Open questions, Sparks, Older, Not an interest. Add any that is missing; About the User goes first. Its flowchart matches the entries in Open questions and Sparks; leave it empty if there is nothing to connect yet.
Change only map.md. Then reply with one or two sentences on what you changed.`;

// The closing statement: a one-off agent with the worker's provider and model (room.mjs).
export function closingTask({ dir, workerReports = '' }) {
  return fill(CLOSING_TASK, { dir, 'worker-reports': workerReports ? `Recent worker reports:\n${workerReports}\n\n` : '' });
}
export const CLOSING_TASK = `The User is closing this sprint. Write a complete closing statement for {dir}/closing-statement.md.

Read the sprint's notes and transcripts in {dir}; they include decisions and worker reports.

Describe the current decisions, unresolved questions, next steps and relevant context for a new session.

Point to pending-instructions.md for any unsent worker instructions; do not replace that file.

If this board actually used or changed ideas from earlier boards (as shown by its notes and transcripts), add an optional \`## Breadcrumbs\` section with one line per link:
- builds on: <board path from the root> — <the idea carried forward>
- changes: <board path from the root> — <what changed, from what to what>
Use \`changes\` only for changes the User agreed to (never a rejected or open proposal), and omit a crumb if the relationship is unclear. Check that each board folder exists. Omit the \`## Breadcrumbs\` section when there are none, and keep still-true crumbs from a previous closing statement if this board is closed again.

{worker-reports}Reply with the complete statement only; do not write or rename any files.`;

// ── Worker ────────────────────────────────────────────────────────────────────────────────

// Tells the worker the active discussion's folder (for its notes) with its first instruction there.
export function workerBrief(d, own, place) {
  if (d && own.briefed !== d.dir) return fill(WORKER_BRIEF, { dir: d.dir, cwd: place.cwd }) + '\n\n';
  if (!d && own.brainstorm && own.briefed !== 'brainstorm') return WORKER_BRAINSTORM + '\n\n';
  if (!d && own.briefed && own.briefed !== 'brainstorm') return fill(WORKER_NO_SPRINT, { dir: own.briefed }) + '\n\n';
  return '';
}
export const WORKER_BRIEF = `The active sprint's folder is {dir}: create, read and write this sprint's documents there, including your implementation notes and plans. The work itself goes in your worktree, {cwd}. Attached file paths (files/…) are relative to the sprint folder.`;

export const WORKER_BRAINSTORM = `These instructions come from a brainstorm, which has no folder: keep your notes in your scratch folder only.`;
export const WORKER_NO_SPRINT = `No sprint is active now: {dir} is no longer the active sprint's folder. You will be told the next one's folder once it exists.`;

// Where the worker works, with its first instruction (again if that changes).
export function workerLocation(own, place, ctx, NOTES) {
  if (own.tree === place.cwd) return '';
  const moved = own.tree ? fill(WORKER_MOVED, { old: own.tree, cwd: place.cwd, branch: place.branch }) + ' ' : '';
  const template = place.repo ? WORKER_LOCATION_REPO : WORKER_LOCATION;
  return moved + fill(template, { cwd: place.cwd, branch: place.branch, root: ctx.cwd, repo: place.top, notes: `${place.path}/${NOTES}` }) + '\n\n';
}
export const WORKER_MOVED = `Your worktree has changed: until now you worked in {old}; from now on you work in {cwd}, on the branch {branch}. Leave {old} alone from now on: it is another lane's.`;
export const WORKER_LOCATION = `Your working directory is {cwd}, your own Git worktree of the project, on the branch {branch}. Make your changes there, never in the room's root, {root}: that is the User's working copy (only the sprint folder there is yours for notes, and {root}/discussions/queue/ for new queued board files). Commit every completed task on {branch}, labelled as each instruction says, and give the commit ID in your reply; the User reviews and merges it into main. Your scratch notes go in {notes}/<task>/, one folder per task: Git ignores them, never commit them, and delete them only when the User says "stage accepted". Plans and notes for the User's review still go in the sprint's folder; queued boards go as new Markdown files in {root}/discussions/queue/ (never in your worktree or committed on {branch}).`;
export const WORKER_LOCATION_REPO = `Your working directory is {cwd}, your own Git worktree of the repository, on the branch {branch}. Make your changes there, never in the repository, {repo}: that is the User's working copy. The room's root is {root}: only the sprint folder there is yours for notes, and {root}/discussions/queue/ for new queued board files. Commit every completed task on {branch}, labelled as each instruction says, and give the commit ID in your reply; the User reviews and merges it into main. Your scratch notes go in {notes}/<task>/, one folder per task: Git ignores them, never commit them, and delete them only when the User says "stage accepted". Plans and notes for the User's review still go in the sprint's folder; queued boards go as new Markdown files in {root}/discussions/queue/ (never in your worktree or committed on {branch}).`;

// Its origin's label for the commit, once per worker session (again if it changes).
export function workerCommit(own, label, place) {
  return own.label === label ? '' : fill(WORKER_COMMIT, { label, branch: place.branch }) + '\n\n';
}
export const WORKER_COMMIT = `These instructions come from [{label}]. When a task is complete, commit it on {branch} with a message starting "[{label}]" and give the commit ID in your reply.`;

export const WORKER_WORKBENCH = `This is a workbench for a quick, small fix (no discussion agents). Keep the change and its commits small. In your reply, say what the User should check on screen. If the request turns out big enough to need a sprint instead, say so plainly before making large changes.`;
export function workerWorkbench(isWorkbench) {
  return isWorkbench ? `${WORKER_WORKBENCH}\n\n` : '';
}

export function workerLeftover(recovery, label, place) {
  return fill(WORKER_LEFTOVER, { label, task: recovery.task,
    before: recovery.before ? ` (${place.branch} was at ${recovery.before.slice(0, 7)} when it started)` : '' }) + '\n\n';
}
export const WORKER_LEFTOVER = `Uncommitted edits are left in your worktree from the earlier task from [{label}] "{task}"{before}: this sprint's next worker tasks wait until they are resolved. Finish and commit them; or, to abandon the attempt, first list exactly the edits you would remove and wait for the User's explicit approval, then remove only those. Inspect and resolve any merge or revert already in progress before further work; never force it or start a fresh operation over it.`;

export function workerMerge(mainBehind, rollback, place, label) {
  if (!mainBehind) return '';
  return fill(rollback ? WORKER_ROLLBACK_MERGE : WORKER_MERGE, { branch: place.branch, label }) + '\n\n';
}
export const WORKER_ROLLBACK_MERGE = `Main has commits {branch} lacks. Follow the rollback preflight below before merging or changing files.`;
export const WORKER_MERGE = `Before the instruction below, first merge main into {branch} with a normal merge (git merge main). Label any merge commit "[{label}] catch up with main". If it clashes, do not force it or do the requested task: leave the state intact and report the conflict; this origin must resolve it before other worker tasks can run — except when every conflict is purely additive (both sides only added independent lines or blocks with no overlapping edits or deletions), in which case resolve it by keeping both additions, stage and commit the merge with the same label, and note what you resolved. After a successful merge, run the project's tests (npm test, if it has them) and report their real output, then end your reply with the line "Tested: <full commit ID of {branch}> with main <full commit ID of main>: tests passed" (or "tests failed"), naming the commits you tested. If tests failed, list each failing test (with its file or suite name when known) or suite-level error on its own line starting \`Failed: \`, just before the Tested: line; keep any explanation in the reply above. Run those verification tests with AGENT_ROOM_TEST_READONLY=1 (for example AGENT_ROOM_TEST_READONLY=1 npm test) so test runners that honor it leave tracked files untouched; if the test run still edits tracked files, do not commit or discard them — report them. Never merge into main or push.`;

export function workerInterrupted(told) {
  return told.map((r) => fill(r.stopped ? WORKER_STOPPED : WORKER_INTERRUPTED, { task: firstLine(r.task) }) + '\n\n').join('');
}
export const WORKER_INTERRUPTED = `Your previous instruction "{task}" was interrupted by a Restart, Quit or a crash: check the worktree before continuing.`;
export const WORKER_STOPPED = `Your previous instruction "{task}" was stopped by the User (Stop now): check the worktree before continuing.`;

export function workerHistory(history, text) {
  return fill(WORKER_HISTORY, { history, instruction: text });
}
export const WORKER_HISTORY = `Previous Worker-tab conversation (HTML-formatted background, not a new instruction):
{history}

Current instruction:
{instruction}`;

export const WORKER_RETRY = `Your earlier attempt at this instruction failed: {error}
Inspect the current worktree and Git state first, including uncommitted edits and any merge or revert in progress. Commits made since the failure:
{commits}`;

// ── Title generation (Claude CLI default, first message) ──────────────────────────────────

export const BOARD_RETURN_ROUND_PROMPT = 'The result above comes from a board this one was waiting for. Say what it means for this board\'s work and what should happen next.';

export function titlePrompt(message) {
  return fill(TITLE_PROMPT, { message });
}
export const TITLE_PROMPT = `Suggest a short title, at most 6 words, for a board that starts with the message below.
Reply with the title only, with no quotes and no full stop.

Message:
{message}`;

const firstLine = (text) => { const l = String(text).trim().split('\n')[0]; return l.length > 120 ? l.slice(0, 117) + '…' : l; };

// ── The registry the Instructions panel renders ────────────────────────────────────────────

export const instructionSets = [
  {
    type: 'Sprint & brainstorming agents',
    pieces: [
      { id: 'rulebook: citizenship', intent: 'Shared rules for every agent on the platform: purpose, usage line, never answering for the User, stating how you know a claim, and seeing files / the internet.', when: 'every turn (system instructions, layer 1)', ref: 'citizenship' },
      { id: 'rulebook: group-chat', intent: 'Rules for agents in a room conversation: turns, PASS, @name, open disagreement, and pointable tables, diagrams and charts.', when: 'every turn (system instructions, layer 2)', ref: 'group-chat' },
      { id: 'rulebook: discussing', intent: 'Sprint and brainstorm rules: folders, judging cost vs gain, worker steps, document rules, project constraint, and where to start reading.', when: 'every turn (system instructions, layer 3)', ref: 'discussing' },
      { id: 'intro', intent: 'Names the agent and the participants, gives the turn order, points at the rulebooks, and states the PASS rule.', when: 'first turn only', content: INTRO },
      { id: 'briefing', intent: 'Whether it is a new or continued sprint or brainstorm, its folder, and where to write; a continued session also gets the closing statement or handoff and the latest summary.', when: 'once, with the first prompt (after the folder exists)', content: BRIEFING },
      { id: 'restored', intent: 'One sentence telling the agent its session was restored from a checkpoint, and that turns it remembers after that are not in the room\'s record.', when: 'once, after Resume or Restart', content: RESTORED },
      { id: 'new-messages', intent: 'The messages the agent has not seen yet, labelled by speaker, followed by the reply prompt.', when: 'every turn', content: NEW_MESSAGES },
      { id: 'summary-format', intent: 'The agreed summary structure by points: Agreed, Disputed, Open, Next step, Later.', when: 'during /summary and auto-summaries', content: SUMMARY_FORMAT },
      { id: 'summary-draft', intent: 'Asks one agent to draft the summary.', when: 'during /summary (the drafter)', content: SUMMARY_DRAFT },
      { id: 'summary-review', intent: 'Asks each other agent to accept (PASS) or revise the current summary.', when: 'during /summary (the reviewers)', content: SUMMARY_REVIEW },
      { id: 'summary-agent-starts', intent: 'Tells eligible discussion agents how many board starts remain and how to schedule one.', when: 'during a summary when Agents may start boards is on and the board can book a start', content: SUMMARY_AGENT_STARTS },
      { id: 'board-return-round', intent: 'Opens one automatic discussion round when a waited-on child board returns a result to an open, idle parent.', when: 'once, when a child result arrives at an open, idle parent', content: BOARD_RETURN_ROUND_PROMPT },
    ],
  },
  {
    type: 'Research board agents',
    pieces: [
      { id: 'rulebook: citizenship', intent: 'Shared rules for every agent on the platform: purpose, usage line, never answering for the User, stating how you know a claim, and seeing files / the internet.', when: 'every turn (system instructions, layer 1)', ref: 'citizenship' },
      { id: 'rulebook: group-chat', intent: 'Rules for agents in a room conversation: turns, PASS, @name, open disagreement, and pointable tables, diagrams and charts.', when: 'every turn (system instructions, layer 2)', ref: 'group-chat' },
      { id: 'rulebook: researching', intent: 'Research board rules: quests, Frame → Investigate → Challenge → End, writing quest.md and learnings.md, no worker, and a section per kind (Feasibility, Deep, Theoretical).', when: 'every turn (system instructions, layer 3)', ref: 'researching' },
      { id: 'intro', intent: 'Names the agent and the participants, gives the turn order, points at the research rulebooks, names the board\'s kind and which rulebook sections apply, and states the PASS rule.', when: 'first turn only', content: RESEARCH_INTRO },
      { id: 'briefing', intent: 'Whether it is a new or continued research board, its folder, and where to write; a continued session also gets the closing statement and any latest summary.', when: 'once, with the first prompt (after the folder exists)', content: RESEARCH_BRIEFING },
    ],
  },
  {
    type: 'Analysis board agents',
    pieces: [
      { id: 'rulebook: citizenship', intent: 'Shared rules for every agent on the platform: purpose, usage line, never answering for the User, stating how you know a claim, and seeing files / the internet.', when: 'every turn (system instructions, layer 1)', ref: 'citizenship' },
      { id: 'rulebook: group-chat', intent: 'Rules for agents in a room conversation: turns, PASS, @name, open disagreement, and pointable tables, diagrams and charts.', when: 'every turn (system instructions, layer 2)', ref: 'group-chat' },
      { id: 'rulebook: analyzing', intent: 'Analysis board rules: agents do the analysis themselves, writing in the board folder and knowledge/ (verified source facts only, with source, date, ambiguity and status), no worker.', when: 'every turn (system instructions, layer 3)', ref: 'analyzing' },
      { id: 'intro', intent: 'Names the agent and the participants, gives the turn order, points at the analysis rulebooks, and states the PASS rule.', when: 'first turn only', content: ANALYSIS_INTRO },
      { id: 'briefing', intent: 'Whether it is a new or continued analysis board, its folder, and where to write (board folder and knowledge/); a continued session also gets the closing statement and any latest summary.', when: 'once, with the first prompt (after the folder exists)', content: ANALYSIS_BRIEFING },
    ],
  },
  {
    type: 'Porch agents',
    pieces: [
      { id: 'rulebook: citizenship', intent: 'Shared rules for every agent on the platform: purpose, usage line, never answering for the User, stating how you know a claim, and seeing files / the internet.', when: 'every turn (system instructions, layer 1)', ref: 'citizenship' },
      { id: 'rulebook: group-chat', intent: 'Rules for agents in a room conversation: turns, PASS, @name, open disagreement, and pointable tables, diagrams and charts.', when: 'every turn (system instructions, layer 2)', ref: 'group-chat' },
      { id: 'rulebook: porch', intent: 'Porch rules: new ideas and good conversation rather than plans, when to read and edit map.md, and how to raise old thoughts.', when: 'every turn (system instructions, layer 3)', ref: 'porch' },
      { id: 'intro', intent: 'Names the agent and the participants, gives the turn order, points at the Porch rulebooks, and states the PASS rule.', when: 'first turn only', content: PORCH_INTRO },
      { id: 'briefing', intent: 'The Porch\'s folder, what may be written there, and to read map.md first.', when: 'once, with the first prompt (after the folder exists)', content: PORCH_BRIEFING },
      { id: 'briefing-continued', intent: 'Points fresh sessions at the earlier transcripts.', when: 'added to the briefing after New conversation, or when the Porch has earlier sessions but no usable checkpoint', content: PORCH_CONTINUED },
      { id: 'map-update', intent: 'Asks one agent, in its current session, to update map.md from the conversation that is ending.', when: 'once, when the User starts a new conversation on the Porch', content: PORCH_MAP_TASK },
    ],
  },
  {
    type: 'Worker',
    pieces: [
      { id: 'rulebook: citizenship', intent: 'Shared rules for every agent on the platform: purpose, usage line, never answering for the User, stating how you know a claim, and seeing files / the internet.', when: 'every instruction (system instructions, layer 1)', ref: 'citizenship' },
      { id: 'rulebook: worker', intent: 'The worker\'s rules: work in its own worktree, one step at a time, commit with the origin label, run the tests and report with Docs:/Tested:, never merge into main or push.', when: 'every instruction (system instructions, layer 2)', ref: 'worker' },
      { id: 'location', intent: 'Its working directory and branch, where its scratch notes go, and what it must commit and report.', when: 'first instruction (again if the worktree changes)', content: WORKER_LOCATION },
      { id: 'location-repo', intent: 'Its working directory and branch when room.md sets repo, naming the repository as the User\'s working copy and the room\'s root for notes and the queue.', when: 'first instruction instead of location when room.md sets repo (again if the worktree changes)', content: WORKER_LOCATION_REPO },
      { id: 'moved', intent: 'Explains a change of worktree.', when: 'when the worktree changes', content: WORKER_MOVED },
      { id: 'brainstorm-brief', intent: 'Explains where brainstorm notes go.', when: 'first brainstorm instruction', content: WORKER_BRAINSTORM },
      { id: 'no-sprint', intent: 'Notes that the prior sprint is no longer active.', when: 'after leaving a sprint', content: WORKER_NO_SPRINT },
      { id: 'rollback-merge', intent: 'Requires rollback preflight before catch-up.', when: 'rollback when behind main', content: WORKER_ROLLBACK_MERGE },
      { id: 'brief', intent: 'The active sprint\'s folder (for its notes), or that it is a brainstorm with no folder.', when: 'first instruction in that sprint', content: WORKER_BRIEF },
      { id: 'commit-label', intent: 'The origin label every commit must carry.', when: 'once per worker session (again if the label changes)', content: WORKER_COMMIT },
      { id: 'workbench', intent: 'Keep workbench changes and commits small, say what to check on screen, and flag requests that need a sprint instead.', when: 'workbench instructions only', content: WORKER_WORKBENCH },
      { id: 'catch-up', intent: 'Merge main into its branch first, run the tests, and report with a Tested line.', when: 'when its branch is behind main', content: WORKER_MERGE },
      { id: 'interrupted', intent: 'That its previous instruction was interrupted and to check the worktree.', when: 'once, after Restart, Quit or a crash', content: WORKER_INTERRUPTED },
      { id: 'stopped', intent: 'That the User stopped its previous instruction and to check the worktree.', when: 'once, after Stop now', content: WORKER_STOPPED },
      { id: 'retry', intent: 'That its earlier attempt failed, and the commits made since.', when: 'when retrying a failed instruction', content: WORKER_RETRY },
      { id: 'recovery', intent: 'To finish or abandon the leftover uncommitted edits from an interrupted task.', when: 'when recovering a held lane', content: WORKER_LEFTOVER },
      { id: 'history', intent: 'The previous Worker-tab conversation as background, then the current instruction.', when: 'when there is earlier worker chat', content: WORKER_HISTORY },
    ],
  },
  {
    type: 'Closing statement (one-off agent)',
    pieces: [
      { id: 'closing-task', intent: 'Read the sprint\'s notes and transcripts and write a complete closing statement, pointing at pending-instructions.md, with optional ## Breadcrumbs links to earlier boards.', when: 'once, on Close', content: CLOSING_TASK },
    ],
  },
  {
    type: 'Title generation (Claude CLI default)',
    pieces: [
      { id: 'title-prompt', intent: 'Ask for a short title for the board, with no tools and no saved session.', when: 'once, on the first message of a new board', content: TITLE_PROMPT },
    ],
  },
];
