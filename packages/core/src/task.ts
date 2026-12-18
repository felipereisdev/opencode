export * as Task from "./task.js"

import { asc, eq, inArray } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, FiberMap, Layer, Result, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Agent } from "@opencode/schema/agent"
import {
  CreateInput,
  ID,
  Info,
  pendingStages,
  PullRequest,
  Stage,
  STAGES,
  Stages,
  Status,
  UpdateInput,
} from "@opencode/schema/task"
import { Database } from "./database/database.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import { Session } from "./session.js"
import { SessionMessage } from "./session/message.js"
import { SessionSchema } from "./session/schema.js"
import { TaskTable } from "./task/sql.js"
import { Worktree } from "./worktree.js"

export { CreateInput, ID, Info, PullRequest, Stage, STAGES, Stages, Status, UpdateInput }

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Task.NotFoundError", { taskID: ID }) {
  override get message() {
    return `Task not found: ${this.taskID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Task.InvalidError", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

export interface ListInput {
  /** Only tasks in the project that owns this directory. */
  readonly directory?: string
}

export interface Interface {
  readonly list: (input: ListInput) => Effect.Effect<ReadonlyArray<Info>, InvalidError>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly create: (input: CreateInput) => Effect.Effect<Info, InvalidError>
  readonly update: (id: ID, input: UpdateInput) => Effect.Effect<Info, NotFoundError>
  readonly remove: (id: ID) => Effect.Effect<void, NotFoundError | InvalidError>
  /** Queues a task that has not started, or retries a failed one from the stage that failed. */
  readonly start: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Approves the plan, which queues the remaining stages, or the result, which publishes the pull request. */
  readonly approve: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Interrupts a running task and marks it failed, so it can be retried. */
  readonly stop: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Runs queued tasks until the server stops. */
  readonly run: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Task") {}

/** Tasks that run at the same time. Each one holds a Session busy for minutes. */
const CONCURRENCY = 2
const POLL = "2 seconds"

const PLAN = Agent.ID.make("plan")
const BUILD = Agent.ID.make("build")

type Row = typeof TaskTable.$inferSelect

const toInfo = (row: Row): Info => ({
  id: row.id,
  projectID: row.project_id,
  directory: row.directory,
  title: row.title,
  description: row.description ?? undefined,
  model: row.model ?? undefined,
  status: row.status,
  stage: row.stage ?? undefined,
  stages: row.stages,
  position: row.position,
  sessionID: row.session_id ?? undefined,
  worktree: row.worktree ?? undefined,
  branch: row.branch ?? undefined,
  base: row.base ?? undefined,
  pullRequest: row.pull_request ?? undefined,
  error: row.error ?? undefined,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const brief = (task: Info) => (task.description ? `${task.title}\n\n${task.description}` : task.title)

/** What the stage's agent receives. The plan stage runs read-only; the others edit the task's worktree. */
const prompt = (stage: Stage, task: Info) => {
  switch (stage) {
    case "plan":
      return `Task: ${brief(task)}\n\nInvestigate the code and write an implementation plan for this task: the files to change, the approach, and how to verify it. Do not change any file yet; the plan is reviewed before implementation.`
    case "implement":
      return "The plan was approved. Implement it now in this worktree. Keep the change focused on the task."
    case "review":
      return `Review the changes on this branch against ${task.base ?? "the base branch"} (git diff). Look for bugs, missing cases and leftovers, and fix what you find. Do not commit.`
    case "qa":
      return "Run the project's checks that cover this change (tests, typecheck, lint) and fix any failure. End with a short summary of what you verified. Do not commit."
  }
}

const branchName = (task: Info) => {
  const slug = task.title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "")
  return `opencode/${slug || "task"}-${task.id.slice(-6).toLowerCase()}`
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const worktrees = yield* Worktree.Service
    const processes = yield* AppProcess.Service
    const runs = yield* FiberMap.make<ID>()
    const writes = yield* Semaphore.make(1)

    const row = (id: ID) => db.select().from(TaskTable).where(eq(TaskTable.id, id)).get().pipe(Effect.orDie)

    const get = Effect.fn("Task.get")(function* (id: ID) {
      const found = yield* row(id)
      if (!found) return yield* new NotFoundError({ taskID: id })
      return toInfo(found)
    })

    /** Applies a change to the stored task. Writes are serialized so a run and an API call never interleave. */
    const patch = (id: ID, change: (task: Info) => Partial<Row> | undefined) =>
      writes.withPermit(
        Effect.gen(function* () {
          const task = yield* get(id)
          const values = change(task)
          if (!values) return task
          yield* db
            .update(TaskTable)
            .set({ ...values, time_updated: yield* Clock.currentTimeMillis })
            .where(eq(TaskTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return yield* get(id)
        }),
      )

    const exec = (cwd: string, command: string, args: string[]) =>
      processes.run(ChildProcess.make(command, args, { cwd, extendEnv: true, stdin: "ignore" })).pipe(
        Effect.mapError((error) => new InvalidError({ reason: `${command} failed to start: ${error.message}` })),
        Effect.flatMap((result) => {
          const out = result.stdout.toString("utf8").trim()
          if (result.exitCode === 0) return Effect.succeed(out)
          const err = result.stderr.toString("utf8").trim() || out
          return Effect.fail(new InvalidError({ reason: `${command} ${args[0]} failed: ${err}` }))
        }),
      )

    const resolveProject = (directory: string) =>
      projects
        .resolve(AbsolutePath.make(directory))
        .pipe(Effect.mapError(() => new InvalidError({ reason: `Not a project directory: ${directory}` })))

    /** Creates the task's worktree on a new branch and its Session there, once. */
    const workspace = Effect.fn("Task.workspace")(function* (task: Info) {
      if (task.sessionID && task.worktree) return task
      const base = yield* exec(task.directory, "git", ["rev-parse", "--abbrev-ref", "HEAD"])
      const branch = branchName(task)
      const created = yield* worktrees
        .create({ projectID: task.projectID, from: AbsolutePath.make(task.directory), name: branch.split("/")[1] })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Worktree: ${error.message}` })))
      yield* exec(created.directory, "git", ["switch", "-c", branch])
      const session = yield* sessions
        .create({
          title: task.title,
          agent: PLAN,
          model: task.model,
          metadata: { task: task.id },
          location: { directory: AbsolutePath.make(created.directory) },
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
      return yield* patch(task.id, () => ({
        session_id: session.id,
        worktree: created.directory,
        branch,
        base: base === "HEAD" ? undefined : base,
      })).pipe(Effect.orDie)
    })

    /** Runs one stage to completion in the task's Session. */
    const stage = Effect.fn("Task.stage")(function* (task: Info, current: Stage, sessionID: SessionSchema.ID) {
      yield* sessions.switchAgent({ sessionID, agent: current === "plan" ? PLAN : BUILD }).pipe(Effect.orDie)
      yield* sessions
        .prompt({
          sessionID,
          text: prompt(current, task),
          metadata: { source: "task", task: { id: task.id, stage: current } },
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Prompt: ${String(error)}` })))
      yield* sessions.wait(sessionID).pipe(Effect.orDie)
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      if (session.outcome === "failed" || session.outcome === "interrupted") {
        const [last] = yield* sessions
          .messages({ sessionID, type: "idle", order: "desc", limit: 1 })
          .pipe(Effect.orElseSucceed((): SessionMessage.Info[] => []))
        const detail = last && "error" in last && last.error ? `: ${last.error.message}` : ""
        return yield* new InvalidError({ reason: `The ${current} stage ${session.outcome}${detail}` })
      }
    })

    const fail = (id: ID, reason: string, stage?: Stage) =>
      patch(id, (task) => ({
        status: "failed",
        error: reason,
        stages: stage ? { ...task.stages, [stage]: "failed" } : task.stages,
      })).pipe(Effect.ignore)

    /** Runs the queued task's stages until it needs approval, finishes, or fails. */
    const advance = Effect.fn("Task.advance")(function* (id: ID) {
      let task = yield* workspace(yield* get(id))
      const sessionID = task.sessionID
      if (!sessionID) return
      for (const current of STAGES.slice(STAGES.indexOf(task.stage ?? "plan"))) {
        task = yield* patch(id, (now) => ({
          status: "running",
          stage: current,
          error: null,
          stages: { ...now.stages, [current]: "running" },
        }))
        const result = yield* stage(task, current, sessionID).pipe(Effect.result)
        if (Result.isFailure(result)) return yield* fail(id, result.failure.message, current)
        const next = STAGES[STAGES.indexOf(current) + 1]
        task = yield* patch(id, (now) => ({
          stage: next ?? null,
          stages: { ...now.stages, [current]: "succeeded" },
          ...(current === "plan" ? { status: "awaiting_plan" as const } : {}),
        }))
        if (current === "plan") return
      }
      yield* patch(id, () => ({ status: "awaiting_publish" }))
    })

    /** Commits the worktree, pushes the branch and opens the pull request with `gh`. */
    const publish = Effect.fn("Task.publish")(function* (id: ID) {
      const task = yield* get(id)
      if (!task.worktree || !task.branch) return yield* new InvalidError({ reason: "The task has no worktree" })
      yield* exec(task.worktree, "git", ["add", "-A"])
      const staged = yield* exec(task.worktree, "git", ["status", "--porcelain"])
      if (staged) yield* exec(task.worktree, "git", ["commit", "-m", task.title, "-m", task.description ?? ""])
      yield* exec(task.worktree, "git", ["push", "-u", "origin", task.branch])
      const url = yield* exec(task.worktree, "gh", [
        "pr",
        "create",
        "--title",
        task.title,
        "--body",
        task.description ?? task.title,
        "--head",
        task.branch,
        ...(task.base ? ["--base", task.base] : []),
      ])
      const link = url.split("\n").findLast((line) => line.startsWith("http")) ?? url
      const number = Number(link.match(/\/(\d+)$/)?.[1])
      yield* patch(id, () => ({
        status: "done",
        error: null,
        pull_request: { url: link, ...(Number.isFinite(number) ? { number } : {}) },
      }))
    })

    const drive = (id: ID, status: Status) =>
      (status === "publishing" ? publish(id) : advance(id)).pipe(
        Effect.catchTag("Task.InvalidError", (error) => fail(id, error.message)),
        Effect.catchTag("Task.NotFoundError", () => Effect.void),
      )

    /** Starts queued and publishing tasks while run slots are free. */
    const tick = Effect.gen(function* () {
      const rows = yield* db
        .select({ id: TaskTable.id, status: TaskTable.status })
        .from(TaskTable)
        .where(inArray(TaskTable.status, ["queued", "publishing"]))
        .orderBy(asc(TaskTable.time_updated))
        .all()
        .pipe(Effect.orDie)
      for (const { id, status } of rows) {
        if (FiberMap.hasUnsafe(runs, id)) continue
        if ((yield* FiberMap.size(runs)) >= CONCURRENCY) return
        yield* FiberMap.run(runs, id, drive(id, status), { onlyIfMissing: true })
      }
    })

    const wake = tick.pipe(Effect.ignore)

    const run = Effect.gen(function* () {
      // A stage cut short by a restart may have half-applied edits, so it fails and waits for a retry instead of resuming.
      yield* db
        .update(TaskTable)
        .set({ status: "failed", error: "The server stopped during this stage" })
        .where(eq(TaskTable.status, "running"))
        .run()
        .pipe(Effect.orDie)
      yield* Effect.forever(wake.pipe(Effect.andThen(Effect.sleep(POLL))))
    })

    const list = Effect.fn("Task.list")(function* (input: ListInput) {
      const project = input.directory ? yield* resolveProject(input.directory) : undefined
      const rows = yield* db
        .select()
        .from(TaskTable)
        .where(project ? eq(TaskTable.project_id, project.id) : undefined)
        .orderBy(asc(TaskTable.position), asc(TaskTable.time_created))
        .all()
        .pipe(Effect.orDie)
      return rows.map(toInfo)
    })

    const create = Effect.fn("Task.create")(function* (input: CreateInput) {
      const project = yield* resolveProject(input.directory)
      if (!project.vcs) return yield* new InvalidError({ reason: "Tasks need a git repository" })
      const id = ID.create()
      const position = (yield* db.select({ id: TaskTable.id }).from(TaskTable).all().pipe(Effect.orDie)).length
      yield* db
        .insert(TaskTable)
        .values({
          id,
          project_id: project.id,
          directory: project.directory,
          title: input.title.trim(),
          description: input.description?.trim() || null,
          model: input.model ?? null,
          status: "todo",
          stages: pendingStages,
          position,
        })
        .run()
        .pipe(Effect.orDie)
      return yield* get(id).pipe(Effect.orDie)
    })

    const transition = (id: ID, from: ReadonlyArray<Status>, to: (task: Info) => Partial<Row>, action: string) =>
      Effect.gen(function* () {
        const task = yield* get(id)
        if (!from.includes(task.status))
          return yield* new InvalidError({ reason: `Cannot ${action} a task that is ${task.status}` })
        const next = yield* patch(id, to)
        yield* Effect.forkDetach(wake)
        return next
      })

    return Service.of({
      list,
      get,
      create,
      update: (id, input) =>
        patch(id, () => ({
          ...(input.title !== undefined ? { title: input.title.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
        })),
      remove: Effect.fn("Task.remove")(function* (id: ID) {
        const task = yield* get(id)
        if (task.status === "running" || task.status === "publishing")
          return yield* new InvalidError({ reason: "Stop the task before deleting it" })
        yield* db.delete(TaskTable).where(eq(TaskTable.id, id)).run().pipe(Effect.orDie)
      }),
      start: (id) =>
        transition(
          id,
          ["todo", "failed"],
          (task) =>
            task.stage === undefined && task.stages.qa === "succeeded"
              ? { status: "publishing", error: null }
              : { status: "queued", error: null },
          "start",
        ),
      approve: (id) =>
        Effect.gen(function* () {
          const task = yield* get(id)
          if (task.status === "awaiting_plan")
            return yield* transition(id, ["awaiting_plan"], () => ({ status: "queued" }), "approve")
          return yield* transition(id, ["awaiting_publish"], () => ({ status: "publishing" }), "approve")
        }),
      stop: Effect.fn("Task.stop")(function* (id: ID) {
        const task = yield* get(id)
        if (task.status !== "running" && task.status !== "queued")
          return yield* new InvalidError({ reason: `Cannot stop a task that is ${task.status}` })
        yield* FiberMap.remove(runs, id)
        if (task.sessionID) yield* sessions.interrupt(task.sessionID)
        return yield* patch(id, (now) => ({
          status: "failed",
          error: "Stopped",
          stages: now.stage ? { ...now.stages, [now.stage]: "failed" } : now.stages,
        }))
      }),
      run,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, Project.node, Session.node, Worktree.node, AppProcess.node],
})
