import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { RegisteredProject } from "@opencode/core/registered-project"
import { RegisteredProjectInstructions } from "@opencode/core/registered-project/instructions"
import { RegisteredProjectTable } from "@opencode/core/registered-project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"

const API = Project.ID.make("prj_api")
const repository = (name: string) => ({
  name,
  directory: `/code/${name}`,
  projectID: Project.ID.make(`prj_${name}`),
  base: "main",
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, RegisteredProject.node, RegisteredProjectInstructions.node]), [
    Database.node.replace(Database.configured({ path: ":memory:" })),
    Location.node.replace(
      Layer.succeed(
        Location.Service,
        Location.Service.of({
          ...location({ directory: AbsolutePath.make("/worktrees/api") }),
          project: {
            id: API,
            directory: AbsolutePath.make("/worktrees/api"),
            canonical: AbsolutePath.make("/code/api"),
          },
        }),
      ),
    ),
  ]),
)

const register = (name: string, repositories: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const id = RegisteredProject.ID.create()
    yield* db
      .insert(RegisteredProjectTable)
      .values({ id, name, description: `About ${name}`, repositories: repositories.map(repository), models: {} })
      .run()
      .pipe(Effect.orDie)
    return id
  })

describe("RegisteredProjectInstructions", () => {
  it.effect("lists every repository of the project the session's repository is in", () =>
    Effect.gen(function* () {
      yield* register("Shop", ["api", "web"])
      yield* register("Elsewhere", ["docs", "site"])
      const instructions = yield* RegisteredProjectInstructions.Service
      const text = (yield* readInitial(yield* instructions.load())).text
      expect(text).toContain("<name>Shop</name>")
      expect(text).toContain("<description>About Shop</description>")
      expect(text).toContain("<path>/code/web</path>")
      expect(text).not.toContain("Elsewhere")
      // The session's own repository is where it runs, a worktree here, and not the registered checkout.
      expect(text).toContain("<path>/worktrees/api</path>")
      expect(text).not.toContain("<path>/code/api</path>")
    }),
  )

  it.effect("says nothing for a project of one repository", () =>
    Effect.gen(function* () {
      yield* register("Api", ["api"])
      const instructions = yield* RegisteredProjectInstructions.Service
      expect((yield* readInitial(yield* instructions.load())).text).toBe("")
    }),
  )

  it.effect("tells a running session about a repository added and a project removed", () =>
    Effect.gen(function* () {
      const id = yield* register("Shop", ["api", "web"])
      const instructions = yield* RegisteredProjectInstructions.Service
      const registry = yield* RegisteredProject.Service
      const { db } = yield* Database.Service
      const initial = yield* readInitial(yield* instructions.load())

      yield* db
        .update(RegisteredProjectTable)
        .set({ repositories: ["api", "web", "infra"].map(repository) })
        .run()
        .pipe(Effect.orDie)
      const added = yield* readUpdate(yield* instructions.load(), initial)
      expect(added.text).toContain("<path>/code/infra</path>")

      yield* registry.remove(id)
      const removed = yield* readUpdate(yield* instructions.load(), added)
      expect(removed.text).toContain("no longer part of a project of several repositories")
    }),
  )
})
