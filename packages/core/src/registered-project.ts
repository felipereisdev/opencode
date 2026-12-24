export * as RegisteredProject from "./registered-project.js"

import path from "path"
import { eq, isNull, or, and, inArray } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, Layer, Schema, Semaphore } from "effect"
import { ChildProcess } from "effect/process"
import { type Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { ProjectID } from "@opencode/schema/project-id"
import type { Task } from "@opencode/schema/task"
import {
  type CreateInput,
  ID,
  type Info,
  type Inspection,
  type Models,
  type ModelsInput,
  type Repository,
  type RepositoryInput,
  type UpdateInput,
} from "@opencode/schema/registered-project"
import { Database } from "./database/database.js"
import { GitHost } from "./git-host.js"
import { Project } from "./project.js"
import { ProjectFolder } from "./registered-project/folder.js"
import { RegisteredProjectTable } from "./registered-project/sql.js"
import { AbsolutePath } from "./schema.js"
import { type StoredRepository, TaskTable } from "./task/sql.js"
import { Slug } from "./util/slug.js"
import { Wiki } from "./wiki.js"

export { ID }
export type { CreateInput, Info, Inspection, Models, ModelsInput, Repository, RepositoryInput, UpdateInput }

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("RegisteredProject.NotFoundError", {
  registeredProjectID: ID,
}) {
  override get message() {
    return `Project not found: ${this.registeredProjectID}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("RegisteredProject.InvalidError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export interface Interface {
  readonly list: Effect.Effect<ReadonlyArray<Info>>
  readonly get: (id: ID) => Effect.Effect<Info, NotFoundError>
  /** The project that has this repository: the first registered one when several do. */
  readonly containing: (projectID: ProjectID) => Effect.Effect<Info | undefined>
  /** The projects of several repositories that have this one, the first registered first. */
  readonly spanning: (projectID: ProjectID) => Effect.Effect<ReadonlyArray<Info>>
  /**
   * Whose wiki the Sessions of a repository use: the registered project's that has it, else its own. A registered
   * project's ID gives that project.
   */
  readonly wiki: (projectID: string) => Effect.Effect<Wiki.Owner>
  readonly create: (input: CreateInput) => Effect.Effect<Info, InvalidError>
  /** Tasks that have not started follow the project's repositories; those that have keep the ones they started with. */
  readonly update: (id: ID, input: UpdateInput) => Effect.Effect<Info, NotFoundError | InvalidError>
  /** Takes the project off the register. Its folders, Sessions and tasks stay; its first repository keeps its wiki. */
  readonly remove: (id: ID) => Effect.Effect<void, NotFoundError>
  /**
   * Creates the folder of a Session that must leave the registered checkouts alone. It starts empty: the agent adds a
   * worktree of each repository its work changes.
   */
  readonly folder: (id: ID) => Effect.Effect<AbsolutePath, NotFoundError | InvalidError>
  /** What a folder offers to be registered: its branches, the suggested base and its git host repository. */
  readonly inspect: (directory: string) => Effect.Effect<Inspection, InvalidError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RegisteredProject") {}

/** The branches the board creates for its tasks, which are no base for others. */
const TASK_BRANCHES = "opencode/"

const toInfo = (row: typeof RegisteredProjectTable.$inferSelect): Info => ({
  id: row.id,
  name: row.name,
  description: row.description ?? undefined,
  repositories: row.repositories,
  tracker: row.tracker ?? undefined,
  models: row.models,
  time: { created: DateTime.makeUnsafe(row.time_created), updated: DateTime.makeUnsafe(row.time_updated) },
})

/** A project's repositories as a task that has not started holds them. */
export const taskRepositories = (project: Pick<Info, "repositories">): ReadonlyArray<StoredRepository> =>
  project.repositories.map((repository) => ({
    name: repository.name,
    directory: repository.directory,
    projectID: repository.projectID,
    ...(repository.base ? { base: repository.base } : {}),
  }))

/** Names each folder by its last segment, numbered when two are the same: agents tell repositories apart by it. */
export const uniqueNames = (directories: ReadonlyArray<string>) =>
  directories.reduce<ReadonlyArray<string>>((names, directory) => {
    const name = path.basename(directory) || "repository"
    const taken = new Set(names.map((entry) => entry.toLowerCase()))
    const free = [name, ...directories.map((_, index) => `${name}-${index + 2}`)]
    return [...names, free.find((entry) => !taken.has(entry.toLowerCase())) ?? name]
  }, [])

const mergeModels = (current: Models, input: ModelsInput): Models => ({
  orchestratorModel:
    input.orchestratorModel === null ? undefined : (input.orchestratorModel ?? current.orchestratorModel),
  planModel: input.planModel === null ? undefined : (input.planModel ?? current.planModel),
  implementModel: input.implementModel === null ? undefined : (input.implementModel ?? current.implementModel),
  reviewModel: input.reviewModel === null ? undefined : (input.reviewModel ?? current.reviewModel),
  qaModel: input.qaModel === null ? undefined : (input.qaModel ?? current.qaModel),
  describeModel: input.describeModel === null ? undefined : (input.describeModel ?? current.describeModel),
  wikiModel: input.wikiModel === null ? undefined : (input.wikiModel ?? current.wikiModel),
})

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const fs = yield* FSUtil.Service
    const projects = yield* Project.Service
    const processes = yield* AppProcess.Service
    const gitHost = yield* GitHost.Service
    const global = yield* Global.Service
    const wikis = yield* Wiki.Service
    const writes = yield* Semaphore.make(1)

    const list = db
      .select()
      .from(RegisteredProjectTable)
      .all()
      .pipe(
        Effect.orDie,
        Effect.map((rows) => rows.map(toInfo).toSorted((a, b) => a.name.localeCompare(b.name))),
      )

    const get = Effect.fn("RegisteredProject.get")(function* (id: ID) {
      const row = yield* db
        .select()
        .from(RegisteredProjectTable)
        .where(eq(RegisteredProjectTable.id, id))
        .get()
        .pipe(Effect.orDie)
      if (!row) return yield* new NotFoundError({ registeredProjectID: id })
      return toInfo(row)
    })

    /** A git command's output; undefined when it fails, as when the ref it reads does not exist. */
    const git = (directory: string, ...args: ReadonlyArray<string>) =>
      processes.run(ChildProcess.make("git", args, { cwd: directory, extendEnv: true, stdin: "ignore" })).pipe(
        Effect.map((result) => (result.exitCode === 0 ? result.stdout.toString("utf8").trim() : undefined)),
        Effect.orElseSucceed(() => undefined),
      )

    const locate = Effect.fn("RegisteredProject.locate")(function* (input: string) {
      if (!path.isAbsolute(input) || !(yield* fs.isDir(input)))
        return yield* new InvalidError({ reason: `Folder not found: ${input}` })
      const project = yield* projects.resolve(AbsolutePath.make(input))
      return { projectID: project.id, directory: project.canonical, git: project.vcs?.type === "git" }
    })

    const branchesOf = Effect.fn("RegisteredProject.branches")(function* (directory: string) {
      const refs = yield* git(
        directory,
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)",
        "refs/heads",
        "refs/remotes/origin",
      )
      const names = (refs ?? "")
        .split("\n")
        .filter((ref) => ref && ref !== "refs/remotes/origin/HEAD")
        .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, ""))
      const remote = yield* git(directory, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")
      const current = yield* git(directory, "symbolic-ref", "--short", "HEAD")
      return { all: [...new Set(names)], base: remote?.replace(/^origin\//, "") || current || undefined }
    })

    const inspect = Effect.fn("RegisteredProject.inspect")(function* (input: string) {
      const found = yield* locate(input)
      const name = path.basename(found.directory) || found.directory
      if (!found.git) return { ...found, name, branches: [] }
      const { all, base } = yield* branchesOf(found.directory)
      const detected = yield* gitHost.resolve(found.directory).pipe(
        Effect.map((target) => ({ connectionID: target.connectionID, project: target.projectPath })),
        Effect.orElseSucceed(() => undefined),
      )
      const offered = all.filter((branch) => branch !== base && !branch.startsWith(TASK_BRANCHES))
      return {
        ...found,
        name,
        branches: base && all.includes(base) ? [base, ...offered] : offered,
        base,
        detected,
      } satisfies Inspection
    })

    /** Checks each repository of a request against its folder and its git host, keeping what `saved` has of it. */
    const resolveRepositories = Effect.fn("RegisteredProject.resolveRepositories")(function* (
      inputs: ReadonlyArray<RepositoryInput>,
      saved: ReadonlyArray<Repository>,
    ) {
      const resolved = yield* Effect.forEach(inputs, (input) =>
        Effect.gen(function* () {
          const known = saved.find((entry) => entry.directory === input.directory)
          // A saved repository nobody changed stays as it is, even while its folder is away.
          if (known && (input.base ?? known.base) === known.base && input.source === undefined) return known
          const found = yield* locate(input.directory)
          const kept = saved.find((entry) => entry.directory === found.directory)
          const branches = found.git ? yield* branchesOf(found.directory) : undefined
          const base = input.base ?? kept?.base ?? branches?.base
          if (branches && input.base && input.base !== branches.base && !branches.all.includes(input.base))
            return yield* new InvalidError({ reason: `${found.directory} has no branch ${input.base}` })
          const source = input.source
            ? yield* gitHost.target(input.source.connectionID, input.source.project).pipe(
                Effect.tap((target) => gitHost.issues(target, {})),
                Effect.map((target) => ({ connectionID: target.connectionID, project: target.projectPath })),
                Effect.mapError((error) => new InvalidError({ reason: error.message })),
              )
            : input.source === null
              ? undefined
              : kept?.source
          return {
            directory: found.directory,
            projectID: found.projectID,
            ...(branches && base ? { base } : {}),
            ...(source ? { source } : {}),
          }
        }),
      )
      const repeated = resolved.find((entry, index) =>
        resolved.slice(0, index).some((other) => other.projectID === entry.projectID),
      )
      if (repeated) return yield* new InvalidError({ reason: `This repository was added twice: ${repeated.directory}` })
      const names = uniqueNames(resolved.map((entry) => entry.directory))
      return resolved.map((entry, index): Repository => ({ ...entry, name: names[index] ?? entry.directory }))
    })

    /** Checks where the issues are against its provider, taking the path or key from whatever address was written. */
    const resolveTracker = (tracker: Task.ProjectTracker) =>
      gitHost.tracker(tracker.connectionID, tracker.project).pipe(
        Effect.tap((target) => gitHost.issues(target, {})),
        Effect.map((target): Task.ProjectTracker => ({ connectionID: target.connectionID, project: target.projectPath })),
        Effect.mapError((error) => new InvalidError({ reason: error.message })),
      )

    /**
     * Tasks of these repositories that were in no registered project join this one, and those of the project that have
     * not started take its repositories as they are now.
     */
    const syncTasks = Effect.fn("RegisteredProject.syncTasks")(function* (project: Info) {
      const rows = yield* db
        .select({
          id: TaskTable.id,
          status: TaskTable.status,
          worktree: TaskTable.worktree,
          repositories: TaskTable.repositories,
        })
        .from(TaskTable)
        .where(
          or(
            eq(TaskTable.registered_project_id, project.id),
            and(
              isNull(TaskTable.registered_project_id),
              inArray(
                TaskTable.project_id,
                project.repositories.map((entry) => entry.projectID),
              ),
            ),
          ),
        )
        .all()
        .pipe(Effect.orDie)
      const [first] = project.repositories
      for (const row of rows) {
        const started =
          !["todo", "queued", "failed"].includes(row.status) ||
          row.worktree !== null ||
          row.repositories.some((entry) => entry.worktree)
        yield* db
          .update(TaskTable)
          .set({
            registered_project_id: project.id,
            ...(started || !first ? {} : { project_id: first.projectID, repositories: taskRepositories(project) }),
          })
          .where(eq(TaskTable.id, row.id))
          .run()
          .pipe(Effect.orDie)
      }
    })

    const having = (projectID: ProjectID) =>
      Effect.map(list, (all) =>
        all
          .filter((project) => project.repositories.some((entry) => entry.projectID === projectID))
          .toSorted((a, b) => a.time.created.epochMilliseconds - b.time.created.epochMilliseconds),
      )

    const containing = (projectID: ProjectID) => Effect.map(having(projectID), (projects) => projects[0])

    const spanning = (projectID: ProjectID) =>
      Effect.map(having(projectID), (projects) => projects.filter((project) => project.repositories.length > 1))

    const wiki = Effect.fn("RegisteredProject.wiki")(function* (projectID: string) {
      if (Schema.is(ID)(projectID)) return Wiki.Owner.make(projectID)
      const project = yield* containing(ProjectID.make(projectID))
      return Wiki.Owner.make(project?.id ?? projectID)
    })

    /** A project's wiki takes what its repositories learned while they were in no project. */
    const adoptWikis = (project: Info) =>
      Effect.forEach(
        project.repositories,
        (repository) =>
          Effect.flatMap(wiki(repository.projectID), (owner) =>
            wikis.move(Wiki.Owner.make(repository.projectID), owner),
          ),
        { discard: true },
      )

    const create = Effect.fn("RegisteredProject.create")(function* (input: CreateInput) {
      return yield* writes.withPermit(
        Effect.gen(function* () {
          const repositories = yield* resolveRepositories(input.repositories, [])
          const tracker = input.tracker ? yield* resolveTracker(input.tracker) : null
          const id = ID.create()
          yield* db
            .insert(RegisteredProjectTable)
            .values({
              id,
              name: input.name?.trim() || repositories[0]?.name || "Project",
              description: input.description?.trim() || null,
              repositories,
              tracker,
              models: {},
            })
            .run()
            .pipe(Effect.orDie)
          const project = yield* get(id).pipe(Effect.orDie)
          yield* syncTasks(project)
          yield* adoptWikis(project)
          return project
        }),
      )
    })

    const update = Effect.fn("RegisteredProject.update")(function* (id: ID, input: UpdateInput) {
      return yield* writes.withPermit(
        Effect.gen(function* () {
          const current = yield* get(id)
          if (input.name !== undefined && !input.name.trim())
            return yield* new InvalidError({ reason: "Name the project" })
          const repositories = input.repositories
            ? yield* resolveRepositories(input.repositories, current.repositories)
            : undefined
          const same =
            input.tracker?.connectionID === current.tracker?.connectionID &&
            input.tracker?.project === current.tracker?.project
          // One nobody changed stays as it is, even while its provider does not answer.
          const tracker = input.tracker && !same ? yield* resolveTracker(input.tracker) : input.tracker
          yield* db
            .update(RegisteredProjectTable)
            .set({
              ...(input.name !== undefined ? { name: input.name.trim() } : {}),
              ...(input.description !== undefined ? { description: input.description.trim() || null } : {}),
              ...(repositories ? { repositories } : {}),
              ...(tracker !== undefined ? { tracker } : {}),
              ...(input.models ? { models: mergeModels(current.models, input.models) } : {}),
              time_updated: yield* Clock.currentTimeMillis,
            })
            .where(eq(RegisteredProjectTable.id, id))
            .run()
            .pipe(Effect.orDie)
          const project = yield* get(id)
          if (repositories) {
            yield* syncTasks(project)
            yield* adoptWikis(project)
          }
          return project
        }),
      )
    })

    const remove = Effect.fn("RegisteredProject.remove")(function* (id: ID) {
      const project = yield* get(id)
      yield* db
        .update(TaskTable)
        .set({ registered_project_id: null })
        .where(eq(TaskTable.registered_project_id, id))
        .run()
        .pipe(Effect.orDie)
      yield* db.delete(RegisteredProjectTable).where(eq(RegisteredProjectTable.id, id)).run().pipe(Effect.orDie)
      // Registering that repository again brings the wiki back.
      const heir = project.repositories[0]
      if (heir) yield* wikis.move(Wiki.Owner.make(id), yield* wiki(heir.projectID))
    })

    const folder = Effect.fn("RegisteredProject.folder")(function* (id: ID) {
      const project = yield* get(id)
      if (project.repositories.length < 2)
        return yield* new InvalidError({
          reason: `${project.name} has one repository: create a worktree of it instead`,
        })
      const parent = ProjectFolder.parent(global.data, id)
      yield* fs.makeDirectory(parent, { recursive: true }).pipe(Effect.orDie)
      const name = Slug.create()
      const names = [name, ...Array.from({ length: 20 }, (_, index) => `${name}-${index + 2}`)]
      for (const candidate of names) {
        const directory = path.join(parent, candidate)
        // Without `recursive` a folder that exists fails, so two Sessions never share one.
        const created = yield* fs.makeDirectory(directory).pipe(
          Effect.as(true),
          Effect.catch((error) => Effect.map(fs.existsSafe(directory), (exists) => (exists ? false : error))),
        )
        if (created === true) return AbsolutePath.make(yield* fs.resolve(directory))
        if (created) return yield* new InvalidError({ reason: `Could not create ${directory}: ${created.message}` })
      }
      return yield* new InvalidError({ reason: `Could not name a folder in ${parent}` })
    })

    return Service.of({ list, get, containing, spanning, wiki, create, update, remove, folder, inspect })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, FSUtil.node, Project.node, AppProcess.node, GitHost.node, Global.node, Wiki.node],
})
