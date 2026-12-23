export * as WikiScan from "./scan.js"

import { Clock, Context, DateTime, Effect, FiberMap, Layer, Schema, Semaphore } from "effect"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import type { ProjectID } from "@opencode/schema/project-id"
import { SessionID } from "@opencode/schema/session-id"
import type { Scan } from "@opencode/schema/wiki"
import { Flag } from "../flag.js"
import { KV } from "../kv.js"
import { LocationServiceMap } from "../location-services.js"
import { Project } from "../project.js"
import { AbsolutePath } from "../schema.js"
import { Session } from "../session.js"
import { SessionTurn } from "../session/turn.js"
import { Task } from "../task.js"
import { Wiki } from "../wiki.js"
import { WikiAgent } from "./agent.js"

export interface Interface {
  /** The project's last scan, if it ever had one. */
  readonly get: (projectID: ProjectID) => Effect.Effect<Scan | undefined>
  /** Starts a scan in the background; one runs at a time per project. */
  readonly start: (projectID: ProjectID) => Effect.Effect<Scan, Wiki.InvalidError>
  /** Goes on with the scans a restart cut short. */
  readonly resume: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/WikiScan") {}

const PREFIX = "wiki:scan:"

const Stored = Schema.Struct({
  state: Schema.Literals(["running", "done", "failed"]),
  sessionID: SessionID,
  summary: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  started: Schema.Finite,
  ended: Schema.optionalKey(Schema.Finite),
})
type Stored = typeof Stored.Type
const isStored = Schema.is(Stored)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const kv = yield* KV.Service
    const projects = yield* Project.Service
    const sessions = yield* Session.Service
    const tasks = yield* Task.Service
    const wiki = yield* Wiki.Service
    const locations = yield* LocationServiceMap.Service
    const turns = SessionTurn.make(sessions)
    const running = yield* FiberMap.make<ProjectID>()
    const starting = yield* Semaphore.make(1)

    const stored = (projectID: ProjectID) =>
      kv.get(PREFIX + projectID).pipe(Effect.map((value) => (isStored(value) ? value : undefined)))

    const toScan = (scan: Stored) =>
      wiki.proposedBy(scan.sessionID).pipe(
        Effect.map(
          (proposals): Scan => ({
            state: scan.state,
            sessionID: scan.sessionID,
            proposals: proposals.length,
            summary: scan.summary,
            error: scan.error,
            time: {
              started: DateTime.makeUnsafe(scan.started),
              ended: scan.ended === undefined ? undefined : DateTime.makeUnsafe(scan.ended),
            },
          }),
        ),
      )

    const get = Effect.fn("WikiScan.get")(function* (projectID: ProjectID) {
      const scan = yield* stored(projectID)
      return scan && (yield* toScan(scan))
    })

    /** Reads the project to the end and records how it went. */
    const read = (projectID: ProjectID, scan: Stored, text: string) =>
      Effect.gen(function* () {
        const end = (result: Pick<Stored, "state" | "summary" | "error">) =>
          Effect.flatMap(Clock.currentTimeMillis, (ended) => kv.set(PREFIX + projectID, { ...scan, ...result, ended }))
        yield* turns
          .run(scan.sessionID, "The wiki agent", { text, metadata: { source: "wiki", purpose: "wiki-scan" } })
          .pipe(
            Effect.andThen(turns.lastText(scan.sessionID)),
            Effect.flatMap((summary) => end({ state: "done", summary })),
            Effect.catchTag("SessionTurn.Failed", (error) => end({ state: "failed", error: error.reason })),
            Effect.catchDefect((defect) => end({ state: "failed", error: String(defect) })),
          )
      })

    const start = Effect.fn("WikiScan.start")(function* (projectID: ProjectID) {
      return yield* starting.withPermit(
        Effect.gen(function* () {
          if (yield* FiberMap.has(running, projectID))
            return yield* new Wiki.InvalidError({ reason: "A scan of this project is already running" })
          const project = (yield* projects.list({ archived: true })).find((item) => item.id === projectID)
          if (!project) return yield* new Wiki.InvalidError({ reason: `Project not found: ${projectID}` })
          const directory = AbsolutePath.make(project.canonical)
          const enabled = yield* Flag.enabled("wiki_proactive").pipe(
            Effect.provide(locations.get(LocationServiceMap.canonical({ directory }))),
            Effect.catchCause(() => Effect.succeed(false)),
          )
          if (!enabled)
            return yield* new Wiki.InvalidError({ reason: "Scanning needs the wiki_proactive flag on for this project" })
          const name = project.name ?? directory.split(/[\\/]/).findLast(Boolean) ?? directory
          const models = Task.mergeModels(
            yield* tasks.settings,
            yield* tasks.projectSettings(projectID).pipe(
              Effect.mapError((error) => new Wiki.InvalidError({ reason: error.message })),
            ),
          )
          const text = WikiAgent.scan({
            project: name,
            pages: yield* wiki.list(projectID),
            pending: yield* wiki.proposals(projectID, "pending"),
            rejected: yield* wiki.proposals(projectID, "rejected"),
          })
          const session = yield* sessions
            .create({
              title: `Wiki scan: ${name}`,
              agent: WikiAgent.SCAN_ID,
              model: Task.wikiModel(models),
              metadata: { purpose: "wiki-scan" },
              location: { directory },
            })
            .pipe(Effect.mapError((error) => new Wiki.InvalidError({ reason: `Session: ${error.message}` })))
          const scan: Stored = {
            state: "running",
            sessionID: session.id,
            started: yield* Clock.currentTimeMillis,
          }
          yield* kv.set(PREFIX + projectID, scan)
          yield* FiberMap.run(running, projectID, read(projectID, scan, text))
          return yield* toScan(scan)
        }),
      )
    })

    const resume = Effect.gen(function* () {
      for (const entry of yield* KV.scanAll(kv, PREFIX)) {
        if (!isStored(entry.value) || entry.value.state !== "running") continue
        const projectID = entry.key.slice(PREFIX.length) as ProjectID
        yield* FiberMap.run(running, projectID, read(projectID, entry.value, WikiAgent.RESUME), { onlyIfMissing: true })
      }
    })

    return Service.of({ get, start, resume })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [KV.node, Project.node, Session.node, Task.node, Wiki.node, LocationServiceMap.node],
})
