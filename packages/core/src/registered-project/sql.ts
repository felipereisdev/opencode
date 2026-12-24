import { sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { RegisteredProject } from "@opencode/schema/registered-project"
import type { Task } from "@opencode/schema/task"
import { Timestamps } from "../database/schema.sql.js"

export const RegisteredProjectTable = sqliteTable("registered_project", {
  id: text().$type<RegisteredProject.ID>().primaryKey(),
  name: text().notNull(),
  description: text(),
  repositories: text({ mode: "json" }).$type<ReadonlyArray<RegisteredProject.Repository>>().notNull(),
  tracker: text({ mode: "json" }).$type<Task.ProjectTracker>(),
  models: text({ mode: "json" }).$type<RegisteredProject.Models>().notNull(),
  ...Timestamps,
})
