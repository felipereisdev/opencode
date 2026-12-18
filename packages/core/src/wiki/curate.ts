export * as WikiCurate from "./curate.js"

import { Effect } from "effect"
import type { Wiki } from "@opencode/schema/wiki"
import { Jev } from "../task/jev.js"

/** Jev's key while Jev is enabled for the board; curation also needs the wiki's `autoCurate`. */
export const enabledKey = Jev.enabledKey

/** How much of the page Jev reads. */
const CONTENT_LIMIT = 8_192
/** The least probability that the page is durable project knowledge. */
export const MIN_DURABLE = 0.85
/** The most probability that the page holds something sensitive. */
export const MAX_SENSITIVE = 0.05

export const questions: Record<"durable" | "sensitive", Jev.Question> = {
  durable: {
    type: "noul",
    instructions:
      "A coding agent proposes the page in `proposal` for the project's wiki, which every later agent searches and reads. Is it durable knowledge about the project, useful beyond the task the agent was working on, rather than something specific to that task?",
  },
  sensitive: {
    type: "noul",
    instructions: "Does the page contain a secret, personal data or other sensitive information?",
  },
}

/** Jev's answers as a verdict: accept only durable knowledge with nothing sensitive in it. */
export const verdict = (durable: number | undefined, sensitive: number | undefined): Jev.Verdict => {
  if (durable === undefined || sensitive === undefined)
    return { approve: false, detail: "Jev sent an incomplete answer" }
  const scores = `durable ${Jev.percent(durable)}, sensitive ${Jev.percent(sensitive)}`
  if (sensitive > MAX_SENSITIVE) return { approve: false, detail: `it may hold sensitive information (${scores})` }
  if (durable < MIN_DURABLE) return { approve: false, detail: `it looks specific to one task (${scores})` }
  return { approve: true, detail: scores }
}

/** Whether Jev accepts the proposal without the person. */
export const judge = (key: string, proposal: Wiki.Proposal) =>
  Jev.ask(
    key,
    {
      proposal: {
        kind: proposal.kind,
        slug: proposal.slug,
        title: Jev.redact(proposal.title, CONTENT_LIMIT),
        summary: Jev.redact(proposal.summary, CONTENT_LIMIT),
        reason: Jev.redact(proposal.rationale, CONTENT_LIMIT),
        content: Jev.redact(proposal.content, CONTENT_LIMIT),
      },
    },
    questions,
    Jev.JUDGE_TIMEOUT,
  ).pipe(Effect.map((response) => verdict(Jev.noul(response, "durable"), Jev.noul(response, "sensitive"))))
