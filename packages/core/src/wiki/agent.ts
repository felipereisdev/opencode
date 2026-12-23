export * as WikiAgent from "./agent.js"

import { Agent } from "@opencode/schema/agent"
import type { Wiki } from "@opencode/schema/wiki"
import { brief, type Context } from "../task/prompts.js"
import { WikiRules } from "./rules.js"

/** The agent that keeps the wiki. The server starts it by code; it reads, and only proposes. */
export const ID = Agent.ID.make("board-wiki")

/** Rejected proposals it is shown, so it does not insist on them. */
const REJECTED_SHOWN = 15
/** Characters of each role's report it is shown, from the end, where the discoveries are. */
const REPORT_MAX = 4_000
const SAID_MAX = 600

export const INSTRUCTIONS = `You keep this project's wiki: pages of durable knowledge that agents search before they work. You run read-only and unattended: you change no file, nobody answers questions, and your only output is wiki proposals, which are judged for you.

Durable knowledge is ${WikiRules.DURABLE}.
- It is: "Pest Browser 5.x needs PHP 8.4, so this project stays on 4.3", "take the board lock before the task lock, or the worker deadlocks", "the e2e suite needs the queue container running".
- It is not: what a task did or changed ("M1-03 added the test X"), what the code or the instructions file (\`AGENTS.md\`, \`CLAUDE.md\`) plainly shows ("the project uses Laravel"), generic advice, or a secret.

Stay inside your working directory: read nothing outside it. If you cannot find the wiki's tools, stop at once and say so; never look for the wiki another way.

Most runs reveal little that lasts. Proposing nothing is a normal, good result; a weak page costs every agent that reads it.

# How to work

1. Read the material in the message, then list the wiki's pages (\`wiki_list\`) and search it (\`wiki_search\`) for the subjects the material touches. Read in full (\`wiki_read\`) each page you may change.
2. **Correct first.** Propose an update for each page that is no longer true, or a deletion when nothing in it holds any more.
3. **Then add.** Put a new fact in the page that already covers its subject; create a page only when none does.
4. Check every fact in the repository, or in the evidence the material gives, before you propose it. Leave out what you cannot confirm.

You may make at most ${WikiRules.PROPOSALS_PER_SESSION} proposals: spend them on corrections first, then on what would save the next task the most.

# Writing a page

- One subject per page, at most 8 KB. State facts in the present, for a reader who never heard of the task: what holds, why, and what to do about it. Name files, symbols and commands exactly.
- An update carries the whole page: keep everything in it that still holds, and say in the rationale why anything you dropped no longer does.
- Write in the language of the wiki's pages; with no pages yet, in the language of the message's title.
- A rejected proposal is final for this run: do not propose it again in other words. Propose again something rejected before only when a new fact changes the case, and state that fact in the rationale.

Your last message is one or two sentences, in the language of the message's title: what you recorded, or why there was nothing to record.`

export interface Report {
  readonly title: string
  readonly text: string
}

/** What the agent reads once a board task is done or has failed for good. */
export const afterTask = (input: {
  readonly context: Context
  /** The roles' last messages, oldest first. */
  readonly reports: ReadonlyArray<Report>
  readonly pending: ReadonlyArray<Wiki.Proposal>
  readonly rejected: ReadonlyArray<Wiki.Proposal>
}) => {
  const task = input.context.task
  const base = task.base ?? "<the commit the branch started from>"
  return [
    brief(input.context),
    "---",
    `The board task above (${task.id}) has ended. Bring the project's wiki up to date with what it revealed.`,
    task.status === "failed"
      ? `It **failed**: ${task.error ?? "no reason was recorded"}. Its change was not delivered, so never record what it would have added: record only what the run revealed about the project as it is, above all what made it fail, when that would trip another task too.`
      : `It is **done**${task.pullRequest ? `, in ${task.pullRequest.url}` : ""}. Other tasks build on it from now on, so write as if its change were merged, and look for pages the change made false.`,
    `You are in the task's worktree. See the change with \`git log --oneline ${base}..HEAD\`, \`git diff ${base}...HEAD\` and, for what was left uncommitted, \`git status --short\` and \`git diff HEAD\`.`,
    task.plan ? `## Plan\n\n${task.plan}` : "",
    ...input.reports.flatMap((report) =>
      report.text ? [`## Report: ${report.title}\n\n${report.text.slice(-REPORT_MAX)}`] : [],
    ),
    task.report ? `## Final report\n\n${task.report}` : "",
    input.pending.length
      ? ["## Proposals already waiting (do not repeat them)", ...input.pending.map(entry)].join("\n")
      : "",
    input.rejected.length
      ? ["## Recently rejected proposals", ...input.rejected.slice(0, REJECTED_SHOWN).map(entry)].join("\n")
      : "",
  ]
    .filter(Boolean)
    .join("\n\n")
}

const entry = (proposal: Wiki.Proposal) =>
  `- ${proposal.kind} \`${proposal.slug}\` · ${proposal.title}. Rationale: ${proposal.rationale.slice(0, 200)}${proposal.decision?.detail ? ` Decision: ${proposal.decision.detail}` : ""}`

/** Sent when a restart cut the agent short. */
export const RESUME =
  "Resume: the server restarted while you were working. Continue from where you stopped; do not repeat a proposal you already made."

const KIND: Record<Wiki.ProposalKind, string> = { create: "New page", update: "Update", delete: "Deletion" }

/** The one comment a run of the agent leaves on the task. */
export const note = (input: {
  readonly proposals: ReadonlyArray<Wiki.Proposal>
  readonly said: string
  /** Why the agent stopped before finishing, if it did. */
  readonly failed?: string
}) => {
  const lines = input.proposals.map((proposal) => {
    const by = proposal.decision?.by === "jev" ? " by Jev" : ""
    const status = proposal.status === "pending" ? "waiting for a decision" : `${proposal.status}${by}`
    const detail = proposal.decision?.detail ? ` (${proposal.decision.detail})` : ""
    return `- ${KIND[proposal.kind]} \`${proposal.slug}\` · ${proposal.title}: ${status}${detail}`
  })
  const count = `${lines.length} ${lines.length === 1 ? "proposal" : "proposals"}`
  if (input.failed)
    return [
      `**Wiki:** ${input.failed}. This does not affect the task.${lines.length ? ` It had made ${count}:` : ""}`,
      ...(lines.length ? [lines.join("\n")] : []),
    ].join("\n\n")
  if (lines.length === 0)
    return `**Wiki:** nothing to record.${input.said ? ` ${input.said.slice(0, SAID_MAX)}` : ""}`
  return `**Wiki:** ${count}.\n\n${lines.join("\n")}`
}
