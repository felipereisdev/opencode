import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { eq } from "drizzle-orm"
import { Effect, Layer, Logger, Result } from "effect"
import { FetchHttpClient } from "effect/http"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { httpFetch } from "@opencode/util/effect/app-node-platform"
import { AppProcess } from "@opencode/util/process"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { Credential } from "../src/credential.js"
import { Database } from "../src/database/database.js"
import { FileWatch } from "../src/filesystem/file-watch.js"
import { Watcher } from "../src/filesystem/watcher.js"
import { GitHost } from "../src/git-host.js"
import { GitHub } from "../src/git-host/github.js"
import { isCertificateError } from "../src/git-host/http.js"
import { matchHostConnection, normalizeHostUrl, parseRemote, resolveSshHost } from "../src/git-host/remote.js"
import { KV } from "../src/kv.js"
import { ModelsDev } from "../src/models-dev.js"
import { Project } from "../src/project.js"
import { Task } from "../src/task.js"
import { Jev } from "../src/task/jev.js"
import { TaskTable } from "../src/task/sql.js"
import { withEnv } from "./fixture/env.js"
import { git, gitRemote } from "./fixture/git.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { it } from "./lib/effect.js"

interface RecordedRequest {
  readonly method: string
  readonly pathname: string
  readonly search: string
  readonly token: string | null
  readonly body: unknown
}

interface FakeGitLabOptions {
  readonly basePath?: string
  readonly validTokens: Readonly<Record<string, string>>
  readonly defaultBranch?: string
  readonly redirectTo?: string
  readonly mrStates?: Record<number, string>
  readonly statusOverride?: number
}

interface FakeGitLabServer {
  readonly url: string
  readonly origin: string
  readonly port: number
  readonly requests: Array<RecordedRequest>
  readonly createdMRs: Array<{
    readonly iid: number
    readonly projectPath: string
    readonly source_branch: string
    readonly target_branch: string
    readonly title: string
    readonly description: string
    readonly draft: boolean
    readonly web_url: string
    state: string
  }>
  readonly setMrState: (iid: number, state: string) => void
}

function startFakeGitLab(options: FakeGitLabOptions) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const prefix = options.basePath ? `/${options.basePath.replace(/^\/+|\/+$/g, "")}` : ""
      const requests: Array<RecordedRequest> = []
      const createdMRs: FakeGitLabServer["createdMRs"] = []
      let nextIid = 10

      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const parsed = new URL(req.url)
          const token = req.headers.get("private-token")
          const body =
            req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
              ? await req.json().catch(() => undefined)
              : undefined
          requests.push({
            method: req.method,
            pathname: parsed.pathname,
            search: parsed.search,
            token,
            body,
          })

          if (options.redirectTo) {
            return new Response(null, {
              status: 302,
              headers: { location: options.redirectTo },
            })
          }

          if (options.statusOverride) {
            return Response.json({ message: "forced error" }, { status: options.statusOverride })
          }

          const username = token ? options.validTokens[token] : undefined
          if (!username) return Response.json({ message: "401 Unauthorized" }, { status: 401 })

          if (!parsed.pathname.startsWith(`${prefix}/api/v4/`)) {
            return Response.json({ message: "Not Found" }, { status: 404 })
          }
          const apiPath = parsed.pathname.slice(`${prefix}/api/v4`.length)

          if (req.method === "GET" && apiPath === "/user") {
            return Response.json({ id: 1, username })
          }

          const mrListMatch = /^\/projects\/([^/]+)\/merge_requests$/.exec(apiPath)
          if (mrListMatch) {
            const projectPath = decodeURIComponent(mrListMatch[1]!)
            if (req.method === "GET") {
              const state = parsed.searchParams.get("state")
              const sourceBranch = parsed.searchParams.get("source_branch")
              const matching = createdMRs.filter(
                (mr) =>
                  mr.projectPath === projectPath &&
                  (!state || mr.state === state) &&
                  (!sourceBranch || mr.source_branch === sourceBranch),
              )
              return Response.json(matching)
            }
            if (req.method === "POST") {
              const payload = body as {
                source_branch: string
                target_branch: string
                title: string
                description?: string
              }
              const iid = nextIid++
              const web_url = `${parsed.origin}${prefix}/${projectPath}/-/merge_requests/${iid}`
              const draft = /^draft:\s*/i.test(payload.title)
              const mr = {
                iid,
                projectPath,
                source_branch: payload.source_branch,
                target_branch: payload.target_branch,
                title: payload.title,
                description: payload.description ?? "",
                draft,
                web_url,
                state: options.mrStates?.[iid] ?? "opened",
              }
              createdMRs.push(mr)
              return Response.json(mr, { status: 201 })
            }
          }

          const mrOneMatch = /^\/projects\/([^/]+)\/merge_requests\/(\d+)$/.exec(apiPath)
          if (mrOneMatch && req.method === "GET") {
            const projectPath = decodeURIComponent(mrOneMatch[1]!)
            const iid = Number(mrOneMatch[2])
            const found = createdMRs.find((mr) => mr.projectPath === projectPath && mr.iid === iid)
            if (!found) return Response.json({ message: "Not Found" }, { status: 404 })
            return Response.json(found)
          }

          const projectMatch = /^\/projects\/([^/]+)$/.exec(apiPath)
          if (projectMatch && req.method === "GET") {
            return Response.json({
              id: 42,
              path_with_namespace: decodeURIComponent(projectMatch[1]!),
              default_branch: options.defaultBranch ?? "main",
            })
          }

          return Response.json({ message: "Not Found" }, { status: 404 })
        },
      })

      const origin = `http://127.0.0.1:${server.port}`
      const api: FakeGitLabServer = {
        url: `${origin}${prefix}`,
        origin,
        port: server.port!,
        requests,
        createdMRs,
        setMrState: (iid, state) => {
          const found = createdMRs.find((mr) => mr.iid === iid)
          if (found) found.state = state
        },
      }
      return { server, api }
    }),
    ({ server }) => Effect.sync(() => server.stop(true)),
  ).pipe(Effect.map(({ api }) => api))
}

interface FakeGitHubOptions {
  readonly validTokens: Readonly<Record<string, string>>
  readonly defaultBranch?: string
  readonly redirectTo?: string
  readonly statusOverride?: number
  readonly jobLogs?: Readonly<Record<string, { readonly body: string; readonly redirect?: boolean }>>
}

interface FakeGitHubServer {
  readonly url: string
  readonly origin: string
  readonly port: number
  readonly requests: Array<RecordedRequest>
  readonly blobRequests: Array<{ readonly pathname: string; readonly authorization: string | null }>
  readonly createdPRs: Array<{
    readonly number: number
    readonly projectPath: string
    readonly head: string
    readonly base: string
    readonly title: string
    readonly body: string
    readonly draft: boolean
    readonly html_url: string
    state: "open" | "closed"
    merged: boolean
    merged_at: string | null
  }>
  readonly setMerged: (number: number, merged: boolean) => void
}

function startFakeGitHub(options: FakeGitHubOptions) {
  return Effect.acquireRelease(
    Effect.sync(() => {
      const requests: Array<RecordedRequest> = []
      const blobRequests: FakeGitHubServer["blobRequests"] = []
      const createdPRs: FakeGitHubServer["createdPRs"] = []
      let nextNumber = 20

      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const parsed = new URL(req.url)
          if (parsed.pathname.startsWith("/blob/")) {
            blobRequests.push({ pathname: parsed.pathname, authorization: req.headers.get("authorization") })
            const jobId = parsed.pathname.slice("/blob/".length)
            const entry = options.jobLogs?.[jobId]
            return entry ? new Response(entry.body, { status: 200 }) : new Response("Not Found", { status: 404 })
          }

          const auth = req.headers.get("authorization")
          const token = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null
          const body =
            req.method === "POST" || req.method === "PUT" || req.method === "PATCH"
              ? await req.json().catch(() => undefined)
              : undefined
          requests.push({
            method: req.method,
            pathname: parsed.pathname,
            search: parsed.search,
            token,
            body,
          })

          if (options.redirectTo) {
            return new Response(null, { status: 302, headers: { location: options.redirectTo } })
          }

          if (options.statusOverride) {
            return Response.json({ message: "forced error" }, { status: options.statusOverride })
          }

          const login = token ? options.validTokens[token] : undefined
          if (!login) return Response.json({ message: "Bad credentials" }, { status: 401 })

          if (!parsed.pathname.startsWith("/api/v3/")) {
            return Response.json({ message: "Not Found" }, { status: 404 })
          }
          const apiPath = parsed.pathname.slice("/api/v3".length)

          if (req.method === "GET" && apiPath === "/user") {
            return Response.json({ id: 1, login })
          }

          const pullsMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(apiPath)
          if (pullsMatch) {
            const owner = decodeURIComponent(pullsMatch[1]!)
            const repo = decodeURIComponent(pullsMatch[2]!)
            const projectPath = `${owner}/${repo}`
            if (req.method === "GET") {
              const state = parsed.searchParams.get("state")
              const head = parsed.searchParams.get("head")
              const base = parsed.searchParams.get("base")
              const matching = createdPRs
                .filter(
                  (pr) =>
                    pr.projectPath === projectPath &&
                    (!state || pr.state === state) &&
                    (!head || `${owner}:${pr.head}` === head) &&
                    (!base || pr.base === base),
                )
                .map((pr) => ({
                  ...pr,
                  head: { ref: pr.head, sha: "abc1234" },
                  base: { ref: pr.base, sha: "def5678" },
                }))
              return Response.json(matching)
            }
            if (req.method === "POST") {
              const payload = body as { title: string; body?: string; head: string; base: string; draft?: boolean }
              const number = nextNumber++
              const pr = {
                number,
                projectPath,
                head: payload.head,
                base: payload.base,
                title: payload.title,
                body: payload.body ?? "",
                draft: Boolean(payload.draft),
                html_url: `${parsed.origin}/${projectPath}/pull/${number}`,
                state: "open" as const,
                merged: false,
                merged_at: null,
              }
              createdPRs.push(pr)
              return Response.json(
                {
                  ...pr,
                  head: { ref: pr.head, sha: "abc1234" },
                  base: { ref: pr.base, sha: "def5678" },
                },
                { status: 201 },
              )
            }
          }

          const prOneMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(apiPath)
          if (prOneMatch && req.method === "GET") {
            const projectPath = `${decodeURIComponent(prOneMatch[1]!)}/${decodeURIComponent(prOneMatch[2]!)}`
            const number = Number(prOneMatch[3])
            const found = createdPRs.find((pr) => pr.projectPath === projectPath && pr.number === number)
            if (!found) return Response.json({ message: "Not Found" }, { status: 404 })
            return Response.json({
              ...found,
              head: { sha: "abc1234" },
              base: { ref: found.base },
            })
          }

          const jobLogMatch = /^\/repos\/([^/]+)\/([^/]+)\/actions\/jobs\/([^/]+)\/logs$/.exec(apiPath)
          if (jobLogMatch && req.method === "GET") {
            const jobId = decodeURIComponent(jobLogMatch[3]!)
            const entry = options.jobLogs?.[jobId]
            if (!entry) return Response.json({ message: "Not Found" }, { status: 404 })
            if (entry.redirect) {
              return new Response(null, { status: 302, headers: { location: `${parsed.origin}/blob/${jobId}` } })
            }
            return new Response(entry.body, { status: 200 })
          }

          const repoMatch = /^\/repos\/([^/]+)\/([^/]+)$/.exec(apiPath)
          if (repoMatch && req.method === "GET") {
            return Response.json({
              id: 7,
              default_branch: options.defaultBranch ?? "main",
            })
          }

          return Response.json({ message: "Not Found" }, { status: 404 })
        },
      })

      const origin = `http://127.0.0.1:${server.port}`
      const api: FakeGitHubServer = {
        url: origin,
        origin,
        port: server.port!,
        requests,
        blobRequests,
        createdPRs,
        setMerged: (number, merged) => {
          const found = createdPRs.find((pr) => pr.number === number)
          if (!found) return
          found.merged = merged
          found.state = merged ? "closed" : "open"
          found.merged_at = merged ? "2026-12-23T00:00:00Z" : null
        },
      }
      return { server, api }
    }),
    ({ server }) => Effect.sync(() => server.stop(true)),
  ).pipe(Effect.map(({ api }) => api))
}

function makeGitHostLayer(extra: LayerNode.Replacements = []) {
  return AppNodeBuilder.build(
    LayerNode.group([GitHost.node, Credential.node, KV.node, AppProcess.node]),
    [Database.node.replace(Database.configured({ path: ":memory:" })), ...extra],
  )
}

function makeTaskLayer(extra: LayerNode.Replacements = []) {
  return AppNodeBuilder.build(
    LayerNode.group([Task.node, GitHost.node, Project.node, Database.node, Credential.node, KV.node, AppProcess.node]),
    [
      Database.node.replace(Database.configured({ path: ":memory:" })),
      ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      FileWatch.node.replace(FileWatch.configured({ enabled: false })),
      ...extra,
    ],
  )
}

function pollUntil<A, E, R>(
  read: Effect.Effect<A, E, R>,
  done: (value: A) => boolean,
  timeoutMs = 10_000,
): Effect.Effect<A, E | Error, R> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs
    let last: A | undefined
    while (true) {
      const value = yield* read
      last = value
      if (done(value)) return value
      if (Date.now() >= deadline) {
        return yield* Effect.fail(new Error(`Timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`))
      }
      yield* Effect.sleep("20 millis")
    }
  })
}

describe("git-host remote parsing, normalization, and matching", () => {
  test("normalizeHostUrl normalizes valid addresses and rejects invalid ones", () => {
    const ok = (raw: string) => {
      const res = normalizeHostUrl(raw)
      if (Result.isFailure(res)) throw new Error(`Expected success for ${raw}: ${res.failure}`)
      return res.success
    }
    const bad = (raw: string) => {
      const res = normalizeHostUrl(raw)
      if (Result.isSuccess(res)) throw new Error(`Expected failure for ${raw}`)
      return res.failure
    }

    expect(ok("  gitlab.example.com  ")).toEqual({
      url: "https://gitlab.example.com",
      origin: "https://gitlab.example.com",
      host: "gitlab.example.com",
      port: "",
      basePath: "",
    })
    expect(ok("HTTPS://GitLab.Example.COM:443/gitlab///")).toEqual({
      url: "https://gitlab.example.com/gitlab",
      origin: "https://gitlab.example.com",
      host: "gitlab.example.com",
      port: "",
      basePath: "gitlab",
    })
    expect(ok("http://gitlab.local:80/")).toEqual({
      url: "http://gitlab.local",
      origin: "http://gitlab.local",
      host: "gitlab.local",
      port: "",
      basePath: "",
    })
    expect(ok("http://127.0.0.1:8080/sub/path/")).toEqual({
      url: "http://127.0.0.1:8080/sub/path",
      origin: "http://127.0.0.1:8080",
      host: "127.0.0.1",
      port: "8080",
      basePath: "sub/path",
    })

    expect(bad("")).toBeTruthy()
    expect(bad("ftp://gitlab.example.com")).toContain("http")
    expect(bad("ssh://gitlab.example.com")).toContain("http")
    expect(bad("javascript:alert(1)")).toBeTruthy()
    expect(bad("//gitlab.example.com")).toBeTruthy()

    const secret = "glpat-userinfo-never-echo-999"
    const userinfoErr = bad(`https://oauth2:${secret}@gitlab.example.com`)
    expect(userinfoErr).not.toContain(secret)
    expect(userinfoErr).not.toContain("oauth2")
    expect(bad("https://@gitlab.example.com")).toBeTruthy()
    expect(bad("https://gitlab.example.com?foo=bar")).toBeTruthy()
    expect(bad("https://gitlab.example.com#frag")).toBeTruthy()
  })

  test("GitHub.apiBaseUrl maps github.com to api.github.com and enterprise hosts to /api/v3", () => {
    expect(GitHub.apiBaseUrl("https://github.com")).toBe("https://api.github.com")
    expect(GitHub.apiBaseUrl("https://github.corp.example")).toBe("https://github.corp.example/api/v3")
    expect(GitHub.apiBaseUrl("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080/api/v3")
  })

  test("parseRemote handles every supported remote form and strips userinfo", () => {
    expect(parseRemote("git@gitlab.com:group/sub/project.git")).toEqual({
      protocol: "ssh",
      host: "gitlab.com",
      path: "group/sub/project",
    })
    expect(parseRemote("ssh://git@gitlab.example.br:2022/group/project.git")).toEqual({
      protocol: "ssh",
      host: "gitlab.example.br",
      path: "group/project",
    })
    expect(parseRemote("git+ssh://git@GITLAB.EXAMPLE.BR:2222/group/sub1/sub2/project.git/")).toEqual({
      protocol: "ssh",
      host: "gitlab.example.br",
      path: "group/sub1/sub2/project",
    })
    expect(parseRemote("https://GitLab.Example.COM:443/group/project.git")).toEqual({
      protocol: "https",
      host: "gitlab.example.com",
      path: "group/project",
    })
    expect(parseRemote("http://gitlab.example.com:8080/gitlab/group/sub/project.git")).toEqual({
      protocol: "http",
      host: "gitlab.example.com",
      port: "8080",
      path: "gitlab/group/sub/project",
    })
    expect(parseRemote("git://gitlab.example.com:9418/group/project.git")).toEqual({
      protocol: "git",
      host: "gitlab.example.com",
      path: "group/project",
    })

    const secret = "glpat-remote-secret-123456"
    const parsedWithCreds = parseRemote(`https://oauth2:${secret}@gitlab.example.com/group/project.git`)
    expect(parsedWithCreds).toEqual({
      protocol: "https",
      host: "gitlab.example.com",
      path: "group/project",
    })
    expect(JSON.stringify(parsedWithCreds)).not.toContain(secret)
    expect(JSON.stringify(parsedWithCreds)).not.toContain("oauth2")

    const scpWithCreds = parseRemote(`user:${secret}@GITLAB.EXAMPLE.COM:group/project.git`)
    expect(scpWithCreds).toEqual({
      protocol: "ssh",
      host: "gitlab.example.com",
      path: "group/project",
    })
    expect(JSON.stringify(scpWithCreds)).not.toContain(secret)

    expect(parseRemote("C:\\repo\\project")).toBeUndefined()
    expect(parseRemote("C:/repo/project")).toBeUndefined()
    expect(parseRemote("file:///tmp/repo.git")).toBeUndefined()
    expect(parseRemote("/local/path/repo.git")).toBeUndefined()
  })

  test("matchHostConnection matches root, port, subpath, nested subgroups, and SSH remotes", () => {
    const conn = (id: string, rawUrl: string) => {
      const normalized = normalizeHostUrl(rawUrl)
      if (Result.isFailure(normalized)) throw new Error(normalized.failure)
      return { id, ...normalized.success }
    }
    const connections = [
      conn("root", "https://gitlab.example.com"),
      conn("sub", "https://gitlab.example.com/gitlab"),
      conn("port", "http://gitlab.example.com:8080/gitlab"),
      conn("only-sub", "https://sub.example.br/gitlab"),
    ]

    expect(
      matchHostConnection(parseRemote("https://gitlab.example.com/gitlab/group/sub1/sub2/project.git")!, connections),
    ).toEqual({
      connection: connections[1],
      projectPath: "group/sub1/sub2/project",
    })

    expect(
      matchHostConnection(parseRemote("https://gitlab.example.com/other/project.git")!, connections),
    ).toEqual({
      connection: connections[0],
      projectPath: "other/project",
    })

    expect(
      matchHostConnection(parseRemote("http://gitlab.example.com:8080/gitlab/team/app.git")!, connections),
    ).toEqual({
      connection: connections[2],
      projectPath: "team/app",
    })

    expect(
      matchHostConnection(parseRemote("http://gitlab.example.com:9090/gitlab/team/app.git")!, connections),
    ).toBeUndefined()

    expect(
      matchHostConnection(parseRemote("ssh://git@sub.example.br:2022/group/sub/project.git")!, connections),
    ).toEqual({
      connection: connections[3],
      projectPath: "group/sub/project",
    })

    expect(
      matchHostConnection(parseRemote("git@sub.example.br:gitlab/group/sub/project.git")!, connections),
    ).toEqual({
      connection: connections[3],
      projectPath: "group/sub/project",
    })

    expect(matchHostConnection(parseRemote("git@sub.example.br:gitlab/project.git")!, connections)).toEqual({
      connection: connections[3],
      projectPath: "gitlab/project",
    })
  })

  test("Jev redact removes GitHub and GitLab personal and OAuth tokens", () => {
    const pat = "glpat-AbCdEf1234567890"
    const oauth = "gloas-XyZ9876543210"
    const ghFineGrained = "github_pat_11AAAAAA0123456789abcdef_XYZ"
    const redacted = Jev.redact(`Using ${pat}, ${oauth}, and ${ghFineGrained} in report`)
    expect(redacted).not.toContain(pat)
    expect(redacted).not.toContain(oauth)
    expect(redacted).not.toContain(ghFineGrained)
    expect(redacted).toContain("[redacted]")
  })

  test("isCertificateError detects TLS certificate failures separately from generic errors", () => {
    expect(
      isCertificateError(Object.assign(new Error("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })),
    ).toBe(true)
    expect(isCertificateError({ cause: { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } })).toBe(true)
    expect(isCertificateError({ reason: { cause: new Error("unable to verify the first certificate") } })).toBe(true)
    expect(isCertificateError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))).toBe(false)
  })
})

it.live("resolveSshHost resolves an alias from a temp HOME/.ssh/config via real ssh -G", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-ssh-alias-")).path
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(dir, ".ssh"), { recursive: true })
      await fs.writeFile(
        path.join(dir, ".ssh", "config"),
        "Host corp-gitlab\n  HostName GitLab.Corp.Internal\n  Port 2022\n",
      )
    })
    const processes = yield* AppProcess.Service
    const resolved = yield* withEnv({ HOME: dir }, () => resolveSshHost(processes, dir, "corp-gitlab"))
    expect(resolved).toBe("gitlab.corp.internal")
    expect(yield* resolveSshHost(processes, dir, "-oProxyCommand=evil")).toBe("-oproxycommand=evil")
  }).pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node))),
)

it.live("resolve requires a configured host even for github.com with no gh fallback, and matches saved github.com across ssh.github.com", () =>
  Effect.gen(function* () {
    const token = "ghp_ConfiguredGithubToken0001"
    const dir = (yield* tmpdirScoped("opencode-ssh-override-")).path
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(dir, ".ssh"), { recursive: true })
      await fs.writeFile(
        path.join(dir, ".ssh", "config"),
        "Host github.com\n  HostName ssh.github.com\n  Port 443\n",
      )
    })

    const apiFetch: typeof globalThis.fetch = Object.assign(
      async (input: Parameters<typeof globalThis.fetch>[0], init?: Parameters<typeof globalThis.fetch>[1]) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
        const headers = new Headers(init?.headers)
        if (url === "https://api.github.com/user" && headers.get("authorization") === `Bearer ${token}`) {
          return Response.json({ id: 1, login: "octocat" })
        }
        return Response.json({ message: "Not Found" }, { status: 404 })
      },
      { preconnect: fetch.preconnect },
    )

    yield* withEnv({ HOME: dir }, () =>
      Effect.gen(function* () {
        const gitHost = yield* GitHost.Service

        // Unconfigured github.com fails immediately with UnconfiguredHostError (no gh CLI fallback)
        const unconfigured = yield* gitHost.resolve(dir, "git@github.com:org/repo.git").pipe(Effect.flip)
        expect(unconfigured._tag).toBe("GitHost.UnconfiguredHostError")
        expect(unconfigured.message).toContain("Settings › Board")
        expect(unconfigured.message).not.toContain("gh")

        // Once configured via API, ssh.github.com HostName rewrite still matches the saved github.com host
        const conn = yield* gitHost.connections.create({
          provider: "github",
          name: "GitHub",
          url: "https://github.com",
          token,
        })
        expect(conn.provider).toBe("github")
        expect(conn.username).toBe("octocat")

        const target = yield* gitHost.resolve(dir, "git@github.com:org/repo.git")
        expect(target).toEqual({
          host: "github",
          connectionID: conn.id,
          url: "https://github.com",
          projectPath: "org/repo",
        })
      }).pipe(Effect.provide(makeGitHostLayer([httpFetch.replace(Layer.succeed(FetchHttpClient.Fetch, apiFetch))]))),
    )
  }),
)

it.live("supports GitHub and multiple GitLab hosts simultaneously with strict token and host isolation", () =>
  Effect.gen(function* () {
    const tokenA = "glpat-ServerATokenSecret0001"
    const tokenB = "glpat-ServerBTokenSecret0002"
    const tokenGh = "ghp_ServerGitHubSecret0003"
    const serverA = yield* startFakeGitLab({
      validTokens: { [tokenA]: "alice" },
      defaultBranch: "main",
    })
    const serverB = yield* startFakeGitLab({
      basePath: "gitlab",
      validTokens: { [tokenB]: "bob" },
      defaultBranch: "develop",
    })
    const serverGh = yield* startFakeGitHub({
      validTokens: { [tokenGh]: "octocat" },
      defaultBranch: "main",
      jobLogs: {
        "9001": { body: "line1\nFAIL: assertion failed\n", redirect: true },
      },
    })

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const credentials = yield* Credential.Service
      const dir = (yield* tmpdirScoped("opencode-multi-host-")).path

      const connA = yield* gitHost.connections.create({ provider: "gitlab", name: "GitLab A", url: serverA.url, token: tokenA })
      const connB = yield* gitHost.connections.create({ provider: "gitlab", name: "GitLab B", url: `${serverB.url}/`, token: tokenB })
      const connGh = yield* gitHost.connections.create({ provider: "github", name: "GitHub Ent", url: serverGh.url, token: tokenGh })

      expect(connA.username).toBe("alice")
      expect(connB.username).toBe("bob")
      expect(connGh.username).toBe("octocat")
      expect(connGh.provider).toBe("github")
      expect("token" in connGh).toBe(false)
      expect("credentialID" in connGh).toBe(false)

      // Duplicate normalized URL is rejected regardless of provider
      const dupErr = yield* gitHost.connections
        .create({ provider: "github", name: "Dup", url: `${serverA.url}/`, token: tokenGh })
        .pipe(Effect.flip)
      expect(dupErr._tag).toBe("GitHost.Error")

      // Resolve & publish to GitLab A
      const targetA = yield* gitHost.resolve(dir, `${serverA.url}/team-a/repo-a.git`)
      expect(targetA).toEqual({
        host: "gitlab",
        connectionID: connA.id,
        url: serverA.url,
        projectPath: "team-a/repo-a",
      })
      const prA = yield* gitHost.publish(targetA, {
        directory: dir,
        branch: "opencode/feat-a",
        base: "main",
        title: "Feature A",
        body: "Body A",
        draft: false,
      })
      expect(prA).toEqual({
        url: `${serverA.url}/team-a/repo-a/-/merge_requests/10`,
        number: 10,
        host: "gitlab",
      })

      // Publishing again reuses the existing open MR (no duplicate POST)
      const postsBeforeA = serverA.requests.filter((r) => r.method === "POST").length
      expect(
        yield* gitHost.publish(targetA, {
          directory: dir,
          branch: "opencode/feat-a",
          base: "main",
          title: "Feature A",
          body: "Body A",
          draft: false,
        }),
      ).toEqual(prA)
      expect(serverA.requests.filter((r) => r.method === "POST").length).toBe(postsBeforeA)

      // Resolve & publish to GitLab B (subpath + nested subgroups + absent base + draft)
      const targetB = yield* gitHost.resolve(dir, `${serverB.url}/org/sub1/sub2/repo-b.git`)
      const prB = yield* gitHost.publish(targetB, {
        directory: dir,
        branch: "opencode/feat-b",
        title: "Feature B",
        body: "Body B",
        draft: true,
      })
      expect(prB).toEqual({
        url: `${serverB.url}/org/sub1/sub2/repo-b/-/merge_requests/10`,
        number: 10,
        draft: true,
        host: "gitlab",
      })
      expect(serverB.createdMRs[0]?.target_branch).toBe("develop")
      expect(serverB.createdMRs[0]?.title).toBe("Draft: Feature B")

      // Resolve & publish to GitHub via API (absent base -> fetches default_branch + draft + reuse)
      const targetGh = yield* gitHost.resolve(dir, `${serverGh.url}/acme/widget.git`)
      expect(targetGh).toEqual({
        host: "github",
        connectionID: connGh.id,
        url: serverGh.url,
        projectPath: "acme/widget",
      })
      const prGh = yield* gitHost.publish(targetGh, {
        directory: dir,
        branch: "opencode/feat-gh",
        title: "Feature GH",
        body: "Body GH",
        draft: true,
      })
      expect(prGh).toEqual({
        url: `${serverGh.url}/acme/widget/pull/20`,
        number: 20,
        draft: true,
        host: "github",
      })
      expect(serverGh.createdPRs[0]?.base).toBe("main")

      // Publishing again reuses open GitHub PR
      const postsBeforeGh = serverGh.requests.filter((r) => r.method === "POST").length
      expect(
        yield* gitHost.publish(targetGh, {
          directory: dir,
          branch: "opencode/feat-gh",
          title: "Feature GH",
          body: "Body GH",
          draft: true,
        }),
      ).toEqual(prGh)
      expect(serverGh.requests.filter((r) => r.method === "POST").length).toBe(postsBeforeGh)

      // PR watcher reader works for GitHub via HTTP API and follows 302 job log redirect WITHOUT forwarding Authorization
      const ghReader = yield* gitHost.readerFor(prGh.url)
      expect(ghReader).toBeDefined()
      const jobLogs = yield* ghReader!.failureLogs(
        { url: prGh.url, directory: dir },
        [
          {
            id: "9001",
            name: "unit",
            state: "failing",
            url: `${serverGh.url}/acme/widget/actions/runs/500/job/9001`,
            kind: "check",
          },
        ],
      )
      expect(jobLogs).toEqual([{ name: "unit", log: "line1\nFAIL: assertion failed\n" }])
      expect(serverGh.blobRequests).toEqual([{ pathname: "/blob/9001", authorization: null }])

      // GitLab MR URL returns undefined reader
      expect(yield* gitHost.readerFor(prA.url)).toBeUndefined()

      // Strict token & host isolation across all 3 servers
      expect(serverA.requests.every((r) => r.token === tokenA)).toBe(true)
      expect(serverB.requests.every((r) => r.token === tokenB)).toBe(true)
      expect(serverGh.requests.every((r) => r.token === tokenGh)).toBe(true)

      // Dependency merged check for both GitLab and GitHub
      expect(yield* gitHost.merged({ directory: dir, pullRequest: prA })).toBe(false)
      serverA.setMrState(10, "merged")
      expect(yield* gitHost.merged({ directory: dir, pullRequest: prA })).toBe(true)

      expect(yield* gitHost.merged({ directory: dir, pullRequest: prGh })).toBe(false)
      serverGh.setMerged(20, true)
      expect(yield* gitHost.merged({ directory: dir, pullRequest: prGh })).toBe(true)
      // Pre-host PR (host undefined) also resolves as GitHub via URL
      expect(yield* gitHost.merged({ directory: dir, pullRequest: { url: prGh.url, number: 20 } })).toBe(true)

      // Rename and remove connections + credentials cleanup
      const renamed = yield* gitHost.connections.update(connGh.id, { name: "GitHub Primary" })
      expect(renamed.name).toBe("GitHub Primary")
      expect(renamed.username).toBe("octocat")

      yield* gitHost.connections.remove(connA.id)
      const remaining = yield* gitHost.connections.list
      expect(remaining.map((c) => c.id)).toEqual([connB.id, connGh.id])
      expect((yield* credentials.list(GitHost.GIT_HOST_INTEGRATION)).length).toBe(2)

      // Token leak proof across logs and public responses
      const dump = JSON.stringify({ connA, connB, connGh, renamed, prA, prB, prGh, remaining, logs })
      expect(dump).not.toContain(tokenA)
      expect(dump).not.toContain(tokenB)
      expect(dump).not.toContain(tokenGh)
    }).pipe(Effect.provide(Layer.merge(makeGitHostLayer(), Logger.layer([logger]))))
  }),
)

it.live("update replaces token and updates username for both GitHub and GitLab", () =>
  Effect.gen(function* () {
    const gl1 = "glpat-OldUserTokenSecret0001"
    const gl2 = "glpat-NewUserTokenSecret0002"
    const gh1 = "ghp_OldGithubTokenSecret0003"
    const gh2 = "ghp_NewGithubTokenSecret0004"
    const glServer = yield* startFakeGitLab({ validTokens: { [gl1]: "first-gl", [gl2]: "second-gl" } })
    const ghServer = yield* startFakeGitHub({ validTokens: { [gh1]: "first-gh", [gh2]: "second-gh" } })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const gl = yield* gitHost.connections.create({ provider: "gitlab", name: "Corp GL", url: glServer.url, token: gl1 })
      expect(gl.username).toBe("first-gl")
      const glUpdated = yield* gitHost.connections.update(gl.id, { token: gl2 })
      expect(glUpdated.username).toBe("second-gl")

      const gh = yield* gitHost.connections.create({ provider: "github", name: "Corp GH", url: ghServer.url, token: gh1 })
      expect(gh.username).toBe("first-gh")
      const ghUpdated = yield* gitHost.connections.update(gh.id, { token: gh2 })
      expect(ghUpdated.username).toBe("second-gh")
      expect("token" in ghUpdated).toBe(false)
    }).pipe(Effect.provide(makeGitHostLayer()))
  }),
)

it.live("rejects refused tokens, unreachable hosts, redirects without leaking tokens, and untrusted TLS certificates", () =>
  Effect.gen(function* () {
    const secretToken = "ghp_NeverLeakOnErrors99999"

    const authGitLab = yield* startFakeGitLab({ validTokens: {} })
    const authGitHub = yield* startFakeGitHub({ validTokens: {} })
    const forbiddenGitHub = yield* startFakeGitHub({ validTokens: {}, statusOverride: 403 })

    const redirectTarget = yield* startFakeGitHub({ validTokens: { [secretToken]: "eve" } })
    const redirector = yield* startFakeGitHub({
      validTokens: {},
      redirectTo: `${redirectTarget.url}/api/v3/user`,
    })

    const closedServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    const closedPort = closedServer.port!
    closedServer.stop(true)

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service

      const errGl401 = yield* gitHost.connections
        .create({ provider: "gitlab", name: "Bad GL", url: authGitLab.url, token: secretToken })
        .pipe(Effect.flip)
      expect(errGl401.message.toLowerCase()).toContain("refused")
      expect(errGl401.message).not.toContain(secretToken)

      const errGh401 = yield* gitHost.connections
        .create({ provider: "github", name: "Bad GH", url: authGitHub.url, token: secretToken })
        .pipe(Effect.flip)
      expect(errGh401.message.toLowerCase()).toContain("refused")
      expect(errGh401.message).not.toContain(secretToken)

      const errGh403 = yield* gitHost.connections
        .create({ provider: "github", name: "Forbidden GH", url: forbiddenGitHub.url, token: secretToken })
        .pipe(Effect.flip)
      expect(errGh403.message.toLowerCase()).toContain("refused")
      expect(errGh403.message).not.toContain(secretToken)

      const errRedirect = yield* gitHost.connections
        .create({ provider: "github", name: "Redirect", url: redirector.url, token: secretToken })
        .pipe(Effect.flip)
      expect(errRedirect.message.toLowerCase()).toContain("redirect")
      expect(errRedirect.message).not.toContain(secretToken)
      expect(redirectTarget.requests).toHaveLength(0)

      const errUnreachable = yield* gitHost.connections
        .create({ provider: "github", name: "Offline", url: `http://127.0.0.1:${closedPort}`, token: secretToken })
        .pipe(Effect.flip)
      expect(errUnreachable.message.toLowerCase()).toContain("vpn")
      expect(errUnreachable.message).toContain("127.0.0.1")
      expect(errUnreachable.message).not.toContain(secretToken)

      expect(yield* gitHost.connections.list).toEqual([])
      expect(JSON.stringify(logs)).not.toContain(secretToken)
    }).pipe(Effect.provide(Layer.merge(makeGitHostLayer(), Logger.layer([logger]))))

    // Untrusted TLS certificate via injected fetch error
    const tlsFetch: typeof globalThis.fetch = Object.assign(
      () => Promise.reject(Object.assign(new TypeError("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })),
      { preconnect: fetch.preconnect },
    )
    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const errTls = yield* gitHost.connections
        .create({ provider: "github", name: "SelfSigned", url: "https://github.selfsigned.test", token: secretToken })
        .pipe(Effect.flip)
      expect(errTls.message.toLowerCase()).toContain("certificate")
      expect(errTls.message).toContain("github.selfsigned.test")
      expect(errTls.message).not.toContain("VPN")
      expect(errTls.message).not.toContain(secretToken)
      expect(yield* gitHost.connections.list).toEqual([])
    }).pipe(Effect.provide(makeGitHostLayer([httpFetch.replace(Layer.succeed(FetchHttpClient.Fetch, tlsFetch))])))
  }),
)

it.live("Task.Service fails immediately before pushing on an unknown host and publishes once configured", () =>
  Effect.gen(function* () {
    const token = "ghp_TaskFlowSecretToken0007"
    const github = yield* startFakeGitHub({
      validTokens: { [token]: "deployer" },
      defaultBranch: "main",
    })
    const dir = (yield* tmpdirScoped("opencode-task-github-")).path
    const fixture = yield* Effect.promise(() => gitRemote(dir))
    const fakeRemoteUrl = `${github.url}/acme/service.git`

    const bareUrl = pathToFileURL(path.join(dir, "origin.git")).href
    yield* Effect.promise(async () => {
      await git(fixture.source, "remote", "set-url", "origin", fakeRemoteUrl)
      await git(fixture.source, "config", `url.${bareUrl}.pushInsteadOf`, fakeRemoteUrl)
      await git(fixture.source, "switch", "-c", "opencode/add-github")
      await fs.writeFile(path.join(fixture.source, "feature.txt"), "hello github\n")
    })

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    yield* Effect.gen(function* () {
      const tasks = yield* Task.Service
      const gitHost = yield* GitHost.Service
      const db = (yield* Database.Service).db
      yield* Effect.forkScoped(tasks.run)

      const created = yield* tasks.create({
        directory: fixture.source,
        title: "Publish to GitHub",
        description: "End-to-end publish test",
      })

      yield* db
        .update(TaskTable)
        .set({
          status: "awaiting_publish",
          stage: null,
          stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
          worktree: fixture.source,
          repositories: created.repositories.map(({ name, directory, projectID }) => ({
            name,
            directory,
            projectID,
            worktree: fixture.source,
            branch: "opencode/add-github",
            base: "main",
          })),
          report: "QA passed cleanly.",
        })
        .where(eq(TaskTable.id, created.id))
        .run()
        .pipe(Effect.orDie)

      // Fails immediately BEFORE git push
      yield* tasks.approve(created.id)
      const failed = yield* pollUntil(tasks.get(created.id), (t) => t.status === "failed")

      expect(failed.status).toBe("failed")
      expect(failed.error).toContain("127.0.0.1")
      expect(failed.error).toContain("Settings › Board")
      expect(failed.stage).toBeUndefined()
      expect(failed.stages.qa).toBe("succeeded")

      const bareBranchesBefore = Bun.spawnSync(["git", "--git-dir", path.join(dir, "origin.git"), "branch"]).stdout
        .toString()
        .trim()
      expect(bareBranchesBefore).not.toContain("opencode/add-github")

      // Add the GitHub connection and Start -> publishes cleanly via API without re-running stages
      yield* gitHost.connections.create({ provider: "github", name: "Local GitHub", url: github.url, token })
      yield* tasks.start(created.id)
      const done = yield* pollUntil(tasks.get(created.id), (t) => t.status === "done")

      expect(done.status).toBe("done")
      expect(done.repositories[0]?.pullRequest).toEqual({
        url: `${github.url}/acme/service/pull/20`,
        number: 20,
        host: "github",
      })

      const bareBranchesAfter = Bun.spawnSync(["git", "--git-dir", path.join(dir, "origin.git"), "branch"]).stdout
        .toString()
        .trim()
      expect(bareBranchesAfter).toContain("opencode/add-github")

      const commentsAfter = yield* tasks.comments(created.id)
      const dump = JSON.stringify({ failed, done, commentsAfter, logs })
      expect(dump).not.toContain(token)
    }).pipe(Effect.provide(Layer.merge(makeTaskLayer(), Logger.layer([logger]))))
  }),
)
