export * as BoardTools from "./board.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { optional } from "@opencode/schema/schema"
import { TokenUsage } from "@opencode/schema/token-usage"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Schema, Stream } from "effect"
import { BlobStore } from "../../blob-store.js"
import { Environment } from "../../environment/index.js"
import { Session } from "../../session.js"
import type { SessionSchema } from "../../session/schema.js"
import { Task } from "../../task.js"
import { commentText, repositoriesText, taskText, untrustedIssue } from "../../task/prompts.js"

const TaskRef = Schema.Struct({
  id: Task.ID.pipe(optional).annotate({
    description: "Task id from board.task_list. Omit it inside a board task's own Session to mean that task.",
  }),
})

const TaskView = Schema.Struct({
  id: Task.ID,
  title: Schema.String,
  description: Schema.String.pipe(optional),
  kind: Task.Kind.pipe(optional),
  status: Task.Status,
  stage: Task.Stage.pipe(optional),
  repositories: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      branch: Schema.String.pipe(optional),
      pullRequest: Schema.String.pipe(optional),
      /** Whether the task works in it. Absent until its plan decides. */
      selected: Schema.Boolean.pipe(optional),
    }),
  ),
  error: Schema.String.pipe(optional),
  dependsOn: Schema.Array(Task.ID),
  comments: Schema.Number,
  attachments: Schema.Number,
})

const view = (task: Task.Info): typeof TaskView.Type => ({
  id: task.id,
  title: task.title,
  description: task.description,
  kind: task.kind,
  status: task.status,
  stage: task.stage,
  repositories: task.repositories.map((repository) => ({
    name: repository.name,
    branch: repository.branch,
    pullRequest: repository.pullRequest?.url,
    selected: repository.selected,
  })),
  error: task.error,
  dependsOn: task.dependsOn,
  comments: task.comments,
  attachments: task.attachments,
})

const line = (task: Task.Info) =>
  `${task.id} [${task.status}${task.stage ? `/${task.stage}` : ""}]${task.kind ? ` (${task.kind})` : ""} ${task.title}` +
  (task.dependsOn.length ? ` (depends on ${task.dependsOn.join(", ")})` : "") +
  (task.comments || task.attachments ? ` (${task.comments} comments, ${task.attachments} attachments)` : "")

const formatCost = (cost: number) => {
  if (cost >= 0.01) return `$${cost.toFixed(2)}`
  if (cost >= 0.0001) return `$${cost.toFixed(4)}`
  return "<$0.0001"
}

const formatUsage = (usage: Task.Usage) => {
  const tokens = usage.tokens
  const breakdown = `${TokenUsage.total(tokens)} tokens (${tokens.input} input, ${tokens.output} output, ${tokens.reasoning} reasoning, ${tokens.cache.read} cache read, ${tokens.cache.write} cache write)`
  if (usage.cost > 0) return `Usage: ${formatCost(usage.cost)} · ${breakdown}`
  return `Usage: ${breakdown}`
}

const failure = (error: { readonly message: string }) => new ToolFailure({ message: error.message, error })

export const Plugin = {
  id: "opencode.tool.board",
  effect: Effect.fn("BoardTools.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    // Tasks belong to the server's projects, not to a confined workspace environment.
    if (environment.id !== Environment.localID) return
    const tasks = yield* Task.Service
    const sessions = yield* Session.Service
    const blobs = yield* BlobStore.Service
    const fs = yield* FSUtil.Service

    const caller = (sessionID: SessionSchema.ID) => sessions.get(sessionID)

    /** The task named, or the task whose Session (or a subagent of it) is calling. */
    const target = (id: Task.ID | undefined, sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        if (id) return yield* tasks.get(id)
        let session = yield* caller(sessionID)
        // A board role runs as a subagent of the task's Session, which carries the task.
        while (typeof session.metadata?.task !== "string" && session.parentID) session = yield* caller(session.parentID)
        const own = session.metadata?.task
        if (typeof own !== "string" || !own.startsWith("tsk_"))
          return yield* new Task.InvalidError({ reason: "Name the task: this Session does not belong to a board task" })
        return yield* tasks.get(Task.ID.make(own))
      })

    /** The project a Session is in: its task's, whose folder is the board's own, or its directory's. */
    const place = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const session = yield* caller(sessionID)
        const own = session.metadata?.task
        if (typeof own !== "string" || !own.startsWith("tsk_")) return { directory: session.location.directory }
        const task = yield* tasks.get(Task.ID.make(own))
        return { project: task.project, directory: task.directory }
      })

    const by = (sessionID: SessionSchema.ID): Task.By => ({ author: "agent", sessionID })

    /** A path from the agent, inside the calling Session's directory. */
    const inside = (file: string, sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const root = (yield* caller(sessionID)).location.directory
        const full = path.resolve(root, file)
        const relative = path.relative(root, full)
        if (relative.startsWith("..") || path.isAbsolute(relative))
          return yield* new Task.InvalidError({ reason: `${file} is outside the Session's directory ${root}` })
        return full
      })

    yield* ctx.tool
      .transform((editor) => {
        editor.namespace({
          name: "board",
          description:
            "The task board: tasks that each run plan, implement, review and QA in their own worktree and end in a pull request. Use these to list, create, edit and delete tasks, and to read and write their comments and attachments.",
        })
        const options = { namespace: "board", codemode: true } as const

        editor.add({
          name: "task_list",
          description: "List the board's tasks in this project, by position.",
          input: Schema.Struct({}),
          output: Schema.Struct({ tasks: Schema.Array(TaskView) }),
          options: { ...options, codemode: { idempotent: true } },
          execute: (_, context) =>
            Effect.gen(function* () {
              const list = yield* tasks.list(yield* place(context.sessionID))
              return {
                output: { tasks: list.map(view) },
                content: list.length ? list.map(line).join("\n") : "No tasks.",
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "task_get",
          description:
            "Read a task with its description, usage, comments and attachment list, and once planned its approved plan and the state of each subtask.",
          input: TaskRef,
          output: Schema.Struct({
            task: TaskView,
            comments: Schema.Array(Task.Comment),
            attachments: Schema.Array(Task.Attachment),
            usage: Task.Usage.pipe(optional),
            mode: Task.Mode.pipe(optional),
            plan: Schema.String.pipe(optional),
            subtasks: Schema.Array(Task.Subtask),
          }),
          options: { ...options, codemode: { idempotent: true } },
          execute: (input, context) =>
            Effect.gen(function* () {
              const task = yield* target(input.id, context.sessionID)
              const comments = yield* tasks.comments(task.id)
              const attachments = yield* tasks.attachments(task.id)
              return {
                output: {
                  task: view(task),
                  comments,
                  attachments,
                  usage: task.usage,
                  mode: task.sizing?.mode,
                  plan: task.plan,
                  subtasks: task.subtasks,
                },
                content: [
                  line(task),
                  ...(task.source ? [untrustedIssue(task.source)] : []),
                  taskText(task) || "(no description)",
                  ...(task.repositories.length > 1 ? [repositoriesText(task)] : []),
                  ...comments.map((comment) => `[${comment.id}] (${comment.author}) ${commentText(comment)}`),
                  ...attachments.map((file) => `[${file.id}] ${file.name} (${file.mime}, ${file.size} bytes)`),
                  ...(task.usage ? [formatUsage(task.usage)] : []),
                  ...(task.sizing ? [`Run mode: ${task.sizing.mode}`] : []),
                  ...(task.subtasks.length
                    ? [
                        [
                          "Subtasks:",
                          ...task.subtasks.map(
                            (entry) =>
                              `- ${entry.id} · ${entry.title}: ${entry.state}${entry.rounds ? `, ${entry.rounds} review(s)` : ""}${entry.commit ? `, commit ${entry.commit}` : ""}`,
                          ),
                        ].join("\n"),
                      ]
                    : []),
                  ...(task.plan ? [`<plan>\n${task.plan}\n</plan>`] : []),
                ].join("\n\n"),
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "task_create",
          description:
            "Create a task on the board, in this project. It starts in To do; set `start` to queue it right away, or `describe` to have an agent write its functional description first.",
          input: Schema.Struct({
            title: Schema.String.check(Schema.isMinLength(1)),
            description: Schema.String.pipe(optional).annotate({ description: "Markdown." }),
            kind: Task.Kind.pipe(optional),
            describe: Schema.Boolean.pipe(optional),
            start: Schema.Boolean.pipe(optional),
            dependsOn: Schema.Array(Task.ID).pipe(optional).annotate({
              description:
                "Tasks of this project that must be done first. The board starts this one after them, on top of their branches, and starting it starts them too.",
            }),
          }),
          output: TaskView,
          options,
          execute: (input, context) =>
            Effect.gen(function* () {
              let task = yield* tasks.create({
                ...(yield* place(context.sessionID)),
                title: input.title,
                description: input.description,
                kind: input.kind,
                describe: input.describe,
                dependsOn: input.dependsOn,
              })
              if (input.start && !input.describe) task = yield* tasks.start(task.id)
              return { output: view(task), content: `Created ${line(task)}` }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "task_update",
          description:
            "Change a task's title, Markdown description, kind (null clears it) or the tasks it depends on (the list replaces the old one); omitted fields stay unchanged.",
          input: Schema.Struct({
            ...TaskRef.fields,
            title: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
            description: Schema.String.pipe(optional),
            kind: Schema.NullOr(Task.Kind).pipe(optional),
            dependsOn: Schema.Array(Task.ID).pipe(optional).annotate({
              description:
                "Tasks of this project that must be done first. The board starts this one after them, on top of their branches, and starting it starts them too.",
            }),
          }),
          output: TaskView,
          options,
          execute: ({ id, ...changes }, context) =>
            Effect.gen(function* () {
              const task = yield* target(id, context.sessionID)
              const next = yield* tasks.update(task.id, changes)
              return { output: view(next), content: `Updated ${line(next)}` }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "task_start",
          description:
            "Queue a task in To do, or retry a failed one. run orchestrated (the default) uses plan, implement, review and QA; run direct solves the task without those stages. The tasks it depends on that are to do or failed are queued too.",
          input: Schema.Struct({ id: Task.ID, run: Task.Run.pipe(optional) }),
          output: TaskView,
          options,
          execute: (input) =>
            tasks.start(input.id, { run: input.run }).pipe(
              Effect.map((task) => ({ output: view(task), content: `Started ${line(task)}` })),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "task_delete",
          description: "Delete a task that is not running, with its comments and attachments. Its worktree stays.",
          input: Schema.Struct({ id: Task.ID }),
          output: Schema.Struct({ id: Task.ID, deleted: Schema.Boolean }),
          options,
          execute: (input) =>
            tasks
              .remove(input.id)
              .pipe(
                Effect.as({ output: { id: input.id, deleted: true }, content: `Deleted task ${input.id}.` }),
                Effect.mapError(failure),
              ),
        })
        editor.add({
          name: "comment_add",
          description: "Add a Markdown comment to a task, signed as an agent.",
          input: Schema.Struct({ ...TaskRef.fields, body: Schema.String.check(Schema.isMinLength(1)) }),
          output: Task.Comment,
          options,
          execute: (input, context) =>
            Effect.gen(function* () {
              const task = yield* target(input.id, context.sessionID)
              const comment = yield* tasks.comment(task.id, { body: input.body }, by(context.sessionID))
              return { output: comment, content: `Commented on ${task.id} (${comment.id}).` }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "comment_update",
          description: "Change a comment's text.",
          input: Schema.Struct({
            id: Task.ID,
            commentID: Task.CommentID,
            body: Schema.String.check(Schema.isMinLength(1)),
          }),
          output: Task.Comment,
          options,
          execute: (input) =>
            tasks.editComment(input.id, input.commentID, { body: input.body }).pipe(
              Effect.map((comment) => ({ output: comment, content: `Updated comment ${comment.id}.` })),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "comment_delete",
          description: "Delete a comment from a task.",
          input: Schema.Struct({ id: Task.ID, commentID: Task.CommentID }),
          output: Schema.Struct({ commentID: Task.CommentID, deleted: Schema.Boolean }),
          options,
          execute: (input) =>
            tasks.removeComment(input.id, input.commentID).pipe(
              Effect.as({
                output: { commentID: input.commentID, deleted: true },
                content: `Deleted comment ${input.commentID}.`,
              }),
              Effect.mapError(failure),
            ),
        })
        editor.add({
          name: "attachment_add",
          description:
            "Attach a file from this Session's directory to a task, such as a screenshot, a log or a report. The path is relative to the Session's directory.",
          input: Schema.Struct({
            ...TaskRef.fields,
            path: Schema.String.check(Schema.isMinLength(1)),
            name: Schema.String.pipe(optional),
          }),
          output: Task.Attachment,
          options,
          execute: (input, context) =>
            Effect.gen(function* () {
              const task = yield* target(input.id, context.sessionID)
              const file = yield* inside(input.path, context.sessionID)
              if (!(yield* fs.isFile(file)))
                return yield* new Task.InvalidError({ reason: `Not a file: ${input.path}` })
              const name = input.name ?? path.basename(file)
              const blob = yield* blobs
                .write(fs.stream(file), { sessionID: context.sessionID, name, mime: FSUtil.mimeType(file) })
                .pipe(
                  Effect.mapError(
                    (error) => new Task.InvalidError({ reason: `Could not store ${input.path}: ${error.message}` }),
                  ),
                )
              const attachment = yield* tasks.attach(task.id, { blobID: blob.id, name }, by(context.sessionID))
              const ref = `attachments/${attachment.blobID}/${encodeURIComponent(attachment.name)}`
              const md = attachment.mime.startsWith("image/")
                ? `![${attachment.name}](${ref})`
                : `[${attachment.name}](${ref})`
              return {
                output: attachment,
                content: `Attached ${attachment.name} to ${task.id} (${attachment.id}). To show it in the task's description or a comment, write ${md}`,
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "attachment_save",
          description:
            "Save a task's attachment as a file in this Session's directory, to read or use it. The path is relative to the Session's directory.",
          input: Schema.Struct({
            ...TaskRef.fields,
            attachmentID: Task.AttachmentID,
            path: Schema.String.check(Schema.isMinLength(1)),
          }),
          output: Schema.Struct({ path: Schema.String }),
          options,
          execute: (input, context) =>
            Effect.gen(function* () {
              const task = yield* target(input.id, context.sessionID)
              const found = (yield* tasks.attachments(task.id)).find((file) => file.id === input.attachmentID)
              if (!found) return yield* new Task.NotFoundError({ taskID: task.id })
              const file = yield* inside(input.path, context.sessionID)
              const bytes = yield* blobs.content(found.blobID).pipe(Effect.flatMap(Stream.mkUint8Array))
              yield* fs.writeWithDirs(file, bytes)
              return { output: { path: file }, content: `Saved ${found.name} to ${file}.` }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "attachment_remove",
          description: "Remove an attachment from a task.",
          input: Schema.Struct({ id: Task.ID, attachmentID: Task.AttachmentID }),
          output: Schema.Struct({ attachmentID: Task.AttachmentID, removed: Schema.Boolean }),
          options,
          execute: (input) =>
            tasks.detach(input.id, input.attachmentID).pipe(
              Effect.as({
                output: { attachmentID: input.attachmentID, removed: true },
                content: `Removed attachment ${input.attachmentID}.`,
              }),
              Effect.mapError(failure),
            ),
        })
      })
      .pipe(Effect.orDie)
  }),
}
