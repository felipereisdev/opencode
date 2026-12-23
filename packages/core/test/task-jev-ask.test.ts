import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { Credential } from "../src/credential.js"
import type { KV } from "../src/kv.js"
import { Jev } from "../src/task/jev.js"
import { BoardOrchestratorTools } from "../src/tool/plugin/board-orchestrator.js"

const inquiry = (recommended?: number): Jev.Inquiry => ({
  question: "Which migration?",
  context: "The plan names none.",
  options: ["New migration", "Edit the last one", "None"].map((label, index) => ({
    label,
    ...(index === recommended ? { recommended: true } : {}),
  })),
})

describe("jev_ask", () => {
  test("option names map back to their index", () => {
    expect(Jev.optionName(0)).toBe("option_1")
    expect(Jev.optionIndex("option_1")).toBe(0)
    expect(Jev.optionIndex("option_9")).toBe(8)
    expect(Jev.optionIndex("option_0")).toBeUndefined()
    expect(Jev.optionIndex("New migration")).toBeUndefined()
  })

  test("each level needs its confidence", () => {
    const sure = (level: "cautious" | "balanced" | "high", confidence: number) =>
      Jev.inquiryVerdict(level, inquiry(0), { choice: "option_1", confidence, human: 0.05 }).answered
    expect(sure("cautious", 0.95)).toBe(true)
    expect(sure("cautious", 0.94)).toBe(false)
    expect(sure("balanced", 0.9)).toBe(true)
    expect(sure("balanced", 0.89)).toBe(false)
    expect(sure("high", 0.85)).toBe(true)
    expect(sure("high", 0.84)).toBe(false)
  })

  test("a decision only the person can make always goes to the person", () => {
    const answer = Jev.inquiryVerdict("high", inquiry(0), { choice: "option_1", confidence: 0.99, human: 0.21 })
    expect(answer).toMatchObject({ answered: false })
    if (!answer.answered) expect(answer.detail).toContain("only the person can make")
    expect(Jev.inquiryVerdict("high", inquiry(0), { choice: "option_1", confidence: 0.99, human: 0.2 })).toEqual({
      answered: true,
      label: "New migration",
      confidence: 0.99,
    })
  })

  test("below high, Jev only confirms the recommended option", () => {
    expect(Jev.askEligible("balanced", inquiry())).toBe(false)
    expect(Jev.askEligible("balanced", inquiry(1))).toBe(true)
    expect(Jev.askEligible("high", inquiry())).toBe(true)
    expect(
      Jev.inquiryVerdict("balanced", inquiry(1), { choice: "option_1", confidence: 0.99, human: 0 }).answered,
    ).toBe(false)
    expect(Jev.inquiryVerdict("high", inquiry(1), { choice: "option_1", confidence: 0.99, human: 0 }).answered).toBe(
      true,
    )
  })

  test("an incomplete answer is a doubt", () => {
    for (const answers of [
      { choice: "option_4", confidence: 0.99, human: 0 },
      { choice: "New migration", confidence: 0.99, human: 0 },
      { choice: "option_1", confidence: 1.5, human: 0 },
      { choice: "option_1", human: 0 },
      { choice: "option_1", confidence: 0.99 },
    ])
      expect(Jev.inquiryVerdict("high", inquiry(), answers)).toEqual({
        answered: false,
        detail: "Jev sent an incomplete answer",
      })
  })

  test("the tool's text says the answer, or has the agent decide as an assumption", () => {
    expect(BoardOrchestratorTools.askText({ answered: true, label: "New migration", confidence: 0.934 })).toBe(
      "Jev answered: New migration (93%)",
    )
    expect(BoardOrchestratorTools.askText({ answered: false, detail: "not confident enough" })).toBe(
      "Jev is not sure (not confident enough). Nobody else answers during a board run: decide yourself with the option you recommend and record it as an assumption.",
    )
  })
})

describe("Jev enabled", () => {
  const kv = (value: unknown) => ({ get: () => Effect.succeed(value) }) as unknown as KV.Interface
  const credentials = (key?: string) =>
    ({
      list: () => Effect.succeed(key ? [{ value: { type: "key", key } }] : []),
    }) as unknown as Credential.Interface
  const enabled = (settings: unknown, key?: string) => Effect.runSync(Jev.enabledKey(kv(settings), credentials(key)))

  test("needs a saved key and an autonomy other than off", () => {
    expect(enabled({ autonomy: "balanced" }, "k")).toBe("k")
    expect(enabled({ autonomy: "off" }, "k")).toBeUndefined()
    expect(enabled(undefined, "k")).toBeUndefined()
    expect(enabled({ autonomy: "high" })).toBeUndefined()
  })
})
