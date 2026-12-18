import { Task } from "@opencode/core/task"
import { InvalidRequestError, TaskNotFoundError } from "@opencode/protocol/errors"
import type { CreatePayload, ListQuery, UpdatePayload } from "@opencode/protocol/groups/task"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"

/** `task.*` in the `server.experimental` group. */
export const makeTask = Effect.gen(function* () {
  const tasks = yield* Task.Service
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
    start: (id: Task.ID) =>
      tasks.start(id).pipe(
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
