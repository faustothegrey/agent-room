# Working on agent-room

**The goal: agent-room helps a human and multiple AI agents discuss and revise
ideas around a shared document or drawing, keeping the conversation and its subject visible
together. As simple as possible, but not simpler: complexity is fine when its gains justify it.**
Before adding a module, a dependency, a config system or a process, ask the owner whether its gains
justify the complexity it adds. Splitting a file or function within an existing domain to keep each
piece one story is not adding a module and needs no permission (see the design guidelines).

The owner (and User in agent-room) is Fausto; agents may address Fausto by name.

**Design guidelines:** how agent-room's own code is divided and mapped is in
`docs/agent-room-design-guidelines.md`; follow it when changing the code. These guidelines apply
only to developing agent-room itself, not to the rooms and work it hosts.

Current setup and the reference index are in `README.md`; current behaviour lives in
`docs/reference/` (document behaviour changes there, not in `README.md`), and the code's domain
maps are in `docs/maps/`. Remaining decisions and historical material are in `discussions/`
(start at `discussions/README.md`).

**Sprint and brainstorm agents** (the agents agent-room starts in a room) follow
`rulebooks/citizenship.md`, `rulebooks/group-chat.md` and `rulebooks/discussing.md`, joined in
that order and sent to them as system instructions by the harness; **research board agents**
receive `rulebooks/citizenship.md`, `rulebooks/group-chat.md` and `rulebooks/researching.md`;
**analysis board agents** receive `rulebooks/citizenship.md`, `rulebooks/group-chat.md` and
`rulebooks/analyzing.md`; **Porch agents** receive `rulebooks/citizenship.md`,
`rulebooks/group-chat.md` and `rulebooks/porch.md`.
They are **not** your rulebook: if you are working on agent-room's code, edit those files like any
other source and follow these instructions instead. The separate worker receives
`rulebooks/citizenship.md` followed by `rulebooks/worker.md`; those rulebooks are also source, not
your rulebook.

1. **Report real output.** Never say something passed without running it and reading the result.
2. **Small diffs.** "Small" means limited to the task's scope, not a low line count: change only what the task needs. Keep one authoritative source for behaviour or text that must stay in sync.
3. **Tests are contracts.** Don't weaken or rewrite a test to make it pass; ask first.
4. **Ask before changing behaviour** that the owner relies on, including fixing a bug you found.
5. **Done** means it works as asked, `npm test` (the fast suite) is green, and you said honestly what you didn't check.
6. **Fast and slow tests.** `npm test` runs the fast suite (every test not in `test/slow.txt`): run it whenever you run a test suite, and before merging. `npm run test:slow` and `npm run test:all` run only when the User asks. The suite itself moves any test not in `test/slow.txt` that passes in more than 1 s three runs in a row to `test/slow.txt`. Don't edit `test/slow.txt` or `test/.timings.json` by hand: just run the suite you need. Set `AGENT_ROOM_TEST_READONLY=1` (for example `AGENT_ROOM_TEST_READONLY=1 npm test`) for post-commit or catch-up verification runs so `test/slow.txt` and `test/.timings.json` stay untouched.
