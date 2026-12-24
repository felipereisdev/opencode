export * as ProjectWorkspace from "./workspace.js"

import path from "path"
import { inArray } from "drizzle-orm"
import { Context, Effect, Layer } from "effect"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { RegisteredProject } from "../registered-project.js"
import { AbsolutePath } from "../schema.js"
import { TaskTable } from "../task/sql.js"
import { ProjectFolder } from "./folder.js"

export interface Repository {
  readonly name: string
  /** The registered checkout. */
  readonly directory: string
  readonly projectID: RegisteredProject.Repository["projectID"]
  readonly base?: string
  /** Where the Location's Sessions change it: absent while it has no worktree in the Location's folder. */
  readonly checkout?: string
}

export interface Project {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly repositories: ReadonlyArray<Repository>
}

export interface Info {
  /**
   * `checkout`: the Location is one of the repositories, and the others are changed where they are registered.
   * `folder` (a Session's) and `task` (a board task's): the Location is a folder with a worktree of each repository
   * that is changed, and the registered checkouts are only read.
   */
  readonly kind: "checkout" | "folder" | "task"
  readonly projects: ReadonlyArray<Project>
}

export interface Interface {
  /** The projects of several repositories the Location's Sessions work on; none for most Locations. */
  readonly info: () => Effect.Effect<Info>
  /** The Git checkouts the Location's Sessions change besides the Location's own project directory. */
  readonly others: () => Effect.Effect<ReadonlyArray<AbsolutePath>>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ProjectWorkspace") {}

const NONE: Info = { kind: "checkout", projects: [] }

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const registry = yield* RegisteredProject.Service
    // The registered folders are this server's, which a workspace elsewhere does not have.
    if (location.workspaceID !== undefined) {
      return Service.of({ info: () => Effect.succeed(NONE), others: () => Effect.succeed([]) })
    }

    // Building a Location waits for no I/O here.
    const root = yield* Effect.cached(fs.resolve(global.data))
    const directory = location.project.directory
    const isGit = (target: string) => fs.existsSafe(path.join(target, ".git"))

    const info = Effect.fn("ProjectWorkspace.info")(function* () {
      const data = yield* root
      const folder = ProjectFolder.project(data, directory)
      const isTask = path.dirname(directory) === ProjectFolder.tasks(data)
      if (folder) {
        const project = yield* registry.get(folder).pipe(Effect.orElseSucceed(() => undefined))
        if (!project) return { kind: "folder", projects: [] } satisfies Info
        const repositories = yield* Effect.forEach(project.repositories, (repository) => {
          const checkout = path.join(directory, repository.name)
          return Effect.map(isGit(checkout), (exists) => ({ ...repository, ...(exists ? { checkout } : {}) }))
        })
        return { kind: "folder", projects: [{ ...project, repositories }] } satisfies Info
      }
      if (isTask) {
        const task = yield* db
          .select({ id: TaskTable.id, title: TaskTable.title, repositories: TaskTable.repositories })
          .from(TaskTable)
          .where(
            inArray(TaskTable.worktree, [
              directory,
              location.directory,
              path.join(global.data, path.relative(data, directory)),
            ]),
          )
          .get()
          .pipe(Effect.orDie)
        return {
          kind: "task",
          projects: task
            ? [
                {
                  id: task.id,
                  name: task.title,
                  repositories: task.repositories.map((repository) => ({
                    name: repository.name,
                    directory: repository.directory,
                    projectID: repository.projectID,
                    ...(repository.base ? { base: repository.base } : {}),
                    ...(repository.worktree ? { checkout: repository.worktree } : {}),
                  })),
                },
              ]
            : [],
        } satisfies Info
      }
      const spanning = yield* registry.spanning(location.project.id)
      return {
        kind: "checkout",
        projects: spanning.map((project) => ({
          ...project,
          repositories: project.repositories.map((repository) => ({
            ...repository,
            // The Session may run in a worktree of the registered checkout.
            checkout: repository.projectID === location.project.id ? directory : repository.directory,
          })),
        })),
      } satisfies Info
    })

    return Service.of({
      info,
      others: Effect.fn("ProjectWorkspace.others")(function* () {
        const checkouts = (yield* info()).projects
          .flatMap((project) => project.repositories)
          .flatMap((repository) => repository.checkout ?? [])
        const others = [...new Set(checkouts)].filter((checkout) => checkout !== directory).toSorted()
        return (yield* Effect.filter(others, isGit)).map((checkout) => AbsolutePath.make(checkout))
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Database.node, FSUtil.node, Global.node, Location.node, RegisteredProject.node],
})
