export * as GitHost from "./git-host.js"

import { Clock, Context, DateTime, Effect, Layer, Result, Schema, Semaphore } from "effect"
import { HttpClient } from "effect/http"
import { ChildProcess } from "effect/process"
import { makeGlobalNode, type Node } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Integration } from "@opencode/schema/integration"
import { Task } from "@opencode/schema/task"
import { Credential } from "./credential.js"
import { KV } from "./kv.js"
import { GitHub } from "./git-host/github.js"
import { GitLab } from "./git-host/gitlab.js"
import {
  matchGitLabConnection,
  normalizeGitLabUrl,
  parseRemote,
  resolveSshHost,
  type NormalizedGitLabUrl,
} from "./git-host/remote.js"

export const GITLAB_INTEGRATION = Integration.ID.make("board.gitlab")
export const GITLAB_CONNECTIONS_KEY = "board:gitlab:connections"

export class UnconfiguredHostError extends Schema.TaggedError<UnconfiguredHostError>()(
  "GitHost.UnconfiguredHostError",
  {
    host: Schema.String,
    reason: Schema.String,
  },
) {
  override get message() {
    return this.reason
  }
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("GitHost.NotFoundError", {
  connectionID: Task.GitLabConnectionID,
}) {
  override get message() {
    return `GitLab connection not found: ${this.connectionID}`
  }
}

export class Error extends Schema.TaggedError<Error>()("GitHost.Error", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export type Target =
  | { readonly host: "github"; readonly hostname: string }
  | {
      readonly host: "gitlab"
      readonly connectionID: Task.GitLabConnectionID
      readonly url: string
      readonly projectPath: string
    }

export interface PublishInput {
  readonly directory: string
  readonly branch: string
  readonly base?: string
  readonly title: string
  readonly body: string
  readonly draft: boolean
}

export interface GitLabConnections {
  readonly list: Effect.Effect<ReadonlyArray<Task.GitLabConnection>>
  readonly create: (input: Task.GitLabConnectionCreateInput) => Effect.Effect<Task.GitLabConnection, Error>
  readonly update: (
    id: Task.GitLabConnectionID,
    input: Task.GitLabConnectionUpdateInput,
  ) => Effect.Effect<Task.GitLabConnection, NotFoundError | Error>
  readonly remove: (id: Task.GitLabConnectionID) => Effect.Effect<void, NotFoundError>
}

export interface Interface {
  readonly resolve: (directory: string, remoteUrl?: string) => Effect.Effect<Target, UnconfiguredHostError | Error>
  readonly publish: (target: Target, input: PublishInput) => Effect.Effect<Task.PullRequest, Error>
  readonly merged: (dep: Pick<Task.Info, "directory" | "pullRequest">) => Effect.Effect<boolean>
  readonly gitlab: GitLabConnections
}

export class Service extends Context.Service<Service, Interface>()("@opencode/GitHost") {}

const StoredGitLabConnection = Schema.Struct({
  id: Task.GitLabConnectionID,
  name: Schema.String,
  url: Schema.String,
  username: Schema.String,
  credentialID: Credential.ID,
  created: Schema.Finite,
  updated: Schema.Finite,
})
type StoredGitLabConnection = typeof StoredGitLabConnection.Type

const StoredGitLabConnections = Schema.Array(StoredGitLabConnection)
const isStoredGitLabConnections = Schema.is(StoredGitLabConnections)

type IndexedConnection = StoredGitLabConnection & NormalizedGitLabUrl

const toPublic = (entry: StoredGitLabConnection): Task.GitLabConnection => ({
  id: entry.id,
  name: entry.name,
  url: entry.url,
  username: entry.username,
  time: {
    created: DateTime.makeUnsafe(entry.created),
    updated: DateTime.makeUnsafe(entry.updated),
  },
})

const indexConnections = (entries: ReadonlyArray<StoredGitLabConnection>): ReadonlyArray<IndexedConnection> =>
  entries.flatMap((entry) => {
    const normalized = normalizeGitLabUrl(entry.url)
    return Result.isSuccess(normalized) ? [{ ...entry, ...normalized.success }] : []
  })

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const credentials = yield* Credential.Service
    const processes = yield* AppProcess.Service
    const http = yield* HttpClient.HttpClient
    const lock = yield* Semaphore.make(1)

    const readConnections = kv.get(GITLAB_CONNECTIONS_KEY).pipe(
      Effect.map((value): ReadonlyArray<StoredGitLabConnection> =>
        isStoredGitLabConnections(value) ? value : [],
      ),
    )

    const writeConnections = (entries: ReadonlyArray<StoredGitLabConnection>) =>
      kv.set(GITLAB_CONNECTIONS_KEY, entries)

    const readToken = (credentialID: Credential.ID) =>
      credentials.get(credentialID).pipe(
        Effect.flatMap((credential) =>
          credential?.value.type === "key"
            ? Effect.succeed(credential.value.key)
            : Effect.fail(new Error({ reason: "The saved GitLab token is missing. Update it in Settings › Board." })),
        ),
      )

    const originRemote = (directory: string) =>
      processes
        .run(ChildProcess.make("git", ["remote", "get-url", "origin"], { cwd: directory, extendEnv: true, stdin: "ignore" }))
        .pipe(
          Effect.mapError((error) => new Error({ reason: `git failed to start: ${error.message}` })),
          Effect.flatMap((result) => {
            const out = result.stdout.toString("utf8").trim()
            if (result.exitCode === 0 && out) return Effect.succeed(out)
            const err = result.stderr.toString("utf8").trim() || out
            return Effect.fail(new Error({ reason: `Could not read the origin remote: ${err}` }))
          }),
        )

    const resolve = Effect.fn("GitHost.resolve")(function* (directory: string, remoteUrl?: string) {
      const raw = remoteUrl ?? (yield* originRemote(directory))
      const parsed = parseRemote(raw)
      if (!parsed) return yield* new Error({ reason: "Could not understand the origin remote URL." })

      const effectiveHost =
        parsed.protocol === "ssh" ? yield* resolveSshHost(processes, directory, parsed.host) : parsed.host
      const hosts = effectiveHost === parsed.host ? [effectiveHost] : [effectiveHost, parsed.host]

      const indexed = indexConnections(yield* readConnections)
      for (const candidate of hosts) {
        const matched = matchGitLabConnection({ ...parsed, host: candidate }, indexed)
        if (matched) {
          return {
            host: "gitlab",
            connectionID: matched.connection.id,
            url: matched.connection.url,
            projectPath: matched.projectPath,
          } satisfies Target
        }
      }

      if (hosts.includes("github.com")) {
        return { host: "github", hostname: "github.com" } satisfies Target
      }

      for (const candidate of hosts) {
        if (yield* GitHub.signedIn(processes, directory, candidate)) {
          return { host: "github", hostname: candidate } satisfies Target
        }
      }

      return yield* new UnconfiguredHostError({
        host: effectiveHost,
        reason: `Cannot publish to ${effectiveHost}: this host is not configured. Add it in Settings › Board, or sign in with gh.`,
      })
    })

    const publish = Effect.fn("GitHost.publish")(function* (target: Target, input: PublishInput) {
      if (target.host === "github") {
        return yield* GitHub.publish(processes, input).pipe(
          Effect.mapError((error) => new Error({ reason: error.message })),
        )
      }

      const entries = yield* readConnections
      const connection = entries.find((entry) => entry.id === target.connectionID)
      if (!connection) {
        return yield* new Error({ reason: "The configured GitLab connection was removed." })
      }
      const token = yield* readToken(connection.credentialID)
      return yield* GitLab.publish(connection.url, token, {
        projectPath: target.projectPath,
        branch: input.branch,
        base: input.base,
        title: input.title,
        body: input.body,
        draft: input.draft,
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((error) => new Error({ reason: error.message })),
      )
    })

    const merged = Effect.fn("GitHost.merged")(function* (dep: Pick<Task.Info, "directory" | "pullRequest">) {
      const pr = dep.pullRequest
      if (!pr) return false
      if ((pr.host ?? "github") === "github") {
        return yield* GitHub.merged(processes, dep.directory, pr.url)
      }

      const entries = yield* readConnections
      const indexed = indexConnections(entries)
      const fromUrl = GitLab.parseMergeRequestUrl(pr.url, indexed)
      if (fromUrl) {
        return yield* readToken(fromUrl.connection.credentialID).pipe(
          Effect.flatMap((token) =>
            GitLab.merged(fromUrl.connection.url, token, fromUrl.projectPath, fromUrl.iid).pipe(
              Effect.provideService(HttpClient.HttpClient, http),
            ),
          ),
          Effect.orElseSucceed(() => false),
        )
      }

      const number = pr.number
      if (number === undefined) return false
      return yield* resolve(dep.directory).pipe(
        Effect.flatMap((target) => {
          if (target.host !== "gitlab") return Effect.succeed(false)
          const connection = entries.find((entry) => entry.id === target.connectionID)
          if (!connection) return Effect.succeed(false)
          return readToken(connection.credentialID).pipe(
            Effect.flatMap((token) =>
              GitLab.merged(connection.url, token, target.projectPath, number).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            ),
          )
        }),
        Effect.orElseSucceed(() => false),
      )
    })

    const list = readConnections.pipe(Effect.map((entries) => entries.map(toPublic)))

    const create = Effect.fn("GitHost.gitlab.create")(function* (input: Task.GitLabConnectionCreateInput) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const name = input.name.trim()
          const token = input.token.trim()
          if (!name) return yield* new Error({ reason: "Connection name is required." })
          if (!token) return yield* new Error({ reason: "GitLab token is required." })

          const normalized = normalizeGitLabUrl(input.url)
          if (Result.isFailure(normalized)) return yield* new Error({ reason: normalized.failure })

          const existing = yield* readConnections
          if (existing.some((entry) => entry.url === normalized.success.url)) {
            return yield* new Error({
              reason: `A GitLab connection for ${normalized.success.url} already exists.`,
            })
          }

          const verified = yield* GitLab.testToken(normalized.success.url, token).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.mapError((error) => new Error({ reason: error.message })),
          )

          const credential = yield* credentials.create({
            integrationID: GITLAB_INTEGRATION,
            label: name,
            activate: false,
            value: { type: "key", key: token },
          })

          const now = yield* Clock.currentTimeMillis
          const entry: StoredGitLabConnection = {
            id: Task.GitLabConnectionID.create(),
            name,
            url: normalized.success.url,
            username: verified.username,
            credentialID: credential.id,
            created: now,
            updated: now,
          }
          yield* writeConnections([...existing, entry])
          return toPublic(entry)
        }),
      )
    })

    const update = Effect.fn("GitHost.gitlab.update")(function* (
      id: Task.GitLabConnectionID,
      input: Task.GitLabConnectionUpdateInput,
    ) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const existing = yield* readConnections
          const current = existing.find((entry) => entry.id === id)
          if (!current) return yield* new NotFoundError({ connectionID: id })

          const name = input.name !== undefined ? input.name.trim() : current.name
          if (!name) return yield* new Error({ reason: "Connection name is required." })

          const nextToken = input.token !== undefined ? input.token.trim() : undefined
          if (input.token !== undefined && !nextToken) {
            return yield* new Error({ reason: "GitLab token is required." })
          }

          const verified = nextToken
            ? yield* GitLab.testToken(current.url, nextToken).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
                Effect.mapError((error) => new Error({ reason: error.message })),
              )
            : undefined

          const credentialID = yield* Effect.gen(function* () {
            if (!nextToken) {
              if (name !== current.name) {
                yield* credentials.update(current.credentialID, { label: name })
              }
              return current.credentialID
            }
            const hasCredential = (yield* credentials.get(current.credentialID)) !== undefined
            if (hasCredential) {
              yield* credentials.update(current.credentialID, {
                label: name,
                value: { type: "key", key: nextToken },
              })
              return current.credentialID
            }
            const created = yield* credentials.create({
              integrationID: GITLAB_INTEGRATION,
              label: name,
              activate: false,
              value: { type: "key", key: nextToken },
            })
            return created.id
          })

          const updated: StoredGitLabConnection = {
            ...current,
            name,
            username: verified?.username ?? current.username,
            credentialID,
            updated: yield* Clock.currentTimeMillis,
          }
          yield* writeConnections(existing.map((entry) => (entry.id === id ? updated : entry)))
          return toPublic(updated)
        }),
      )
    })

    const remove = Effect.fn("GitHost.gitlab.remove")(function* (id: Task.GitLabConnectionID) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const existing = yield* readConnections
          const current = existing.find((entry) => entry.id === id)
          if (!current) return yield* new NotFoundError({ connectionID: id })
          yield* writeConnections(existing.filter((entry) => entry.id !== id))
          yield* credentials.remove(current.credentialID)
        }),
      )
    })

    return Service.of({
      resolve,
      publish,
      merged,
      gitlab: { list, create, update, remove },
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [KV.node, Credential.node, AppProcess.node, httpClient],
})
