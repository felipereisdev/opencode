import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { BlobStore } from "@opencode/schema/blob-store"
import type { Model } from "@opencode/schema/model"
import type { ProjectID } from "@opencode/schema/project-id"
import type { Task } from "@opencode/schema/task"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionSchema } from "../session/schema.js"
import type { TaskPrWatch } from "./pr-watch.js"

/** The stored JSON shape of a task's pull request; `checkedAt` is epoch millis. */
export interface StoredPullRequest {
  readonly url: string
  readonly number?: number
  readonly draft?: boolean
  readonly host?: Task.Host
  readonly state?: Task.PullRequestState
  readonly checks?: Task.PullRequestChecks
  readonly changesRequested?: boolean
  readonly checkedAt?: number
  readonly needsAttention?: boolean
}

/** The autopilot's own state for a task: automatic retries spent, plan revisions Jev asked for, and a draft publish. */
export interface Autopilot {
  readonly retries?: number
  readonly revisions?: number
  /** QA reported a blocker or Jev doubted it: the pull request opens as a draft. */
  readonly draft?: boolean
}

export const TaskTable = sqliteTable(
  "task",
  {
    id: text().$type<Task.ID>().primaryKey(),
    project_id: text().$type<ProjectID>().notNull(),
    directory: text().notNull(),
    title: text().notNull(),
    description: text(),
    kind: text().$type<Task.Kind>(),
    model: text({ mode: "json" }).$type<Model.Ref>(),
    status: text().$type<Task.Status>().notNull().default("todo"),
    stage: text().$type<Task.Stage>(),
    stages: text({ mode: "json" }).$type<Task.Stages>().notNull(),
    position: integer().notNull().default(0),
    /** No foreign key: deleting the Session keeps the task and its history. */
    session_id: text().$type<SessionSchema.ID>(),
    worktree: text(),
    branch: text(),
    base: text(),
    pull_request: text({ mode: "json" }).$type<StoredPullRequest>(),
    pr_watch: text({ mode: "json" }).$type<TaskPrWatch.State>(),
    source: text({ mode: "json" }).$type<Task.Source>(),
    error: text(),
    describe: text({ mode: "json" }).$type<Task.Describe>(),
    sizing: text({ mode: "json" }).$type<Task.Sizing>(),
    run: text().$type<Task.Run>(),
    plan: text(),
    subtasks: text({ mode: "json" }).$type<ReadonlyArray<Task.Subtask>>(),
    report: text(),
    /** Tasks that must be done (their pull request opened) before this one starts. */
    depends_on: text({ mode: "json" }).$type<ReadonlyArray<Task.ID>>(),
    /** What the board's autopilot keeps between runs of the task; see `Task.Autopilot`. */
    autopilot: text({ mode: "json" }).$type<Autopilot>(),
    /** The Session of the wiki agent reading this task, until its outcome is commented; see `WikiAgent`. */
    wiki_session_id: text().$type<SessionSchema.ID>(),
    ...Timestamps,
  },
  (table) => [index("task_project_idx").on(table.project_id), index("task_status_idx").on(table.status)],
)

export const TaskCommentTable = sqliteTable(
  "task_comment",
  {
    id: text().$type<Task.CommentID>().primaryKey(),
    task_id: text()
      .$type<Task.ID>()
      .notNull()
      .references(() => TaskTable.id, { onDelete: "cascade" }),
    author: text().$type<Task.Author>().notNull(),
    author_name: text(),
    session_id: text().$type<SessionSchema.ID>(),
    body: text().notNull(),
    ...Timestamps,
  },
  (table) => [index("task_comment_task_idx").on(table.task_id)],
)

/** The bytes live in the blob store; deleting an attachment releases its blob. */
export const TaskAttachmentTable = sqliteTable(
  "task_attachment",
  {
    id: text().$type<Task.AttachmentID>().primaryKey(),
    task_id: text()
      .$type<Task.ID>()
      .notNull()
      .references(() => TaskTable.id, { onDelete: "cascade" }),
    blob_id: text().$type<BlobStore.ID>().notNull(),
    name: text().notNull(),
    mime: text().notNull(),
    size: integer().notNull(),
    author: text().$type<Task.Author>().notNull(),
    ...Timestamps,
  },
  (table) => [index("task_attachment_task_idx").on(table.task_id)],
)
