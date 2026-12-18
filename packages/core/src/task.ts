export * as Task from "./task.js"

import { asc, count, eq, inArray } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, FiberMap, Layer, Result, Schema, Semaphore, Stream } from "effect"
import { HttpClient } from "effect/http"
import { ChildProcess } from "effect/process"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Agent } from "@opencode/schema/agent"
import { Integration } from "@opencode/schema/integration"
import type { Model } from "@opencode/schema/model"
import {
  Attachment,
  AttachmentID,
  AttachmentInput,
  Author,
  Autonomy,
  Comment,
  CommentID,
  CommentInput,
  CreateInput,
  ID,
  Info,
  pendingStages,
  PullRequest,
  Settings,
  SettingsInput,
  Stage,
  STAGES,
  Stages,
  Status,
  Subtask,
  UpdateInput,
} from "@opencode/schema/task"
import { BlobStore } from "./blob-store.js"
import { Credential } from "./credential.js"
import { Database } from "./database/database.js"
import { KV } from "./kv.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import { Session } from "./session.js"
import { SessionMessage } from "./session/message.js"
import { SessionSchema } from "./session/schema.js"
import { Jev } from "./task/jev.js"
import * as Prompts from "./task/prompts.js"
import { TaskAttachmentTable, TaskCommentTable, TaskTable } from "./task/sql.js"
import { Worktree } from "./worktree.js"

export {
  Attachment,
  AttachmentID,
  AttachmentInput,
  Author,
  Autonomy,
  Comment,
  CommentID,
  CommentInput,
  CreateInput,
  ID,
  Info,
  PullRequest,
  Settings,
  SettingsInput,
  Stage,
  STAGES,
  Stages,
  Status,
  Subtask,
  UpdateInput,
}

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
  /** Has an agent rewrite the description as a functional description, in the background. */
  readonly describe: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  readonly comments: (id: ID) => Effect.Effect<ReadonlyArray<Comment>, NotFoundError>
  readonly comment: (id: ID, input: CommentInput, by?: By) => Effect.Effect<Comment, NotFoundError>
  readonly editComment: (id: ID, commentID: CommentID, input: CommentInput) => Effect.Effect<Comment, NotFoundError>
  readonly removeComment: (id: ID, commentID: CommentID) => Effect.Effect<void, NotFoundError>
  readonly attachments: (id: ID) => Effect.Effect<ReadonlyArray<Attachment>, NotFoundError>
  readonly attach: (id: ID, input: AttachmentInput, by?: By) => Effect.Effect<Attachment, NotFoundError | InvalidError>
  readonly detach: (id: ID, attachmentID: AttachmentID) => Effect.Effect<void, NotFoundError>
  readonly settings: Effect.Effect<Settings>
  /** Saves board settings. A new Jev key is tested first and rejected if Jev refuses it. */
  readonly configure: (input: SettingsInput) => Effect.Effect<Settings, InvalidError>
  /** Runs queued tasks until the server stops. */
  readonly run: Effect.Effect<void>
}

/** Who wrote a comment or added an attachment. Defaults to the person. */
export interface By {
  readonly author: Author
  readonly sessionID?: SessionSchema.ID
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Task") {}

/** Tasks that run at the same time. Each one holds a Session busy for minutes. */
const CONCURRENCY = 2
const POLL = "2 seconds"

const PLAN = Agent.ID.make("plan")
const BUILD = Agent.ID.make("build")

/** Review rounds a subtask gets before the task fails and waits for the person. */
const REVIEW_ROUNDS = 3

type Row = typeof TaskTable.$inferSelect

type Counts = { readonly comments: number; readonly attachments: number }

const toInfo = (row: Row, counts: Counts = { comments: 0, attachments: 0 }): Info => ({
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
  describe: row.describe ?? undefined,
  sizing: row.sizing ?? undefined,
  plan: row.plan ?? undefined,
  subtasks: row.subtasks ?? [],
  comments: counts.comments,
  attachments: counts.attachments,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const toComment = (row: typeof TaskCommentTable.$inferSelect): Comment => ({
  id: row.id,
  taskID: row.task_id,
  author: row.author,
  sessionID: row.session_id ?? undefined,
  body: row.body,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const toAttachment = (row: typeof TaskAttachmentTable.$inferSelect): Attachment => ({
  id: row.id,
  taskID: row.task_id,
  blobID: row.blob_id,
  name: row.name,
  mime: row.mime,
  size: row.size,
  author: row.author,
  time: { created: DateTime.makeUnsafe(row.time_created) },
})

const SETTINGS_KEY = "board:settings"
const JEV = Integration.ID.make("board.jev")
/** Attachments larger than this, together, stay out of the plan prompt; the agent still sees their names. */
const PROMPT_FILES_LIMIT = 15 * 1024 * 1024

const StoredSettings = Schema.Struct({
  /** Before models were set per stage: the one model every stage ran with. */
  model: Settings.fields.planModel,
  planModel: Settings.fields.planModel,
  implementModel: Settings.fields.implementModel,
  reviewModel: Settings.fields.reviewModel,
  qaModel: Settings.fields.qaModel,
  describeModel: Settings.fields.describeModel,
  autonomy: Autonomy,
  autoApprovePlan: Schema.Boolean,
  autoPublish: Schema.Boolean,
})
type StoredSettings = typeof StoredSettings.Type
const isStoredSettings = Schema.is(StoredSettings)
const defaultSettings: StoredSettings = { autonomy: "off", autoApprovePlan: false, autoPublish: false }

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
    const kv = yield* KV.Service
    const credentials = yield* Credential.Service
    const blobs = yield* BlobStore.Service
    const http = yield* HttpClient.HttpClient
    const runs = yield* FiberMap.make<ID>()
    const writing = yield* FiberMap.make<ID>()
    const writes = yield* Semaphore.make(1)

    const row = (id: ID) => db.select().from(TaskTable).where(eq(TaskTable.id, id)).get().pipe(Effect.orDie)

    /** Comment and attachment counts per task, for the given tasks or all of them. */
    const counts = (ids?: ReadonlyArray<ID>) =>
      Effect.gen(function* () {
        const commentRows = yield* db
          .select({ id: TaskCommentTable.task_id, n: count() })
          .from(TaskCommentTable)
          .where(ids ? inArray(TaskCommentTable.task_id, [...ids]) : undefined)
          .groupBy(TaskCommentTable.task_id)
          .all()
          .pipe(Effect.orDie)
        const attachmentRows = yield* db
          .select({ id: TaskAttachmentTable.task_id, n: count() })
          .from(TaskAttachmentTable)
          .where(ids ? inArray(TaskAttachmentTable.task_id, [...ids]) : undefined)
          .groupBy(TaskAttachmentTable.task_id)
          .all()
          .pipe(Effect.orDie)
        const comments = new Map(commentRows.map((entry) => [entry.id, entry.n]))
        const attachments = new Map(attachmentRows.map((entry) => [entry.id, entry.n]))
        return (id: ID): Counts => ({ comments: comments.get(id) ?? 0, attachments: attachments.get(id) ?? 0 })
      })

    const get = Effect.fn("Task.get")(function* (id: ID) {
      const found = yield* row(id)
      if (!found) return yield* new NotFoundError({ taskID: id })
      return toInfo(found, (yield* counts([id]))(id))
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

    // Settings ---------------------------------------------------------------------------------------------

    const stored = kv.get(SETTINGS_KEY).pipe(
      Effect.map((value): StoredSettings => (isStoredSettings(value) ? value : defaultSettings)),
      // The one model saved before stages had their own is the plan's, and every later stage keeps it.
      Effect.map(({ model, ...rest }) => ({ ...rest, planModel: rest.planModel ?? model })),
    )
    const jevKey = credentials.list(JEV).pipe(
      Effect.map((list) => list.find((entry) => entry.value.type === "key")),
      Effect.map((entry) => (entry?.value.type === "key" ? entry.value.key : undefined)),
    )
    const settings = Effect.gen(function* () {
      return { ...(yield* stored), jevKey: (yield* jevKey) !== undefined } satisfies Settings
    })

    const configure = Effect.fn("Task.configure")(function* (input: SettingsInput) {
      if (typeof input.jevKey === "string") {
        const key = input.jevKey.trim()
        if (!key) return yield* new InvalidError({ reason: "The Jev key is empty" })
        yield* Jev.test(key).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.mapError((error) => new InvalidError({ reason: error.message })),
        )
        for (const entry of yield* credentials.list(JEV)) yield* credentials.remove(entry.id)
        yield* credentials.create({ integrationID: JEV, label: "Jev", value: { type: "key", key } })
      }
      if (input.jevKey === null) for (const entry of yield* credentials.list(JEV)) yield* credentials.remove(entry.id)
      const current = yield* stored
      const next: StoredSettings = {
        planModel: input.planModel === null ? undefined : (input.planModel ?? current.planModel),
        implementModel: input.implementModel === null ? undefined : (input.implementModel ?? current.implementModel),
        reviewModel: input.reviewModel === null ? undefined : (input.reviewModel ?? current.reviewModel),
        qaModel: input.qaModel === null ? undefined : (input.qaModel ?? current.qaModel),
        describeModel: input.describeModel === null ? undefined : (input.describeModel ?? current.describeModel),
        autonomy: input.autonomy ?? current.autonomy,
        autoApprovePlan: input.autoApprovePlan ?? current.autoApprovePlan,
        autoPublish: input.autoPublish ?? current.autoPublish,
      }
      yield* kv.set(SETTINGS_KEY, next)
      return yield* settings
    })

    // Comments and attachments -----------------------------------------------------------------------------

    const listComments = Effect.fn("Task.comments")(function* (id: ID) {
      yield* get(id)
      const rows = yield* db
        .select()
        .from(TaskCommentTable)
        .where(eq(TaskCommentTable.task_id, id))
        .orderBy(asc(TaskCommentTable.time_created))
        .all()
        .pipe(Effect.orDie)
      return rows.map(toComment)
    })

    const comment = Effect.fn("Task.comment")(function* (id: ID, input: CommentInput, by: By = { author: "user" }) {
      yield* get(id)
      const commentID = CommentID.create()
      yield* db
        .insert(TaskCommentTable)
        .values({
          id: commentID,
          task_id: id,
          author: by.author,
          session_id: by.sessionID ?? null,
          body: input.body.trim(),
        })
        .run()
        .pipe(Effect.orDie)
      const found = yield* db
        .select()
        .from(TaskCommentTable)
        .where(eq(TaskCommentTable.id, commentID))
        .get()
        .pipe(Effect.orDie)
      return toComment(found!)
    })

    const ownComment = (id: ID, commentID: CommentID) =>
      Effect.gen(function* () {
        const found = yield* db
          .select()
          .from(TaskCommentTable)
          .where(eq(TaskCommentTable.id, commentID))
          .get()
          .pipe(Effect.orDie)
        if (!found || found.task_id !== id) return yield* new NotFoundError({ taskID: id })
        return found
      })

    const listAttachments = Effect.fn("Task.attachments")(function* (id: ID) {
      yield* get(id)
      const rows = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.task_id, id))
        .orderBy(asc(TaskAttachmentTable.time_created))
        .all()
        .pipe(Effect.orDie)
      return rows.map(toAttachment)
    })

    const attach = Effect.fn("Task.attach")(function* (id: ID, input: AttachmentInput, by: By = { author: "user" }) {
      yield* get(id)
      const blob = yield* blobs
        .get(input.blobID)
        .pipe(Effect.mapError(() => new InvalidError({ reason: `Blob not found: ${input.blobID}` })))
      const attachmentID = AttachmentID.create()
      yield* db
        .insert(TaskAttachmentTable)
        .values({
          id: attachmentID,
          task_id: id,
          blob_id: blob.id,
          name: input.name?.trim() || blob.name || blob.id,
          mime: input.mime?.trim() || blob.mime,
          size: Math.max(0, Math.round(blob.bytes)),
          author: by.author,
        })
        .run()
        .pipe(Effect.orDie)
      const found = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.id, attachmentID))
        .get()
        .pipe(Effect.orDie)
      return toAttachment(found!)
    })

    const releaseBlob = (blobID: BlobStore.ID) => blobs.remove(blobID).pipe(Effect.ignore)

    const detach = Effect.fn("Task.detach")(function* (id: ID, attachmentID: AttachmentID) {
      const found = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.id, attachmentID))
        .get()
        .pipe(Effect.orDie)
      if (!found || found.task_id !== id) return yield* new NotFoundError({ taskID: id })
      yield* db.delete(TaskAttachmentTable).where(eq(TaskAttachmentTable.id, attachmentID)).run().pipe(Effect.orDie)
      yield* releaseBlob(found.blob_id)
    })

    /** The task with its comments and attachments, as prompts read it. */
    const context = (task: Info) =>
      Effect.gen(function* () {
        return {
          task,
          comments: yield* listComments(task.id).pipe(Effect.orElseSucceed((): Comment[] => [])),
          attachments: yield* listAttachments(task.id).pipe(Effect.orElseSucceed((): Attachment[] => [])),
        } satisfies Prompts.Context
      })

    /** Attachments as data URLs for a prompt, while they fit. */
    const promptFiles = (attachments: ReadonlyArray<Attachment>) =>
      Effect.gen(function* () {
        const files: Array<{ uri: string; name: string }> = []
        let total = 0
        for (const file of attachments) {
          if (total + file.size > PROMPT_FILES_LIMIT) continue
          const bytes = yield* blobs.content(file.blobID).pipe(Effect.flatMap(Stream.mkUint8Array), Effect.option)
          if (bytes._tag === "None") continue
          total += file.size
          files.push({
            uri: `data:${file.mime};base64,${Buffer.from(bytes.value).toString("base64")}`,
            name: file.name,
          })
        }
        return files
      })

    /** The text of the session's latest assistant message. */
    const lastText = (sessionID: SessionSchema.ID) =>
      sessions.messages({ sessionID, type: "assistant", order: "desc", limit: 1 }).pipe(
        Effect.map(([last]) =>
          last && last.type === "assistant"
            ? last.content
                .flatMap((part) => (part.type === "text" ? [part.text] : []))
                .join("\n")
                .trim()
            : "",
        ),
        Effect.orElseSucceed(() => ""),
      )

    /**
     * The model `stage` runs with: the task's own, else the stage's, else the nearest earlier stage's. Undefined
     * only when no stage up to this one names a model, so the Session still has the server's default.
     */
    const modelFor = (task: Info, stage: Stage = "plan") =>
      Effect.map(stored, (current): Model.Ref | undefined => {
        if (task.model) return task.model
        const byStage = {
          plan: current.planModel,
          implement: current.implementModel,
          review: current.reviewModel,
          qa: current.qaModel,
        }
        const upTo = STAGES.slice(0, STAGES.indexOf(stage) + 1).reverse()
        return upTo.map((s) => byStage[s]).find((ref) => ref !== undefined)
      })

    // Running ----------------------------------------------------------------------------------------------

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
          model: yield* modelFor(task),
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

    /** Sends one prompt and waits for the Session to finish it, failing with the Session's own error. */
    const turn = Effect.fn("Task.turn")(function* (
      sessionID: SessionSchema.ID,
      label: string,
      input: { text: string; files?: ReadonlyArray<{ uri: string; name: string }>; metadata: Record<string, unknown> },
    ) {
      yield* sessions
        .prompt({
          sessionID,
          text: input.text,
          files: input.files?.length ? [...input.files] : undefined,
          metadata: input.metadata,
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Prompt: ${String(error)}` })))
      yield* sessions.wait(sessionID).pipe(Effect.orDie)
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      if (session.outcome === "failed" || session.outcome === "interrupted") {
        const [last] = yield* sessions
          .messages({ sessionID, type: "idle", order: "desc", limit: 1 })
          .pipe(Effect.orElseSucceed((): SessionMessage.Info[] => []))
        const detail = last && "error" in last && last.error ? `: ${last.error.message}` : ""
        return yield* new InvalidError({ reason: `${label} ${session.outcome}${detail}` })
      }
    })

    /** Sends a stage's prompt in `sessionID` with the stage's agent and model, and waits for it. */
    const prompt = Effect.fn("Task.prompt")(function* (
      task: Info,
      current: Stage,
      sessionID: SessionSchema.ID,
      text: string,
      options: {
        readonly agent?: Agent.ID
        readonly files?: ReadonlyArray<{ uri: string; name: string }>
        readonly label?: string
        readonly subtask?: string
      } = {},
    ) {
      yield* sessions
        .switchAgent({ sessionID, agent: options.agent ?? (current === "plan" ? PLAN : BUILD) })
        .pipe(Effect.orDie)
      const model = yield* modelFor(task, current)
      if (model) yield* sessions.switchModel({ sessionID, model }).pipe(Effect.orDie)
      yield* turn(sessionID, options.label ?? `The ${current} stage`, {
        text,
        files: options.files,
        metadata: {
          source: "task",
          task: { id: task.id, stage: current, ...(options.subtask ? { subtask: options.subtask } : {}) },
        },
      })
    })

    /** A Session of the task's own in its worktree, for one subtask's implementation or review. */
    const openSession = (task: Info, title: string, agent: Agent.ID, current: Stage, subtask: string) =>
      Effect.gen(function* () {
        const session = yield* sessions
          .create({
            title,
            agent,
            model: yield* modelFor(task, current),
            metadata: { task: task.id, subtask },
            location: { directory: AbsolutePath.make(task.worktree ?? task.directory) },
          })
          .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
        return session.id
      })

    const agentNote = (id: ID, body: string, sessionID?: SessionSchema.ID) =>
      comment(id, { body }, { author: "agent", sessionID }).pipe(Effect.ignore)

    /** Jev sizes the task when a key is set; otherwise, or when Jev cannot tell, the planner decides. */
    const size = (task: Info) =>
      Effect.gen(function* () {
        if (task.sizing?.by === "jev") return task.sizing
        const key = yield* jevKey
        if (!key) return undefined
        const ctx = yield* context(task)
        const judged = yield* Jev.judgeSize(key, {
          task,
          comments: ctx.comments.map((entry) => entry.body),
          attachments: ctx.attachments.length,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.catchTag("Task.JevError", (error) => Effect.succeed({ mode: undefined, detail: error.message })),
        )
        if (!judged.mode) {
          yield* jevNote(
            task.id,
            `Jev could not tell whether to split the task (${judged.detail}); the planner decides.`,
          )
          return undefined
        }
        yield* jevNote(
          task.id,
          judged.mode === "split"
            ? `Jev sized the task as large: it is split into subtasks, each reviewed and committed on its own (${judged.detail}).`
            : `Jev sized the task as small: it runs directly, in one Session and one commit (${judged.detail}).`,
        )
        return { mode: judged.mode, by: "jev" as const, detail: judged.detail }
      })

    /** Sizes the task, plans it and keeps the plan, its mode and its subtasks. */
    const planStage = Effect.fn("Task.planStage")(function* (task: Info, sessionID: SessionSchema.ID) {
      const sizing = yield* size(task)
      const ctx = yield* context(task)
      yield* prompt(task, "plan", sessionID, Prompts.plan(ctx, sizing?.mode ?? "decide"), {
        files: yield* promptFiles(ctx.attachments),
      })
      const text = yield* lastText(sessionID)
      if (!text) return yield* new InvalidError({ reason: "The planner wrote no plan" })
      const parsed = Prompts.parsePlan(text)
      const mode = sizing?.mode ?? parsed.mode ?? (parsed.subtasks.length > 1 ? "split" : "direct")
      if (mode === "split" && parsed.subtasks.length === 0)
        return yield* new InvalidError({ reason: "The plan was to be split but lists no subtask (## S1 · <title>)" })
      if (!sizing)
        yield* agentNote(
          task.id,
          mode === "split"
            ? `The planner split the task into ${parsed.subtasks.length} subtasks, each reviewed and committed on its own.`
            : "The planner chose to run the task directly, in one Session and one commit.",
          sessionID,
        )
      return yield* patch(task.id, () => ({
        plan: text,
        sizing: sizing ?? { mode, by: "planner" as const },
        subtasks: mode === "split" ? parsed.subtasks.map((entry): Subtask => ({ ...entry, state: "pending" })) : [],
      }))
    })

    const setSubtask = (id: ID, subtaskID: string, change: Partial<Subtask>) =>
      patch(id, (now) => ({
        subtasks: now.subtasks.map((entry) => (entry.id === subtaskID ? { ...entry, ...change } : entry)),
      }))

    /**
     * Implements, reviews and commits each subtask in order, each in Sessions of its own. A rejected review goes back
     * to the implementer, up to `REVIEW_ROUNDS` reviews; a blocked review, or one still rejecting, fails the task.
     */
    const runSubtasks = Effect.fn("Task.runSubtasks")(function* (id: ID) {
      for (const pending of (yield* get(id)).subtasks) {
        if (pending.state === "succeeded") continue
        let task = yield* get(id)
        const worktree = task.worktree ?? task.directory
        const from = yield* exec(worktree, "git", ["rev-parse", "HEAD"])
        const label = `${pending.id} · ${pending.title}`
        const implementer =
          pending.sessionID ??
          (yield* openSession(task, `${task.title} · ${pending.id}`, BUILD, "implement", pending.id))
        task = yield* setSubtask(id, pending.id, { state: "implementing", sessionID: implementer, rounds: 0 })
        const sub = () => task.subtasks.find((entry) => entry.id === pending.id) ?? pending
        yield* prompt(task, "implement", implementer, Prompts.subtask(yield* context(task), sub()), {
          files: yield* promptFiles((yield* context(task)).attachments),
          label: `Implementing ${pending.id}`,
          subtask: pending.id,
        })
        let previous: string | undefined
        for (let round = 1; ; round++) {
          const reviewer = yield* openSession(
            task,
            `${task.title} · ${pending.id} review ${round}`,
            PLAN,
            "review",
            pending.id,
          )
          task = yield* setSubtask(id, pending.id, { state: "reviewing", reviewSessionID: reviewer, rounds: round })
          yield* prompt(
            task,
            "review",
            reviewer,
            Prompts.subtaskReview(yield* context(task), sub(), from, round, previous),
            {
              agent: PLAN,
              label: `Reviewing ${pending.id}`,
              subtask: pending.id,
            },
          )
          const report = yield* lastText(reviewer)
          const verdict = Prompts.verdict(report)
          const reason = report.match(/^\s*Reason:\s*(.+)$/im)?.[1]?.trim()
          yield* agentNote(
            id,
            `Review of ${label}, round ${round}: ${verdict ? verdict.toUpperCase() : "no verdict"}${reason ? `. ${reason}` : ""}`,
            reviewer,
          )
          if (verdict === "approved") break
          if (verdict === "blocked" || verdict === undefined)
            return yield* new InvalidError({
              reason: `The review of ${pending.id} ${verdict ? `is blocked${reason ? `: ${reason}` : ""}` : "ended without a verdict"}`,
            })
          if (round >= REVIEW_ROUNDS)
            return yield* new InvalidError({
              reason: `The review rejected ${pending.id} ${round} times${reason ? `: ${reason}` : ""}`,
            })
          previous = report
          task = yield* setSubtask(id, pending.id, { state: "implementing" })
          yield* prompt(task, "implement", implementer, Prompts.subtaskFix(sub(), report), {
            label: `Fixing ${pending.id}`,
            subtask: pending.id,
          })
        }
        yield* exec(worktree, "git", ["add", "-A"])
        const changed = yield* exec(worktree, "git", ["status", "--porcelain"])
        if (changed)
          yield* exec(worktree, "git", ["commit", "-m", pending.title, "-m", `${pending.id} of ${task.title}`])
        const head = yield* exec(worktree, "git", ["rev-parse", "HEAD"])
        const commit = head === from ? undefined : yield* exec(worktree, "git", ["rev-parse", "--short", "HEAD"])
        yield* setSubtask(id, pending.id, { state: "succeeded", commit })
      }
    })

    /** Runs one stage to completion. A split task's implementation and review happen per subtask. */
    const stage = Effect.fn("Task.stage")(function* (task: Info, current: Stage, sessionID: SessionSchema.ID) {
      const split = task.sizing?.mode === "split"
      switch (current) {
        case "plan":
          return yield* planStage(task, sessionID)
        case "implement":
          if (split) return yield* runSubtasks(task.id)
          return yield* prompt(task, current, sessionID, Prompts.implement())
        case "review":
          if (split) return
          return yield* prompt(task, current, sessionID, Prompts.review())
        case "qa":
          return yield* prompt(task, current, sessionID, Prompts.qa(yield* context(task), split))
      }
    })

    const fail = (id: ID, reason: string, stage?: Stage) =>
      patch(id, (task) => ({
        status: "failed",
        error: reason,
        stages: stage ? { ...task.stages, [stage]: "failed" } : task.stages,
      })).pipe(Effect.ignore)

    const jevNote = (id: ID, body: string) => comment(id, { body }, { author: "jev" }).pipe(Effect.ignore)

    /** What changed on the task's branch since its base, committed or not, for Jev. */
    const diffSummary = (worktree: string, base?: string) =>
      Effect.gen(function* () {
        const numstat = yield* exec(worktree, "git", ["-c", "core.quotepath=off", "diff", "--numstat", base ?? "HEAD"])
        const untracked = yield* exec(worktree, "git", ["ls-files", "--others", "--exclude-standard"])
        const changed = numstat
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\t"))
        const added = untracked.split("\n").filter(Boolean)
        return {
          files: changed.length + added.length,
          additions: changed.reduce((sum, [a]) => sum + (Number(a) || 0), 0),
          deletions: changed.reduce((sum, [, d]) => sum + (Number(d) || 0), 0),
          paths: [...changed.map((parts) => parts[2] ?? ""), ...added],
        }
      }).pipe(Effect.orElseSucceed(() => ({ files: 0, additions: 0, deletions: 0, paths: [] as string[] })))

    /**
     * Asks Jev whether the gate can open without the person, when the settings allow it. Every answer Jev gives
     * is kept as a comment; on any doubt or error the task waits for the person as before.
     */
    const gate = (task: Info, kind: "plan" | "publish") =>
      Effect.gen(function* () {
        const current = yield* stored
        const level = current.autonomy
        if (level === "off") return false
        if (kind === "plan" && !current.autoApprovePlan) return false
        if (kind === "publish" && (!current.autoPublish || level === "cautious")) return false
        const key = yield* jevKey
        if (!key || !task.sessionID) return false
        const text =
          kind === "plan" ? (task.plan ?? (yield* lastText(task.sessionID))) : yield* lastText(task.sessionID)
        if (kind === "publish" && Prompts.verdict(text) === "blocked") {
          yield* jevNote(task.id, "QA reported a blocker, so publishing the pull request is left to you.")
          return false
        }
        const verdict = yield* (
          kind === "plan"
            ? Jev.judgePlan(key, level, { task, plan: text })
            : Effect.flatMap(diffSummary(task.worktree ?? task.directory, task.base), (diff) =>
                Jev.judgePublish(key, { task, qa: text, diff }),
              )
        ).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.catchTag("Task.JevError", (error) =>
            Effect.succeed({ approve: false, detail: error.message } as const),
          ),
        )
        const what = kind === "plan" ? "the plan" : "publishing the pull request"
        yield* jevNote(
          task.id,
          verdict.approve ? `Jev approved ${what} (${verdict.detail}).` : `Jev left ${what} to you: ${verdict.detail}.`,
        )
        return verdict.approve
      })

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
        if (Result.isFailure(result)) {
          const failed = (yield* get(id)).subtasks.find(
            (entry) => entry.state === "implementing" || entry.state === "reviewing",
          )
          if (failed) yield* setSubtask(id, failed.id, { state: "failed" })
          return yield* fail(id, result.failure.message, current)
        }
        const next = STAGES[STAGES.indexOf(current) + 1]
        task = yield* patch(id, (now) => ({
          stage: next ?? null,
          stages: { ...now.stages, [current]: "succeeded" },
        }))
        if (current === "plan" && !(yield* gate(task, "plan"))) {
          yield* patch(id, () => ({ status: "awaiting_plan" }))
          return
        }
      }
      if (yield* gate(task, "publish")) return yield* publish(id)
      yield* patch(id, () => ({ status: "awaiting_publish" }))
    })

    /** Commits the worktree, pushes the branch and opens the pull request with `gh`. */
    const publish: (id: ID) => Effect.Effect<void, NotFoundError | InvalidError> = Effect.fn("Task.publish")(function* (
      id: ID,
    ) {
      const task = yield* patch(id, () => ({ status: "publishing" }))
      if (!task.worktree || !task.branch) return yield* new InvalidError({ reason: "The task has no worktree" })
      const split = task.subtasks.length > 0
      yield* exec(task.worktree, "git", ["add", "-A"])
      const staged = yield* exec(task.worktree, "git", ["status", "--porcelain"])
      // A split task's subtasks are committed already; what is left is what QA fixed.
      if (staged)
        yield* exec(task.worktree, "git", ["commit", "-m", split ? `${task.title}: fixes from QA` : task.title])
      yield* exec(task.worktree, "git", ["push", "-u", "origin", task.branch])
      const report = task.sessionID ? Prompts.withoutStatus(yield* lastText(task.sessionID)) : ""
      const body = [
        report || task.title,
        split
          ? [
              "## Subtasks",
              ...task.subtasks.map(
                (entry) => `- ${entry.id} · ${entry.title}${entry.commit ? ` (${entry.commit})` : ""}`,
              ),
            ].join("\n")
          : "",
      ]
        .filter(Boolean)
        .join("\n\n")
      const url = yield* exec(task.worktree, "gh", [
        "pr",
        "create",
        "--title",
        task.title,
        "--body",
        body,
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

    // Describing -------------------------------------------------------------------------------------------

    /** An agent reads the repository and rewrites the description; the person's notes are its input. */
    const writeDescription = (id: ID) =>
      Effect.gen(function* () {
        const task = yield* get(id)
        const current = yield* stored
        const ctx = yield* context(task)
        const session = yield* sessions
          .create({
            title: `Description: ${task.title}`,
            agent: PLAN,
            model: current.describeModel ?? (yield* modelFor(task)),
            metadata: { task: task.id, purpose: "describe" },
            location: { directory: AbsolutePath.make(task.directory) },
          })
          .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
        yield* turn(session.id, "Writing the description", {
          text: Prompts.describe(ctx),
          files: yield* promptFiles(ctx.attachments),
          metadata: { source: "task", task: { id: task.id, purpose: "describe" } },
        })
        const text = yield* lastText(session.id)
        if (!text) return yield* new InvalidError({ reason: "The agent wrote no description" })
        yield* patch(id, () => ({ description: text, describe: null }))
      }).pipe(
        Effect.catchTag("Task.InvalidError", (error) =>
          patch(id, () => ({ describe: { state: "failed" as const, error: error.message } })).pipe(Effect.ignore),
        ),
        Effect.catchTag("Task.NotFoundError", () => Effect.void),
      )

    const describe = Effect.fn("Task.describe")(function* (id: ID) {
      const task = yield* get(id)
      if (task.describe?.state === "running") return task
      if (task.status === "running" || task.status === "publishing")
        return yield* new InvalidError({ reason: "Wait for the running stage before rewriting the description" })
      const next = yield* patch(id, () => ({ describe: { state: "running" as const } }))
      yield* FiberMap.run(writing, id, writeDescription(id))
      return next
    })

    const run = Effect.gen(function* () {
      // A stage cut short by a restart may have half-applied edits, so it fails and waits for a retry instead of resuming.
      yield* db
        .update(TaskTable)
        .set({ status: "failed", error: "The server stopped during this stage" })
        .where(eq(TaskTable.status, "running"))
        .run()
        .pipe(Effect.orDie)
      const describing = yield* db
        .select({ id: TaskTable.id, describe: TaskTable.describe })
        .from(TaskTable)
        .all()
        .pipe(Effect.orDie)
      for (const entry of describing)
        if (entry.describe?.state === "running")
          yield* patch(entry.id, () => ({
            describe: { state: "failed" as const, error: "The server stopped while writing the description" },
          })).pipe(Effect.ignore)
      yield* Effect.forever(wake.pipe(Effect.andThen(Effect.sleep(POLL))))
    })

    // Board ------------------------------------------------------------------------------------------------

    const list = Effect.fn("Task.list")(function* (input: ListInput) {
      const project = input.directory ? yield* resolveProject(input.directory) : undefined
      const rows = yield* db
        .select()
        .from(TaskTable)
        .where(project ? eq(TaskTable.project_id, project.id) : undefined)
        .orderBy(asc(TaskTable.position), asc(TaskTable.time_created))
        .all()
        .pipe(Effect.orDie)
      const of = yield* counts()
      return rows.map((entry) => toInfo(entry, of(entry.id)))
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
      if (input.describe) return yield* describe(id).pipe(Effect.catchTag("Task.NotFoundError", Effect.die))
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
          ...(input.model !== undefined ? { model: input.model } : {}),
        })),
      remove: Effect.fn("Task.remove")(function* (id: ID) {
        const task = yield* get(id)
        if (task.status === "running" || task.status === "publishing")
          return yield* new InvalidError({ reason: "Stop the task before deleting it" })
        yield* FiberMap.remove(writing, id)
        const files = yield* listAttachments(id)
        yield* db.delete(TaskCommentTable).where(eq(TaskCommentTable.task_id, id)).run().pipe(Effect.orDie)
        yield* db.delete(TaskAttachmentTable).where(eq(TaskAttachmentTable.task_id, id)).run().pipe(Effect.orDie)
        yield* db.delete(TaskTable).where(eq(TaskTable.id, id)).run().pipe(Effect.orDie)
        for (const file of files) yield* releaseBlob(file.blobID)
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
        for (const entry of task.subtasks)
          if (entry.state === "implementing" || entry.state === "reviewing")
            for (const session of [entry.sessionID, entry.reviewSessionID])
              if (session) yield* sessions.interrupt(session)
        return yield* patch(id, (now) => ({
          status: "failed",
          error: "Stopped",
          stages: now.stage ? { ...now.stages, [now.stage]: "failed" } : now.stages,
        }))
      }),
      describe,
      comments: listComments,
      comment,
      editComment: (id, commentID, input) =>
        Effect.gen(function* () {
          yield* ownComment(id, commentID)
          yield* db
            .update(TaskCommentTable)
            .set({ body: input.body.trim(), time_updated: yield* Clock.currentTimeMillis })
            .where(eq(TaskCommentTable.id, commentID))
            .run()
            .pipe(Effect.orDie)
          return toComment(yield* ownComment(id, commentID))
        }),
      removeComment: (id, commentID) =>
        Effect.gen(function* () {
          yield* ownComment(id, commentID)
          yield* db.delete(TaskCommentTable).where(eq(TaskCommentTable.id, commentID)).run().pipe(Effect.orDie)
        }),
      attachments: listAttachments,
      attach,
      detach,
      settings,
      configure,
      run,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    Project.node,
    Session.node,
    Worktree.node,
    AppProcess.node,
    KV.node,
    Credential.node,
    BlobStore.node,
    httpClient,
  ],
})
