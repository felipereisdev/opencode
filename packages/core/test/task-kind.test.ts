import fs from "node:fs/promises"
import path from "node:path"
import { describe, expect } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { eq, sql } from "drizzle-orm"
import { Effect, Layer } from "effect"
import { BlobStore } from "@opencode/core/blob-store"
import { Database } from "@opencode/core/database/database"
import { EffectDrizzleSqlite } from "@opencode/core/database/drizzle"
import { DatabaseMigration } from "@opencode/core/database/migration"
import { migrations } from "@opencode/core/database/migration.gen"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { Task } from "@opencode/core/task"
import { pendingStages } from "@opencode/schema/task"
import { TaskTable } from "@opencode/core/task/sql"
import { Tool } from "@opencode/core/tool"
import { BoardTools } from "@opencode/core/tool/plugin/board"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { initRepo } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const unusedLocations = Layer.effect(
  LocationServiceMap.Service,
  makeLocationServiceMap<never>(() => Layer.unwrap(Effect.die("unused"))),
)

const localEnvironment = Layer.succeed(
  Environment.Service,
  Environment.make(Environment.localID, Environment.makeMemoryDriver(), { local: true }),
)

const makeTaskLayer = (dbPath: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Task.node, Database.node, Session.node, BlobStore.node, FSUtil.node]),
    [
      Database.node.replace(Database.configured({ path: dbPath })),
      Global.node.replace(tempGlobalLayer),
      LocationServiceMap.node.replace(unusedLocations),
    ],
  )

const makeBoardToolLayer = (dbPath: string) =>
  Layer.mergeAll(
    makeTaskLayer(dbPath),
    AppNodeBuilder.build(Tool.node, toolNodeReplacements()),
    localEnvironment,
  )

const makeRepo = Effect.gen(function* () {
  const dir = (yield* tmpdirScoped("opencode-task-kind-")).path
  const repo = path.join(dir, "repo")
  yield* Effect.promise(() => fs.mkdir(repo, { recursive: true }))
  yield* Effect.promise(() => initRepo(repo))
  return { dir, repo, dbPath: path.join(dir, "opencode.db") }
})

describe("Task.kind persistence, migration, and board tools", () => {
  it.live("creates, updates, clears, and allows editing kind while running", () =>
    Effect.gen(function* () {
      const { repo, dbPath } = yield* makeRepo

      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const database = yield* Database.Service

        const plain = yield* tasks.create({ directory: repo, title: "Plain task" })
        const feature = yield* tasks.create({ directory: repo, title: "Feature task", kind: "feature" })
        const improvement = yield* tasks.create({ directory: repo, title: "Improvement task", kind: "improvement" })
        const bug = yield* tasks.create({ directory: repo, title: "Bug task", kind: "bug" })

        expect(plain.kind).toBeUndefined()
        expect(feature.kind).toBe("feature")
        expect(improvement.kind).toBe("improvement")
        expect(bug.kind).toBe("bug")

        // Omitting kind leaves it unchanged; setting kind updates it; null clears it.
        const renamed = yield* tasks.update(feature.id, { title: "Renamed feature" })
        expect(renamed.kind).toBe("feature")

        const changed = yield* tasks.update(feature.id, { kind: "improvement" })
        expect(changed.kind).toBe("improvement")

        const cleared = yield* tasks.update(changed.id, { kind: null })
        expect(cleared.kind).toBeUndefined()

        // Changing and clearing kind is allowed while a task is running.
        yield* database.db
          .update(TaskTable)
          .set({ status: "running" })
          .where(eq(TaskTable.id, bug.id))
          .run()
          .pipe(Effect.orDie)

        const runningChanged = yield* tasks.update(bug.id, { kind: "feature" })
        expect(runningChanged.status).toBe("running")
        expect(runningChanged.kind).toBe("feature")

        const runningCleared = yield* tasks.update(bug.id, { kind: null })
        expect(runningCleared.status).toBe("running")
        expect(runningCleared.kind).toBeUndefined()

        const listed = yield* tasks.list({ directory: repo })
        expect(listed.map((entry) => ({ id: entry.id, kind: entry.kind }))).toEqual([
          { id: plain.id, kind: undefined },
          { id: feature.id, kind: undefined },
          { id: improvement.id, kind: "improvement" },
          { id: bug.id, kind: undefined },
        ])
      }).pipe(Effect.provide(makeTaskLayer(dbPath)), Effect.scoped)
    }),
  )

  it.live("persists kind across closing and reopening the database", () =>
    Effect.gen(function* () {
      const { repo, dbPath } = yield* makeRepo

      const ids = yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const first = yield* tasks.create({ directory: repo, title: "First", kind: "feature" })
        const second = yield* tasks.create({ directory: repo, title: "Second", kind: "bug" })
        const third = yield* tasks.create({ directory: repo, title: "Third" })
        const fourth = yield* tasks.create({ directory: repo, title: "Fourth", kind: "improvement" })
        const fifth = yield* tasks.create({ directory: repo, title: "Fifth", kind: "bug" })
        yield* tasks.update(second.id, { kind: "improvement" })
        yield* tasks.update(fourth.id, { kind: null })
        return { first: first.id, second: second.id, third: third.id, fourth: fourth.id, fifth: fifth.id }
      }).pipe(Effect.provide(makeTaskLayer(dbPath)), Effect.scoped)

      // Reopen the same SQLite database in a fresh scoped runtime (server restart simulation).
      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        expect((yield* tasks.get(ids.first)).kind).toBe("feature")
        expect((yield* tasks.get(ids.second)).kind).toBe("improvement")
        expect((yield* tasks.get(ids.third)).kind).toBeUndefined()
        expect((yield* tasks.get(ids.fourth)).kind).toBeUndefined()
        expect((yield* tasks.get(ids.fifth)).kind).toBe("bug")
      }).pipe(Effect.provide(makeTaskLayer(dbPath)), Effect.scoped)
    }),
  )

  it.live("migrates a pre-task_kind database and loads existing tasks with kind undefined", () =>
    Effect.gen(function* () {
      const { dir, repo, dbPath } = yield* makeRepo
      const kindIndex = migrations.findIndex((entry) => entry.id.endsWith("_task_kind"))
      expect(kindIndex).toBeGreaterThan(0)

      const existingID = Task.ID.create()
      const stages = JSON.stringify(pendingStages)

      // Build a database migrated only up to the migration just before task_kind, with an existing task row.
      yield* Effect.gen(function* () {
        const db = yield* EffectDrizzleSqlite.makeWithDefaults()
        yield* DatabaseMigration.applyOnly(db, migrations.slice(0, kindIndex))
        yield* db.run(sql`
          INSERT INTO task (id, project_id, directory, title, status, stages, position, time_created, time_updated)
          VALUES (${existingID}, 'prj_legacy', ${repo}, 'Legacy task', 'todo', ${stages}, 0, 1000, 1000)
        `)
      }).pipe(
        Effect.provideService(Global.Service, Global.make({ data: path.join(dir, "pre-data") })),
        Effect.provide(SqliteClient.layer({ filename: dbPath, disableWAL: true })),
        Effect.scoped,
      )

      // Reopen via Database.layer (applies the pending task_kind migration) and read through Task.Service.
      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const loaded = yield* tasks.get(existingID)
        expect(loaded.title).toBe("Legacy task")
        expect(loaded.kind).toBeUndefined()

        const updated = yield* tasks.update(existingID, { kind: "bug" })
        expect(updated.kind).toBe("bug")
      }).pipe(Effect.provide(makeTaskLayer(dbPath)), Effect.scoped)
    }),
  )

  it.live("exposes kind through board.task_create, board.task_update, board.task_list, and board.task_get", () =>
    Effect.gen(function* () {
      const { repo, dbPath } = yield* makeRepo

      yield* Effect.gen(function* () {
        const sessions = yield* Session.Service
        const registry = yield* Tool.Service
        yield* registerToolPlugin(BoardTools.Plugin)

        const session = yield* sessions.create({ location: Location.Ref.make({ directory: AbsolutePath.make(repo) }) })
        const call = (name: string, input: Record<string, unknown>) =>
          executeTool(registry, {
            sessionID: session.id,
            ...toolIdentity,
            call: { type: "tool-call", id: `call-${name}-${Math.random()}`, name, input },
          })

        const created = yield* call("board_task_create", { title: "Fix crash", kind: "bug" })
        expect(created.status).toBe("completed")
        expect(created.output).toMatchObject({ title: "Fix crash", kind: "bug" })
        const createdText = created.content?.[0]?.type === "text" ? created.content[0].text : ""
        expect(createdText).toContain("bug")

        const plain = yield* call("board_task_create", { title: "Unclassified" })
        expect(plain.status).toBe("completed")
        expect(plain.output.kind).toBeUndefined()
        const plainText = plain.content?.[0]?.type === "text" ? plain.content[0].text : ""
        expect(plainText).not.toContain("undefined")

        const id = created.output.id as string

        const fetched = yield* call("board_task_get", { id })
        expect(fetched.status).toBe("completed")
        expect(fetched.output.task).toMatchObject({ id, kind: "bug" })
        const fetchedText = fetched.content?.[0]?.type === "text" ? fetched.content[0].text : ""
        expect(fetchedText).toContain("bug")

        const listed = yield* call("board_task_list", {})
        expect(listed.status).toBe("completed")
        expect(listed.output.tasks).toEqual([
          expect.objectContaining({ id, kind: "bug" }),
          expect.objectContaining({ id: plain.output.id, title: "Unclassified" }),
        ])
        expect(listed.output.tasks[1].kind).toBeUndefined()
        const listedText = listed.content?.[0]?.type === "text" ? listed.content[0].text : ""
        expect(listedText).toContain("bug")

        const updated = yield* call("board_task_update", { id, kind: "improvement" })
        expect(updated.status).toBe("completed")
        expect(updated.output).toMatchObject({ id, kind: "improvement" })
        const updatedText = updated.content?.[0]?.type === "text" ? updated.content[0].text : ""
        expect(updatedText).toContain("improvement")

        const cleared = yield* call("board_task_update", { id, kind: null })
        expect(cleared.status).toBe("completed")
        expect(cleared.output.kind).toBeUndefined()

        const afterClear = yield* call("board_task_get", { id })
        expect(afterClear.status).toBe("completed")
        expect(afterClear.output.task.kind).toBeUndefined()
      }).pipe(Effect.provide(makeBoardToolLayer(dbPath)), Effect.scoped)
    }),
  )
})
