import { execFile } from "child_process"
import fs from "fs/promises"
import path from "path"
import { promisify } from "util"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Fiber, Layer, Result } from "effect"
import { HttpClient } from "effect/http"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Database } from "@opencode/core/database/database"
import { Flag } from "@opencode/core/flag"
import { GitHost } from "@opencode/core/git-host"
import { GitHub } from "@opencode/core/git-host/github"
import { normalizeHostUrl } from "@opencode/core/git-host/remote"
import { Job } from "@opencode/core/job"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { RegisteredProject } from "@opencode/core/registered-project"
import { Session } from "@opencode/core/session"
import { SessionSchema } from "@opencode/core/session/schema"
import { Task } from "@opencode/core/task"
import { PullRequestHost } from "@opencode/core/task/pull-request"
import { TaskTable } from "@opencode/core/task/sql"
import { Wiki } from "@opencode/core/wiki"
import { Worktree } from "@opencode/core/worktree"
import { AbsolutePath } from "@opencode/core/schema"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { git, gitRemote } from "./fixture/git"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const exec = promisify(execFile)

const gitOut = async (cwd: string, ...args: string[]) => (await exec("git", args, { cwd })).stdout.trim()

/** The fixture's repositories share their first commit, which would make them one project. */
const ownHistory = async (source: string) => {
  await git(source, "commit", "--amend", "-m", "another repository")
  await git(source, "push", "--force", "origin", "main")
}

const waitFor = async <A>(check: () => Promise<A | undefined | false>, timeoutMs = 15_000, label = "condition") => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await Bun.sleep(25)
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

interface FakeGhView {
  readonly state: "OPEN" | "MERGED" | "CLOSED"
  readonly isDraft?: boolean
  readonly headRefOid: string
  readonly baseRefName?: string
  readonly statusCheckRollup?: ReadonlyArray<Record<string, unknown>>
  readonly reviews?: ReadonlyArray<Record<string, unknown>>
}

interface FakeGhState {
  createUrl?: string
  viewError?: string
  defaultView?: FakeGhView
  views?: Record<string, FakeGhView>
  logs?: Record<string, string>
  api?: Record<string, unknown>
}

interface FakeGhCall {
  readonly cwd: string
  readonly args: ReadonlyArray<string>
}

const TEST_GH_TOKEN = "ghp_TestPrWatchToken0001"

interface FakeGhHandle {
  readonly url: string
  readonly setState: (next: FakeGhState) => Promise<void>
  readonly readCalls: () => Promise<ReadonlyArray<FakeGhCall>>
  readonly clearCalls: () => Promise<void>
}

interface PromptEvent {
  readonly sessionID: SessionSchema.ID
  readonly directory: string
  readonly text: string
  readonly metadata: Record<string, unknown> | undefined
  readonly setAssistantText: (text: string) => void
  readonly setOutcome: (outcome: "failed" | "interrupted" | undefined, errorMessage?: string) => void
}

const makeFakeSessionService = (
  onPrompt: (event: PromptEvent) => Promise<void>,
) => {
  const records = new Map<
    SessionSchema.ID,
    {
      readonly id: SessionSchema.ID
      readonly directory: string
      agent: string
      outcome?: "failed" | "interrupted"
      errorMessage?: string
      messages: Array<{ readonly type: "user" | "assistant" | "idle"; readonly text?: string; readonly error?: string }>
      pending?: Promise<void>
      onInterrupt?: () => void
    }
  >()
  const prompts: Array<{
    readonly sessionID: SessionSchema.ID
    readonly text: string
    readonly metadata: Record<string, unknown> | undefined
  }> = []
  const activeSet = new Set<SessionSchema.ID>()

  const service = {
    create: (input: { readonly location: { readonly directory: string }; readonly agent?: string }) =>
      Effect.sync(() => {
        const id = SessionSchema.ID.create()
        records.set(id, {
          id,
          directory: input.location.directory,
          agent: input.agent ?? "board-direct",
          messages: [],
        })
        return { id, location: input.location }
      }),
    get: (id: SessionSchema.ID) =>
      Effect.sync(() => {
        const found = records.get(id)
        if (!found) throw new Error(`Missing fake session: ${id}`)
        return {
          id: found.id,
          agent: found.agent,
          outcome: found.outcome,
          parentID: undefined,
        }
      }),
    messages: (input: { readonly sessionID: SessionSchema.ID; readonly type?: string; readonly limit?: number }) =>
      Effect.sync(() => {
        const found = records.get(input.sessionID)
        if (!found) return []
        const filtered = input.type ? found.messages.filter((m) => m.type === input.type) : found.messages
        const sliced = input.limit ? filtered.slice(-input.limit) : filtered
        return sliced.map((entry) => {
          if (entry.type === "assistant") {
            return { type: "assistant", content: [{ type: "text", text: entry.text ?? "" }] }
          }
          if (entry.type === "idle") {
            return { type: "idle", error: entry.error ? { message: entry.error } : undefined }
          }
          return { type: "user", content: [{ type: "text", text: entry.text ?? "" }] }
        })
      }),
    switchAgent: (input: { readonly sessionID: SessionSchema.ID; readonly agent: string }) =>
      Effect.sync(() => {
        const found = records.get(input.sessionID)
        if (found) found.agent = input.agent
      }),
    switchModel: () => Effect.void,
    prompt: (input: {
      readonly sessionID: SessionSchema.ID
      readonly text: string
      readonly metadata?: Record<string, unknown>
    }) =>
      Effect.sync(() => {
        const found = records.get(input.sessionID)
        if (!found) throw new Error(`Missing fake session on prompt: ${input.sessionID}`)
        found.outcome = undefined
        found.errorMessage = undefined
        found.messages.push({ type: "user", text: input.text })
        prompts.push({ sessionID: input.sessionID, text: input.text, metadata: input.metadata })
        activeSet.add(input.sessionID)
        const pending = onPrompt({
          sessionID: input.sessionID,
          directory: found.directory,
          text: input.text,
          metadata: input.metadata,
          setAssistantText: (text) => {
            found.messages.push({ type: "assistant", text })
          },
          setOutcome: (outcome, errorMessage) => {
            found.outcome = outcome
            found.errorMessage = errorMessage
            if (outcome) found.messages.push({ type: "idle", error: errorMessage })
          },
        }).finally(() => {
          activeSet.delete(input.sessionID)
        })
        found.pending = pending
      }),
    wait: (id: SessionSchema.ID) =>
      Effect.callback<void>((resume) => {
        const found = records.get(id)
        if (!found?.pending) {
          resume(Effect.void)
          return
        }
        let done = false
        const finish = () => {
          if (done) return
          done = true
          resume(Effect.void)
        }
        found.onInterrupt = finish
        void found.pending.finally(finish)
        return Effect.sync(() => {
          done = true
        })
      }),
    active: Effect.sync(() => new Set(activeSet)),
    inbox: () => Effect.succeed([]),
    cancelInbox: () => Effect.void,
    list: () => Effect.succeed({ data: [] }),
    interrupt: (id: SessionSchema.ID) =>
      Effect.sync(() => {
        const found = records.get(id)
        if (!found) return
        found.outcome = "interrupted"
        found.pending = undefined
        activeSet.delete(id)
        found.onInterrupt?.()
        found.onInterrupt = undefined
      }),
  } as unknown as Session.Interface

  return { service, prompts, records }
}

const makeFakeJobs = () =>
  ({
    list: () => Effect.succeed([]),
    runningBackground: Effect.succeed([]),
    unacknowledgedBackground: Effect.succeed([]),
    backgroundJobs: Effect.succeed([]),
    get: () => Effect.succeed(undefined),
    cancelSession: () => Effect.void,
  }) as unknown as Job.Interface

const makeFakeWiki = () =>
  ({
    proposals: () => Effect.succeed([]),
    proposedBy: () => Effect.succeed([]),
    move: () => Effect.void,
  }) as unknown as Wiki.Interface

const makeTestWorktrees = (worktreesRoot: string) =>
  ({
    create: (input: { readonly from?: string; readonly directory?: string; readonly name?: string }) =>
      Effect.promise(async () => {
        const dir = input.directory
          ? path.join(input.directory, input.name ?? "wt")
          : path.join(worktreesRoot, `${input.name ?? "wt"}-${Math.random().toString(36).slice(2, 8)}`)
        await fs.mkdir(path.dirname(dir), { recursive: true })
        await git(input.from!, "worktree", "add", "--detach", dir, "HEAD")
        return { directory: AbsolutePath.make(dir) }
      }),
  }) as unknown as Worktree.Interface

const makeFlagLocationMap = (overrides: string) => {
  const flagLayer = Flag.testLayer([], { overrides })
  return {
    get: () => flagLayer,
  } as unknown as LocationServiceMap.Interface
}

const makeGlobalLayer = (root: string) => {
  const data = path.join(root, "data")
  const cache = path.join(root, "cache")
  return Global.layerWith({
    data,
    cache,
    config: path.join(root, "config"),
    state: path.join(root, "state"),
    tmp: path.join(root, "tmp"),
    bin: path.join(cache, "bin"),
    log: path.join(data, "log"),
    repos: path.join(data, "repos"),
  })
}

const setupFakeGh = (_root: string, initial: FakeGhState = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      let state: FakeGhState = initial
      const calls: Array<FakeGhCall> = []
      const viewByHeadSha = new Map<string, FakeGhView>()

      const viewForUrl = (url: string): FakeGhView =>
        state.views?.[url] ??
        state.defaultView ?? {
          state: "OPEN",
          isDraft: false,
          headRefOid: "0000000",
          baseRefName: "main",
          statusCheckRollup: [],
          reviews: [],
        }

      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(req) {
          const parsed = new URL(req.url)
          if (req.headers.get("authorization") !== `Bearer ${TEST_GH_TOKEN}`) {
            return Response.json({ message: "Bad credentials" }, { status: 401 })
          }
          if (!parsed.pathname.startsWith("/api/v3/")) {
            return Response.json({ message: "Not Found" }, { status: 404 })
          }
          const apiPath = parsed.pathname.slice("/api/v3/".length)
          const apiPathWithSearch = `${apiPath}${parsed.search}`

          if (state.api && apiPathWithSearch in state.api) {
            calls.push({ cwd: "", args: ["api", apiPathWithSearch] })
            return Response.json(state.api[apiPathWithSearch])
          }

          const pullsMatch = /^repos\/([^/]+)\/([^/]+)\/pulls$/.exec(apiPath)
          if (pullsMatch) {
            if (req.method === "GET") return Response.json([])
            if (req.method === "POST") {
              calls.push({ cwd: "", args: ["pr", "create"] })
              const body = (await req.json()) as { head: string; draft?: boolean }
              let hash = 0
              for (let i = 0; i < body.head.length; i++) hash = (hash * 31 + body.head.charCodeAt(i)) % 100000
              const num = Math.max(1, hash)
              const html_url = state.createUrl ?? `${parsed.origin}/${pullsMatch[1]}/${pullsMatch[2]}/pull/${num}`
              return Response.json({ number: num, html_url, draft: Boolean(body.draft) }, { status: 201 })
            }
          }

          const repoMatch = /^repos\/([^/]+)\/([^/]+)$/.exec(apiPath)
          if (repoMatch && req.method === "GET") {
            return Response.json({ id: 1, default_branch: "main" })
          }

          const prMatch = /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(apiPath)
          if (prMatch && req.method === "GET") {
            const prUrl = `${parsed.origin}/${prMatch[1]}/${prMatch[2]}/pull/${prMatch[3]}`
            calls.push({ cwd: "", args: ["pr", "view", prUrl] })
            if (state.viewError) {
              return Response.json({ message: state.viewError }, { status: 500 })
            }
            const view = viewForUrl(prUrl)
            viewByHeadSha.set(view.headRefOid, view)
            const merged = view.state === "MERGED"
            return Response.json({
              number: Number(prMatch[3]),
              html_url: prUrl,
              state: view.state === "OPEN" ? "open" : "closed",
              draft: Boolean(view.isDraft),
              merged,
              merged_at: merged ? "2026-12-23T00:00:00Z" : null,
              head: { sha: view.headRefOid },
              base: { ref: view.baseRefName ?? "main" },
            })
          }

          const reviewsMatch = /^repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(apiPath)
          if (reviewsMatch && req.method === "GET") {
            const prUrl = `${parsed.origin}/${reviewsMatch[1]}/${reviewsMatch[2]}/pull/${reviewsMatch[3]}`
            const view = viewForUrl(prUrl)
            const reviews = (view.reviews ?? []).map((item) => ({
              id: item.id,
              user: item.author ? { login: (item.author as { login?: string }).login } : null,
              author_association: item.authorAssociation,
              state: item.state,
              body: item.body,
              submitted_at: item.submittedAt,
            }))
            return Response.json(reviews)
          }

          const checkRunsMatch = /^repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/check-runs$/.exec(apiPath)
          if (checkRunsMatch && req.method === "GET") {
            const sha = decodeURIComponent(checkRunsMatch[3]!)
            const view = viewByHeadSha.get(sha)
            const runs = (view?.statusCheckRollup ?? [])
              .filter((item) => item.__typename !== "StatusContext" && Boolean(item.name))
              .map((item) => ({
                id: item.databaseId ?? item.id,
                name: item.name,
                status: item.status,
                conclusion: item.conclusion,
                html_url: item.detailsUrl,
                details_url: item.detailsUrl,
              }))
            return Response.json({ check_runs: runs })
          }

          const statusMatch = /^repos\/([^/]+)\/([^/]+)\/commits\/([^/]+)\/status$/.exec(apiPath)
          if (statusMatch && req.method === "GET") {
            const sha = decodeURIComponent(statusMatch[3]!)
            const view = viewByHeadSha.get(sha)
            const statuses = (view?.statusCheckRollup ?? [])
              .filter((item) => item.__typename === "StatusContext" || (!item.name && Boolean(item.context)))
              .map((item) => ({
                id: item.id,
                context: item.context,
                state: item.state,
                target_url: item.targetUrl,
              }))
            return Response.json({ statuses })
          }

          const jobLogMatch = /^repos\/([^/]+)\/([^/]+)\/actions\/jobs\/([^/]+)\/logs$/.exec(apiPath)
          if (jobLogMatch && req.method === "GET") {
            const jobId = decodeURIComponent(jobLogMatch[3]!)
            calls.push({ cwd: "", args: ["run", "view", "--job", jobId] })
            const log = state.logs?.[jobId]
            if (log === undefined) return new Response("Not Found", { status: 404 })
            return new Response(log, { status: 200 })
          }

          const runJobsMatch = /^repos\/([^/]+)\/([^/]+)\/actions\/runs\/([^/]+)\/jobs$/.exec(apiPath)
          if (runJobsMatch && req.method === "GET") {
            const runId = decodeURIComponent(runJobsMatch[3]!)
            const hasLog = state.logs && runId in state.logs
            return Response.json({
              jobs: hasLog ? [{ id: runId, status: "completed", conclusion: "failure" }] : [],
            })
          }

          return Response.json({ message: "Not Found" }, { status: 404 })
        },
      })

      const url = `http://127.0.0.1:${server.port}`
      const handle: FakeGhHandle = {
        url,
        setState: async (next) => {
          state = next
          viewByHeadSha.clear()
        },
        readCalls: async () => [...calls],
        clearCalls: async () => {
          calls.length = 0
        },
      }
      return { server, handle }
    }),
    ({ server }) => Effect.sync(() => server.stop(true)),
  ).pipe(Effect.map(({ handle }) => handle))

const makeTestGitHostLayer = (gh: FakeGhHandle) =>
  Layer.effect(
    GitHost.Service,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const normalized = normalizeHostUrl(gh.url)
      if (Result.isFailure(normalized)) throw new Error(normalized.failure)
      const conn = { id: Task.GitHostConnectionID.make("ghc_test"), ...normalized.success }
      return GitHost.Service.of({
        target: () => Effect.die("unused"),
        tracker: () => Effect.die("unused"),
        jira: {
          read: () => Effect.die("unused"),
          file: () => Effect.die("unused"),
          comment: () => Effect.die("unused"),
        },
        issues: () => Effect.die("unused"),
        issue: () => Effect.die("unused"),
        file: () => Effect.die("unused"),
        resolve: (_directory, remote) =>
          Effect.succeed({
            host: "github" as const,
            connectionID: conn.id,
            url: gh.url,
            projectPath: remote?.includes("/web/") ? "acme/web" : "acme/widget",
          }),
        publish: (target, input) =>
          GitHub.publish(gh.url, TEST_GH_TOKEN, {
            projectPath: target.projectPath,
            branch: input.branch,
            base: input.base,
            title: input.title,
            body: input.body,
            draft: input.draft,
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.mapError((error) => new GitHost.Error({ reason: error.message })),
          ),
        merged: (dep) => {
          if (!dep.pullRequest) return Effect.succeed(false)
          const parsed = GitHub.parsePullRequestUrl(dep.pullRequest.url, [conn])
          if (!parsed) return Effect.succeed(false)
          return GitHub.merged(gh.url, TEST_GH_TOKEN, parsed.projectPath, parsed.number).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.orElseSucceed(() => false),
          )
        },
        readerFor: (url) => {
          const parsed = GitHub.parsePullRequestUrl(url, [conn])
          if (!parsed) return Effect.succeed(undefined)
          return Effect.succeed(
            PullRequestHost.githubReader({
              connectionUrl: gh.url,
              token: TEST_GH_TOKEN,
              projectPath: parsed.projectPath,
              number: parsed.number,
              http,
            }),
          )
        },
        connections: {
          list: Effect.succeed([]),
          create: () => Effect.fail(new GitHost.Error({ reason: "not implemented in test" })),
          update: () => Effect.fail(new GitHost.Error({ reason: "not implemented in test" })),
          remove: () => Effect.void,
        },
      })
    }),
  )

const buildTaskLayer = (options: {
  readonly globalRoot: string
  readonly flagOverrides: string
  readonly sessionService: Session.Interface
  readonly gh: FakeGhHandle
  readonly dbPath?: string
}) => {
  const globalLayer = makeGlobalLayer(options.globalRoot)
  return AppNodeBuilder.build(LayerNode.group([Task.node, RegisteredProject.node, Database.node]), [
    Global.node.replace(globalLayer),
    ...(options.dbPath
      ? [Database.node.replace(Database.layer({ path: options.dbPath }).pipe(Layer.provide(globalLayer)))]
      : []),
    GitHost.node.replace(makeTestGitHostLayer(options.gh).pipe(Layer.provide(AppNodeBuilder.build(httpClient)))),
    Session.node.replace(Layer.succeed(Session.Service, options.sessionService)),
    Job.node.replace(Layer.succeed(Job.Service, makeFakeJobs())),
    Wiki.node.replace(Layer.succeed(Wiki.Service, makeFakeWiki())),
    Worktree.node.replace(Layer.succeed(Worktree.Service, makeTestWorktrees(path.join(options.globalRoot, "worktrees")))),
    LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, makeFlagLocationMap(options.flagOverrides))),
  ])
}

const setupHarness = (options: {
  readonly flagOverrides?: string
  readonly ghState?: FakeGhState
  readonly onPrompt: (event: PromptEvent, getTasks: () => Task.Interface) => Promise<void>
}) =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("opencode-pr-watch-")
    const globalRoot = path.join(tmp.path, "global")
    const repoRoot = path.join(tmp.path, "git")
    yield* Effect.promise(() => fs.mkdir(globalRoot, { recursive: true }))
    yield* Effect.promise(() => fs.mkdir(repoRoot, { recursive: true }))
    const repo = yield* Effect.promise(() => gitRemote(repoRoot))
    const gh = yield* setupFakeGh(tmp.path, options.ghState)
    let tasksRef: Task.Interface | undefined
    const fakeSessions = makeFakeSessionService((event) => options.onPrompt(event, () => tasksRef!))
    const layer = buildTaskLayer({
      globalRoot,
      flagOverrides: options.flagOverrides ?? "task_pr_watch,-wiki_proactive",
      sessionService: fakeSessions.service,
      gh,
    })
    return {
      tmp: tmp.path,
      globalRoot,
      repo,
      gh,
      fakeSessions,
      layer,
      bindTasks: (tasks: Task.Interface) => {
        tasksRef = tasks
      },
    }
  })

const withFakeGhEnv = <A, E, R>(_gh: FakeGhHandle, body: () => Effect.Effect<A, E, R>) => body()

describe("task PR watch integration", () => {
  it.live("1. passing PR stays open in watch with no fix triggered", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "feature.txt"), `v${promptCount}\n`)
          event.setAssistantText("Implemented feature.")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Add feature" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          expect(published.repositories[0]?.pullRequest?.state).toBe("open")
          const headSha = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: headSha,
                baseRefName: "main",
                statusCheckRollup: [{ __typename: "CheckRun", databaseId: 1, name: "test", status: "COMPLETED", conclusion: "SUCCESS" }],
                reviews: [],
              },
            }),
          )

          yield* tasks.watchOnce({ force: true })
          const after = yield* tasks.get(created.id)
          expect(after.status).toBe("done")
          expect(after.repositories[0]?.pullRequest?.state).toBe("open")
          expect(after.repositories[0]?.pullRequest?.checks).toBe("passing")
          expect(after.repositories[0]?.pullRequest?.needsAttention).toBe(false)
          expect(after.repositories[0]?.pullRequest?.checkedAt).toBeDefined()
          expect(promptCount).toBe(1)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("2a. direct task: pending -> failing -> fixed on same branch without force push or second PR", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "feature.txt"), `v${promptCount}\n`)
          event.setAssistantText(`Done pass ${promptCount}`)
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Direct fixable task" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))

          // Pending check does not trigger a fix.
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [{ __typename: "CheckRun", databaseId: 10, name: "unit", status: "IN_PROGRESS", conclusion: null }],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          expect((yield* tasks.get(created.id)).repositories[0]?.pullRequest?.checks).toBe("pending")
          expect(promptCount).toBe(1)

          // Failing check triggers a direct PR fix with delimited failure log.
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  {
                    __typename: "CheckRun",
                    databaseId: 10,
                    name: "unit",
                    status: "COMPLETED",
                    conclusion: "FAILURE",
                    detailsUrl: "https://github.com/acme/widget/actions/runs/50/job/10",
                  },
                ],
                reviews: [],
              },
              logs: { "10": "FAIL src/app.test.ts: expected 2 got 1" },
            }),
          )
          yield* tasks.watchOnce({ force: true })

          const fixed = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return promptCount >= 2 && current.status === "done" ? current : undefined
            }),
          )
          const sha2 = yield* Effect.promise(() => gitOut(fixed.worktree!, "rev-parse", "HEAD"))
          expect(sha2).not.toBe(sha1)
          // Verify remote branch has sha2 with sha1 as parent (fast-forward push, not force).
          const remoteSha = yield* Effect.promise(() =>
            gitOut(path.join(harness.repo.root, "origin.git"), "rev-parse", `refs/heads/${fixed.repositories[0]?.branch}`),
          )
          const remoteParent = yield* Effect.promise(() =>
            gitOut(path.join(harness.repo.root, "origin.git"), "rev-parse", `refs/heads/${fixed.repositories[0]?.branch}^`),
          )
          expect(remoteSha).toBe(sha2)
          expect(remoteParent).toBe(sha1)
          expect(fixed.repositories[0]?.pullRequest?.checks).toBe("pending")

          // Verify fix prompt had untrusted delimiter + failure log.
          expect(harness.fakeSessions.prompts.length).toBe(2)
          expect(harness.fakeSessions.prompts[1]!.text).toContain('<untrusted-check-log name="unit">')
          expect(harness.fakeSessions.prompts[1]!.text).toContain("expected 2 got 1")

          // Verify gh pr create was called only once.
          const calls = yield* Effect.promise(() => harness.gh.readCalls())
          const creates = calls.filter((call) => call.args[0] === "pr" && call.args[1] === "create")
          expect(creates.length).toBe(1)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("2b. orchestrated task: failing check resumes orchestrator in qa stage and pushes fix", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event, getTasks) => {
          promptCount++
          const tasks = getTasks()
          if (promptCount === 1) {
            await fs.writeFile(path.join(event.directory, "orch.txt"), "initial\n")
            await Effect.runPromise(
              tasks.orchestration.submitPlan(event.sessionID, { plan: "The plan", mode: "direct", subtasks: [] }),
            )
            await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "implement"))
            await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "review"))
            await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "qa"))
            await Effect.runPromise(
              tasks.orchestration.finish(event.sessionID, { status: "ready", report: "STATUS: READY\nAll green" }),
            )
            return
          }
          // PR fix round: orchestrator is resumed in QA stage and calls task_finish.
          await fs.writeFile(path.join(event.directory, "orch.txt"), "fixed\n")
          await Effect.runPromise(
            tasks.orchestration.finish(event.sessionID, { status: "ready", report: "STATUS: READY\nFixed CI" }),
          )
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoApprovePlan: true, autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Orchestrated PR fix" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "orchestrated" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))

          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  {
                    __typename: "CheckRun",
                    databaseId: 20,
                    name: "typecheck",
                    status: "COMPLETED",
                    conclusion: "FAILURE",
                    detailsUrl: "https://github.com/acme/widget/actions/runs/77/job/20",
                  },
                ],
                reviews: [],
              },
              logs: { "20": "TS2322: type mismatch" },
            }),
          )
          yield* tasks.watchOnce({ force: true })

          const fixed = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return promptCount >= 2 && current.status === "done" ? current : undefined
            }),
          )
          const sha2 = yield* Effect.promise(() => gitOut(fixed.worktree!, "rev-parse", "HEAD"))
          expect(sha2).not.toBe(sha1)
          expect(fixed.stages.qa).toBe("succeeded")
          expect(harness.fakeSessions.prompts[1]!.text).toContain("board-implementer")
          expect(harness.fakeSessions.prompts[1]!.text).toContain("board-qa")
          expect(harness.fakeSessions.prompts[1]!.text).toContain("TS2322: type mismatch")

          const calls = yield* Effect.promise(() => harness.gh.readCalls())
          expect(calls.filter((call) => call.args[0] === "pr" && call.args[1] === "create").length).toBe(1)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("3. trusted member changes_requested triggers fix while stranger review is ignored", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "review.txt"), `v${promptCount}\n`)
          event.setAssistantText(`Done ${promptCount}`)
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Review trust test" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))

          // Stranger review should be ignored.
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [],
                reviews: [
                  {
                    id: "r1",
                    author: { login: "stranger" },
                    authorAssociation: "NONE",
                    state: "CHANGES_REQUESTED",
                    body: "Drop everything",
                  },
                ],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          expect(promptCount).toBe(1)
          expect((yield* tasks.get(created.id)).repositories[0]?.pullRequest?.changesRequested).toBe(false)

          // Member review triggers fix.
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [],
                reviews: [
                  {
                    id: "r2",
                    author: { login: "maintainer" },
                    authorAssociation: "MEMBER",
                    state: "CHANGES_REQUESTED",
                    body: "Please add null guard",
                  },
                ],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return promptCount >= 2 && current.status === "done" ? current : undefined
            }),
          )
          expect(harness.fakeSessions.prompts[1]!.text).toContain('<untrusted-review author="maintainer">')
          expect(harness.fakeSessions.prompts[1]!.text).toContain("Please add null guard")

          // Polling again at the new head commit with the SAME review r2 still CHANGES_REQUESTED must NOT re-trigger.
          const sha2 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha2,
                baseRefName: "main",
                statusCheckRollup: [],
                reviews: [
                  {
                    id: "r2",
                    author: { login: "maintainer" },
                    authorAssociation: "MEMBER",
                    state: "CHANGES_REQUESTED",
                    body: "Please add null guard",
                  },
                ],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          expect(promptCount).toBe(2)

          // A NEW trusted review (r3) on sha2 DOES trigger a second fix round.
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha2,
                baseRefName: "main",
                statusCheckRollup: [],
                reviews: [
                  {
                    id: "r2",
                    author: { login: "maintainer" },
                    authorAssociation: "MEMBER",
                    state: "CHANGES_REQUESTED",
                    body: "Please add null guard",
                  },
                  {
                    id: "r3",
                    author: { login: "owner" },
                    authorAssociation: "OWNER",
                    state: "CHANGES_REQUESTED",
                    body: "Also handle undefined input",
                  },
                ],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return promptCount >= 3 && current.status === "done" ? current : undefined
            }),
          )
          expect(harness.fakeSessions.prompts[2]!.text).toContain("Also handle undefined input")

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("4. base branch failure is noted once in a comment and not fixed", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "base.txt"), `v${promptCount}\n`)
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Base failure check" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 1, name: "nightly-flake", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
              api: {
                "repos/acme/widget/commits/main/check-runs?filter=latest&per_page=100": {
                  check_runs: [{ name: "nightly-flake", status: "completed", conclusion: "failure" }],
                },
              },
            }),
          )

          yield* tasks.watchOnce({ force: true })
          yield* tasks.watchOnce({ force: true })
          const comments = yield* tasks.comments(created.id)
          const baseNotes = comments.filter((comment) => comment.body.includes("nightly-flake"))
          expect(baseNotes.length).toBe(1)
          expect(promptCount).toBe(1)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("5. stops after 3 automatic fix rounds with one comment and needsAttention true", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "rounds.txt"), `v${promptCount}\n`)
          event.setAssistantText(`Attempt ${promptCount}`)
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Three rounds limit" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )

          for (let round = 1; round <= 3; round++) {
            const sha = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
            yield* Effect.promise(() =>
              harness.gh.setState({
                defaultView: {
                  state: "OPEN",
                  isDraft: false,
                  headRefOid: sha,
                  baseRefName: "main",
                  statusCheckRollup: [
                    { __typename: "CheckRun", databaseId: round, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                  ],
                  reviews: [],
                },
              }),
            )
            const expectedPrompts = round + 1
            yield* tasks.watchOnce({ force: true })
            yield* Effect.promise(() =>
              waitFor(async () => {
                const current = await Effect.runPromise(tasks.get(created.id))
                return promptCount >= expectedPrompts && current.status === "done" ? current : undefined
              }),
            )
          }

          // 4th failure hits the cap.
          const sha4 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha4,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 4, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          yield* tasks.watchOnce({ force: true })

          const stopped = yield* tasks.get(created.id)
          expect(stopped.status).toBe("done")
          expect(stopped.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect(promptCount).toBe(4) // 1 initial + 3 fix rounds, no 4th round
          const comments = yield* tasks.comments(created.id)
          const attentionComments = comments.filter((comment) => comment.body.includes("3 automatic"))
          expect(attentionComments.length).toBe(1)
          expect(attentionComments[0]!.body).toContain("unit")

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("6. restart between reading and fixing picks up the fix once without reacting twice", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped("opencode-pr-watch-restart-")
      const globalRoot = path.join(tmp.path, "global")
      const repoRoot = path.join(tmp.path, "git")
      yield* Effect.promise(() => fs.mkdir(globalRoot, { recursive: true }))
      yield* Effect.promise(() => fs.mkdir(repoRoot, { recursive: true }))
      const repo = yield* Effect.promise(() => gitRemote(repoRoot))
      const gh = yield* setupFakeGh(tmp.path)

      yield* withFakeGhEnv(gh, () =>
        Effect.gen(function* () {
          // Instance A: publish the task, then enqueue a fix in DB (phase: fixing, status: queued) as watchOnce does.
          let promptCountA = 0
          const sessionsA = makeFakeSessionService(async (event) => {
            promptCountA++
            await fs.writeFile(path.join(event.directory, "restart.txt"), `A${promptCountA}\n`)
            event.setAssistantText("Initial A")
          })
          const dbPath = path.join(globalRoot, "restart.sqlite")
          const layerA = buildTaskLayer({
            globalRoot,
            flagOverrides: "task_pr_watch,-wiki_proactive",
            sessionService: sessionsA.service,
            gh,
            dbPath,
          })

          const { taskId, worktree, sha1 } = yield* Effect.gen(function* () {
            const tasks = yield* Task.Service
            yield* tasks.configure({ autoPublish: true })
            const created = yield* tasks.create({ directory: repo.source, title: "Restart recovery task" })
            const runner = yield* Effect.forkScoped(tasks.run)
            yield* tasks.start(created.id, { run: "direct" })
            const published = yield* Effect.promise(() =>
              waitFor(async () => {
                const current = await Effect.runPromise(tasks.get(created.id))
                return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
              }),
            )
            yield* Fiber.interrupt(runner)
            const headSha = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
            yield* Effect.promise(() =>
              gh.setState({
                defaultView: {
                  state: "OPEN",
                  isDraft: false,
                  headRefOid: headSha,
                  baseRefName: "main",
                  statusCheckRollup: [
                    { __typename: "CheckRun", databaseId: 99, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                  ],
                  reviews: [],
                },
              }),
            )
            // Instance A reads the failing PR via real watchOnce (persisting phase: "fixing" + status: "queued")
            // while runner is already stopped, simulating a server crash right between reading and fixing.
            yield* tasks.watchOnce({ force: true })
            const queued = yield* tasks.get(created.id)
            expect(queued.status).toBe("queued")
            return { taskId: created.id, worktree: published.worktree!, sha1: headSha }
          }).pipe(Effect.scoped, Effect.provide(layerA))

          expect(promptCountA).toBe(1)

          // Instance B: fresh Task.Service on the SAME SQLite DB picks up the queued fix and finishes it once.
          let promptCountB = 0
          const sessionsB = makeFakeSessionService(async (event) => {
            promptCountB++
            await fs.writeFile(path.join(event.directory, "restart.txt"), `B${promptCountB}\n`)
            event.setAssistantText("Fixed in B")
          })
          // Pre-populate session record in B for the existing task's sessionID.
          const layerB = buildTaskLayer({
            globalRoot,
            flagOverrides: "task_pr_watch,-wiki_proactive",
            sessionService: sessionsB.service,
            gh,
            dbPath,
          })

          yield* Effect.gen(function* () {
            const tasks = yield* Task.Service
            const existing = yield* tasks.get(taskId)
            sessionsB.records.set(existing.sessionID!, {
              id: existing.sessionID!,
              directory: worktree,
              agent: "board-direct",
              messages: [{ type: "user", text: "prior" }],
            })
            const runner = yield* Effect.forkScoped(tasks.run)
            yield* Effect.promise(() =>
              waitFor(async () => {
                const current = await Effect.runPromise(tasks.get(taskId))
                return promptCountB >= 1 && current.status === "done" ? current : undefined
              }),
            )
            // Poll again with the old sha1: must NOT react a second time.
            yield* tasks.watchOnce({ force: true })
            expect(promptCountB).toBe(1)
            const sha2 = yield* Effect.promise(() => gitOut(worktree, "rev-parse", "HEAD"))
            expect(sha2).not.toBe(sha1)
            yield* Fiber.interrupt(runner)
          }).pipe(Effect.scoped, Effect.provide(layerB))
        }),
      )
    }),
  )

  it.live("7 & 8. merged and closed PRs update state and stop watching (no further gh calls)", () =>
    Effect.gen(function* () {
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          await fs.writeFile(path.join(event.directory, "done.txt"), "ok\n")
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const t1 = yield* tasks.create({ directory: harness.repo.source, title: "Merged PR task" })
          const t2 = yield* tasks.create({ directory: harness.repo.source, title: "Closed PR task" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(t1.id, { run: "direct" })
          yield* tasks.start(t2.id, { run: "direct" })

          const [p1, p2] = yield* Effect.promise(() =>
            waitFor(async () => {
              const a = await Effect.runPromise(tasks.get(t1.id))
              const b = await Effect.runPromise(tasks.get(t2.id))
              return a.status === "done" && a.repositories[0]?.pullRequest && b.status === "done" && b.repositories[0]?.pullRequest
                ? ([a, b] as const)
                : undefined
            }),
          )

          yield* Effect.promise(() =>
            harness.gh.setState({
              views: {
                [p1.repositories[0]?.pullRequest!.url]: { state: "MERGED", isDraft: false, headRefOid: "m1", baseRefName: "main" },
                [p2.repositories[0]?.pullRequest!.url]: { state: "CLOSED", isDraft: false, headRefOid: "c1", baseRefName: "main" },
              },
            }),
          )

          yield* tasks.watchOnce({ force: true })
          expect((yield* tasks.get(t1.id)).repositories[0]?.pullRequest?.state).toBe("merged")
          expect((yield* tasks.get(t2.id)).repositories[0]?.pullRequest?.state).toBe("closed")

          yield* Effect.promise(() => harness.gh.clearCalls())
          yield* tasks.watchOnce({ force: true })
          const callsAfter = yield* Effect.promise(() => harness.gh.readCalls())
          expect(callsAfter).toEqual([])

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("9a. fast-forwardable remote commit is pulled in before pushing fix without force", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, `work-${promptCount}.txt`), `v${promptCount}\n`)
          event.setAssistantText(`Done ${promptCount}`)
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "FF remote commit" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )

          // Someone else clones the bare remote, checks out the PR branch, and pushes a new commit.
          const other = path.join(harness.tmp, "other-clone")
          yield* Effect.promise(async () => {
            await git(harness.tmp, "clone", harness.repo.remote, other)
            await fs.appendFile(
              path.join(other, ".git", "config"),
              "[user]\n\temail = collab@test.local\n\tname = Collab\n[commit]\n\tgpgsign = false\n",
            )
            await git(other, "checkout", published.repositories[0]?.branch!)
            await fs.writeFile(path.join(other, "teammate.txt"), "from teammate\n")
            await git(other, "add", "teammate.txt")
            await git(other, "commit", "-m", "teammate commit")
            await git(other, "push", "origin", published.repositories[0]?.branch!)
          })
          const teammateSha = yield* Effect.promise(() => gitOut(other, "rev-parse", "HEAD"))

          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: teammateSha,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 5, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })

          yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return promptCount >= 2 && current.status === "done" ? current : undefined
            }),
          )

          const remoteParent = yield* Effect.promise(() =>
            gitOut(path.join(harness.repo.root, "origin.git"), "rev-parse", `refs/heads/${published.repositories[0]?.branch}^`),
          )
          expect(remoteParent).toBe(teammateSha)
          const teammateText = yield* Effect.promise(() =>
            Bun.file(path.join(published.worktree!, "teammate.txt")).text(),
          )
          expect(teammateText).toBe("from teammate\n")

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("9b. diverged remote branch stops fixing, posts comment, sets needsAttention and stays done", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "div.txt"), `v${promptCount}\n`)
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Diverged branch" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )

          // Force-rewrite the remote branch from another clone so local and remote histories diverge.
          const other = path.join(harness.tmp, "div-clone")
          yield* Effect.promise(async () => {
            await git(harness.tmp, "clone", harness.repo.remote, other)
            await fs.appendFile(
              path.join(other, ".git", "config"),
              "[user]\n\temail = collab@test.local\n\tname = Collab\n[commit]\n\tgpgsign = false\n",
            )
            await git(other, "checkout", published.repositories[0]?.branch!)
            await fs.writeFile(path.join(other, "div.txt"), "rewritten\n")
            await git(other, "add", "div.txt")
            await git(other, "commit", "--amend", "-m", "amended by human")
            await git(other, "push", "--force", "origin", published.repositories[0]?.branch!)
          })
          const divergedSha = yield* Effect.promise(() => gitOut(other, "rev-parse", "HEAD"))

          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: divergedSha,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 6, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })

          const stopped = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest?.needsAttention ? current : undefined
            }),
          )
          expect(stopped.status).toBe("done")
          expect(stopped.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect(promptCount).toBe(1) // Never ran a second prompt once divergence was detected.
          const comments = yield* tasks.comments(created.id)
          expect(comments.some((comment) => comment.body.toLowerCase().includes("diverged"))).toBe(true)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("10. missing worktree stops fixing, posts comment, sets needsAttention and stays done", () =>
    Effect.gen(function* () {
      let promptCount = 0
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          await fs.writeFile(path.join(event.directory, "gone.txt"), "v1\n")
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Worktree removed" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() => fs.rm(published.worktree!, { recursive: true, force: true }))

          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 7, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })

          const stopped = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest?.needsAttention ? current : undefined
            }),
          )
          expect(stopped.status).toBe("done")
          expect(stopped.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect(promptCount).toBe(1)
          const comments = yield* tasks.comments(created.id)
          expect(comments.some((comment) => comment.body.toLowerCase().includes("worktree"))).toBe(true)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("11. gh failure backs off nextPollAt and never fails the task", () =>
    Effect.gen(function* () {
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          await fs.writeFile(path.join(event.directory, "gherr.txt"), "v1\n")
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          const db = (yield* Database.Service).db
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "gh signed out" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )

          yield* Effect.promise(() => harness.gh.setState({ viewError: "not logged into any GitHub hosts" }))
          yield* tasks.watchOnce({ force: true })
          const row1 = yield* db.select().from(TaskTable).where(eq(TaskTable.id, created.id)).get().pipe(Effect.orDie)
          expect(row1?.status).toBe("done")
          expect(row1?.repositories[0]?.watch?.phase).toBe("watching")
          const errors1 = row1?.repositories[0]?.watch?.phase === "watching" ? row1.repositories[0].watch.errors : 0
          const next1 = row1?.repositories[0]?.watch?.phase === "watching" ? row1.repositories[0].watch.nextPollAt : 0
          expect(errors1).toBe(1)

          yield* tasks.watchOnce({ force: true })
          const row2 = yield* db.select().from(TaskTable).where(eq(TaskTable.id, created.id)).get().pipe(Effect.orDie)
          expect(row2?.status).toBe("done")
          const errors2 = row2?.repositories[0]?.watch?.phase === "watching" ? row2.repositories[0].watch.errors : 0
          const next2 = row2?.repositories[0]?.watch?.phase === "watching" ? row2.repositories[0].watch.nextPollAt : 0
          expect(errors2).toBe(2)
          expect(next2).toBeGreaterThan(next1)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("12. dependent task starts while parent PR is open and even while parent PR fix is active", () =>
    Effect.gen(function* () {
      let releaseParentFix: (() => void) | undefined
      let resolveFixStarted: (() => void) | undefined
      const fixStarted = new Promise<void>((resolve) => {
        resolveFixStarted = resolve
      })
      let parentId: Task.ID | undefined
      let parentPrompts = 0
      let childPrompts = 0

      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          const taskMeta = event.metadata?.task as { readonly id?: string } | undefined
          if (taskMeta?.id === parentId) {
            parentPrompts++
            if (parentPrompts === 1) {
              await fs.writeFile(path.join(event.directory, "parent.txt"), "v1\n")
              event.setAssistantText("Parent done")
              return
            }
            resolveFixStarted?.()
            await new Promise<void>((resolve) => {
              releaseParentFix = resolve
            })
            await fs.writeFile(path.join(event.directory, "parent.txt"), "v2\n")
            event.setAssistantText("Parent fixed")
            return
          }
          childPrompts++
          await fs.writeFile(path.join(event.directory, "child.txt"), "child\n")
          event.setAssistantText("Child done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const parent = yield* tasks.create({ directory: harness.repo.source, title: "Parent task" })
          parentId = parent.id
          const child = yield* tasks.create({
            directory: harness.repo.source,
            title: "Child dependent task",
            dependsOn: [parent.id],
          })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(parent.id, { run: "direct" })

          const publishedParent = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(parent.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(publishedParent.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 12, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )

          // Trigger parent's PR fix and wait until parent is actively running the fix.
          yield* tasks.watchOnce({ force: true })
          yield* Effect.promise(() => fixStarted)
          expect((yield* tasks.get(parent.id)).status).toBe("running")

          // Start dependent child WHILE parent's PR fix is running: child must start and finish without waiting!
          yield* tasks.start(child.id, { run: "direct" })
          const finishedChild = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(child.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          expect(childPrompts).toBe(1)
          expect(finishedChild.repositories[0]?.pullRequest?.url).toBeDefined()

          // Release parent fix so teardown is clean.
          releaseParentFix?.()
          yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(parent.id))
              return current.status === "done" ? current : undefined
            }),
          )
          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("13. flag task_pr_watch off leaves PR without state or watch and watchOnce does nothing", () =>
    Effect.gen(function* () {
      const harness = yield* setupHarness({
        flagOverrides: "-task_pr_watch,-wiki_proactive",
        onPrompt: async (event) => {
          await fs.writeFile(path.join(event.directory, "flagoff.txt"), "v1\n")
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          const db = (yield* Database.Service).db
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Flag off task" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          expect(published.repositories[0]?.pullRequest?.state).toBeUndefined()
          const row = yield* db.select().from(TaskTable).where(eq(TaskTable.id, created.id)).get().pipe(Effect.orDie)
          expect(row?.repositories[0]?.watch).toBeUndefined()

          yield* Effect.promise(() => harness.gh.clearCalls())
          yield* tasks.watchOnce({ force: true })
          expect(yield* Effect.promise(() => harness.gh.readCalls())).toEqual([])

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("14. legacy unwatched PR (no watch) and unsupported host PR are never watched", () =>
    Effect.gen(function* () {
      const harness = yield* setupHarness({
        ghState: { createUrl: "https://gitlab.example.com/group/proj/-/merge_requests/1" },
        onPrompt: async (event) => {
          await fs.writeFile(path.join(event.directory, "host.txt"), "v1\n")
          event.setAssistantText("Done")
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          const db = (yield* Database.Service).db
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const gitlabTask = yield* tasks.create({ directory: harness.repo.source, title: "GitLab MR task" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(gitlabTask.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(gitlabTask.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          expect(published.repositories[0]?.pullRequest?.url).toBe("https://gitlab.example.com/group/proj/-/merge_requests/1")
          expect(published.repositories[0]?.pullRequest?.state).toBeUndefined()
          const gitlabRow = yield* db
            .select()
            .from(TaskTable)
            .where(eq(TaskTable.id, gitlabTask.id))
            .get()
            .pipe(Effect.orDie)
          expect(gitlabRow?.repositories[0]?.watch).toBeUndefined()

          // Also create a legacy GitHub task row without a watch.
          const legacy = yield* tasks.create({ directory: harness.repo.source, title: "Legacy PR task" })
          yield* db
            .update(TaskTable)
            .set({
              status: "done",
              repositories: legacy.repositories.map(({ name, directory, projectID }) => ({
                name,
                directory,
                projectID,
                pullRequest: { url: "https://github.com/acme/widget/pull/999", number: 999 },
              })),
            })
            .where(eq(TaskTable.id, legacy.id))
            .run()
            .pipe(Effect.orDie)

          yield* Effect.promise(() => harness.gh.clearCalls())
          yield* tasks.watchOnce({ force: true })
          expect(yield* Effect.promise(() => harness.gh.readCalls())).toEqual([])

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("15. failed fix (direct session failure and orchestrator task_fail) stays done with comment and needsAttention", () =>
    Effect.gen(function* () {
      let directPrompts = 0
      let orchPrompts = 0
      let directId: Task.ID | undefined
      let orchId: Task.ID | undefined

      const harness = yield* setupHarness({
        onPrompt: async (event, getTasks) => {
          const taskMeta = event.metadata?.task as { readonly id?: string } | undefined
          if (taskMeta?.id === directId) {
            directPrompts++
            if (directPrompts === 1) {
              await fs.writeFile(path.join(event.directory, "d.txt"), "v1\n")
              event.setAssistantText("Direct initial")
              return
            }
            event.setOutcome("failed", "provider crashed")
            return
          }
          if (taskMeta?.id === orchId) {
            orchPrompts++
            const tasks = getTasks()
            if (orchPrompts === 1) {
              await fs.writeFile(path.join(event.directory, "o.txt"), "v1\n")
              await Effect.runPromise(
                tasks.orchestration.submitPlan(event.sessionID, { plan: "Plan", mode: "direct", subtasks: [] }),
              )
              await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "implement"))
              await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "review"))
              await Effect.runPromise(tasks.orchestration.stage(event.sessionID, "qa"))
              await Effect.runPromise(
                tasks.orchestration.finish(event.sessionID, { status: "ready", report: "STATUS: READY\nInitial QA" }),
              )
              return
            }
            await Effect.runPromise(tasks.orchestration.fail(event.sessionID, "Cannot safely fix flaky external test"))
          }
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoApprovePlan: true, autoPublish: true })
          const d = yield* tasks.create({ directory: harness.repo.source, title: "Direct failing fix" })
          const o = yield* tasks.create({ directory: harness.repo.source, title: "Orch failing fix" })
          directId = d.id
          orchId = o.id

          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(d.id, { run: "direct" })
          yield* tasks.start(o.id, { run: "orchestrated" })

          const [pd, po] = yield* Effect.promise(() =>
            waitFor(async () => {
              const a = await Effect.runPromise(tasks.get(d.id))
              const b = await Effect.runPromise(tasks.get(o.id))
              return a.status === "done" && a.repositories[0]?.pullRequest && b.status === "done" && b.repositories[0]?.pullRequest
                ? ([a, b] as const)
                : undefined
            }),
          )
          const shaD = yield* Effect.promise(() => gitOut(pd.worktree!, "rev-parse", "HEAD"))
          const shaO = yield* Effect.promise(() => gitOut(po.worktree!, "rev-parse", "HEAD"))

          yield* Effect.promise(() =>
            harness.gh.setState({
              views: {
                [pd.repositories[0]?.pullRequest!.url]: {
                  state: "OPEN",
                  isDraft: false,
                  headRefOid: shaD,
                  baseRefName: "main",
                  statusCheckRollup: [
                    { __typename: "CheckRun", databaseId: 31, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                  ],
                  reviews: [],
                },
                [po.repositories[0]?.pullRequest!.url]: {
                  state: "OPEN",
                  isDraft: false,
                  headRefOid: shaO,
                  baseRefName: "main",
                  statusCheckRollup: [
                    { __typename: "CheckRun", databaseId: 32, name: "e2e", status: "COMPLETED", conclusion: "FAILURE" },
                  ],
                  reviews: [],
                },
              },
            }),
          )

          yield* tasks.watchOnce({ force: true })

          const [afterD, afterO] = yield* Effect.promise(() =>
            waitFor(async () => {
              const a = await Effect.runPromise(tasks.get(d.id))
              const b = await Effect.runPromise(tasks.get(o.id))
              return directPrompts >= 2 &&
                orchPrompts >= 2 &&
                a.status === "done" &&
                b.status === "done" &&
                a.repositories[0]?.pullRequest?.needsAttention &&
                b.repositories[0]?.pullRequest?.needsAttention
                ? ([a, b] as const)
                : undefined
            }),
          )

          expect(afterD.status).toBe("done")
          expect(afterD.repositories[0]?.pullRequest?.url).toBe(pd.repositories[0]?.pullRequest?.url)
          expect(afterD.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect((yield* tasks.comments(d.id)).some((c) => c.body.includes("provider crashed"))).toBe(true)

          expect(afterO.status).toBe("done")
          expect(afterO.repositories[0]?.pullRequest?.url).toBe(po.repositories[0]?.pullRequest?.url)
          expect(afterO.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect(afterO.stages.qa).toBe("succeeded")
          expect((yield* tasks.comments(o.id)).some((c) => c.body.includes("Cannot safely fix flaky external test"))).toBe(
            true,
          )

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("16. stopping an active PR fix leaves the task published with comment and needsAttention", () =>
    Effect.gen(function* () {
      let promptCount = 0
      let releaseFix: (() => void) | undefined
      const fixStarted = new Promise<void>((resolve) => {
        releaseFix = resolve
      })
      const harness = yield* setupHarness({
        onPrompt: async (event) => {
          promptCount++
          if (promptCount === 1) {
            await fs.writeFile(path.join(event.directory, "stop.txt"), "v1\n")
            event.setAssistantText("Initial")
            return
          }
          releaseFix?.()
          await new Promise<void>(() => {})
        },
      })

      yield* withFakeGhEnv(harness.gh, () =>
        Effect.gen(function* () {
          const tasks = yield* Task.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoPublish: true })
          const created = yield* tasks.create({ directory: harness.repo.source, title: "Stop PR fix test" })
          const runner = yield* Effect.forkScoped(tasks.run)
          yield* tasks.start(created.id, { run: "direct" })

          const published = yield* Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && current.repositories[0]?.pullRequest ? current : undefined
            }),
          )
          const sha1 = yield* Effect.promise(() => gitOut(published.worktree!, "rev-parse", "HEAD"))
          yield* Effect.promise(() =>
            harness.gh.setState({
              defaultView: {
                state: "OPEN",
                isDraft: false,
                headRefOid: sha1,
                baseRefName: "main",
                statusCheckRollup: [
                  { __typename: "CheckRun", databaseId: 44, name: "unit", status: "COMPLETED", conclusion: "FAILURE" },
                ],
                reviews: [],
              },
            }),
          )
          yield* tasks.watchOnce({ force: true })
          yield* Effect.promise(() => fixStarted)

          const stopped = yield* tasks.stop(created.id)
          expect(stopped.status).toBe("done")
          expect(stopped.repositories[0]?.pullRequest?.url).toBe(published.repositories[0]?.pullRequest?.url)
          expect(stopped.repositories[0]?.pullRequest?.needsAttention).toBe(true)
          expect((yield* tasks.comments(created.id)).some((c) => c.body.includes("stopped"))).toBe(true)

          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer)),
      )
    }),
  )

  it.live("only the repositories a task changes get a worktree, a branch and a pull request", () =>
    Effect.gen(function* () {
      const seen: Array<{ readonly text: string; readonly folders: ReadonlyArray<string>; readonly started: string }> = []
      const harness = yield* setupHarness({
        onPrompt: async (event, getTasks) => {
          const text = event.text
          const both = text.includes("Change both")
          seen.push({
            text,
            folders: (await fs.readdir(event.directory)).toSorted(),
            started: await Effect.runPromise(getTasks().orchestration.checkout(event.sessionID, "source-2")).then(
              (made) => gitOut(made.directory, "log", "-1", "--format=%s"),
            ),
          })
          await fs.writeFile(path.join(event.directory, "source-2", "page.txt"), "v1\n")
          if (both) {
            await Effect.runPromise(getTasks().orchestration.checkout(event.sessionID, "source"))
            await fs.writeFile(path.join(event.directory, "source", "api.txt"), "v1\n")
          }
          event.setAssistantText("Done")
        },
      })
      const web = yield* Effect.promise(async () => {
        const root = path.join(harness.tmp, "web")
        await fs.mkdir(root, { recursive: true })
        const repo = await gitRemote(root)
        await ownHistory(repo.source)
        // The base branch moved on in the remote after the person last pulled it.
        await git(repo.source, "switch", "-c", "develop")
        await git(repo.source, "commit", "--allow-empty", "-m", "ahead on develop")
        await git(repo.source, "push", "origin", "develop")
        await git(repo.source, "switch", "main")
        await git(repo.source, "branch", "-f", "develop", "main")
        return repo
      })

      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const registry = yield* RegisteredProject.Service
        harness.bindTasks(tasks)
        yield* tasks.configure({ autoPublish: true })
        const project = yield* registry.create({
          name: "Shop",
          description: "The shop's API and site.",
          repositories: [{ directory: harness.repo.source }, { directory: web.source, base: "develop" }],
        })
        expect(project.repositories.map((entry) => [entry.name, entry.base])).toEqual([
          ["source", "main"],
          ["source-2", "develop"],
        ])
        const runner = yield* Effect.forkScoped(tasks.run)
        const finish = (title: string) =>
          Effect.gen(function* () {
            const created = yield* tasks.create({ project: project.id, title })
            yield* tasks.start(created.id, { run: "direct" })
            return yield* Effect.promise(() =>
              waitFor(async () => {
                const current = await Effect.runPromise(tasks.get(created.id))
                if (current.status === "failed") throw new Error(current.error)
                return current.status === "done" ? current : undefined
              }),
            )
          })

        const one = yield* finish("Change the page")
        // The folder starts empty, and the repository the task never asked for stays without a worktree or a branch.
        expect(seen[0]?.folders).toEqual([])
        expect(one.repositories.map((entry) => entry.worktree && path.basename(entry.worktree))).toEqual([
          undefined,
          "source-2",
        ])
        expect(yield* Effect.promise(() => gitOut(harness.repo.source, "branch", "--list", "opencode/*"))).toBe("")
        expect(seen[0]?.started).toBe("ahead on develop")
        expect(seen[0]?.text).toContain("Project: Shop. The shop's API and site.")
        expect(seen[0]?.text).toContain(
          `source: \`${project.repositories[0]?.directory}\` (the person's checkout: read only) · base branch \`main\``,
        )
        expect(seen[0]?.text).toContain(`source-2: \`${project.repositories[1]?.directory}\``)
        expect(one.repositories.map((entry) => entry.selected)).toEqual([false, true])
        expect(one.repositories[0]?.pullRequest).toBeUndefined()
        expect(one.repositories[1]?.pullRequest?.url).toContain("/acme/web/pull/")

        const both = yield* finish("Change both")
        expect(both.repositories.map((entry) => entry.pullRequest?.url.replace(/^.*\/(acme\/\w+)\/.*$/, "$1"))).toEqual([
          "acme/widget",
          "acme/web",
        ])
        // Asked for from an ordinary Session in one of the repositories, the task is the project's.
        expect((yield* tasks.create({ directory: web.source, title: "From a Session" })).project).toBe(project.id)
        expect((yield* tasks.list({ directory: harness.repo.source })).length).toBe(3)
        yield* Fiber.interrupt(runner)
      }).pipe(Effect.provide(harness.layer))
    }),
  )

  for (const approval of ["at once", "by the person"] as const)
    it.live(`a plan approved ${approval} gives worktrees only to the repositories it changes`, () =>
      Effect.gen(function* () {
        const folders: Array<ReadonlyArray<string>> = []
        const harness = yield* setupHarness({
          onPrompt: async (event, getTasks) => {
            const board = getTasks().orchestration
            const list = async () => folders.push((await fs.readdir(event.directory)).toSorted())
            await list()
            if (folders.length === 1) {
              await Effect.runPromise(
                board.submitPlan(event.sessionID, {
                  plan: "The plan",
                  mode: "split",
                  subtasks: [{ id: "S1", title: "The page" }],
                  repositories: ["source-2"],
                }),
              )
              await list()
              if (approval === "by the person") return
            }
            await fs.writeFile(path.join(event.directory, "source-2", "page.txt"), "v1\n")
            await Effect.runPromise(board.updateSubtask(event.sessionID, { id: "S1", state: "implementing" }))
            await Effect.runPromise(board.updateSubtask(event.sessionID, { id: "S1", state: "reviewing" }))
            await Effect.runPromise(board.commitSubtask(event.sessionID, "S1"))
            await Effect.runPromise(board.stage(event.sessionID, "qa"))
            await Effect.runPromise(board.finish(event.sessionID, { status: "ready", report: "STATUS: READY" }))
          },
        })
        const web = yield* Effect.promise(async () => {
          const root = path.join(harness.tmp, "web")
          await fs.mkdir(root, { recursive: true })
          const repo = await gitRemote(root)
          await ownHistory(repo.source)
          return repo
        })
        // What the person has not committed in the repository the plan leaves alone.
        yield* Effect.promise(() => fs.writeFile(path.join(harness.repo.source, "draft.txt"), "mine\n"))
        yield* Effect.gen(function* () {
          const tasks = yield* Task.Service
          const registry = yield* RegisteredProject.Service
          harness.bindTasks(tasks)
          yield* tasks.configure({ autoApprovePlan: approval === "at once", autoPublish: true })
          const project = yield* registry.create({
            repositories: [{ directory: harness.repo.source }, { directory: web.source }],
          })
          const runner = yield* Effect.forkScoped(tasks.run)
          const created = yield* tasks.create({ project: project.id, title: "Change the page" })
          yield* tasks.start(created.id, { run: "orchestrated" })
          const reached = (status: Task.Info["status"]) =>
            Effect.promise(() =>
              waitFor(async () => {
                const current = await Effect.runPromise(tasks.get(created.id))
                if (current.status === "failed") throw new Error(current.error)
                return current.status === status ? current : undefined
              }),
            )
          if (approval === "by the person") {
            const waiting = yield* reached("awaiting_plan")
            expect(waiting.repositories.map((entry) => entry.worktree)).toEqual([undefined, undefined])
            yield* tasks.approve(created.id)
          }
          const done = yield* reached("done")
          expect(folders).toEqual(approval === "at once" ? [[], ["source-2"]] : [[], [], ["source-2"]])
          expect(done.repositories.map((entry) => [entry.selected, Boolean(entry.pullRequest)])).toEqual([
            [false, false],
            [true, true],
          ])
          expect(
            yield* Effect.promise(() => gitOut(harness.repo.source, "branch", "--format=%(refname:short)")),
          ).toBe("main")
          expect(yield* Effect.promise(() => gitOut(harness.repo.source, "status", "--porcelain"))).toBe("?? draft.txt")
          yield* Fiber.interrupt(runner)
        }).pipe(Effect.provide(harness.layer))
      }),
    )

  it.live("failing checks in one of a task's pull requests are fixed in that repository alone", () =>
    Effect.gen(function* () {
      const prompts: Array<string> = []
      const harness = yield* setupHarness({
        onPrompt: async (event, getTasks) => {
          prompts.push(event.text)
          if (prompts.length === 1)
            for (const name of ["source", "source-2"])
              await Effect.runPromise(getTasks().orchestration.checkout(event.sessionID, name))
          for (const name of prompts.length === 1 ? ["source", "source-2"] : ["source-2"])
            await fs.writeFile(path.join(event.directory, name, "change.txt"), `v${prompts.length}\n`)
          event.setAssistantText("Done")
        },
      })
      const web = yield* Effect.promise(async () => {
        const root = path.join(harness.tmp, "web")
        await fs.mkdir(root, { recursive: true })
        const repo = await gitRemote(root)
        await ownHistory(repo.source)
        return repo
      })
      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const registry = yield* RegisteredProject.Service
        harness.bindTasks(tasks)
        yield* tasks.configure({ autoPublish: true })
        const project = yield* registry.create({
          repositories: [{ directory: harness.repo.source }, { directory: web.source }],
        })
        const runner = yield* Effect.forkScoped(tasks.run)
        const created = yield* tasks.create({ project: project.id, title: "Change both" })
        yield* tasks.start(created.id, { run: "direct" })
        const settled = (check: (task: Task.Info) => boolean) =>
          Effect.promise(() =>
            waitFor(async () => {
              const current = await Effect.runPromise(tasks.get(created.id))
              return current.status === "done" && check(current) ? current : undefined
            }),
          )
        const published = yield* settled((task) => task.repositories.every((entry) => entry.pullRequest))
        const heads = yield* Effect.promise(() =>
          Promise.all(published.repositories.map((entry) => gitOut(entry.worktree!, "rev-parse", "HEAD"))),
        )
        const view = (index: number, conclusion: string) => ({
          state: "OPEN" as const,
          isDraft: false,
          headRefOid: heads[index]!,
          baseRefName: "main",
          statusCheckRollup: [
            { __typename: "CheckRun", databaseId: index + 1, name: "test", status: "COMPLETED", conclusion },
          ],
          reviews: [],
        })
        yield* Effect.promise(() =>
          harness.gh.setState({
            views: {
              [published.repositories[0]!.pullRequest!.url]: view(0, "SUCCESS"),
              [published.repositories[1]!.pullRequest!.url]: view(1, "FAILURE"),
            },
          }),
        )
        yield* tasks.watchOnce({ force: true })
        const fixed = yield* settled(() => prompts.length === 2)
        expect(prompts[1]).toContain("Repository: `source-2/`")
        const after = yield* Effect.promise(() =>
          Promise.all(fixed.repositories.map((entry) => gitOut(entry.worktree!, "rev-parse", "HEAD"))),
        )
        expect(after[0]).toBe(heads[0]!)
        expect(after[1]).not.toBe(heads[1]!)
        expect(fixed.repositories[0]?.pullRequest?.checks).toBe("passing")
        yield* Fiber.interrupt(runner)
      }).pipe(Effect.provide(harness.layer))
    }),
  )
})
