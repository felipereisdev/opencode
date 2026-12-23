export * as PullRequestHost from "./pull-request.js"

import { Effect, Option, Schema } from "effect"
import type { Task } from "@opencode/schema/task"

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

export type Exec = (
  cwd: string,
  command: string,
  args: ReadonlyArray<string>,
) => Effect.Effect<string, { readonly message: string }>

export interface Reader {
  readonly handles: (url: string) => boolean
  readonly read: (ref: Ref) => Effect.Effect<Snapshot, ReadError>
  readonly failureLogs: (
    ref: Ref,
    checks: ReadonlyArray<CheckRun>,
    maxBytes?: number,
  ) => Effect.Effect<ReadonlyArray<FailureLog>, ReadError>
  readonly baseFailingChecks: (ref: Ref, baseBranch: string) => Effect.Effect<ReadonlySet<string>, ReadError>
}

const DEFAULT_MAX_LOG_BYTES = 12_000
const PER_CHECK_LOG_BYTES = 4_096
const TRUNCATED_PREFIX = "[... truncated ...]\n"
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"])
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL"])
const GITHUB_PULL_PATH = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/
const GITHUB_JOB_URL = /\/actions\/runs\/(\d+)\/job\/(\d+)/
const GITHUB_RUN_URL = /\/actions\/runs\/(\d+)/

const parseGithubPullUrl = (url: string) => {
  const parsed = URL.parse(url)
  if (!parsed) return undefined
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined
  if (parsed.hostname !== "github.com" && parsed.hostname !== "www.github.com") return undefined
  const match = parsed.pathname.match(GITHUB_PULL_PATH)
  if (!match) return undefined
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]!) }
}

const GhCheckItem = Schema.Struct({
  __typename: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  id: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  databaseId: Schema.NullOr(Schema.Union([Schema.Number, Schema.String])).pipe(Schema.optionalKey),
  name: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  status: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  conclusion: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  detailsUrl: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  context: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  state: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  targetUrl: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const GhReviewItem = Schema.Struct({
  id: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  author: Schema.NullOr(
    Schema.Struct({
      login: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
    }),
  ).pipe(Schema.optionalKey),
  authorAssociation: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  state: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  body: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  submittedAt: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const GhPrView = Schema.Struct({
  state: Schema.String,
  isDraft: Schema.NullOr(Schema.Boolean).pipe(Schema.optionalKey),
  headRefOid: Schema.String,
  baseRefName: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  statusCheckRollup: Schema.NullOr(Schema.Array(GhCheckItem)).pipe(Schema.optionalKey),
  reviews: Schema.NullOr(Schema.Array(GhReviewItem)).pipe(Schema.optionalKey),
})

const GhBaseCheckRuns = Schema.Struct({
  check_runs: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        name: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
        status: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
        conclusion: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
      }),
    ),
  ).pipe(Schema.optionalKey),
})

const GhBaseStatus = Schema.Struct({
  statuses: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        context: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
        state: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
      }),
    ),
  ).pipe(Schema.optionalKey),
})

const decodePrView = Schema.decodeUnknownOption(Schema.fromJsonString(GhPrView))
const decodeBaseCheckRuns = Schema.decodeUnknownOption(Schema.fromJsonString(GhBaseCheckRuns))
const decodeBaseStatus = Schema.decodeUnknownOption(Schema.fromJsonString(GhBaseStatus))

const mapPrState = (state: string): Task.PullRequestState | undefined => {
  const upper = state.toUpperCase()
  if (upper === "OPEN") return "open"
  if (upper === "MERGED") return "merged"
  if (upper === "CLOSED") return "closed"
  return undefined
}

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

const normalizeCheck = (item: typeof GhCheckItem.Type): CheckRun | undefined => {
  if (item.__typename === "StatusContext" || (!item.name && item.context)) {
    const name = item.context?.trim()
    if (!name) return undefined
    const url = item.targetUrl?.trim() || undefined
    return {
      id: item.id?.trim() || url || name,
      name,
      state: mapStatusContextState(item.state),
      ...(url ? { url } : {}),
      kind: "status",
    }
  }
  const name = item.name?.trim()
  if (!name) return undefined
  const url = item.detailsUrl?.trim() || undefined
  const id =
    item.databaseId !== undefined && item.databaseId !== null
      ? String(item.databaseId)
      : item.id?.trim() || url || name
  return {
    id,
    name,
    state: mapCheckRunState(item.status, item.conclusion),
    ...(url ? { url } : {}),
    kind: "check",
  }
}

const mapReviewState = (state: string | null | undefined): ReviewState => {
  const upper = (state ?? "").toUpperCase()
  if (upper === "CHANGES_REQUESTED") return "changes_requested"
  if (upper === "APPROVED") return "approved"
  if (upper === "DISMISSED") return "dismissed"
  return "commented"
}

const normalizeReview = (item: typeof GhReviewItem.Type, index: number): Review => {
  const author = item.author?.login?.trim() || "unknown"
  const submittedAt = item.submittedAt?.trim() || undefined
  return {
    id: item.id?.trim() || `${author}:${submittedAt ?? index}`,
    author,
    trusted: TRUSTED_ASSOCIATIONS.has((item.authorAssociation ?? "").toUpperCase()),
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

const logArgsForCheck = (check: CheckRun, repoSlug?: string): ReadonlyArray<string> | undefined => {
  if (!check.url) return undefined
  const repoArgs = repoSlug ? ["--repo", repoSlug] : []
  const job = check.url.match(GITHUB_JOB_URL)
  if (job) return ["run", "view", "--job", job[2]!, "--log-failed", ...repoArgs]
  const run = check.url.match(GITHUB_RUN_URL)
  if (run) return ["run", "view", run[1]!, "--log-failed", ...repoArgs]
  return undefined
}

export const githubReader = (exec: Exec): Reader => ({
  handles: (url) => parseGithubPullUrl(url) !== undefined,

  read: (ref) =>
    exec(ref.directory, "gh", [
      "pr",
      "view",
      ref.url,
      "--json",
      "state,isDraft,headRefOid,baseRefName,statusCheckRollup,reviews",
    ]).pipe(
      Effect.mapError((error) => new ReadError({ reason: error.message })),
      Effect.flatMap((raw) => {
        const decoded = decodePrView(raw)
        if (Option.isNone(decoded))
          return Effect.fail(new ReadError({ reason: "Could not parse pull request JSON from gh pr view" }))
        const data = decoded.value
        const state = mapPrState(data.state)
        if (!state) return Effect.fail(new ReadError({ reason: `Unknown pull request state: ${data.state}` }))
        const checks = (data.statusCheckRollup ?? [])
          .map(normalizeCheck)
          .filter((entry): entry is CheckRun => entry !== undefined)
        const reviews = (data.reviews ?? []).map(normalizeReview)
        const baseBranch = data.baseRefName?.trim() || undefined
        return Effect.succeed({
          state,
          draft: Boolean(data.isDraft),
          headSha: data.headRefOid,
          ...(baseBranch ? { baseBranch } : {}),
          checks,
          reviews,
        })
      }),
    ),

  failureLogs: (ref, checks, maxBytes = DEFAULT_MAX_LOG_BYTES) =>
    Effect.gen(function* () {
      const parsed = parseGithubPullUrl(ref.url)
      const repoSlug = parsed ? `${parsed.owner}/${parsed.repo}` : undefined
      const logs: Array<FailureLog> = []
      let remaining = maxBytes
      for (const check of checks) {
        if (check.state !== "failing" || remaining <= 0) continue
        const args = logArgsForCheck(check, repoSlug)
        if (!args) continue
        const output = yield* exec(ref.directory, "gh", args).pipe(Effect.option)
        if (Option.isNone(output) || !output.value) continue
        const limit = Math.min(PER_CHECK_LOG_BYTES, remaining)
        const bounded = tailUtf8(output.value, limit)
        if (!bounded) continue
        remaining -= Buffer.byteLength(bounded, "utf8")
        logs.push({ name: check.name, log: bounded })
      }
      return logs
    }),

  baseFailingChecks: (ref, baseBranch) =>
    Effect.gen(function* () {
      const parsed = parseGithubPullUrl(ref.url)
      if (!parsed) return new Set<string>()
      const encodedBase = encodeURIComponent(baseBranch)
      const failing = new Set<string>()
      const rawRuns = yield* exec(ref.directory, "gh", [
        "api",
        `repos/${parsed.owner}/${parsed.repo}/commits/${encodedBase}/check-runs?filter=latest&per_page=100`,
      ]).pipe(Effect.option)
      if (Option.isSome(rawRuns)) {
        const decoded = decodeBaseCheckRuns(rawRuns.value)
        if (Option.isSome(decoded)) {
          for (const run of decoded.value.check_runs ?? []) {
            const name = run.name?.trim()
            if (!name) continue
            if (mapCheckRunState(run.status, run.conclusion) === "failing") failing.add(name)
          }
        }
      }
      const rawStatus = yield* exec(ref.directory, "gh", [
        "api",
        `repos/${parsed.owner}/${parsed.repo}/commits/${encodedBase}/status`,
      ]).pipe(Effect.option)
      if (Option.isSome(rawStatus)) {
        const decoded = decodeBaseStatus(rawStatus.value)
        if (Option.isSome(decoded)) {
          for (const status of decoded.value.statuses ?? []) {
            const name = status.context?.trim()
            if (!name) continue
            if (mapStatusContextState(status.state) === "failing") failing.add(name)
          }
        }
      }
      return failing
    }),
})

export const readers = (exec: Exec): ReadonlyArray<Reader> => [githubReader(exec)]

export const readerFor = (url: string, exec: Exec): Reader | undefined =>
  readers(exec).find((reader) => reader.handles(url))
