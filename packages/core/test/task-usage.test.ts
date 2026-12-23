import path from "node:path"
import { describe, expect } from "bun:test"
import { eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Money } from "@opencode/schema/money"
import { Provider } from "@opencode/schema/provider"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionMessage } from "@opencode/schema/session-message"
import type { TokenUsage } from "@opencode/schema/token-usage"
import { BlobStore } from "@opencode/core/blob-store"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environment } from "@opencode/core/environment/index"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { Task } from "@opencode/core/task"
import { TaskTable } from "@opencode/core/task/sql"
import { Tool } from "@opencode/core/tool"
import { BoardTools } from "@opencode/core/tool/plugin/board"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { initRepo } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { tempLocationLayer } from "./fixture/location"
import { offlineModels } from "./fixture/models"
import { recordedSql } from "./fixture/recorded-sql"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity, toolNodeReplacements } from "./lib/tool"

const makeLayer = (replacements: LayerNode.Replacements = []) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Task.node,
      Session.node,
      Bus.node,
      Database.node,
      Project.node,
      Tool.node,
      Environment.node,
      BlobStore.node,
      FSUtil.node,
    ]),
    [
      Global.node.replace(tempGlobalLayer),
      Location.node.replace(tempLocationLayer),
      ...toolNodeReplacements(),
      offlineModels,
      ...replacements,
    ],
  )

const it = testEffect(makeLayer())

const modelRef = Model.Ref.make({
  providerID: Provider.ID.make("anthropic"),
  id: Model.ID.make("claude-sonnet"),
})

const tokens = (input: number, output: number, reasoning: number, read: number, write: number): TokenUsage.Info => ({
  input,
  output,
  reasoning,
  cache: { read, write },
})

const recordStep = (
  bus: Bus.Interface,
  sessionID: Session.ID,
  cost: number,
  usage: TokenUsage.Info,
) =>
  Effect.gen(function* () {
    const assistantMessageID = SessionMessage.ID.create()
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID,
      agent: Agent.ID.make("board-orchestrator"),
      model: modelRef,
      started: 1_700_000_000_000,
    })
    yield* bus.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID,
      finish: "stop",
      cost: Money.USD.make(cost),
      tokens: usage,
    })
  })

const recordUsage = (
  bus: Bus.Interface,
  sessionID: Session.ID,
  cost: number,
  usage: TokenUsage.Info,
  source: "title" | "compaction" | "generate" = "generate",
) =>
  bus.publish(SessionEvent.UsageRecorded, {
    sessionID,
    source,
    cost: Money.USD.make(cost),
    tokens: usage,
  })

const makeRepo = (name = "repo") =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped("opencode-task-usage-")
    const repo = path.join(dir.path, name)
    yield* Effect.promise(() => initRepo(repo))
    return repo
  })

describe("task usage aggregation", () => {
  it.live("proves parent session_v2 stores only its own usage while Task.get sums parent and subagent without double-counting", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db

      const task = yield* tasks.create({ directory: repo, title: "Parent and subagent proof" })
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(repo) }),
        metadata: { task: task.id },
      })
      yield* db.update(TaskTable).set({ session_id: parent.id }).where(eq(TaskTable.id, task.id)).run().pipe(Effect.orDie)
      const child = yield* sessions.create({ parentID: parent.id })

      yield* recordStep(bus, parent.id, 0.25, tokens(100, 40, 10, 200, 20))
      yield* recordUsage(bus, parent.id, 0.05, tokens(15, 5, 0, 10, 0), "title")
      yield* recordStep(bus, child.id, 0.75, tokens(300, 120, 50, 400, 80))

      const parentRow = yield* db
        .select()
        .from(SessionTable)
        .where(eq(SessionTable.id, parent.id))
        .get()
        .pipe(Effect.orDie)
      expect(parentRow?.cost).toBeCloseTo(0.3, 10)
      expect(parentRow?.tokens_input).toBe(115)
      expect(parentRow?.tokens_output).toBe(45)
      expect(parentRow?.tokens_reasoning).toBe(10)
      expect(parentRow?.tokens_cache_read).toBe(210)
      expect(parentRow?.tokens_cache_write).toBe(20)

      const fetched = yield* tasks.get(task.id)
      expect(fetched.usage).toEqual({
        cost: Money.USD.make(1.05),
        tokens: tokens(415, 165, 60, 610, 100),
      })
    }),
  )

  it.live("aggregates nested subagents (3+ levels), deduplicates overlapping links, and includes wiki/describe side sessions and their children", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db

      const task = yield* tasks.create({ directory: repo, title: "Deep tree with side sessions" })
      const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

      const root = yield* sessions.create({ location, metadata: { task: task.id } })
      // Level 1 child ALSO tagged with metadata.task to verify deduplication across parent_id and metadata.task.
      const planner = yield* sessions.create({ parentID: root.id, metadata: { task: task.id } })
      const explore = yield* sessions.create({ parentID: planner.id })
      const deepChild = yield* sessions.create({ parentID: explore.id })

      const wikiSession = yield* sessions.create({
        location,
        metadata: { task: task.id, purpose: "wiki" },
      })
      const describeSession = yield* sessions.create({
        location,
        metadata: { task: task.id, purpose: "describe" },
      })
      const describeChild = yield* sessions.create({ parentID: describeSession.id })

      yield* db
        .update(TaskTable)
        .set({ session_id: root.id, wiki_session_id: wikiSession.id })
        .where(eq(TaskTable.id, task.id))
        .run()
        .pipe(Effect.orDie)

      yield* recordUsage(bus, root.id, 0.1, tokens(10, 1, 2, 3, 4))
      yield* recordUsage(bus, planner.id, 0.2, tokens(20, 2, 3, 4, 5))
      yield* recordUsage(bus, explore.id, 0.3, tokens(30, 3, 4, 5, 6))
      yield* recordUsage(bus, deepChild.id, 0.4, tokens(40, 4, 5, 6, 7))
      yield* recordUsage(bus, wikiSession.id, 0.5, tokens(50, 5, 6, 7, 8))
      yield* recordUsage(bus, describeSession.id, 0.6, tokens(60, 6, 7, 8, 9))
      yield* recordUsage(bus, describeChild.id, 0.7, tokens(70, 7, 8, 9, 10))

      const expectedTokens = tokens(280, 28, 35, 42, 49)

      const withWikiColumn = yield* tasks.get(task.id)
      expect(withWikiColumn.usage?.cost).toBeCloseTo(2.8, 10)
      expect(withWikiColumn.usage?.tokens).toEqual(expectedTokens)

      // Clear wiki_session_id as WikiAgent does after finishing; metadata.task still links it.
      yield* db
        .update(TaskTable)
        .set({ wiki_session_id: null })
        .where(eq(TaskTable.id, task.id))
        .run()
        .pipe(Effect.orDie)

      const afterWikiCleared = yield* tasks.get(task.id)
      expect(afterWikiCleared.usage?.cost).toBeCloseTo(2.8, 10)
      expect(afterWikiCleared.usage?.tokens).toEqual(expectedTokens)

      const listed = yield* tasks.list({ directory: repo })
      expect(listed).toHaveLength(1)
      expect(listed[0]?.usage?.cost).toBeCloseTo(2.8, 10)
      expect(listed[0]?.usage?.tokens).toEqual(expectedTokens)
    }),
  )

  it.live("aggregates a direct task and its explore subagent", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db

      const task = yield* tasks.create({ directory: repo, title: "Direct task" })
      const directSession = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(repo) }),
      })
      const explore = yield* sessions.create({ parentID: directSession.id })
      yield* db
        .update(TaskTable)
        .set({ run: "direct", session_id: directSession.id })
        .where(eq(TaskTable.id, task.id))
        .run()
        .pipe(Effect.orDie)

      yield* recordUsage(bus, directSession.id, 0.4, tokens(500, 100, 25, 1000, 50))
      yield* recordUsage(bus, explore.id, 0.15, tokens(200, 60, 15, 300, 10))

      const fetched = yield* tasks.get(task.id)
      expect(fetched.run).toBe("direct")
      expect(fetched.usage?.cost).toBeCloseTo(0.55, 10)
      expect(fetched.usage?.tokens).toEqual(tokens(700, 160, 40, 1300, 60))
    }),
  )

  it.live("omits usage on a task that never started and leaves no usage key in encoded JSON", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service

      const task = yield* tasks.create({ directory: repo, title: "Untouched todo" })
      expect(task.status).toBe("todo")
      expect(task.usage).toBeUndefined()

      const encoded = Schema.encodeSync(Task.Info)(task)
      expect(Object.hasOwn(encoded, "usage")).toBe(false)

      const listed = yield* tasks.list({ directory: repo })
      expect(listed[0]?.usage).toBeUndefined()
      expect(Object.hasOwn(Schema.encodeSync(Task.Info)(listed[0]!), "usage")).toBe(false)
    }),
  )

  it.live("reports usage for a description-only session on a todo task without session_id", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service

      const task = yield* tasks.create({ directory: repo, title: "Described only" })
      const describeSession = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(repo) }),
        metadata: { task: task.id, purpose: "describe" },
      })
      yield* recordUsage(bus, describeSession.id, 0.12, tokens(250, 80, 12, 40, 5))

      const fetched = yield* tasks.get(task.id)
      expect(fetched.status).toBe("todo")
      expect(fetched.sessionID).toBeUndefined()
      expect(fetched.usage).toEqual({
        cost: Money.USD.make(0.12),
        tokens: tokens(250, 80, 12, 40, 5),
      })
    }),
  )

  it.live("preserves zero cost with non-zero tokens across all five token fields", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db

      const task = yield* tasks.create({ directory: repo, title: "Zero cost local model" })
      const session = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(repo) }),
      })
      yield* db
        .update(TaskTable)
        .set({ session_id: session.id })
        .where(eq(TaskTable.id, task.id))
        .run()
        .pipe(Effect.orDie)
      yield* recordUsage(bus, session.id, 0, tokens(111, 222, 333, 444, 555))

      const fetched = yield* tasks.get(task.id)
      expect(fetched.usage).toEqual({
        cost: Money.USD.zero,
        tokens: tokens(111, 222, 333, 444, 555),
      })
    }),
  )

  it.live("keeps two tasks isolated even with cross-task comment session_id and unrelated sessions", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db
      const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

      const taskA = yield* tasks.create({ directory: repo, title: "Task A" })
      const taskB = yield* tasks.create({ directory: repo, title: "Task B" })

      const sessionA = yield* sessions.create({ location, metadata: { task: taskA.id } })
      const childA = yield* sessions.create({ parentID: sessionA.id })
      const sessionB = yield* sessions.create({ location, metadata: { task: taskB.id } })
      const unrelated = yield* sessions.create({ location })

      yield* db.update(TaskTable).set({ session_id: sessionA.id }).where(eq(TaskTable.id, taskA.id)).run().pipe(Effect.orDie)
      yield* db.update(TaskTable).set({ session_id: sessionB.id }).where(eq(TaskTable.id, taskB.id)).run().pipe(Effect.orDie)

      // Comment on Task A authored by Task B's session must NOT link Task B's session to Task A.
      yield* tasks.comment(taskA.id, { body: "Cross-task note" }, { author: "agent", sessionID: sessionB.id })

      yield* recordUsage(bus, sessionA.id, 0.2, tokens(100, 20, 5, 10, 2))
      yield* recordUsage(bus, childA.id, 0.3, tokens(50, 15, 3, 20, 1))
      yield* recordUsage(bus, sessionB.id, 4.5, tokens(9000, 2000, 500, 1000, 200))
      yield* recordUsage(bus, unrelated.id, 99.0, tokens(50000, 10000, 5000, 20000, 1000))

      const fetchedA = yield* tasks.get(taskA.id)
      const fetchedB = yield* tasks.get(taskB.id)
      expect(fetchedA.usage?.cost).toBeCloseTo(0.5, 10)
      expect(fetchedA.usage?.tokens).toEqual(tokens(150, 35, 8, 30, 3))
      expect(fetchedB.usage?.cost).toBeCloseTo(4.5, 10)
      expect(fetchedB.usage?.tokens).toEqual(tokens(9000, 2000, 500, 1000, 200))

      const listed = yield* tasks.list({ directory: repo })
      const byID = new Map(listed.map((item) => [item.id, item]))
      expect(byID.get(taskA.id)?.usage?.cost).toBeCloseTo(0.5, 10)
      expect(byID.get(taskA.id)?.usage?.tokens).toEqual(tokens(150, 35, 8, 30, 3))
      expect(byID.get(taskB.id)?.usage?.cost).toBeCloseTo(4.5, 10)
      expect(byID.get(taskB.id)?.usage?.tokens).toEqual(tokens(9000, 2000, 500, 1000, 200))
    }),
  )

  it.live("handles deleted sessions gracefully both with and without surviving sessions", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db
      const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

      const taskGone = yield* tasks.create({ directory: repo, title: "Deleted session only" })
      const goneSession = yield* sessions.create({ location, metadata: { task: taskGone.id } })
      yield* db
        .update(TaskTable)
        .set({ session_id: goneSession.id })
        .where(eq(TaskTable.id, taskGone.id))
        .run()
        .pipe(Effect.orDie)
      yield* recordUsage(bus, goneSession.id, 1.0, tokens(500, 100, 0, 0, 0))
      yield* sessions.remove(goneSession.id)

      const taskPartial = yield* tasks.create({ directory: repo, title: "Deleted root with surviving describe session" })
      const root = yield* sessions.create({ location, metadata: { task: taskPartial.id } })
      const child = yield* sessions.create({ parentID: root.id })
      const survivingDescribe = yield* sessions.create({
        location,
        metadata: { task: taskPartial.id, purpose: "describe" },
      })
      yield* db
        .update(TaskTable)
        .set({ session_id: root.id })
        .where(eq(TaskTable.id, taskPartial.id))
        .run()
        .pipe(Effect.orDie)

      yield* recordUsage(bus, root.id, 10.0, tokens(9000, 1000, 0, 0, 0))
      yield* recordUsage(bus, child.id, 0.35, tokens(120, 40, 10, 50, 5))
      yield* recordUsage(bus, survivingDescribe.id, 0.15, tokens(80, 20, 5, 10, 2))
      // Session.remove cascades to children, leaving only the independent describe side session.
      yield* sessions.remove(root.id)

      const taskOrphan = yield* tasks.create({ directory: repo, title: "Deleted root with orphaned child row" })
      const orphanRoot = yield* sessions.create({ location, metadata: { task: taskOrphan.id } })
      const orphanChild = yield* sessions.create({ parentID: orphanRoot.id })
      yield* db
        .update(TaskTable)
        .set({ session_id: orphanRoot.id })
        .where(eq(TaskTable.id, taskOrphan.id))
        .run()
        .pipe(Effect.orDie)
      yield* recordUsage(bus, orphanRoot.id, 5.0, tokens(5000, 500, 0, 0, 0))
      yield* recordUsage(bus, orphanChild.id, 0.35, tokens(120, 40, 10, 50, 5))
      yield* db.delete(SessionTable).where(eq(SessionTable.id, orphanRoot.id)).run().pipe(Effect.orDie)

      const fetchedGone = yield* tasks.get(taskGone.id)
      expect(fetchedGone.usage).toBeUndefined()

      const fetchedPartial = yield* tasks.get(taskPartial.id)
      expect(fetchedPartial.usage?.cost).toBeCloseTo(0.15, 10)
      expect(fetchedPartial.usage?.tokens).toEqual(tokens(80, 20, 5, 10, 2))

      const fetchedOrphan = yield* tasks.get(taskOrphan.id)
      expect(fetchedOrphan.usage?.cost).toBeCloseTo(0.35, 10)
      expect(fetchedOrphan.usage?.tokens).toEqual(tokens(120, 40, 10, 50, 5))

      const listed = yield* tasks.list({ directory: repo })
      const byID = new Map(listed.map((item) => [item.id, item]))
      expect(byID.get(taskGone.id)?.usage).toBeUndefined()
      expect(byID.get(taskPartial.id)?.usage?.cost).toBeCloseTo(0.15, 10)
      expect(byID.get(taskPartial.id)?.usage?.tokens).toEqual(tokens(80, 20, 5, 10, 2))
      expect(byID.get(taskOrphan.id)?.usage?.cost).toBeCloseTo(0.35, 10)
      expect(byID.get(taskOrphan.id)?.usage?.tokens).toEqual(tokens(120, 40, 10, 50, 5))
    }),
  )

  it.live("runs a constant number of SQL queries for Task.list regardless of task count", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const sql = recordedSql()
      const recordedLayer = makeLayer([Database.node.replace(Database.configuredClient(sql.layer))])

      yield* Effect.gen(function* () {
        const tasks = yield* Task.Service
        const sessions = yield* Session.Service
        const bus = yield* Bus.Service
        const db = (yield* Database.Service).db
        const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

        const seedTask = (index: number) =>
          Effect.gen(function* () {
            const task = yield* tasks.create({ directory: repo, title: `Task ${index}` })
            const root = yield* sessions.create({ location, metadata: { task: task.id } })
            const child = yield* sessions.create({ parentID: root.id })
            const grandchild = yield* sessions.create({ parentID: child.id })
            const describe = yield* sessions.create({ location, metadata: { task: task.id, purpose: "describe" } })
            yield* db
              .update(TaskTable)
              .set({ session_id: root.id })
              .where(eq(TaskTable.id, task.id))
              .run()
              .pipe(Effect.orDie)
            yield* recordUsage(bus, root.id, 0.1 * index, tokens(10 * index, 1, 0, 0, 0))
            yield* recordUsage(bus, grandchild.id, 0.2 * index, tokens(20 * index, 2, 0, 0, 0))
            yield* recordUsage(bus, describe.id, 0.05 * index, tokens(5 * index, 1, 0, 0, 0))
            return task
          })

        yield* seedTask(1)

        sql.statements.length = 0
        const oneByDir = yield* tasks.list({ directory: repo })
        const dirQueriesForOne = sql.statements.length
        expect(oneByDir).toHaveLength(1)

        sql.statements.length = 0
        const oneAll = yield* tasks.list({})
        const allQueriesForOne = sql.statements.length
        expect(oneAll).toHaveLength(1)

        yield* Effect.forEach([2, 3, 4, 5, 6, 7, 8], seedTask, { discard: true })

        sql.statements.length = 0
        const eightByDir = yield* tasks.list({ directory: repo })
        const dirQueriesForEight = sql.statements.length
        expect(eightByDir).toHaveLength(8)

        sql.statements.length = 0
        const eightAll = yield* tasks.list({})
        const allQueriesForEight = sql.statements.length
        expect(eightAll).toHaveLength(8)

        expect(dirQueriesForEight).toBe(dirQueriesForOne)
        expect(allQueriesForEight).toBe(allQueriesForOne)
        expect(eightByDir[7]?.usage?.cost).toBeCloseTo(0.35 * 8, 10)
        expect(eightByDir[7]?.usage?.tokens.input).toBe(35 * 8)
      }).pipe(Effect.provide(recordedLayer))
    }),
  )

  it.live("exposes usage in board.task_get output and content without printing $0.00 when cost is zero", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db
      const registry = yield* Tool.Service
      const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

      yield* registerToolPlugin(BoardTools.Plugin)

      const caller = yield* sessions.create({ location })

      const paidTask = yield* tasks.create({ directory: repo, title: "Paid task" })
      const paidSession = yield* sessions.create({ location, metadata: { task: paidTask.id } })
      yield* db
        .update(TaskTable)
        .set({ session_id: paidSession.id })
        .where(eq(TaskTable.id, paidTask.id))
        .run()
        .pipe(Effect.orDie)
      yield* recordUsage(bus, paidSession.id, 1.25, tokens(100, 200, 50, 300, 40))

      const freeTask = yield* tasks.create({ directory: repo, title: "Free task" })
      const freeSession = yield* sessions.create({ location, metadata: { task: freeTask.id } })
      yield* db
        .update(TaskTable)
        .set({ session_id: freeSession.id })
        .where(eq(TaskTable.id, freeTask.id))
        .run()
        .pipe(Effect.orDie)
      yield* recordUsage(bus, freeSession.id, 0, tokens(11, 22, 33, 44, 55))

      const untouchedTask = yield* tasks.create({ directory: repo, title: "Untouched task" })

      const callGet = (id: Task.ID) =>
        executeTool(registry, {
          sessionID: caller.id,
          ...toolIdentity,
          call: { type: "tool-call", id: `call-${id}`, name: "board_task_get", input: { id } },
        })

      const paidResult = yield* callGet(paidTask.id)
      expect(paidResult.status).toBe("completed")
      expect(paidResult.output?.usage).toEqual({
        cost: Money.USD.make(1.25),
        tokens: tokens(100, 200, 50, 300, 40),
      })
      const paidText = paidResult.content?.map((part) => (part.type === "text" ? part.text : "")).join("\n") ?? ""
      expect(paidText).toContain("Usage:")
      expect(paidText).toContain("$1.25")
      expect(paidText).toContain("100")
      expect(paidText).toContain("200")
      expect(paidText).toContain("50")
      expect(paidText).toContain("300")
      expect(paidText).toContain("40")

      const freeResult = yield* callGet(freeTask.id)
      expect(freeResult.status).toBe("completed")
      expect(freeResult.output?.usage).toEqual({
        cost: Money.USD.zero,
        tokens: tokens(11, 22, 33, 44, 55),
      })
      const freeText = freeResult.content?.map((part) => (part.type === "text" ? part.text : "")).join("\n") ?? ""
      expect(freeText).toContain("Usage:")
      expect(freeText).not.toContain("$0.00")
      expect(freeText).not.toContain("$0")
      expect(freeText).toContain("11")
      expect(freeText).toContain("22")
      expect(freeText).toContain("33")
      expect(freeText).toContain("44")
      expect(freeText).toContain("55")

      const untouchedResult = yield* callGet(untouchedTask.id)
      expect(untouchedResult.status).toBe("completed")
      expect(untouchedResult.output?.usage).toBeUndefined()
      const untouchedText =
        untouchedResult.content?.map((part) => (part.type === "text" ? part.text : "")).join("\n") ?? ""
      expect(untouchedText).not.toContain("Usage:")
    }),
  )

  it.live("ignores malformed or non-object session metadata when computing task usage", () =>
    Effect.gen(function* () {
      const repo = yield* makeRepo()
      const tasks = yield* Task.Service
      const sessions = yield* Session.Service
      const bus = yield* Bus.Service
      const db = (yield* Database.Service).db
      const location = Location.Ref.make({ directory: AbsolutePath.make(repo) })

      const task = yield* tasks.create({ directory: repo, title: "Resilient task" })
      const root = yield* sessions.create({ location, metadata: { task: task.id } })
      yield* db.update(TaskTable).set({ session_id: root.id }).where(eq(TaskTable.id, task.id)).run().pipe(Effect.orDie)
      yield* recordUsage(bus, root.id, 0.5, tokens(100, 50, 10, 20, 5))

      const badJson = yield* sessions.create({ location })
      const nonObject = yield* sessions.create({ location })
      yield* db
        .run(sql`UPDATE session_v2 SET metadata = ${"{malformed"} WHERE id = ${badJson.id}`)
        .pipe(Effect.orDie)
      yield* db
        .run(sql`UPDATE session_v2 SET metadata = ${"[1,2,3]"} WHERE id = ${nonObject.id}`)
        .pipe(Effect.orDie)

      const fetched = yield* tasks.get(task.id)
      expect(fetched.usage?.cost).toBeCloseTo(0.5, 10)
      expect(fetched.usage?.tokens).toEqual(tokens(100, 50, 10, 20, 5))

      const listed = yield* tasks.list({ directory: repo })
      expect(listed).toHaveLength(1)
      expect(listed[0]?.usage?.cost).toBeCloseTo(0.5, 10)
    }),
  )
})
