export * as Jev from "./jev.js"

import { Duration, Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Integration } from "@opencode/schema/integration"
import type { Task } from "@opencode/schema/task"
import type { Credential } from "../credential.js"
import type { KV } from "../kv.js"

/**
 * TypeSafe's Jev, a decision model: it takes a `state` and typed questions and answers each with probabilities,
 * without generating text. The board asks it how large a task is, and whether a plan or a finished task can go ahead
 * without the person.
 * The key travels only in the `Authorization` header and never appears in an error.
 */
export const ENDPOINT = "https://api.typesafe.ai/v1/systemone"
export const MODEL = "jev-latest"
export const JUDGE_TIMEOUT = Duration.seconds(15)
const TEST_TIMEOUT = Duration.seconds(10)

/** The least confidence that the plan is ready, per level. */
const PLAN_MIN_READY: Record<Exclude<Task.Autonomy, "off">, number> = { cautious: 0.95, balanced: 0.9, high: 0.85 }
/** The most probability that a person must decide something first. */
const MAX_HUMAN = 0.2
/** Publishing: the least readiness (1 to 5) and the most probability of a reported blocker. */
const PUBLISH_MIN_READINESS = 4.3
const PUBLISH_MAX_BLOCKER = 0.15

/** Sizing: split at or above this probability, run directly at or below the other; in between the planner decides. */
const SIZE_SPLIT = 0.7
const SIZE_DIRECT = 0.3

const TEXT_LIMIT = 12_000

export type Question =
  | { readonly type: "noul"; readonly instructions: string }
  | { readonly type: "score"; readonly instructions: string; readonly criteria: ReadonlyArray<string> }
  | { readonly type: "choice"; readonly instructions: string; readonly criteria: Readonly<Record<string, string>> }

/** Where the board keeps its settings and the Jev key. */
export const SETTINGS_KEY = "board:settings"
export const INTEGRATION = Integration.ID.make("board.jev")

/**
 * Jev's key when Jev is enabled: a key is saved and the board's autonomy is not "off". Disabled, the planner sizes the
 * task, the gates follow their switches alone, agents decide their doubts as assumptions, and the person curates the
 * wiki.
 */
export const enabledKey = (kv: KV.Interface, credentials: Credential.Interface) =>
  Effect.gen(function* () {
    const settings = yield* kv.get(SETTINGS_KEY)
    const autonomy =
      typeof settings === "object" && settings !== null && "autonomy" in settings ? settings.autonomy : "off"
    if (autonomy === undefined || autonomy === "off") return undefined
    const entry = (yield* credentials.list(INTEGRATION)).find((item) => item.value.type === "key")
    return entry?.value.type === "key" ? entry.value.key : undefined
  })

const Answer = Schema.Struct({
  type: Schema.String,
  choice: Schema.String.pipe(Schema.optionalKey),
  noul: Schema.Number.pipe(Schema.optionalKey),
  score: Schema.Number.pipe(Schema.optionalKey),
  confidence: Schema.Number.pipe(Schema.optionalKey),
})
const Response = Schema.Struct({ answers: Schema.Record(Schema.String, Answer) })
type Response = typeof Response.Type

export class JevError extends Schema.TaggedError<JevError>()("Task.JevError", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** A `noul` answer's probability, from 0 to 1, or undefined when Jev left it out. */
export const noul = (response: Response, name: string) => {
  const value = response.answers[name]?.noul
  return value !== undefined && value >= 0 && value <= 1 ? value : undefined
}

/** Jev's zero-based score as a readiness from 1 to 5. */
const readiness = (response: Response, name: string) => {
  const value = response.answers[name]?.score
  return value !== undefined && value >= 0 && value <= 4 ? value + 1 : undefined
}

/** Asks Jev the typed `questions` about `state`. */
export const ask = (key: string, state: unknown, questions: Record<string, Question>, timeout: Duration.Input) =>
  Effect.gen(function* () {
    const http = yield* HttpClient.HttpClient
    const request = HttpClientRequest.post(ENDPOINT).pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.bearerToken(key),
      HttpClientRequest.bodyJsonUnsafe({ model: MODEL, state, questions }),
    )
    const response = yield* http.execute(request).pipe(
      Effect.timeout(timeout),
      Effect.catchTag("TimeoutError", () => Effect.fail(new JevError({ reason: "Jev did not answer in time" }))),
      Effect.catchTag("HttpClientError", () => Effect.fail(new JevError({ reason: "Jev is unreachable" }))),
    )
    if (response.status === 401 || response.status === 403)
      return yield* new JevError({ reason: "Jev rejected the key" })
    if (response.status < 200 || response.status > 299)
      return yield* new JevError({ reason: `Jev answered ${response.status}` })
    return yield* HttpClientResponse.schemaBodyJson(Response)(response).pipe(
      Effect.mapError(() => new JevError({ reason: "Jev sent an invalid answer" })),
    )
  })

/** One cheap question, to check a key before it is saved. */
export const test = (key: string) =>
  ask(
    key,
    "Connection test.",
    { ping: { type: "noul", instructions: "Is this a connection test?" } },
    TEST_TIMEOUT,
  ).pipe(Effect.asVoid)

const SECRET = [
  /\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*/g,
  /\bgloas-[A-Za-z0-9_-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(xox[abpr]-[A-Za-z0-9-]{10,})/g,
  /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)["']?[^\s"']{8,}/gi,
]

/** Obvious secrets removed, then cut, so no token survives in halves. */
export const redact = (text: string, limit = TEXT_LIMIT) => {
  const clean = SECRET.reduce(
    (out, pattern) =>
      out.replace(pattern, (match, prefix) =>
        typeof prefix === "string" && /[:=]\s*$/.test(prefix) ? `${prefix}[redacted]` : "[redacted]",
      ),
    text,
  )
  return clean.length > limit ? clean.slice(0, limit) + "\n[cut]" : clean
}

export type Verdict =
  | { readonly approve: true; readonly detail: string }
  | { readonly approve: false; readonly detail: string }

export const percent = (value: number) => `${Math.round(value * 100)}%`

/** Whether the plan can go to implementation without the person. */
export const judgePlan = (
  key: string,
  level: Exclude<Task.Autonomy, "off">,
  input: { readonly task: { readonly title: string; readonly description?: string }; readonly plan: string },
) =>
  ask(
    key,
    {
      task: { title: redact(input.task.title), description: redact(input.task.description ?? "") },
      plan: redact(input.plan),
    },
    {
      ready: {
        type: "noul",
        instructions:
          "A coding agent wrote the plan in `plan` for the task in `task`. Is the plan complete, specific and within the task's scope, so another agent can implement it without a person reviewing it first?",
      },
      human_decision: {
        type: "noul",
        instructions:
          "Does the plan leave open a decision only a person can make, such as credentials, payment, migrating or deleting real data, a destructive or irreversible change, or a change of scope? Product choices the plan already took and recorded under Assumptions are settled for review in the pull request: they do not count.",
      },
    },
    JUDGE_TIMEOUT,
  ).pipe(
    Effect.map((response): Verdict => {
      const ready = noul(response, "ready")
      const human = noul(response, "human_decision")
      if (ready === undefined || human === undefined) return { approve: false, detail: "Jev sent an incomplete answer" }
      const scores = `ready ${percent(ready)}, needs a person ${percent(human)}`
      if (human > MAX_HUMAN) return { approve: false, detail: `the plan needs a person's decision (${scores})` }
      if (ready < PLAN_MIN_READY[level])
        return { approve: false, detail: `not confident enough in the plan (${scores})` }
      return { approve: true, detail: scores }
    }),
  )

/** Jev's sizing of a task; no mode when it is not confident either way. */
export interface Size {
  readonly mode?: Task.Mode
  readonly detail: string
}

/** Whether the task is large enough to split into subtasks, each implemented, reviewed and committed alone. */
export const judgeSize = (
  key: string,
  input: {
    readonly task: { readonly title: string; readonly description?: string }
    readonly comments: ReadonlyArray<string>
    readonly attachments: number
  },
) =>
  ask(
    key,
    {
      task: { title: redact(input.task.title), description: redact(input.task.description ?? "") },
      comments: input.comments.slice(-20).map((body) => redact(body, 1_000)),
      attachments: input.attachments,
    },
    {
      split: {
        type: "noul",
        instructions:
          "A coding agent will plan and implement the task in `task`. Is it large enough to split into several subtasks, each implemented, reviewed and committed on its own? Answer yes for work that spans several layers or modules (for example a data model, its API and a screen), a new feature with many acceptance criteria, or a change too big to review as one diff. Answer no for a bug fix, a small or local change, a copy or configuration change, or anything one focused change covers.",
      },
    },
    JUDGE_TIMEOUT,
  ).pipe(
    Effect.map((response): Size => {
      const split = noul(response, "split")
      if (split === undefined) return { detail: "Jev sent an incomplete answer" }
      const detail = `split ${percent(split)}`
      if (split >= SIZE_SPLIT) return { mode: "split", detail }
      if (split <= SIZE_DIRECT) return { mode: "direct", detail }
      return { detail }
    }),
  )

export interface Finished {
  readonly task: { readonly title: string; readonly description?: string }
  readonly qa: string
  readonly diff: {
    readonly files: number
    readonly additions: number
    readonly deletions: number
    readonly paths: ReadonlyArray<string>
  }
}

/** Whether the finished work can become a pull request without the person. */
export const judgePublish = (key: string, input: Finished) =>
  ask(
    key,
    {
      task: { title: redact(input.task.title), description: redact(input.task.description ?? "") },
      qa_summary: redact(input.qa),
      diff: { ...input.diff, paths: input.diff.paths.slice(0, 200).map((path) => redact(path, 300)) },
    },
    {
      readiness: {
        type: "score",
        instructions:
          "A coding agent finished the task in `task`. Using the task's description and acceptance criteria, the QA summary and the changed files, how ready is this work for a person to review as a pull request?",
        criteria: [
          "Not ready: the essentials are missing or there are clear failures.",
          "Very incomplete: much of the request was not done.",
          "Partial: the main part exists, but something important is missing.",
          "Almost ready: only small details are left for the review.",
          "Ready for a person to review in a pull request.",
        ],
      },
      blocker: {
        type: "noul",
        instructions:
          "Did the agent report a blocker, a failing test or unfinished work? Decisions it took and recorded as assumptions, and failures it showed existed before the change, do not count.",
      },
    },
    JUDGE_TIMEOUT,
  ).pipe(
    Effect.map((response): Verdict => {
      const ready = readiness(response, "readiness")
      const blocker = noul(response, "blocker")
      if (ready === undefined || blocker === undefined)
        return { approve: false, detail: "Jev sent an incomplete answer" }
      const scores = `readiness ${ready.toFixed(1)}/5, blocker ${percent(blocker)}`
      if (blocker > PUBLISH_MAX_BLOCKER) return { approve: false, detail: `the agent reported a blocker (${scores})` }
      if (ready < PUBLISH_MIN_READINESS) return { approve: false, detail: `not ready to publish (${scores})` }
      return { approve: true, detail: scores }
    }),
  )

/** The least confidence in its choice Jev needs to answer an agent's question, per level. */
export const ASK_MIN_CONFIDENCE: Record<Exclude<Task.Autonomy, "off">, number> = {
  cautious: 0.95,
  balanced: 0.9,
  high: 0.85,
}
/** The most probability that only the person can make the decision. */
export const ASK_MAX_HUMAN = 0.2
const ASK_TEXT_LIMIT = 4_000

export interface Inquiry {
  readonly question: string
  readonly options: ReadonlyArray<{
    readonly label: string
    readonly description?: string
    readonly recommended?: boolean
  }>
  /** Why the question matters, in the agent's words. */
  readonly context: string
}

export type Answer =
  | { readonly answered: true; readonly label: string; readonly confidence: number }
  | { readonly answered: false; readonly detail: string; readonly confidence?: number }

/** Jev chooses among `option_1`, `option_2`..., never the labels, so a label redaction changed still maps back. */
export const optionName = (index: number) => `option_${index + 1}`
export const optionIndex = (name: string) => {
  const match = /^option_([1-9]\d*)$/.exec(name)
  return match ? Number(match[1]) - 1 : undefined
}

/**
 * Below `high`, Jev only confirms the option the agent recommends: a question without one stays with the person,
 * and so does a choice that is not it.
 */
export const askEligible = (level: Exclude<Task.Autonomy, "off">, inquiry: Inquiry) =>
  level === "high" || inquiry.options.some((option) => option.recommended)

/** Jev's answers to an agent's question, as the answer or the doubt that sends it to the person. */
export const inquiryVerdict = (
  level: Exclude<Task.Autonomy, "off">,
  inquiry: Inquiry,
  answers: { readonly choice?: string; readonly confidence?: number; readonly human?: number },
): Answer => {
  const index = answers.choice === undefined ? undefined : optionIndex(answers.choice)
  const option = index === undefined ? undefined : inquiry.options[index]
  if (
    !option ||
    answers.confidence === undefined ||
    answers.confidence < 0 ||
    answers.confidence > 1 ||
    answers.human === undefined
  )
    return { answered: false, detail: "Jev sent an incomplete answer" }
  const confidence = answers.confidence
  const scores = `${percent(confidence)} sure, needs a person ${percent(answers.human)}`
  if (answers.human > ASK_MAX_HUMAN)
    return { answered: false, detail: `a decision only the person can make (${scores})`, confidence }
  if (level !== "high" && !option.recommended)
    return {
      answered: false,
      detail: `Jev would choose "${option.label}", not the option you recommend (${scores})`,
      confidence,
    }
  if (confidence < ASK_MIN_CONFIDENCE[level])
    return { answered: false, detail: `not confident enough (${scores})`, confidence }
  return { answered: true, label: option.label, confidence }
}

/** Asks Jev which option the person would choose for a coding agent's single-choice question. */
export const judgeInquiry = (
  key: string,
  level: Exclude<Task.Autonomy, "off">,
  input: Inquiry & {
    readonly task: { readonly title: string; readonly description?: string }
    readonly role: string
  },
) =>
  askEligible(level, input)
    ? ask(
        key,
        {
          task: { title: redact(input.task.title), description: redact(input.task.description ?? "") },
          inquiry: {
            kind: "question",
            agent_role: input.role,
            question: redact(input.question, ASK_TEXT_LIMIT),
            context: redact(input.context, ASK_TEXT_LIMIT),
            options: input.options.map((option, index) => ({
              name: optionName(index),
              label: redact(option.label, 500),
              ...(option.description ? { description: redact(option.description, 1_000) } : {}),
              ...(option.recommended ? { recommended: true } : {}),
            })),
          },
        },
        {
          answer: {
            type: "choice",
            instructions:
              "A coding agent working on `task` asks the person the question in `inquiry`. Which option would the person most likely choose?",
            criteria: Object.fromEntries(
              input.options.map((option, index) => [optionName(index), redact(option.label, 500)]),
            ),
          },
          human_decision: {
            type: "noul",
            instructions:
              "Does this ask for a product, cost, credentials or irreversible decision that only the person can make?",
          },
        },
        JUDGE_TIMEOUT,
      ).pipe(
        Effect.map((response) =>
          inquiryVerdict(level, input, {
            choice: response.answers.answer?.choice,
            confidence: response.answers.answer?.confidence,
            human: noul(response, "human_decision"),
          }),
        ),
      )
    : Effect.succeed<Answer>({
        answered: false,
        detail: "at this autonomy level Jev only confirms the option you recommend, and none is marked recommended",
      })
