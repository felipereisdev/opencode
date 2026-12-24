import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { statics } from "./schema.js"

export const RegisteredProjectID = Schema.String.check(Schema.isStartingWith("rpj_")).pipe(
  Schema.brand("RegisteredProject.ID"),
  Schema.annotate({ identifier: "RegisteredProject.ID" }),
  statics((schema) => ({
    create: () => schema.make("rpj_" + ascending()),
  })),
)
export type RegisteredProjectID = typeof RegisteredProjectID.Type
