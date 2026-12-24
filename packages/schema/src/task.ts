export * as Task from "./task.js"

import { Schema } from "effect"
import { BlobStore } from "./blob-store.js"
import { ascending } from "./identifier.js"
import { Model } from "./model.js"
import { Money } from "./money.js"
import { ProjectID } from "./project-id.js"
import { RegisteredProjectID } from "./registered-project-id.js"
import { DateTimeUtcFromMillis, NonNegativeInt, optional, statics } from "./schema.js"
import { SessionID } from "./session-id.js"
import { TokenUsage } from "./token-usage.js"

export const ID = Schema.String.check(Schema.isStartingWith("tsk_")).pipe(
  Schema.brand("Task.ID"),
  Schema.annotate({ identifier: "Task.ID" }),
  statics((schema) => ({
    create: () => schema.make("tsk_" + ascending()),
  })),
)
export type ID = typeof ID.Type

export const Kind = Schema.Literals(["feature", "improvement", "bug"]).annotate({ identifier: "Task.Kind" })
export type Kind = typeof Kind.Type

/** The stages a task runs through, in order. */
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

/**
 * How the task runs. Either way the task's one orchestrator Session delegates each role to a subagent. `direct`: one
 * implementation and review, one commit when it is published. `split`: the plan lists subtasks; each is implemented,
 * reviewed and committed alone, in order, then QA runs once over the whole branch.
 */
export const Mode = Schema.Literals(["direct", "split"]).annotate({ identifier: "Task.Mode" })
export type Mode = typeof Mode.Type

/**
 * How Start runs the task. `orchestrated` is the board's pipeline: plan, implement, review and QA, through the
 * orchestrator Session. `direct` skips those stages: one Session solves what the task asks, then the board publishes.
 */
export const Run = Schema.Literals(["orchestrated", "direct"]).annotate({ identifier: "Task.Run" })
export type Run = typeof Run.Type

/** Who chose the mode: Jev, judging the task before the plan, or the planning agent when Jev could not tell. */
export const Sizing = Schema.Struct({
  mode: Mode,
  by: Schema.Literals(["jev", "planner"]),
  detail: Schema.String.pipe(optional),
}).annotate({ identifier: "Task.Sizing" })
export interface Sizing extends Schema.Schema.Type<typeof Sizing> {}

export const SubtaskState = Schema.Literals(["pending", "implementing", "reviewing", "succeeded", "failed"]).annotate({
  identifier: "Task.SubtaskState",
})
export type SubtaskState = typeof SubtaskState.Type

/** One part of a split task, as the plan names it (`S1`, `S2`, ...). */
export const Subtask = Schema.Struct({
  id: Schema.String,
  /** Also the subject of the subtask's commit. */
  title: Schema.String,
  state: SubtaskState,
  /** The subagent Session of its latest implementation, a child of the task's Session. */
  sessionID: SessionID.pipe(optional),
  /** The subagent Session of its latest review, a child of the task's Session. */
  reviewSessionID: SessionID.pipe(optional),
  /** Review rounds run so far. */
  rounds: NonNegativeInt.pipe(optional),
  /** The short hash of its commit, once reviewed and committed. */
  commit: Schema.String.pipe(optional),
}).annotate({ identifier: "Task.Subtask" })
export interface Subtask extends Schema.Schema.Type<typeof Subtask> {}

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

export const PullRequestState = Schema.Literals(["open", "merged", "closed"]).annotate({
  identifier: "Task.PullRequestState",
})
export type PullRequestState = typeof PullRequestState.Type

export const PullRequestChecks = Schema.Literals(["none", "pending", "passing", "failing"]).annotate({
  identifier: "Task.PullRequestChecks",
})
export type PullRequestChecks = typeof PullRequestChecks.Type

/** The forge that hosts a pull or merge request. Rows saved before this field are GitHub. */
export const Host = Schema.Literals(["github", "gitlab"]).annotate({ identifier: "Task.Host" })
export type Host = typeof Host.Type

/** Where issues are imported from: a forge, or Jira Cloud, which hosts no repositories. */
export const IssueHost = Schema.Literals([...Host.literals, "jira"]).annotate({ identifier: "Task.IssueHost" })
export type IssueHost = typeof IssueHost.Type

export const PullRequest = Schema.Struct({
  url: Schema.String,
  number: NonNegativeInt.pipe(optional),
  /** Opened as a draft: QA reported a blocker, or Jev doubted it could be published. */
  draft: Schema.Boolean.pipe(optional),
  /** The forge that hosts this pull or merge request. Absent means GitHub. */
  host: Host.pipe(optional),
  state: PullRequestState.pipe(optional),
  checks: PullRequestChecks.pipe(optional),
  changesRequested: Schema.Boolean.pipe(optional),
  checkedAt: DateTimeUtcFromMillis.pipe(optional),
  needsAttention: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Task.PullRequest" })
export interface PullRequest extends Schema.Schema.Type<typeof PullRequest> {}

/**
 * The issue a task was imported from. Publishing the task closes a GitHub or GitLab issue; a Jira issue is only named
 * in the pull request.
 */
export const Source = Schema.Struct({
  host: IssueHost,
  /** The repository's path on its host, such as `owner/repo`, or the Jira project's key, such as `ABC`. */
  project: Schema.String,
  /** The issue's number. In Jira, the one after its project's key: 123 in `ABC-123`. */
  number: NonNegativeInt,
  url: Schema.String,
}).annotate({ identifier: "Task.Source" })
export interface Source extends Schema.Schema.Type<typeof Source> {}

/** The functional description being written by an agent, or why writing it failed. */
export const Describe = Schema.Struct({
  state: Schema.Literals(["running", "failed"]),
  error: Schema.String.pipe(optional),
}).annotate({ identifier: "Task.Describe" })
export interface Describe extends Schema.Schema.Type<typeof Describe> {}

/** Total cost and tokens spent across every surviving Session of the task (its own, side Sessions and subagents). */
export const Usage = Schema.Struct({
  cost: Money.USD,
  tokens: TokenUsage.Info,
}).annotate({ identifier: "Task.Usage" })
export interface Usage extends Schema.Schema.Type<typeof Usage> {}

/** One of the project's repositories, as the task works on it: its own worktree, branch and pull request. */
export const Repository = Schema.Struct({
  /** Its folder's name, unique in the task. */
  name: Schema.String,
  /** The person's checkout. */
  directory: Schema.String,
  projectID: ProjectID,
  /** The branch the task's branch starts from, and the pull request's base. */
  base: Schema.String.pipe(optional),
  /** The task's own git worktree. */
  worktree: Schema.String.pipe(optional),
  branch: Schema.String.pipe(optional),
  /** The commit the task's branch started from: whatever follows it is the task's work. */
  start: Schema.String.pipe(optional),
  /** Whether the task works in it: what the plan chose, then what really changed. Absent until the plan. */
  selected: Schema.Boolean.pipe(optional),
  pullRequest: PullRequest.pipe(optional),
}).annotate({ identifier: "Task.Repository" })
export interface Repository extends Schema.Schema.Type<typeof Repository> {}

export const Info = Schema.Struct({
  id: ID,
  /** The registered project it belongs to. Absent when its repository is in none. */
  project: RegisteredProjectID.pipe(optional),
  /** The first repository's project. */
  projectID: ProjectID,
  /** The first repository's checkout. */
  directory: Schema.String,
  /** Every repository of the project. The agents choose which ones the task changes. */
  repositories: Schema.Array(Repository),
  title: Schema.String,
  description: Schema.String.pipe(optional),
  kind: Kind.pipe(optional),
  /** The model every stage runs with. Absent means the server's default. */
  model: Model.Ref.pipe(optional),
  status: Status,
  /** The next stage to run, or the one running. Absent once every stage succeeded. */
  stage: Stage.pipe(optional),
  stages: Stages,
  /** Order within its column, lowest first. */
  position: NonNegativeInt,
  /** The task's orchestrator Session, which delegates every role to subagents. */
  sessionID: SessionID.pipe(optional),
  /** The folder the task's Session works in: its repository's worktree, or the folder that holds one for each. */
  worktree: Schema.String.pipe(optional),
  /** The issue the task was imported from. Its text was written outside the board, so agents read it as untrusted. */
  source: Source.pipe(optional),
  error: Schema.String.pipe(optional),
  describe: Describe.pipe(optional),
  sizing: Sizing.pipe(optional),
  /** How Start ran the task. Absent until it starts; a task started before this field is orchestrated. */
  run: Run.pipe(optional),
  /** The approved plan, as the planning agent wrote it. */
  plan: Schema.String.pipe(optional),
  /** The plan's subtasks, in order. Empty unless the task is split. */
  subtasks: Schema.Array(Subtask),
  /** QA's report without its status line, once QA finished. It becomes the pull request's description. */
  report: Schema.String.pipe(optional),
  /**
   * Tasks that must be done (their pull request opened) before this one starts. A queued task waits for them, and its
   * branch starts from theirs, so its pull request stacks on theirs until they merge.
   */
  dependsOn: Schema.Array(ID),
  comments: NonNegativeInt,
  attachments: NonNegativeInt,
  /** Cost and tokens spent across the task's surviving Sessions. Absent when none exist. */
  usage: Usage.pipe(optional),
  time: Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Task.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const CreateInput = Schema.Struct({
  project: RegisteredProjectID.pipe(optional).annotate({ description: "The registered project the task belongs to." }),
  directory: Schema.String.check(Schema.isMinLength(1)).pipe(optional).annotate({
    description: "Without `project`, a directory inside one of its repositories.",
  }),
  title: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.String.pipe(optional),
  kind: Kind.pipe(optional),
  model: Model.Ref.pipe(optional),
  /** Have an agent write the functional description from the title and the notes in `description`. */
  describe: Schema.Boolean.pipe(optional),
  /** Tasks of the same project this one waits for; see `Info.dependsOn`. */
  dependsOn: Schema.Array(ID).pipe(optional),
}).annotate({ identifier: "Task.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

export const StartInput = Schema.Struct({
  /** How to run the task. Absent starts orchestrated, unless the task already chose a run. */
  run: Run.pipe(optional),
}).annotate({ identifier: "Task.StartInput" })
export interface StartInput extends Schema.Schema.Type<typeof StartInput> {}

export const UpdateInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  description: Schema.String.pipe(optional),
  /** Null clears the kind; absent leaves it unchanged. */
  kind: Schema.NullOr(Kind).pipe(optional),
  position: NonNegativeInt.pipe(optional),
  /** The model for this task's stages; null goes back to the board's default. */
  model: Schema.NullOr(Model.Ref).pipe(optional),
  /** Replaces the tasks this one waits for; an empty list removes them. */
  dependsOn: Schema.Array(ID).pipe(optional),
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

/**
 * Who wrote a comment: the person, an agent from a Session, Jev deciding an approval, or someone on the issue the
 * task was imported from (`external`).
 */
export const Author = Schema.Literals(["user", "agent", "jev", "external"]).annotate({ identifier: "Task.Author" })
export type Author = typeof Author.Type

export const Comment = Schema.Struct({
  id: CommentID,
  taskID: ID,
  author: Author,
  /** The username on the issue's host, for an `external` author. */
  authorName: Schema.String.pipe(optional),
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
 * How confident Jev must be, when a key is saved: to answer an agent's question, to size a task, and to let a plan or
 * a pull request through the automatic gates. `off` turns Jev off; the gates then follow their own switches alone.
 */
export const Autonomy = Schema.Literals(["off", "cautious", "balanced", "high"]).annotate({
  identifier: "Task.Autonomy",
})
export type Autonomy = typeof Autonomy.Type

export const Settings = Schema.Struct({
  /** The orchestrator's model, which runs the task's Session. Absent means the plan's. */
  orchestratorModel: Model.Ref.pipe(optional),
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
  /** The model of the agent that keeps the wiki. Absent means the plan's. */
  wikiModel: Model.Ref.pipe(optional),
  autonomy: Autonomy,
  /**
   * Plans go ahead without the person. With Jev on, a plan Jev doubts goes back to the planner once, then goes ahead.
   * Off, every plan waits for the person's approval.
   */
  autoApprovePlan: Schema.Boolean,
  /**
   * Pull requests open without the person: as a draft when QA reported a blocker or Jev doubted it. Off, every
   * finished task waits for the person's approval.
   */
  autoPublish: Schema.Boolean,
  /** Whether a Jev key is saved. The key itself is never returned. */
  jevKey: Schema.Boolean,
}).annotate({ identifier: "Task.Settings" })
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const SettingsInput = Schema.Struct({
  orchestratorModel: Schema.NullOr(Model.Ref).pipe(optional),
  planModel: Schema.NullOr(Model.Ref).pipe(optional),
  implementModel: Schema.NullOr(Model.Ref).pipe(optional),
  reviewModel: Schema.NullOr(Model.Ref).pipe(optional),
  qaModel: Schema.NullOr(Model.Ref).pipe(optional),
  describeModel: Schema.NullOr(Model.Ref).pipe(optional),
  wikiModel: Schema.NullOr(Model.Ref).pipe(optional),
  autonomy: Autonomy.pipe(optional),
  autoApprovePlan: Schema.Boolean.pipe(optional),
  autoPublish: Schema.Boolean.pipe(optional),
  /** A new Jev key, tested before it is saved; null removes the saved key. */
  jevKey: Schema.NullOr(Schema.String).pipe(optional),
}).annotate({ identifier: "Task.SettingsInput" })
export interface SettingsInput extends Schema.Schema.Type<typeof SettingsInput> {}

export const GitHostConnectionID = Schema.String.check(Schema.isStartingWith("ghc_")).pipe(
  Schema.brand("Task.GitHostConnectionID"),
  Schema.annotate({ identifier: "Task.GitHostConnectionID" }),
  statics((schema) => ({
    create: () => schema.make("ghc_" + ascending()),
  })),
)
export type GitHostConnectionID = typeof GitHostConnectionID.Type

/** A repository on a saved git host: where issues are imported from. */
export const ProjectRepository = Schema.Struct({
  connectionID: GitHostConnectionID,
  /** The repository's path on its host, such as `owner/repo`. */
  project: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Task.ProjectRepository" })
export interface ProjectRepository extends Schema.Schema.Type<typeof ProjectRepository> {}

/** Where a registered project's issues are kept, besides its repositories: a repository on a forge, or a Jira project. */
export const ProjectTracker = Schema.Struct({
  /** A saved connection of any provider. */
  connectionID: GitHostConnectionID,
  /** The repository's path on its host, such as `owner/repo`, or the Jira project's key, such as `ABC`. */
  project: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Task.ProjectTracker" })
export interface ProjectTracker extends Schema.Schema.Type<typeof ProjectTracker> {}

/** A saved GitHub, GitLab or Jira Cloud connection for board tasks. The token is never returned. */
export const GitHostConnection = Schema.Struct({
  id: GitHostConnectionID,
  provider: IssueHost,
  name: Schema.String,
  url: Schema.String,
  /** The token's user: a username, or a Jira user's display name. */
  username: Schema.String,
  time: Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Task.GitHostConnection" })
export interface GitHostConnection extends Schema.Schema.Type<typeof GitHostConnection> {}

export const GitHostConnectionCreateInput = Schema.Struct({
  provider: IssueHost,
  name: Schema.String.check(Schema.isMinLength(1)),
  url: Schema.String.check(Schema.isMinLength(1)),
  email: Schema.String.pipe(optional).annotate({
    description: "The Atlassian account the token belongs to. Jira needs it; the others ignore it.",
  }),
  token: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Task.GitHostConnectionCreateInput" })
export interface GitHostConnectionCreateInput extends Schema.Schema.Type<typeof GitHostConnectionCreateInput> {}

export const GitHostConnectionUpdateInput = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  token: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
}).annotate({ identifier: "Task.GitHostConnectionUpdateInput" })
export interface GitHostConnectionUpdateInput extends Schema.Schema.Type<typeof GitHostConnectionUpdateInput> {}

/** An open issue of a project's repository or Jira project, as the import dialog lists it. */
export const Issue = Schema.Struct({
  number: NonNegativeInt,
  title: Schema.String,
  url: Schema.String,
  labels: Schema.Array(Schema.String),
  author: Schema.String.pipe(optional),
  /** Absent when the host does not count them in a list, as Jira. */
  comments: NonNegativeInt.pipe(optional),
  /** The task the issue was already imported to, if any. */
  taskID: ID.pipe(optional),
}).annotate({ identifier: "Task.Issue" })
export interface Issue extends Schema.Schema.Type<typeof Issue> {}

export const IssuePage = Schema.Struct({
  host: IssueHost,
  /** The repository's path on its host, such as `owner/repo`, or the Jira project's key. */
  project: Schema.String,
  issues: Schema.Array(Issue),
  /** The labels in use, to filter by. Only on the first page. */
  labels: Schema.Array(Schema.String),
  /** Whether another page follows. */
  more: Schema.Boolean,
}).annotate({ identifier: "Task.IssuePage" })
export interface IssuePage extends Schema.Schema.Type<typeof IssuePage> {}

export const IssueImportInput = Schema.Struct({
  project: RegisteredProjectID.pipe(optional).annotate({
    description: "The registered project the task is created in. Absent finds the one that has the repository.",
  }),
  directory: Schema.String.check(Schema.isMinLength(1)).annotate({
    description: "A directory inside the repository whose issue is imported.",
  }),
  tracker: Schema.Boolean.pipe(optional).annotate({
    description: "Import from the registered project's task provider instead of the repository.",
  }),
  number: NonNegativeInt,
}).annotate({ identifier: "Task.IssueImportInput" })
export interface IssueImportInput extends Schema.Schema.Type<typeof IssueImportInput> {}
