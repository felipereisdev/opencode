import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("serves the project wiki: pages, search, edits with a base version and proposals", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-wiki-api-")).path
    yield* Effect.promise(() => fs.mkdir(path.join(dir, "global"), { recursive: true }))
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: path.join(dir, "global"), project: true, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const call = (method: string, route: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local/api/experimental/wiki${route}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        const text = await response.text()
        return { status: response.status, body: text ? JSON.parse(text) : undefined }
      })

    expect(yield* call("GET", "/settings")).toEqual({ status: 200, body: { data: { autoCurate: true } } })
    expect((yield* call("PATCH", "/settings", { autoCurate: false })).body).toEqual({ data: { autoCurate: false } })

    const created = yield* call("POST", "/prj_1/page", {
      title: "Ordem de locks",
      summary: "Board antes da task.",
      content: "# Locks\n\n## Deadlocks\n\nPegue o lock do board antes do lock da task.",
    })
    expect(created.status).toBe(200)
    expect(created.body.data).toMatchObject({ slug: "ordem-de-locks", version: 1, projectID: "prj_1" })

    const list = yield* call("GET", "/prj_1/page")
    expect(list.body.data).toHaveLength(1)
    expect(list.body.data[0].content).toBeUndefined()

    const search = yield* call("GET", "/prj_1/search?query=ORDEM%20deadlock&limit=3")
    expect(search.body.data).toMatchObject([{ slug: "ordem-de-locks", section: "Deadlocks" }])

    expect((yield* call("GET", "/prj_1/page/ordem-de-locks")).body.data.content).toContain("Pegue o lock")
    expect((yield* call("GET", "/prj_1/page/missing")).status).toBe(404)

    const updated = yield* call("PATCH", "/prj_1/page/ordem-de-locks", {
      summary: "Board, depois task.",
      baseVersion: 1,
    })
    expect(updated.body.data.version).toBe(2)
    const stale = yield* call("PATCH", "/prj_1/page/ordem-de-locks", { summary: "Outro.", baseVersion: 1 })
    expect(stale.status).toBe(400)
    expect(stale.body.message).toContain("changed")

    expect(yield* call("GET", "/prj_1/proposal")).toEqual({ status: 200, body: { data: [] } })
    expect((yield* call("DELETE", "/prj_1/page/ordem-de-locks")).status).toBe(204)
    expect((yield* call("GET", "/prj_1/page")).body.data).toEqual([])

    const deleted = yield* call("GET", "/prj_1/deleted")
    expect(deleted.body.data).toMatchObject([{ slug: "ordem-de-locks", version: 2 }])
    const restored = yield* call("POST", `/prj_1/version/${deleted.body.data[0].id}/restore`)
    expect(restored.body.data).toMatchObject({ slug: "ordem-de-locks", version: 3, summary: "Board, depois task." })
    const versions = yield* call("GET", "/prj_1/page/ordem-de-locks/version")
    expect(versions.body.data.map((item: { version: number }) => item.version)).toEqual([2, 1])
    expect((yield* call("POST", "/prj_1/version/wpv_missing/restore")).status).toBe(404)

    expect(yield* call("GET", "/prj_1/scan")).toEqual({ status: 200, body: { data: null } })
    const unknown = yield* call("POST", "/prj_1/scan")
    expect(unknown.status).toBe(400)
    expect(unknown.body.message).toContain("Project not found")
  }),
)

it.live("a registered project's wiki answers under the ID of any of its repositories", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-wiki-project-")).path
    const folders = ["global", "api", "web"].map((name) => path.join(dir, name))
    yield* Effect.promise(() => Promise.all(folders.map((folder) => fs.mkdir(folder, { recursive: true }))))
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: folders[0], project: true, claude: false },
      models: { fetch: false },
      fs: { filewatcher: false },
    })
    const call = (method: string, route: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local/api/experimental/${route}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return (await response.json()).data
      })

    const project = yield* call("POST", "registered-project", {
      name: "Shop",
      repositories: folders.slice(1).map((directory) => ({ directory })),
    })
    const [api, web] = project.repositories.map((entry: { projectID: string }) => entry.projectID)
    expect(api).not.toBe(web)
    const page = { title: "Deploy order", summary: "API first.", content: "The API goes before web." }
    expect(yield* call("POST", `wiki/${web}/page`, page)).toMatchObject({ projectID: project.id })
    for (const id of [api, web, project.id])
      expect(yield* call("GET", `wiki/${id}/page`)).toMatchObject([{ slug: "deploy-order", projectID: project.id }])
  }),
)
