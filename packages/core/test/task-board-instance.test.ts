import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { Duration, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Location } from "@opencode/core/location"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { Tool } from "@opencode/core/tool"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Bus } from "../src/bus"
import { Database } from "../src/database/database"
import { tempGlobalLayer } from "./fixture/global"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const instances = Layer.effect(
  LocationServiceMap.Service,
  Effect.gen(function* () {
    const map = yield* makeLocationServiceMap(
      (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
      { idleTimeToLive: Duration.infinity },
    )
    const bindings: LayerNode.Replacements = [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
      Instance.node.replace(
        Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
      ),
    ]
    return map
  }),
)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    LocationServiceMap.node.replace(instances),
  ]),
)

describe("board run, in a booted instance", () => {
  it.live("registers the board agents and the orchestrator's tools through the built-in plugins", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const locations = yield* LocationServiceMap.Service
          const directory = path.join(dir.path, "repo")
          yield* Effect.promise(() => fs.mkdir(directory))
          const ref = Location.Ref.make({ directory: AbsolutePath.make(directory) })
          const seen = yield* Effect.gen(function* () {
            yield* (yield* Plugin.Service).awaitActivation
            const agents = yield* Agent.Service
            const resolved = Object.fromEntries(
              yield* Effect.forEach(
                ["board-orchestrator", "board-direct", "board-planner", "board-implementer", "board-reviewer", "board-qa"],
                (id) => Effect.map(agents.resolve(id), (agent) => [id, agent] as const),
              ),
            )
            const tools = (yield* (yield* Tool.Service).list()).map((tool) => tool.id)
            return { resolved, tools }
          }).pipe(Effect.scoped, Effect.provide(locations.get(ref)))

          expect(seen.resolved["board-orchestrator"]?.mode).toBe("primary")
          expect(seen.resolved["board-direct"]?.mode).toBe("primary")
          for (const id of ["board-planner", "board-implementer", "board-reviewer", "board-qa"])
            expect(seen.resolved[id]?.mode).toBe("subagent")
          const reviewer = seen.resolved["board-reviewer"]
          expect(Permission.evaluate("edit", path.join(directory, "a.ts"), reviewer?.permissions ?? []).effect).toBe(
            "deny",
          )
          for (const name of [
            "task_plan_submit",
            "task_stage",
            "task_subtask_update",
            "task_subtask_commit",
            "task_finish",
            "task_fail",
            "jev_ask",
            "subagent",
            "board_task_get",
          ])
            expect(seen.tools).toContain(name)
        }),
      ),
    ),
  )
})
