import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { Effect } from "effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

it.live("creates, reads, updates, clears, and validates task kind over HTTP", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-task-api-")).path
    const repo = path.join(dir, "repo")
    yield* Effect.promise(() => fs.mkdir(path.join(dir, "global"), { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
    yield* Effect.promise(() => initRepo(repo))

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
          new Request(`http://opencode.local/api/experimental/task${route}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        const text = await response.text()
        return { status: response.status, body: text ? JSON.parse(text) : undefined }
      })

    // Create with each valid kind and without kind.
    const plain = yield* call("POST", "", { directory: repo, title: "Plain task" })
    expect(plain.status).toBe(200)
    expect(plain.body.data.kind).toBeUndefined()
    expect(Object.hasOwn(plain.body.data, "kind")).toBe(false)

    const feature = yield* call("POST", "", { directory: repo, title: "Feature task", kind: "feature" })
    expect(feature.status).toBe(200)
    expect(feature.body.data.kind).toBe("feature")

    const improvement = yield* call("POST", "", { directory: repo, title: "Improvement task", kind: "improvement" })
    expect(improvement.status).toBe(200)
    expect(improvement.body.data.kind).toBe("improvement")

    const bug = yield* call("POST", "", { directory: repo, title: "Bug task", kind: "bug" })
    expect(bug.status).toBe(200)
    expect(bug.body.data.kind).toBe("bug")

    // GET list and GET item return kind when set and omit when absent.
    const listed = yield* call("GET", `?directory=${encodeURIComponent(repo)}`)
    expect(listed.status).toBe(200)
    expect(
      listed.body.data.map((item: { title: string; kind?: string }) => ({ title: item.title, kind: item.kind })),
    ).toEqual([
      { title: "Plain task", kind: undefined },
      { title: "Feature task", kind: "feature" },
      { title: "Improvement task", kind: "improvement" },
      { title: "Bug task", kind: "bug" },
    ])

    const fetched = yield* call("GET", `/${feature.body.data.id}`)
    expect(fetched.status).toBe(200)
    expect(fetched.body.data.kind).toBe("feature")

    const fetchedPlain = yield* call("GET", `/${plain.body.data.id}`)
    expect(fetchedPlain.status).toBe(200)
    expect(Object.hasOwn(fetchedPlain.body.data, "kind")).toBe(false)

    // PATCH omits kind -> unchanged; sets kind -> updated; null -> cleared.
    const unchanged = yield* call("PATCH", `/${feature.body.data.id}`, { title: "Updated title" })
    expect(unchanged.status).toBe(200)
    expect(unchanged.body.data.kind).toBe("feature")

    const changed = yield* call("PATCH", `/${feature.body.data.id}`, { kind: "bug" })
    expect(changed.status).toBe(200)
    expect(changed.body.data.kind).toBe("bug")

    const cleared = yield* call("PATCH", `/${feature.body.data.id}`, { kind: null })
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.kind).toBeUndefined()
    expect(Object.hasOwn(cleared.body.data, "kind")).toBe(false)

    // Unknown kind values are refused with 400 on both create and update.
    const badCreate = yield* call("POST", "", { directory: repo, title: "Bad", kind: "chore" })
    expect(badCreate.status).toBe(400)

    const nullCreate = yield* call("POST", "", { directory: repo, title: "Null", kind: null })
    expect(nullCreate.status).toBe(400)

    const badUpdate = yield* call("PATCH", `/${feature.body.data.id}`, { kind: "epic" })
    expect(badUpdate.status).toBe(400)
  }),
)

it.live(
  "GET /api/experimental/task and GET /api/experimental/task/:id include usage when present and omit it when absent",
  () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped("opencode-task-api-")).path
      const repo = path.join(dir, "repo")
      const globalDir = path.join(dir, "global")
      const dbPath = path.join(dir, "opencode.db")
      yield* Effect.promise(() => Promise.all([initRepo(repo), fs.mkdir(globalDir, { recursive: true })]))

      const handler = yield* ServerFetch.make({
        app: { version: "test" },
        database: { path: dbPath },
        config: { directory: globalDir, project: true, claude: false },
        models: { fetch: false },
        fs: { filewatcher: false },
      })

      const call = (method: string, route: string, body?: unknown) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request(`http://opencode.local${route}`, {
              method,
              headers: body === undefined ? {} : { "content-type": "application/json" },
              body: body === undefined ? undefined : JSON.stringify(body),
            }),
          )
          const text = await response.text()
          return { status: response.status, body: text ? JSON.parse(text) : undefined }
        })

      const untouched = yield* call("POST", "/api/experimental/task", {
        directory: repo,
        title: "Untouched task",
      })
      expect(untouched.status).toBe(200)
      expect(Object.hasOwn(untouched.body.data, "usage")).toBe(false)

      const active = yield* call("POST", "/api/experimental/task", {
        directory: repo,
        title: "Active task",
      })
      expect(active.status).toBe(200)
      const activeID: string = active.body.data.id

      const parent = yield* call("POST", "/api/session", {
        title: "Task root",
        location: { directory: repo },
        metadata: { task: activeID },
      })
      expect(parent.status).toBe(200)
      const parentID: string = parent.body.data.id

      const child = yield* call("POST", "/api/session", {
        parentID,
        title: "Task subagent",
      })
      expect(child.status).toBe(200)
      const childID: string = child.body.data.id

      const sqlite = new Database(dbPath)
      sqlite.query("UPDATE task SET session_id = ? WHERE id = ?").run(parentID, activeID)
      sqlite
        .query(
          "UPDATE session_v2 SET cost = ?, tokens_input = ?, tokens_output = ?, tokens_reasoning = ?, tokens_cache_read = ?, tokens_cache_write = ? WHERE id = ?",
        )
        .run(0.4, 100, 50, 10, 200, 20, parentID)
      sqlite
        .query(
          "UPDATE session_v2 SET cost = ?, tokens_input = ?, tokens_output = ?, tokens_reasoning = ?, tokens_cache_read = ?, tokens_cache_write = ? WHERE id = ?",
        )
        .run(0.85, 300, 150, 40, 500, 30, childID)
      sqlite.close()

      const expectedUsage = {
        cost: 1.25,
        tokens: { input: 400, output: 200, reasoning: 50, cache: { read: 700, write: 50 } },
      }

      const gotUntouched = yield* call("GET", `/api/experimental/task/${untouched.body.data.id}`)
      expect(gotUntouched.status).toBe(200)
      expect(Object.hasOwn(gotUntouched.body.data, "usage")).toBe(false)

      const gotActive = yield* call("GET", `/api/experimental/task/${activeID}`)
      expect(gotActive.status).toBe(200)
      expect(gotActive.body.data.usage).toEqual(expectedUsage)

      const listed = yield* call("GET", `/api/experimental/task?directory=${encodeURIComponent(repo)}`)
      expect(listed.status).toBe(200)
      const byID = new Map<string, Record<string, unknown>>(
        listed.body.data.map((item: { id: string } & Record<string, unknown>) => [item.id, item]),
      )
      expect(Object.hasOwn(byID.get(untouched.body.data.id)!, "usage")).toBe(false)
      expect(byID.get(activeID)?.usage).toEqual(expectedUsage)
    }).pipe(Effect.scoped),
)
