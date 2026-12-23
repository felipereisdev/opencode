export * as SessionTurn from "./turn.js"

import { Effect, Schema } from "effect"
import type { Session } from "../session.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"

export class Failed extends Schema.TaggedError<Failed>()("SessionTurn.Failed", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

export interface Input {
  readonly text: string
  readonly files?: ReadonlyArray<{ readonly uri: string; readonly name: string }>
  readonly metadata: Record<string, unknown>
}

/** Drives Sessions nobody watches: the server prompts them and reads what they ended with. */
export const make = (sessions: Session.Interface) => {
  /** Why the Session's last turn failed or was interrupted, if it did. */
  const outcome = (sessionID: SessionSchema.ID) =>
    Effect.gen(function* () {
      const session = yield* sessions.get(sessionID).pipe(Effect.orDie)
      if (session.outcome !== "failed" && session.outcome !== "interrupted") return undefined
      const [last] = yield* sessions
        .messages({ sessionID, type: "idle", order: "desc", limit: 1 })
        .pipe(Effect.orElseSucceed((): SessionMessage.Info[] => []))
      const detail = last && "error" in last && last.error ? `: ${last.error.message}` : ""
      return `${session.outcome}${detail}`
    })

  /** Sends one prompt and waits for the Session to finish it, failing with the Session's own error after `label`. */
  const run = Effect.fn("SessionTurn.run")(function* (sessionID: SessionSchema.ID, label: string, input: Input) {
    yield* sessions
      .prompt({
        sessionID,
        text: input.text,
        files: input.files?.length ? [...input.files] : undefined,
        metadata: input.metadata,
      })
      .pipe(Effect.mapError((error) => new Failed({ reason: `Prompt: ${String(error)}` })))
    yield* sessions.wait(sessionID).pipe(Effect.orDie)
    const ended = yield* outcome(sessionID)
    if (ended) return yield* new Failed({ reason: `${label} ${ended}` })
  })

  /** The text of the Session's latest assistant message. */
  const lastText = (sessionID: SessionSchema.ID) =>
    sessions.messages({ sessionID, type: "assistant", order: "desc", limit: 1 }).pipe(
      Effect.map(([last]) =>
        last && last.type === "assistant"
          ? last.content
              .flatMap((part) => (part.type === "text" ? [part.text] : []))
              .join("\n")
              .trim()
          : "",
      ),
      Effect.orElseSucceed(() => ""),
    )

  return { outcome, run, lastText }
}
