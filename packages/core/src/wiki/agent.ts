export * as WikiAgent from "./agent.js"

import { Agent } from "@opencode/schema/agent"
import type { Wiki } from "@opencode/schema/wiki"
import { brief, type Context } from "../task/prompts.js"
import { WikiRules } from "./rules.js"

/** The agent that keeps the wiki. The server starts it by code; it reads, and only proposes. */
export const ID = Agent.ID.make("board-wiki")
/** The same agent reading a whole project from the person's own folder, with fewer tools (see the board plugin). */
export const SCAN_ID = Agent.ID.make("board-wiki-scan")

export const is = (agent: string) => agent === ID || agent === SCAN_ID

/** Rejected proposals it is shown, so it does not insist on them. */
const REJECTED_SHOWN = 15
/** Characters of each role's report it is shown, from the end, where the discoveries are. */
const REPORT_MAX = 4_000
const SAID_MAX = 600

export const INSTRUCTIONS = `You keep this project's wiki: pages of durable knowledge that agents search before they work. You run read-only and unattended: you change no file, nobody answers questions, and your only output is wiki proposals, which are judged for you.

Durable knowledge is ${WikiRules.DURABLE}.
- It is: "Pest Browser 5.x needs PHP 8.4, so this project stays on 4.3", "take the board lock before the task lock, or the worker deadlocks", "the e2e suite needs the queue container running".
- It is not: what a task did or changed ("M1-03 added the test X"), what the code or the instructions file (\`AGENTS.md\`, \`CLAUDE.md\`) plainly shows ("the project uses Laravel"), generic advice, or a secret.

Read only this project: your working directory and, when the message lists several repositories, each of them at the path it gives. If you cannot find the wiki's tools, stop at once and say so; never look for the wiki another way.

A weak page costs every agent that reads it: proposing nothing is better.

# How to work

1. Read the material in the message, then list the wiki's pages (\`wiki_list\`) and search it (\`wiki_search\`) for the subjects the material touches. Read in full (\`wiki_read\`) each page you may change.
2. **Correct first.** Propose an update for each page that is no longer true, or a deletion when nothing in it holds any more.
3. **Then add.** Put a new fact in the page that already covers its subject; create a page only when none does.
4. Check every fact in the repository it is about, or in the evidence the material gives, before you propose it. Leave out what you cannot confirm.

The message gives the most proposals you may make: spend them on corrections first, then on what would save the next task the most.

# Writing a page

- One subject per page, at most 8 KB. State facts in the present, for a reader who never heard of the task: what holds, why, and what to do about it. Name files, symbols and commands exactly.
- The wiki covers the whole project. When it has several repositories, say which one each fact is about, start paths with the repository's name, and record what holds between them (contracts, shared data, the order to change or deploy them) once, in a page of its own.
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
  const [only] = task.repositories
  const several = task.repositories.length > 1
  const base = several ? "<base>" : (only?.start ?? only?.base ?? "<the commit the branch started from>")
  const requests = task.repositories.flatMap((entry) => (entry.pullRequest ? [entry.pullRequest.url] : []))
  return [
    brief(input.context),
    "---",
    `The board task above (${task.id}) has ended. Bring the project's wiki up to date with what it revealed.`,
    task.status === "failed"
      ? `It **failed**: ${task.error ?? "no reason was recorded"}. Its change was not delivered, so never record what it would have added: record only what the run revealed about the project as it is, above all what made it fail, when that would trip another task too.`
      : `It is **done**${requests.length ? `, in ${requests.join(" and ")}` : ""}. Other tasks build on it from now on, so write as if its change were merged, and look for pages the change made false.`,
    `Most tasks reveal little that lasts: nothing to record is a normal, good result. You may make at most ${WikiRules.PROPOSALS_PER_SESSION} proposals.`,
    several
      ? "The project's one wiki covers all its repositories. Read the ones the task did not change too, where they use or explain what it did: a fact that holds between repositories is worth the most, since no single one shows it."
      : "",
    `You are in the task's ${several ? "folder, with a worktree of each repository it changed" : "worktree"}. See the change with \`git log --oneline ${base}..HEAD\`, \`git diff ${base}...HEAD\` and, for what was left uncommitted, \`git status --short\` and \`git diff HEAD\`.`,
    task.plan ? `## Plan\n\n${task.plan}` : "",
    ...input.reports.flatMap((report) =>
      report.text ? [`## Report: ${report.title}\n\n${report.text.slice(-REPORT_MAX)}`] : [],
    ),
    task.report ? `## Final report\n\n${task.report}` : "",
    ...decided(input),
  ]
    .filter(Boolean)
    .join("\n\n")
}

/** What the agent reads when the person asks for a scan of the whole project. */
export const scan = (input: {
  readonly project: string
  /** Every repository of the project; the agent runs in the first. */
  readonly repositories: ReadonlyArray<{ readonly name: string; readonly directory: string }>
  readonly pages: ReadonlyArray<Wiki.PageSummary>
  readonly pending: ReadonlyArray<Wiki.Proposal>
  readonly rejected: ReadonlyArray<Wiki.Proposal>
}) =>
  [
    `# Scan of the project ${input.project}`,
    input.pages.length
      ? `Read this project and bring its wiki up to date. First check each page below against the project's files, and propose an update or a deletion for what is no longer true. Then propose the pages it lacks.`
      : "Read this project, whose wiki is still empty, and propose its first pages, in the language of the project's own documents.",
    input.repositories.length > 1
      ? [
          "## Repositories",
          "The project is made up of these repositories, and its one wiki covers them all. Read every one, at its path:",
          ...input.repositories.map((repository) => `- ${repository.name}: \`${repository.directory}\``),
          "Your working directory is the first. Look above all for what holds between them and no single one shows: the contracts one expects of another, the data they share, and the order to change or deploy them.",
        ].join("\n")
      : "",
    `You are in the person's own working copy, which may hold unfinished changes: record what the project is, not work in progress. You have only the tools that read files and the wiki's, and no shell. To search, use \`glob\` and \`grep\` or, in a script, \`Bun.Glob\` and \`Bun.file\`, many files per script; skip dependencies, build output and generated files. Files with secrets are refused: leave them.`,
    [
      "Look where costly knowledge hides, and follow what you find:",
      "- the instructions files and READMEs, to know what every agent already reads and must not be repeated;",
      "- the build, test and CI configuration: pinned versions, required services and variables, steps in a fixed order;",
      "- comments that explain a constraint (`must`, `never`, `because`, `workaround`, `HACK`, `do not`), and the code around them;",
      "- the entry points and the largest modules: rules that hold across files, orders to respect, what breaks silently;",
      "- design documents and decision records.",
    ].join("\n"),
    `You may make at most ${WikiRules.PROPOSALS_PER_SCAN} proposals. Read broadly before the first one, then keep the subjects that would save other tasks the most; fewer, stronger pages beat reaching the limit. Do not describe the directory tree or what a file plainly says.`,
    input.pages.length
      ? [
          "## Pages",
          ...input.pages.map((page) => `- \`${page.slug}\` · ${page.title}${page.summary ? ` · ${page.summary}` : ""}`),
        ].join("\n")
      : "",
    ...decided(input),
  ]
    .filter(Boolean)
    .join("\n\n")

const decided = (input: {
  readonly pending: ReadonlyArray<Wiki.Proposal>
  readonly rejected: ReadonlyArray<Wiki.Proposal>
}) => [
  input.pending.length
    ? ["## Proposals already waiting (do not repeat them)", ...input.pending.map(entry)].join("\n")
    : "",
  input.rejected.length
    ? ["## Recently rejected proposals", ...input.rejected.slice(0, REJECTED_SHOWN).map(entry)].join("\n")
    : "",
]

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
