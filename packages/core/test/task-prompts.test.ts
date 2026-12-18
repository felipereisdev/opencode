import { describe, expect, test } from "bun:test"
import * as Prompts from "../src/task/prompts.js"

describe("task prompts", () => {
  test("reads the planner's mode and its subtasks", () => {
    const plan = [
      "MODE: split",
      "## Summary",
      "## S1 · Add the `status` column",
      "## **S2** — API routes",
      "### S2: a repeated id is ignored",
      "## S3 | List screen ##",
    ].join("\n")
    expect(Prompts.parsePlan(plan)).toEqual({
      mode: "split",
      subtasks: [
        { id: "S1", title: "Add the status column" },
        { id: "S2", title: "API routes" },
        { id: "S3", title: "List screen" },
      ],
    })
    expect(Prompts.parsePlan("**MODE:** direct\n## Steps")).toEqual({ mode: "direct", subtasks: [] })
  })

  test("reads a report's status line", () => {
    expect(Prompts.verdict("```\nSTATUS: REJECTED\nReason: missing test")).toBe("rejected")
    expect(Prompts.verdict("**STATUS:** APPROVED")).toBe("approved")
    expect(Prompts.verdict("STATUS: READY\n**Summary**")).toBe("ready")
    expect(Prompts.verdict("All good")).toBeUndefined()
    expect(Prompts.withoutStatus("STATUS: READY\n\n**Summary**: ok")).toBe("**Summary**: ok")
  })
})
