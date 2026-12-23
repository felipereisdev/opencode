export * as Task from "./task.js"

import fs from "fs/promises"
import { and, asc, count, eq, inArray, isNotNull, sql } from "drizzle-orm"
import {
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  FiberMap,
  Layer,
  Option,
  Result,
  Schema,
  Semaphore,
  Stream,
} from "effect"
import { HttpClient } from "effect/http"
import { ChildProcess } from "effect/process"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { AppProcess } from "@opencode/util/process"
import { Agent } from "@opencode/schema/agent"
import type { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import type { ProjectID } from "@opencode/schema/project-id"
import {
  Attachment,
  AttachmentID,
  AttachmentInput,
  Author,
  Autonomy,
  Comment,
  CommentID,
  CommentInput,
  CreateInput,
  GitHostConnection,
  GitHostConnectionCreateInput,
  GitHostConnectionID,
  GitHostConnectionUpdateInput,
  Host,
  ID,
  Info,
  Issue,
  IssueImportInput,
  IssuePage,
  Kind,
  Mode,
  pendingStages,
  ProjectRepository,
  ProjectSettings,
  ProjectSettingsInput,
  PullRequest,
  PullRequestChecks,
  PullRequestState,
  Run,
  Settings,
  SettingsInput,
  Source,
  Stage,
  STAGES,
  Stages,
  StartInput,
  Status,
  Subtask,
  UpdateInput,
  Usage,
} from "@opencode/schema/task"
import { BlobStore } from "./blob-store.js"
import { Credential } from "./credential.js"
import { Database } from "./database/database.js"
import { Flag } from "./flag.js"
import { GitHost } from "./git-host.js"
import { Job } from "./job.js"
import { KV } from "./kv.js"
import { LocationServiceMap } from "./location-service-map.js"
import { Project } from "./project.js"
import { AbsolutePath } from "./schema.js"
import { Session } from "./session.js"
import { SessionBackground } from "./session/background.js"
import { SessionSchema } from "./session/schema.js"
import { SessionStopTree } from "./session/stop-tree.js"
import { SessionTurn } from "./session/turn.js"
import type { IssueFile, IssueQuery } from "./git-host/issue.js"
import { TaskIssue } from "./task/issue.js"
import { Jev } from "./task/jev.js"
import { TaskOrchestration } from "./task/orchestration.js"
import * as Prompts from "./task/prompts.js"
import { TaskPrWatch } from "./task/pr-watch.js"
import type { PullRequestHost } from "./task/pull-request.js"
import {
  type Autopilot,
  type StoredPullRequest,
  TaskAttachmentTable,
  TaskCommentTable,
  TaskTable,
} from "./task/sql.js"
import { Wiki } from "./wiki.js"
import { WikiAgent } from "./wiki/agent.js"
import { Worktree } from "./worktree.js"

export {
  Attachment,
  AttachmentID,
  AttachmentInput,
  Author,
  Autonomy,
  Comment,
  CommentID,
  CommentInput,
  CreateInput,
  GitHostConnection,
  GitHostConnectionCreateInput,
  GitHostConnectionID,
  GitHostConnectionUpdateInput,
  Host,
  ID,
  Info,
  Issue,
  IssueImportInput,
  IssuePage,
  Kind,
  Mode,
  ProjectRepository,
  ProjectSettings,
  ProjectSettingsInput,
  PullRequest,
  PullRequestChecks,
  PullRequestState,
  Run,
  Settings,
  SettingsInput,
  Source,
  Stage,
  STAGES,
  Stages,
  StartInput,
  Status,
  Subtask,
  UpdateInput,
  Usage,
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Task.NotFoundError", { taskID: ID }) {
  override get message() {
    return `Task not found: ${this.taskID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Task.InvalidError", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** The project has no repository to import issues from: none was chosen, and its origin is on no saved host. */
export class RepositoryError extends Schema.TaggedError<RepositoryError>()("Task.RepositoryError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface ListInput {
  /** Only tasks in the project that owns this directory. */
  readonly directory?: string
}

export interface IssuesInput extends IssueQuery {
  /** A directory of the project whose origin remote holds the issues. */
  readonly directory: string
}

export interface Interface {
  readonly list: (input: ListInput) => Effect.Effect<ReadonlyArray<Info>, InvalidError>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  readonly create: (input: CreateInput) => Effect.Effect<Info, InvalidError>
  /** The open issues of the project's repository, each with the task it was imported to. */
  readonly issues: (input: IssuesInput) => Effect.Effect<IssuePage, InvalidError | RepositoryError>
  /**
   * Creates a task to do from an issue, with its comments, images and files. A file that cannot be read keeps its
   * link, and a comment on the task names it. An issue already imported returns its task.
   */
  readonly importIssue: (input: IssueImportInput) => Effect.Effect<Info, InvalidError | RepositoryError>
  readonly update: (id: ID, input: UpdateInput) => Effect.Effect<Info, NotFoundError | InvalidError>
  readonly remove: (id: ID) => Effect.Effect<void, NotFoundError | InvalidError>
  /**
   * Queues a task that has not started, or retries a failed one. `run` chooses orchestrated or direct on the first
   * start. Dependencies that have not started or failed are queued with it, so the whole chain runs.
   */
  readonly start: (id: ID, input?: StartInput) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Approves the plan, which queues the remaining stages, or the result, which publishes the pull request. */
  readonly approve: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Stops a running task's orchestrator Session and its subagents and marks it failed, so it can be retried. */
  readonly stop: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Has an agent rewrite the description as a functional description, in the background. */
  readonly describe: (id: ID) => Effect.Effect<Info, NotFoundError | InvalidError>
  readonly comments: (id: ID) => Effect.Effect<ReadonlyArray<Comment>, NotFoundError>
  readonly comment: (id: ID, input: CommentInput, by?: By) => Effect.Effect<Comment, NotFoundError>
  readonly editComment: (id: ID, commentID: CommentID, input: CommentInput) => Effect.Effect<Comment, NotFoundError>
  readonly removeComment: (id: ID, commentID: CommentID) => Effect.Effect<void, NotFoundError>
  readonly attachments: (id: ID) => Effect.Effect<ReadonlyArray<Attachment>, NotFoundError>
  readonly attach: (id: ID, input: AttachmentInput, by?: By) => Effect.Effect<Attachment, NotFoundError | InvalidError>
  readonly detach: (id: ID, attachmentID: AttachmentID) => Effect.Effect<void, NotFoundError>
  readonly settings: Effect.Effect<Settings>
  /** Saves board settings. A new Jev key is tested first and rejected if Jev refuses it. */
  readonly configure: (input: SettingsInput) => Effect.Effect<Settings, InvalidError>
  /** A project's own models, which override the board's role by role, and the repository of its issues. */
  readonly projectSettings: (projectID: ProjectID) => Effect.Effect<ProjectSettings, InvalidError>
  /** Saves a project's models and repository; null clears one. A repository the token cannot read is refused. */
  readonly configureProject: (
    projectID: ProjectID,
    input: ProjectSettingsInput,
  ) => Effect.Effect<ProjectSettings, InvalidError>
  /** Runs queued tasks until the server stops. */
  readonly run: Effect.Effect<void>
  /** Polls watched pull requests once, reacting to settled checks, trusted reviews, merges and closures. */
  readonly watchOnce: (options?: { readonly force?: boolean }) => Effect.Effect<void>
  readonly orchestration: Orchestration
}

/** What the orchestrator submits as the plan. */
export interface PlanSubmit {
  /** The plan's text, unless `plannerSessionID` names the planner whose last message is the plan. */
  readonly plan?: string
  readonly plannerSessionID?: SessionSchema.ID
  readonly mode: Mode
  readonly subtasks: ReadonlyArray<{ readonly id: string; readonly title: string }>
}

/**
 * The plan gate's answer: go on, wait for the person, or (Jev doubting it under autopilot) revise the plan once with the
 * planner and submit it again.
 */
export type PlanVerdict =
  | { readonly task: Info; readonly verdict: "approved" | "wait" }
  | { readonly task: Info; readonly verdict: "revise"; readonly detail: string }

/**
 * What a task's orchestrator Session does to its task, through its board tools. Each operation acts only on the
 * running task whose orchestrator Session `sessionID` is, and fails with the reason the orchestrator reads otherwise.
 */
export interface Orchestration {
  /** The task whose orchestrator Session this is, whatever its status. */
  readonly bySession: (sessionID: SessionSchema.ID) => Effect.Effect<Info | undefined>
  /** A role's model for the task: the task's, the project's, the board's, then the fallbacks. */
  readonly modelFor: (task: Info, role: Role) => Effect.Effect<Model.Ref | undefined>
  /** Stores the plan and runs the plan gate; not approved, the task waits for the person. */
  readonly submitPlan: (
    sessionID: SessionSchema.ID,
    input: PlanSubmit,
  ) => Effect.Effect<PlanVerdict, InvalidError>
  readonly updateSubtask: (
    sessionID: SessionSchema.ID,
    input: { readonly id: string; readonly state: TaskOrchestration.SubtaskState; readonly note?: string },
  ) => Effect.Effect<Info, InvalidError>
  /** Commits the worktree as the subtask, with its title as the subject. */
  readonly commitSubtask: (
    sessionID: SessionSchema.ID,
    id: string,
  ) => Effect.Effect<{ readonly task: Info; readonly commit?: string }, InvalidError>
  readonly stage: (
    sessionID: SessionSchema.ID,
    stage: TaskOrchestration.StageInput,
  ) => Effect.Effect<Info, InvalidError>
  /** Stores QA's report and runs the publish gate. */
  readonly finish: (
    sessionID: SessionSchema.ID,
    input: { readonly status: "ready" | "blocked"; readonly report: string },
  ) => Effect.Effect<
    { readonly task: Info; readonly publishing: boolean; readonly blocked: boolean; readonly draft: boolean },
    InvalidError
  >
  readonly fail: (sessionID: SessionSchema.ID, reason: string) => Effect.Effect<Info, InvalidError>
  /** Whether Jev is enabled: a key is saved and the board's autonomy is not "off". */
  readonly jevEnabled: Effect.Effect<boolean>
  /**
   * Asks Jev a board Session's single-choice question: the orchestrator's or a role's. Each call becomes a comment
   * by Jev on the task. Fails when Jev is disabled or the Session runs no task.
   */
  readonly ask: (sessionID: SessionSchema.ID, inquiry: Jev.Inquiry) => Effect.Effect<Jev.Answer, InvalidError>
  /** Records a role's subagent Session on the subtask it works on. */
  readonly recordChild: (sessionID: SessionSchema.ID, agent: string, childID: SessionSchema.ID) => Effect.Effect<void>
}

/** Who wrote a comment or added an attachment. Defaults to the person. */
export interface By {
  readonly author: Author
  readonly sessionID?: SessionSchema.ID
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Task") {}

/** Tasks that run at the same time. Each one holds a Session busy for minutes. */
const CONCURRENCY = 2
const POLL = "2 seconds"
const WATCH_TICK = "10 seconds"
/**
 * How long a task waits before each automatic retry after a failure nobody chose: a provider error or usage limit, a
 * role that broke off, a push that failed. After the last one it fails and waits for the person.
 */
const RETRY_DELAYS = [Duration.minutes(2), Duration.minutes(10), Duration.minutes(30)]
/** Times one run tells the orchestrator to go on when it ends a turn with the task still running. */
const NUDGES = 2
/** Plans Jev doubts that go back to the planner before autopilot lets the plan through anyway. */
const REVISIONS = 1

/** The largest file imported from an issue, and the most files per issue; the rest stay as links. */
const ISSUE_FILE_LIMIT = 25 * 1024 * 1024
const ISSUE_FILES = 40

const PLAN = Agent.ID.make("plan")
/** How long the orchestrator's Session must stay quiet between checks before the run reads the task. */
const SETTLE = "1 second"

type Row = typeof TaskTable.$inferSelect

type Counts = { readonly comments: number; readonly attachments: number }

type UsageRow = {
  readonly task_id: ID
  readonly cost: number
  readonly tokens_input: number
  readonly tokens_output: number
  readonly tokens_reasoning: number
  readonly tokens_cache_read: number
  readonly tokens_cache_write: number
}

const toPullRequest = (pr: StoredPullRequest | null): PullRequest | undefined => {
  if (!pr) return undefined
  return {
    url: pr.url,
    ...(pr.number !== undefined ? { number: pr.number } : {}),
    ...(pr.draft !== undefined ? { draft: pr.draft } : {}),
    ...(pr.host !== undefined ? { host: pr.host } : {}),
    ...(pr.state !== undefined ? { state: pr.state } : {}),
    ...(pr.checks !== undefined ? { checks: pr.checks } : {}),
    ...(pr.changesRequested !== undefined ? { changesRequested: pr.changesRequested } : {}),
    ...(pr.checkedAt !== undefined ? { checkedAt: DateTime.makeUnsafe(pr.checkedAt) } : {}),
    ...(pr.needsAttention !== undefined ? { needsAttention: pr.needsAttention } : {}),
  }
}

const mergePullRequest = (
  current: StoredPullRequest,
  update: TaskPrWatch.PullRequestPatch,
): StoredPullRequest => ({
  ...current,
  ...(update.state !== undefined ? { state: update.state } : {}),
  ...(update.draft !== undefined ? { draft: update.draft } : {}),
  ...(update.checks !== undefined ? { checks: update.checks } : {}),
  ...(update.changesRequested !== undefined ? { changesRequested: update.changesRequested } : {}),
  ...(update.checkedAt !== undefined ? { checkedAt: update.checkedAt } : {}),
  ...(update.needsAttention !== undefined ? { needsAttention: update.needsAttention } : {}),
})

const toInfo = (row: Row, counts: Counts = { comments: 0, attachments: 0 }, usage?: Usage): Info => ({
  id: row.id,
  projectID: row.project_id,
  directory: row.directory,
  title: row.title,
  description: row.description ?? undefined,
  kind: row.kind ?? undefined,
  model: row.model ?? undefined,
  status: row.status,
  stage: row.stage ?? undefined,
  stages: row.stages,
  position: row.position,
  sessionID: row.session_id ?? undefined,
  worktree: row.worktree ?? undefined,
  branch: row.branch ?? undefined,
  base: row.base ?? undefined,
  pullRequest: toPullRequest(row.pull_request),
  source: row.source ?? undefined,
  error: row.error ?? undefined,
  describe: row.describe ?? undefined,
  sizing: row.sizing ?? undefined,
  run: row.run ?? undefined,
  plan: row.plan ?? undefined,
  subtasks: row.subtasks ?? [],
  report: row.report ?? undefined,
  dependsOn: row.depends_on ?? [],
  comments: counts.comments,
  attachments: counts.attachments,
  usage,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const toComment = (row: typeof TaskCommentTable.$inferSelect): Comment => ({
  id: row.id,
  taskID: row.task_id,
  author: row.author,
  authorName: row.author_name ?? undefined,
  sessionID: row.session_id ?? undefined,
  body: row.body,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

const toAttachment = (row: typeof TaskAttachmentTable.$inferSelect): Attachment => ({
  id: row.id,
  taskID: row.task_id,
  blobID: row.blob_id,
  name: row.name,
  mime: row.mime,
  size: row.size,
  author: row.author,
  time: { created: DateTime.makeUnsafe(row.time_created) },
})

const SETTINGS_KEY = Jev.SETTINGS_KEY
const JEV = Jev.INTEGRATION
/** Attachments larger than this, together, stay out of the plan prompt; the agent still sees their names. */
const PROMPT_FILES_LIMIT = 15 * 1024 * 1024

const StoredSettings = Schema.Struct({
  /** Before models were set per stage: the one model every stage ran with. */
  model: Settings.fields.planModel,
  orchestratorModel: Settings.fields.orchestratorModel,
  planModel: Settings.fields.planModel,
  implementModel: Settings.fields.implementModel,
  reviewModel: Settings.fields.reviewModel,
  qaModel: Settings.fields.qaModel,
  describeModel: Settings.fields.describeModel,
  wikiModel: Settings.fields.wikiModel,
  autonomy: Autonomy,
  autoApprovePlan: Schema.Boolean,
  autoPublish: Schema.Boolean,
})
type StoredSettings = typeof StoredSettings.Type
const isStoredSettings = Schema.is(StoredSettings)
const defaultSettings: StoredSettings = { autonomy: "off", autoApprovePlan: false, autoPublish: false }

const projectKey = (projectID: ProjectID) => `board:project:${projectID}`
const repositoryKey = (projectID: ProjectID) => `board:project-repository:${projectID}`
const isProjectRepository = Schema.is(ProjectRepository)
const StoredProjectModels = Schema.Struct({
  orchestratorModel: Settings.fields.orchestratorModel,
  planModel: Settings.fields.planModel,
  implementModel: Settings.fields.implementModel,
  reviewModel: Settings.fields.reviewModel,
  qaModel: Settings.fields.qaModel,
  describeModel: Settings.fields.describeModel,
  wikiModel: Settings.fields.wikiModel,
})
const isStoredProjectModels = Schema.is(StoredProjectModels)

/** The model of each role: the orchestrator, the board's stages, the description writer and the wiki agent. */
export type RoleModels = typeof StoredProjectModels.Type

/** Each role's model is the project's override, else the board's. */
export const mergeModels = (board: RoleModels, project: RoleModels): RoleModels => ({
  orchestratorModel: project.orchestratorModel ?? board.orchestratorModel,
  planModel: project.planModel ?? board.planModel,
  implementModel: project.implementModel ?? board.implementModel,
  reviewModel: project.reviewModel ?? board.reviewModel,
  qaModel: project.qaModel ?? board.qaModel,
  describeModel: project.describeModel ?? board.describeModel,
  wikiModel: project.wikiModel ?? board.wikiModel,
})

/**
 * The model `stage` runs with: the task's own, else the stage's, else the nearest earlier stage's. Undefined only
 * when no stage up to this one names a model, so the Session still has the server's default.
 */
export const stageModel = (models: RoleModels, stage: Stage, task?: Model.Ref): Model.Ref | undefined => {
  if (task) return task
  const byStage = {
    plan: models.planModel,
    implement: models.implementModel,
    review: models.reviewModel,
    qa: models.qaModel,
  }
  const upTo = STAGES.slice(0, STAGES.indexOf(stage) + 1).reverse()
  return upTo.map((s) => byStage[s]).find((ref) => ref !== undefined)
}

/** The description writer's model: its own, else the plan's. */
export const describeModel = (models: RoleModels, task?: Model.Ref): Model.Ref | undefined =>
  models.describeModel ?? stageModel(models, "plan", task)

/** The wiki agent's model: its own, else the plan's. */
export const wikiModel = (models: RoleModels, task?: Model.Ref): Model.Ref | undefined =>
  models.wikiModel ?? stageModel(models, "plan", task)

/**
 * The orchestrator's model: its own, else the plan's (which the task's own model overrides). It never feeds the
 * stages' fallback, so a cheap coordinator does not make the roles cheap.
 */
export const orchestratorModel = (models: RoleModels, task?: Model.Ref): Model.Ref | undefined =>
  models.orchestratorModel ?? stageModel(models, "plan", task)

/** The roles of a task: the orchestrator, which runs the task's Session, and each stage's subagent. */
export type Role = "orchestrator" | Stage

/** A role's model; see `orchestratorModel` and `stageModel`. */
export const roleModel = (models: RoleModels, role: Role, task?: Model.Ref): Model.Ref | undefined =>
  role === "orchestrator" ? orchestratorModel(models, task) : stageModel(models, role, task)

/** The primary agent of a task's Session, and the subagent of each stage. */
export const ORCHESTRATOR = Agent.ID.make("board-orchestrator")
/** The primary agent of a task started in direct mode: it solves the task itself, with no stage pipeline. */
export const DIRECT = Agent.ID.make("board-direct")
export const ROLE_AGENTS = {
  plan: Agent.ID.make("board-planner"),
  implement: Agent.ID.make("board-implementer"),
  review: Agent.ID.make("board-reviewer"),
  qa: Agent.ID.make("board-qa"),
} as const satisfies Record<Stage, Agent.ID>

/** The stage a board role agent works on, if the agent is one. */
export const roleOf = (agent: string): Stage | undefined => STAGES.find((stage) => ROLE_AGENTS[stage] === agent)

const branchName = (task: Info) => {
  const slug = task.title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "")
  return `opencode/${slug || "task"}-${task.id.slice(-6).toLowerCase()}`
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const worktrees = yield* Worktree.Service
    const processes = yield* AppProcess.Service
    const gitHost = yield* GitHost.Service
    const kv = yield* KV.Service
    const credentials = yield* Credential.Service
    const blobs = yield* BlobStore.Service
    const http = yield* HttpClient.HttpClient
    const locations = yield* LocationServiceMap.Service
    const wiki = yield* Wiki.Service
    const runs = yield* FiberMap.make<ID>()
    const writing = yield* FiberMap.make<ID>()
    const recording = yield* FiberMap.make<ID>()
    const writes = yield* Semaphore.make(1)
    /** One import at a time, so an issue never becomes two tasks. */
    const importing = yield* Semaphore.make(1)
    const jobs = yield* Job.Service
    const { stopTree } = SessionStopTree.make(sessions, jobs)
    const turns = SessionTurn.make(sessions)
    const { outcome, lastText } = turns
    /** Why a failed task was started again, for the orchestrator's resume message. Lost on restart, which says so. */
    const reasons = new Map<ID, string>()
    /** When a task waiting for an automatic retry may run again. Lost on restart, which only retries it sooner. */
    const notBefore = new Map<ID, number>()

    const row = (id: ID) => db.select().from(TaskTable).where(eq(TaskTable.id, id)).get().pipe(Effect.orDie)

    const autopilotOf = (id: ID) => Effect.map(row(id), (found): Autopilot => found?.autopilot ?? {})

    /**
     * The tasks this one may wait for, without duplicates: tasks of the same project, never itself, and never one
     * that already waits for it, so no chain loops.
     */
    const dependencies = Effect.fn("Task.dependencies")(function* (
      projectID: ProjectID,
      dependsOn: ReadonlyArray<ID>,
      id?: ID,
    ) {
      const rows = yield* db
        .select({ id: TaskTable.id, depends_on: TaskTable.depends_on })
        .from(TaskTable)
        .where(eq(TaskTable.project_id, projectID))
        .all()
        .pipe(Effect.orDie)
      const checked = TaskOrchestration.dependencies(
        new Map(rows.map((entry) => [entry.id, entry.depends_on ?? []])),
        dependsOn,
        id,
      )
      if (Result.isFailure(checked)) return yield* new InvalidError({ reason: checked.failure })
      return checked.success
    })

    /** Comment and attachment counts per task, for the given tasks or all of them. */
    const counts = (ids?: ReadonlyArray<ID>) =>
      Effect.gen(function* () {
        const commentRows = yield* db
          .select({ id: TaskCommentTable.task_id, n: count() })
          .from(TaskCommentTable)
          .where(ids ? inArray(TaskCommentTable.task_id, [...ids]) : undefined)
          .groupBy(TaskCommentTable.task_id)
          .all()
          .pipe(Effect.orDie)
        const attachmentRows = yield* db
          .select({ id: TaskAttachmentTable.task_id, n: count() })
          .from(TaskAttachmentTable)
          .where(ids ? inArray(TaskAttachmentTable.task_id, [...ids]) : undefined)
          .groupBy(TaskAttachmentTable.task_id)
          .all()
          .pipe(Effect.orDie)
        const comments = new Map(commentRows.map((entry) => [entry.id, entry.n]))
        const attachments = new Map(attachmentRows.map((entry) => [entry.id, entry.n]))
        return (id: ID): Counts => ({ comments: comments.get(id) ?? 0, attachments: attachments.get(id) ?? 0 })
      })

    /** Aggregated cost and tokens per task across its surviving Sessions (own, side Sessions and subagent trees). */
    const usages = (filter: { readonly taskID?: ID; readonly projectID?: ProjectID } = {}) => {
      const where =
        filter.taskID !== undefined
          ? sql`WHERE id = ${filter.taskID}`
          : filter.projectID !== undefined
            ? sql`WHERE project_id = ${filter.projectID}`
            : sql.empty()
      return db
        .all<UsageRow>(
          sql`WITH RECURSIVE scope(id, session_id, wiki_session_id) AS (
            SELECT id, session_id, wiki_session_id
            FROM task
            ${where}
          ),
          seed(task_id, session_id) AS (
            SELECT id, session_id FROM scope WHERE nullif(session_id, '') IS NOT NULL
            UNION
            SELECT id, wiki_session_id FROM scope WHERE nullif(wiki_session_id, '') IS NOT NULL
            UNION
            SELECT scope.id, s.id
            FROM session_v2 s
            -- CASE short-circuits so json_extract never sees invalid JSON from an unrelated row.
            JOIN scope ON (CASE WHEN json_valid(s.metadata) THEN json_extract(s.metadata, '$.task') END) = scope.id
            WHERE s.metadata IS NOT NULL
          ),
          tree(task_id, session_id) AS (
            SELECT task_id, session_id FROM seed
            UNION
            SELECT tree.task_id, child.id
            FROM tree
            JOIN session_v2 child ON child.parent_id = tree.session_id
          )
          SELECT
            tree.task_id AS task_id,
            COALESCE(SUM(s.cost), 0) AS cost,
            COALESCE(SUM(s.tokens_input), 0) AS tokens_input,
            COALESCE(SUM(s.tokens_output), 0) AS tokens_output,
            COALESCE(SUM(s.tokens_reasoning), 0) AS tokens_reasoning,
            COALESCE(SUM(s.tokens_cache_read), 0) AS tokens_cache_read,
            COALESCE(SUM(s.tokens_cache_write), 0) AS tokens_cache_write
          FROM tree
          JOIN session_v2 s ON s.id = tree.session_id
          GROUP BY tree.task_id`,
        )
        .pipe(
          Effect.orDie,
          Effect.map(
            (rows) =>
              new Map<ID, Usage>(
                rows.map((entry) => [
                  entry.task_id,
                  {
                    cost: Money.USD.make(entry.cost),
                    tokens: {
                      input: entry.tokens_input,
                      output: entry.tokens_output,
                      reasoning: entry.tokens_reasoning,
                      cache: { read: entry.tokens_cache_read, write: entry.tokens_cache_write },
                    },
                  },
                ]),
              ),
          ),
        )
    }

    const get = Effect.fn("Task.get")(function* (id: ID) {
      const found = yield* row(id)
      if (!found) return yield* new NotFoundError({ taskID: id })
      const of = yield* counts([id])
      const spent = yield* usages({ taskID: id })
      return toInfo(found, of(id), spent.get(id))
    })

    /** Applies a change to the stored task. Writes are serialized so a run and an API call never interleave. */
    const patch = (id: ID, change: (task: Info) => Partial<Row> | undefined) =>
      writes.withPermit(
        Effect.gen(function* () {
          const task = yield* get(id)
          const values = change(task)
          if (!values) return task
          yield* db
            .update(TaskTable)
            .set({ ...values, time_updated: yield* Clock.currentTimeMillis })
            .where(eq(TaskTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return yield* get(id)
        }),
      )

    const exec = (cwd: string, command: string, args: ReadonlyArray<string>) =>
      processes.run(ChildProcess.make(command, args, { cwd, extendEnv: true, stdin: "ignore" })).pipe(
        Effect.mapError((error) => new InvalidError({ reason: `${command} failed to start: ${error.message}` })),
        Effect.flatMap((result) => {
          const out = result.stdout.toString("utf8").trim()
          if (result.exitCode === 0) return Effect.succeed(out)
          const err = result.stderr.toString("utf8").trim() || out
          return Effect.fail(new InvalidError({ reason: `${command} ${args[0]} failed: ${err}` }))
        }),
      )

    const resolveProject = (directory: string) =>
      projects
        .resolve(AbsolutePath.make(directory))
        .pipe(Effect.mapError(() => new InvalidError({ reason: `Not a project directory: ${directory}` })))

    // Settings ---------------------------------------------------------------------------------------------

    const stored = kv.get(SETTINGS_KEY).pipe(
      Effect.map((value): StoredSettings => (isStoredSettings(value) ? value : defaultSettings)),
      // The one model saved before stages had their own is the plan's, and every later stage keeps it.
      Effect.map(({ model, ...rest }) => ({ ...rest, planModel: rest.planModel ?? model })),
    )
    const jevKey = credentials.list(JEV).pipe(
      Effect.map((list) => list.find((entry) => entry.value.type === "key")),
      Effect.map((entry) => (entry?.value.type === "key" ? entry.value.key : undefined)),
    )
    /** Jev's key while Jev is enabled; see `Jev.enabledKey`. Every Jev decision checks it. */
    const jevEnabled = Jev.enabledKey(kv, credentials)
    const settings = Effect.gen(function* () {
      return { ...(yield* stored), jevKey: (yield* jevKey) !== undefined } satisfies Settings
    })

    const configure = Effect.fn("Task.configure")(function* (input: SettingsInput) {
      if (typeof input.jevKey === "string") {
        const key = input.jevKey.trim()
        if (!key) return yield* new InvalidError({ reason: "The Jev key is empty" })
        yield* Jev.test(key).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.mapError((error) => new InvalidError({ reason: error.message })),
        )
        for (const entry of yield* credentials.list(JEV)) yield* credentials.remove(entry.id)
        yield* credentials.create({ integrationID: JEV, label: "Jev", value: { type: "key", key } })
      }
      if (input.jevKey === null) for (const entry of yield* credentials.list(JEV)) yield* credentials.remove(entry.id)
      const current = yield* stored
      const next: StoredSettings = {
        orchestratorModel:
          input.orchestratorModel === null ? undefined : (input.orchestratorModel ?? current.orchestratorModel),
        planModel: input.planModel === null ? undefined : (input.planModel ?? current.planModel),
        implementModel: input.implementModel === null ? undefined : (input.implementModel ?? current.implementModel),
        reviewModel: input.reviewModel === null ? undefined : (input.reviewModel ?? current.reviewModel),
        qaModel: input.qaModel === null ? undefined : (input.qaModel ?? current.qaModel),
        describeModel: input.describeModel === null ? undefined : (input.describeModel ?? current.describeModel),
        wikiModel: input.wikiModel === null ? undefined : (input.wikiModel ?? current.wikiModel),
        autonomy: input.autonomy ?? current.autonomy,
        autoApprovePlan: input.autoApprovePlan ?? current.autoApprovePlan,
        autoPublish: input.autoPublish ?? current.autoPublish,
      }
      yield* kv.set(SETTINGS_KEY, next)
      return yield* settings
    })

    const projectModels = (projectID: ProjectID) =>
      kv.get(projectKey(projectID)).pipe(Effect.map((value): RoleModels => (isStoredProjectModels(value) ? value : {})))

    /** Every role's model for a project's tasks, before the stage fallback. */
    const modelsFor = (projectID: ProjectID) =>
      Effect.gen(function* () {
        return mergeModels(yield* stored, yield* projectModels(projectID))
      })

    const knownProject = Effect.fn("Task.knownProject")(function* (projectID: ProjectID) {
      const found = (yield* projects.list({ archived: true })).find((project) => project.id === projectID)
      if (!found) return yield* new InvalidError({ reason: `Project not found: ${projectID}` })
      return found
    })

    /** The repository chosen for a project's issues, if any. */
    const chosenRepository = (projectID: ProjectID) =>
      kv.get(repositoryKey(projectID)).pipe(Effect.map((value) => (isProjectRepository(value) ? value : undefined)))

    const repositories = (projectID: ProjectID, directory: string) =>
      Effect.gen(function* () {
        const repository = yield* chosenRepository(projectID)
        const detected = yield* gitHost.resolve(directory).pipe(
          Effect.map((target) => ({ connectionID: target.connectionID, project: target.projectPath })),
          Effect.orElseSucceed(() => undefined),
        )
        return { repository, detected }
      })

    const projectSettings = Effect.fn("Task.projectSettings")(function* (projectID: ProjectID) {
      const project = yield* knownProject(projectID)
      return {
        projectID,
        ...(yield* projectModels(projectID)),
        ...(yield* repositories(projectID, project.canonical)),
      } satisfies ProjectSettings
    })

    const configureProject = Effect.fn("Task.configureProject")(function* (
      projectID: ProjectID,
      input: ProjectSettingsInput,
    ) {
      const project = yield* knownProject(projectID)
      if (input.repository) {
        const target = yield* gitHost.target(input.repository.connectionID, input.repository.project).pipe(
          Effect.tap((target) => gitHost.issues(target, {})),
          Effect.mapError((error) => new InvalidError({ reason: error.message })),
        )
        yield* kv.set(repositoryKey(projectID), {
          connectionID: target.connectionID,
          project: target.projectPath,
        } satisfies ProjectRepository)
      }
      if (input.repository === null) yield* kv.remove(repositoryKey(projectID))
      const current = yield* projectModels(projectID)
      const next: RoleModels = {
        orchestratorModel:
          input.orchestratorModel === null ? undefined : (input.orchestratorModel ?? current.orchestratorModel),
        planModel: input.planModel === null ? undefined : (input.planModel ?? current.planModel),
        implementModel: input.implementModel === null ? undefined : (input.implementModel ?? current.implementModel),
        reviewModel: input.reviewModel === null ? undefined : (input.reviewModel ?? current.reviewModel),
        qaModel: input.qaModel === null ? undefined : (input.qaModel ?? current.qaModel),
        describeModel: input.describeModel === null ? undefined : (input.describeModel ?? current.describeModel),
        wikiModel: input.wikiModel === null ? undefined : (input.wikiModel ?? current.wikiModel),
      }
      yield* kv.set(projectKey(projectID), next)
      return { projectID, ...next, ...(yield* repositories(projectID, project.canonical)) } satisfies ProjectSettings
    })

    // Comments and attachments -----------------------------------------------------------------------------

    const listComments = Effect.fn("Task.comments")(function* (id: ID) {
      yield* get(id)
      const rows = yield* db
        .select()
        .from(TaskCommentTable)
        .where(eq(TaskCommentTable.task_id, id))
        .orderBy(asc(TaskCommentTable.time_created))
        .all()
        .pipe(Effect.orDie)
      return rows.map(toComment)
    })

    const comment = Effect.fn("Task.comment")(function* (id: ID, input: CommentInput, by: By = { author: "user" }) {
      yield* get(id)
      const commentID = CommentID.create()
      yield* db
        .insert(TaskCommentTable)
        .values({
          id: commentID,
          task_id: id,
          author: by.author,
          session_id: by.sessionID ?? null,
          body: input.body.trim(),
        })
        .run()
        .pipe(Effect.orDie)
      const found = yield* db
        .select()
        .from(TaskCommentTable)
        .where(eq(TaskCommentTable.id, commentID))
        .get()
        .pipe(Effect.orDie)
      return toComment(found!)
    })

    const ownComment = (id: ID, commentID: CommentID) =>
      Effect.gen(function* () {
        const found = yield* db
          .select()
          .from(TaskCommentTable)
          .where(eq(TaskCommentTable.id, commentID))
          .get()
          .pipe(Effect.orDie)
        if (!found || found.task_id !== id) return yield* new NotFoundError({ taskID: id })
        return found
      })

    const listAttachments = Effect.fn("Task.attachments")(function* (id: ID) {
      yield* get(id)
      const rows = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.task_id, id))
        .orderBy(asc(TaskAttachmentTable.time_created))
        .all()
        .pipe(Effect.orDie)
      return rows.map(toAttachment)
    })

    const attach = Effect.fn("Task.attach")(function* (id: ID, input: AttachmentInput, by: By = { author: "user" }) {
      yield* get(id)
      const blob = yield* blobs
        .get(input.blobID)
        .pipe(Effect.mapError(() => new InvalidError({ reason: `Blob not found: ${input.blobID}` })))
      const attachmentID = AttachmentID.create()
      yield* db
        .insert(TaskAttachmentTable)
        .values({
          id: attachmentID,
          task_id: id,
          blob_id: blob.id,
          name: input.name?.trim() || blob.name || blob.id,
          mime: input.mime?.trim() || blob.mime,
          size: Math.max(0, Math.round(blob.bytes)),
          author: by.author,
        })
        .run()
        .pipe(Effect.orDie)
      const found = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.id, attachmentID))
        .get()
        .pipe(Effect.orDie)
      return toAttachment(found!)
    })

    const releaseBlob = (blobID: BlobStore.ID) => blobs.remove(blobID).pipe(Effect.ignore)

    const detach = Effect.fn("Task.detach")(function* (id: ID, attachmentID: AttachmentID) {
      const found = yield* db
        .select()
        .from(TaskAttachmentTable)
        .where(eq(TaskAttachmentTable.id, attachmentID))
        .get()
        .pipe(Effect.orDie)
      if (!found || found.task_id !== id) return yield* new NotFoundError({ taskID: id })
      yield* db.delete(TaskAttachmentTable).where(eq(TaskAttachmentTable.id, attachmentID)).run().pipe(Effect.orDie)
      yield* releaseBlob(found.blob_id)
    })

    /** The task with its comments and attachments, as prompts read it. */
    const context = (task: Info) =>
      Effect.gen(function* () {
        return {
          task,
          comments: yield* listComments(task.id).pipe(Effect.orElseSucceed((): Comment[] => [])),
          attachments: yield* listAttachments(task.id).pipe(Effect.orElseSucceed((): Attachment[] => [])),
        } satisfies Prompts.Context
      })

    /** Attachments as data URLs for a prompt, while they fit. */
    const promptFiles = (attachments: ReadonlyArray<Attachment>) =>
      Effect.gen(function* () {
        const files: Array<{ uri: string; name: string }> = []
        let total = 0
        for (const file of attachments) {
          if (total + file.size > PROMPT_FILES_LIMIT) continue
          const bytes = yield* blobs.content(file.blobID).pipe(Effect.flatMap(Stream.mkUint8Array), Effect.option)
          if (bytes._tag === "None") continue
          total += file.size
          files.push({
            uri: `data:${file.mime};base64,${Buffer.from(bytes.value).toString("base64")}`,
            name: file.name,
          })
        }
        return files
      })

    /** The model a role runs with, from the task, its project's models and the board's (see `roleModel`). */
    const modelFor = (task: Info, role: Role = "plan") =>
      Effect.map(modelsFor(task.projectID), (models) => roleModel(models, role, task.model))

    // Running ----------------------------------------------------------------------------------------------

    /** The model a direct run uses: the task's own, else the implement stage's. */
    const directModel = (task: Info) =>
      Effect.map(modelsFor(task.projectID), (models) => stageModel(models, "implement", task.model))

    /** Whether a dependency's pull request was merged, so its work is on the base branch. Unknown counts as open. */
    const merged = (dep: Info) =>
      dep.pullRequest?.state === "merged" ? Effect.succeed(true) : gitHost.merged(dep)

    /**
     * Where the task's branch starts and which branch its pull request targets. Without dependencies, the project
     * checkout's HEAD and branch. With dependencies whose pull requests are still open, the first one's branch, with
     * the others merged in, so the pull request stacks on theirs. With every dependency merged, the base branch as
     * the remote has it, which holds their work even when the checkout was not pulled.
     */
    const startPoint = Effect.fn("Task.startPoint")(function* (task: Info, base: string) {
      const deps = (yield* Effect.forEach(task.dependsOn, (dep) => get(dep).pipe(Effect.option))).flatMap((dep) =>
        Option.isSome(dep) && dep.value.branch ? [dep.value] : [],
      )
      const open = yield* Effect.filter(deps, (dep) => Effect.map(merged(dep), (done) => !done))
      const [first, ...rest] = open
      if (first?.branch) return { from: first.branch, base: first.branch, merge: rest.flatMap((dep) => dep.branch ?? []) }
      if (deps.length === 0 || base === "HEAD") return { base, merge: [] }
      const fetched = yield* exec(task.directory, "git", ["fetch", "origin", base]).pipe(Effect.option)
      return { from: Option.isSome(fetched) ? `origin/${base}` : undefined, base, merge: [] }
    })

    /** Creates the task's worktree on a new branch and its Session there, once. */
    const workspace = Effect.fn("Task.workspace")(function* (
      task: Info,
      agent: Agent.ID,
      model: Model.Ref | undefined,
    ) {
      if (task.sessionID && task.worktree) return task
      const start = yield* startPoint(task, yield* exec(task.directory, "git", ["rev-parse", "--abbrev-ref", "HEAD"]))
      const base = start.base
      const branch = branchName(task)
      const created = yield* worktrees
        .create({ projectID: task.projectID, from: AbsolutePath.make(task.directory), name: branch.split("/")[1] })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Worktree: ${error.message}` })))
      yield* exec(created.directory, "git", ["switch", "-c", branch, ...(start.from ? [start.from] : [])])
      // A conflict between two dependencies is left out rather than stopping the task: the plan sees what is missing.
      for (const other of start.merge)
        yield* exec(created.directory, "git", ["merge", "--no-edit", other]).pipe(
          Effect.catchTag("Task.InvalidError", () =>
            exec(created.directory, "git", ["merge", "--abort"]).pipe(
              Effect.ignore,
              Effect.andThen(
                agentNote(task.id, `The branch ${other} conflicts with ${start.from}, so this task starts without it.`),
              ),
            ),
          ),
        )
      if (start.from)
        yield* agentNote(
          task.id,
          start.from === `origin/${base}`
            ? `Every task this one depends on was merged: it starts from ${start.from}.`
            : `This task starts from ${start.from}, the branch of a task it depends on; its pull request targets that branch until it merges.`,
        )
      const session = yield* sessions
        .create({
          title: task.title,
          agent,
          model,
          metadata: { task: task.id },
          location: { directory: AbsolutePath.make(created.directory) },
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
      return yield* patch(task.id, () => ({
        session_id: session.id,
        worktree: created.directory,
        branch,
        base: base === "HEAD" ? undefined : base,
      })).pipe(Effect.orDie)
    })

    const turn = (sessionID: SessionSchema.ID, label: string, input: SessionTurn.Input) =>
      turns.run(sessionID, label, input).pipe(Effect.mapError((error) => new InvalidError({ reason: error.reason })))

    const lookup = {
      get: (sessionID: SessionSchema.ID) =>
        sessions.get(sessionID).pipe(Effect.option, Effect.map(Option.getOrUndefined)),
    }

    /**
     * Whether the orchestrator still has work coming: a turn running, a message queued, or a subagent under it that is
     * working or whose report will start another turn.
     */
    const busy = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const active = yield* sessions.active
        if (active.has(sessionID)) return true
        if ((yield* sessions.inbox(sessionID).pipe(Effect.orElseSucceed(() => []))).length > 0) return true
        const running = yield* SessionBackground.outstanding(jobs, lookup, sessionID, active)
        return running.some((item) => item.kind === "subagent")
      })

    /**
     * Waits until the orchestrator's Session is done for now. Its turn ends each time it delegates to a subagent, and
     * the subagent's report starts the next one, so idle alone is not done: it must be idle with nothing coming, twice
     * in a row, so a report on its way between the two is not missed.
     */
    const settle = Effect.fn("Task.settle")(function* (sessionID: SessionSchema.ID) {
      let quiet = 0
      while (quiet < 2) {
        yield* sessions.wait(sessionID).pipe(Effect.orDie)
        quiet = (yield* busy(sessionID)) ? 0 : quiet + 1
        yield* Effect.sleep(SETTLE)
      }
    })

    const agentNote = (id: ID, body: string, sessionID?: SessionSchema.ID) =>
      comment(id, { body }, { author: "agent", sessionID }).pipe(Effect.ignore)

    /** Jev sizes the task when a key is set; otherwise, or when Jev cannot tell, the planner decides. */
    const size = (task: Info) =>
      Effect.gen(function* () {
        if (task.sizing?.by === "jev") return task.sizing
        const key = yield* jevEnabled
        if (!key) return undefined
        const ctx = yield* context(task)
        const judged = yield* Jev.judgeSize(key, {
          task,
          comments: ctx.comments.map((entry) => entry.body),
          attachments: ctx.attachments.length,
        }).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.catchTag("Task.JevError", (error) => Effect.succeed({ mode: undefined, detail: error.message })),
        )
        if (!judged.mode) return undefined
        return { mode: judged.mode, by: "jev" as const, detail: judged.detail }
      })

    /** The task failed: its running stage and subtask in progress fail with it. */
    const fail = (id: ID, reason: string) =>
      patch(id, (task) => ({ status: "failed", error: reason, ...TaskOrchestration.failed(task) })).pipe(Effect.ignore)

    const jevNote = (id: ID, body: string) => comment(id, { body }, { author: "jev" }).pipe(Effect.ignore)

    /** What changed on the task's branch since its base, committed or not, for Jev. */
    const diffSummary = (worktree: string, base?: string) =>
      Effect.gen(function* () {
        const numstat = yield* exec(worktree, "git", ["-c", "core.quotepath=off", "diff", "--numstat", base ?? "HEAD"])
        const untracked = yield* exec(worktree, "git", ["ls-files", "--others", "--exclude-standard"])
        const changed = numstat
          .split("\n")
          .filter(Boolean)
          .map((line) => line.split("\t"))
        const added = untracked.split("\n").filter(Boolean)
        return {
          files: changed.length + added.length,
          additions: changed.reduce((sum, [a]) => sum + (Number(a) || 0), 0),
          deletions: changed.reduce((sum, [, d]) => sum + (Number(d) || 0), 0),
          paths: [...changed.map((parts) => parts[2] ?? ""), ...added],
        }
      }).pipe(Effect.orElseSucceed(() => ({ files: 0, additions: 0, deletions: 0, paths: [] as string[] })))

    /**
     * Whether a gate opens without the person. Its switch off, it never does. On, it opens without Jev; with Jev on,
     * Jev judges first and doubts are kept as a comment, while routine approvals stay quiet. A doubt never leaves the
     * task waiting: a plan goes back to the planner (`revise`, up to `REVISIONS` times) and then through, and a pull
     * request opens as a draft. A pull request QA reported blocked opens as a draft without asking Jev.
     */
    const gate = Effect.fn("Task.gate")(function* (task: Info, kind: "plan" | "publish", blocked = false) {
      const current = yield* stored
      const auto = kind === "plan" ? current.autoApprovePlan : current.autoPublish
      const key = auto && !blocked ? yield* jevEnabled : undefined
      const level = current.autonomy === "off" ? "high" : current.autonomy
      const verdict = key
        ? yield* (
            kind === "plan"
              ? Jev.judgePlan(key, level, { task, plan: task.plan ?? "" })
              : Effect.flatMap(diffSummary(task.worktree ?? task.directory, task.base), (diff) =>
                  Jev.judgePublish(key, { task, qa: task.report ?? "", diff }),
                )
          ).pipe(
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.catchTag("Task.JevError", (error) =>
              Effect.succeed({ approve: false, detail: error.message } as const),
            ),
          )
        : undefined
      const revisions = (yield* autopilotOf(task.id)).revisions ?? 0
      const decided = TaskOrchestration.gate({
        kind,
        auto,
        blocked,
        jev: verdict?.approve,
        revisions,
        limit: REVISIONS,
      })
      if (blocked && decided === "draft")
        yield* agentNote(task.id, "QA reported a blocker, so the pull request opens as a draft.")
      else if (verdict && !verdict.approve && decided === "draft")
        yield* jevNote(task.id, `Jev doubted publishing (${verdict.detail}), so the pull request opens as a draft.`)
      else if (verdict && !verdict.approve && decided === "revise")
        yield* jevNote(task.id, `Jev doubted the plan (${verdict.detail}): it goes back to the planner once.`)
      else if (verdict && !verdict.approve && decided === "approve")
        yield* jevNote(task.id, `Jev still doubts the revised plan (${verdict.detail}); autopilot goes ahead with it.`)
      return { decided, detail: verdict?.detail ?? "" }
    })

    // Pull request watch -----------------------------------------------------------------------------------

    const prWatchEnabled = (task: Info) =>
      Flag.enabled("task_pr_watch").pipe(
        Effect.provide(locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(task.directory) }))),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not read the task_pr_watch flag", { taskID: task.id, cause }).pipe(Effect.as(false)),
        ),
      )

    const initialPullRequest = (task: Info, pr: PullRequest) =>
      Effect.gen(function* () {
        const base: StoredPullRequest = {
          url: pr.url,
          ...(pr.number !== undefined ? { number: pr.number } : {}),
          ...(pr.draft !== undefined ? { draft: pr.draft } : {}),
          ...(pr.host !== undefined ? { host: pr.host } : {}),
        }
        const enabled = yield* prWatchEnabled(task)
        const reader = enabled ? yield* gitHost.readerFor(pr.url) : undefined
        if (!reader) return { pull_request: base, pr_watch: null }
        const now = yield* Clock.currentTimeMillis
        return {
          pull_request: { ...base, state: "open" as const },
          pr_watch: TaskPrWatch.initial(now),
        }
      })

    const worktreeExists = (dir: string | undefined) =>
      dir
        ? Effect.tryPromise(() => fs.stat(dir)).pipe(
            Effect.map((stat) => stat.isDirectory()),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(false)

    const syncBranchForFix = (
      task: Info,
    ): Effect.Effect<{ readonly reason: "worktree_gone" | "diverged" | "fix_failed"; readonly detail: string } | undefined> =>
      Effect.gen(function* () {
        if (!task.worktree || !task.branch || !(yield* worktreeExists(task.worktree))) {
          return {
            reason: "worktree_gone" as const,
            detail: "Stopped fixing the pull request because the task's worktree is no longer on disk.",
          }
        }
        const inTree = yield* exec(task.worktree, "git", ["rev-parse", "--is-inside-work-tree"]).pipe(Effect.option)
        if (Option.isNone(inTree)) {
          return {
            reason: "worktree_gone" as const,
            detail: "Stopped fixing the pull request because the task's worktree is no longer a git worktree.",
          }
        }
        const currentBranch = yield* exec(task.worktree, "git", ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
          Effect.option,
        )
        if (Option.isNone(currentBranch) || currentBranch.value !== task.branch) {
          return {
            reason: "diverged" as const,
            detail: `Stopped fixing the pull request because the worktree is on \`${Option.getOrElse(currentBranch, () => "unknown")}\` instead of \`${task.branch}\`.`,
          }
        }
        const remote = yield* exec(task.worktree, "git", ["remote", "get-url", "origin"]).pipe(Effect.option)
        if (Option.isNone(remote)) return undefined
        const remoteRef = `refs/remotes/origin/${task.branch}`
        const fetched = yield* exec(task.worktree, "git", [
          "fetch",
          "origin",
          `+refs/heads/${task.branch}:${remoteRef}`,
        ]).pipe(Effect.result)
        if (Result.isFailure(fetched)) {
          return {
            reason: "fix_failed" as const,
            detail: `Could not fetch \`origin/${task.branch}\` before fixing the pull request: ${fetched.failure.message}`,
          }
        }
        const hasRemote = yield* exec(task.worktree, "git", ["rev-parse", "--verify", remoteRef]).pipe(Effect.option)
        if (Option.isNone(hasRemote)) return undefined
        const ff = yield* exec(task.worktree, "git", ["merge", "--ff-only", remoteRef]).pipe(Effect.option)
        if (Option.isNone(ff)) {
          return {
            reason: "diverged" as const,
            detail: `Stopped fixing the pull request because branch \`${task.branch}\` has diverged from \`origin/${task.branch}\` and cannot be fast-forwarded.`,
          }
        }
        return undefined
      })

    const failFix = Effect.fn("Task.failFix")(function* (
      id: ID,
      reason: Exclude<TaskPrWatch.StopReason, "max_rounds">,
      detail: string,
    ) {
      const now = yield* Clock.currentTimeMillis
      const actions = yield* writes.withPermit(
        Effect.gen(function* () {
          const found = yield* row(id)
          if (!found) return [] as ReadonlyArray<TaskPrWatch.Action>
          const task = toInfo(found, (yield* counts([id]))(id))
          const currentWatch = found.pr_watch
          const stepped =
            currentWatch?.phase === "fixing"
              ? TaskPrWatch.step(currentWatch, { type: "fix_failed", now, reason, detail })
              : {
                  state: currentWatch
                    ? currentWatch.phase === "settled"
                      ? currentWatch
                      : {
                          ...currentWatch,
                          phase: "stopped" as const,
                          reason,
                          attentionCommented: true,
                          errors: 0,
                          nextPollAt: now + TaskPrWatch.POLL_INTERVAL_MS,
                        }
                    : null,
                  actions: [
                    { type: "update_pr" as const, patch: { needsAttention: true } },
                    { type: "comment" as const, body: detail },
                  ],
                }
          let nextPr = found.pull_request
          for (const action of stepped.actions) {
            if (action.type === "update_pr" && nextPr) nextPr = mergePullRequest(nextPr, action.patch)
          }
          yield* db
            .update(TaskTable)
            .set({
              status: "done",
              error: null,
              ...TaskOrchestration.abortPrFix(task),
              pr_watch: stepped.state,
              pull_request: nextPr,
              time_updated: now,
            })
            .where(eq(TaskTable.id, id))
            .run()
            .pipe(Effect.orDie)
          return stepped.actions
        }),
      )
      for (const action of actions) {
        if (action.type === "comment") yield* agentNote(id, action.body)
      }
      return yield* get(id)
    })

    const fetchFailureLogs = (task: Info, trigger: TaskPrWatch.FixTrigger) =>
      Effect.gen(function* () {
        if (trigger.failedChecks.length === 0 || !task.pullRequest)
          return [] as ReadonlyArray<PullRequestHost.FailureLog>
        const reader = yield* gitHost.readerFor(task.pullRequest.url)
        if (!reader) return [] as ReadonlyArray<PullRequestHost.FailureLog>
        const checks: ReadonlyArray<PullRequestHost.CheckRun> = trigger.failedChecks.map((check) => ({
          id: check.id,
          name: check.name,
          state: "failing" as const,
          ...(check.url ? { url: check.url } : {}),
          ...(check.kind ? { kind: check.kind } : {}),
        }))
        return yield* reader
          .failureLogs(
            { url: task.pullRequest.url, directory: task.worktree ?? task.directory, base: task.base },
            checks,
          )
          .pipe(Effect.orElseSucceed((): ReadonlyArray<PullRequestHost.FailureLog> => []))
      })

    const prFixPromptInput = (task: Info, trigger: TaskPrWatch.FixTrigger) =>
      Effect.gen(function* () {
        const logs = yield* fetchFailureLogs(task, trigger)
        const logByName = new Map(logs.map((entry) => [entry.name, entry.log]))
        return {
          branch: task.branch,
          pullRequestUrl: task.pullRequest?.url,
          failedChecks: trigger.failedChecks.map((check) => ({
            name: check.name,
            log: logByName.get(check.name),
          })),
          reviews: trigger.reviews,
        } satisfies Prompts.PrFixInput
      })

    const markPrFixPrompted = (id: ID) =>
      writes.withPermit(
        Effect.gen(function* () {
          const found = yield* row(id)
          if (found?.pr_watch?.phase !== "fixing" || found.pr_watch.trigger.prompted) return
          yield* db
            .update(TaskTable)
            .set({
              pr_watch: {
                ...found.pr_watch,
                trigger: { ...found.pr_watch.trigger, prompted: true },
              },
              time_updated: yield* Clock.currentTimeMillis,
            })
            .where(eq(TaskTable.id, id))
            .run()
            .pipe(Effect.orDie)
        }),
      )

    /** Commits and pushes a PR fix to the existing branch without force-pushing or creating a new PR. */
    const publishPrFix = Effect.fn("Task.publishPrFix")(function* (id: ID) {
      const task = yield* patch(id, () => ({ status: "publishing" }))
      if (!task.worktree || !task.branch || !(yield* worktreeExists(task.worktree))) {
        yield* failFix(
          id,
          "worktree_gone",
          "Stopped fixing the pull request because the task's worktree is no longer on disk.",
        )
        return
      }
      const inTree = yield* exec(task.worktree, "git", ["rev-parse", "--is-inside-work-tree"]).pipe(Effect.option)
      if (Option.isNone(inTree)) {
        yield* failFix(
          id,
          "worktree_gone",
          "Stopped fixing the pull request because the task's worktree is no longer a git worktree.",
        )
        return
      }
      const currentBranch = yield* exec(task.worktree, "git", ["rev-parse", "--abbrev-ref", "HEAD"]).pipe(
        Effect.option,
      )
      if (Option.isNone(currentBranch) || currentBranch.value !== task.branch) {
        yield* failFix(
          id,
          "diverged",
          `Stopped fixing the pull request because the worktree is on \`${Option.getOrElse(currentBranch, () => "unknown")}\` instead of \`${task.branch}\`.`,
        )
        return
      }
      const committed = yield* Effect.gen(function* () {
        yield* exec(task.worktree!, "git", ["add", "-A"])
        const staged = yield* exec(task.worktree!, "git", ["status", "--porcelain"])
        if (staged) yield* exec(task.worktree!, "git", ["commit", "-m", `${task.title}: fix pull request feedback`])
      }).pipe(Effect.result)
      if (Result.isFailure(committed)) {
        yield* failFix(id, "fix_failed", `Could not commit pull request fix: ${committed.failure.message}`)
        return
      }
      const remote = yield* exec(task.worktree, "git", ["remote", "get-url", "origin"]).pipe(Effect.option)
      if (Option.isSome(remote)) {
        const remoteRef = `refs/remotes/origin/${task.branch}`
        const fetched = yield* exec(task.worktree, "git", [
          "fetch",
          "origin",
          `+refs/heads/${task.branch}:${remoteRef}`,
        ]).pipe(Effect.result)
        if (Result.isFailure(fetched)) {
          yield* failFix(
            id,
            "fix_failed",
            `Could not fetch origin/${task.branch} before pushing pull request fix: ${fetched.failure.message}`,
          )
          return
        }
        const hasRemote = yield* exec(task.worktree, "git", ["rev-parse", "--verify", remoteRef]).pipe(Effect.option)
        if (Option.isSome(hasRemote)) {
          const isAncestor = yield* exec(task.worktree, "git", ["merge-base", "--is-ancestor", remoteRef, "HEAD"]).pipe(
            Effect.option,
          )
          if (Option.isNone(isAncestor)) {
            const ff = yield* exec(task.worktree, "git", ["merge", "--ff-only", remoteRef]).pipe(Effect.option)
            if (Option.isNone(ff)) {
              yield* failFix(
                id,
                "diverged",
                `Stopped fixing the pull request because branch \`${task.branch}\` has diverged from \`origin/${task.branch}\` and cannot be fast-forwarded.`,
              )
              return
            }
          }
        }
        const pushed = yield* exec(task.worktree, "git", ["push", "origin", task.branch]).pipe(Effect.result)
        if (Result.isFailure(pushed)) {
          yield* failFix(id, "fix_failed", `Could not push pull request fix: ${pushed.failure.message}`)
          return
        }
      }
      const newHeadSha = yield* exec(task.worktree, "git", ["rev-parse", "HEAD"]).pipe(
        Effect.option,
        Effect.map(Option.getOrUndefined),
      )
      const now = yield* Clock.currentTimeMillis
      yield* writes.withPermit(
        Effect.gen(function* () {
          const found = yield* row(id)
          if (!found) return
          const currentWatch = found.pr_watch
          const stepped =
            currentWatch?.phase === "fixing"
              ? TaskPrWatch.step(currentWatch, { type: "fix_pushed", now, newHeadSha })
              : { state: currentWatch, actions: [] as ReadonlyArray<TaskPrWatch.Action> }
          let nextPr = found.pull_request
          for (const action of stepped.actions) {
            if (action.type === "update_pr" && nextPr) nextPr = mergePullRequest(nextPr, action.patch)
          }
          yield* db
            .update(TaskTable)
            .set({
              status: "done",
              stage: null,
              error: null,
              pr_watch: stepped.state,
              pull_request: nextPr,
              time_updated: now,
            })
            .where(eq(TaskTable.id, id))
            .run()
            .pipe(Effect.orDie)
        }),
      )
    })

    /**
     * Opens or resumes the task's orchestrator Session with the message its state calls for, waits until the Session
     * has nothing more coming, then follows the status its tools left: waiting for the person, publishing, failed, or
     * still running, which means the orchestrator stopped before finishing.
     */
    const advance = Effect.fn("Task.advance")(function* (id: ID) {
      const current = yield* get(id)
      const watch = (yield* row(id))?.pr_watch
      const fixing = watch?.phase === "fixing" ? watch : undefined
      if (fixing) {
        const aborted = yield* syncBranchForFix(current)
        if (aborted) {
          yield* failFix(id, aborted.reason, aborted.detail)
          return
        }
      }
      let task = yield* workspace(current, ORCHESTRATOR, yield* modelFor(current, "orchestrator"))
      const sessionID = task.sessionID
      if (!sessionID) return
      const reason = reasons.get(id)
      reasons.delete(id)
      const fresh =
        (yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orElseSucceed(() => []))).length === 0
      const prFixInitial = Boolean(fixing && !fixing.trigger.prompted)
      const opening = TaskOrchestration.opening(task, fresh, prFixInitial ? undefined : reason, prFixInitial)
      const sizing = !fixing && opening.kind === "kickoff" ? yield* size(task) : task.sizing
      task = yield* patch(id, (now) => {
        if (fixing) return { status: "running", error: null, ...TaskOrchestration.startPrFix(now) }
        const stage = now.stage ?? "plan"
        return {
          status: "running",
          error: null,
          stage,
          stages: { ...now.stages, [stage]: "running" },
          ...(sizing?.by === "jev" && now.sizing?.by !== "jev" ? { sizing } : {}),
        }
      })
      const ctx = yield* context(task)
      const builtOn =
        opening.kind === "kickoff"
          ? (yield* Effect.forEach(task.dependsOn, (dep) => get(dep).pipe(Effect.option))).flatMap((dep) =>
              Option.isSome(dep) ? [dep.value] : [],
            )
          : []
      const text =
        opening.kind === "pr_fix" && fixing
          ? Prompts.orchestratorPrFix(yield* prFixPromptInput(task, fixing.trigger))
          : fixing
            ? Prompts.prFixResume(
                opening.kind === "resume" ? opening.reason : "the pull request fix was queued again",
                task.base,
              )
            : opening.kind === "kickoff"
              ? Prompts.kickoff(ctx, sizing?.mode ?? "decide", builtOn)
              : opening.kind === "approved"
                ? Prompts.approved()
                : Prompts.resume(opening.kind === "resume" ? opening.reason : "the task was queued again", task.base)
      yield* sessions.switchAgent({ sessionID, agent: ORCHESTRATOR }).pipe(Effect.orDie)
      const model = yield* modelFor(task, "orchestrator")
      if (model) yield* sessions.switchModel({ sessionID, model }).pipe(Effect.orDie)
      const files = !fixing && opening.kind === "kickoff" ? yield* promptFiles(ctx.attachments) : []
      yield* sessions
        .prompt({
          sessionID,
          text,
          files: files.length ? files : undefined,
          metadata: { source: "task", task: { id, role: "orchestrator", opening: opening.kind } },
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Prompt: ${String(error)}` })))
      if (prFixInitial) yield* markPrFixPrompted(id)
      yield* settle(sessionID)
      // A turn that ends with the task unfinished is told to go on, a few times, before the run counts as failed.
      for (let nudges = 0; ; nudges++) {
        switch (TaskOrchestration.afterTurn((yield* get(id)).status)) {
          case "publish":
            return yield* publish(id)
          case "done":
            return
          case "stopped": {
            const ended = yield* outcome(sessionID)
            if (ended || nudges >= NUDGES)
              return yield* new InvalidError({
                reason: `The orchestrator stopped before finishing the task${ended ? ` (its Session ${ended})` : ""}`,
              })
            yield* sessions
              .prompt({
                sessionID,
                text: Prompts.nudge(task.base),
                metadata: { source: "task", task: { id, role: "orchestrator", opening: "nudge" } },
              })
              .pipe(Effect.mapError((error) => new InvalidError({ reason: `Prompt: ${String(error)}` })))
            yield* settle(sessionID)
          }
        }
      }
    })

    /** Commits the worktree, pushes the branch and opens the pull or merge request on its git host. */
    const publish: (id: ID) => Effect.Effect<void, NotFoundError | InvalidError | GitHost.UnconfiguredHostError> =
      Effect.fn("Task.publish")(function* (id: ID) {
        const existing = yield* get(id)
        if (existing.pullRequest) return yield* publishPrFix(id)
        const task = yield* patch(id, () => ({ status: "publishing" }))
        if (!task.worktree || !task.branch) return yield* new InvalidError({ reason: "The task has no worktree" })
        const split = task.subtasks.length > 0
        const draft = (yield* autopilotOf(id)).draft === true
        yield* exec(task.worktree, "git", ["add", "-A"])
        const staged = yield* exec(task.worktree, "git", ["status", "--porcelain"])
        // A split task's subtasks are committed already; what is left is what QA fixed.
        if (staged)
          yield* exec(task.worktree, "git", ["commit", "-m", split ? `${task.title}: fixes from QA` : task.title])
        // Without a remote there is nothing to push to: the branch is the result, and tasks that depend on it stack on it.
        const remote = yield* exec(task.worktree, "git", ["remote", "get-url", "origin"]).pipe(Effect.option)
        if (Option.isNone(remote)) {
          yield* patch(id, () => ({ status: "done", error: null, autopilot: null }))
          return yield* agentNote(
            id,
            `The project has no \`origin\` remote, so nothing was pushed: the work is on the branch \`${task.branch}\`.`,
          )
        }
        const target = yield* gitHost
          .resolve(task.worktree, remote.value)
          .pipe(Effect.catchTag("GitHost.Error", (error) => Effect.fail(new InvalidError({ reason: error.message }))))
        yield* exec(task.worktree, "git", ["push", "-u", "origin", task.branch])
        const body = [
          Prompts.withoutWiki(task.report ?? "") || task.title,
          split
            ? [
                "## Subtasks",
                ...task.subtasks.map(
                  (entry) => `- ${entry.id} · ${entry.title}${entry.commit ? ` (${entry.commit})` : ""}`,
                ),
              ].join("\n")
            : "",
          TaskIssue.closes(task.source, target) ?? "",
        ]
          .filter(Boolean)
          .join("\n\n")
        const pullRequest = yield* gitHost
          .publish(target, {
            directory: task.worktree,
            branch: task.branch,
            base: task.base,
            title: task.title,
            body,
            draft,
          })
          .pipe(Effect.catchTag("GitHost.Error", (error) => Effect.fail(new InvalidError({ reason: error.message }))))
        const published = yield* initialPullRequest(task, pullRequest)
        yield* patch(id, () => ({
          status: "done",
          error: null,
          autopilot: null,
          pull_request: published.pull_request,
          pr_watch: published.pr_watch,
        }))
      })

    /** Whether a task finished its work and only needs to publish its pull request. */
    const readyToPublish = (now: Info) =>
      now.stage === undefined && (now.stages.qa === "succeeded" || (now.run === "direct" && Boolean(now.report)))

    /**
     * Direct mode: one Session solves the task, with no plan, review or QA. When it finishes, the board asks to
     * publish, the same gate an orchestrated run reaches after QA.
     */
    const advanceDirect = Effect.fn("Task.advanceDirect")(function* (id: ID) {
      const current = yield* get(id)
      const watch = (yield* row(id))?.pr_watch
      const fixing = watch?.phase === "fixing" ? watch : undefined
      if (fixing) {
        const aborted = yield* syncBranchForFix(current)
        if (aborted) {
          yield* failFix(id, aborted.reason, aborted.detail)
          return
        }
      }
      const task = yield* workspace(current, DIRECT, yield* directModel(current))
      const sessionID = task.sessionID
      if (!sessionID) return
      const reason = reasons.get(id)
      reasons.delete(id)
      const fresh =
        (yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orElseSucceed(() => []))).length === 0
      const running = yield* patch(id, () => ({ status: "running", error: null, stage: null }))
      const ctx = yield* context(running)
      yield* sessions.switchAgent({ sessionID, agent: DIRECT }).pipe(Effect.orDie)
      const model = yield* directModel(running)
      if (model) yield* sessions.switchModel({ sessionID, model }).pipe(Effect.orDie)
      const prFixInitial = Boolean(fixing && !fixing.trigger.prompted)
      const files = !fixing && fresh ? yield* promptFiles(ctx.attachments) : []
      const text =
        prFixInitial && fixing
          ? Prompts.directPrFix(yield* prFixPromptInput(running, fixing.trigger))
          : fixing
            ? Prompts.prFixResume(reason ?? "the last run stopped", running.base)
            : fresh
              ? (yield* proactive(running))
                ? Prompts.reportingToWiki(Prompts.direct(ctx))
                : Prompts.direct(ctx)
              : Prompts.directResume(reason ?? "the last run stopped")
      yield* sessions
        .prompt({
          sessionID,
          text,
          files: files.length ? files : undefined,
          metadata: {
            source: "task",
            task: {
              id,
              role: "direct",
              opening: prFixInitial ? "pr_fix" : fixing ? "pr_fix_resume" : fresh ? "kickoff" : "resume",
            },
          },
        })
        .pipe(Effect.mapError((error) => new InvalidError({ reason: `Prompt: ${String(error)}` })))
      if (prFixInitial) yield* markPrFixPrompted(id)
      yield* settle(sessionID)
      const ended = yield* outcome(sessionID)
      if (ended) return yield* new InvalidError({ reason: `The direct run ${ended}` })
      if (fixing) return yield* publishPrFix(id)
      const report = yield* lastText(sessionID)
      const next = yield* patch(id, () => ({ report: report || null }))
      const verdict = (yield* gate(next, "publish", false)).decided
      const publishing = verdict !== "wait"
      const autopilot = yield* autopilotOf(id)
      yield* patch(id, () => ({
        status: publishing ? "publishing" : "awaiting_publish",
        autopilot: { ...autopilot, draft: verdict === "draft" },
      })).pipe(Effect.orDie)
    })

    /**
     * A run failed without anyone choosing it (a provider error or usage limit, a role that broke off, a push that
     * failed): the task goes back to the queue to resume after a delay, while its automatic retries last; then it
     * fails and waits for the person. The orchestrator's own `task_fail` and the person's stop never come here.
     */
    const retryOrFail = Effect.fn("Task.retryOrFail")(function* (id: ID, reason: string) {
      const autopilot = yield* autopilotOf(id)
      const retries = autopilot.retries ?? 0
      const delay = RETRY_DELAYS[retries]
      if (!delay) return yield* fail(id, `${reason} (after ${retries} automatic retries)`)
      reasons.set(id, reason)
      notBefore.set(id, (yield* Clock.currentTimeMillis) + Duration.toMillis(delay))
      yield* patch(id, (now) => ({
        status: readyToPublish(now) ? "publishing" : "queued",
        error: reason,
        autopilot: { ...autopilot, retries: retries + 1 },
      })).pipe(Effect.ignore)
      yield* agentNote(
        id,
        `${reason}. The board tries again in ${Duration.toMinutes(delay)} minutes (automatic retry ${retries + 1} of ${RETRY_DELAYS.length}).`,
      )
    })

    const drive = (id: ID, status: Status) =>
      Effect.gen(function* () {
        const initialRow = yield* row(id)
        const isPrFix = Boolean(initialRow?.pull_request)
        yield* (status === "publishing"
          ? publish(id)
          : Effect.flatMap(get(id), (task) => (task.run === "direct" ? advanceDirect(id) : advance(id)))
        ).pipe(
          Effect.catchTag("GitHost.UnconfiguredHostError", (error) => fail(id, error.message)),
          Effect.catchTag("Task.InvalidError", (error) =>
            Effect.gen(function* () {
              const found = yield* row(id)
              if (found?.pr_watch?.phase === "fixing" || found?.pull_request) {
                yield* failFix(id, "fix_failed", error.message).pipe(Effect.ignore)
                return
              }
              yield* retryOrFail(id, error.message)
            }),
          ),
        )
        if (isPrFix) return
        const task = yield* get(id)
        if (task.status === "done" || task.status === "failed") yield* record(task)
      }).pipe(Effect.catchTag("Task.NotFoundError", () => Effect.void))

    // Wiki -------------------------------------------------------------------------------------------------

    /** Whether the wiki agent runs after the project's tasks. Flags are per Location. */
    const proactive = (task: Info) =>
      Flag.enabled("wiki_proactive").pipe(
        Effect.provide(
          locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(task.worktree ?? task.directory) })),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("could not read the wiki flag", { taskID: task.id, cause }).pipe(Effect.as(false)),
        ),
      )

    /** Starts the wiki agent on a task that ended, in the background: it takes no run slot and never changes the task. */
    const record = (task: Info) =>
      Effect.gen(function* () {
        if (yield* proactive(task)) yield* FiberMap.run(recording, task.id, recordKnowledge(task.id))
      })

    /**
     * A read-only agent reads what the task revealed and proposes changes to the project's wiki; one comment tells the
     * outcome. `resumed` is the Session a restart cut short.
     */
    const recordKnowledge = (id: ID, resumed?: SessionSchema.ID) =>
      Effect.gen(function* () {
        const task = yield* get(id)
        // The task ended again while the agent still read its last end: only the newest one matters.
        const previous = resumed ? undefined : (yield* row(id))?.wiki_session_id
        if (previous) yield* stopTree(previous)
        const metadata = { source: "task", task: { id, purpose: "wiki" } }
        const run = yield* Effect.gen(function* () {
          if (resumed) return { sessionID: resumed, text: WikiAgent.RESUME }
          const session = yield* sessions
            .create({
              title: `Wiki: ${task.title}`,
              agent: WikiAgent.ID,
              model: wikiModel(yield* modelsFor(task.projectID), task.model),
              metadata: { task: id, purpose: "wiki" },
              location: { directory: AbsolutePath.make(task.worktree ?? task.directory) },
            })
            .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
          yield* patch(id, () => ({ wiki_session_id: session.id }))
          const text = WikiAgent.afterTask({
            context: yield* context(task),
            reports: yield* roleReports(task),
            pending: yield* wiki.proposals(task.projectID, "pending"),
            rejected: yield* wiki.proposals(task.projectID, "rejected"),
          })
          return { sessionID: session.id, text }
        }).pipe(Effect.result)
        if (Result.isFailure(run))
          return yield* agentNote(
            id,
            WikiAgent.note({ proposals: [], said: "", failed: `the wiki agent did not start (${run.failure.message})` }),
          )
        const { sessionID, text } = run.success
        const failed = yield* turn(sessionID, "the wiki agent", { text, metadata }).pipe(
          Effect.as(undefined),
          Effect.catchTag("Task.InvalidError", (error) => Effect.succeed(error.message)),
        )
        const proposals = yield* wiki.proposedBy(sessionID)
        yield* agentNote(id, WikiAgent.note({ proposals, said: yield* lastText(sessionID), failed }), sessionID)
        yield* patch(id, () => ({ wiki_session_id: null }))
      }).pipe(
        Effect.catchTag("Task.NotFoundError", () => Effect.void),
        Effect.catchCause((cause) => Effect.logWarning("the wiki agent failed", { taskID: id, cause })),
      )

    /** The last message of each role that worked on the task, oldest first, but those the task keeps itself. */
    const roleReports = (task: Info) =>
      Effect.gen(function* () {
        if (!task.sessionID) return []
        const children = yield* sessions.list({ parentID: task.sessionID, order: "asc", limit: 100 }).pipe(
          Effect.map((page) => page.data),
          Effect.orElseSucceed((): SessionSchema.Info[] => []),
        )
        return yield* Effect.forEach(
          children.filter((child) => {
            const role = child.agent && roleOf(child.agent)
            return role && !(role === "plan" && task.plan) && !(role === "qa" && task.report)
          }),
          (child) => Effect.map(lastText(child.id), (text) => ({ title: child.title ?? child.id, text })),
        )
      })

    // Orchestrator tools -----------------------------------------------------------------------------------

    /** The task whose orchestrator Session this is, if any. */
    const bySession = (sessionID: SessionSchema.ID) =>
      db
        .select({ id: TaskTable.id })
        .from(TaskTable)
        .where(eq(TaskTable.session_id, sessionID))
        .get()
        .pipe(
          Effect.orDie,
          Effect.flatMap((found) =>
            found ? get(found.id).pipe(Effect.orElseSucceed(() => undefined)) : Effect.succeed(undefined),
          ),
        )

    /** The running task this orchestrator Session drives: its tools act on nothing else. */
    const own = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const task = yield* bySession(sessionID)
        if (!task)
          return yield* new InvalidError({ reason: "Only a board task's orchestrator Session can use this tool." })
        if (task.status !== "running")
          return yield* new InvalidError({ reason: `The task is ${task.status}, not running: end your turn now.` })
        return task
      })

    /**
     * Applies what `decide` makes of the task as it is now, under the write lock, so a tool and a hook never
     * interleave. A refusal changes nothing and becomes the tool's error.
     */
    const apply = (id: ID, decide: (task: Info) => Result.Result<Partial<Row>, string>) =>
      writes
        .withPermit(
          Effect.gen(function* () {
            const task = yield* get(id)
            if (task.status !== "running")
              return yield* new InvalidError({ reason: `The task is ${task.status}, not running: end your turn now.` })
            const decided = decide(task)
            if (Result.isFailure(decided)) return yield* new InvalidError({ reason: decided.failure })
            yield* db
              .update(TaskTable)
              .set({ ...decided.success, time_updated: yield* Clock.currentTimeMillis })
              .where(eq(TaskTable.id, id))
              .run()
              .pipe(Effect.orDie)
            return yield* get(id)
          }),
        )
        .pipe(
          Effect.catchTag("Task.NotFoundError", (error) => Effect.fail(new InvalidError({ reason: error.message }))),
        )

    const submitPlan = Effect.fn("Task.submitPlan")(function* (sessionID: SessionSchema.ID, input: PlanSubmit) {
      const task = yield* own(sessionID)
      let plan = input.plan ?? ""
      if (input.plannerSessionID) {
        const planner = yield* sessions
          .get(input.plannerSessionID)
          .pipe(Effect.mapError(() => new InvalidError({ reason: `No Session ${input.plannerSessionID}` })))
        if (planner.parentID !== sessionID)
          return yield* new InvalidError({ reason: `${planner.id} is not a subagent of this Session.` })
        plan = yield* lastText(planner.id)
      }
      const submitted = { plan, mode: input.mode, subtasks: input.subtasks }
      // The plan is checked before the gate, so a revision is asked only of a plan the board would accept.
      const checked = TaskOrchestration.submitPlan(task, submitted)
      if (Result.isFailure(checked)) return yield* new InvalidError({ reason: checked.failure })
      const verdict = yield* gate({ ...task, plan: checked.success.plan }, "plan")
      if (verdict.decided === "revise") {
        const autopilot = yield* autopilotOf(task.id)
        yield* patch(task.id, () => ({ autopilot: { ...autopilot, revisions: (autopilot.revisions ?? 0) + 1 } })).pipe(
          Effect.orDie,
        )
        return { task, verdict: "revise" as const, detail: verdict.detail }
      }
      const next = yield* apply(task.id, (now) => TaskOrchestration.submitPlan(now, submitted))
      if (verdict.decided === "wait")
        return {
          task: yield* patch(task.id, () => ({ status: "awaiting_plan" })).pipe(Effect.orDie),
          verdict: "wait" as const,
        }
      return { task: next, verdict: "approved" as const }
    })

    const updateSubtask = Effect.fn("Task.updateSubtask")(function* (
      sessionID: SessionSchema.ID,
      input: { readonly id: string; readonly state: TaskOrchestration.SubtaskState; readonly note?: string },
    ) {
      const task = yield* own(sessionID)
      const next = yield* apply(task.id, (now) => TaskOrchestration.updateSubtask(now, input.id, input.state))
      const sub = next.subtasks.find((entry) => entry.id === input.id.trim().toUpperCase())
      const note = input.note?.trim()
      if (sub && note) yield* agentNote(task.id, `${sub.id} · ${sub.title}: ${note}`, sessionID)
      return next
    })

    const commitSubtask = Effect.fn("Task.commitSubtask")(function* (sessionID: SessionSchema.ID, id: string) {
      const task = yield* own(sessionID)
      const checked = TaskOrchestration.canCommit(task, id)
      if (Result.isFailure(checked)) return yield* new InvalidError({ reason: checked.failure })
      const sub = checked.success
      const worktree = task.worktree ?? task.directory
      const from = yield* exec(worktree, "git", ["rev-parse", "HEAD"])
      yield* exec(worktree, "git", ["add", "-A"])
      if (yield* exec(worktree, "git", ["status", "--porcelain"]))
        yield* exec(worktree, "git", ["commit", "-m", sub.title, "-m", `${sub.id} of ${task.title}`])
      const head = yield* exec(worktree, "git", ["rev-parse", "HEAD"])
      const commit = head === from ? undefined : yield* exec(worktree, "git", ["rev-parse", "--short", "HEAD"])
      const next = yield* apply(task.id, (now) =>
        Result.succeed(TaskOrchestration.afterCommit(now, sub.id, commit) as Partial<Row>),
      )
      return { task: next, commit }
    })

    const toStage = Effect.fn("Task.toStage")(function* (
      sessionID: SessionSchema.ID,
      stage: TaskOrchestration.StageInput,
    ) {
      const task = yield* own(sessionID)
      return yield* apply(task.id, (now) => TaskOrchestration.toStage(now, stage))
    })

    const finish = Effect.fn("Task.finish")(function* (
      sessionID: SessionSchema.ID,
      input: { readonly status: "ready" | "blocked"; readonly report: string },
    ) {
      const task = yield* own(sessionID)
      // The report's own status line counts too: a report that says BLOCKED never publishes on its own.
      const blocked = input.status === "blocked" || Prompts.verdict(input.report) === "blocked"
      const report = Prompts.withoutStatus(input.report)
      if (!report) return yield* new InvalidError({ reason: "The report is empty: pass QA's report unchanged." })
      if (task.pullRequest) {
        const ready = TaskOrchestration.canFinish(task)
        if (Result.isFailure(ready)) return yield* new InvalidError({ reason: ready.failure })
        if (blocked) {
          const updated = yield* failFix(
            task.id,
            "fix_failed",
            `QA reported a blocker while fixing the pull request:\n\n${report}`,
          ).pipe(Effect.mapError((error) => new InvalidError({ reason: error.message })))
          return { task: updated, publishing: false, blocked: true, draft: Boolean(task.pullRequest.draft) }
        }
        const final = yield* apply(task.id, (now) =>
          Result.succeed({ ...TaskOrchestration.afterFinish(now), status: "publishing" as const }),
        )
        return { task: final, publishing: true, blocked: false, draft: Boolean(task.pullRequest.draft) }
      }
      const next = yield* apply(task.id, (now) => {
        const ready = TaskOrchestration.canFinish(now)
        if (Result.isFailure(ready)) return Result.fail(ready.failure)
        return Result.succeed({ ...TaskOrchestration.afterFinish(now), report })
      })
      const verdict = (yield* gate(next, "publish", blocked)).decided
      const publishing = verdict !== "wait"
      const autopilot = yield* autopilotOf(task.id)
      const final = yield* patch(task.id, () => ({
        status: publishing ? "publishing" : "awaiting_publish",
        autopilot: { ...autopilot, draft: verdict === "draft" || blocked },
      })).pipe(Effect.orDie)
      return { task: final, publishing, blocked, draft: verdict === "draft" }
    })

    const giveUp = Effect.fn("Task.giveUp")(function* (sessionID: SessionSchema.ID, reason: string) {
      const task = yield* own(sessionID)
      const why = reason.trim() || "The orchestrator gave up"
      if (task.pullRequest) {
        return yield* failFix(task.id, "fix_failed", why).pipe(
          Effect.mapError((error) => new InvalidError({ reason: error.message })),
        )
      }
      return yield* apply(task.id, (now) =>
        Result.succeed({ status: "failed" as const, error: why, ...TaskOrchestration.failed(now) }),
      )
    })

    /** The task a board Session works on: its orchestrator's, or the one above a role's subagent Session. */
    const taskOf = (sessionID: SessionSchema.ID) =>
      Effect.gen(function* () {
        let current: SessionSchema.ID | undefined = sessionID
        for (let depth = 0; current && depth < 8; depth++) {
          const task = yield* bySession(current)
          if (task) return task
          current = (yield* lookup.get(current))?.parentID
        }
        return undefined
      })

    const askJev = Effect.fn("Task.askJev")(function* (sessionID: SessionSchema.ID, inquiry: Jev.Inquiry) {
      const task = yield* taskOf(sessionID)
      if (!task) return yield* new InvalidError({ reason: "Only a board task's Sessions can ask Jev." })
      const key = yield* jevEnabled
      const level = (yield* stored).autonomy
      if (!key || level === "off")
        return yield* new InvalidError({ reason: "Jev is disabled: ask the person with the question tool." })
      const role = (yield* lookup.get(sessionID))?.agent ?? "agent"
      const answer = yield* Jev.judgeInquiry(key, level, { ...inquiry, task, role }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.catchTag("Task.JevError", (error) =>
          Effect.succeed<Jev.Answer>({ answered: false, detail: error.message }),
        ),
      )
      yield* jevNote(
        task.id,
        [
          `**${role} asked:** ${inquiry.question}`,
          inquiry.options
            .map((option, index) => `${index + 1}. ${option.label}${option.recommended ? " (recommended)" : ""}`)
            .join("\n"),
          answer.answered
            ? `Jev answered **${answer.label}** (${Jev.percent(answer.confidence)} sure).`
            : `Jev was not sure (${answer.detail}), so the agent decides and records it as an assumption.`,
        ].join("\n\n"),
      )
      return answer
    })

    /** Keeps the subagent Session of a subtask's implementation or review on the subtask in progress. */
    const recordChild = (sessionID: SessionSchema.ID, agent: string, childID: SessionSchema.ID) =>
      Effect.gen(function* () {
        const role = roleOf(agent)
        if (role !== "implement" && role !== "review") return
        const task = yield* bySession(sessionID)
        if (!task) return
        const state = role === "implement" ? "implementing" : "reviewing"
        yield* patch(task.id, (now) => {
          const sub = now.subtasks.find((entry) => entry.state === state)
          if (!sub) return undefined
          const key = role === "implement" ? "sessionID" : "reviewSessionID"
          return { subtasks: now.subtasks.map((entry) => (entry.id === sub.id ? { ...entry, [key]: childID } : entry)) }
        })
      }).pipe(Effect.ignore)

    /**
     * Starts queued and publishing tasks while run slots are free, in board order. A queued task waits until every task
     * it depends on is done, and a task waiting for an automatic retry until its delay is over.
     */
    const tick = Effect.gen(function* () {
      const rows = yield* db
        .select({ id: TaskTable.id, status: TaskTable.status, depends_on: TaskTable.depends_on })
        .from(TaskTable)
        .where(inArray(TaskTable.status, ["queued", "publishing"]))
        .orderBy(asc(TaskTable.position), asc(TaskTable.time_updated))
        .all()
        .pipe(Effect.orDie)
      const deps = [...new Set(rows.flatMap((entry) => entry.depends_on ?? []))]
      // A dependency deleted since or already published with a pull request counts as done: it is no longer waited for.
      const states = new Map(
        deps.length === 0
          ? []
          : (yield* db
              .select({ id: TaskTable.id, status: TaskTable.status, pull_request: TaskTable.pull_request })
              .from(TaskTable)
              .where(inArray(TaskTable.id, deps))
              .all()
              .pipe(Effect.orDie)).map((entry) => [
              entry.id,
              entry.pull_request !== null ? ("done" as const) : entry.status,
            ]),
      )
      const now = yield* Clock.currentTimeMillis
      for (const { id, status, depends_on } of rows) {
        if (FiberMap.hasUnsafe(runs, id)) continue
        if ((yield* FiberMap.size(runs)) >= CONCURRENCY) return
        if ((notBefore.get(id) ?? 0) > now) continue
        if (status === "queued" && TaskOrchestration.waiting(depends_on ?? [], states)) continue
        notBefore.delete(id)
        yield* FiberMap.run(runs, id, drive(id, status), { onlyIfMissing: true })
      }
    })

    const wake = tick.pipe(Effect.ignore)

    const watchTask = Effect.fn("Task.watchTask")(function* (
      entry: Row,
      options?: { readonly force?: boolean },
    ) {
      const watch = entry.pr_watch
      const pr = entry.pull_request
      if (!watch || !pr) return
      if (entry.status !== "done") return
      if (watch.phase !== "watching" && watch.phase !== "stopped") return
      const now = yield* Clock.currentTimeMillis
      if (!options?.force && watch.nextPollAt > now) return
      const info = toInfo(entry)
      if (!(yield* prWatchEnabled(info))) return
      const reader = yield* gitHost.readerFor(pr.url)
      if (!reader) return
      const ref: PullRequestHost.Ref = { url: pr.url, directory: entry.directory, base: entry.base ?? undefined }
      const readResult = yield* reader.read(ref).pipe(Effect.result)
      const polledAt = yield* Clock.currentTimeMillis
      if (Result.isFailure(readResult)) {
        yield* writes.withPermit(
          Effect.gen(function* () {
            const fresh = yield* row(entry.id)
            if (!fresh || fresh.status !== "done" || !fresh.pr_watch || fresh.pr_watch.phase !== watch.phase) return
            const failed = TaskPrWatch.step(fresh.pr_watch, {
              type: "poll_failed",
              now: polledAt,
              error: readResult.failure.message,
            })
            yield* db
              .update(TaskTable)
              .set({ pr_watch: failed.state, time_updated: polledAt })
              .where(eq(TaskTable.id, entry.id))
              .run()
              .pipe(Effect.orDie)
          }),
        )
        return
      }
      const snapshot = readResult.success
      const baseBranch = snapshot.baseBranch ?? entry.base ?? undefined
      const hasFailing = snapshot.state === "open" && TaskPrWatch.summarizeChecks(snapshot.checks) === "failing"
      const baseFailingChecks =
        hasFailing && baseBranch
          ? yield* reader.baseFailingChecks(ref, baseBranch).pipe(Effect.orElseSucceed(() => new Set<string>()))
          : new Set<string>()
      const result = yield* writes.withPermit(
        Effect.gen(function* () {
          const fresh = yield* row(entry.id)
          if (!fresh || fresh.status !== "done" || !fresh.pr_watch || !fresh.pull_request) return undefined
          if (fresh.pr_watch.phase !== "watching" && fresh.pr_watch.phase !== "stopped") return undefined
          const stepped = TaskPrWatch.step(fresh.pr_watch, {
            type: "polled",
            now: polledAt,
            snapshot,
            baseFailingChecks,
          })
          let nextPr = fresh.pull_request
          let enqueued = false
          for (const action of stepped.actions) {
            if (action.type === "update_pr") nextPr = mergePullRequest(nextPr, action.patch)
            if (action.type === "enqueue_fix") enqueued = true
          }
          yield* db
            .update(TaskTable)
            .set({
              pr_watch: stepped.state,
              pull_request: nextPr,
              ...(enqueued ? { status: "queued" as const, error: null } : {}),
              time_updated: polledAt,
            })
            .where(eq(TaskTable.id, entry.id))
            .run()
            .pipe(Effect.orDie)
          return { actions: stepped.actions, enqueued }
        }),
      )
      if (!result) return
      for (const action of result.actions) {
        if (action.type === "comment") yield* agentNote(entry.id, action.body)
      }
      if (result.enqueued) yield* Effect.forkDetach(wake)
    })

    const watchOnce = Effect.fn("Task.watchOnce")(function* (options?: { readonly force?: boolean }) {
      const rows = yield* db
        .select()
        .from(TaskTable)
        .where(and(eq(TaskTable.status, "done"), isNotNull(TaskTable.pr_watch)))
        .orderBy(asc(TaskTable.time_updated))
        .all()
        .pipe(Effect.orDie)
      for (const entry of rows) {
        yield* watchTask(entry, options).pipe(
          Effect.catchCause((cause) => Effect.logWarning("pull request watch failed", { taskID: entry.id, cause })),
        )
      }
    })

    // Describing -------------------------------------------------------------------------------------------

    /** An agent reads the repository and rewrites the description; the person's notes are its input. */
    const writeDescription = (id: ID) =>
      Effect.gen(function* () {
        const task = yield* get(id)
        const models = yield* modelsFor(task.projectID)
        const ctx = yield* context(task)
        const session = yield* sessions
          .create({
            title: `Description: ${task.title}`,
            agent: PLAN,
            model: describeModel(models, task.model),
            metadata: { task: task.id, purpose: "describe" },
            location: { directory: AbsolutePath.make(task.directory) },
          })
          .pipe(Effect.mapError((error) => new InvalidError({ reason: `Session: ${error.message}` })))
        yield* turn(session.id, "Writing the description", {
          text: Prompts.describe(ctx),
          files: yield* promptFiles(ctx.attachments),
          metadata: { source: "task", task: { id: task.id, purpose: "describe" } },
        })
        const text = yield* lastText(session.id)
        if (!text) return yield* new InvalidError({ reason: "The agent wrote no description" })
        yield* patch(id, () => ({ description: text, describe: null }))
      }).pipe(
        Effect.catchTag("Task.InvalidError", (error) =>
          patch(id, () => ({ describe: { state: "failed" as const, error: error.message } })).pipe(Effect.ignore),
        ),
        Effect.catchTag("Task.NotFoundError", () => Effect.void),
      )

    const describe = Effect.fn("Task.describe")(function* (id: ID) {
      const task = yield* get(id)
      if (task.describe?.state === "running") return task
      if (task.status === "running" || task.status === "publishing")
        return yield* new InvalidError({ reason: "Wait for the running stage before rewriting the description" })
      const next = yield* patch(id, () => ({ describe: { state: "running" as const } }))
      yield* FiberMap.run(writing, id, writeDescription(id))
      return next
    })

    const run = Effect.gen(function* () {
      // A task cut short by a restart resumes: its orchestrator reads where the task is, and uncommitted changes belong to
      // the step in progress.
      const interrupted = yield* db
        .select({ id: TaskTable.id })
        .from(TaskTable)
        .where(eq(TaskTable.status, "running"))
        .all()
        .pipe(Effect.orDie)
      for (const entry of interrupted) {
        reasons.set(entry.id, "the server restarted while the task was running")
        yield* patch(entry.id, () => ({ status: "queued", error: null })).pipe(Effect.ignore)
      }
      const describing = yield* db
        .select({ id: TaskTable.id, describe: TaskTable.describe })
        .from(TaskTable)
        .all()
        .pipe(Effect.orDie)
      for (const entry of describing)
        if (entry.describe?.state === "running")
          yield* patch(entry.id, () => ({
            describe: { state: "failed" as const, error: "The server stopped while writing the description" },
          })).pipe(Effect.ignore)
      const reading = yield* db
        .select({ id: TaskTable.id, session: TaskTable.wiki_session_id })
        .from(TaskTable)
        .where(isNotNull(TaskTable.wiki_session_id))
        .all()
        .pipe(Effect.orDie)
      for (const entry of reading)
        if (entry.session) yield* FiberMap.run(recording, entry.id, recordKnowledge(entry.id, entry.session))
      const watchLoop = Effect.forever(watchOnce().pipe(Effect.ignore, Effect.andThen(Effect.sleep(WATCH_TICK))))
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.forkScoped(watchLoop)
          yield* Effect.forever(wake.pipe(Effect.andThen(Effect.sleep(POLL))))
        }),
      )
    })

    // Board ------------------------------------------------------------------------------------------------

    const list = Effect.fn("Task.list")(function* (input: ListInput) {
      const project = input.directory ? yield* resolveProject(input.directory) : undefined
      const rows = yield* db
        .select()
        .from(TaskTable)
        .where(project ? eq(TaskTable.project_id, project.id) : undefined)
        .orderBy(asc(TaskTable.position), asc(TaskTable.time_created))
        .all()
        .pipe(Effect.orDie)
      if (rows.length === 0) return []
      const of = yield* counts()
      const spent = yield* usages(project ? { projectID: project.id } : {})
      return rows.map((entry) => toInfo(entry, of(entry.id), spent.get(entry.id)))
    })

    const create = Effect.fn("Task.create")(function* (input: CreateInput) {
      const project = yield* resolveProject(input.directory)
      if (!project.vcs) return yield* new InvalidError({ reason: "Tasks need a git repository" })
      const dependsOn = yield* dependencies(project.id, input.dependsOn ?? [])
      const id = ID.create()
      const position = (yield* db.select({ id: TaskTable.id }).from(TaskTable).all().pipe(Effect.orDie)).length
      yield* db
        .insert(TaskTable)
        .values({
          id,
          project_id: project.id,
          directory: project.directory,
          title: input.title.trim(),
          description: input.description?.trim() || null,
          kind: input.kind ?? null,
          model: input.model ?? null,
          status: "todo",
          stages: pendingStages,
          position,
          depends_on: dependsOn,
        })
        .run()
        .pipe(Effect.orDie)
      if (input.describe) return yield* describe(id).pipe(Effect.catchTag("Task.NotFoundError", Effect.die))
      return yield* get(id).pipe(Effect.orDie)
    })

    // Issues -----------------------------------------------------------------------------------------------

    /** The repository a project's issues come from, while importing is on for the project. */
    const issueSource = (directory: string) =>
      Effect.gen(function* () {
        const project = yield* resolveProject(directory)
        const enabled = yield* Flag.enabled("task_import").pipe(
          Effect.provide(
            locations.get(LocationServiceMap.canonical({ directory: AbsolutePath.make(project.directory) })),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("could not read the task_import flag", { cause }).pipe(Effect.as(false)),
          ),
        )
        if (!enabled)
          return yield* new InvalidError({ reason: "Importing issues needs the task_import flag on for this project" })
        const chosen = yield* chosenRepository(project.id)
        const target = yield* (
          chosen ? gitHost.target(chosen.connectionID, chosen.project) : gitHost.resolve(project.directory)
        ).pipe(
          Effect.mapError(
            (error) =>
              new RepositoryError({
                reason:
                  error._tag === "GitHost.UnconfiguredHostError"
                    ? `${error.host} is not a saved git host. Add it, or choose this project's repository, in Settings › Board.`
                    : `${error.message} Choose this project's repository in Settings › Board › Projects.`,
              }),
          ),
        )
        return { project, target }
      })

    /** The project's tasks imported from the repository, by issue number. */
    const importedFrom = (projectID: ProjectID, target: GitHost.Target) =>
      db
        .select({ id: TaskTable.id, source: TaskTable.source })
        .from(TaskTable)
        .where(and(eq(TaskTable.project_id, projectID), isNotNull(TaskTable.source)))
        .all()
        .pipe(
          Effect.orDie,
          Effect.map(
            (rows) =>
              new Map(
                rows.flatMap((entry) =>
                  entry.source?.host === target.host && entry.source.project === target.projectPath
                    ? [[entry.source.number, entry.id] as const]
                    : [],
                ),
              ),
          ),
        )

    const issues = Effect.fn("Task.issues")(function* ({ directory, ...query }: IssuesInput) {
      const { project, target } = yield* issueSource(directory)
      const page = yield* gitHost
        .issues(target, query)
        .pipe(Effect.mapError((error) => new InvalidError({ reason: error.message })))
      const imported = yield* importedFrom(project.id, target)
      return {
        host: target.host,
        project: target.projectPath,
        labels: page.labels,
        more: page.more,
        issues: page.issues.map((entry) => ({ ...entry, taskID: imported.get(entry.number) })),
      } satisfies IssuePage
    })

    /** Stores a file an issue references; undefined when its host does not hand it over. */
    const importFile = (target: GitHost.Target, file: IssueFile, index: number) =>
      Effect.gen(function* () {
        const found = yield* gitHost.file(target, file, ISSUE_FILE_LIMIT)
        const blob = yield* blobs.write(found.stream, { name: file.name, mime: found.mime })
        return {
          reference: file.reference,
          blobID: blob.id,
          name: file.name ?? TaskIssue.fileName(blob.mime, index + 1),
          mime: blob.mime,
          size: blob.bytes,
        }
      }).pipe(
        Effect.timeout("60 seconds"),
        Effect.catch((error) =>
          Effect.logWarning("could not import an issue's file", { reason: error.message }).pipe(Effect.as(undefined)),
        ),
      )

    const importIssue = Effect.fn("Task.importIssue")(function* (input: IssueImportInput) {
      return yield* importing.withPermit(
        Effect.gen(function* () {
          const { project, target } = yield* issueSource(input.directory)
          const existing = (yield* importedFrom(project.id, target)).get(input.number)
          if (existing) return yield* get(existing).pipe(Effect.orDie)
          const issue = yield* gitHost
            .issue(target, input.number)
            .pipe(Effect.mapError((error) => new InvalidError({ reason: error.message })))
          const stored = yield* Effect.forEach(
            issue.files.slice(0, ISSUE_FILES),
            (file, index) => importFile(target, file, index),
            { concurrency: 4 },
          )
          const files = stored.filter((file) => file !== undefined)
          const missing = issue.files.filter((file) => !files.some((kept) => kept.reference === file.reference))
          const notes = [
            missing.length
              ? `These files of the issue could not be imported, so they stay as links:\n\n${missing.map((file) => `- ${file.from[0]?.auth ? file.from[0].url : file.reference}`).join("\n")}`
              : "",
            issue.truncated ? `The issue has more comments than were imported: ${issue.url}` : "",
          ].filter(Boolean)
          const id = ID.create()
          const now = yield* Clock.currentTimeMillis
          yield* db
            .transaction((tx) =>
              Effect.gen(function* () {
                const position = (yield* tx.select({ id: TaskTable.id }).from(TaskTable).all()).length
                yield* tx
                  .insert(TaskTable)
                  .values({
                    id,
                    project_id: project.id,
                    directory: project.directory,
                    title: issue.title.trim() || `#${issue.number}`,
                    description: TaskIssue.rewrite(issue.body, files).trim() || null,
                    kind: TaskIssue.kindOf(issue.labels) ?? null,
                    status: "todo",
                    stages: pendingStages,
                    position,
                    depends_on: [],
                    source: { host: target.host, project: target.projectPath, number: issue.number, url: issue.url },
                  })
                  .run()
                for (const entry of issue.comments)
                  yield* tx
                    .insert(TaskCommentTable)
                    .values({
                      id: CommentID.create(),
                      task_id: id,
                      author: "external",
                      author_name: entry.author ?? null,
                      body: TaskIssue.rewrite(entry.body, files),
                      time_created: entry.created,
                      time_updated: entry.created,
                    })
                    .run()
                for (const body of notes)
                  yield* tx
                    .insert(TaskCommentTable)
                    .values({ id: CommentID.create(), task_id: id, author: "agent", body, time_created: now, time_updated: now })
                    .run()
                for (const file of files)
                  yield* tx
                    .insert(TaskAttachmentTable)
                    .values({
                      id: AttachmentID.create(),
                      task_id: id,
                      blob_id: file.blobID,
                      name: file.name,
                      mime: file.mime,
                      size: Math.max(0, Math.round(file.size)),
                      author: "external",
                    })
                    .run()
              }),
            )
            .pipe(
              Effect.orDie,
              Effect.onError(() => Effect.forEach(files, (file) => releaseBlob(file.blobID), { discard: true })),
            )
          return yield* get(id).pipe(Effect.orDie)
        }),
      )
    })

    /** Queues a task to do, or a failed one to retry from where it failed, with a new set of automatic retries. */
    const queue = (task: Info, preferredRun?: Run) =>
      Effect.gen(function* () {
        if (task.status === "failed") reasons.set(task.id, task.error ?? "the last run failed")
        notBefore.delete(task.id)
        const run = task.run ?? preferredRun ?? "orchestrated"
        // A pull request QA blocked still opens as a draft.
        const draft = (yield* autopilotOf(task.id)).draft
        return yield* transition(
          task.id,
          ["todo", "failed"],
          (now) => ({
            status: readyToPublish(now) ? "publishing" : "queued",
            error: null,
            run,
            autopilot: draft ? { draft } : null,
          }),
          "start",
        )
      })

    /** Every task `task` waits for, directly or through others, that is to do or failed, deepest first. */
    const waitsFor = (task: Info) =>
      Effect.gen(function* () {
        const found: Array<Info> = []
        const seen = new Set<ID>([task.id])
        const visit = (deps: ReadonlyArray<ID>): Effect.Effect<void> =>
          Effect.forEach(
            deps.filter((dep) => !seen.has(dep)),
            (dep) =>
              Effect.gen(function* () {
                seen.add(dep)
                const info = yield* get(dep).pipe(Effect.option)
                if (Option.isNone(info)) return
                yield* visit(info.value.dependsOn)
                if (info.value.status === "todo" || info.value.status === "failed") found.push(info.value)
              }),
            { discard: true },
          )
        yield* visit(task.dependsOn)
        return found
      })

    const transition = (id: ID, from: ReadonlyArray<Status>, to: (task: Info) => Partial<Row>, action: string) =>
      Effect.gen(function* () {
        const task = yield* get(id)
        if (!from.includes(task.status))
          return yield* new InvalidError({ reason: `Cannot ${action} a task that is ${task.status}` })
        const next = yield* patch(id, to)
        yield* Effect.forkDetach(wake)
        return next
      })

    return Service.of({
      list,
      get,
      create,
      issues,
      importIssue,
      update: Effect.fn("Task.update")(function* (id: ID, input: UpdateInput) {
        const task = yield* get(id)
        const dependsOn = input.dependsOn && (yield* dependencies(task.projectID, input.dependsOn, id))
        return yield* patch(id, () => ({
          ...(input.title !== undefined ? { title: input.title.trim() } : {}),
          ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
          ...(input.kind !== undefined ? { kind: input.kind } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(dependsOn ? { depends_on: dependsOn } : {}),
        }))
      }),
      remove: Effect.fn("Task.remove")(function* (id: ID) {
        const task = yield* get(id)
        if (task.status === "running" || task.status === "publishing")
          return yield* new InvalidError({ reason: "Stop the task before deleting it" })
        yield* FiberMap.remove(writing, id)
        const files = yield* listAttachments(id)
        yield* db.delete(TaskCommentTable).where(eq(TaskCommentTable.task_id, id)).run().pipe(Effect.orDie)
        yield* db.delete(TaskAttachmentTable).where(eq(TaskAttachmentTable.task_id, id)).run().pipe(Effect.orDie)
        yield* db.delete(TaskTable).where(eq(TaskTable.id, id)).run().pipe(Effect.orDie)
        for (const file of files) yield* releaseBlob(file.blobID)
      }),
      start: (id, input) =>
        Effect.gen(function* () {
          const task = yield* get(id)
          if (task.status !== "todo" && task.status !== "failed")
            return yield* new InvalidError({ reason: `Cannot start a task that is ${task.status}` })
          // The chain it waits for starts too: a dependency left to do (or failed) would keep it queued forever.
          for (const dep of yield* waitsFor(task)) yield* queue(dep)
          return yield* queue(task, input?.run)
        }),
      approve: (id) =>
        Effect.gen(function* () {
          const task = yield* get(id)
          if (task.status === "awaiting_plan")
            return yield* transition(id, ["awaiting_plan"], () => ({ status: "queued" }), "approve")
          return yield* transition(id, ["awaiting_publish"], () => ({ status: "publishing" }), "approve")
        }),
      stop: Effect.fn("Task.stop")(function* (id: ID) {
        const task = yield* get(id)
        if (task.status !== "running" && task.status !== "queued")
          return yield* new InvalidError({ reason: `Cannot stop a task that is ${task.status}` })
        yield* FiberMap.remove(runs, id)
        if (task.pullRequest) {
          const stopped = yield* failFix(id, "stopped_by_user", "Pull request fix was stopped.")
          if (task.sessionID) yield* stopTree(task.sessionID)
          return stopped
        }
        // Failed first, so a tool call still in flight is refused; then the Session and every subagent under it stop.
        const stopped = yield* patch(id, (now) => ({
          status: "failed",
          error: "Stopped",
          ...TaskOrchestration.failed(now),
        }))
        if (task.sessionID) yield* stopTree(task.sessionID)
        return stopped
      }),
      describe,
      comments: listComments,
      comment,
      editComment: (id, commentID, input) =>
        Effect.gen(function* () {
          yield* ownComment(id, commentID)
          yield* db
            .update(TaskCommentTable)
            .set({ body: input.body.trim(), time_updated: yield* Clock.currentTimeMillis })
            .where(eq(TaskCommentTable.id, commentID))
            .run()
            .pipe(Effect.orDie)
          return toComment(yield* ownComment(id, commentID))
        }),
      removeComment: (id, commentID) =>
        Effect.gen(function* () {
          yield* ownComment(id, commentID)
          yield* db.delete(TaskCommentTable).where(eq(TaskCommentTable.id, commentID)).run().pipe(Effect.orDie)
        }),
      attachments: listAttachments,
      attach,
      detach,
      settings,
      configure,
      projectSettings,
      configureProject,
      run,
      watchOnce,
      orchestration: {
        bySession,
        modelFor,
        submitPlan,
        updateSubtask,
        commitSubtask,
        stage: toStage,
        finish,
        fail: giveUp,
        recordChild,
        jevEnabled: Effect.map(jevEnabled, (key) => key !== undefined),
        ask: askJev,
      },
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [
    Database.node,
    Project.node,
    Session.node,
    Job.node,
    Worktree.node,
    AppProcess.node,
    GitHost.node,
    KV.node,
    Credential.node,
    BlobStore.node,
    LocationServiceMap.node,
    Wiki.node,
    httpClient,
  ],
})
