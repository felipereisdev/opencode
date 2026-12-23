import { describe, expect, test } from "bun:test"
import { DateTime, Result } from "effect"
import { Task } from "../src/task.js"
import { TaskOrchestration } from "../src/task/orchestration.js"

const base: Task.Info = {
  id: Task.ID.make("tsk_test"),
  projectID: "prj_test" as Task.Info["projectID"],
  directory: "/repo",
  repositories: [{ name: "repo", directory: "/repo", projectID: "prj_test" as Task.Info["projectID"] }],
  title: "Add the status column",
  status: "running",
  stage: "plan",
  stages: { plan: "running", implement: "pending", review: "pending", qa: "pending" },
  position: 0,
  subtasks: [],
  dependsOn: [],
  comments: 0,
  attachments: 0,
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
}

const task = (change: Partial<Task.Info> = {}): Task.Info => ({ ...base, ...change })

const ok = <A>(result: Result.Result<A, string>): A => {
  if (Result.isFailure(result)) throw new Error(`Expected success, got: ${result.failure}`)
  return result.success
}

const refused = <A>(result: Result.Result<A, string>): string => {
  if (Result.isSuccess(result)) throw new Error("Expected a refusal")
  return result.failure
}

/** A split task whose plan was approved, with its subtasks as given. */
const split = (subtasks: Array<Partial<Task.Subtask> & { id: string }>) =>
  task({
    stage: "implement",
    stages: { plan: "succeeded", implement: "pending", review: "pending", qa: "pending" },
    sizing: { mode: "split", by: "planner" },
    plan: "the plan",
    subtasks: subtasks.map((entry) => ({ title: `Title of ${entry.id}`, state: "pending" as const, ...entry })),
  })

describe("a plan's repositories", () => {
  const several = task({
    repositories: ["api", "Web"].map((name) => ({ name, directory: `/${name}`, projectID: base.projectID })),
  })
  const submit = (repositories?: ReadonlyArray<string>) =>
    TaskOrchestration.submitPlan(several, { plan: "p", mode: "direct", subtasks: [], repositories })

  test("a task with several must choose, by the names it has", () => {
    expect(refused(submit())).toContain("api, Web")
    expect(refused(submit(["docs"]))).toContain('got "docs"')
    expect(ok(submit(["web/", "web"])).repositories).toEqual(["Web"])
  })

  test("a task with one always changes it", () => {
    const one = TaskOrchestration.submitPlan(task(), { plan: "p", mode: "direct", subtasks: [] })
    expect(ok(one).repositories).toEqual(["repo"])
  })
})

describe("task_plan_submit", () => {
  test("stores a split plan with pending subtasks and moves to implement", () => {
    const change = ok(
      TaskOrchestration.submitPlan(task(), {
        plan: "  ## S1 · First\n## S2 · Second  ",
        mode: "split",
        subtasks: [
          { id: "s1", title: " First " },
          { id: "S2", title: "Second" },
        ],
      }),
    )
    expect(change.plan).toBe("## S1 · First\n## S2 · Second")
    expect(change.sizing).toEqual({ mode: "split", by: "planner" })
    expect(change.subtasks).toEqual([
      { id: "S1", title: "First", state: "pending" },
      { id: "S2", title: "Second", state: "pending" },
    ])
    expect(change.stage).toBe("implement")
    expect(change.stages?.plan).toBe("succeeded")
  })

  test("keeps Jev's sizing and refuses a plan in the other mode", () => {
    const sized = task({ sizing: { mode: "split", by: "jev", detail: "split 90%" } })
    expect(refused(TaskOrchestration.submitPlan(sized, { plan: "p", mode: "direct", subtasks: [] }))).toContain(
      "Jev sized this task as split",
    )
    const change = ok(
      TaskOrchestration.submitPlan(sized, { plan: "p", mode: "split", subtasks: [{ id: "S1", title: "t" }] }),
    )
    expect(change.sizing).toEqual({ mode: "split", by: "jev", detail: "split 90%" })
  })

  test("validates the subtasks against the mode", () => {
    const submit = (input: Partial<TaskOrchestration.PlanInput>) =>
      TaskOrchestration.submitPlan(task(), { plan: "p", mode: "split", subtasks: [], ...input })
    expect(refused(submit({ plan: "  " }))).toContain("empty")
    expect(refused(submit({}))).toContain("lists its subtasks")
    expect(refused(submit({ mode: "direct", subtasks: [{ id: "S1", title: "t" }] }))).toContain("no subtasks")
    expect(refused(submit({ subtasks: [{ id: "A", title: "t" }] }))).toContain("S1, S2")
    expect(refused(submit({ subtasks: [{ id: "S2", title: "t" }] }))).toContain("expected S1")
    expect(refused(submit({ subtasks: [{ id: "S1", title: " " }] }))).toContain("no title")
    expect(refused(submit({ subtasks: [{ id: "S1", title: "x".repeat(73) }] }))).toContain("72")
    expect(ok(submit({ mode: "direct" })).subtasks).toEqual([])
  })

  test("refuses a second plan", () => {
    const done = task({ stages: { ...base.stages, plan: "succeeded" } })
    expect(refused(TaskOrchestration.submitPlan(done, { plan: "p", mode: "direct", subtasks: [] }))).toContain(
      "already",
    )
  })
})

describe("task_subtask_update and task_subtask_commit", () => {
  test("a subtask goes implementing, reviewing, and is committed only after a review", () => {
    let current = split([{ id: "S1" }, { id: "S2" }])
    expect(refused(TaskOrchestration.canCommit(current, "S1"))).toContain("after a review")
    expect(refused(TaskOrchestration.updateSubtask(current, "S1", "reviewing"))).toContain("not implemented yet")

    current = { ...current, ...ok(TaskOrchestration.updateSubtask(current, "S1", "implementing")) } as Task.Info
    expect(current.subtasks[0]).toMatchObject({ state: "implementing", rounds: 0 })
    expect(current.stage).toBe("implement")
    expect(current.stages.implement).toBe("running")

    current = { ...current, ...ok(TaskOrchestration.updateSubtask(current, "S1", "reviewing")) } as Task.Info
    expect(current.subtasks[0]).toMatchObject({ state: "reviewing", rounds: 1 })
    expect(current.stage).toBe("review")
    expect(current.stages.review).toBe("running")

    expect(ok(TaskOrchestration.canCommit(current, "S1")).id).toBe("S1")
    current = { ...current, ...TaskOrchestration.afterCommit(current, "S1", "abc1234") } as Task.Info
    expect(current.subtasks[0]).toMatchObject({ state: "succeeded", commit: "abc1234" })
    expect(current.stage).toBe("review")
    expect(refused(TaskOrchestration.updateSubtask(current, "S1", "implementing"))).toContain("never redo")
  })

  test("subtasks run in plan order", () => {
    const current = split([{ id: "S1" }, { id: "S2" }])
    expect(refused(TaskOrchestration.updateSubtask(current, "S2", "implementing"))).toContain("S1 comes first")
    expect(refused(TaskOrchestration.updateSubtask(current, "S9", "implementing"))).toContain("No subtask S9")
  })

  test("a subtask gets at most three reviews; a new attempt after a failure gets them back", () => {
    const tired = split([{ id: "S1", state: "implementing", rounds: 3 }])
    expect(refused(TaskOrchestration.updateSubtask(tired, "S1", "reviewing"))).toContain("task_fail")
    const failed = split([{ id: "S1", state: "failed", rounds: 3 }])
    const retried = ok(TaskOrchestration.updateSubtask(failed, "S1", "implementing"))
    expect(retried.subtasks?.[0]).toMatchObject({ state: "implementing", rounds: 0 })
    const fixing = split([{ id: "S1", state: "reviewing", rounds: 2 }])
    expect(ok(TaskOrchestration.updateSubtask(fixing, "S1", "implementing")).subtasks?.[0]).toMatchObject({
      rounds: 2,
    })
  })

  test("the last commit moves the task to QA", () => {
    const current = split([
      { id: "S1", state: "succeeded", commit: "aaa" },
      { id: "S2", state: "reviewing", rounds: 1 },
    ])
    const change = TaskOrchestration.afterCommit(current, "S2", undefined)
    expect(change.stage).toBe("qa")
    expect(change.stages).toEqual({ plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "running" })
  })

  test("a direct task has no subtasks to move or commit", () => {
    const direct = task({ stages: { ...base.stages, plan: "succeeded" }, sizing: { mode: "direct", by: "jev" } })
    expect(refused(TaskOrchestration.updateSubtask(direct, "S1", "implementing"))).toContain("task_stage")
    expect(refused(TaskOrchestration.canCommit(direct, "S1"))).toContain("commits once")
  })
})

describe("task_stage and task_finish", () => {
  test("a direct task moves implement, review, back to implement for a fix, then QA", () => {
    let current = task({
      stage: "implement",
      stages: { ...base.stages, plan: "succeeded" },
      sizing: { mode: "direct", by: "planner" },
    })
    expect(refused(TaskOrchestration.toStage(current, "review"))).toContain("Implement the plan")
    expect(refused(TaskOrchestration.toStage(current, "qa"))).toContain("after a review")
    current = { ...current, ...ok(TaskOrchestration.toStage(current, "implement")) } as Task.Info
    current = { ...current, ...ok(TaskOrchestration.toStage(current, "review")) } as Task.Info
    expect(current.stages).toMatchObject({ implement: "running", review: "running" })
    current = { ...current, ...ok(TaskOrchestration.toStage(current, "implement")) } as Task.Info
    expect(current.stage).toBe("implement")
    expect(refused(TaskOrchestration.canFinish(current))).toContain("task_stage")
    current = { ...current, ...ok(TaskOrchestration.toStage(current, "qa")) } as Task.Info
    expect(current.stages).toEqual({ plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "running" })
    expect(refused(TaskOrchestration.toStage(current, "implement"))).toContain("QA has started")
    ok(TaskOrchestration.canFinish(current))
    expect(TaskOrchestration.afterFinish(current)).toEqual({
      stage: null,
      stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
    })
  })

  test("nothing moves before the plan is submitted", () => {
    expect(refused(TaskOrchestration.toStage(task(), "implement"))).toContain("task_plan_submit")
  })

  test("a split task reaches QA only with every subtask committed", () => {
    const open = split([
      { id: "S1", state: "succeeded" },
      { id: "S2", state: "reviewing", rounds: 1 },
    ])
    expect(refused(TaskOrchestration.toStage(open, "qa"))).toContain("S2")
    expect(refused(TaskOrchestration.toStage(open, "implement"))).toContain("task_subtask_update")
  })
})

describe("the run loop", () => {
  test("a failure fails the running stage and the subtask in progress", () => {
    const current = {
      ...split([
        { id: "S1", state: "succeeded" },
        { id: "S2", state: "reviewing", rounds: 1 },
      ]),
      stage: "review" as const,
    }
    const change = TaskOrchestration.failed(current)
    expect(change.stages?.review).toBe("failed")
    expect(change.subtasks?.map((entry) => entry.state)).toEqual(["succeeded", "failed"])
  })

  test("after the orchestrator's turn the status decides what happens", () => {
    expect(TaskOrchestration.afterTurn("publishing")).toBe("publish")
    expect(TaskOrchestration.afterTurn("running")).toBe("stopped")
    for (const status of ["awaiting_plan", "awaiting_publish", "failed", "queued"] as const)
      expect(TaskOrchestration.afterTurn(status)).toBe("done")
  })

  test("a run opens with the brief, the approval, a PR fix or a resume", () => {
    expect(TaskOrchestration.opening(task(), true, undefined)).toEqual({ kind: "kickoff" })
    const approved = task({ stage: "implement", stages: { ...base.stages, plan: "succeeded" } })
    expect(TaskOrchestration.opening(approved, false, undefined)).toEqual({ kind: "approved" })
    expect(TaskOrchestration.opening(approved, false, undefined, true)).toEqual({ kind: "pr_fix" })
    expect(TaskOrchestration.opening(approved, false, "Stopped", true)).toEqual({ kind: "resume", reason: "Stopped" })
    expect(TaskOrchestration.opening(approved, false, "Stopped")).toEqual({ kind: "resume", reason: "Stopped" })
    expect(TaskOrchestration.opening(task(), false, undefined)).toEqual({
      kind: "resume",
      reason: "the task was queued again",
    })
  })

  test("PR fix starts in qa running and aborting restores qa succeeded without failing the task", () => {
    const done = task({
      stage: undefined,
      stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
    })
    const started = TaskOrchestration.startPrFix(done)
    expect(started).toEqual({
      stage: "qa",
      stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "running" },
    })
    const running = task({ stage: "qa", stages: started.stages! })
    expect(TaskOrchestration.abortPrFix(running)).toEqual({
      stage: null,
      stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
    })
    const directPending = task({
      stage: undefined,
      stages: { plan: "pending", implement: "pending", review: "pending", qa: "pending" },
    })
    expect(TaskOrchestration.abortPrFix(directPending)).toEqual({
      stage: null,
      stages: { plan: "pending", implement: "pending", review: "pending", qa: "pending" },
    })
  })

  test("dependencies stay in the project, never include the task, and never loop", () => {
    const graph = new Map<string, ReadonlyArray<string>>([
      ["a", []],
      ["b", ["a"]],
      ["c", ["b"]],
    ])
    expect(ok(TaskOrchestration.dependencies(graph, ["a", "b", "a"]))).toEqual(["a", "b"])
    expect(ok(TaskOrchestration.dependencies(graph, ["b"], "c"))).toEqual(["b"])
    expect(refused(TaskOrchestration.dependencies(graph, ["c"], "c"))).toContain("itself")
    expect(refused(TaskOrchestration.dependencies(graph, ["z"], "c"))).toContain("No task z")
    // a waits for c through b: a cannot depend on c.
    expect(refused(TaskOrchestration.dependencies(graph, ["c"], "a"))).toContain("wait for each other")
  })

  test("a queued task waits for each dependency that exists and is not done", () => {
    const states = new Map<string, Task.Status>([
      ["a", "done"],
      ["b", "awaiting_plan"],
    ])
    expect(TaskOrchestration.waiting(["a"], states)).toBe(false)
    expect(TaskOrchestration.waiting(["a", "b"], states)).toBe(true)
    expect(TaskOrchestration.waiting(["deleted"], states)).toBe(false)
  })

  test("a gate waits only when its switch is off; under autopilot a doubt revises the plan once or drafts the pull request", () => {
    const plan = { kind: "plan", auto: true, limit: 1 } as const
    expect(TaskOrchestration.gate({ ...plan, auto: false })).toBe("wait")
    expect(TaskOrchestration.gate(plan)).toBe("approve")
    expect(TaskOrchestration.gate({ ...plan, jev: true })).toBe("approve")
    expect(TaskOrchestration.gate({ ...plan, jev: false })).toBe("revise")
    expect(TaskOrchestration.gate({ ...plan, jev: false, revisions: 1 })).toBe("approve")

    const publish = { kind: "publish", auto: true, limit: 1 } as const
    expect(TaskOrchestration.gate({ ...publish, auto: false, blocked: true })).toBe("wait")
    expect(TaskOrchestration.gate(publish)).toBe("approve")
    expect(TaskOrchestration.gate({ ...publish, blocked: true })).toBe("draft")
    expect(TaskOrchestration.gate({ ...publish, jev: false })).toBe("draft")
  })
})
