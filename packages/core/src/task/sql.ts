import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { BlobStore } from "@opencode/schema/blob-store"
import type { Model } from "@opencode/schema/model"
import type { ProjectID } from "@opencode/schema/project-id"
import type { RegisteredProjectID } from "@opencode/schema/registered-project-id"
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

/** One of the task's repositories: what `Task.Repository` shows, and what the board keeps to work on it. */
export interface StoredRepository {
  readonly name: string
  readonly directory: string
  readonly projectID: ProjectID
  readonly base?: string
  readonly worktree?: string
  readonly branch?: string
  /** The commit the task's branch started from: whatever follows it is the task's work. */
  readonly start?: string
  readonly selected?: boolean
  readonly pullRequest?: StoredPullRequest
  readonly watch?: TaskPrWatch.State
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
    /** No foreign key: a project taken off the register leaves its tasks. */
    registered_project_id: text().$type<RegisteredProjectID>(),
    /** The first repository's project. */
    project_id: text().$type<ProjectID>().notNull(),
    repositories: text({ mode: "json" }).$type<ReadonlyArray<StoredRepository>>().notNull().default([]),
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
    /** The Session's folder: the repository's worktree, or the folder that holds one for each repository. */
    worktree: text(),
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
  (table) => [
    index("task_project_idx").on(table.project_id),
    index("task_registered_project_idx").on(table.registered_project_id),
    index("task_status_idx").on(table.status),
  ],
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
