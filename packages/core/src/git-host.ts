export * as GitHost from "./git-host.js"

import { Clock, Context, DateTime, Effect, Layer, Result, Schema, Semaphore, Stream } from "effect"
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
import { GitHubIssue } from "./git-host/github-issue.js"
import { GitLab } from "./git-host/gitlab.js"
import { GitLabIssue } from "./git-host/gitlab-issue.js"
import { download } from "./git-host/http.js"
import type { Download, Issue, IssueFile, IssuePage, IssueQuery } from "./git-host/issue.js"
import {
  isProjectPath,
  matchHostConnection,
  normalizeHostUrl,
  parseRemote,
  resolveSshHost,
  type NormalizedHostUrl,
} from "./git-host/remote.js"
import { PullRequestHost } from "./task/pull-request.js"

export const GIT_HOST_INTEGRATION = Integration.ID.make("board.git-host")
export const GIT_HOST_CONNECTIONS_KEY = "board:git-host:connections"
const LEGACY_GITLAB_CONNECTIONS_KEY = "board:gitlab:connections"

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
  connectionID: Task.GitHostConnectionID,
}) {
  override get message() {
    return `Git host connection not found: ${this.connectionID}`
  }
}

export class Error extends Schema.TaggedError<Error>()("GitHost.Error", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface Target {
  readonly host: Task.Host
  readonly connectionID: Task.GitHostConnectionID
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

export interface HostConnections {
  readonly list: Effect.Effect<ReadonlyArray<Task.GitHostConnection>>
  readonly create: (input: Task.GitHostConnectionCreateInput) => Effect.Effect<Task.GitHostConnection, Error>
  readonly update: (
    id: Task.GitHostConnectionID,
    input: Task.GitHostConnectionUpdateInput,
  ) => Effect.Effect<Task.GitHostConnection, NotFoundError | Error>
  readonly remove: (id: Task.GitHostConnectionID) => Effect.Effect<void, NotFoundError>
}

export interface Interface {
  readonly resolve: (directory: string, remoteUrl?: string) => Effect.Effect<Target, UnconfiguredHostError | Error>
  readonly publish: (target: Target, input: PublishInput) => Effect.Effect<Task.PullRequest, Error>
  /** The repository a person chose on a saved host, by its path or its full address. */
  readonly target: (connectionID: Task.GitHostConnectionID, project: string) => Effect.Effect<Target, Error>
  /** The repository's open issues, most recently updated first. */
  readonly issues: (target: Target, query: IssueQuery) => Effect.Effect<IssuePage, Error>
  readonly issue: (target: Target, number: number) => Effect.Effect<Issue, Error>
  /** Opens a file an issue references, up to `limit` bytes. */
  readonly file: (target: Target, file: IssueFile, limit: number) => Effect.Effect<Download<Error>, Error>
  readonly merged: (dep: Pick<Task.Repository, "directory" | "pullRequest">) => Effect.Effect<boolean>
  readonly readerFor: (url: string) => Effect.Effect<PullRequestHost.Reader | undefined>
  readonly connections: HostConnections
}

export class Service extends Context.Service<Service, Interface>()("@opencode/GitHost") {}

const StoredGitHostConnection = Schema.Struct({
  id: Task.GitHostConnectionID,
  provider: Task.Host,
  name: Schema.String,
  url: Schema.String,
  username: Schema.String,
  credentialID: Credential.ID,
  created: Schema.Finite,
  updated: Schema.Finite,
})
type StoredGitHostConnection = typeof StoredGitHostConnection.Type

const StoredGitHostConnections = Schema.Array(StoredGitHostConnection)
const isStoredGitHostConnections = Schema.is(StoredGitHostConnections)

const LegacyGitLabConnection = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  url: Schema.String,
  username: Schema.String,
  credentialID: Credential.ID,
  created: Schema.Finite,
  updated: Schema.Finite,
})
const isLegacyGitLabConnections = Schema.is(Schema.Array(LegacyGitLabConnection))

type IndexedConnection = StoredGitHostConnection & NormalizedHostUrl

const toPublic = (entry: StoredGitHostConnection): Task.GitHostConnection => ({
  id: entry.id,
  provider: entry.provider,
  name: entry.name,
  url: entry.url,
  username: entry.username,
  time: {
    created: DateTime.makeUnsafe(entry.created),
    updated: DateTime.makeUnsafe(entry.updated),
  },
})

const indexConnections = (entries: ReadonlyArray<StoredGitHostConnection>): ReadonlyArray<IndexedConnection> =>
  entries.flatMap((entry) => {
    const normalized = normalizeHostUrl(entry.url)
    return Result.isSuccess(normalized) ? [{ ...entry, ...normalized.success }] : []
  })

const migrateLegacyId = (id: string): Task.GitHostConnectionID =>
  Task.GitHostConnectionID.make(id.startsWith("ghc_") ? id : `ghc_${id.replace(/^glc_/, "")}`)

const testProviderToken = (provider: Task.Host, url: string, token: string, http: HttpClient.HttpClient) => {
  if (provider === "github") {
    return GitHub.testToken(url, token).pipe(
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.mapError((error) => new Error({ reason: error.message })),
    )
  }
  return GitLab.testToken(url, token).pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.mapError((error) => new Error({ reason: error.message })),
  )
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const credentials = yield* Credential.Service
    const processes = yield* AppProcess.Service
    const http = yield* HttpClient.HttpClient
    const lock = yield* Semaphore.make(1)

    const readConnections = Effect.gen(function* () {
      const value = yield* kv.get(GIT_HOST_CONNECTIONS_KEY)
      if (isStoredGitHostConnections(value)) return value
      const legacy = yield* kv.get(LEGACY_GITLAB_CONNECTIONS_KEY)
      if (!isLegacyGitLabConnections(legacy) || legacy.length === 0) return [] as ReadonlyArray<StoredGitHostConnection>
      const migrated: ReadonlyArray<StoredGitHostConnection> = legacy.map((entry) => ({
        ...entry,
        id: migrateLegacyId(entry.id),
        provider: "gitlab" as const,
      }))
      yield* kv.set(GIT_HOST_CONNECTIONS_KEY, migrated)
      return migrated
    })

    const writeConnections = (entries: ReadonlyArray<StoredGitHostConnection>) =>
      kv.set(GIT_HOST_CONNECTIONS_KEY, entries)

    const readToken = (credentialID: Credential.ID, provider: Task.Host) =>
      credentials.get(credentialID).pipe(
        Effect.flatMap((credential) =>
          credential?.value.type === "key"
            ? Effect.succeed(credential.value.key)
            : Effect.fail(
                new Error({
                  reason: `The saved ${provider === "github" ? "GitHub" : "GitLab"} token is missing. Update it in Settings › Board.`,
                }),
              ),
        ),
      )

    const originRemote = (directory: string) =>
      processes
        .run(
          ChildProcess.make("git", ["remote", "get-url", "origin"], {
            cwd: directory,
            extendEnv: true,
            stdin: "ignore",
          }),
        )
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
        const matched = matchHostConnection({ ...parsed, host: candidate }, indexed)
        if (matched) {
          return {
            host: matched.connection.provider,
            connectionID: matched.connection.id,
            url: matched.connection.url,
            projectPath: matched.projectPath,
          } satisfies Target
        }
      }

      return yield* new UnconfiguredHostError({
        host: effectiveHost,
        reason: `Cannot publish to ${effectiveHost}: this host is not configured. Add it in Settings › Board.`,
      })
    })

    const connect = (target: Target) =>
      Effect.gen(function* () {
        const connection = (yield* readConnections).find((entry) => entry.id === target.connectionID)
        if (!connection) return yield* new Error({ reason: "The configured git host connection was removed." })
        return { connection, token: yield* readToken(connection.credentialID, connection.provider) }
      })

    const target = Effect.fn("GitHost.target")(function* (connectionID: Task.GitHostConnectionID, project: string) {
      const connection = (yield* readConnections).find((entry) => entry.id === connectionID)
      if (!connection) return yield* new Error({ reason: "The project's git host is no longer saved." })
      const remote = parseRemote(project)
      const matched = remote ? matchHostConnection(remote, indexConnections([connection])) : undefined
      if (remote && !matched)
        return yield* new Error({ reason: `This repository's address is not on ${connection.name} (${connection.url}).` })
      const path = (matched?.projectPath ?? project)
        .trim()
        .replace(/\/-\/.*$/, "")
        .replace(/^\/+|\/+$/g, "")
        .replace(/\.git$/, "")
      // An address may point inside the repository, such as at its issues.
      const projectPath = connection.provider === "github" ? path.split("/").slice(0, 2).join("/") : path
      if (!isProjectPath(projectPath))
        return yield* new Error({ reason: "Write the repository as it is on its host, such as owner/repo." })
      return {
        host: connection.provider,
        connectionID: connection.id,
        url: connection.url,
        projectPath,
      } satisfies Target
    })

    const failed = (error: { readonly message: string }) => new Error({ reason: error.message })

    const issues = Effect.fn("GitHost.issues")(function* (target: Target, query: IssueQuery) {
      const { connection, token } = yield* connect(target)
      const read =
        connection.provider === "github"
          ? GitHubIssue.list(connection.url, token, target.projectPath, query).pipe(Effect.mapError(failed))
          : GitLabIssue.list(connection.url, token, target.projectPath, query).pipe(Effect.mapError(failed))
      return yield* read.pipe(Effect.provideService(HttpClient.HttpClient, http))
    })

    const issue = Effect.fn("GitHost.issue")(function* (target: Target, number: number) {
      const { connection, token } = yield* connect(target)
      const read =
        connection.provider === "github"
          ? GitHubIssue.read(connection.url, token, target.projectPath, number).pipe(Effect.mapError(failed))
          : GitLabIssue.read(connection.url, token, target.projectPath, number).pipe(Effect.mapError(failed))
      return yield* read.pipe(Effect.provideService(HttpClient.HttpClient, http))
    })

    const file = Effect.fn("GitHost.file")(function* (target: Target, input: IssueFile, limit: number) {
      const { connection, token } = yield* connect(target)
      const headers: Record<string, string> =
        connection.provider === "github" ? { Authorization: `Bearer ${token}` } : { "PRIVATE-TOKEN": token }
      return yield* Effect.firstSuccessOf(
        input.from.map((from) => download(from.url, { limit, ...(from.auth ? { headers } : {}) })),
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.map((found) => ({
          ...found,
          stream: found.stream.pipe(Stream.mapError(failed)),
        })),
        Effect.mapError(failed),
      )
    })

    const publish = Effect.fn("GitHost.publish")(function* (target: Target, input: PublishInput) {
      const { connection, token } = yield* connect(target)
      const payload = {
        projectPath: target.projectPath,
        branch: input.branch,
        base: input.base,
        title: input.title,
        body: input.body,
        draft: input.draft,
      }
      if (connection.provider === "github") {
        return yield* GitHub.publish(connection.url, token, payload).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.mapError((error) => new Error({ reason: error.message })),
        )
      }
      return yield* GitLab.publish(connection.url, token, payload).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.mapError((error) => new Error({ reason: error.message })),
      )
    })

    const merged = Effect.fn("GitHost.merged")(function* (dep: Pick<Task.Repository, "directory" | "pullRequest">) {
      const pr = dep.pullRequest
      if (!pr) return false
      const entries = yield* readConnections
      const indexed = indexConnections(entries)
      const host = pr.host ?? "github"

      if (host === "github") {
        const fromUrl = GitHub.parsePullRequestUrl(
          pr.url,
          indexed.filter((entry) => entry.provider === "github"),
        )
        if (fromUrl) {
          return yield* readToken(fromUrl.connection.credentialID, "github").pipe(
            Effect.flatMap((token) =>
              GitHub.merged(fromUrl.connection.url, token, fromUrl.projectPath, fromUrl.number).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            ),
            Effect.orElseSucceed(() => false),
          )
        }
      }

      if (host === "gitlab") {
        const fromUrl = GitLab.parseMergeRequestUrl(
          pr.url,
          indexed.filter((entry) => entry.provider === "gitlab"),
        )
        if (fromUrl) {
          return yield* readToken(fromUrl.connection.credentialID, "gitlab").pipe(
            Effect.flatMap((token) =>
              GitLab.merged(fromUrl.connection.url, token, fromUrl.projectPath, fromUrl.iid).pipe(
                Effect.provideService(HttpClient.HttpClient, http),
              ),
            ),
            Effect.orElseSucceed(() => false),
          )
        }
      }

      const number = pr.number
      if (number === undefined) return false
      return yield* resolve(dep.directory).pipe(
        Effect.flatMap((target) => {
          if (target.host !== host) return Effect.succeed(false)
          const connection = entries.find((entry) => entry.id === target.connectionID)
          if (!connection) return Effect.succeed(false)
          return readToken(connection.credentialID, connection.provider).pipe(
            Effect.flatMap((token) =>
              connection.provider === "github"
                ? GitHub.merged(connection.url, token, target.projectPath, number).pipe(
                    Effect.provideService(HttpClient.HttpClient, http),
                    Effect.orElseSucceed(() => false),
                  )
                : GitLab.merged(connection.url, token, target.projectPath, number).pipe(
                    Effect.provideService(HttpClient.HttpClient, http),
                    Effect.orElseSucceed(() => false),
                  ),
            ),
          )
        }),
        Effect.orElseSucceed(() => false),
      )
    })

    const readerFor = Effect.fn("GitHost.readerFor")(function* (url: string) {
      const entries = yield* readConnections
      const githubConnections = indexConnections(entries).filter((entry) => entry.provider === "github")
      const matched = GitHub.parsePullRequestUrl(url, githubConnections)
      if (!matched) return undefined
      const token = yield* readToken(matched.connection.credentialID, "github").pipe(
        Effect.orElseSucceed(() => undefined),
      )
      if (!token) return undefined
      return PullRequestHost.githubReader({
        connectionUrl: matched.connection.url,
        token,
        projectPath: matched.projectPath,
        number: matched.number,
        http,
      })
    })

    const list = readConnections.pipe(Effect.map((entries) => entries.map(toPublic)))

    const create = Effect.fn("GitHost.connections.create")(function* (input: Task.GitHostConnectionCreateInput) {
      return yield* lock.withPermit(
        Effect.gen(function* () {
          const name = input.name.trim()
          const token = input.token.trim()
          if (!name) return yield* new Error({ reason: "Connection name is required." })
          if (!token) return yield* new Error({ reason: "Access token is required." })

          const normalized = normalizeHostUrl(input.url)
          if (Result.isFailure(normalized)) return yield* new Error({ reason: normalized.failure })

          const existing = yield* readConnections
          if (existing.some((entry) => entry.url === normalized.success.url)) {
            return yield* new Error({
              reason: `A connection for ${normalized.success.url} already exists.`,
            })
          }

          const verified = yield* testProviderToken(input.provider, normalized.success.url, token, http)

          const credential = yield* credentials.create({
            integrationID: GIT_HOST_INTEGRATION,
            label: name,
            activate: false,
            value: { type: "key", key: token },
          })

          const now = yield* Clock.currentTimeMillis
          const entry: StoredGitHostConnection = {
            id: Task.GitHostConnectionID.create(),
            provider: input.provider,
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

    const update = Effect.fn("GitHost.connections.update")(function* (
      id: Task.GitHostConnectionID,
      input: Task.GitHostConnectionUpdateInput,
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
            return yield* new Error({ reason: "Access token is required." })
          }

          const verified = nextToken ? yield* testProviderToken(current.provider, current.url, nextToken, http) : undefined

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
              integrationID: GIT_HOST_INTEGRATION,
              label: name,
              activate: false,
              value: { type: "key", key: nextToken },
            })
            return created.id
          })

          const updated: StoredGitHostConnection = {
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

    const remove = Effect.fn("GitHost.connections.remove")(function* (id: Task.GitHostConnectionID) {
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
      target,
      issues,
      issue,
      file,
      merged,
      readerFor,
      connections: { list, create, update, remove },
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [KV.node, Credential.node, AppProcess.node, httpClient],
})
