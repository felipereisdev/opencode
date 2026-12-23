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
import {
  matchGitLabConnection,
  normalizeGitLabUrl,
  parseRemote,
  resolveSshHost,
} from "../src/git-host/remote.js"
import { isCertificateError } from "../src/git-host/gitlab.js"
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

async function writeFakeGh(binDir: string, script: string) {
  const ghPath = path.join(binDir, "gh")
  await fs.writeFile(ghPath, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return ghPath
}

describe("git-host remote parsing, normalization, and matching", () => {
  test("normalizeGitLabUrl normalizes valid addresses and rejects invalid ones", () => {
    const ok = (raw: string) => {
      const res = normalizeGitLabUrl(raw)
      if (Result.isFailure(res)) throw new Error(`Expected success for ${raw}: ${res.failure}`)
      return res.success
    }
    const bad = (raw: string) => {
      const res = normalizeGitLabUrl(raw)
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

  test("matchGitLabConnection matches root, port, subpath, nested subgroups, and SSH remotes", () => {
    const conn = (id: string, rawUrl: string) => {
      const normalized = normalizeGitLabUrl(rawUrl)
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
      matchGitLabConnection(parseRemote("https://gitlab.example.com/gitlab/group/sub1/sub2/project.git")!, connections),
    ).toEqual({
      connection: connections[1],
      projectPath: "group/sub1/sub2/project",
    })

    expect(
      matchGitLabConnection(parseRemote("https://gitlab.example.com/other/project.git")!, connections),
    ).toEqual({
      connection: connections[0],
      projectPath: "other/project",
    })

    expect(
      matchGitLabConnection(parseRemote("http://gitlab.example.com:8080/gitlab/team/app.git")!, connections),
    ).toEqual({
      connection: connections[2],
      projectPath: "team/app",
    })

    // Wrong HTTP port must not match
    expect(
      matchGitLabConnection(parseRemote("http://gitlab.example.com:9090/gitlab/team/app.git")!, connections),
    ).toBeUndefined()

    // Standard Omnibus relative URL with SSH remote omits the /gitlab prefix
    expect(
      matchGitLabConnection(parseRemote("ssh://git@sub.example.br:2022/group/sub/project.git")!, connections),
    ).toEqual({
      connection: connections[3],
      projectPath: "group/sub/project",
    })

    // Proxy-prefixed SSH remote with subpath strips basePath when namespace/project remains
    expect(
      matchGitLabConnection(parseRemote("git@sub.example.br:gitlab/group/sub/project.git")!, connections),
    ).toEqual({
      connection: connections[3],
      projectPath: "group/sub/project",
    })

    // Group actually named "gitlab" on relative-URL instance keeps "gitlab/project"
    expect(matchGitLabConnection(parseRemote("git@sub.example.br:gitlab/project.git")!, connections)).toEqual({
      connection: connections[3],
      projectPath: "gitlab/project",
    })
  })

  test("Jev redact removes GitLab personal and OAuth tokens", () => {
    const pat = "glpat-AbCdEf1234567890"
    const oauth = "gloas-XyZ9876543210"
    const redacted = Jev.redact(`Using ${pat} and ${oauth} in report`)
    expect(redacted).not.toContain(pat)
    expect(redacted).not.toContain(oauth)
    expect(redacted).toContain("[redacted]")
  })

  test("isCertificateError detects TLS certificate failures separately from generic errors", () => {
    expect(isCertificateError(Object.assign(new Error("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }))).toBe(true)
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
    // Option-like hostnames are rejected without invoking ssh options
    expect(yield* resolveSshHost(processes, dir, "-oProxyCommand=evil")).toBe("-oproxycommand=evil")
  }).pipe(Effect.provide(AppNodeBuilder.build(AppProcess.node))),
)

it.live("resolve keeps original host when ssh -G rewrites HostName (e.g. ssh.github.com)", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-ssh-override-")).path
    yield* Effect.promise(async () => {
      await fs.mkdir(path.join(dir, ".ssh"), { recursive: true })
      await fs.writeFile(
        path.join(dir, ".ssh", "config"),
        "Host github.com\n  HostName ssh.github.com\n  Port 443\n",
      )
    })
    yield* withEnv({ HOME: dir }, () =>
      Effect.gen(function* () {
        const gitHost = yield* GitHost.Service
        const target = yield* gitHost.resolve(dir, "git@github.com:org/repo.git")
        expect(target).toEqual({ host: "github", hostname: "github.com" })
      }),
    )
  }).pipe(Effect.provide(makeGitHostLayer())),
)

it.live("supports two GitLab hosts simultaneously with strict token and host isolation", () =>
  Effect.gen(function* () {
    const tokenA = "glpat-ServerATokenSecret0001"
    const tokenB = "glpat-ServerBTokenSecret0002"
    const serverA = yield* startFakeGitLab({
      validTokens: { [tokenA]: "alice" },
      defaultBranch: "main",
    })
    const serverB = yield* startFakeGitLab({
      basePath: "gitlab",
      validTokens: { [tokenB]: "bob" },
      defaultBranch: "develop",
    })

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const credentials = yield* Credential.Service
      const dir = (yield* tmpdirScoped("opencode-two-gitlab-")).path

      const connA = yield* gitHost.gitlab.create({ name: "GitLab A", url: serverA.url, token: tokenA })
      const connB = yield* gitHost.gitlab.create({ name: "GitLab B", url: `${serverB.url}/`, token: tokenB })

      expect(connA.username).toBe("alice")
      expect(connB.username).toBe("bob")
      expect(connB.url).toBe(serverB.url)
      expect("token" in connA).toBe(false)
      expect("credentialID" in connA).toBe(false)

      // Duplicate normalized URL is rejected
      const dupErr = yield* gitHost.gitlab
        .create({ name: "Dup", url: `${serverA.url}/`, token: tokenA })
        .pipe(Effect.flip)
      expect(dupErr._tag).toBe("GitHost.Error")

      // Resolve & publish to A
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
      const postsBefore = serverA.requests.filter((r) => r.method === "POST").length
      const prAAgain = yield* gitHost.publish(targetA, {
        directory: dir,
        branch: "opencode/feat-a",
        base: "main",
        title: "Feature A",
        body: "Body A",
        draft: false,
      })
      expect(prAAgain).toEqual(prA)
      expect(serverA.requests.filter((r) => r.method === "POST").length).toBe(postsBefore)

      // Resolve & publish to B (subpath + nested subgroups + absent base -> fetches default_branch + draft)
      const targetB = yield* gitHost.resolve(dir, `${serverB.url}/org/sub1/sub2/repo-b.git`)
      expect(targetB).toEqual({
        host: "gitlab",
        connectionID: connB.id,
        url: serverB.url,
        projectPath: "org/sub1/sub2/repo-b",
      })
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

      // Strict isolation: A never saw token B or project B; B never saw token A or project A
      expect(serverA.requests.every((r) => r.token === tokenA)).toBe(true)
      expect(serverA.requests.some((r) => r.pathname.includes("repo-b"))).toBe(false)
      expect(serverB.requests.every((r) => r.token === tokenB)).toBe(true)
      expect(serverB.requests.some((r) => r.pathname.includes("repo-a"))).toBe(false)

      // Dependency merged check
      expect(yield* gitHost.merged({ directory: dir, pullRequest: prA })).toBe(false)
      serverA.setMrState(10, "merged")
      expect(yield* gitHost.merged({ directory: dir, pullRequest: prA })).toBe(true)

      // Update: rename, then replace token (updates username)
      const renamed = yield* gitHost.gitlab.update(connA.id, { name: "GitLab Alpha" })
      expect(renamed.name).toBe("GitLab Alpha")
      expect(renamed.username).toBe("alice")

      const tokenA2 = "glpat-ServerARotatedSecret0003"
      const serverC = yield* startFakeGitLab({ validTokens: { [tokenA2]: "alice-rotated" } })
      const connC = yield* gitHost.gitlab.create({ name: "Temp C", url: serverC.url, token: tokenA2 })
      expect(connC.username).toBe("alice-rotated")
      yield* gitHost.gitlab.remove(connC.id)
      const remaining = yield* gitHost.gitlab.list
      expect(remaining.map((c) => c.id)).toEqual([connA.id, connB.id])
      expect((yield* credentials.list(GitHost.GITLAB_INTEGRATION)).length).toBe(2)

      // Remove connA and verify credential is removed too
      yield* gitHost.gitlab.remove(connA.id)
      expect((yield* gitHost.gitlab.list).map((c) => c.id)).toEqual([connB.id])
      expect((yield* credentials.list(GitHost.GITLAB_INTEGRATION)).length).toBe(1)

      // Token leak proof across logs and public responses
      const dump = JSON.stringify({ connA, connB, renamed, prA, prB, remaining, logs })
      expect(dump).not.toContain(tokenA)
      expect(dump).not.toContain(tokenB)
      expect(dump).not.toContain(tokenA2)
    }).pipe(Effect.provide(Layer.merge(makeGitHostLayer(), Logger.layer([logger]))))
  }),
)

it.live("update replaces token and updates username", () =>
  Effect.gen(function* () {
    const token1 = "glpat-OldUserTokenSecret0001"
    const token2 = "glpat-NewUserTokenSecret0002"
    const server = yield* startFakeGitLab({
      validTokens: { [token1]: "first-user", [token2]: "second-user" },
    })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const created = yield* gitHost.gitlab.create({ name: "Corp", url: server.url, token: token1 })
      expect(created.username).toBe("first-user")
      const updated = yield* gitHost.gitlab.update(created.id, { token: token2 })
      expect(updated.username).toBe("second-user")
      expect("token" in updated).toBe(false)
    }).pipe(Effect.provide(makeGitHostLayer()))
  }),
)

it.live("rejects refused tokens, unreachable hosts, redirects without leaking tokens, and untrusted TLS certificates", () =>
  Effect.gen(function* () {
    const secretToken = "glpat-NeverLeakOnErrors99999"

    // 1. Refused token (401 and 403)
    const authServer = yield* startFakeGitLab({ validTokens: {} })
    const forbiddenServer = yield* startFakeGitLab({ validTokens: {}, statusOverride: 403 })

    // 2. Redirect from server 1 to server 2: server 2 must receive ZERO requests
    const redirectTarget = yield* startFakeGitLab({ validTokens: { [secretToken]: "eve" } })
    const redirector = yield* startFakeGitLab({
      validTokens: {},
      redirectTo: `${redirectTarget.url}/api/v4/user`,
    })

    // 3. Closed local port for unreachable host
    const closedServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
    const closedPort = closedServer.port!
    closedServer.stop(true)

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service

      const err401 = yield* gitHost.gitlab
        .create({ name: "Bad 401", url: authServer.url, token: secretToken })
        .pipe(Effect.flip)
      expect(err401.message.toLowerCase()).toContain("refused")
      expect(err401.message).not.toContain(secretToken)

      const err403 = yield* gitHost.gitlab
        .create({ name: "Bad 403", url: forbiddenServer.url, token: secretToken })
        .pipe(Effect.flip)
      expect(err403.message.toLowerCase()).toContain("refused")
      expect(err403.message).not.toContain(secretToken)

      const errRedirect = yield* gitHost.gitlab
        .create({ name: "Redirect", url: redirector.url, token: secretToken })
        .pipe(Effect.flip)
      expect(errRedirect.message.toLowerCase()).toContain("redirect")
      expect(errRedirect.message).not.toContain(secretToken)
      expect(redirectTarget.requests).toHaveLength(0)

      const errUnreachable = yield* gitHost.gitlab
        .create({ name: "Offline", url: `http://127.0.0.1:${closedPort}`, token: secretToken })
        .pipe(Effect.flip)
      expect(errUnreachable.message.toLowerCase()).toContain("vpn")
      expect(errUnreachable.message).toContain("127.0.0.1")
      expect(errUnreachable.message).not.toContain(secretToken)

      // None of the failed attempts were saved
      expect(yield* gitHost.gitlab.list).toEqual([])
      expect(JSON.stringify(logs)).not.toContain(secretToken)
    }).pipe(Effect.provide(Layer.merge(makeGitHostLayer(), Logger.layer([logger]))))

    // 4. Untrusted TLS certificate via injected fetch error (cross-platform)
    const tlsFetch: typeof globalThis.fetch = Object.assign(
      () => Promise.reject(Object.assign(new TypeError("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" })),
      { preconnect: fetch.preconnect },
    )
    yield* Effect.gen(function* () {
      const gitHost = yield* GitHost.Service
      const errTls = yield* gitHost.gitlab
        .create({ name: "SelfSigned", url: "https://gitlab.selfsigned.test", token: secretToken })
        .pipe(Effect.flip)
      expect(errTls.message.toLowerCase()).toContain("certificate")
      expect(errTls.message).toContain("gitlab.selfsigned.test")
      expect(errTls.message).not.toContain("VPN")
      expect(errTls.message).not.toContain(secretToken)
      expect(yield* gitHost.gitlab.list).toEqual([])
    }).pipe(Effect.provide(makeGitHostLayer([httpFetch.replace(Layer.succeed(FetchHttpClient.Fetch, tlsFetch))])))

    // 5. Real local self-signed HTTPS server when openssl is available
    const opensslCheck = Bun.spawnSync(["openssl", "version"])
    if (opensslCheck.exitCode === 0) {
      const tlsDir = (yield* tmpdirScoped("opencode-tls-")).path
      const keyPath = path.join(tlsDir, "key.pem")
      const certPath = path.join(tlsDir, "cert.pem")
      const gen = Bun.spawnSync([
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
      ])
      expect(gen.exitCode).toBe(0)
      const [key, cert] = yield* Effect.promise(() => Promise.all([fs.readFile(keyPath), fs.readFile(certPath)]))
      const httpsPort = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            tls: { key, cert },
            fetch: () => Response.json({ username: "alice" }),
          }),
        ),
        (srv) => Effect.sync(() => srv.stop(true)),
      ).pipe(Effect.map((srv) => srv.port!))

      yield* Effect.gen(function* () {
        const gitHost = yield* GitHost.Service
        const errRealTls = yield* gitHost.gitlab
          .create({ name: "RealSelfSigned", url: `https://127.0.0.1:${httpsPort}`, token: secretToken })
          .pipe(Effect.flip)
        expect(errRealTls.message.toLowerCase()).toContain("certificate")
        expect(errRealTls.message).not.toContain("VPN")
        expect(errRealTls.message).not.toContain(secretToken)
      }).pipe(Effect.provide(makeGitHostLayer()))
    }
  }),
)

it.live("publishes to GitHub and gh-authenticated hosts via local fake gh on PATH", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-gh-fake-")).path
    const binDir = path.join(dir, "bin")
    const logPath = path.join(dir, "gh.log")
    yield* Effect.promise(async () => {
      await fs.mkdir(binDir, { recursive: true })
      await writeFakeGh(
        binDir,
        `echo "$@" >> "${logPath}"
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ "$4" = "ghe.corp.test" ]; then
    exit 0
  fi
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  echo "https://github.com/acme/repo/pull/77"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  echo "MERGED"
  exit 0
fi
exit 1`,
      )
    })

    const nextPath = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`
    yield* withEnv({ PATH: nextPath }, () =>
      Effect.gen(function* () {
        const gitHost = yield* GitHost.Service

        const ghTarget = yield* gitHost.resolve(dir, "git@github.com:acme/repo.git")
        expect(ghTarget).toEqual({ host: "github", hostname: "github.com" })

        const gheTarget = yield* gitHost.resolve(dir, "https://ghe.corp.test/acme/repo.git")
        expect(gheTarget).toEqual({ host: "github", hostname: "ghe.corp.test" })

        const pr = yield* gitHost.publish(ghTarget, {
          directory: dir,
          branch: "opencode/gh-branch",
          base: "main",
          title: "GitHub PR",
          body: "PR body",
          draft: true,
        })
        expect(pr).toEqual({
          url: "https://github.com/acme/repo/pull/77",
          number: 77,
          draft: true,
          host: "github",
        })

        // Both explicit github and pre-host (host undefined) delegate to gh pr view
        expect(yield* gitHost.merged({ directory: dir, pullRequest: pr })).toBe(true)
        expect(yield* gitHost.merged({ directory: dir, pullRequest: { url: pr.url, number: 77 } })).toBe(true)

        // Never calls --show-token
        const invocations = yield* Effect.promise(() => fs.readFile(logPath, "utf8"))
        expect(invocations).not.toContain("--show-token")
      }).pipe(Effect.provide(makeGitHostLayer())),
    )
  }),
)

it.live("Task.Service fails immediately before pushing on an unknown host and publishes once configured", () =>
  Effect.gen(function* () {
    const token = "glpat-TaskFlowSecretToken0007"
    const gitlab = yield* startFakeGitLab({
      validTokens: { [token]: "deployer" },
      defaultBranch: "main",
    })
    const dir = (yield* tmpdirScoped("opencode-task-gitlab-")).path
    const fixture = yield* Effect.promise(() => gitRemote(dir))
    const fakeRemoteUrl = `${gitlab.url}/acme/service.git`

    // Configure origin to point at the fake GitLab URL while git push writes to our local bare origin.git
    const bareUrl = pathToFileURL(path.join(dir, "origin.git")).href
    yield* Effect.promise(async () => {
      await git(fixture.source, "remote", "set-url", "origin", fakeRemoteUrl)
      await git(fixture.source, "config", `url.${bareUrl}.pushInsteadOf`, fakeRemoteUrl)
      await git(fixture.source, "switch", "-c", "opencode/add-gitlab")
      await fs.writeFile(path.join(fixture.source, "feature.txt"), "hello gitlab\n")
    })

    const logs: Array<string> = []
    const logger = Logger.map(Logger.formatStructured, (entry) => {
      logs.push(JSON.stringify(entry))
    })

    // Ensure fake gh is NOT signed in to 127.0.0.1
    const binDir = path.join(dir, "bin")
    yield* Effect.promise(async () => {
      await fs.mkdir(binDir, { recursive: true })
      await writeFakeGh(binDir, "exit 1")
    })
    const nextPath = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`

    yield* withEnv({ PATH: nextPath }, () =>
      Effect.gen(function* () {
        const tasks = yield* Task.Service
        const gitHost = yield* GitHost.Service
        const db = (yield* Database.Service).db
        yield* Effect.forkScoped(tasks.run)

        const created = yield* tasks.create({
          directory: fixture.source,
          title: "Publish to GitLab",
          description: "End-to-end publish test",
        })

        // Put task in awaiting_publish with QA done and our prepared branch/worktree
        yield* db
          .update(TaskTable)
          .set({
            status: "awaiting_publish",
            stage: null,
            stages: { plan: "succeeded", implement: "succeeded", review: "succeeded", qa: "succeeded" },
            worktree: fixture.source,
            branch: "opencode/add-gitlab",
            base: "main",
            report: "QA passed cleanly.",
          })
          .where(eq(TaskTable.id, created.id))
          .run()
          .pipe(Effect.orDie)

        // Approving triggers publish(id) -> fails immediately with UnconfiguredHostError BEFORE git push
        yield* tasks.approve(created.id)
        const failed = yield* pollUntil(tasks.get(created.id), (t) => t.status === "failed")

        expect(failed.status).toBe("failed")
        expect(failed.error).toContain("127.0.0.1")
        expect(failed.error).toContain("Settings › Board")
        expect(failed.stage).toBeUndefined()
        expect(failed.stages.qa).toBe("succeeded")

        // No automatic retry comment was added
        const commentsBefore = yield* tasks.comments(created.id)
        expect(commentsBefore.some((c) => c.body.includes("automatic retry"))).toBe(false)

        // Work was committed on the worktree branch, NOT pushed to bare remote
        const bareBranchesBefore = Bun.spawnSync(["git", "--git-dir", path.join(dir, "origin.git"), "branch"]).stdout
          .toString()
          .trim()
        expect(bareBranchesBefore).not.toContain("opencode/add-gitlab")

        const statusClean = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: fixture.source }).stdout
          .toString()
          .trim()
        expect(statusClean).toBe("")
        const lastCommit = Bun.spawnSync(["git", "log", "-1", "--format=%s"], { cwd: fixture.source }).stdout
          .toString()
          .trim()
        expect(lastCommit).toBe("Publish to GitLab")

        // Now add the GitLab connection and click Start -> publishes cleanly without re-running stages
        yield* gitHost.gitlab.create({ name: "Local GitLab", url: gitlab.url, token })
        yield* tasks.start(created.id)
        const done = yield* pollUntil(tasks.get(created.id), (t) => t.status === "done")

        expect(done.status).toBe("done")
        expect(done.pullRequest).toEqual({
          url: `${gitlab.url}/acme/service/-/merge_requests/10`,
          number: 10,
          host: "gitlab",
        })

        // Branch is now pushed to the bare remote
        const bareBranchesAfter = Bun.spawnSync(["git", "--git-dir", path.join(dir, "origin.git"), "branch"]).stdout
          .toString()
          .trim()
        expect(bareBranchesAfter).toContain("opencode/add-gitlab")

        // Token never leaked in task info, comments, or logs
        const commentsAfter = yield* tasks.comments(created.id)
        const dump = JSON.stringify({ failed, done, commentsAfter, logs })
        expect(dump).not.toContain(token)
      }).pipe(Effect.provide(Layer.merge(makeTaskLayer(), Logger.layer([logger])))),
    )
  }),
)
