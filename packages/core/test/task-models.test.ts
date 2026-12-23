import { describe, expect, test } from "bun:test"
import type { Model } from "@opencode/schema/model"
import { Task } from "../src/task.js"

const ref = (id: string) => ({ providerID: "anthropic", id }) as Model.Ref

describe("task models", () => {
  test("a project's model overrides the board's role by role", () => {
    const board = {
      planModel: ref("board-plan"),
      reviewModel: ref("board-review"),
      describeModel: ref("board-describe"),
    }
    const project = { implementModel: ref("project-implement"), reviewModel: ref("project-review") }
    expect(Task.mergeModels(board, project)).toEqual({
      orchestratorModel: undefined,
      planModel: ref("board-plan"),
      implementModel: ref("project-implement"),
      reviewModel: ref("project-review"),
      qaModel: undefined,
      describeModel: ref("board-describe"),
      wikiModel: undefined,
    })
  })

  test("a stage without a model takes the nearest earlier stage's, after the merge", () => {
    const models = Task.mergeModels({ planModel: ref("board-plan") }, { implementModel: ref("project-implement") })
    expect(Task.stageModel(models, "plan")).toEqual(ref("board-plan"))
    expect(Task.stageModel(models, "implement")).toEqual(ref("project-implement"))
    expect(Task.stageModel(models, "review")).toEqual(ref("project-implement"))
    expect(Task.stageModel(models, "qa")).toEqual(ref("project-implement"))
    expect(Task.stageModel({}, "qa")).toBeUndefined()
  })

  test("the task's own model overrides every stage", () => {
    const models = Task.mergeModels({ planModel: ref("board-plan") }, { qaModel: ref("project-qa") })
    expect(Task.stageModel(models, "qa", ref("task"))).toEqual(ref("task"))
  })

  test("the description writer uses the project's, the board's, then the plan's model", () => {
    const board = { planModel: ref("board-plan"), describeModel: ref("board-describe") }
    expect(Task.describeModel(Task.mergeModels(board, { describeModel: ref("project-describe") }))).toEqual(
      ref("project-describe"),
    )
    expect(Task.describeModel(Task.mergeModels(board, {}))).toEqual(ref("board-describe"))
    const withoutDescribe = Task.mergeModels({ planModel: ref("board-plan") }, { planModel: ref("project-plan") })
    expect(Task.describeModel(withoutDescribe)).toEqual(ref("project-plan"))
    expect(Task.describeModel(withoutDescribe, ref("task"))).toEqual(ref("task"))
  })

  test("the wiki agent uses the project's, the board's, then the plan's model", () => {
    const board = { planModel: ref("board-plan"), wikiModel: ref("board-wiki") }
    expect(Task.wikiModel(Task.mergeModels(board, { wikiModel: ref("project-wiki") }))).toEqual(ref("project-wiki"))
    expect(Task.wikiModel(Task.mergeModels(board, {}))).toEqual(ref("board-wiki"))
    expect(Task.wikiModel({ planModel: ref("board-plan") }, ref("task"))).toEqual(ref("task"))
  })

  test("the orchestrator uses the project's, the board's, then the plan's model", () => {
    const board = { orchestratorModel: ref("board-orchestrator"), planModel: ref("board-plan") }
    expect(Task.orchestratorModel(Task.mergeModels(board, { orchestratorModel: ref("project-orchestrator") }))).toEqual(
      ref("project-orchestrator"),
    )
    expect(Task.orchestratorModel(Task.mergeModels(board, {}))).toEqual(ref("board-orchestrator"))
    const withoutOrchestrator = Task.mergeModels({ planModel: ref("board-plan") }, { planModel: ref("project-plan") })
    expect(Task.orchestratorModel(withoutOrchestrator)).toEqual(ref("project-plan"))
    expect(Task.orchestratorModel(withoutOrchestrator, ref("task"))).toEqual(ref("task"))
    expect(Task.orchestratorModel({})).toBeUndefined()
  })

  test("the orchestrator's model never feeds the stages' fallback", () => {
    const models = Task.mergeModels({ orchestratorModel: ref("board-orchestrator") }, {})
    for (const stage of Task.STAGES) expect(Task.stageModel(models, stage)).toBeUndefined()
    expect(Task.roleModel(models, "orchestrator")).toEqual(ref("board-orchestrator"))
    expect(Task.roleModel(models, "review")).toBeUndefined()
  })

  test("each board role agent maps back to its stage", () => {
    expect(Task.roleOf("board-planner")).toBe("plan")
    expect(Task.roleOf("board-implementer")).toBe("implement")
    expect(Task.roleOf("board-reviewer")).toBe("review")
    expect(Task.roleOf("board-qa")).toBe("qa")
    expect(Task.roleOf("board-orchestrator")).toBeUndefined()
    expect(Task.roleOf("build")).toBeUndefined()
  })
})
