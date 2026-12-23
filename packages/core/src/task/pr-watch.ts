export * as TaskPrWatch from "./pr-watch.js"

import type { Task } from "@opencode/schema/task"
import type { PullRequestHost } from "./pull-request.js"

export const MAX_ROUNDS = 3
export const POLL_INTERVAL_MS = 60_000
export const ERROR_BACKOFF_MS = [60_000, 120_000, 300_000, 600_000] as const

export type CauseKind = "checks" | "changes_requested" | "both"

export interface FailedCheckRef {
  readonly id: string
  readonly name: string
  readonly url?: string
  readonly kind?: "check" | "status"
}

export interface ReviewFeedback {
  readonly id: string
  readonly author: string
  readonly body: string
}

export interface FixTrigger {
  readonly headSha: string
  readonly cause: CauseKind
  readonly failedChecks: ReadonlyArray<FailedCheckRef>
  readonly reviews: ReadonlyArray<ReviewFeedback>
  readonly prompted?: boolean
}

export type StopReason = "max_rounds" | "diverged" | "worktree_gone" | "fix_failed" | "stopped_by_user"

interface ActiveState {
  readonly rounds: number
  readonly reacted: ReadonlyArray<string>
  readonly notedBaseFailures: ReadonlyArray<string>
  readonly errors: number
  readonly nextPollAt: number
  readonly lastHeadSha?: string
  readonly attentionCommented?: boolean
}

export type State =
  | (ActiveState & { readonly phase: "watching" })
  | (ActiveState & { readonly phase: "fixing"; readonly trigger: FixTrigger })
  | (ActiveState & { readonly phase: "stopped"; readonly reason: StopReason })
  | { readonly phase: "settled"; readonly finalState: "merged" | "closed"; readonly settledAt: number }

export type Event =
  | {
      readonly type: "polled"
      readonly now: number
      readonly snapshot: PullRequestHost.Snapshot
      readonly baseFailingChecks: ReadonlySet<string>
    }
  | { readonly type: "poll_failed"; readonly now: number; readonly error: string }
  | { readonly type: "fix_pushed"; readonly now: number; readonly newHeadSha?: string }
  | {
      readonly type: "fix_failed"
      readonly now: number
      readonly reason: Exclude<StopReason, "max_rounds">
      readonly detail: string
    }

export interface PullRequestPatch {
  readonly state?: Task.PullRequestState
  readonly draft?: boolean
  readonly checks?: Task.PullRequestChecks
  readonly changesRequested?: boolean
  readonly checkedAt?: number
  readonly needsAttention?: boolean
}

export type Action =
  | { readonly type: "update_pr"; readonly patch: PullRequestPatch }
  | { readonly type: "comment"; readonly body: string }
  | { readonly type: "enqueue_fix"; readonly trigger: FixTrigger }

export const initial = (now: number): State => ({
  phase: "watching",
  rounds: 0,
  reacted: [],
  notedBaseFailures: [],
  errors: 0,
  nextPollAt: now + POLL_INTERVAL_MS,
})

export const summarizeChecks = (checks: ReadonlyArray<PullRequestHost.CheckRun>): Task.PullRequestChecks => {
  if (checks.length === 0 || checks.every((check) => check.state === "skipped")) return "none"
  if (checks.some((check) => check.state === "pending")) return "pending"
  if (checks.some((check) => check.state === "failing")) return "failing"
  return "passing"
}

export const trustedChangeRequests = (
  reviews: ReadonlyArray<PullRequestHost.Review>,
): ReadonlyArray<ReviewFeedback> => {
  const decisive = new Map<string, PullRequestHost.Review>()
  for (const review of reviews) {
    if (!review.trusted) continue
    if (review.state === "changes_requested" || review.state === "approved" || review.state === "dismissed")
      decisive.set(review.author, review)
  }
  return [...decisive.values()]
    .filter((review) => review.state === "changes_requested")
    .map((review) => ({ id: review.id, author: review.author, body: review.body }))
}

export const step = (
  state: State,
  event: Event,
): { readonly state: State; readonly actions: ReadonlyArray<Action> } => {
  if (event.type === "poll_failed") {
    if (state.phase === "settled") return { state, actions: [] }
    const delay = ERROR_BACKOFF_MS[Math.min(state.errors, ERROR_BACKOFF_MS.length - 1)]!
    return {
      state: { ...state, errors: state.errors + 1, nextPollAt: event.now + delay },
      actions: [],
    }
  }

  if (event.type === "fix_pushed") {
    if (state.phase !== "fixing") return { state, actions: [] }
    const { trigger, ...base } = state
    const pushedNew = Boolean(event.newHeadSha && event.newHeadSha !== trigger.headSha)
    return {
      state: {
        ...base,
        phase: "watching",
        errors: 0,
        nextPollAt: event.now + POLL_INTERVAL_MS,
        lastHeadSha: event.newHeadSha ?? base.lastHeadSha,
      },
      actions: pushedNew
        ? [{ type: "update_pr", patch: { checks: "pending", checkedAt: event.now, needsAttention: false } }]
        : [],
    }
  }

  if (event.type === "fix_failed") {
    if (state.phase !== "fixing") return { state, actions: [] }
    const { trigger: _, ...base } = state
    return {
      state: {
        ...base,
        phase: "stopped",
        reason: event.reason,
        attentionCommented: true,
        errors: 0,
        nextPollAt: event.now + POLL_INTERVAL_MS,
      },
      actions: [
        { type: "update_pr", patch: { needsAttention: true } },
        { type: "comment", body: event.detail },
      ],
    }
  }

  // event.type === "polled"
  if (state.phase === "settled") return { state, actions: [] }
  const checksStatus = summarizeChecks(event.snapshot.checks)
  const trustedReviews = trustedChangeRequests(event.snapshot.reviews)
  const changesRequested = trustedReviews.length > 0

  if (event.snapshot.state === "merged" || event.snapshot.state === "closed") {
    return {
      state: { phase: "settled", finalState: event.snapshot.state, settledAt: event.now },
      actions: [
        {
          type: "update_pr",
          patch: {
            state: event.snapshot.state,
            draft: event.snapshot.draft,
            checks: checksStatus,
            changesRequested,
            checkedAt: event.now,
            needsAttention: false,
          },
        },
      ],
    }
  }

  if (state.phase === "fixing") return { state, actions: [] }

  if (state.phase === "stopped") {
    const settled = checksStatus !== "pending"
    const failing = settled ? event.snapshot.checks.filter((check) => check.state === "failing") : []
    const actionable = failing.filter((check) => !event.baseFailingChecks.has(check.name))
    const clean = settled && actionable.length === 0 && !changesRequested
    return {
      state: {
        ...state,
        errors: 0,
        nextPollAt: event.now + POLL_INTERVAL_MS,
        lastHeadSha: event.snapshot.headSha,
      },
      actions: [
        {
          type: "update_pr",
          patch: {
            state: "open",
            draft: event.snapshot.draft,
            checks: checksStatus,
            changesRequested,
            checkedAt: event.now,
            needsAttention: !clean,
          },
        },
      ],
    }
  }

  // state.phase === "watching" and snapshot.state === "open"
  const settled = checksStatus !== "pending"
  const failing = settled ? event.snapshot.checks.filter((check) => check.state === "failing") : []
  const baseOnly = failing.filter((check) => event.baseFailingChecks.has(check.name))
  const actionable = failing.filter((check) => !event.baseFailingChecks.has(check.name))

  const newBaseFailures = [...new Set(baseOnly.map((check) => check.name))].filter(
    (name) => !state.notedBaseFailures.includes(name),
  )
  const notedBaseFailures =
    newBaseFailures.length > 0 ? [...state.notedBaseFailures, ...newBaseFailures] : state.notedBaseFailures
  const baseActions: ReadonlyArray<Action> =
    newBaseFailures.length > 0 ? [{ type: "comment", body: baseFailureComment(newBaseFailures) }] : []

  const checksKey = `${event.snapshot.headSha}:checks`
  const needChecks = actionable.length > 0 && !state.reacted.includes(checksKey)
  // Deduplicate reviews by review ID so pushing a fix commit does not re-trigger on the same un-dismissed review,
  // while a new review submitted on the same commit still triggers a reaction.
  const unreactedReviews = trustedReviews.filter((review) => !state.reacted.includes(`review:${review.id}`))
  const needReviews = unreactedReviews.length > 0

  if (!needChecks && !needReviews) {
    const clearAttention = actionable.length === 0 && !changesRequested
    return {
      state: {
        ...state,
        notedBaseFailures,
        errors: 0,
        nextPollAt: event.now + POLL_INTERVAL_MS,
        lastHeadSha: event.snapshot.headSha,
      },
      actions: [
        {
          type: "update_pr",
          patch: {
            state: "open",
            draft: event.snapshot.draft,
            checks: checksStatus,
            changesRequested,
            checkedAt: event.now,
            ...(clearAttention ? { needsAttention: false } : {}),
          },
        },
        ...baseActions,
      ],
    }
  }

  if (state.rounds >= MAX_ROUNDS) {
    return {
      state: {
        ...state,
        phase: "stopped",
        reason: "max_rounds",
        notedBaseFailures,
        attentionCommented: true,
        errors: 0,
        nextPollAt: event.now + POLL_INTERVAL_MS,
        lastHeadSha: event.snapshot.headSha,
      },
      actions: [
        {
          type: "update_pr",
          patch: {
            state: "open",
            draft: event.snapshot.draft,
            checks: checksStatus,
            changesRequested,
            checkedAt: event.now,
            needsAttention: true,
          },
        },
        ...baseActions,
        ...(state.attentionCommented
          ? []
          : [{ type: "comment" as const, body: maxRoundsComment(actionable, trustedReviews) }]),
      ],
    }
  }

  const cause: CauseKind = needChecks && needReviews ? "both" : needChecks ? "checks" : "changes_requested"
  const trigger: FixTrigger = {
    headSha: event.snapshot.headSha,
    cause,
    failedChecks: needChecks
      ? actionable.map((check) => ({
          id: check.id,
          name: check.name,
          ...(check.url ? { url: check.url } : {}),
          ...(check.kind ? { kind: check.kind } : {}),
        }))
      : [],
    reviews: needReviews ? unreactedReviews : [],
  }
  const reacted = [
    ...state.reacted,
    ...(needChecks ? [checksKey] : []),
    ...unreactedReviews.map((review) => `review:${review.id}`),
  ]

  return {
    state: {
      ...state,
      phase: "fixing",
      trigger,
      rounds: state.rounds + 1,
      reacted,
      notedBaseFailures,
      errors: 0,
      nextPollAt: event.now + POLL_INTERVAL_MS,
      lastHeadSha: event.snapshot.headSha,
    },
    actions: [
      {
        type: "update_pr",
        patch: {
          state: "open",
          draft: event.snapshot.draft,
          checks: checksStatus,
          changesRequested,
          checkedAt: event.now,
          needsAttention: false,
        },
      },
      ...baseActions,
      { type: "enqueue_fix", trigger },
    ],
  }
}

function baseFailureComment(names: ReadonlyArray<string>): string {
  const list = names.map((name) => `\`${name}\``).join(", ")
  const verb = names.length === 1 ? "is" : "are"
  return `Pull request check ${list} ${verb} also failing on the base branch, so the board is leaving ${names.length === 1 ? "it" : "them"} alone.`
}

function maxRoundsComment(
  failingChecks: ReadonlyArray<PullRequestHost.CheckRun>,
  reviews: ReadonlyArray<ReviewFeedback>,
): string {
  const parts: Array<string> = [
    `Used all ${MAX_ROUNDS} automatic pull request fix rounds; this pull request now needs attention.`,
  ]
  if (failingChecks.length > 0) {
    parts.push(`Failing checks: ${failingChecks.map((check) => `\`${check.name}\``).join(", ")}.`)
  }
  if (reviews.length > 0) {
    const reviewers = reviews
      .map((review) => {
        const summary = review.body.trim().split("\n")[0]?.slice(0, 120)
        return summary ? `${review.author} (${summary})` : review.author
      })
      .join("; ")
    parts.push(`Changes requested by: ${reviewers}.`)
  }
  return parts.join("\n\n")
}
