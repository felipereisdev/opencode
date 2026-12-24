import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Context, Effect, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { VcsGitPlugin } from "@opencode/core/plugin/vcs/git"
import { ModelsDev } from "../src/models-dev.js"
import { RegisteredProject } from "@opencode/core/registered-project"
import { RegisteredProjectInstructions } from "@opencode/core/registered-project/instructions"
import { ProjectWorkspace } from "@opencode/core/registered-project/workspace"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Snapshot } from "@opencode/core/snapshot"
import { SessionSchema } from "@opencode/core/session/schema"
import { Task } from "@opencode/core/task"
import { Tool } from "@opencode/core/tool"
import { RepositoryTool } from "@opencode/core/tool/plugin/repository"
import { Vcs } from "@opencode/core/vcs"
import { Worktree } from "@opencode/core/worktree"
import { AppProcess } from "@opencode/util/process"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { git, initGit, read } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { readInitial } from "./lib/instructions"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { host } from "./plugin/host"

const database = (root: string) => Database.node.replace(Database.configured({ path: path.join(root, "test.db") }))

/** A project "Shop" of two repositories with one committed file each, and the services of a Location of it. */
const setup = Effect.gen(function* () {
  const tmp = yield* tmpdirScoped("opencode-project-workspace-")
  const root = yield* Effect.promise(() => fs.realpath(tmp.path))
  const code = path.join(root, "code")
  yield* Effect.promise(async () => {
    for (const name of ["api", "web"]) {
      const directory = path.join(code, name)
      await fs.mkdir(directory, { recursive: true })
      await initGit(directory, "-b", "main")
      await fs.writeFile(path.join(directory, "file.txt"), `${name} one\n`)
      await git(directory, "add", ".")
      await git(directory, "commit", "-m", name)
    }
  })
  const data = path.join(root, "data")
  const global = Global.node.replace(Global.layerWith({ data, config: path.join(root, "config"), home: root }))
  const registry = yield* Effect.map(
    Layer.build(AppNodeBuilder.build(RegisteredProject.node, [global, database(root)])),
    (context) => Context.get(context, RegisteredProject.Service),
  )
  const project = yield* registry.create({
    name: "Shop",
    repositories: ["api", "web"].map((name) => ({ directory: path.join(code, name) })),
  })
  const at = (directory: string) =>
    AppNodeBuilder.build(
      LayerNode.group([
        AppProcess.node,
        Environment.node,
        FSUtil.node,
        Location.node,
        ProjectWorkspace.node,
        RegisteredProjectInstructions.node,
        Snapshot.node,
        Tool.node,
        Task.node,
        Vcs.node,
        Worktree.node,
      ]),
      [
        ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
        // Only a board task's folder asks the board for its worktrees.
        Task.node.mock({ orchestration: {} as Task.Orchestration }),
        Location.node.replace(Location.boundNode(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
        global,
        database(root),
      ],
    )
  return { code, data, project, registry, at }
})

const write = (file: string, content: string) => Effect.promise(() => fs.writeFile(file, content))
const file = (name: string) => RelativePath.make(name)
const capture = Effect.gen(function* () {
  const taken = yield* (yield* Snapshot.Service).capture()
  if (!taken) throw new Error("no snapshot")
  return taken
})
const diffAll = Effect.gen(function* () {
  const vcs = yield* Vcs.Service
  const context = host()
  yield* VcsGitPlugin.Plugin.effect({ ...context, vcs: { ...context.vcs, transform: vcs.transform } })
  return {
    own: (yield* vcs.diff("working")).map((entry) => entry.file),
    all: (yield* vcs.diffAll("working")).map((entry) => entry.file),
  }
})

describe("a Session in one repository of a project", () => {
  it.live("snapshots, reviews and undoes changes in every repository", () =>
    Effect.gen(function* () {
      const { code, at } = yield* setup
      yield* Effect.gen(function* () {
        const snapshot = yield* Snapshot.Service
        const before = yield* capture
        yield* write(path.join(code, "api", "file.txt"), "api two\n")
        yield* write(path.join(code, "web", "file.txt"), "web two\n")
        yield* write(path.join(code, "web", "new.txt"), "new\n")
        const after = yield* capture

        const changed = [file("file.txt"), file("../web/file.txt"), file("../web/new.txt")]
        expect(yield* snapshot.files({ from: before, to: after })).toEqual(changed)
        const diffs = yield* snapshot.diff({ from: before, to: after })
        expect(diffs.map((entry) => entry.file)).toEqual(changed)
        expect(diffs[1]?.patch).toContain("+web two")
        expect(
          (yield* snapshot.diff({ from: before, to: after, paths: [changed[1]!] })).map((entry) => entry.file),
        ).toEqual([changed[1]!])
        expect(yield* diffAll).toEqual({ own: ["file.txt"], all: ["file.txt", "../web/file.txt", "../web/new.txt"] })

        yield* snapshot.restore({ files: new Map(changed.map((name) => [name, before])) })
        expect(yield* read(path.join(code, "api", "file.txt"))).toBe("api one\n")
        expect(yield* read(path.join(code, "web", "file.txt"))).toBe("web one\n")
        expect(yield* Effect.promise(() => fs.readdir(path.join(code, "web")))).not.toContain("new.txt")
      }).pipe(Effect.provide(at(path.join(code, "api"))))
    }),
  )
})

describe("a Session in a project's folder", () => {
  it.live("holds no repository until one is checked out, and undoes to what it was then", () =>
    Effect.gen(function* () {
      const { code, data, project, registry, at } = yield* setup
      const folder = yield* registry.folder(project.id)
      expect(path.dirname(folder)).toBe(path.join(data, "worktree", "project", project.id))
      expect(yield* Effect.promise(() => fs.readdir(folder))).toEqual([])

      yield* Effect.gen(function* () {
        const location = yield* Location.Service
        // It counts as the project's, although it is no repository itself.
        expect(location.project.id).toBe(project.repositories[0]!.projectID)
        expect(location.vcs).toBeUndefined()

        const workspace = yield* ProjectWorkspace.Service
        const instructions = yield* RegisteredProjectInstructions.Service
        const said = (yield* readInitial(yield* instructions.load())).text
        expect(said).toContain("repository_checkout")
        expect(said).toContain(`<path>${path.join(code, "web")}</path>`)
        expect(yield* workspace.others()).toEqual([])

        // The turn starts before the agent knows which repository it changes.
        const snapshot = yield* Snapshot.Service
        const start = yield* capture
        const web = path.join(folder, "web")
        yield* registerToolPlugin(RepositoryTool.Plugin)
        const checkout = (input: { readonly repository: string; readonly branch?: string }, id: string) =>
          Effect.gen(function* () {
            return yield* executeTool(yield* Tool.Service, {
              sessionID: SessionSchema.ID.make("ses_folder"),
              ...toolIdentity,
              call: { type: "tool-call", id, name: RepositoryTool.name, input },
            })
          })
        // Asked twice at once, as parallel calls do, it still makes one worktree.
        const made = yield* Effect.all(
          [checkout({ repository: "web", branch: "new-page" }, "one"), checkout({ repository: "Web" }, "two")],
          { concurrency: 2 },
        )
        expect(made.map((result) => result.output)).toEqual([
          { directory: web, created: true },
          { directory: web, created: false },
        ])
        expect(yield* Effect.promise(() => fs.readdir(folder))).toEqual(["web"])
        const branches = (name: string) =>
          Effect.promise(() => $`git branch ${"--format=%(refname:short)"}`.cwd(path.join(code, name)).text())
        expect((yield* branches("web")).trim().split("\n")).toEqual(["main", "new-page"])
        expect((yield* branches("api")).trim()).toBe("main")
        yield* write(path.join(web, "file.txt"), "web two\n")
        const end = yield* capture

        expect(yield* workspace.others()).toEqual([AbsolutePath.make(web)])
        expect(yield* snapshot.files({ from: start, to: end })).toEqual([file("web/file.txt")])
        expect(yield* diffAll).toEqual({ own: [], all: ["web/file.txt"] })
        yield* snapshot.restore({ files: new Map([[file("web/file.txt"), start]]) })
        expect(yield* read(path.join(web, "file.txt"))).toBe("web one\n")
        // The registered checkouts were never touched.
        expect(yield* read(path.join(code, "web", "file.txt"))).toBe("web one\n")
      }).pipe(Effect.provide(at(folder)))
    }),
  )
})
