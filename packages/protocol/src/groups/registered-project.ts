import { RegisteredProject } from "@opencode/schema/registered-project"
import { AbsolutePath } from "@opencode/schema/schema"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError, RegisteredProjectNotFoundError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const params = { registeredProjectID: RegisteredProject.ID }
const success = Schema.Struct({ data: RegisteredProject.Info })
const errors = [RegisteredProjectNotFoundError, InvalidRequestError] as const
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.registeredProject.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const CreatePayload = RegisteredProject.CreateInput.annotate({ identifier: "RegisteredProject.CreatePayload" })
export type CreatePayload = typeof CreatePayload.Type

export const UpdatePayload = RegisteredProject.UpdateInput.annotate({ identifier: "RegisteredProject.UpdatePayload" })
export type UpdatePayload = typeof UpdatePayload.Type

export const InspectQuery = Schema.Struct({
  directory: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "The folder to register." }),
}).annotate({ identifier: "RegisteredProject.InspectQuery" })
export type InspectQuery = typeof InspectQuery.Type

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const RegisteredProjectEndpoints = [
  HttpApiEndpoint.get("registeredProject.list", "/api/experimental/registered-project", {
    success: Schema.Struct({ data: Schema.Array(RegisteredProject.Info) }),
  }).annotateMerge(annotations("list", "List registered projects", "List the registered projects by name.")),
  HttpApiEndpoint.post("registeredProject.create", "/api/experimental/registered-project", {
    payload: CreatePayload,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "create",
      "Register project",
      "Register a project with one or more repositories and their base branches.",
    ),
  ),
  HttpApiEndpoint.get("registeredProject.inspect", "/api/experimental/registered-project/inspect", {
    query: InspectQuery,
    success: Schema.Struct({ data: RegisteredProject.Inspection }),
    error: errors,
  }).annotateMerge(
    annotations(
      "inspect",
      "Inspect folder",
      "Read the branches a folder offers as the base of a repository, and the git host repository its origin points at.",
    ),
  ),
  HttpApiEndpoint.patch("registeredProject.update", "/api/experimental/registered-project/:registeredProjectID", {
    params,
    payload: UpdatePayload,
    success,
    error: errors,
  }).annotateMerge(
    annotations(
      "update",
      "Update registered project",
      "Change a project's name, description, repositories or models. Tasks that have not started follow its repositories.",
    ),
  ),
  HttpApiEndpoint.post("registeredProject.folder", "/api/experimental/registered-project/:registeredProjectID/folder", {
    params,
    success: Schema.Struct({ data: Schema.Struct({ directory: AbsolutePath }) }),
    error: errors,
  }).annotateMerge(
    annotations(
      "folder",
      "Create project folder",
      "Create the folder of a Session that leaves the checkouts of a project of several repositories as they are. It starts empty, and the agent adds a worktree of each repository its work changes.",
    ),
  ),
  HttpApiEndpoint.delete("registeredProject.delete", "/api/experimental/registered-project/:registeredProjectID", {
    params,
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(
    annotations(
      "delete",
      "Remove registered project",
      "Remove a project from the register. Its folders, Sessions and tasks stay.",
    ),
  ),
] as const
