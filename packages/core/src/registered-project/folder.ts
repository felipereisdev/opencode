export * as ProjectFolder from "./folder.js"

import path from "path"
import { Schema } from "effect"
import { RegisteredProjectID } from "@opencode/schema/registered-project-id"

/**
 * The folder a Session on a project of several repositories works in when it is kept apart from the registered
 * checkouts. It starts empty and gets a worktree of each repository the Session changes, named after the repository.
 * The path says which project it is for: `<data>/worktree/project/<project>/<name>`.
 */
const root = (data: string) => path.join(data, "worktree", "project")

/** Where the folders of `project` are created. */
export const parent = (data: string, project: RegisteredProjectID) => path.join(root(data), project)

/** The project `directory` is a folder of, when it is one: a folder's own subfolders are not. */
export const project = (data: string, directory: string) => {
  const parts = path.relative(root(data), directory).split(path.sep)
  if (parts.length !== 2 || parts[0] === "..") return undefined
  return Schema.is(RegisteredProjectID)(parts[0]) ? parts[0] : undefined
}

/** Where the board creates the folder of a task with several repositories. */
export const tasks = (data: string) => path.join(data, "worktree", "task")
