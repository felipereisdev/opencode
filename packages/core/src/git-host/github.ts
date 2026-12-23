export * as GitHub from "./github.js"

import { Effect, Schema } from "effect"
import { ChildProcess } from "effect/process"
import type { AppProcess } from "@opencode/util/process"
import type { Task } from "@opencode/schema/task"

export class GitHubError extends Schema.TaggedError<GitHubError>()("GitHost.GitHubError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface PublishInput {
  readonly directory: string
  readonly branch: string
  readonly base?: string
  readonly title: string
  readonly body: string
  readonly draft: boolean
}

function runGh(processes: AppProcess.Interface, cwd: string, args: ReadonlyArray<string>) {
  return processes.run(ChildProcess.make("gh", [...args], { cwd, extendEnv: true, stdin: "ignore" })).pipe(
    Effect.mapError((error) => new GitHubError({ reason: `gh failed to start: ${error.message}` })),
    Effect.flatMap((result) => {
      const out = result.stdout.toString("utf8").trim()
      if (result.exitCode === 0) return Effect.succeed(out)
      const err = result.stderr.toString("utf8").trim() || out
      return Effect.fail(new GitHubError({ reason: `gh ${args[0]} failed: ${err}` }))
    }),
  )
}

export function signedIn(processes: AppProcess.Interface, cwd: string, host: string): Effect.Effect<boolean> {
  if (!host || host.startsWith("-") || /\s/.test(host)) return Effect.succeed(false)
  return processes
    .run(ChildProcess.make("gh", ["auth", "status", "--hostname", host], { cwd, extendEnv: true, stdin: "ignore" }))
    .pipe(
      Effect.map((result) => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )
}

export function publish(processes: AppProcess.Interface, input: PublishInput) {
  return runGh(processes, input.directory, [
    "pr",
    "create",
    "--title",
    input.title,
    "--body",
    input.body,
    "--head",
    input.branch,
    ...(input.base ? ["--base", input.base] : []),
    ...(input.draft ? ["--draft"] : []),
  ]).pipe(
    Effect.map((out): Task.PullRequest => {
      const link = out.split("\n").findLast((line) => line.startsWith("http")) ?? out
      const number = Number(link.match(/\/(\d+)$/)?.[1])
      return {
        url: link,
        ...(Number.isFinite(number) ? { number } : {}),
        ...(input.draft ? { draft: input.draft } : {}),
        host: "github",
      }
    }),
  )
}

export function merged(processes: AppProcess.Interface, directory: string, url: string): Effect.Effect<boolean> {
  return runGh(processes, directory, ["pr", "view", url, "--json", "state", "--jq", ".state"]).pipe(
    Effect.map((state) => state === "MERGED"),
    Effect.orElseSucceed(() => false),
  )
}
