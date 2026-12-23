import { GitHost } from "@opencode/core/git-host"
import { Task } from "@opencode/core/task"
import { GitLabConnectionNotFoundError, InvalidRequestError, TaskNotFoundError } from "@opencode/protocol/errors"
import type {
  AttachmentPayload,
  CommentPayload,
  CreatePayload,
  GitLabConnectionCreatePayload,
  GitLabConnectionUpdatePayload,
  ListQuery,
  ProjectSettingsPayload,
  SettingsPayload,
  StartPayload,
  UpdatePayload,
} from "@opencode/protocol/groups/task"
import type { ProjectID } from "@opencode/schema/project-id"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"

/** `task.*` in the `server.experimental` group. */
export const makeTask = Effect.gen(function* () {
  const tasks = yield* Task.Service
  const gitHost = yield* GitHost.Service
  return {
    create: (payload: CreatePayload) =>
      tasks.create(payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    list: (query: ListQuery) =>
      tasks.list(query).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    get: (id: Task.ID) =>
      tasks.get(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    update: (id: Task.ID, payload: UpdatePayload) =>
      tasks.update(id, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    start: (id: Task.ID, payload: StartPayload) =>
      tasks.start(id, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    approve: (id: Task.ID) =>
      tasks.approve(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    stop: (id: Task.ID) =>
      tasks.stop(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    remove: (id: Task.ID) => tasks.remove(id).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapErrors),
    describe: (id: Task.ID) =>
      tasks.describe(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    comments: (id: Task.ID) =>
      tasks.comments(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    comment: (id: Task.ID, payload: CommentPayload) =>
      tasks.comment(id, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    editComment: (id: Task.ID, commentID: Task.CommentID, payload: CommentPayload) =>
      tasks.editComment(id, commentID, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    removeComment: (id: Task.ID, commentID: Task.CommentID) =>
      tasks.removeComment(id, commentID).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapErrors),
    attachments: (id: Task.ID) =>
      tasks.attachments(id).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    attach: (id: Task.ID, payload: AttachmentPayload) =>
      tasks.attach(id, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    detach: (id: Task.ID, attachmentID: Task.AttachmentID) =>
      tasks.detach(id, attachmentID).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapErrors),
    settings: () => tasks.settings.pipe(Effect.map((data) => ({ data }))),
    configure: (payload: SettingsPayload) =>
      tasks.configure(payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    projectSettings: (projectID: ProjectID) =>
      tasks.projectSettings(projectID).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    configureProject: (projectID: ProjectID, payload: ProjectSettingsPayload) =>
      tasks.configureProject(projectID, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    gitlabList: () => gitHost.gitlab.list.pipe(Effect.map((data) => ({ data }))),
    gitlabCreate: (payload: GitLabConnectionCreatePayload) =>
      gitHost.gitlab.create(payload).pipe(
        Effect.map((data) => ({ data })),
        mapGitLabErrors,
      ),
    gitlabUpdate: (connectionID: Task.GitLabConnectionID, payload: GitLabConnectionUpdatePayload) =>
      gitHost.gitlab.update(connectionID, payload).pipe(
        Effect.map((data) => ({ data })),
        mapGitLabErrors,
      ),
    gitlabRemove: (connectionID: Task.GitLabConnectionID) =>
      gitHost.gitlab.remove(connectionID).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapGitLabErrors),
  }
})

function mapErrors<A>(effect: Effect.Effect<A, Task.NotFoundError | Task.InvalidError>) {
  return effect.pipe(
    Effect.catchTags({
      "Task.NotFoundError": (error) =>
        Effect.fail(new TaskNotFoundError({ taskID: error.taskID, message: error.message })),
      "Task.InvalidError": (error) => Effect.fail(new InvalidRequestError({ message: error.message, kind: "task" })),
    }),
  )
}

function mapGitLabErrors<A>(effect: Effect.Effect<A, GitHost.NotFoundError | GitHost.Error>) {
  return effect.pipe(
    Effect.catchTags({
      "GitHost.NotFoundError": (error) =>
        Effect.fail(new GitLabConnectionNotFoundError({ connectionID: error.connectionID, message: error.message })),
      "GitHost.Error": (error) => Effect.fail(new InvalidRequestError({ message: error.message, kind: "task" })),
    }),
  )
}
