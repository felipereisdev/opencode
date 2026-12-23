import { expect } from "bun:test"
import path from "node:path"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const options = {
  app: { version: "test" },
  config: { project: false },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

function startFakeGitLab(validTokens: Readonly<Record<string, string>>) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          const parsed = new URL(req.url)
          const token = req.headers.get("private-token")
          const username = token ? validTokens[token] : undefined
          if (!username) return Response.json({ message: "401 Unauthorized" }, { status: 401 })
          if (req.method === "GET" && parsed.pathname === "/api/v4/user") {
            return Response.json({ id: 1, username })
          }
          return Response.json({ message: "Not Found" }, { status: 404 })
        },
      })
      return { server, url: `http://127.0.0.1:${server.port}` }
    }),
    ({ server }) => Effect.sync(() => server.stop(true)),
  ).pipe(Effect.map(({ url }) => url))
}

it.live("manages board GitLab connections over HTTP without ever leaking tokens", () =>
  Effect.gen(function* () {
    const token1 = "glpat-HttpApiSecretToken0001"
    const token2 = "glpat-HttpApiSecretToken0002"
    const badToken = "glpat-HttpApiRefusedToken0003"
    const gitlabUrl = yield* startFakeGitLab({ [token1]: "alice", [token2]: "bob" })

    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    const closedPort = closed.port!
    closed.stop(true)

    const dir = (yield* tmpdirScoped("opencode-server-gitlab-")).path
    const handler = yield* ServerFetch.make({
      ...options,
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: dir, project: false },
    })

    const secrets = [token1, token2, badToken]
    const send = (endpoint: string, init?: RequestInit) =>
      Effect.promise(async () => {
        const res = await handler(
          new Request(`http://opencode.local${endpoint}`, {
            ...init,
            headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
          }),
        )
        const text = await res.text()
        const headerDump = JSON.stringify(Object.fromEntries(res.headers.entries()))
        for (const secret of secrets) {
          expect(text).not.toContain(secret)
          expect(headerDump).not.toContain(secret)
        }
        return { status: res.status, text, json: text ? JSON.parse(text) : undefined }
      })

    // Initially empty
    const empty = yield* send("/api/experimental/board/gitlab")
    expect(empty.status).toBe(200)
    expect(empty.json).toEqual({ data: [] })

    // Create succeeds
    const created = yield* send("/api/experimental/board/gitlab", {
      method: "POST",
      body: JSON.stringify({ name: "Company GitLab", url: `${gitlabUrl}/`, token: token1 }),
    })
    expect(created.status).toBe(200)
    expect(created.json.data).toMatchObject({
      name: "Company GitLab",
      url: gitlabUrl,
      username: "alice",
    })
    expect(created.json.data.id).toStartWith("glc_")
    expect(created.json.data.token).toBeUndefined()
    expect(created.json.data.credentialID).toBeUndefined()
    const id: string = created.json.data.id

    // Duplicate URL -> 400
    const dup = yield* send("/api/experimental/board/gitlab", {
      method: "POST",
      body: JSON.stringify({ name: "Dup", url: gitlabUrl, token: token1 }),
    })
    expect(dup.status).toBe(400)

    // Refused token -> 400
    const refused = yield* send("/api/experimental/board/gitlab", {
      method: "POST",
      body: JSON.stringify({ name: "Refused", url: `${gitlabUrl}/other`, token: badToken }),
    })
    expect(refused.status).toBe(400)

    // Unreachable host -> 400
    const unreachable = yield* send("/api/experimental/board/gitlab", {
      method: "POST",
      body: JSON.stringify({ name: "Offline", url: `http://127.0.0.1:${closedPort}`, token: token1 }),
    })
    expect(unreachable.status).toBe(400)

    // List returns only the saved connection
    const listed = yield* send("/api/experimental/board/gitlab")
    expect(listed.status).toBe(200)
    expect(listed.json.data).toHaveLength(1)
    expect(listed.json.data[0].id).toBe(id)

    // Update name and rotate token
    const updated = yield* send(`/api/experimental/board/gitlab/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed GitLab", token: token2 }),
    })
    expect(updated.status).toBe(200)
    expect(updated.json.data).toMatchObject({
      id,
      name: "Renamed GitLab",
      url: gitlabUrl,
      username: "bob",
    })

    // Unknown connectionID -> 404
    const missingUpdate = yield* send("/api/experimental/board/gitlab/glc_missing", {
      method: "PATCH",
      body: JSON.stringify({ name: "Nope" }),
    })
    expect(missingUpdate.status).toBe(404)
    expect(missingUpdate.json._tag).toBe("GitLabConnectionNotFoundError")

    const missingDelete = yield* send("/api/experimental/board/gitlab/glc_missing", {
      method: "DELETE",
    })
    expect(missingDelete.status).toBe(404)
    expect(missingDelete.json._tag).toBe("GitLabConnectionNotFoundError")

    // Delete succeeds -> 204
    const deleted = yield* send(`/api/experimental/board/gitlab/${id}`, {
      method: "DELETE",
    })
    expect(deleted.status).toBe(204)

    const afterDelete = yield* send("/api/experimental/board/gitlab")
    expect(afterDelete.status).toBe(200)
    expect(afterDelete.json).toEqual({ data: [] })
  }),
)
