import { describe, expect, test } from "bun:test"
import * as Prompts from "../src/task/prompts.js"

describe("task prompts", () => {
  test("reads a report's status line", () => {
    expect(Prompts.verdict("```\nSTATUS: REJECTED\nReason: missing test")).toBe("rejected")
    expect(Prompts.verdict("**STATUS:** APPROVED")).toBe("approved")
    expect(Prompts.verdict("STATUS: READY\n**Summary**")).toBe("ready")
    expect(Prompts.verdict("All good")).toBeUndefined()
    expect(Prompts.withoutStatus("STATUS: READY\n\n**Summary**: ok")).toBe("**Summary**: ok")
  })

  test("every board agent keeps the wiki rule and asks Jev before the person", () => {
    for (const text of [Prompts.ORCHESTRATOR, Prompts.PLANNER, Prompts.IMPLEMENTER, Prompts.REVIEWER, Prompts.QA]) {
      expect(text).toContain("wiki_search")
      expect(text).toContain("jev_ask")
      expect(text).toContain("`question` tool")
    }
  })

  test("the roles carry today's stage rules", () => {
    expect(Prompts.PLANNER).toContain("Questions for the person")
    expect(Prompts.PLANNER).toContain("MODE: direct")
    expect(Prompts.IMPLEMENTER).toContain("Test first")
    expect(Prompts.REVIEWER).toContain("STATUS: APPROVED | REJECTED | BLOCKED")
    expect(Prompts.QA).toContain("STATUS: READY")
    expect(Prompts.ORCHESTRATOR).toContain("task_subtask_commit")
    expect(Prompts.ORCHESTRATOR).toContain("at most 3")
  })

  test("the resume message points at the subtask states and the branch's commits", () => {
    expect(Prompts.resume("Stopped", "main")).toBe(
      "Resume: Stopped. Check the subtask states (`board_task_get`) and `git log --oneline main..HEAD` before continuing; never redo a committed subtask.",
    )
    expect(Prompts.approved()).toBe("The person approved the plan. Continue.")
  })
})
