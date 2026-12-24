import { describe, expect, test } from "bun:test"
import { DateTime } from "effect"
import { WikiAgent } from "@opencode/core/wiki/agent"
import type { Task } from "@opencode/schema/task"
import type { Wiki } from "@opencode/schema/wiki"

const time = { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) }

const repository = {
  name: "repo",
  directory: "/repo",
  projectID: "prj_1" as Task.Info["projectID"],
  base: "main",
}

const task = (over: Partial<Task.Info>): Task.Info => ({
  id: "tsk_1" as Task.ID,
  projectID: "prj_1" as Task.Info["projectID"],
  directory: "/repo",
  repositories: [repository],
  title: "Update to PHP 8.4",
  status: "done",
  stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
  position: 0,
  subtasks: [],
  dependsOn: [],
  comments: 0,
  attachments: 0,
  time,
  ...over,
})

const proposal = (over: Partial<Wiki.Proposal>): Wiki.Proposal => ({
  id: "wpp_1" as Wiki.ProposalID,
  projectID: "prj_1" as Wiki.Owner,
  kind: "create",
  slug: "pest-browser",
  title: "Pest Browser",
  summary: "",
  content: "",
  rationale: "Costly to rediscover.",
  status: "pending",
  author: "agent",
  time,
  ...over,
})

const prompt = (over: Partial<Task.Info>, more: Partial<Parameters<typeof WikiAgent.afterTask>[0]> = {}) =>
  WikiAgent.afterTask({
    context: { task: task(over), comments: [], attachments: [] },
    reports: [],
    pending: [],
    rejected: [],
    ...more,
  })

describe("the wiki agent's message", () => {
  test("a done task is recorded as merged; a failed one only for what it revealed", () => {
    expect(prompt({ repositories: [{ ...repository, pullRequest: { url: "https://example.test/pull/7" } }] })).toContain(
      "It is **done**, in https://example.test/pull/7",
    )
    const failed = prompt({ status: "failed", error: "The build needs PHP 8.4" })
    expect(failed).toContain("It **failed**: The build needs PHP 8.4")
    expect(failed).toContain("never record what it would have added")
  })

  test("keeps the end of a long report, where the discoveries are, and shows what was rejected and why", () => {
    const text = prompt(
      { plan: "The plan", report: "The QA report" },
      {
        reports: [{ title: "S1 · implementation", text: `${"x".repeat(10_000)}\n## For the wiki\n- the lock order` }],
        rejected: [
          proposal({ status: "rejected", decision: { by: "jev", detail: "it is not durable knowledge" } }),
        ],
      },
    )
    expect(text).toContain("The plan")
    expect(text).toContain("The QA report")
    expect(text).toContain("- the lock order")
    expect(text).not.toContain("x".repeat(5_000))
    expect(text).toContain("Decision: it is not durable knowledge")
  })
})

describe("a scan's message", () => {
  const page = (slug: string) =>
    ({
      id: `wpg_${slug}` as Wiki.PageID,
      projectID: "prj_1" as Wiki.Owner,
      slug,
      title: "Locks",
      summary: "Board first.",
      version: 1,
      time,
    }) satisfies Wiki.PageSummary

  test("asks an empty wiki for its first pages, and one with pages to check them first", () => {
    const first = WikiAgent.scan({ project: "shop", repositories: [repository], pages: [], pending: [], rejected: [] })
    expect(first).toContain("still empty")
    expect(first).toContain("at most 15 proposals")
    expect(first).not.toContain("## Pages")
    expect(first).not.toContain("## Repositories")
    const again = WikiAgent.scan({
      project: "shop",
      repositories: [repository, { ...repository, name: "web", directory: "/web" }],
      pages: [page("locks")],
      pending: [],
      rejected: [proposal({ status: "rejected", decision: { by: "jev", detail: "generic advice" } })],
    })
    expect(again).toContain("First check each page below")
    expect(again).toContain("- repo: `/repo`\n- web: `/web`")
    expect(again).toContain("- `locks` · Locks · Board first.")
    expect(again).toContain("Decision: generic advice")
  })
})

describe("the wiki agent's comment", () => {
  test("says there was nothing to record, and why", () => {
    expect(WikiAgent.note({ proposals: [], said: "Only a label changed." })).toBe(
      "**Wiki:** nothing to record. Only a label changed.",
    )
  })

  test("lists each proposal with its decision", () => {
    expect(
      WikiAgent.note({
        said: "Done.",
        proposals: [
          proposal({ status: "accepted", decision: { by: "jev", detail: "durable 89%" } }),
          proposal({ kind: "update", slug: "locks", title: "Locks" }),
        ],
      }),
    ).toBe(
      [
        "**Wiki:** 2 proposals.",
        "",
        "- New page `pest-browser` · Pest Browser: accepted by Jev (durable 89%)",
        "- Update `locks` · Locks: waiting for a decision",
      ].join("\n"),
    )
  })

  test("a failure says it leaves the task alone, and keeps what was proposed before it", () => {
    const failed = "the wiki agent failed: usage limit reached"
    expect(WikiAgent.note({ proposals: [], said: "", failed })).toBe(
      "**Wiki:** the wiki agent failed: usage limit reached. This does not affect the task.",
    )
    expect(WikiAgent.note({ proposals: [proposal({})], said: "", failed })).toContain("It had made 1 proposal:\n\n- New page")
  })
})
