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

function startFakeGitHub(validTokens: Readonly<Record<string, string>>) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          const parsed = new URL(req.url)
          const auth = req.headers.get("authorization")
          const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : undefined
          const login = token ? validTokens[token] : undefined
          if (!login) return Response.json({ message: "Bad credentials" }, { status: 401 })
          if (req.method === "GET" && parsed.pathname === "/api/v3/user") {
            return Response.json({ id: 1, login })
          }
          return Response.json({ message: "Not Found" }, { status: 404 })
        },
      })
      return { server, url: `http://127.0.0.1:${server.port}` }
    }),
    ({ server }) => Effect.sync(() => server.stop(true)),
  ).pipe(Effect.map(({ url }) => url))
}

it.live("manages board GitHub and GitLab connections over HTTP without ever leaking tokens", () =>
  Effect.gen(function* () {
    const glToken1 = "glpat-HttpApiSecretToken0001"
    const glToken2 = "glpat-HttpApiSecretToken0002"
    const ghToken1 = "ghp_HttpApiGitHubSecret0003"
    const badToken = "glpat-HttpApiRefusedToken0004"
    const gitlabUrl = yield* startFakeGitLab({ [glToken1]: "alice", [glToken2]: "bob" })
    const githubUrl = yield* startFakeGitHub({ [ghToken1]: "octocat" })

    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    const closedPort = closed.port!
    closed.stop(true)

    const dir = (yield* tmpdirScoped("opencode-server-git-host-")).path
    const handler = yield* ServerFetch.make({
      ...options,
      database: { path: path.join(dir, "opencode.db") },
      config: { directory: dir, project: false },
    })

    const secrets = [glToken1, glToken2, ghToken1, badToken]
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
    const empty = yield* send("/api/experimental/board/git-host")
    expect(empty.status).toBe(200)
    expect(empty.json).toEqual({ data: [] })

    // Create GitLab connection succeeds
    const createdGl = yield* send("/api/experimental/board/git-host", {
      method: "POST",
      body: JSON.stringify({ provider: "gitlab", name: "Company GitLab", url: `${gitlabUrl}/`, token: glToken1 }),
    })
    expect(createdGl.status).toBe(200)
    expect(createdGl.json.data).toMatchObject({
      provider: "gitlab",
      name: "Company GitLab",
      url: gitlabUrl,
      username: "alice",
    })
    expect(createdGl.json.data.id).toStartWith("ghc_")
    expect(createdGl.json.data.token).toBeUndefined()
    expect(createdGl.json.data.credentialID).toBeUndefined()
    const glId: string = createdGl.json.data.id

    // Create GitHub connection succeeds
    const createdGh = yield* send("/api/experimental/board/git-host", {
      method: "POST",
      body: JSON.stringify({ provider: "github", name: "Enterprise GitHub", url: `${githubUrl}/`, token: ghToken1 }),
    })
    expect(createdGh.status).toBe(200)
    expect(createdGh.json.data).toMatchObject({
      provider: "github",
      name: "Enterprise GitHub",
      url: githubUrl,
      username: "octocat",
    })
    expect(createdGh.json.data.id).toStartWith("ghc_")
    const ghId: string = createdGh.json.data.id

    // Duplicate URL -> 400
    const dup = yield* send("/api/experimental/board/git-host", {
      method: "POST",
      body: JSON.stringify({ provider: "gitlab", name: "Dup", url: gitlabUrl, token: glToken1 }),
    })
    expect(dup.status).toBe(400)

    // Refused token -> 400
    const refused = yield* send("/api/experimental/board/git-host", {
      method: "POST",
      body: JSON.stringify({ provider: "github", name: "Refused", url: `${githubUrl}/other`, token: badToken }),
    })
    expect(refused.status).toBe(400)

    // Unreachable host -> 400
    const unreachable = yield* send("/api/experimental/board/git-host", {
      method: "POST",
      body: JSON.stringify({ provider: "gitlab", name: "Offline", url: `http://127.0.0.1:${closedPort}`, token: glToken1 }),
    })
    expect(unreachable.status).toBe(400)

    // List returns both saved connections
    const listed = yield* send("/api/experimental/board/git-host")
    expect(listed.status).toBe(200)
    expect(listed.json.data.map((entry: { id: string }) => entry.id)).toEqual([glId, ghId])

    // Update name and rotate token
    const updated = yield* send(`/api/experimental/board/git-host/${glId}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed GitLab", token: glToken2 }),
    })
    expect(updated.status).toBe(200)
    expect(updated.json.data).toMatchObject({
      id: glId,
      provider: "gitlab",
      name: "Renamed GitLab",
      url: gitlabUrl,
      username: "bob",
    })

    // Unknown connectionID -> 404
    const missingUpdate = yield* send("/api/experimental/board/git-host/ghc_missing", {
      method: "PATCH",
      body: JSON.stringify({ name: "Nope" }),
    })
    expect(missingUpdate.status).toBe(404)
    expect(missingUpdate.json._tag).toBe("GitHostConnectionNotFoundError")

    const missingDelete = yield* send("/api/experimental/board/git-host/ghc_missing", {
      method: "DELETE",
    })
    expect(missingDelete.status).toBe(404)
    expect(missingDelete.json._tag).toBe("GitHostConnectionNotFoundError")

    // Delete succeeds -> 204
    expect((yield* send(`/api/experimental/board/git-host/${glId}`, { method: "DELETE" })).status).toBe(204)
    expect((yield* send(`/api/experimental/board/git-host/${ghId}`, { method: "DELETE" })).status).toBe(204)

    const afterDelete = yield* send("/api/experimental/board/git-host")
    expect(afterDelete.status).toBe(200)
    expect(afterDelete.json).toEqual({ data: [] })
  }),
)
