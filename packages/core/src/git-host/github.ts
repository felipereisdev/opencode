export * as GitHub from "./github.js"

import { Effect, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import type { Task } from "@opencode/schema/task"
import { isCertificateError, REQUEST_TIMEOUT } from "./http.js"
import type { NormalizedHostUrl } from "./remote.js"

const API_VERSION = "2022-11-28"
const USER_AGENT = "opencode"

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHost.GitHubError", {
  reason: Schema.String,
  /** The HTTP status GitHub answered with, when it answered. */
  status: Schema.Int.pipe(Schema.optionalKey),
}) {
  override get message() {
    return this.reason
  }
}

export interface PublishInput {
  readonly projectPath: string
  readonly branch: string
  readonly base?: string
  readonly title: string
  readonly body: string
  readonly draft: boolean
}

const UserResponse = Schema.Struct({
  login: Schema.String,
})

const RepoResponse = Schema.Struct({
  default_branch: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const PullRequestResponse = Schema.Struct({
  number: Schema.Int,
  html_url: Schema.String,
  state: Schema.String.pipe(Schema.optionalKey),
  draft: Schema.NullOr(Schema.Boolean).pipe(Schema.optionalKey),
  merged: Schema.NullOr(Schema.Boolean).pipe(Schema.optionalKey),
  merged_at: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  head: Schema.Struct({
    sha: Schema.String,
  }).pipe(Schema.optionalKey),
  base: Schema.Struct({
    ref: Schema.String,
  }).pipe(Schema.optionalKey),
})

const PullRequestListResponse = Schema.Array(PullRequestResponse)

const CheckRunItem = Schema.Struct({
  id: Schema.Union([Schema.Number, Schema.String]).pipe(Schema.optionalKey),
  name: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  status: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  conclusion: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  html_url: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  details_url: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const CheckRunsResponse = Schema.Struct({
  check_runs: Schema.NullOr(Schema.Array(CheckRunItem)).pipe(Schema.optionalKey),
})

const CommitStatusItem = Schema.Struct({
  id: Schema.Union([Schema.Number, Schema.String]).pipe(Schema.optionalKey),
  context: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  state: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  target_url: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const CommitStatusResponse = Schema.Struct({
  statuses: Schema.NullOr(Schema.Array(CommitStatusItem)).pipe(Schema.optionalKey),
})

const ReviewItem = Schema.Struct({
  id: Schema.Union([Schema.Number, Schema.String]).pipe(Schema.optionalKey),
  user: Schema.NullOr(
    Schema.Struct({
      login: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
    }),
  ).pipe(Schema.optionalKey),
  author_association: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  state: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  body: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  submitted_at: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const ReviewsResponse = Schema.Array(ReviewItem)

const WorkflowJobsResponse = Schema.Struct({
  jobs: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        id: Schema.Union([Schema.Number, Schema.String]),
        status: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
        conclusion: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
      }),
    ),
  ).pipe(Schema.optionalKey),
})

export type CheckRunRecord = typeof CheckRunItem.Type
export type CommitStatusRecord = typeof CommitStatusItem.Type
export type ReviewRecord = typeof ReviewItem.Type

const parseUrl = Option.liftThrowable((value: string) => new URL(value))

export function apiBaseUrl(connectionUrl: string): string | undefined {
  const parsed = parseUrl(connectionUrl)
  if (Option.isNone(parsed)) return undefined
  const url = parsed.value
  const host = url.hostname.toLowerCase()
  const basePath = url.pathname.replace(/^\/+|\/+$/g, "")
  if (url.protocol === "https:" && (host === "github.com" || host === "www.github.com") && !url.port && !basePath) {
    return "https://api.github.com"
  }
  return `${url.origin}${basePath ? `/${basePath}` : ""}/api/v3`
}

function splitOwnerRepo(projectPath: string): { readonly owner: string; readonly repo: string } | undefined {
  const parts = projectPath.split("/")
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined
  return { owner: parts[0], repo: parts[1] }
}

export function repoPath(projectPath: string) {
  const parsed = splitOwnerRepo(projectPath)
  if (!parsed) {
    return Effect.fail(new GitHubError({ reason: `Invalid GitHub repository path: ${projectPath}` }))
  }
  return Effect.succeed({
    owner: parsed.owner,
    encoded: `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`,
  })
}

function execute(
  connectionUrl: string,
  token: string,
  build: (apiBase: string) => HttpClientRequest.HttpClientRequest,
) {
  return Effect.gen(function* () {
    const connParsed = parseUrl(connectionUrl)
    const apiBase = apiBaseUrl(connectionUrl)
    const apiParsed = apiBase ? parseUrl(apiBase) : Option.none()
    if (Option.isNone(connParsed) || !apiBase || Option.isNone(apiParsed)) {
      return yield* new GitHubError({ reason: "Invalid GitHub address." })
    }
    const host = connParsed.value.hostname
    const expectedOrigin = apiParsed.value.origin

    const built = build(apiBase)
    const reqParsed = parseUrl(built.url)
    if (Option.isNone(reqParsed) || reqParsed.value.origin !== expectedOrigin) {
      return yield* new GitHubError({
        reason: `Refused to send the GitHub token to an unexpected address (expected ${apiParsed.value.hostname}).`,
      })
    }

    const request = built.pipe(
      HttpClientRequest.setHeader("Accept", built.headers.accept ?? "application/vnd.github+json"),
      HttpClientRequest.setHeader("Authorization", `Bearer ${token}`),
      HttpClientRequest.setHeader("X-GitHub-Api-Version", API_VERSION),
      HttpClientRequest.setHeader("User-Agent", USER_AGENT),
    )

    const http = yield* HttpClient.HttpClient
    const response = yield* http.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(new GitHubError({ reason: `Could not reach ${host}. Check the address and your VPN connection.` })),
      ),
      Effect.catchTag("HttpClientError", (error) => {
        if (isCertificateError(error)) {
          return Effect.fail(
            new GitHubError({
              reason: `This machine does not trust the TLS certificate for ${host}. Trust its certificate authority on this machine and try again.`,
            }),
          )
        }
        return Effect.fail(
          new GitHubError({ reason: `Could not reach ${host}. Check the address and your VPN connection.` }),
        )
      }),
    )

    return { response, host }
  })
}

export function send<A>(
  connectionUrl: string,
  token: string,
  build: (apiBase: string) => HttpClientRequest.HttpClientRequest,
  schema: Schema.Decoder<A>,
) {
  return Effect.gen(function* () {
    const { response, host } = yield* execute(connectionUrl, token, build)

    if (response.status >= 300 && response.status < 400) {
      return yield* new GitHubError({
        reason: `GitHub at ${host} redirected the request. Check the address (redirects are not followed with your token).`,
      })
    }
    if (response.status === 401 || response.status === 403) {
      return yield* new GitHubError({
        reason: "GitHub refused the token. Check that it is valid and has the required permissions.",
        status: response.status,
      })
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new GitHubError({
        reason: `GitHub at ${host} answered HTTP ${response.status}.`,
        status: response.status,
      })
    }

    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError(() => new GitHubError({ reason: `GitHub at ${host} sent an unexpected response.` })),
    )
  })
}

export function testToken(url: string, token: string) {
  return send(url, token, (base) => HttpClientRequest.get(`${base}/user`), UserResponse).pipe(
    Effect.map((user) => ({ username: user.login })),
  )
}

export function publish(url: string, token: string, input: PublishInput) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(input.projectPath)
    const headQuery = encodeURIComponent(`${repo.owner}:${input.branch}`)
    const baseQuery = input.base ? `&base=${encodeURIComponent(input.base)}` : ""
    const open = yield* send(
      url,
      token,
      (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/pulls?state=open&head=${headQuery}${baseQuery}`),
      PullRequestListResponse,
    )

    const existing = open[0]
    if (existing) {
      return {
        url: existing.html_url,
        number: existing.number,
        ...(existing.draft ? { draft: true } : {}),
        host: "github" as const,
      } satisfies Task.PullRequest
    }

    const targetBranch = input.base
      ? input.base
      : yield* send(url, token, (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}`), RepoResponse).pipe(
          Effect.flatMap((info) =>
            info.default_branch
              ? Effect.succeed(info.default_branch)
              : Effect.fail(new GitHubError({ reason: "GitHub repository has no default branch." })),
          ),
        )

    const created = yield* send(
      url,
      token,
      (base) =>
        HttpClientRequest.post(`${base}/repos/${repo.encoded}/pulls`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            title: input.title,
            body: input.body,
            head: input.branch,
            base: targetBranch,
            draft: input.draft,
          }),
        ),
      PullRequestResponse,
    )

    const isDraft = Boolean(input.draft || created.draft)
    return {
      url: created.html_url,
      number: created.number,
      ...(isDraft ? { draft: true } : {}),
      host: "github" as const,
    } satisfies Task.PullRequest
  })
}

export function merged(url: string, token: string, projectPath: string, number: number) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(projectPath)
    const pr = yield* send(
      url,
      token,
      (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/pulls/${number}`),
      PullRequestResponse,
    )
    return Boolean(pr.merged || pr.merged_at)
  })
}

export function readPullRequest(url: string, token: string, projectPath: string, number: number) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(projectPath)
    const pr = yield* send(
      url,
      token,
      (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/pulls/${number}`),
      PullRequestResponse,
    )
    const headSha = pr.head?.sha
    if (!headSha) {
      return yield* new GitHubError({ reason: "GitHub pull request response is missing head SHA." })
    }
    const encodedSha = encodeURIComponent(headSha)
    const [checkRuns, commitStatus, reviews] = yield* Effect.all([
      send(
        url,
        token,
        (base) =>
          HttpClientRequest.get(`${base}/repos/${repo.encoded}/commits/${encodedSha}/check-runs?filter=latest&per_page=100`),
        CheckRunsResponse,
      ).pipe(Effect.orElseSucceed(() => ({ check_runs: [] as ReadonlyArray<CheckRunRecord> }))),
      send(
        url,
        token,
        (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/commits/${encodedSha}/status`),
        CommitStatusResponse,
      ).pipe(Effect.orElseSucceed(() => ({ statuses: [] as ReadonlyArray<CommitStatusRecord> }))),
      send(
        url,
        token,
        (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/pulls/${number}/reviews?per_page=100`),
        ReviewsResponse,
      ).pipe(Effect.orElseSucceed((): ReadonlyArray<ReviewRecord> => [])),
    ])

    return {
      state: pr.merged || pr.merged_at ? ("merged" as const) : pr.state?.toLowerCase() === "open" ? ("open" as const) : ("closed" as const),
      draft: Boolean(pr.draft),
      headSha,
      baseBranch: pr.base?.ref?.trim() || undefined,
      checkRuns: checkRuns.check_runs ?? [],
      statuses: commitStatus.statuses ?? [],
      reviews,
    }
  })
}

export function readRefChecks(url: string, token: string, projectPath: string, ref: string) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(projectPath)
    const encodedRef = encodeURIComponent(ref)
    const [checkRuns, commitStatus] = yield* Effect.all([
      send(
        url,
        token,
        (base) =>
          HttpClientRequest.get(`${base}/repos/${repo.encoded}/commits/${encodedRef}/check-runs?filter=latest&per_page=100`),
        CheckRunsResponse,
      ).pipe(Effect.orElseSucceed(() => ({ check_runs: [] as ReadonlyArray<CheckRunRecord> }))),
      send(
        url,
        token,
        (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/commits/${encodedRef}/status`),
        CommitStatusResponse,
      ).pipe(Effect.orElseSucceed(() => ({ statuses: [] as ReadonlyArray<CommitStatusRecord> }))),
    ])
    return {
      checkRuns: checkRuns.check_runs ?? [],
      statuses: commitStatus.statuses ?? [],
    }
  })
}

export function jobLog(url: string, token: string, projectPath: string, jobId: string) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(projectPath)
    const { response, host } = yield* execute(url, token, (base) =>
      HttpClientRequest.get(`${base}/repos/${repo.encoded}/actions/jobs/${encodeURIComponent(jobId)}/logs`),
    )

    if (response.status >= 200 && response.status < 300) {
      return yield* response.text.pipe(
        Effect.mapError(() => new GitHubError({ reason: `GitHub at ${host} sent an unreadable log response.` })),
      )
    }

    // GitHub's job logs endpoint responds with 302 to a pre-signed blob URL; follow without forwarding the token.
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers["location"]
      if (!location) {
        return yield* new GitHubError({ reason: `GitHub at ${host} redirected log download without a Location header.` })
      }
      const target = parseUrl(location)
      if (Option.isNone(target) || (target.value.protocol !== "http:" && target.value.protocol !== "https:")) {
        return yield* new GitHubError({ reason: "Invalid GitHub log redirect URL." })
      }
      const http = yield* HttpClient.HttpClient
      const redirected = yield* http
        .execute(HttpClientRequest.get(location).pipe(HttpClientRequest.setHeader("User-Agent", USER_AGENT)))
        .pipe(
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError(() => new GitHubError({ reason: "Could not download GitHub Actions log." })),
        )
      if (redirected.status < 200 || redirected.status >= 300) {
        return yield* new GitHubError({ reason: `GitHub log download answered HTTP ${redirected.status}.` })
      }
      return yield* redirected.text.pipe(
        Effect.mapError(() => new GitHubError({ reason: "Could not read GitHub Actions log." })),
      )
    }

    return yield* new GitHubError({ reason: `GitHub at ${host} answered HTTP ${response.status} for job logs.` })
  })
}

export function failedJobIdsForRun(url: string, token: string, projectPath: string, runId: string) {
  return Effect.gen(function* () {
    const repo = yield* repoPath(projectPath)
    const res = yield* send(
      url,
      token,
      (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/actions/runs/${encodeURIComponent(runId)}/jobs?filter=latest&per_page=100`),
      WorkflowJobsResponse,
    )
    return (res.jobs ?? [])
      .filter((job) => {
        if ((job.status ?? "").toUpperCase() !== "COMPLETED") return false
        const conclusion = (job.conclusion ?? "").toUpperCase()
        return conclusion !== "SUCCESS" && conclusion !== "NEUTRAL" && conclusion !== "SKIPPED"
      })
      .map((job) => String(job.id))
  })
}

export function parsePullRequestUrl<T extends NormalizedHostUrl>(
  prUrl: string,
  connections: ReadonlyArray<T>,
): { readonly connection: T; readonly projectPath: string; readonly number: number } | undefined {
  const parsed = parseUrl(prUrl)
  if (Option.isNone(parsed)) return undefined
  if (parsed.value.protocol !== "http:" && parsed.value.protocol !== "https:") return undefined

  const normalizedUrl = `${parsed.value.origin}${parsed.value.pathname}`
  const matching = connections
    .filter((conn) => conn.origin === parsed.value.origin && normalizedUrl.startsWith(`${conn.url}/`))
    .sort((a, b) => b.url.length - a.url.length)

  for (const connection of matching) {
    const relative = normalizedUrl.slice(connection.url.length + 1)
    const match = /^([^/]+\/[^/]+)\/pull\/(\d+)(?:\/.*)?$/.exec(relative)
    const projectPath = match?.[1]
    const rawNumber = match?.[2]
    if (!projectPath || !rawNumber) continue
    const number = Number(rawNumber)
    if (!Number.isSafeInteger(number) || number <= 0) continue
    return { connection, projectPath, number }
  }

  return undefined
}
