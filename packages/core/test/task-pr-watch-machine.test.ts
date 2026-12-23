import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { GitHub } from "../src/git-host/github.js"
import { normalizeHostUrl } from "../src/git-host/remote.js"
import { PullRequestHost } from "../src/task/pull-request.js"
import { TaskPrWatch } from "../src/task/pr-watch.js"

const snap = (change: Partial<PullRequestHost.Snapshot> = {}): PullRequestHost.Snapshot => ({
  state: "open",
  draft: false,
  headSha: "sha1",
  baseBranch: "main",
  checks: [],
  reviews: [],
  ...change,
})

const check = (
  name: string,
  state: PullRequestHost.CheckRun["state"],
  extra: Partial<PullRequestHost.CheckRun> = {},
): PullRequestHost.CheckRun => ({
  id: `chk_${name}`,
  name,
  state,
  kind: "check",
  ...extra,
})

const review = (
  author: string,
  state: PullRequestHost.Review["state"],
  extra: Partial<PullRequestHost.Review> = {},
): PullRequestHost.Review => ({
  id: `rev_${author}_${state}`,
  author,
  trusted: true,
  state,
  body: `Please fix ${author}`,
  ...extra,
})

describe("TaskPrWatch.summarizeChecks", () => {
  test("returns none for empty or all-skipped checks", () => {
    expect(TaskPrWatch.summarizeChecks([])).toBe("none")
    expect(TaskPrWatch.summarizeChecks([check("lint", "skipped"), check("docs", "skipped")])).toBe("none")
  })

  test("returns pending when any check is still pending, even if another failed", () => {
    expect(TaskPrWatch.summarizeChecks([check("test", "failing"), check("build", "pending")])).toBe("pending")
  })

  test("returns failing when no check is pending and at least one failed", () => {
    expect(TaskPrWatch.summarizeChecks([check("lint", "passing"), check("test", "failing")])).toBe("failing")
  })

  test("returns passing when checks exist and none are pending or failing", () => {
    expect(TaskPrWatch.summarizeChecks([check("lint", "passing"), check("docs", "skipped")])).toBe("passing")
  })
})

describe("TaskPrWatch.trustedChangeRequests", () => {
  test("ignores untrusted reviewers and respects latest decisive review per author", () => {
    const reviews: PullRequestHost.Review[] = [
      review("stranger", "changes_requested", { trusted: false, body: "ignore me" }),
      review("alice", "changes_requested", { body: "first request" }),
      review("alice", "commented", { body: "just a comment" }),
      review("bob", "changes_requested", { body: "fix tests" }),
      review("bob", "approved", { body: "lgtm now" }),
      review("carol", "changes_requested", { body: "rename var" }),
      review("carol", "dismissed", { body: "" }),
      review("dave", "changes_requested", { id: "rev_dave_old", body: "old" }),
      review("dave", "changes_requested", { id: "rev_dave_new", body: "updated feedback" }),
    ]
    expect(TaskPrWatch.trustedChangeRequests(reviews)).toEqual([
      { id: "rev_alice_changes_requested", author: "alice", body: "first request" },
      { id: "rev_dave_new", author: "dave", body: "updated feedback" },
    ])
  })
})

describe("TaskPrWatch.step", () => {
  test("passing PR stays watching without enqueuing a fix", () => {
    const state = TaskPrWatch.initial(1_000)
    expect(state.phase).toBe("watching")
    if (state.phase === "watching") expect(state.nextPollAt).toBe(1_000 + TaskPrWatch.POLL_INTERVAL_MS)

    const next = TaskPrWatch.step(state, {
      type: "polled",
      now: 70_000,
      snapshot: snap({ checks: [check("unit", "passing")] }),
      baseFailingChecks: new Set(),
    })
    expect(next.state.phase).toBe("watching")
    if (next.state.phase === "watching") {
      expect(next.state.rounds).toBe(0)
      expect(next.state.nextPollAt).toBe(70_000 + TaskPrWatch.POLL_INTERVAL_MS)
      expect(next.state.lastHeadSha).toBe("sha1")
    }
    expect(next.actions).toEqual([
      {
        type: "update_pr",
        patch: {
          state: "open",
          draft: false,
          checks: "passing",
          changesRequested: false,
          checkedAt: 70_000,
          needsAttention: false,
        },
      },
    ])
  })

  test("waits while checks are pending before reacting to failing checks", () => {
    const state = TaskPrWatch.initial(1_000)
    const pending = TaskPrWatch.step(state, {
      type: "polled",
      now: 70_000,
      snapshot: snap({ checks: [check("unit", "failing"), check("build", "pending")] }),
      baseFailingChecks: new Set(),
    })
    expect(pending.state.phase).toBe("watching")
    expect(pending.actions.some((action) => action.type === "enqueue_fix")).toBe(false)

    const settled = TaskPrWatch.step(pending.state, {
      type: "polled",
      now: 130_000,
      snapshot: snap({ checks: [check("unit", "failing"), check("build", "passing")] }),
      baseFailingChecks: new Set(),
    })
    expect(settled.state.phase).toBe("fixing")
    if (settled.state.phase === "fixing") {
      expect(settled.state.rounds).toBe(1)
      expect(settled.state.reacted).toEqual(["sha1:checks"])
      expect(settled.state.trigger.cause).toBe("checks")
      expect(settled.state.trigger.failedChecks.map((entry) => entry.name)).toEqual(["unit"])
    }
    expect(settled.actions.some((action) => action.type === "enqueue_fix")).toBe(true)
  })

  test("combines failing checks and trusted review changes_requested into cause both", () => {
    const state = TaskPrWatch.initial(0)
    const next = TaskPrWatch.step(state, {
      type: "polled",
      now: 60_000,
      snapshot: snap({
        checks: [check("unit", "failing")],
        reviews: [review("alice", "changes_requested", { body: "Add a test" })],
      }),
      baseFailingChecks: new Set(),
    })
    expect(next.state.phase).toBe("fixing")
    if (next.state.phase === "fixing") {
      expect(next.state.reacted).toEqual(["sha1:checks", "review:rev_alice_changes_requested"])
      expect(next.state.trigger.cause).toBe("both")
      expect(next.state.trigger.failedChecks.map((entry) => entry.name)).toEqual(["unit"])
      expect(next.state.trigger.reviews).toEqual([
        { id: "rev_alice_changes_requested", author: "alice", body: "Add a test" },
      ])
    }
  })

  test("does not re-trigger on the same changes_requested review after fix commit, but reacts to a new review", () => {
    const first = TaskPrWatch.step(TaskPrWatch.initial(0), {
      type: "polled",
      now: 60_000,
      snapshot: snap({
        headSha: "sha1",
        reviews: [review("alice", "changes_requested", { id: "r1", body: "Rename helper" })],
      }),
      baseFailingChecks: new Set(),
    })
    expect(first.state.phase).toBe("fixing")
    const pushed = TaskPrWatch.step(first.state, {
      type: "fix_pushed",
      now: 80_000,
      newHeadSha: "sha2",
    })
    expect(pushed.state.phase).toBe("watching")

    // On GitHub, r1 remains CHANGES_REQUESTED after sha2 is pushed: must NOT re-trigger.
    const sameReviewNewSha = TaskPrWatch.step(pushed.state, {
      type: "polled",
      now: 140_000,
      snapshot: snap({
        headSha: "sha2",
        reviews: [review("alice", "changes_requested", { id: "r1", body: "Rename helper" })],
      }),
      baseFailingChecks: new Set(),
    })
    expect(sameReviewNewSha.state.phase).toBe("watching")
    expect(sameReviewNewSha.actions.some((action) => action.type === "enqueue_fix")).toBe(false)

    // A brand-new review (r2) on sha2 DOES trigger a new round.
    const newReview = TaskPrWatch.step(sameReviewNewSha.state, {
      type: "polled",
      now: 200_000,
      snapshot: snap({
        headSha: "sha2",
        reviews: [
          review("alice", "changes_requested", { id: "r1", body: "Rename helper" }),
          review("bob", "changes_requested", { id: "r2", body: "Handle empty array" }),
        ],
      }),
      baseFailingChecks: new Set(),
    })
    expect(newReview.state.phase).toBe("fixing")
    if (newReview.state.phase === "fixing") {
      expect(newReview.state.rounds).toBe(2)
      expect(newReview.state.trigger.reviews).toEqual([{ id: "r2", author: "bob", body: "Handle empty array" }])
    }
  })

  test("notes base-branch failures once and does not enqueue a fix for them", () => {
    const state = TaskPrWatch.initial(0)
    const first = TaskPrWatch.step(state, {
      type: "polled",
      now: 60_000,
      snapshot: snap({ checks: [check("flaky-base", "failing")] }),
      baseFailingChecks: new Set(["flaky-base"]),
    })
    expect(first.state.phase).toBe("watching")
    expect(first.actions.filter((action) => action.type === "enqueue_fix")).toEqual([])
    const comments = first.actions.filter((action) => action.type === "comment")
    expect(comments.length).toBe(1)
    expect(comments[0]?.type === "comment" ? comments[0].body : "").toContain("flaky-base")

    const second = TaskPrWatch.step(first.state, {
      type: "polled",
      now: 120_000,
      snapshot: snap({ checks: [check("flaky-base", "failing")] }),
      baseFailingChecks: new Set(["flaky-base"]),
    })
    expect(second.state.phase).toBe("watching")
    expect(second.actions.filter((action) => action.type === "comment")).toEqual([])
    expect(second.actions.filter((action) => action.type === "enqueue_fix")).toEqual([])
  })

  test("does not react twice to the same headSha and cause", () => {
    const first = TaskPrWatch.step(TaskPrWatch.initial(0), {
      type: "polled",
      now: 60_000,
      snapshot: snap({ headSha: "sha1", checks: [check("unit", "failing")] }),
      baseFailingChecks: new Set(),
    })
    const pushedSame = TaskPrWatch.step(first.state, {
      type: "fix_pushed",
      now: 80_000,
      newHeadSha: "sha1",
    })
    expect(pushedSame.state.phase).toBe("watching")
    expect(pushedSame.actions).toEqual([])

    const again = TaskPrWatch.step(pushedSame.state, {
      type: "polled",
      now: 140_000,
      snapshot: snap({ headSha: "sha1", checks: [check("unit", "failing")] }),
      baseFailingChecks: new Set(),
    })
    expect(again.state.phase).toBe("watching")
    expect(again.actions.some((action) => action.type === "enqueue_fix")).toBe(false)
  })

  test("marks checks pending when fix_pushed advances headSha", () => {
    const fixing = TaskPrWatch.step(TaskPrWatch.initial(0), {
      type: "polled",
      now: 60_000,
      snapshot: snap({ headSha: "sha1", checks: [check("unit", "failing")] }),
      baseFailingChecks: new Set(),
    })
    const pushed = TaskPrWatch.step(fixing.state, {
      type: "fix_pushed",
      now: 80_000,
      newHeadSha: "sha2",
    })
    expect(pushed.state.phase).toBe("watching")
    if (pushed.state.phase === "watching") expect(pushed.state.lastHeadSha).toBe("sha2")
    expect(pushed.actions).toEqual([
      {
        type: "update_pr",
        patch: { checks: "pending", checkedAt: 80_000, needsAttention: false },
      },
    ])
  })

  test("stops after 3 rounds, leaves one attention comment, and clears needsAttention if fixed manually", () => {
    let state: TaskPrWatch.State = TaskPrWatch.initial(0)
    for (let round = 1; round <= TaskPrWatch.MAX_ROUNDS; round++) {
      const polled = TaskPrWatch.step(state, {
        type: "polled",
        now: round * 100_000,
        snapshot: snap({ headSha: `sha${round}`, checks: [check("unit", "failing")] }),
        baseFailingChecks: new Set(),
      })
      expect(polled.state.phase).toBe("fixing")
      const pushed = TaskPrWatch.step(polled.state, {
        type: "fix_pushed",
        now: round * 100_000 + 10_000,
        newHeadSha: `sha${round + 1}`,
      })
      state = pushed.state
    }
    const fourth = TaskPrWatch.step(state, {
      type: "polled",
      now: 400_000,
      snapshot: snap({
        headSha: "sha4",
        checks: [check("unit", "failing")],
        reviews: [review("alice", "changes_requested", { body: "Still broken" })],
      }),
      baseFailingChecks: new Set(),
    })
    expect(fourth.state.phase).toBe("stopped")
    if (fourth.state.phase === "stopped") expect(fourth.state.reason).toBe("max_rounds")
    expect(fourth.actions.some((action) => action.type === "enqueue_fix")).toBe(false)
    const comment = fourth.actions.find((action) => action.type === "comment")
    expect(comment?.type === "comment" ? comment.body : "").toContain("3")
    expect(comment?.type === "comment" ? comment.body : "").toContain("unit")
    expect(comment?.type === "comment" ? comment.body : "").toContain("alice")
    const update = fourth.actions.find((action) => action.type === "update_pr")
    expect(update?.type === "update_pr" ? update.patch.needsAttention : undefined).toBe(true)

    // Subsequent failing poll while stopped never comments again or enqueues a fix.
    const fifth = TaskPrWatch.step(fourth.state, {
      type: "polled",
      now: 500_000,
      snapshot: snap({ headSha: "sha5", checks: [check("unit", "failing")] }),
      baseFailingChecks: new Set(),
    })
    expect(fifth.state.phase).toBe("stopped")
    expect(fifth.actions.filter((action) => action.type === "comment")).toEqual([])
    expect(fifth.actions.filter((action) => action.type === "enqueue_fix")).toEqual([])

    // Manual fix makes checks pass and reviews clear -> needsAttention becomes false.
    const green = TaskPrWatch.step(fifth.state, {
      type: "polled",
      now: 600_000,
      snapshot: snap({ headSha: "sha6", checks: [check("unit", "passing")], reviews: [] }),
      baseFailingChecks: new Set(),
    })
    expect(green.state.phase).toBe("stopped")
    const greenUpdate = green.actions.find((action) => action.type === "update_pr")
    expect(greenUpdate?.type === "update_pr" ? greenUpdate.patch.needsAttention : undefined).toBe(false)

    // While stopped, if only a base-branch check fails, needsAttention also clears.
    const baseOnly = TaskPrWatch.step(fifth.state, {
      type: "polled",
      now: 650_000,
      snapshot: snap({ headSha: "sha6", checks: [check("flaky-base", "failing")], reviews: [] }),
      baseFailingChecks: new Set(["flaky-base"]),
    })
    const baseUpdate = baseOnly.actions.find((action) => action.type === "update_pr")
    expect(baseUpdate?.type === "update_pr" ? baseUpdate.patch.needsAttention : undefined).toBe(false)
  })

  test("transitions to settled on merged or closed from any active phase", () => {
    for (const finalState of ["merged", "closed"] as const) {
      const next = TaskPrWatch.step(TaskPrWatch.initial(0), {
        type: "polled",
        now: 60_000,
        snapshot: snap({ state: finalState, checks: [check("unit", "passing")] }),
        baseFailingChecks: new Set(),
      })
      expect(next.state).toEqual({ phase: "settled", finalState, settledAt: 60_000 })
      expect(next.actions).toEqual([
        {
          type: "update_pr",
          patch: {
            state: finalState,
            draft: false,
            checks: "passing",
            changesRequested: false,
            checkedAt: 60_000,
            needsAttention: false,
          },
        },
      ])
      // Settled ignores further events.
      expect(
        TaskPrWatch.step(next.state, { type: "poll_failed", now: 70_000, error: "boom" }),
      ).toEqual({ state: next.state, actions: [] })
    }
  })

  test("backs off progressively on poll_failed and resets on success", () => {
    let state: TaskPrWatch.State = TaskPrWatch.initial(0)
    const expectedDelays = [60_000, 120_000, 300_000, 600_000, 600_000]
    for (const [index, delay] of expectedDelays.entries()) {
      const now = (index + 1) * 1_000_000
      const res = TaskPrWatch.step(state, { type: "poll_failed", now, error: "offline" })
      expect(res.actions).toEqual([])
      expect(res.state.phase).toBe("watching")
      if (res.state.phase === "watching") {
        expect(res.state.errors).toBe(index + 1)
        expect(res.state.nextPollAt).toBe(now + delay)
      }
      state = res.state
    }
    const recovered = TaskPrWatch.step(state, {
      type: "polled",
      now: 9_000_000,
      snapshot: snap({ checks: [check("unit", "passing")] }),
      baseFailingChecks: new Set(),
    })
    if (recovered.state.phase === "watching") {
      expect(recovered.state.errors).toBe(0)
      expect(recovered.state.nextPollAt).toBe(9_000_000 + TaskPrWatch.POLL_INTERVAL_MS)
    }
  })

  test("fix_failed transitions fixing to stopped with needsAttention and detail comment", () => {
    const fixing = TaskPrWatch.step(TaskPrWatch.initial(0), {
      type: "polled",
      now: 60_000,
      snapshot: snap({ checks: [check("unit", "failing")] }),
      baseFailingChecks: new Set(),
    })
    const failed = TaskPrWatch.step(fixing.state, {
      type: "fix_failed",
      now: 90_000,
      reason: "diverged",
      detail: "Branch diverged from origin.",
    })
    expect(failed.state.phase).toBe("stopped")
    if (failed.state.phase === "stopped") {
      expect(failed.state.reason).toBe("diverged")
      expect(failed.state.attentionCommented).toBe(true)
    }
    expect(failed.actions).toEqual([
      { type: "update_pr", patch: { needsAttention: true } },
      { type: "comment", body: "Branch diverged from origin." },
    ])
  })
})

describe("PullRequestHost.githubReader", () => {
  const makeHttp = (handler: (url: string, headers: Record<string, string>) => Response) =>
    HttpClient.make((req) => Effect.succeed(HttpClientResponse.fromWeb(req, handler(req.url, req.headers))))

  const makeReader = (handler: (url: string, headers: Record<string, string>) => Response) =>
    PullRequestHost.githubReader({
      connectionUrl: "https://github.com",
      token: "ghp_UnitTestToken0001",
      projectPath: "acme/widget",
      number: 42,
      http: makeHttp(handler),
    })

  test("GitHub.parsePullRequestUrl matches saved GitHub hosts only", () => {
    const conn = (raw: string) => {
      const normalized = normalizeHostUrl(raw)
      if (Result.isFailure(normalized)) throw new Error(normalized.failure)
      return normalized.success
    }
    const connections = [conn("https://github.com"), conn("https://ghe.corp.example")]
    expect(GitHub.parsePullRequestUrl("https://github.com/acme/widget/pull/42", connections)).toMatchObject({
      projectPath: "acme/widget",
      number: 42,
    })
    expect(GitHub.parsePullRequestUrl("https://ghe.corp.example/acme/widget/pull/7/files", connections)).toMatchObject({
      projectPath: "acme/widget",
      number: 7,
    })
    expect(GitHub.parsePullRequestUrl("https://github.com/acme/widget/issues/42", connections)).toBeUndefined()
    expect(GitHub.parsePullRequestUrl("https://gitlab.com/acme/widget/-/merge_requests/42", connections)).toBeUndefined()
    expect(GitHub.parsePullRequestUrl("https://codeberg.org/acme/widget/pulls/42", connections)).toBeUndefined()
    expect(GitHub.parsePullRequestUrl("not a url", connections)).toBeUndefined()
  })

  test("parses CheckRun, StatusContext, and trusted/untrusted reviews from GitHub REST API", async () => {
    const urls: Array<string> = []
    const reader = makeReader((url) => {
      urls.push(url)
      if (url === "https://api.github.com/repos/acme/widget/pulls/42") {
        return Response.json({
          number: 42,
          html_url: "https://github.com/acme/widget/pull/42",
          state: "open",
          draft: true,
          merged: false,
          head: { sha: "abc1234" },
          base: { ref: "dev" },
        })
      }
      if (url === "https://api.github.com/repos/acme/widget/commits/abc1234/check-runs?filter=latest&per_page=100") {
        return Response.json({
          check_runs: [
            {
              id: 101,
              name: "typecheck",
              status: "completed",
              conclusion: "success",
              html_url: "https://github.com/acme/widget/actions/runs/500/job/101",
            },
            {
              id: 102,
              name: "unit",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/acme/widget/actions/runs/500/job/102",
            },
            {
              id: 103,
              name: "lint",
              status: "in_progress",
              conclusion: null,
              html_url: "https://github.com/acme/widget/actions/runs/500/job/103",
            },
            {
              id: 104,
              name: "optional-check",
              status: "completed",
              conclusion: "skipped",
              html_url: "",
            },
          ],
        })
      }
      if (url === "https://api.github.com/repos/acme/widget/commits/abc1234/status") {
        return Response.json({
          statuses: [
            {
              context: "ci/buildkite",
              state: "error",
              target_url: "https://buildkite.com/acme/builds/9",
            },
            {
              context: "ci/deploy-preview",
              state: "expected",
              target_url: "https://preview.example.com/1",
            },
          ],
        })
      }
      if (url === "https://api.github.com/repos/acme/widget/pulls/42/reviews?per_page=100") {
        return Response.json([
          {
            id: "PRR_1",
            user: { login: "maintainer" },
            author_association: "MEMBER",
            state: "CHANGES_REQUESTED",
            body: "Fix edge case",
            submitted_at: "2026-01-01T00:00:00Z",
          },
          {
            id: "PRR_2",
            user: { login: "driveby" },
            author_association: "NONE",
            state: "CHANGES_REQUESTED",
            body: "Ignore this",
            submitted_at: "2026-01-01T00:01:00Z",
          },
          {
            id: "PRR_3",
            user: { login: "owner" },
            author_association: "OWNER",
            state: "APPROVED",
            body: "Looks good",
          },
          {
            id: "PRR_4",
            user: { login: "collab" },
            author_association: "COLLABORATOR",
            state: "DISMISSED",
            body: "",
          },
        ])
      }
      return Response.json({ message: "Not Found" }, { status: 404 })
    })

    const snapshot = await Effect.runPromise(
      reader.read({ url: "https://github.com/acme/widget/pull/42", directory: "/repo" }),
    )
    expect(urls).toContain("https://api.github.com/repos/acme/widget/pulls/42")
    expect(urls).toContain(
      "https://api.github.com/repos/acme/widget/commits/abc1234/check-runs?filter=latest&per_page=100",
    )
    expect(urls).toContain("https://api.github.com/repos/acme/widget/commits/abc1234/status")
    expect(urls).toContain("https://api.github.com/repos/acme/widget/pulls/42/reviews?per_page=100")
    expect(snapshot.state).toBe("open")
    expect(snapshot.draft).toBe(true)
    expect(snapshot.headSha).toBe("abc1234")
    expect(snapshot.baseBranch).toBe("dev")
    expect(snapshot.checks).toEqual([
      {
        id: "101",
        name: "typecheck",
        state: "passing",
        url: "https://github.com/acme/widget/actions/runs/500/job/101",
        kind: "check",
      },
      {
        id: "102",
        name: "unit",
        state: "failing",
        url: "https://github.com/acme/widget/actions/runs/500/job/102",
        kind: "check",
      },
      {
        id: "103",
        name: "lint",
        state: "pending",
        url: "https://github.com/acme/widget/actions/runs/500/job/103",
        kind: "check",
      },
      {
        id: "104",
        name: "optional-check",
        state: "skipped",
        kind: "check",
      },
      {
        id: "https://buildkite.com/acme/builds/9",
        name: "ci/buildkite",
        state: "failing",
        url: "https://buildkite.com/acme/builds/9",
        kind: "status",
      },
      {
        id: "https://preview.example.com/1",
        name: "ci/deploy-preview",
        state: "pending",
        url: "https://preview.example.com/1",
        kind: "status",
      },
    ])
    expect(snapshot.reviews).toEqual([
      {
        id: "PRR_1",
        author: "maintainer",
        trusted: true,
        state: "changes_requested",
        body: "Fix edge case",
        submittedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "PRR_2",
        author: "driveby",
        trusted: false,
        state: "changes_requested",
        body: "Ignore this",
        submittedAt: "2026-01-01T00:01:00Z",
      },
      {
        id: "PRR_3",
        author: "owner",
        trusted: true,
        state: "approved",
        body: "Looks good",
      },
      {
        id: "PRR_4",
        author: "collab",
        trusted: true,
        state: "dismissed",
        body: "",
      },
    ])
  })

  test("fetches bounded tail failure logs for job and run URLs and skips failing fetches", async () => {
    const calls: Array<string> = []
    const reader = makeReader((url) => {
      calls.push(url)
      if (url.endsWith("/actions/jobs/101/logs")) return new Response("A".repeat(5000) + "TAIL_MARKER_101")
      if (url.endsWith("/actions/jobs/202/logs")) return new Response("forbidden", { status: 403 })
      if (url.includes("/actions/runs/303/jobs")) {
        return Response.json({ jobs: [{ id: 3030, status: "completed", conclusion: "failure" }] })
      }
      if (url.endsWith("/actions/jobs/3030/logs")) return new Response("RUN_LOG_303")
      return new Response("Not Found", { status: 404 })
    })
    const logs = await Effect.runPromise(
      reader.failureLogs(
        { url: "https://github.com/acme/widget/pull/42", directory: "/repo" },
        [
          check("job-check", "failing", { url: "https://github.com/acme/widget/actions/runs/500/job/101" }),
          check("broken-job", "failing", { url: "https://github.com/acme/widget/actions/runs/500/job/202" }),
          check("run-only", "failing", { url: "https://github.com/acme/widget/actions/runs/303" }),
          check("external", "failing", { url: "https://buildkite.com/acme/builds/9", kind: "status" }),
        ],
        5000,
      ),
    )
    expect(calls).toEqual([
      "https://api.github.com/repos/acme/widget/actions/jobs/101/logs",
      "https://api.github.com/repos/acme/widget/actions/jobs/202/logs",
      "https://api.github.com/repos/acme/widget/actions/runs/303/jobs?filter=latest&per_page=100",
      "https://api.github.com/repos/acme/widget/actions/jobs/3030/logs",
    ])
    expect(logs.length).toBe(2)
    expect(logs[0]?.name).toBe("job-check")
    expect(logs[0]?.log.startsWith("[... truncated ...]\n")).toBe(true)
    expect(logs[0]?.log.endsWith("TAIL_MARKER_101")).toBe(true)
    expect(Buffer.byteLength(logs[0]!.log, "utf8")).toBeLessThanOrEqual(4096)
    expect(logs[1]?.name).toBe("run-only")
    expect(logs[1]?.log).toBe("RUN_LOG_303")

    // Total maxBytes cap stops fetching further checks once exhausted.
    const cappedCalls: Array<string> = []
    const cappedReader = makeReader((url) => {
      cappedCalls.push(url)
      return new Response("B".repeat(200) + "END")
    })
    const cappedLogs = await Effect.runPromise(
      cappedReader.failureLogs(
        { url: "https://github.com/acme/widget/pull/42", directory: "/repo" },
        [
          check("first", "failing", { url: "https://github.com/acme/widget/actions/runs/1/job/1" }),
          check("second", "failing", { url: "https://github.com/acme/widget/actions/runs/1/job/2" }),
        ],
        80,
      ),
    )
    expect(cappedCalls.length).toBe(1)
    expect(cappedLogs.length).toBe(1)
    expect(Buffer.byteLength(cappedLogs[0]!.log, "utf8")).toBeLessThanOrEqual(80)
    expect(cappedLogs[0]!.log.endsWith("END")).toBe(true)
  })

  test("extracts base branch failing check-runs (filter=latest) and commit statuses, falling back to empty set on error", async () => {
    const calls: Array<string> = []
    const reader = makeReader((url) => {
      calls.push(url)
      if (url.includes("fail")) return new Response("error", { status: 500 })
      if (url.endsWith("/status")) {
        return Response.json({
          statuses: [
            { context: "ci/buildkite", state: "error" },
            { context: "ci/ok", state: "success" },
          ],
        })
      }
      return Response.json({
        check_runs: [
          { name: "lint", status: "completed", conclusion: "success" },
          { name: "flaky", status: "completed", conclusion: "failure" },
          { name: "timed", status: "completed", conclusion: "timed_out" },
          { name: "skipped", status: "completed", conclusion: "skipped" },
          { name: "running", status: "in_progress", conclusion: null },
        ],
      })
    })
    const failing = await Effect.runPromise(
      reader.baseFailingChecks({ url: "https://github.com/acme/widget/pull/42", directory: "/repo" }, "main"),
    )
    expect(calls).toEqual([
      "https://api.github.com/repos/acme/widget/commits/main/check-runs?filter=latest&per_page=100",
      "https://api.github.com/repos/acme/widget/commits/main/status",
    ])
    expect([...failing].sort()).toEqual(["ci/buildkite", "flaky", "timed"])

    const empty = await Effect.runPromise(
      reader.baseFailingChecks({ url: "https://github.com/acme/widget/pull/42", directory: "/repo" }, "fail/branch"),
    )
    expect([...empty]).toEqual([])
  })
})
