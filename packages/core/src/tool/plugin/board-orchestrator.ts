export * as BoardOrchestratorTools from "./board-orchestrator.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { optional } from "@opencode/schema/schema"
import { Effect, Predicate, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { SessionSchema } from "../../session/schema.js"
import { Task } from "../../task.js"
import { TaskOrchestration } from "../../task/orchestration.js"
import { WikiAgent } from "../../wiki/agent.js"
import { QuestionTool } from "./question.js"
import { SubagentTool } from "./subagent.js"

/** The tools only a task's orchestrator Session sees. */
export const TOOLS = [
  "task_plan_submit",
  "task_stage",
  "task_subtask_update",
  "task_subtask_commit",
  "task_finish",
  "task_fail",
] as const

/** Offered to the orchestrator and every board role, only while Jev is enabled. */
export const ASK = "jev_ask"

/** The agents of a board run: the orchestrator and its role subagents. */
export const isBoardAgent = (agent: string) =>
  agent === Task.ORCHESTRATOR || agent === Task.DIRECT || Task.roleOf(agent) !== undefined

/**
 * The tools to hide from an agent: the orchestrator's own tools elsewhere, `jev_ask` outside a board run or while Jev
 * is disabled, and the person's `question` inside a board run, which nobody watches: a question there held a run
 * slot for hours. Board agents decide instead and record the assumption.
 */
export const hidden = (agent: string, jevEnabled: boolean): ReadonlyArray<string> => [
  ...(agent === Task.ORCHESTRATOR ? [] : TOOLS),
  ...(isBoardAgent(agent) && jevEnabled ? [] : [ASK]),
  ...(isBoardAgent(agent) || WikiAgent.is(agent) ? [QuestionTool.name] : []),
]

/** The tool's text for Jev's answer or doubt. */
export const askText = (
  answer: { answered: true; label: string; confidence: number } | { answered: false; detail: string },
) =>
  answer.answered
    ? `Jev answered: ${answer.label} (${Math.round(answer.confidence * 100)}%)`
    : `Jev is not sure (${answer.detail}). Nobody else answers during a board run: decide yourself with the option you recommend and record it as an assumption.`

const failure = (error: { readonly message: string }) => new ToolFailure({ message: error.message, error })

/** "providerID/modelID#variant", as the subagent tool reads a model. */
export const modelString = (ref: { readonly providerID: string; readonly id: string; readonly variant?: string }) =>
  `${ref.providerID}/${ref.id}${ref.variant ? `#${ref.variant}` : ""}`

/**
 * A subagent call's input with the model its board role runs with, whatever the orchestrator passed: the role's
 * resolved model, or none (the subagent then inherits the orchestrator's) when no role up to it names one.
 */
export const withRoleModel = (input: Record<string, unknown>, model: string | undefined) => {
  const next = { ...input }
  if (model === undefined) delete next.model
  else next.model = model
  return next
}

const Subtask = Schema.Struct({
  id: Schema.String.annotate({ description: "S1, S2, ... in plan order." }),
  title: Schema.String.annotate({ description: "The subtask's heading title; also its commit subject (≤72 chars)." }),
})

const View = Schema.Struct({
  status: Task.Status,
  stage: Task.Stage.pipe(optional),
  stages: Task.Stages,
  subtasks: Schema.Array(Task.Subtask),
})

const view = (task: Task.Info): typeof View.Type => ({
  status: task.status,
  stage: task.stage,
  stages: task.stages,
  subtasks: task.subtasks,
})

const trail = (task: Task.Info) =>
  [
    `Stage: ${task.stage ?? "done"} (${Object.entries(task.stages)
      .map(([stage, state]) => `${stage} ${state}`)
      .join(", ")})`,
    ...task.subtasks.map(
      (entry) =>
        `${entry.id} · ${entry.title}: ${entry.state}${entry.rounds ? `, ${entry.rounds} review(s)` : ""}${entry.commit ? `, commit ${entry.commit}` : ""}`,
    ),
  ].join("\n")

export const Plugin = {
  id: "opencode.tool.board-orchestrator",
  effect: Effect.fn("BoardOrchestratorTools.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    // Tasks belong to the server's projects, not to a confined workspace environment.
    if (environment.id !== Environment.localID) return
    const orchestration = (yield* Task.Service).orchestration

    // Only the orchestrator agent sees these tools; each call checks again that its Session runs a task.
    const hide = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const enabled = isBoardAgent(event.agent) && (yield* orchestration.jevEnabled)
        for (const tool of hidden(event.agent, enabled)) delete event.tools[tool]
      })
    yield* ctx.session.hook("context", hide)
    yield* ctx.session.hook("compaction", hide)
    yield* ctx.session.hook("generate", hide)

    // A board role's subagent always runs with the role's model, never with one the orchestrator chose.
    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool !== SubagentTool.name || !Predicate.isObject(event.input)) return
        const role = typeof event.input.agent === "string" ? Task.roleOf(event.input.agent) : undefined
        if (!role) return
        const task = yield* orchestration.bySession(event.sessionID)
        if (!task) return
        const model = yield* orchestration.modelFor(task, role)
        event.input = withRoleModel(event.input, model && modelString(model))
      }),
    )

    // The subtask in progress keeps the subagent Sessions of its implementation and review.
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.tool !== SubagentTool.name || event.status !== "completed") return
        if (!Predicate.isObject(event.input) || typeof event.input.agent !== "string") return
        const child = event.result.metadata?.sessionID
        if (typeof child !== "string" || !Schema.is(SessionSchema.ID)(child)) return
        yield* orchestration.recordChild(event.sessionID, event.input.agent, child)
      }),
    )

    yield* ctx.tool
      .transform((editor) => {
        const options = { codemode: false } as const

        editor.add({
          name: "task_plan_submit",
          description: [
            "Submit the planner's plan for this task. The board stores it with its mode and subtasks, then runs the plan gate.",
            'It returns "approved, continue" when the plan may be implemented now; "revise" when Jev doubted it: delegate the plan back to the planner once with the reason, then submit the revised plan; or "wait": then end your turn at once; a message tells you when the person approves.',
            "Pass plannerSessionID (the planner's subagent sessionID) so the board stores its last message exactly as written, or plan with the full text.",
          ].join("\n"),
          input: Schema.Struct({
            plannerSessionID: SessionSchema.ID.pipe(optional).annotate({
              description: "The planner's sessionID; its last message is the plan. Wins over plan.",
            }),
            plan: Schema.String.pipe(optional).annotate({
              description: "The complete plan, when not using plannerSessionID.",
            }),
            mode: Task.Mode.annotate({ description: "direct: no subtasks. split: one entry per subtask." }),
            subtasks: Schema.Array(Subtask).annotate({
              description:
                "In split mode, every `## S<n> · <title>` heading of the plan, in order. Empty in direct mode.",
            }),
            repositories: Schema.Array(Schema.String).pipe(optional).annotate({
              description:
                "When the project has several repositories, the names of the ones the plan changes, from its Repositories section.",
            }),
          }),
          output: Schema.Struct({
            verdict: Schema.Literals(["approved", "revise", "wait"]),
            task: View,
          }),
          options,
          execute: (input, context) =>
            orchestration.submitPlan(context.sessionID, input).pipe(
              Effect.map((result) => ({
                output: { verdict: result.verdict, task: view(result.task) },
                content:
                  result.verdict === "approved"
                    ? `The plan is approved, continue.\n${trail(result.task)}`
                    : result.verdict === "revise"
                      ? `Revise: Jev doubted the plan (${result.detail}). Delegate it back to board-planner once, with its plan and this reason: decide every open point and record it under Assumptions, make each step a closed instruction naming files and symbols, and cut what is outside the task. Then submit the revised plan.`
                      : "Wait: the plan waits for the person's approval. End your turn now; you will get a message when the person approves.",
              })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: "task_subtask_update",
          description: [
            "Move a subtask of a split task: implementing (before delegating its implementation, or a fix after a rejected review), reviewing (before delegating each review; at most 3 per subtask), or failed.",
            "The card's trail follows it. A note, such as a review's verdict and reason, is posted on the task as a comment.",
          ].join("\n"),
          input: Schema.Struct({
            id: Schema.String.annotate({ description: "The subtask's id, such as S1." }),
            state: Schema.Literals(["implementing", "reviewing", "failed"]),
            note: Schema.String.pipe(optional),
          }),
          output: View,
          options,
          execute: (input, context) =>
            orchestration.updateSubtask(context.sessionID, input).pipe(
              Effect.map((task) => ({ output: view(task), content: trail(task) })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: "task_subtask_commit",
          description:
            "Commit a subtask once its review approved it: the board commits what changed in each repository with the subtask's title as the subject and marks it done. After the last subtask the task moves to QA.",
          input: Schema.Struct({ id: Schema.String.annotate({ description: "The subtask's id, such as S1." }) }),
          output: Schema.Struct({ commit: Schema.String.pipe(optional), task: View }),
          options,
          execute: (input, context) =>
            orchestration.commitSubtask(context.sessionID, input.id).pipe(
              Effect.map(({ task, commit }) => ({
                output: { commit, task: view(task) },
                content: `${commit ? `Committed ${input.id} as ${commit}.` : `${input.id} changed nothing: no commit.`}\n${trail(task)}`,
              })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: "task_stage",
          description:
            "Move the stage trail. A direct task: implement before delegating the implementation or a fix, review before each review, qa before delegating QA. A split task: qa once every subtask is committed (the last commit already does it).",
          input: Schema.Struct({ stage: Schema.Literals(["implement", "review", "qa"]) }),
          output: View,
          options,
          execute: (input, context) =>
            orchestration.stage(context.sessionID, input.stage satisfies TaskOrchestration.StageInput).pipe(
              Effect.map((task) => ({ output: view(task), content: trail(task) })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: "task_finish",
          description:
            "Finish the task with QA's report, unchanged; it becomes the pull request's description. The board then publishes the pull request or waits for the person. End your turn afterwards.",
          input: Schema.Struct({
            status: Schema.Literals(["ready", "blocked"]).annotate({ description: "From the report's STATUS line." }),
            report: Schema.String.annotate({ description: "QA's report, unchanged." }),
          }),
          output: Schema.Struct({
            publishing: Schema.Boolean,
            blocked: Schema.Boolean,
            draft: Schema.Boolean,
            task: View,
          }),
          options,
          execute: (input, context) =>
            orchestration.finish(context.sessionID, input).pipe(
              Effect.map(({ task, publishing, blocked, draft }) => ({
                output: { publishing, blocked, draft, task: view(task) },
                content: publishing
                  ? `Finished: the board publishes the pull request${draft ? " as a draft" : ""}. End your turn now.`
                  : `Finished: ${blocked ? "QA reported a blocker, so " : ""}publishing waits for the person. End your turn now.`,
              })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: ASK,
          description: [
            "Ask Jev a single-choice question you cannot settle from the code, the task, its comments or the wiki. Nobody else answers during a board run.",
            "Jev answers only when it is sure; otherwise decide yourself with the option you recommend and record it as an assumption, so the person reviews it in the pull request.",
            "Mark the option you recommend: below the high autonomy level Jev only confirms that one. Every question and answer is posted on the task.",
          ].join("\n"),
          input: Schema.Struct({
            question: Schema.String.check(Schema.isMinLength(1)),
            options: Schema.Array(
              Schema.Struct({
                label: Schema.String.check(Schema.isMinLength(1)),
                description: Schema.String.pipe(optional),
                recommended: Schema.Boolean.pipe(optional),
              }),
            )
              .check(Schema.isMinLength(2), Schema.isMaxLength(6))
              .annotate({ description: "2 to 6 options." }),
            context: Schema.String.check(Schema.isMinLength(1)).annotate({
              description: "In a few sentences, why it matters and what you already checked.",
            }),
          }),
          output: Schema.Struct({
            answered: Schema.Boolean,
            label: Schema.String.pipe(optional),
            confidence: Schema.Number.pipe(optional),
            detail: Schema.String.pipe(optional),
          }),
          options,
          execute: (input, context) =>
            orchestration.ask(context.sessionID, input).pipe(
              Effect.map((answer) => ({
                output: answer.answered
                  ? { answered: true, label: answer.label, confidence: answer.confidence }
                  : { answered: false, detail: answer.detail, confidence: answer.confidence },
                content: askText(answer),
              })),
              Effect.mapError(failure),
            ),
        })

        editor.add({
          name: "task_fail",
          description:
            "Give up on the task: it fails with the reason and waits for the person, who can retry it. End your turn afterwards.",
          input: Schema.Struct({ reason: Schema.String.check(Schema.isMinLength(1)) }),
          output: View,
          options,
          execute: (input, context) =>
            orchestration.fail(context.sessionID, input.reason).pipe(
              Effect.map((task) => ({ output: view(task), content: "The task failed. End your turn now." })),
              Effect.mapError(failure),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
