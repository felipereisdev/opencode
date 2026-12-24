export * as TaskOrchestration from "./orchestration.js"

import { Result } from "effect"
import type { Task } from "@opencode/schema/task"

/**
 * The pure rules of a task run by its orchestrator Session: what each orchestrator tool may change, and how. The
 * service in `task.ts` applies the changes; these functions only decide them, so the rules are testable alone.
 */

/** Review rounds a subtask gets; the board refuses another, and the orchestrator fails the task. */
export const REVIEW_ROUNDS = 3

/** The longest subtask title: it is also the subject of the subtask's commit. */
export const TITLE_LIMIT = 72

const SUBTASK_ID = /^S[1-9]\d*$/

/** What a tool changes on the stored task. Absent keys stay as they are. */
export interface Change {
  readonly stage?: Task.Stage | null
  readonly stages?: Task.Stages
  readonly subtasks?: ReadonlyArray<Task.Subtask>
}

export interface PlanInput {
  readonly plan: string
  readonly mode: Task.Mode
  readonly subtasks: ReadonlyArray<{ readonly id: string; readonly title: string }>
  /** The names of the repositories the plan changes. */
  readonly repositories?: ReadonlyArray<string>
}

export interface PlanChange extends Change {
  readonly plan: string
  readonly sizing: Task.Sizing
  /** The names of the repositories the plan changes, as the task has them. */
  readonly repositories: ReadonlyArray<string>
}

/** The repositories a plan changes. A task with one needs no answer; with several, the plan must choose. */
const chosenRepositories = (
  repositories: ReadonlyArray<Pick<Task.Repository, "name">>,
  wanted: ReadonlyArray<string>,
): Result.Result<ReadonlyArray<string>, string> => {
  const names = repositories.map((entry) => entry.name)
  if (names.length <= 1) return Result.succeed(names)
  const known = `This project's repositories are ${names.join(", ")}`
  if (wanted.length === 0)
    return Result.fail(`${known}: pass in repositories the names of the ones the plan changes.`)
  const found = wanted.map((entry) => {
    const name = entry.trim().replace(/\/+$/, "").toLowerCase()
    return names.find((candidate) => candidate.toLowerCase() === name)
  })
  const missing = wanted.find((_, index) => found[index] === undefined)
  if (missing !== undefined) return Result.fail(`${known}; got "${missing}".`)
  return Result.succeed(names.filter((name) => found.includes(name)))
}

/** Stores the plan, its mode and its subtasks, and moves the task to the implement stage. */
export const submitPlan = (task: Task.Info, input: PlanInput): Result.Result<PlanChange, string> => {
  if (task.stages.plan === "succeeded") return Result.fail("The plan was already submitted.")
  const plan = input.plan.trim()
  if (!plan) return Result.fail("The plan is empty.")
  if (task.sizing?.by === "jev" && task.sizing.mode !== input.mode)
    return Result.fail(`Jev sized this task as ${task.sizing.mode}: submit the plan in ${task.sizing.mode} mode.`)
  if (input.mode === "direct" && input.subtasks.length > 0)
    return Result.fail("A direct plan has no subtasks: submit an empty list, or use split mode.")
  if (input.mode === "split" && input.subtasks.length === 0)
    return Result.fail("A split plan lists its subtasks: one { id, title } per `## S<n> · <title>` heading.")
  const subtasks: Array<Task.Subtask> = []
  for (const [index, entry] of input.subtasks.entries()) {
    const id = entry.id.trim().toUpperCase()
    const title = entry.title.trim()
    if (!SUBTASK_ID.test(id)) return Result.fail(`Subtask ids are S1, S2, ...; got "${entry.id}".`)
    if (id !== `S${index + 1}`) return Result.fail(`Subtasks are numbered in order: expected S${index + 1}, got ${id}.`)
    if (!title) return Result.fail(`${id} has no title.`)
    if (title.length > TITLE_LIMIT)
      return Result.fail(`${id}'s title is its commit subject: at most ${TITLE_LIMIT} characters.`)
    subtasks.push({ id, title, state: "pending" })
  }
  const repositories = chosenRepositories(task.repositories, input.repositories ?? [])
  if (Result.isFailure(repositories)) return Result.fail(repositories.failure)
  return Result.succeed({
    plan,
    repositories: repositories.success,
    sizing: task.sizing ?? { mode: input.mode, by: "planner" },
    subtasks,
    stages: { ...task.stages, plan: "succeeded" },
    stage: "implement",
  })
}

const planReady = (task: Task.Info) =>
  task.stages.plan === "succeeded" ? undefined : "Submit the plan with task_plan_submit first."

export type SubtaskState = "implementing" | "reviewing" | "failed"

/**
 * Moves a split task's subtask. `implementing` starts or resumes its implementation, or a fix after a rejected
 * review; `reviewing` starts a review round, at most `REVIEW_ROUNDS`; `failed` marks it failed. A committed subtask
 * never changes, and a subtask starts only once the ones before it are committed.
 */
export const updateSubtask = (task: Task.Info, id: string, state: SubtaskState): Result.Result<Change, string> => {
  const blocked = planReady(task)
  if (blocked) return Result.fail(blocked)
  if (task.sizing?.mode !== "split") return Result.fail("This task runs direct: it has no subtasks. Use task_stage.")
  const index = task.subtasks.findIndex((entry) => entry.id === id.trim().toUpperCase())
  const current = task.subtasks[index]
  if (!current) return Result.fail(`No subtask ${id}: the plan has ${task.subtasks.map((e) => e.id).join(", ")}.`)
  if (current.state === "succeeded") return Result.fail(`${current.id} is committed already: never redo it.`)
  const before = task.subtasks.slice(0, index).find((entry) => entry.state !== "succeeded")
  if (before && state !== "failed")
    return Result.fail(`${before.id} comes first: commit it with task_subtask_commit before starting ${current.id}.`)
  const set = (change: Partial<Task.Subtask>) =>
    task.subtasks.map((entry, at) => (at === index ? { ...entry, ...change } : entry))
  switch (state) {
    case "implementing":
      return Result.succeed({
        // A new attempt after a failure gets its review rounds back.
        subtasks: set({
          state: "implementing",
          rounds: current.state === "failed" || current.state === "pending" ? 0 : (current.rounds ?? 0),
        }),
        stage: "implement",
        stages: { ...task.stages, implement: "running" },
      })
    case "reviewing": {
      if (current.state === "pending")
        return Result.fail(`${current.id} was not implemented yet: set it implementing and delegate it first.`)
      if (current.state === "reviewing")
        return Result.succeed({ stage: "review", stages: { ...task.stages, review: "running" } })
      const rounds = current.rounds ?? 0
      if (rounds >= REVIEW_ROUNDS)
        return Result.fail(
          `${current.id} was reviewed ${rounds} times, the most a subtask gets. Call task_fail with what is still open.`,
        )
      return Result.succeed({
        subtasks: set({ state: "reviewing", rounds: rounds + 1 }),
        stage: "review",
        stages: { ...task.stages, implement: "running", review: "running" },
      })
    }
    case "failed":
      return Result.succeed({ subtasks: set({ state: "failed" }) })
  }
}

/** Whether a subtask can be committed: it is next in order and a review approved it. */
export const canCommit = (task: Task.Info, id: string): Result.Result<Task.Subtask, string> => {
  const blocked = planReady(task)
  if (blocked) return Result.fail(blocked)
  if (task.sizing?.mode !== "split")
    return Result.fail("This task runs direct: the board commits once, when it publishes.")
  const index = task.subtasks.findIndex((entry) => entry.id === id.trim().toUpperCase())
  const current = task.subtasks[index]
  if (!current) return Result.fail(`No subtask ${id}.`)
  if (current.state === "succeeded")
    return Result.fail(`${current.id} is committed already (${current.commit ?? "no changes"}).`)
  const before = task.subtasks.slice(0, index).find((entry) => entry.state !== "succeeded")
  if (before) return Result.fail(`${before.id} comes first.`)
  if (current.state !== "reviewing" || !current.rounds)
    return Result.fail(
      `${current.id} is committed only after a review approves it: set it reviewing and delegate the review.`,
    )
  return Result.succeed(current)
}

/** A committed subtask; once the last one is, implementation and review are done and QA starts. */
export const afterCommit = (task: Task.Info, id: string, commit: string | undefined): Change => {
  const subtasks = task.subtasks.map((entry) =>
    entry.id === id ? { ...entry, state: "succeeded" as const, commit } : entry,
  )
  if (subtasks.some((entry) => entry.state !== "succeeded")) return { subtasks }
  return {
    subtasks,
    stage: "qa",
    stages: { ...task.stages, implement: "succeeded", review: "succeeded", qa: "running" },
  }
}

export type StageInput = Exclude<Task.Stage, "plan">

/**
 * Moves the stage trail for a direct task (`implement`, then `review`, back to `implement` for a fix, then `qa`), or
 * to `qa` for a split task whose subtasks are all committed.
 */
export const toStage = (task: Task.Info, stage: StageInput): Result.Result<Change, string> => {
  const blocked = planReady(task)
  if (blocked) return Result.fail(blocked)
  const split = task.sizing?.mode === "split"
  if (stage === "qa") {
    if (task.stages.qa === "running") return Result.succeed({})
    if (split) {
      const open = task.subtasks.filter((entry) => entry.state !== "succeeded")
      if (open.length)
        return Result.fail(`QA starts once every subtask is committed; open: ${open.map((e) => e.id).join(", ")}.`)
    } else if (task.stages.review === "pending") return Result.fail("QA starts after a review approved the change.")
    return Result.succeed({
      stage: "qa",
      stages: { ...task.stages, implement: "succeeded", review: "succeeded", qa: "running" },
    })
  }
  if (split) return Result.fail("A split task moves through task_subtask_update and task_subtask_commit.")
  if (task.stages.qa !== "pending" && task.stages.qa !== "failed")
    return Result.fail("QA has started: implementation and review are done.")
  if (stage === "review" && task.stages.implement === "pending")
    return Result.fail("Implement the plan before reviewing it.")
  return Result.succeed({
    stage,
    stages:
      stage === "implement"
        ? { ...task.stages, implement: "running" }
        : { ...task.stages, implement: "running", review: "running" },
  })
}

/** Whether QA can report: it must be running. */
export const canFinish = (task: Task.Info): Result.Result<void, string> =>
  task.stages.qa === "running"
    ? Result.succeed(undefined)
    : Result.fail(
        task.sizing?.mode === "split"
          ? "QA starts once every subtask is committed; then delegate it and finish."
          : 'Start QA with task_stage({ stage: "qa" }) and delegate it before finishing.',
      )

/** The stage trail once QA reported. */
export const afterFinish = (task: Task.Info): Change => ({
  stage: null,
  stages: { ...task.stages, qa: "succeeded" },
})

/** Resumes the task in QA stage to fix pull request feedback on an already-open PR. */
export const startPrFix = (task: Task.Info): Change => ({
  stage: "qa",
  stages: { ...task.stages, qa: "running" },
})

/** Ends an aborted pull request fix without marking the task's completed stages as failed. */
export const abortPrFix = (task: Task.Info): Change => ({
  stage: null,
  stages: {
    ...task.stages,
    qa: task.stages.qa === "running" || task.stages.qa === "failed" ? "succeeded" : task.stages.qa,
  },
})

/** The task failed: its running stage and its subtask in progress fail with it. */
export const failed = (task: Task.Info): Change => ({
  stages: task.stage ? { ...task.stages, [task.stage]: "failed" } : task.stages,
  subtasks: task.subtasks.map((entry) =>
    entry.state === "implementing" || entry.state === "reviewing" ? { ...entry, state: "failed" as const } : entry,
  ),
})

/** What the server does once the orchestrator's Session goes quiet, from the task's status. */
export const afterTurn = (status: Task.Status): "publish" | "done" | "stopped" => {
  switch (status) {
    case "publishing":
      return "publish"
    case "running":
      return "stopped"
    default:
      // Waiting for the person (plan or publishing), approved again while the turn ended (queued), or failed.
      return "done"
  }
}

export type Opening =
  | { readonly kind: "kickoff" }
  | { readonly kind: "approved" }
  | { readonly kind: "pr_fix" }
  | { readonly kind: "resume"; readonly reason: string }

/**
 * The message a run opens with: the brief for a Session that has not started, a pull request fix when resumed for PR
 * feedback, the approval once the person approved the plan, otherwise a resume with the reason the run stopped.
 */
export const opening = (task: Task.Info, fresh: boolean, reason: string | undefined, prFix = false): Opening => {
  if (prFix && reason === undefined) return { kind: "pr_fix" }
  if (fresh) return { kind: "kickoff" }
  if (reason === undefined && task.stages.plan === "succeeded" && task.stages.implement === "pending")
    return { kind: "approved" }
  return { kind: "resume", reason: reason ?? "the task was queued again" }
}

/**
 * The tasks `wanted` names, without duplicates, as dependencies of task `id` (absent for a new task): each must be a
 * task of the same project (a key of `graph`, which maps each task to what it depends on), never the task itself, and
 * never one that already waits for it, so no chain loops.
 */
export const dependencies = <ID extends string>(
  graph: ReadonlyMap<ID, ReadonlyArray<ID>>,
  wanted: ReadonlyArray<ID>,
  id?: ID,
): Result.Result<ReadonlyArray<ID>, string> => {
  const unique = [...new Set(wanted)]
  if (id !== undefined && unique.includes(id)) return Result.fail("A task cannot depend on itself")
  const missing = unique.find((dep) => !graph.has(dep))
  if (missing) return Result.fail(`No task ${missing} in this task's project`)
  if (id === undefined) return Result.succeed(unique)
  const seen = new Set<ID>()
  const stack = [...unique]
  while (stack.length > 0) {
    const next = stack.pop()!
    if (next === id) return Result.fail("These dependencies would make the tasks wait for each other")
    if (seen.has(next)) continue
    seen.add(next)
    stack.push(...(graph.get(next) ?? []))
  }
  return Result.succeed(unique)
}

/** Whether a queued task still waits for a dependency: one that exists and is not done. A deleted one is not waited for. */
export const waiting = <ID extends string>(dependsOn: ReadonlyArray<ID>, states: ReadonlyMap<ID, Task.Status>) =>
  dependsOn.some((dep) => (states.get(dep) ?? "done") !== "done")

/** How a gate's switch, QA's status, Jev's verdict and the revisions so far decide; see `Task` for the gate. */
export type Gate = "wait" | "approve" | "draft" | "revise"

export const gate = (input: {
  readonly kind: "plan" | "publish"
  /** The gate's own switch: `autoApprovePlan` or `autoPublish`. */
  readonly auto: boolean
  /** QA reported a blocker (publish only). */
  readonly blocked?: boolean
  /** Jev's verdict, or undefined when Jev is off. */
  readonly jev?: boolean
  /** Plan revisions Jev already asked for. */
  readonly revisions?: number
  /** Revisions Jev may ask for before the plan goes ahead anyway. */
  readonly limit: number
}): Gate => {
  if (!input.auto) return "wait"
  if (input.kind === "publish") return input.blocked || input.jev === false ? "draft" : "approve"
  if (input.jev !== false) return "approve"
  return (input.revisions ?? 0) < input.limit ? "revise" : "approve"
}
