# agent-room design guidelines

*These guidelines are for developing agent-room itself. They are the owner's take on this
application, not a recommendation for the rooms and work that agent-room hosts.*

## 1. Why agent-room exists

You bring a question or an idea. Several AI agents discuss it with each other, in turns, each
answering what the others said, until none has anything new to add. Then it's your turn again:
you react, redirect or decide.

Everything else in agent-room (boards, summaries, the worker) serves that loop.

## 2. How the code is divided

- **Orthogonal domains.** Complexity is tamed by dividing the code into domains that don't need to
  know about each other.
- **Interfaces, not insides.** Each domain is programmed against the interfaces of the others:
  adding a model to the catalog needs no knowledge of how a message is dispatched.
- **Joining code only joins.** Code that connects domains holds no rules of its own; the rules stay
  in the domain that owns them.
- **Tests keep the promises.** A change is checked by the tests, not by knowing the whole program
  beforehand.
- **Explainable on its own.** A reader should understand a domain through what it promises, then
  open it to see how it keeps that promise. A part that can't be explained on its own is a signal to
  consider dividing it; the maps below make such parts visible.
- **One story per piece.** Give each piece (file, class, function) a responsibility you can explain
  in one sentence — the same "one story" test that guides the maps below. Keep the decisions needed
  to understand that responsibility together. Split where a name can stand for a clear promise. If
  readers have to follow the call just to understand the caller, keep the pieces together.

## 3. How the code is mapped

**Maps follow domains.** Every code domain is represented by its own map, or a small set of maps,
and every domain map belongs to one domain (the overview and cross-domain flows are the
exceptions). The top map tells agent-room's main loop, and the index below it reaches every domain;
opening a domain shows its own map: what it promises first, then the parts that keep that
promise. Code that joins domains is a domain too, and its map shows only the connections it makes.

So the maps and the code are divided the same way, and each checks the other:
- a new domain in the code needs its map, and a domain map with no domain behind it is a description
  without a home;
- a domain whose map has to tell two stories that can change independently is a signal to
  reconsider how it is divided (several maps for one coherent responsibility are fine);
- a box that appears on several domains' maps is either an interface they share or a sign that a
  domain is missing.

Domains used everywhere (storage, reload, replication) need no special place: they are domains
with their own maps, and other maps show them only through the promises they make.

The maps complement `docs/architecture.md`, which stays the detailed source.

### The guiding principle

Each page tells **one story at the right level of abstraction**: not too shallow, not too deep, and
aiming to complete that story rather than list every detail of that part of the software. Details
can be added later. Implementation details appear only when they illustrate a point.

Two tests for a page:
- its story fits in one sentence, and every box plays a part in it;
- the story reaches its end, not just its middle.

### Rules that follow

| Rule | What it prevents |
|---|---|
| **Bearings, then code:** at the top you can tell where to look next; at the bottom you find the code that handles your question. | Being oriented, then stranded with no path to the code. |
| **Boxes are the actors of the story;** opening one shows that actor's own story. A separate flow page only for a story that crosses several top-level actors. | Clicking Open and getting something unrelated to the box. |
| **Consistent meaning:** every box in a diagram answers the same short question ("what runs, and where does it keep its data?"); each arrow reads aloud as a verb. | A program, a role and a data folder side by side, with arrows meaning different things. |
| **Honest boundaries:** opening a box shows only what it owns; what it uses stays outside. | Searching a box's code for things that live elsewhere. |
| **Start where usage stops helping:** assume the reader knows how to use agent-room. | An overview that repeats what you already know. |
| **Permanent maps per domain, the rest on request:** each domain keeps its own maps; diagrams for one-off questions are drawn on request, reusing the domain maps' names and giving a source link at the key handoff. | Hand-drawn pages for every question, quietly going stale. |

Page style: about 7 boxes and 7 arrows at most and 4–5 lines of text; a box and the page it opens
share one name; box labels say what a part does, with source files only beside the diagram on inner
pages; details stay in `docs/architecture.md`, which each page links to.

### Known limits

- There is no single right level per topic: it depends on the reader's question.
- Software is a graph, not a tree: domains connect through promises rather than only nesting
  inside each other.
- Files and domains needn't match one to one: some splits exist for mechanical reasons (for
  example, modules kept apart so they can be reloaded while running). A part that is hard to draw
  is a hint, not a verdict.
- The maps are a second description beside `docs/architecture.md` and can drift from it.
- When a change resolves or alters a tangle, rewrite the map's short story; don't append step notes.
