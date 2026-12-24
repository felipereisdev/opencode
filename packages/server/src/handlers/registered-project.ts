import { RegisteredProject } from "@opencode/core/registered-project"
import { InvalidRequestError, RegisteredProjectNotFoundError } from "@opencode/protocol/errors"
import type { CreatePayload, InspectQuery, UpdatePayload } from "@opencode/protocol/groups/registered-project"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"

/** `registeredProject.*` in the `server.experimental` group. */
export const makeRegisteredProject = Effect.gen(function* () {
  const registry = yield* RegisteredProject.Service
  return {
    list: () => registry.list.pipe(Effect.map((data) => ({ data }))),
    create: (payload: CreatePayload) =>
      registry.create(payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    inspect: (query: InspectQuery) =>
      registry.inspect(query.directory).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    update: (id: RegisteredProject.ID, payload: UpdatePayload) =>
      registry.update(id, payload).pipe(
        Effect.map((data) => ({ data })),
        mapErrors,
      ),
    folder: (id: RegisteredProject.ID) =>
      registry.folder(id).pipe(
        Effect.map((directory) => ({ data: { directory } })),
        mapErrors,
      ),
    remove: (id: RegisteredProject.ID) =>
      registry.remove(id).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapErrors),
  }
})

function mapErrors<A>(effect: Effect.Effect<A, RegisteredProject.NotFoundError | RegisteredProject.InvalidError>) {
  return effect.pipe(
    Effect.catchTags({
      "RegisteredProject.NotFoundError": (error) =>
        Effect.fail(
          new RegisteredProjectNotFoundError({
            registeredProjectID: error.registeredProjectID,
            message: error.message,
          }),
        ),
      "RegisteredProject.InvalidError": (error) =>
        Effect.fail(new InvalidRequestError({ message: error.message, kind: "registered-project" })),
    }),
  )
}
