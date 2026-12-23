import { describe, expect, test } from "bun:test"
import { DateTime, Schema } from "effect"
import { ProjectID } from "../src/project-id.js"
import { Task } from "../src/task.js"

const baseInfo = {
  id: Task.ID.create(),
  projectID: ProjectID.make("prj_test"),
  directory: "/repo",
  repositories: [],
  title: "Add task kind",
  status: "todo" as const,
  stages: Task.pendingStages,
  position: 0,
  subtasks: [],
  dependsOn: [],
  comments: 0,
  attachments: 0,
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
}

describe("Task.Kind schema contract", () => {
  test("accepts feature, improvement, and bug with stable identifier Task.Kind", () => {
    expect(Schema.resolveAnnotations(Task.Kind)?.identifier).toBe("Task.Kind")
    const decode = Schema.decodeUnknownSync(Task.Kind)
    expect(decode("feature")).toBe("feature")
    expect(decode("improvement")).toBe("improvement")
    expect(decode("bug")).toBe("bug")
    expect(() => decode("chore")).toThrow()
    expect(() => decode("")).toThrow()
    expect(() => decode(null)).toThrow()
    expect(() => decode(123)).toThrow()
  })

  test("Task.Info supports optional kind and omits undefined on encode", () => {
    const decode = Schema.decodeUnknownSync(Task.Info)
    const encode = Schema.encodeSync(Task.Info)
    const wire = {
      ...baseInfo,
      time: { created: 0, updated: 0 },
    }

    const withoutKind = decode(wire)
    expect(withoutKind.kind).toBeUndefined()
    expect(encode({ ...baseInfo, kind: undefined })).not.toHaveProperty("kind")

    for (const kind of ["feature", "improvement", "bug"] as const) {
      const decoded = decode({ ...wire, kind })
      expect(decoded.kind).toBe(kind)
      expect(encode(decoded).kind).toBe(kind)
    }

    expect(() => decode({ ...wire, kind: "chore" })).toThrow()
  })

  test("Task.CreateInput accepts valid kinds or omission and rejects null or unknown values", () => {
    const decode = Schema.decodeUnknownSync(Task.CreateInput)
    expect(decode({ directory: "/repo", title: "Plain" }).kind).toBeUndefined()
    for (const kind of ["feature", "improvement", "bug"] as const) {
      expect(decode({ directory: "/repo", title: "Typed", kind }).kind).toBe(kind)
    }
    expect(() => decode({ directory: "/repo", title: "Bad", kind: "chore" })).toThrow()
    expect(() => decode({ directory: "/repo", title: "Null", kind: null })).toThrow()
  })

  test("Task.UpdateInput accepts valid kinds, null to clear, or omission and rejects unknown values", () => {
    const decode = Schema.decodeUnknownSync(Task.UpdateInput)
    expect(decode({})).toEqual({})
    expect(decode({ kind: null })).toEqual({ kind: null })
    for (const kind of ["feature", "improvement", "bug"] as const) {
      expect(decode({ kind })).toEqual({ kind })
    }
    expect(() => decode({ kind: "epic" })).toThrow()
  })
})
