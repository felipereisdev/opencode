export * as Task from "./task.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { Model } from "./model.js"
import { ProjectID } from "./project-id.js"
import { DateTimeUtcFromMillis, NonNegativeInt, optional, statics } from "./schema.js"
import { SessionID } from "./session-id.js"

export const ID = Schema.String.check(Schema.isStartingWith("tsk_")).pipe(
  Schema.brand("Task.ID"),
  Schema.annotate({ identifier: "Task.ID" }),
  statics((schema) => ({
    create: () => schema.make("tsk_" + ascending()),
  })),
)
export type ID = typeof ID.Type

/** The stages a task runs through, in order, all in the task's one Session. */
export const STAGES = ["plan", "implement", "review", "qa"] as const
export const Stage = Schema.Literals(STAGES).annotate({ identifier: "Task.Stage" })
export type Stage = typeof Stage.Type

export const StageState = Schema.Literals(["pending", "running", "succeeded", "failed"]).annotate({
  identifier: "Task.StageState",
})
export type StageState = typeof StageState.Type

export const Stages = Schema.Struct({
  plan: StageState,
  implement: StageState,
  review: StageState,
  qa: StageState,
}).annotate({ identifier: "Task.Stages" })
export interface Stages extends Schema.Schema.Type<typeof Stages> {}

export const pendingStages: Stages = { plan: "pending", implement: "pending", review: "pending", qa: "pending" }

/**
 * Where a task is. `queued` waits for a run slot; `awaiting_plan` and `awaiting_publish` wait for approval;
 * `publishing` commits, pushes and opens the pull request once publishing was approved.
 */
export const Status = Schema.Literals([
  "todo",
  "queued",
  "running",
  "awaiting_plan",
  "awaiting_publish",
  "publishing",
  "done",
  "failed",
]).annotate({ identifier: "Task.Status" })
export type Status = typeof Status.Type

export const PullRequest = Schema.Struct({
  url: Schema.String,
  number: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "Task.PullRequest" })
export interface PullRequest extends Schema.Schema.Type<typeof PullRequest> {}

export const Info = Schema.Struct({
  id: ID,
  projectID: ProjectID,
  /** The project checkout the task was created from. */
  directory: Schema.String,
  title: Schema.String,
  description: Schema.String.pipe(optional),
  /** The model every stage runs with. Absent means the server's default. */
  model: Model.Ref.pipe(optional),
  status: Status,
  /** The next stage to run, or the one running. Absent once every stage succeeded. */
  stage: Stage.pipe(optional),
  stages: Stages,
  /** Order within its column, lowest first. */
  position: NonNegativeInt,
  sessionID: SessionID.pipe(optional),
  /** The task's own git worktree. */
  worktree: Schema.String.pipe(optional),
  branch: Schema.String.pipe(optional),
  /** The branch the task's branch started from, and the pull request's base. */
  base: Schema.String.pipe(optional),
  pullRequest: PullRequest.pipe(optional),
  error: Schema.String.pipe(optional),
  time: Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Task.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const CreateInput = Schema.Struct({
  directory: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "A directory inside the project the task belongs to.",
  }),
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.pipe(optional),
  model: Model.Ref.pipe(optional),
}).annotate({ identifier: "Task.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const UpdateInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  description: Schema.String.pipe(optional),
  position: NonNegativeInt.pipe(optional),
}).annotate({ identifier: "Task.UpdateInput" })
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}
