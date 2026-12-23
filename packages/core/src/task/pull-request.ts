export * as PullRequestHost from "./pull-request.js"

import { Effect, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import type { Task } from "@opencode/schema/task"
import { GitHub } from "../git-host/github.js"

export class ReadError extends Schema.TaggedError<ReadError>()("Task.PullRequestReadError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export type CheckState = "pending" | "passing" | "failing" | "skipped"

export interface CheckRun {
  readonly id: string
  readonly name: string
  readonly state: CheckState
  readonly url?: string
  readonly kind?: "check" | "status"
}

export type ReviewState = "changes_requested" | "approved" | "commented" | "dismissed"

export interface Review {
  readonly id: string
  readonly author: string
  readonly trusted: boolean
  readonly state: ReviewState
  readonly body: string
  readonly submittedAt?: string
}

export interface Snapshot {
  readonly state: Task.PullRequestState
  readonly draft: boolean
  readonly headSha: string
  readonly baseBranch?: string
  readonly checks: ReadonlyArray<CheckRun>
  readonly reviews: ReadonlyArray<Review>
}

export interface Ref {
  readonly url: string
  readonly directory: string
  readonly base?: string
}

export interface FailureLog {
  readonly name: string
  readonly log: string
}

export interface Reader {
  readonly read: (ref: Ref) => Effect.Effect<Snapshot, ReadError>
  readonly failureLogs: (
    ref: Ref,
    checks: ReadonlyArray<CheckRun>,
    maxBytes?: number,
  ) => Effect.Effect<ReadonlyArray<FailureLog>, ReadError>
  readonly baseFailingChecks: (ref: Ref, baseBranch: string) => Effect.Effect<ReadonlySet<string>, ReadError>
}

export interface GitHubReaderConfig {
  readonly connectionUrl: string
  readonly token: string
  readonly projectPath: string
  readonly number: number
  readonly http: HttpClient.HttpClient
}

const DEFAULT_MAX_LOG_BYTES = 12_000
const PER_CHECK_LOG_BYTES = 4_096
const TRUNCATED_PREFIX = "[... truncated ...]\n"
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL"])
const GITHUB_JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)/
const GITHUB_RUN_URL = /\/actions\/runs\/(\d+)/

const mapCheckRunState = (status: string | null | undefined, conclusion: string | null | undefined): CheckState => {
  if ((status ?? "").toUpperCase() !== "COMPLETED") return "pending"
  const upper = (conclusion ?? "").toUpperCase()
  if (PASSING_CONCLUSIONS.has(upper)) return "passing"
  if (upper === "SKIPPED") return "skipped"
  return "failing"
}

const mapStatusContextState = (state: string | null | undefined): CheckState => {
  const upper = (state ?? "").toUpperCase()
  if (upper === "SUCCESS") return "passing"
  if (upper === "PENDING" || upper === "EXPECTED") return "pending"
  return "failing"
}

const normalizeCheckRun = (item: GitHub.CheckRunRecord): CheckRun | undefined => {
  const name = item.name?.trim()
  if (!name) return undefined
  const url = item.html_url?.trim() || item.details_url?.trim() || undefined
  const id = item.id !== undefined ? String(item.id) : url || name
  return {
    id,
    name,
    state: mapCheckRunState(item.status, item.conclusion),
    ...(url ? { url } : {}),
    kind: "check",
  }
}

const normalizeCommitStatus = (item: GitHub.CommitStatusRecord): CheckRun | undefined => {
  const name = item.context?.trim()
  if (!name) return undefined
  const url = item.target_url?.trim() || undefined
  const id = item.id !== undefined ? String(item.id) : url || name
  return {
    id,
    name,
    state: mapStatusContextState(item.state),
    ...(url ? { url } : {}),
    kind: "status",
  }
}

const mapReviewState = (state: string | null | undefined): ReviewState => {
  const upper = (state ?? "").toUpperCase()
  if (upper === "CHANGES_REQUESTED") return "changes_requested"
  if (upper === "APPROVED") return "approved"
  if (upper === "DISMISSED") return "dismissed"
  return "commented"
}

const normalizeReview = (item: GitHub.ReviewRecord, index: number): Review => {
  const author = item.user?.login?.trim() || "unknown"
  const submittedAt = item.submitted_at?.trim() || undefined
  const id = item.id !== undefined ? String(item.id) : `${author}:${submittedAt ?? index}`
  return {
    id,
    author,
    trusted: TRUSTED_ASSOCIATIONS.has((item.author_association ?? "").toUpperCase()),
    state: mapReviewState(item.state),
    body: item.body ?? "",
    ...(submittedAt ? { submittedAt } : {}),
  }
}

const tailUtf8 = (text: string, maxBytes: number): string => {
  if (maxBytes <= 0) return ""
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const prefixBytes = Buffer.byteLength(TRUNCATED_PREFIX, "utf8")
  if (maxBytes <= prefixBytes) return Buffer.from(TRUNCATED_PREFIX, "utf8").subarray(0, maxBytes).toString("utf8")
  const budget = maxBytes - prefixBytes
  const buf = Buffer.from(text, "utf8")
  let start = buf.length - budget
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++
  return TRUNCATED_PREFIX + buf.subarray(start).toString("utf8")
}

export const githubReader = (config: GitHubReaderConfig): Reader => ({
  read: () =>
    GitHub.readPullRequest(config.connectionUrl, config.token, config.projectPath, config.number).pipe(
      Effect.provideService(HttpClient.HttpClient, config.http),
      Effect.mapError((error) => new ReadError({ reason: error.message })),
      Effect.map((data): Snapshot => {
        const checks: Array<CheckRun> = [
          ...data.checkRuns.map(normalizeCheckRun).filter((entry): entry is CheckRun => entry !== undefined),
          ...data.statuses.map(normalizeCommitStatus).filter((entry): entry is CheckRun => entry !== undefined),
        ]
        const reviews = data.reviews.map(normalizeReview)
        return {
          state: data.state,
          draft: data.draft,
          headSha: data.headSha,
          ...(data.baseBranch ? { baseBranch: data.baseBranch } : {}),
          checks,
          reviews,
        }
      }),
    ),

  failureLogs: (_ref, checks, maxBytes = DEFAULT_MAX_LOG_BYTES) =>
    Effect.gen(function* () {
      const logs: Array<FailureLog> = []
      let remaining = maxBytes
      for (const check of checks) {
        if (check.state !== "failing" || remaining <= 0 || !check.url) continue
        const jobMatch = check.url.match(GITHUB_JOB_URL)
        const runMatch = jobMatch ? null : check.url.match(GITHUB_RUN_URL)
        const jobIds = jobMatch
          ? [jobMatch[2]!]
          : runMatch
            ? yield* GitHub.failedJobIdsForRun(config.connectionUrl, config.token, config.projectPath, runMatch[1]!).pipe(
                Effect.provideService(HttpClient.HttpClient, config.http),
                Effect.orElseSucceed((): ReadonlyArray<string> => []),
              )
            : []

        const parts: Array<string> = []
        for (const jobId of jobIds) {
          const output = yield* GitHub.jobLog(config.connectionUrl, config.token, config.projectPath, jobId).pipe(
            Effect.provideService(HttpClient.HttpClient, config.http),
            Effect.option,
          )
          if (Option.isSome(output) && output.value) parts.push(output.value)
        }
        const combined = parts.join("\n")
        if (!combined) continue
        const limit = Math.min(PER_CHECK_LOG_BYTES, remaining)
        const bounded = tailUtf8(combined, limit)
        if (!bounded) continue
        remaining -= Buffer.byteLength(bounded, "utf8")
        logs.push({ name: check.name, log: bounded })
      }
      return logs
    }),

  baseFailingChecks: (_ref, baseBranch) =>
    GitHub.readRefChecks(config.connectionUrl, config.token, config.projectPath, baseBranch).pipe(
      Effect.provideService(HttpClient.HttpClient, config.http),
      Effect.map(({ checkRuns, statuses }) => {
        const failing = new Set<string>()
        for (const run of checkRuns) {
          const name = run.name?.trim()
          if (name && mapCheckRunState(run.status, run.conclusion) === "failing") failing.add(name)
        }
        for (const status of statuses) {
          const name = status.context?.trim()
          if (name && mapStatusContextState(status.state) === "failing") failing.add(name)
        }
        return failing
      }),
      Effect.orElseSucceed(() => new Set<string>()),
    ),
})
