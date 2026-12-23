import { ProjectID } from "@opencode/schema/project-id"
import { Task } from "@opencode/schema/task"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { GitHostConnectionNotFoundError, InvalidRequestError, TaskNotFoundError, TaskRepositoryError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const params = { taskID: Task.ID }
const errors = [TaskNotFoundError, InvalidRequestError] as const
const gitHostErrors = [GitHostConnectionNotFoundError, InvalidRequestError] as const
const success = Schema.Struct({ data: Task.Info })
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.task.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const CreatePayload = Task.CreateInput.annotate({ identifier: "Task.CreatePayload" })
export type CreatePayload = typeof CreatePayload.Type

export const UpdatePayload = Task.UpdateInput.annotate({ identifier: "Task.UpdatePayload" })
export type UpdatePayload = typeof UpdatePayload.Type

export const StartPayload = Task.StartInput.annotate({ identifier: "Task.StartPayload" })
export type StartPayload = typeof StartPayload.Type

export const CommentPayload = Task.CommentInput.annotate({ identifier: "Task.CommentPayload" })
export type CommentPayload = typeof CommentPayload.Type

export const AttachmentPayload = Task.AttachmentInput.annotate({ identifier: "Task.AttachmentPayload" })
export type AttachmentPayload = typeof AttachmentPayload.Type

export const SettingsPayload = Task.SettingsInput.annotate({ identifier: "Task.SettingsPayload" })
export type SettingsPayload = typeof SettingsPayload.Type

export const ProjectSettingsPayload = Task.ProjectSettingsInput.annotate({ identifier: "Task.ProjectSettingsPayload" })
export type ProjectSettingsPayload = typeof ProjectSettingsPayload.Type

export const GitHostConnectionCreatePayload = Task.GitHostConnectionCreateInput.annotate({
  identifier: "Task.GitHostConnectionCreatePayload",
})
export type GitHostConnectionCreatePayload = typeof GitHostConnectionCreatePayload.Type

export const GitHostConnectionUpdatePayload = Task.GitHostConnectionUpdateInput.annotate({
  identifier: "Task.GitHostConnectionUpdatePayload",
})
export type GitHostConnectionUpdatePayload = typeof GitHostConnectionUpdatePayload.Type

export const IssueImportPayload = Task.IssueImportInput.annotate({ identifier: "Task.IssueImportPayload" })
export type IssueImportPayload = typeof IssueImportPayload.Type

export const IssueListQuery = Schema.Struct({
  directory: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "A directory inside the project the issues are imported to.",
  }),
  search: Schema.String.pipe(Schema.optional).annotate({
    description: "Words in the title or description, or an issue number.",
  }),
  label: Schema.String.pipe(Schema.optional).annotate({ description: "Only issues with this label." }),
  assigned: Schema.Literals(["true", "false"]).pipe(Schema.optional).annotate({
    description: "`true` lists only issues assigned to the saved token's user.",
  }),
  page: Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 }))
    .pipe(Schema.optional)
    .annotate({ description: "The page to read, from 1." }),
}).annotate({ identifier: "Task.IssueListQuery" })
export type IssueListQuery = typeof IssueListQuery.Type

export const ListQuery = Schema.Struct({
  directory: Schema.String.pipe(Schema.optional).annotate({
    description: "Only tasks in the project that owns this directory.",
  }),
}).annotate({ identifier: "Task.ListQuery" })
export type ListQuery = typeof ListQuery.Type

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const TaskEndpoints = [
  HttpApiEndpoint.post("task.create", "/api/experimental/task", {
    payload: CreatePayload,
    success,
    error: errors,
  }).annotateMerge(annotations("create", "Create task", "Create a board task in the project that owns the directory.")),
  HttpApiEndpoint.get("task.list", "/api/experimental/task", {
    query: ListQuery,
    success: Schema.Struct({ data: Schema.Array(Task.Info) }),
    error: errors,
  }).annotateMerge(annotations("list", "List tasks", "List board tasks by position.")),
  HttpApiEndpoint.get("task.get", "/api/experimental/task/:taskID", {
    params,
    success,
    error: errors,
  }).annotateMerge(annotations("get", "Get task", "Read one task.")),
  HttpApiEndpoint.patch("task.update", "/api/experimental/task/:taskID", {
    params,
    payload: UpdatePayload,
    success,
    error: errors,
  }).annotateMerge(annotations("update", "Update task", "Change a task's title, description, kind or position.")),
  HttpApiEndpoint.post("task.start", "/api/experimental/task/:taskID/start", {
    params,
    payload: StartPayload,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "start",
      "Start task",
      "Queue a task. Orchestrated (the default) gives it its own worktree on a new branch and one Session that runs plan, implement, review and QA. Direct skips those stages: one Session solves what the task asks. A failed task retries the run it already chose.",
    ),
  ),
  HttpApiEndpoint.post("task.approve", "/api/experimental/task/:taskID/approve", {
    params,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "approve",
      "Approve task",
      "Approve a task's plan, which queues implementation, or its result, which commits, pushes and opens the pull request.",
    ),
  ),
  HttpApiEndpoint.post("task.stop", "/api/experimental/task/:taskID/stop", {
    params,
    success,
    error: errors,
  }).annotateMerge(annotations("stop", "Stop task", "Interrupt a queued or running task and mark it failed.")),
  HttpApiEndpoint.delete("task.delete", "/api/experimental/task/:taskID", {
    params,
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(
    annotations("delete", "Delete task", "Delete a task that is not running. Its worktree and Session stay."),
  ),
  HttpApiEndpoint.post("task.describe", "/api/experimental/task/:taskID/describe", {
    params,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "describe",
      "Describe task",
      "Have an agent read the repository and rewrite the task's description as a functional description, in the background. The board settings choose its model.",
    ),
  ),
  HttpApiEndpoint.get("task.comment.list", "/api/experimental/task/:taskID/comment", {
    params,
    success: Schema.Struct({ data: Schema.Array(Task.Comment) }),
    error: errors,
  }).annotateMerge(annotations("comment.list", "List comments", "List a task's comments, oldest first.")),
  HttpApiEndpoint.post("task.comment.create", "/api/experimental/task/:taskID/comment", {
    params,
    payload: CommentPayload,
    success: Schema.Struct({ data: Task.Comment }),
    error: errors,
  }).annotateMerge(annotations("comment.create", "Add comment", "Add a Markdown comment to a task.")),
  HttpApiEndpoint.patch("task.comment.update", "/api/experimental/task/:taskID/comment/:commentID", {
    params: { taskID: Task.ID, commentID: Task.CommentID },
    payload: CommentPayload,
    success: Schema.Struct({ data: Task.Comment }),
    error: errors,
  }).annotateMerge(annotations("comment.update", "Edit comment", "Change a comment's text.")),
  HttpApiEndpoint.delete("task.comment.delete", "/api/experimental/task/:taskID/comment/:commentID", {
    params: { taskID: Task.ID, commentID: Task.CommentID },
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(annotations("comment.delete", "Delete comment", "Delete a comment.")),
  HttpApiEndpoint.get("task.attachment.list", "/api/experimental/task/:taskID/attachment", {
    params,
    success: Schema.Struct({ data: Schema.Array(Task.Attachment) }),
    error: errors,
  }).annotateMerge(annotations("attachment.list", "List attachments", "List a task's attachments, oldest first.")),
  HttpApiEndpoint.post("task.attachment.create", "/api/experimental/task/:taskID/attachment", {
    params,
    payload: AttachmentPayload,
    success: Schema.Struct({ data: Task.Attachment }),
    error: errors,
  }).annotateMerge(
    annotations(
      "attachment.create",
      "Attach file",
      "Attach a blob uploaded to /api/experimental/blob. Its bytes are served by the blob's content endpoint.",
    ),
  ),
  HttpApiEndpoint.delete("task.attachment.delete", "/api/experimental/task/:taskID/attachment/:attachmentID", {
    params: { taskID: Task.ID, attachmentID: Task.AttachmentID },
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(annotations("attachment.delete", "Remove attachment", "Remove an attachment and release its blob.")),
  HttpApiEndpoint.get("task.settings.get", "/api/experimental/board/settings", {
    success: Schema.Struct({ data: Task.Settings }),
    error: errors,
  }).annotateMerge(
    annotations("settings.get", "Board settings", "Read the board's models and Jev autopilot settings."),
  ),
  HttpApiEndpoint.patch("task.settings.update", "/api/experimental/board/settings", {
    payload: SettingsPayload,
    success: Schema.Struct({ data: Task.Settings }),
    error: errors,
  }).annotateMerge(
    annotations(
      "settings.update",
      "Update board settings",
      "Change the board's models and Jev autopilot. A new Jev key is tested before it is saved and is never returned.",
    ),
  ),
  HttpApiEndpoint.get("task.projectSettings.get", "/api/experimental/board/project/:projectID/settings", {
    params: { projectID: ProjectID },
    success: Schema.Struct({ data: Task.ProjectSettings }),
    error: errors,
  }).annotateMerge(
    annotations(
      "projectSettings.get",
      "Project board settings",
      "Read a project's own models. A role without one uses the board's model.",
    ),
  ),
  HttpApiEndpoint.patch("task.projectSettings.update", "/api/experimental/board/project/:projectID/settings", {
    params: { projectID: ProjectID },
    payload: ProjectSettingsPayload,
    success: Schema.Struct({ data: Task.ProjectSettings }),
    error: errors,
  }).annotateMerge(
    annotations(
      "projectSettings.update",
      "Update project board settings",
      "Change a project's own models, which override the board's role by role. Null clears an override.",
    ),
  ),
  HttpApiEndpoint.get("task.gitHost.list", "/api/experimental/board/git-host", {
    success: Schema.Struct({ data: Schema.Array(Task.GitHostConnection) }),
    error: gitHostErrors,
  }).annotateMerge(
    annotations("gitHost.list", "List git host connections", "List saved GitHub and GitLab hosts for board tasks."),
  ),
  HttpApiEndpoint.post("task.gitHost.create", "/api/experimental/board/git-host", {
    payload: GitHostConnectionCreatePayload,
    success: Schema.Struct({ data: Task.GitHostConnection }),
    error: gitHostErrors,
  }).annotateMerge(
    annotations(
      "gitHost.create",
      "Add git host connection",
      "Test a personal access token against a GitHub or GitLab host and save the connection. The token is never returned.",
    ),
  ),
  HttpApiEndpoint.patch("task.gitHost.update", "/api/experimental/board/git-host/:connectionID", {
    params: { connectionID: Task.GitHostConnectionID },
    payload: GitHostConnectionUpdatePayload,
    success: Schema.Struct({ data: Task.GitHostConnection }),
    error: gitHostErrors,
  }).annotateMerge(
    annotations(
      "gitHost.update",
      "Update git host connection",
      "Rename a git host connection or replace its token after verifying it.",
    ),
  ),
  HttpApiEndpoint.delete("task.gitHost.delete", "/api/experimental/board/git-host/:connectionID", {
    params: { connectionID: Task.GitHostConnectionID },
    success: HttpApiSchema.NoContent,
    error: gitHostErrors,
  }).annotateMerge(
    annotations("gitHost.delete", "Remove git host connection", "Remove a saved git host connection and its token."),
  ),
  HttpApiEndpoint.get("task.issue.list", "/api/experimental/board/issue", {
    query: IssueListQuery,
    success: Schema.Struct({ data: Task.IssuePage }),
    error: [InvalidRequestError, TaskRepositoryError],
  }).annotateMerge(
    annotations(
      "issue.list",
      "List issues to import",
      "List the open issues of the project's GitHub or GitLab repository, most recently updated first. The repository is the one chosen in the project's settings, or its origin remote.",
    ),
  ),
  HttpApiEndpoint.post("task.issue.import", "/api/experimental/board/issue/import", {
    payload: IssueImportPayload,
    success,
    error: [InvalidRequestError, TaskRepositoryError],
  }).annotateMerge(
    annotations(
      "issue.import",
      "Import issue",
      "Create a task in To do from an issue, with its comments, images and files. An issue already imported returns its task.",
    ),
  ),
] as const
