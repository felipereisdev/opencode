export * as GitLab from "./gitlab.js"

import { Duration, Effect, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { Task } from "@opencode/schema/task"
import { isProjectPath, type NormalizedGitLabUrl } from "./remote.js"

const REQUEST_TIMEOUT = Duration.seconds(15)

const CERT_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_REJECTED",
])

const CERT_PATTERN = /unable to verify|self[- ]signed|certificate|x509|cert_has_expired|cert_not_yet_valid/i

export class GitLabError extends Schema.TaggedError<GitLabError>()("GitHost.GitLabError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export function isCertificateError(input: unknown): boolean {
  const seen = new Set<object>()
  const stack: Array<unknown> = [input]

  while (stack.length > 0) {
    const current = stack.pop()
    if (typeof current === "string") {
      if (CERT_CODES.has(current) || CERT_PATTERN.test(current)) return true
      continue
    }
    if (typeof current !== "object" || current === null || seen.has(current)) continue
    seen.add(current)

    const record = current as Record<string, unknown>
    if (typeof record.code === "string" && CERT_CODES.has(record.code)) return true
    if (typeof record.message === "string" && CERT_PATTERN.test(record.message)) return true
    if ("reason" in record) stack.push(record.reason)
    if ("cause" in record) stack.push(record.cause)
    if (Array.isArray(record.errors)) stack.push(...record.errors)
  }

  return false
}

const UserResponse = Schema.Struct({
  username: Schema.String,
})

const ProjectResponse = Schema.Struct({
  default_branch: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const MergeRequestResponse = Schema.Struct({
  iid: Schema.Int,
  web_url: Schema.String,
  state: Schema.String.pipe(Schema.optionalKey),
  target_branch: Schema.String.pipe(Schema.optionalKey),
  draft: Schema.Boolean.pipe(Schema.optionalKey),
  work_in_progress: Schema.Boolean.pipe(Schema.optionalKey),
})

const MergeRequestListResponse = Schema.Array(MergeRequestResponse)

const MergeRequestStateResponse = Schema.Struct({
  state: Schema.String,
})

const parseUrl = Option.liftThrowable((value: string) => new URL(value))

function send<A>(
  connectionUrl: string,
  token: string,
  build: (baseUrl: string) => HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
) {
  return Effect.gen(function* () {
    const baseParsed = parseUrl(connectionUrl)
    if (Option.isNone(baseParsed)) return yield* new GitLabError({ reason: "Invalid GitLab address." })
    const expectedOrigin = baseParsed.value.origin
    const host = baseParsed.value.hostname

    const built = build(connectionUrl)
    const reqParsed = parseUrl(built.url)
    if (Option.isNone(reqParsed) || reqParsed.value.origin !== expectedOrigin) {
      return yield* new GitLabError({
        reason: `Refused to send the GitLab token to an unexpected address (expected ${host}).`,
      })
    }

    const request = built.pipe(
      HttpClientRequest.acceptJson,
      HttpClientRequest.setHeader("PRIVATE-TOKEN", token),
    )

    const http = yield* HttpClient.HttpClient
    const response = yield* http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(new GitLabError({ reason: `Could not reach ${host}. Check the address and your VPN connection.` })),
      ),
      Effect.catchTag("HttpClientError", (error) => {
        if (isCertificateError(error)) {
          return Effect.fail(
            new GitLabError({
              reason: `This machine does not trust the TLS certificate for ${host}. Trust its certificate authority on this machine and try again.`,
            }),
          )
        }
        return Effect.fail(
          new GitLabError({ reason: `Could not reach ${host}. Check the address and your VPN connection.` }),
        )
      }),
    )

    if (response.status >= 300 && response.status < 400) {
      return yield* new GitLabError({
        reason: `GitLab at ${host} redirected the request. Check the address (redirects are not followed with your token).`,
      })
    }
    if (response.status === 401 || response.status === 403) {
      return yield* new GitLabError({
        reason: "GitLab refused the token. Check that it is valid and has the api scope.",
      })
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new GitLabError({ reason: `GitLab at ${host} answered HTTP ${response.status}.` })
    }

    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError(() => new GitLabError({ reason: `GitLab at ${host} sent an unexpected response.` })),
    )
  })
}

export function testToken(url: string, token: string) {
  return send(url, token, (base) => HttpClientRequest.get(`${base}/api/v4/user`), UserResponse).pipe(
    Effect.map((user) => ({ username: user.username })),
  )
}

export interface PublishInput {
  readonly projectPath: string
  readonly branch: string
  readonly base?: string
  readonly title: string
  readonly body: string
  readonly draft: boolean
}

export function publish(url: string, token: string, input: PublishInput) {
  return Effect.gen(function* () {
    const encoded = encodeURIComponent(input.projectPath)
    const open = yield* send(
      url,
      token,
      (base) =>
        HttpClientRequest.get(
          `${base}/api/v4/projects/${encoded}/merge_requests?state=opened&source_branch=${encodeURIComponent(input.branch)}`,
        ),
      MergeRequestListResponse,
    )

    const existing = (input.base ? open.find((mr) => mr.target_branch === input.base) : undefined) ?? open[0]
    if (existing) {
      const isDraft = Boolean(existing.draft || existing.work_in_progress)
      return {
        url: existing.web_url,
        number: existing.iid,
        ...(isDraft ? { draft: true } : {}),
        host: "gitlab" as const,
      } satisfies Task.PullRequest
    }

    const targetBranch = input.base
      ? input.base
      : yield* send(url, token, (base) => HttpClientRequest.get(`${base}/api/v4/projects/${encoded}`), ProjectResponse).pipe(
          Effect.flatMap((project) =>
            project.default_branch
              ? Effect.succeed(project.default_branch)
              : Effect.fail(new GitLabError({ reason: "GitLab project has no default branch." })),
          ),
        )

    const title = input.draft && !/^draft:\s*/i.test(input.title) ? `Draft: ${input.title}` : input.title
    const created = yield* send(
      url,
      token,
      (base) =>
        HttpClientRequest.post(`${base}/api/v4/projects/${encoded}/merge_requests`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            source_branch: input.branch,
            target_branch: targetBranch,
            title,
            description: input.body,
          }),
        ),
      MergeRequestResponse,
    )

    const isDraft = Boolean(input.draft || created.draft || created.work_in_progress)
    return {
      url: created.web_url,
      number: created.iid,
      ...(isDraft ? { draft: true } : {}),
      host: "gitlab" as const,
    } satisfies Task.PullRequest
  })
}

export function merged(url: string, token: string, projectPath: string, iid: number) {
  return send(
    url,
    token,
    (base) => HttpClientRequest.get(`${base}/api/v4/projects/${encodeURIComponent(projectPath)}/merge_requests/${iid}`),
    MergeRequestStateResponse,
  ).pipe(Effect.map((mr) => mr.state === "merged"))
}

export function parseMergeRequestUrl<T extends NormalizedGitLabUrl>(
  mrUrl: string,
  connections: ReadonlyArray<T>,
): { readonly connection: T; readonly projectPath: string; readonly iid: number } | undefined {
  const parsed = parseUrl(mrUrl)
  if (Option.isNone(parsed)) return undefined
  if (parsed.value.protocol !== "http:" && parsed.value.protocol !== "https:") return undefined

  const normalizedUrl = `${parsed.value.origin}${parsed.value.pathname}`
  const matching = connections
    .filter((conn) => conn.origin === parsed.value.origin && normalizedUrl.startsWith(`${conn.url}/`))
    .sort((a, b) => b.url.length - a.url.length)

  for (const connection of matching) {
    const relative = normalizedUrl.slice(connection.url.length + 1)
    const match = /^(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?$/.exec(relative)
    const projectPath = match?.[1]
    const rawIid = match?.[2]
    if (!projectPath || !rawIid) continue
    const iid = Number(rawIid)
    if (!isProjectPath(projectPath) || !Number.isSafeInteger(iid) || iid <= 0) continue
    return { connection, projectPath, iid }
  }

  return undefined
}
