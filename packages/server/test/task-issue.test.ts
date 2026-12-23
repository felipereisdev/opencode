import { expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { initGit } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("tells a project without a repository apart from other import errors", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-server-issue-")).path
    const project = path.join(dir, "app")
    yield* Effect.promise(async () => {
      await initGit(project)
      await fs.appendFile(path.join(project, ".git", "config"), `[remote "origin"]\n\turl = https://git.example/a/b.git\n`)
      await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({ experimental: { task_import: true } }))
    })
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      models: { fetch: false },
      fs: { filewatcher: false },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: dir, project: true },
    })
    const send = (endpoint: string, init?: RequestInit) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local/api/experimental/board/issue${endpoint}`, {
            ...init,
            headers: { "content-type": "application/json" },
          }),
        )
        return { status: response.status, body: await response.json() }
      })

    const listed = yield* send(`?directory=${encodeURIComponent(project)}&assigned=true&page=1`)
    expect(listed.status).toBe(409)
    expect(listed.body._tag).toBe("TaskRepositoryError")
    expect(listed.body.message).toContain("git.example")

    const imported = yield* send("/import", { method: "POST", body: JSON.stringify({ directory: project, number: 1 }) })
    expect(imported.status).toBe(409)
    expect(imported.body._tag).toBe("TaskRepositoryError")
  }),
)
