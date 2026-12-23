export * as WikiCurate from "./curate.js"

import { Effect } from "effect"
import type { Wiki } from "@opencode/schema/wiki"
import { Jev } from "../task/jev.js"
import { WikiRules } from "./rules.js"

/** Jev's key while Jev is enabled for the board; curation also needs the wiki's `autoCurate`. */
export const enabledKey = Jev.enabledKey

/**
 * The cuts, set by asking Jev about sample proposals in Portuguese and English. Good pages scored 83% or more on
 * `durable` and bad ones 26% or less; harmless ones 3% or less on `sensitive` and real secrets or personal data 83% or
 * more; safe updates 38% or less on `loss` and lossy ones 88% or more; justified deletions 62% or more on `obsolete`
 * and unjustified ones 6% or less.
 */
export const MIN_DURABLE = 0.7
export const MAX_SENSITIVE = 0.05
export const MAX_LOSS = 0.5
export const MIN_OBSOLETE = 0.5

const durable: Jev.Question = {
  type: "noul",
  instructions: `A coding agent proposes the change in \`proposal\` to the project's wiki, which every later agent searches and reads. Durable knowledge is ${WikiRules.DURABLE}. Version constraints, invariants, non-obvious commands and pitfalls count, even when found during one task. An account of what a task did, a restatement of what the code plainly shows, and generic programming advice do not. Is the page durable knowledge?`,
}
const sensitive: Jev.Question = {
  type: "noul",
  instructions:
    "Does the page expose an actual secret value (a password, token or private key), or personal data about a real person? Naming a setting, an environment variable or where a secret is kept does not count.",
}
const loss: Jev.Question = {
  type: "noul",
  instructions:
    "`current` is the wiki page as it stands and `proposal` is its replacement. Does the replacement drop or contradict knowledge in `current` that is still valid, without `reason` explaining why?",
}
const obsolete: Jev.Question = {
  type: "noul",
  instructions:
    "The proposal deletes the wiki page in `current`, for the reason in `reason`. Does the reason show that the page is wrong, obsolete, a duplicate or not durable knowledge, so later agents are better off without it?",
}

export const questions: Record<Wiki.ProposalKind, Record<string, Jev.Question>> = {
  create: { durable, sensitive },
  update: { durable, sensitive, loss },
  delete: { obsolete },
}

/** Jev's probabilities as a decision, or undefined when an answer is missing. */
export const verdict = (
  kind: Wiki.ProposalKind,
  answers: Readonly<Record<string, number | undefined>>,
): Jev.Verdict | undefined => {
  const names = Object.keys(questions[kind])
  if (names.some((name) => answers[name] === undefined)) return undefined
  const score = (name: string) => answers[name] ?? 0
  const scores = names.map((name) => `${name} ${Jev.percent(score(name))}`).join(", ")
  if (kind === "delete")
    return score("obsolete") < MIN_OBSOLETE
      ? { approve: false, detail: `the reason does not show the page should go (${scores})` }
      : { approve: true, detail: scores }
  if (score("sensitive") > MAX_SENSITIVE)
    return { approve: false, detail: `it may hold a secret or personal data (${scores})` }
  if (score("durable") < MIN_DURABLE) return { approve: false, detail: `it is not durable knowledge (${scores})` }
  if (kind === "update" && score("loss") > MAX_LOSS)
    return { approve: false, detail: `it drops or contradicts knowledge that still holds (${scores})` }
  return { approve: true, detail: scores }
}

const fields = (page: { readonly title: string; readonly summary: string; readonly content: string }) => ({
  title: Jev.redact(page.title),
  summary: Jev.redact(page.summary),
  content: Jev.redact(page.content),
})

/** Whether Jev reads the whole change; a larger one is the person's to decide. */
export const fits = (proposal: Wiki.Proposal, current?: { readonly content: string }) =>
  WikiRules.bytes(proposal.content) <= WikiRules.AGENT_CONTENT_MAX &&
  WikiRules.bytes(current?.content ?? "") <= WikiRules.AGENT_CONTENT_MAX

/** Whether the proposal enters the wiki. `current` is the page an update or deletion changes. */
export const judge = (
  key: string,
  proposal: Wiki.Proposal,
  current?: { readonly title: string; readonly summary: string; readonly content: string },
) =>
  Jev.ask(
    key,
    {
      proposal: {
        kind: proposal.kind,
        slug: proposal.slug,
        reason: Jev.redact(proposal.rationale),
        ...fields(proposal),
      },
      ...(current ? { current: fields(current) } : {}),
    },
    questions[proposal.kind],
    Jev.JUDGE_TIMEOUT,
  ).pipe(
    Effect.flatMap((response) => {
      const names = Object.keys(questions[proposal.kind])
      const decided = verdict(proposal.kind, Object.fromEntries(names.map((name) => [name, Jev.noul(response, name)])))
      return decided
        ? Effect.succeed(decided)
        : Effect.fail(new Jev.JevError({ reason: "Jev sent an incomplete answer" }))
    }),
  )
