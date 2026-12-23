# Project wiki

The knowledge each project accumulates for the agents that work on it, and how that knowledge gets in.

## Language

**Wiki**:
A project's collection of pages of durable knowledge, which agents search before they work and people can edit.
_Avoid_: Memory, docs, knowledge base

**Durable knowledge**:
A fact about the project that would change how a different task is done and is costly to rediscover from the code or the instructions file.
_Avoid_: Learning, note, insight

**Page**:
One subject of durable knowledge in the wiki.
_Avoid_: Article, entry, document

**Proposal**:
A change to the wiki that an agent suggests: a new page, or an update or deletion of an existing one. It has no effect until accepted.
_Avoid_: Suggestion, draft, edit

**Wiki agent**:
The agent that keeps the wiki: after each board task it reads what the task revealed and makes the proposals, corrections first. It never changes a page itself.
_Avoid_: Curator, librarian, documentation agent

**Curation**:
The decision to accept or reject a proposal, made by Jev when it is configured and by the person otherwise.
_Avoid_: Review, approval, moderation

**Initial scan**:
A reading of the whole repository to propose the first pages of a project's wiki.
_Avoid_: Import, indexing, seeding
