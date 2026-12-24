import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { FileWatch } from "../src/filesystem/file-watch.js"
import { Watcher } from "../src/filesystem/watcher.js"
import { Flag } from "../src/flag.js"
import { ModelsDev } from "../src/models-dev.js"
import { RegisteredProject } from "../src/registered-project.js"
import { Session } from "../src/session.js"
import { Wiki } from "../src/wiki.js"
import { WikiScan } from "../src/wiki/scan.js"
import { git, initRepo } from "./fixture/git.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { it } from "./lib/effect.js"

const layer = AppNodeBuilder.build(LayerNode.group([RegisteredProject.node, Session.node, WikiScan.node]), [
  Database.node.replace(Database.configured({ path: ":memory:" })),
  ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  FileWatch.node.replace(FileWatch.configured({ enabled: false })),
])

it.live("scans a project from its first repository, reading only the other ones besides", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped()
    const root = yield* Effect.promise(() => fs.realpath(tmp.path))
    const [api, web] = [path.join(root, "api"), path.join(root, "web")]
    // Two repositories with the same first commit would be one project.
    yield* Effect.promise(() =>
      Promise.all(
        [api, web].map(async (directory) => {
          await initRepo(directory)
          await git(directory, "commit", "--amend", "--allow-empty", "-m", path.basename(directory))
        }),
      ),
    )
    yield* Effect.gen(function* () {
      const registry = yield* RegisteredProject.Service
      const sessions = yield* Session.Service
      const scans = yield* WikiScan.Service
      const project = yield* registry.create({ name: "Shop", repositories: [{ directory: api }, { directory: web }] })
      const scan = yield* scans.start(Wiki.Owner.make(project.id))
      const session = yield* sessions.get(scan.sessionID)
      expect(session.title).toBe("Wiki scan: Shop")
      expect(String(session.location.directory)).toBe(api)
      expect(session.metadata).toMatchObject({ purpose: "wiki-scan", wiki: project.id })
      expect(session.permissions).toEqual([
        { action: "external_directory", resource: path.join(web, "*"), effect: "allow" },
      ])
    }).pipe(Effect.provide(layer), Effect.provideService(Flag.Overrides, "wiki_proactive"))
  }),
)
