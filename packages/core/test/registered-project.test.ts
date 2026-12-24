import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { FileWatch } from "../src/filesystem/file-watch.js"
import { Watcher } from "../src/filesystem/watcher.js"
import { ModelsDev } from "../src/models-dev.js"
import { RegisteredProject } from "../src/registered-project.js"
import { Task } from "../src/task.js"
import { Wiki } from "../src/wiki.js"
import { git, initGit } from "./fixture/git.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { it } from "./lib/effect.js"

const layer = AppNodeBuilder.build(LayerNode.group([Task.node, RegisteredProject.node, Wiki.node]), [
  Database.node.replace(Database.configured({ path: ":memory:" })),
  ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  FileWatch.node.replace(FileWatch.configured({ enabled: false })),
])

const repositoryAt = (root: string, name: string, ...branches: ReadonlyArray<string>) =>
  Effect.promise(async () => {
    const directory = path.join(root, name)
    await fs.mkdir(directory, { recursive: true })
    await initGit(directory)
    // Two repositories with the same first commit would be one project.
    await git(directory, "commit", "--allow-empty", "-m", name)
    await git(directory, "remote", "add", "origin", `https://example.test/${name}.git`)
    for (const branch of branches) await git(directory, "branch", branch)
    return fs.realpath(directory)
  })

it.live("registers repositories with their base branch and refuses what does not fit", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const api = yield* repositoryAt(tmp.path, "api", "develop", "opencode/some-task")
    const web = yield* repositoryAt(tmp.path, "web")
    yield* Effect.gen(function* () {
      const registry = yield* RegisteredProject.Service
      const inspected = yield* registry.inspect(path.join(api))
      expect(inspected).toMatchObject({ directory: api, name: "api", git: true })
      expect(inspected.branches[0]).toBe(inspected.base!)
      expect(inspected.branches).toContain("develop")
      expect(inspected.branches).not.toContain("opencode/some-task")

      const project = yield* registry.create({ repositories: [{ directory: api, base: "develop" }] })
      expect(project).toMatchObject({ name: "api", repositories: [{ name: "api", directory: api, base: "develop" }] })

      const wrong = yield* registry
        .update(project.id, { repositories: [{ directory: api, base: "nope" }] })
        .pipe(Effect.flip)
      expect(wrong.message).toContain("no branch nope")
      const twice = yield* registry.create({ repositories: [{ directory: web }, { directory: web }] }).pipe(Effect.flip)
      expect(twice.message).toContain("added twice")
      const gone = yield* registry.inspect(path.join(tmp.path, "missing")).pipe(Effect.flip)
      expect(gone.message).toContain("Folder not found")

      // A repository nobody changed keeps its branch.
      const both = yield* registry.update(project.id, { repositories: [{ directory: api }, { directory: web }] })
      expect(both.repositories.map((entry) => entry.base)).toEqual(["develop", inspected.base])
      expect((yield* registry.list).map((entry) => entry.id)).toEqual([project.id])
    }).pipe(Effect.provide(layer))
  }),
)

it.live("tasks to do follow their project, and stay when it leaves the register", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const api = yield* repositoryAt(tmp.path, "api")
    const web = yield* repositoryAt(tmp.path, "web")
    yield* Effect.gen(function* () {
      const registry = yield* RegisteredProject.Service
      const tasks = yield* Task.Service
      const before = yield* tasks.create({ directory: api, title: "Before the register" })
      expect(before.project).toBeUndefined()

      const project = yield* registry.create({ name: "Shop", repositories: [{ directory: api }] })
      expect((yield* tasks.get(before.id)).project).toBe(project.id)

      yield* registry.update(project.id, { repositories: [{ directory: api }, { directory: web }] })
      expect((yield* tasks.get(before.id)).repositories.map((entry) => entry.name)).toEqual(["api", "web"])
      expect((yield* tasks.list({ project: project.id })).map((entry) => entry.id)).toEqual([before.id])

      const model = { providerID: "acme", id: "large" } as never
      yield* registry.update(project.id, { models: { planModel: model } })
      expect((yield* tasks.modelsFor(before.projectID)).planModel).toEqual(model)

      yield* registry.remove(project.id)
      const after = yield* tasks.get(before.id)
      expect(after.project).toBeUndefined()
      expect(after.repositories.length).toBe(2)
    }).pipe(Effect.provide(layer))
  }),
)

it.live("a project's wiki takes its repositories' pages, and its first repository keeps it afterwards", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const api = yield* repositoryAt(tmp.path, "api")
    const web = yield* repositoryAt(tmp.path, "web")
    yield* Effect.gen(function* () {
      const registry = yield* RegisteredProject.Service
      const wiki = yield* Wiki.Service
      const ids = {
        api: (yield* registry.inspect(api)).projectID,
        web: (yield* registry.inspect(web)).projectID,
      }
      const write = (id: string, title: string) =>
        wiki.create(Wiki.Owner.make(id), { title, summary: "S.", content: title })
      const slugs = (id: string) =>
        Effect.map(wiki.list(Wiki.Owner.make(id)), (pages) => pages.map((page) => page.slug))
      yield* write(ids.api, "Api locks")
      yield* write(ids.web, "Web cache")

      expect(yield* registry.wiki(ids.api)).toBe(Wiki.Owner.make(ids.api))
      const project = yield* registry.create({ name: "Shop", repositories: [{ directory: api }] })
      expect(yield* slugs(project.id)).toEqual(["api-locks"])
      yield* registry.update(project.id, { repositories: [{ directory: api }, { directory: web }] })
      expect(yield* slugs(project.id)).toEqual(["api-locks", "web-cache"])
      expect([yield* registry.wiki(ids.api), yield* registry.wiki(ids.web), yield* registry.wiki(project.id)]).toEqual(
        Array.from({ length: 3 }, () => Wiki.Owner.make(project.id)),
      )

      yield* registry.remove(project.id)
      expect(yield* slugs(ids.api)).toEqual(["api-locks", "web-cache"])
      const again = yield* registry.create({ name: "Shop", repositories: [{ directory: web }, { directory: api }] })
      expect(yield* slugs(again.id)).toEqual(["api-locks", "web-cache"])
    }).pipe(Effect.provide(layer))
  }),
)
