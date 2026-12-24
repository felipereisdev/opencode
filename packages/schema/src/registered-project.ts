export * as RegisteredProject from "./registered-project.js"

import { Schema } from "effect"
import { Model } from "./model.js"
import { ProjectID } from "./project-id.js"
import { RegisteredProjectID } from "./registered-project-id.js"
import { DateTimeUtcFromMillis, optional } from "./schema.js"
import { Task } from "./task.js"

/**
 * A project the person registered: a name and the repositories that make it up. It is what the clients' project menus
 * offer and what a board task belongs to. `Project` is something else: one checkout, discovered from any directory a
 * Session opens.
 */
export const ID = RegisteredProjectID
export type ID = typeof ID.Type

export const Repository = Schema.Struct({
  /** The checkout's root. */
  directory: Schema.String,
  /** The `Project` the checkout belongs to. */
  projectID: ProjectID,
  /** Its folder's name, unique in the project. Agents name the repository by it. */
  name: Schema.String,
  /** The branch tasks start from and their pull requests target. Absent when the folder has no git repository. */
  base: Schema.String.pipe(optional),
  /** The repository chosen on a saved git host. Absent uses the one its `origin` remote points at. */
  source: Task.ProjectRepository.pipe(optional),
}).annotate({ identifier: "RegisteredProject.Repository" })
export interface Repository extends Schema.Schema.Type<typeof Repository> {}

/** The project's own models, each overriding the board's for that role. */
export const Models = Schema.Struct({
  orchestratorModel: Model.Ref.pipe(optional),
  planModel: Model.Ref.pipe(optional),
  implementModel: Model.Ref.pipe(optional),
  reviewModel: Model.Ref.pipe(optional),
  qaModel: Model.Ref.pipe(optional),
  describeModel: Model.Ref.pipe(optional),
  wikiModel: Model.Ref.pipe(optional),
}).annotate({ identifier: "RegisteredProject.Models" })
export interface Models extends Schema.Schema.Type<typeof Models> {}

export const Info = Schema.Struct({
  id: ID,
  name: Schema.String,
  /** What the project is, for the agents that work on its tasks. */
  description: Schema.String.pipe(optional),
  repositories: Schema.Array(Repository),
  /** Its task provider: where its issues are imported from, besides its repositories. */
  tracker: Task.ProjectTracker.pipe(optional),
  models: Models,
  time: Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis }),
}).annotate({ identifier: "RegisteredProject.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const RepositoryInput = Schema.Struct({
  directory: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "A directory inside the checkout." }),
  /** Absent keeps the saved branch, or the repository's default one when it is new. */
  base: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  /** Checked against its host before saving. Absent keeps the saved one; null goes back to `origin`. */
  source: Schema.NullOr(Task.ProjectRepository).pipe(optional),
}).annotate({ identifier: "RegisteredProject.RepositoryInput" })
export interface RepositoryInput extends Schema.Schema.Type<typeof RepositoryInput> {}

export const CreateInput = Schema.Struct({
  /** Absent takes the first repository's folder name. */
  name: Schema.String.pipe(optional),
  description: Schema.String.pipe(optional),
  repositories: Schema.Array(RepositoryInput).check(Schema.isMinLength(1)),
  /** Checked against its provider before saving. */
  tracker: Task.ProjectTracker.pipe(optional),
}).annotate({ identifier: "RegisteredProject.CreateInput" })
export interface CreateInput extends Schema.Schema.Type<typeof CreateInput> {}

/** Absent keeps a role's override; null clears it, so the role goes back to the board's model. */
export const ModelsInput = Schema.Struct({
  orchestratorModel: Schema.NullOr(Model.Ref).pipe(optional),
  planModel: Schema.NullOr(Model.Ref).pipe(optional),
  implementModel: Schema.NullOr(Model.Ref).pipe(optional),
  reviewModel: Schema.NullOr(Model.Ref).pipe(optional),
  qaModel: Schema.NullOr(Model.Ref).pipe(optional),
  describeModel: Schema.NullOr(Model.Ref).pipe(optional),
  wikiModel: Schema.NullOr(Model.Ref).pipe(optional),
}).annotate({ identifier: "RegisteredProject.ModelsInput" })
export interface ModelsInput extends Schema.Schema.Type<typeof ModelsInput> {}

export const UpdateInput = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  description: Schema.String.pipe(optional),
  /** Replaces the list, in order. */
  repositories: Schema.Array(RepositoryInput).check(Schema.isMinLength(1)).pipe(optional),
  /** Checked against its provider before saving. Absent keeps the saved one; null removes it. */
  tracker: Schema.NullOr(Task.ProjectTracker).pipe(optional),
  models: ModelsInput.pipe(optional),
}).annotate({ identifier: "RegisteredProject.UpdateInput" })
export interface UpdateInput extends Schema.Schema.Type<typeof UpdateInput> {}

/** What a folder holds, to register it. */
export const Inspection = Schema.Struct({
  /** The checkout's root, or the folder itself without a git repository. */
  directory: Schema.String,
  projectID: ProjectID,
  name: Schema.String,
  /** Whether it is a git repository. Tasks need one. */
  git: Schema.Boolean,
  /** Its local branches and those of `origin`, the suggested one first and then the most recently changed. */
  branches: Schema.Array(Schema.String),
  /** The branch suggested as the base: the remote's default, else the one checked out. */
  base: Schema.String.pipe(optional),
  /** The repository `origin` points at, when its host is saved. */
  detected: Task.ProjectRepository.pipe(optional),
}).annotate({ identifier: "RegisteredProject.Inspection" })
export interface Inspection extends Schema.Schema.Type<typeof Inspection> {}
