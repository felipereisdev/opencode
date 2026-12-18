export * as Task from "./task.js"

import { Schema } from "effect"
import { BlobStore } from "./blob-store.js"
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

/** The functional description being written by an agent, or why writing it failed. */
export const Describe = Schema.Struct({
  state: Schema.Literals(["running", "failed"]),
  error: Schema.String.pipe(optional),
}).annotate({ identifier: "Task.Describe" })
export interface Describe extends Schema.Schema.Type<typeof Describe> {}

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
  describe: Describe.pipe(optional),
  comments: NonNegativeInt,
  attachments: NonNegativeInt,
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
  /** Have an agent write the functional description from the title and the notes in `description`. */
  describe: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Task.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const UpdateInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  description: Schema.String.pipe(optional),
  position: NonNegativeInt.pipe(optional),
  /** The model for this task's stages; null goes back to the board's default. */
  model: Schema.NullOr(Model.Ref).pipe(optional),
}).annotate({ identifier: "Task.UpdateInput" })
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}

export const CommentID = Schema.String.check(Schema.isStartingWith("tcm_")).pipe(
  Schema.brand("Task.CommentID"),
  Schema.annotate({ identifier: "Task.CommentID" }),
  statics((schema) => ({
    create: () => schema.make("tcm_" + ascending()),
  })),
)
export type CommentID = typeof CommentID.Type

/** Who wrote a comment: the person, an agent from a Session, or Jev deciding an approval. */
export const Author = Schema.Literals(["user", "agent", "jev"]).annotate({ identifier: "Task.Author" })
export type Author = typeof Author.Type

export const Comment = Schema.Struct({
  id: CommentID,
  taskID: ID,
  author: Author,
  sessionID: SessionID.pipe(optional),
  /** Markdown. */
  body: Schema.String,
  time: Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Task.Comment" })
export interface Comment extends Schema.Schema.Type<typeof Comment> {}

export const CommentInput = Schema.Struct({
  body: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Task.CommentInput" })
export interface CommentInput extends Schema.Schema.Type<typeof CommentInput> {}

export const AttachmentID = Schema.String.check(Schema.isStartingWith("tat_")).pipe(
  Schema.brand("Task.AttachmentID"),
  Schema.annotate({ identifier: "Task.AttachmentID" }),
  statics((schema) => ({
    create: () => schema.make("tat_" + ascending()),
  })),
)
export type AttachmentID = typeof AttachmentID.Type

/** A file on the task, kept in the blob store; its bytes are at the blob's content endpoint. */
export const Attachment = Schema.Struct({
  id: AttachmentID,
  taskID: ID,
  blobID: BlobStore.ID,
  name: Schema.String,
  mime: Schema.String,
  size: NonNegativeInt,
  author: Author,
  time: Schema.Struct({ created: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Task.Attachment" })
export interface Attachment extends Schema.Schema.Type<typeof Attachment> {}

export const AttachmentInput = Schema.Struct({
  blobID: BlobStore.ID.annotate({ description: "A blob uploaded to /api/experimental/blob." }),
  name: Schema.String.pipe(optional),
  /** The file's type, when the uploader knows it better than the blob store's guess. */
  mime: Schema.String.pipe(optional),
}).annotate({ identifier: "Task.AttachmentInput" })
export interface AttachmentInput extends Schema.Schema.Type<typeof AttachmentInput> {}

/**
 * How much Jev may approve on its own. Every level approves only when Jev is confident; anything else waits
 * for the person. Approving the plan needs `cautious`, publishing needs `balanced`.
 */
export const Autonomy = Schema.Literals(["off", "cautious", "balanced", "high"]).annotate({
  identifier: "Task.Autonomy",
})
export type Autonomy = typeof Autonomy.Type

export const Settings = Schema.Struct({
  /** The plan stage's model, unless the task names its own. Absent means the server's default. */
  planModel: Model.Ref.pipe(optional),
  /** The implement stage's model. Absent keeps the previous stage's. */
  implementModel: Model.Ref.pipe(optional),
  /** The review stage's model. Absent keeps the previous stage's. */
  reviewModel: Model.Ref.pipe(optional),
  /** The QA stage's model. Absent keeps the previous stage's. */
  qaModel: Model.Ref.pipe(optional),
  /** The model that writes functional descriptions. Absent means the plan's. */
  describeModel: Model.Ref.pipe(optional),
  autonomy: Autonomy,
  /** Let Jev approve plans. */
  autoApprovePlan: Schema.Boolean,
  /** Let Jev approve publishing the pull request. */
  autoPublish: Schema.Boolean,
  /** Whether a Jev key is saved. The key itself is never returned. */
  jevKey: Schema.Boolean,
}).annotate({ identifier: "Task.Settings" })
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const SettingsInput = Schema.Struct({
  planModel: Schema.NullOr(Model.Ref).pipe(optional),
  implementModel: Schema.NullOr(Model.Ref).pipe(optional),
  reviewModel: Schema.NullOr(Model.Ref).pipe(optional),
  qaModel: Schema.NullOr(Model.Ref).pipe(optional),
  describeModel: Schema.NullOr(Model.Ref).pipe(optional),
  autonomy: Autonomy.pipe(optional),
  autoApprovePlan: Schema.Boolean.pipe(optional),
  autoPublish: Schema.Boolean.pipe(optional),
  /** A new Jev key, tested before it is saved; null removes the saved key. */
  jevKey: Schema.NullOr(Schema.String).pipe(optional),
}).annotate({ identifier: "Task.SettingsInput" })
export interface SettingsInput extends Schema.Schema.Type<typeof SettingsInput> {}
