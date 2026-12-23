import { expect } from "bun:test"
import { Effect } from "effect"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { WikiTools } from "@opencode/core/tool/plugin/wiki"
import { Wiki } from "@opencode/core/wiki"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { PluginTestLayer } from "./plugin/fixture"

const it = testEffect(PluginTestLayer)

it.effect("adds the wiki rule only once the project has a page, and serves the tools as plain text", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const wiki = yield* Wiki.Service
    yield* WikiTools.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
      Effect.provide(Flag.testLayer([], { overrides: "-wiki_proactive" })),
    )
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const model = Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") })
    const system = (tools: Record<string, { description: string; input: Record<string, never> }>) =>
      hooks
        .trigger("session", "context", {
          sessionID: session.id,
          agent: toolIdentity.agent,
          model,
          system: [],
          messages: [],
          tools,
          options: {},
        })
        .pipe(Effect.map((event) => event.system.map((part) => part.text)))
    const direct = { wiki_search: { description: "search", input: {} } }

    expect(yield* system(direct)).toEqual([])
    yield* wiki.create(session.projectID, {
      title: "Lock order",
      summary: "Board lock first.",
      content: "## Deadlocks\n\nTake the board lock before the task lock.",
    })
    const [rule] = yield* system(direct)
    expect(rule).toContain("run one `wiki_search`")
    expect(rule).not.toContain("Take the board lock")
    expect((yield* system({ execute: { description: "execute", input: {} } }))[0]).toContain("`tools.wiki.search`")
    expect(yield* system({ read: { description: "read", input: {} } })).toEqual([])

    const registry = yield* Tool.Service
    const run = (code: string) =>
      executeTool(registry, {
        sessionID: session.id,
        ...toolIdentity,
        call: { type: "tool-call", id: `call-${code.length}`, name: "execute", input: { code } },
      }).pipe(Effect.map((result) => (result.content?.[0]?.type === "text" ? result.content[0].text : "")))
    expect(JSON.parse(yield* run(`return await tools.wiki.search({ query: "deadlock" })`))).toMatchObject({
      hits: [{ slug: "lock-order", section: "Deadlocks" }],
    })
    const proposed = JSON.parse(
      yield* run(
        `return await tools.wiki.propose(${JSON.stringify({
          kind: "update",
          slug: "lock-order",
          content: "## Deadlocks\n\nBoard lock, then task lock.",
          baseVersion: 1,
          rationale: "A durable invariant.",
        })})`,
      ),
    )
    expect(proposed).toMatchObject({ status: "pending" })
    expect((yield* wiki.proposals(session.projectID))[0]!.sessionID).toBe(session.id)
  }),
)

it.effect("while the wiki agent keeps the wiki, an empty wiki still asks sessions to propose, but no board agent", () =>
  Effect.gen(function* () {
    const plugins = yield* Plugin.Service
    const hooks = yield* PluginHooks.Service
    const sessions = yield* Session.Service
    const location = yield* Location.Service
    const wiki = yield* Wiki.Service
    yield* WikiTools.Plugin.effect(yield* PluginHost.make(plugins, "test")).pipe(
      Effect.provide(Flag.testLayer([], { overrides: "wiki_proactive" })),
    )
    const session = yield* sessions.create({ location: Location.Ref.make({ directory: location.directory }) })
    const system = (agent: string) =>
      hooks
        .trigger("session", "context", {
          sessionID: session.id,
          agent: Agent.ID.make(agent),
          model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("alpha") }),
          system: [],
          messages: [],
          tools: { wiki_search: { description: "search", input: {} } },
          options: {},
        })
        .pipe(Effect.map((event) => event.system.map((part) => part.text).join("\n")))

    const empty = yield* system("build")
    expect(empty).toContain("`wiki_propose`")
    expect(empty).not.toContain("`wiki_search`")
    expect(yield* system("board-implementer")).toBe("")

    yield* wiki.create(session.projectID, { title: "Lock order", summary: "Board lock first.", content: "Text." })
    const implementer = yield* system("board-implementer")
    expect(implementer).toContain("`wiki_search`")
    expect(implementer).not.toContain("`wiki_propose`")
    expect(yield* system("board-wiki")).toBe("")
    expect(yield* system("board-wiki-scan")).toBe("")
  }),
)
