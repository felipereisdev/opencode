export * as RepositoryTool from "./repository.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { optional } from "@opencode/schema/schema"
import { AppProcess } from "@opencode/util/process"
import { Effect, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { Location } from "../../location.js"
import { ProjectWorkspace } from "../../registered-project/workspace.js"
import { AbsolutePath } from "../../schema.js"
import { Snapshot } from "../../snapshot.js"
import { Task } from "../../task.js"
import { Worktree } from "../../worktree.js"

export const name = "repository_checkout"

const Input = Schema.Struct({
  repository: Schema.String.annotate({ description: "The repository's name, as the project lists it." }),
  branch: Schema.String.pipe(optional).annotate({
    description:
      "A new branch to create in the worktree, when the work will be committed. Use the same name in every repository of one change. Omit it in a board task, which names its own.",
  }),
})

const Output = Schema.Struct({
  directory: Schema.String,
  /** False when the repository already had its worktree. */
  created: Schema.Boolean,
})

export const Plugin = {
  id: "opencode.tool.repository",
  effect: Effect.fn("RepositoryTool.Plugin")(function* (ctx: Context) {
    const workspace = yield* ProjectWorkspace.Service
    // Elsewhere the agent changes the repositories where they are.
    if ((yield* workspace.info()).kind === "checkout") return
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const snapshot = yield* Snapshot.Service
    const tasks = yield* Task.Service
    const worktrees = yield* Worktree.Service
    // Two calls for one repository make one worktree.
    const lock = yield* Semaphore.make(1)

    const git = (directory: string, ...args: ReadonlyArray<string>) =>
      processes.run(ChildProcess.make("git", args, { cwd: directory, extendEnv: true, stdin: "ignore" })).pipe(
        Effect.map((result) => ({
          ok: result.exitCode === 0,
          text: (result.exitCode === 0 ? result.stdout : result.stderr).toString("utf8").trim(),
        })),
        Effect.catch((error) => Effect.succeed({ ok: false, text: error.message })),
      )

    /** The base branch as the remote has it, or as the checkout has it, else what the checkout is on. */
    const start = Effect.fnUntraced(function* (repository: ProjectWorkspace.Repository) {
      const base = repository.base
      if (!base) return undefined
      const fetched = yield* git(repository.directory, "fetch", "origin", base)
      const refs = fetched.ok ? [`origin/${base}`, base] : [base, `origin/${base}`]
      for (const ref of refs)
        if ((yield* git(repository.directory, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)).ok) return ref
      return undefined
    })

    const checkout = Effect.fnUntraced(function* (repository: ProjectWorkspace.Repository, branch: string | undefined) {
      const ref = yield* start(repository)
      const created = yield* worktrees
        .create({
          projectID: repository.projectID,
          from: AbsolutePath.make(repository.directory),
          directory: location.directory,
          name: repository.name,
          ...(ref ? { branch: ref } : {}),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ToolFailure({ message: `Could not create the worktree: ${error.message || error._tag}`, error }),
          ),
        )
      if (branch) {
        const switched = yield* git(created.directory, "switch", "-c", branch)
        if (!switched.ok) {
          // Without its branch the worktree would be in the way of the next attempt.
          yield* worktrees
            .remove({ projectID: repository.projectID, directory: created.directory, force: true })
            .pipe(Effect.ignore)
          return yield* new ToolFailure({ message: `Could not create the branch ${branch}: ${switched.text}` })
        }
      }
      return { directory: created.directory, from: ref }
    })

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name,
          description:
            "Create this session's own git worktree of one of the project's repositories, so it can be changed without touching the registered checkout. Call it once for each repository the work changes, before the first change there, and never for one you only read. Returns the worktree's path; a repository that already has one keeps it.",
          input: Input,
          output: Output,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const wanted = input.repository.trim().replace(/\/+$/, "").toLowerCase()
              const { kind, projects } = yield* workspace.info()
              const repositories = projects.flatMap((project) => project.repositories)
              const repository = repositories.find((entry) => entry.name.toLowerCase() === wanted)
              if (!repository)
                return yield* new ToolFailure({
                  message: `The project has no repository ${input.repository}. It has: ${repositories.map((entry) => entry.name).join(", ")}.`,
                })
              if (repository.checkout)
                return {
                  output: { directory: repository.checkout, created: false },
                  content: `${repository.name} already has its worktree at ${repository.checkout}.`,
                }
              const made =
                kind === "task"
                  ? yield* tasks.orchestration
                      .checkout(context.sessionID, repository.name)
                      .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
                  : yield* checkout(repository, input.branch?.trim() || undefined)
              // The snapshot of what it is before any change, which undoing them goes back to.
              yield* snapshot.capture()
              return {
                output: { directory: made.directory, created: true },
                content: [
                  `Created the worktree of ${repository.name} at ${made.directory}${made.from ? `, from ${made.from}` : ""}${
                    kind === "folder" && !input.branch ? ", on no branch: create one before you commit" : ""
                  }.`,
                  `Make every change to ${repository.name} there. Its instructions file, when it has one, is ${path.join(made.directory, "AGENTS.md")} or CLAUDE.md beside it.`,
                ].join("\n"),
              }
            }).pipe(lock.withPermit),
        })
      })
      .pipe(Effect.orDie)
  }),
}
