import { Task } from "@opencode/schema/task"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError, TaskNotFoundError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const params = { taskID: Task.ID }
const errors = [TaskNotFoundError, InvalidRequestError] as const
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
  }).annotateMerge(annotations("update", "Update task", "Change a task's title, description or position.")),
  HttpApiEndpoint.post("task.start", "/api/experimental/task/:taskID/start", {
    params,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "start",
      "Start task",
      "Queue a task. It gets its own worktree on a new branch and one Session that runs plan, implement, review and QA. A failed task retries from the stage that failed.",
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
] as const
