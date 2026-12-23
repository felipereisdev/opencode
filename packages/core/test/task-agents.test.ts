import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Flag } from "@opencode/core/flag"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { BoardAgentsPlugin } from "@opencode/core/plugin/board"
import { AbsolutePath } from "@opencode/core/schema"
import * as Prompts from "@opencode/core/task/prompts"
import { BoardOrchestratorTools } from "@opencode/core/tool/plugin/board-orchestrator"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { WikiAgent } from "@opencode/core/wiki/agent"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { agentHost, host } from "./plugin/host"

const testLocation = location({ directory: AbsolutePath.make("/project") })

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Agent.node, Bus.node, Location.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(testLocation))),
  ]) as unknown as Layer.Layer<unknown, never>,
)

const ROLES = ["board-planner", "board-implementer", "board-reviewer", "board-qa"] as const

const withFlags = (overrides: string) =>
  Effect.gen(function* () {
    const agents = yield* Agent.Service
    yield* BoardAgentsPlugin.Plugin.effect(host({ agent: agentHost(agents) })).pipe(
      Effect.provide(Flag.testLayer([], { overrides })),
    )
    return agents
  })
const board = withFlags("-wiki_proactive")

const effect = (agent: Agent.Info | undefined, action: string, resource = "*") =>
  Permission.evaluate(action, resource, agent?.permissions ?? []).effect

describe("board agents", () => {
  it.effect("registers the orchestrator as a hidden primary agent that edits nothing", () =>
    Effect.gen(function* () {
      const agents = yield* board
      const orchestrator = yield* agents.resolve("board-orchestrator")
      expect(orchestrator?.mode).toBe("primary")
      expect(orchestrator?.hidden).toBe(true)
      expect(orchestrator?.instructions).toBe(Prompts.ORCHESTRATOR)
      expect(effect(orchestrator, "edit", "/project/src/a.ts")).toBe("deny")
      expect(effect(orchestrator, "shell", "git status --short")).toBe("allow")
      for (const role of ROLES) expect(effect(orchestrator, "subagent", role)).toBe("allow")
      expect(effect(orchestrator, "subagent", "explore")).toBe("allow")
      expect(effect(orchestrator, "subagent", "general")).toBe("deny")
      expect(effect(orchestrator, "question")).toBe("allow")
      expect(effect(orchestrator, "board_task_delete")).toBe("deny")
    }),
  )

  it.effect("registers the direct agent as a hidden primary agent that edits and skips the stage roles", () =>
    Effect.gen(function* () {
      const agents = yield* board
      const direct = yield* agents.resolve("board-direct")
      expect(direct?.mode).toBe("primary")
      expect(direct?.hidden).toBe(true)
      expect(direct?.instructions).toBe(Prompts.DIRECT)
      expect(effect(direct, "edit", "/project/src/a.ts")).toBe("allow")
      expect(effect(direct, "subagent", "explore")).toBe("allow")
      for (const role of ROLES) expect(effect(direct, "subagent", role)).toBe("deny")
      expect(effect(direct, "board_task_start")).toBe("deny")
    }),
  )

  it.effect("registers each role as a hidden subagent with its stage's instructions", () =>
    Effect.gen(function* () {
      const agents = yield* board
      const instructions = {
        "board-planner": Prompts.PLANNER,
        "board-implementer": Prompts.IMPLEMENTER,
        "board-reviewer": Prompts.REVIEWER,
        "board-qa": Prompts.QA,
      }
      for (const id of ROLES) {
        const role = yield* agents.resolve(id)
        expect(role?.mode).toBe("subagent")
        expect(role?.hidden).toBe(true)
        expect(role?.instructions).toBe(instructions[id])
        // A role never starts another board role.
        for (const other of ROLES) expect(effect(role, "subagent", other)).toBe("deny")
      }
    }),
  )

  it.effect("denies the reviewer's and the planner's edits, but lets them read and run checks", () =>
    Effect.gen(function* () {
      const agents = yield* board
      for (const id of ["board-reviewer", "board-planner"]) {
        const role = yield* agents.resolve(id)
        expect(effect(role, "edit", "/project/src/a.ts")).toBe("deny")
        expect(PermissionPolicy.isActionDenied(PermissionPolicy.fromRules(role?.permissions ?? []), "edit")).toBe(true)
        expect(effect(role, "read", "/project/src/a.ts")).toBe("allow")
        expect(effect(role, "shell", "bun test")).toBe("allow")
        expect(effect(role, "board_attachment_save")).toBe("deny")
      }
      for (const id of ["board-implementer", "board-qa"]) {
        const role = yield* agents.resolve(id)
        expect(effect(role, "edit", "/project/src/a.ts")).toBe("allow")
        expect(effect(role, "shell", "bun test")).toBe("allow")
      }
    }),
  )
})

describe("the wiki agent", () => {
  it.effect("reads and proposes, and changes nothing", () =>
    Effect.gen(function* () {
      const agents = yield* withFlags("wiki_proactive")
      const agent = yield* agents.resolve(WikiAgent.ID)
      expect(agent?.mode).toBe("primary")
      expect(agent?.hidden).toBe(true)
      for (const action of ["edit", "subagent", "board_task_create", "board_attachment_save"])
        expect(effect(agent, action)).toBe("deny")
      for (const action of ["read", "wiki_search", "wiki_propose"]) expect(effect(agent, action)).toBe("allow")
      expect(BoardOrchestratorTools.hidden(WikiAgent.ID, true)).toEqual([
        ...BoardOrchestratorTools.TOOLS,
        BoardOrchestratorTools.ASK,
        "question",
      ])
    }),
  )

  it.effect("scanning the person's own folder, has only the tools that read files and the wiki's", () =>
    Effect.gen(function* () {
      const agents = yield* withFlags("wiki_proactive")
      const agent = yield* agents.resolve(WikiAgent.SCAN_ID)
      expect(agent?.hidden).toBe(true)
      for (const action of ["shell", "edit", "subagent", "webfetch", "question", "external_directory", "board_task_create"])
        expect(effect(agent, action)).toBe("deny")
      for (const action of ["glob", "grep", "wiki_read", "wiki_propose"]) expect(effect(agent, action)).toBe("allow")
      for (const id of [WikiAgent.ID, WikiAgent.SCAN_ID]) {
        const reader = yield* agents.resolve(id)
        expect(effect(reader, "read", "/project/src/a.ts")).toBe("allow")
        // Asking would leave it waiting for a person who is not there.
        expect(effect(reader, "read", "/project/.env")).toBe("deny")
        expect(effect(reader, "read", "/project/.env.local")).toBe("deny")
        expect(effect(reader, "read", "/project/.env.example")).toBe("allow")
      }
      expect(BoardOrchestratorTools.hidden(WikiAgent.SCAN_ID, true)).toContain("question")
    }),
  )

  it.effect("while it runs after tasks, the other board agents report discoveries instead of proposing", () =>
    Effect.gen(function* () {
      const on = yield* withFlags("wiki_proactive")
      for (const id of ["board-orchestrator", "board-direct", ...ROLES]) {
        const agent = yield* on.resolve(id)
        expect(effect(agent, "wiki_propose")).toBe("deny")
        expect(effect(agent, "wiki_search")).toBe("allow")
        expect(agent?.instructions).toContain("## For the wiki")
        expect(agent?.instructions).not.toContain("`wiki_propose`")
      }
    }),
  )

  it.effect("without the flag, they still propose", () =>
    Effect.gen(function* () {
      const off = yield* board
      for (const id of ROLES) expect(effect(yield* off.resolve(id), "wiki_propose")).toBe("allow")
    }),
  )
})

describe("board orchestrator tools", () => {
  it.effect("forces a role's model on its subagent call, whatever the orchestrator passed", () =>
    Effect.sync(() => {
      const input = { agent: "board-reviewer", description: "S1 · review 1", prompt: "...", model: "openai/gpt-x" }
      expect(BoardOrchestratorTools.withRoleModel(input, "anthropic/claude-x#high")).toEqual({
        ...input,
        model: "anthropic/claude-x#high",
      })
      const { model: _, ...rest } = input
      expect(BoardOrchestratorTools.withRoleModel(input, undefined)).toEqual(rest)
      expect(BoardOrchestratorTools.modelString({ providerID: "anthropic", id: "claude-x", variant: "high" })).toBe(
        "anthropic/claude-x#high",
      )
      expect(BoardOrchestratorTools.modelString({ providerID: "anthropic", id: "claude-x" })).toBe("anthropic/claude-x")
    }),
  )

  it.effect(
    "offers the orchestrator's tools only to the orchestrator, jev_ask only to board agents while Jev is enabled, and the person's question to no board agent",
    () =>
      Effect.sync(() => {
        const { hidden, TOOLS, ASK } = BoardOrchestratorTools
        expect(hidden("board-orchestrator", true)).toEqual(["question"])
        expect(hidden("board-orchestrator", false)).toEqual([ASK, "question"])
        expect(hidden("board-reviewer", true)).toEqual([...TOOLS, "question"])
        expect(hidden("board-reviewer", false)).toEqual([...TOOLS, ASK, "question"])
        expect(hidden("board-direct", true)).toEqual([...TOOLS, "question"])
        expect(hidden("board-direct", false)).toEqual([...TOOLS, ASK, "question"])
        expect(hidden("build", true)).toEqual([...TOOLS, ASK])
      }),
  )
})
