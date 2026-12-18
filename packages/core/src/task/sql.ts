import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { Model } from "@opencode/schema/model"
import type { ProjectID } from "@opencode/schema/project-id"
import type { Task } from "@opencode/schema/task"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionSchema } from "../session/schema.js"

export const TaskTable = sqliteTable(
  "task",
  {
    id: text().$type<Task.ID>().primaryKey(),
    project_id: text().$type<ProjectID>().notNull(),
    directory: text().notNull(),
    title: text().notNull(),
    description: text(),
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
    pull_request: text({ mode: "json" }).$type<Task.PullRequest>(),
    error: text(),
    ...Timestamps,
  },
  (table) => [index("task_project_idx").on(table.project_id), index("task_status_idx").on(table.status)],
)
