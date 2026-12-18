import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import type { ProjectID } from "@opencode/schema/project-id"
import type { Wiki } from "@opencode/schema/wiki"
import { Timestamps } from "../database/schema.sql.js"
import type { SessionSchema } from "../session/schema.js"

export const WikiPageTable = sqliteTable(
  "wiki_page",
  {
    id: text().$type<Wiki.PageID>().primaryKey(),
    project_id: text().$type<ProjectID>().notNull(),
    slug: text().notNull(),
    title: text().notNull(),
    summary: text().notNull(),
    content: text().notNull(),
    version: integer().notNull().default(1),
    ...Timestamps,
  },
  (table) => [uniqueIndex("wiki_page_project_slug_idx").on(table.project_id, table.slug)],
)

/** No foreign key to the page: a proposal keeps its history after its page is deleted. */
export const WikiProposalTable = sqliteTable(
  "wiki_proposal",
  {
    id: text().$type<Wiki.ProposalID>().primaryKey(),
    project_id: text().$type<ProjectID>().notNull(),
    kind: text().$type<Wiki.ProposalKind>().notNull(),
    page_id: text().$type<Wiki.PageID>(),
    slug: text().notNull(),
    title: text().notNull(),
    summary: text().notNull(),
    content: text().notNull(),
    base_version: integer(),
    rationale: text().notNull(),
    status: text().$type<Wiki.ProposalStatus>().notNull().default("pending"),
    author: text().$type<Wiki.Author>().notNull(),
    session_id: text().$type<SessionSchema.ID>(),
    task_id: text(),
    decision: text({ mode: "json" }).$type<Wiki.Decision>(),
    ...Timestamps,
  },
  (table) => [
    index("wiki_proposal_project_status_idx").on(table.project_id, table.status),
    index("wiki_proposal_session_idx").on(table.session_id),
  ],
)
