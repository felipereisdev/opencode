export * as Wiki from "./wiki.js"

import { and, count, desc, eq } from "drizzle-orm"
import { Clock, Context, DateTime, Effect, Fiber, Layer, Schema, Semaphore } from "effect"
import { HttpClient } from "effect/http"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import type { ProjectID } from "@opencode/schema/project-id"
import {
  Author,
  Decision,
  Page,
  PageCreateInput,
  PageID,
  PageSummary,
  PageUpdateInput,
  Proposal,
  ProposalID,
  ProposalInput,
  ProposalKind,
  ProposalStatus,
  RejectInput,
  SearchHit,
  Settings,
  SettingsInput,
} from "@opencode/schema/wiki"
import { Credential } from "./credential.js"
import { Database } from "./database/database.js"
import { KV } from "./kv.js"
import type { SessionSchema } from "./session/schema.js"
import { WikiCurate } from "./wiki/curate.js"
import { WikiRules } from "./wiki/rules.js"
import { WikiSearch } from "./wiki/search.js"
import { WikiPageTable, WikiProposalTable } from "./wiki/sql.js"

export {
  Author,
  Decision,
  Page,
  PageCreateInput,
  PageID,
  PageSummary,
  PageUpdateInput,
  Proposal,
  ProposalID,
  ProposalInput,
  ProposalKind,
  ProposalStatus,
  RejectInput,
  SearchHit,
  Settings,
  SettingsInput,
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Wiki.NotFoundError", {
  kind: Schema.Literals(["page", "proposal"]),
  id: Schema.String,
}) {
  override get message() {
    return `Wiki ${this.kind} not found: ${this.id}`
  }
}

export class InvalidError extends Schema.TaggedError<InvalidError>()("Wiki.InvalidError", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** Who proposes a change. Agents propose from a Session, optionally a board task's. */
export interface By {
  readonly author: Author
  readonly sessionID?: SessionSchema.ID
  readonly taskID?: string
}

export interface Proposed {
  readonly proposal: Proposal
  /** Waits for Jev's curation, which runs in the background, and gives the proposal as it left it. */
  readonly curated: Effect.Effect<Proposal>
}

export interface Interface {
  readonly settings: Effect.Effect<Settings>
  readonly configure: (input: SettingsInput) => Effect.Effect<Settings>
  /** The project's pages, by title. */
  readonly list: (projectID: ProjectID) => Effect.Effect<ReadonlyArray<PageSummary>>
  /** How many pages the project has, cached until the next write. */
  readonly count: (projectID: ProjectID) => Effect.Effect<number>
  readonly search: (projectID: ProjectID, query: string, limit?: number) => Effect.Effect<ReadonlyArray<SearchHit>>
  readonly get: (projectID: ProjectID, slug: string) => Effect.Effect<Page, NotFoundError>
  readonly create: (projectID: ProjectID, input: PageCreateInput) => Effect.Effect<Page, InvalidError>
  /** Applies the person's edit; a `baseVersion` other than the page's is refused. */
  readonly update: (
    projectID: ProjectID,
    slug: string,
    input: PageUpdateInput,
  ) => Effect.Effect<Page, NotFoundError | InvalidError>
  readonly remove: (projectID: ProjectID, slug: string) => Effect.Effect<void, NotFoundError>
  /** Proposals with the status, newest first. */
  readonly proposals: (projectID: ProjectID, status?: ProposalStatus) => Effect.Effect<ReadonlyArray<Proposal>>
  readonly propose: (projectID: ProjectID, input: ProposalInput, by?: By) => Effect.Effect<Proposed, InvalidError>
  /** Applies a pending proposal; one written against a page that changed since is refused. */
  readonly accept: (projectID: ProjectID, id: ProposalID) => Effect.Effect<Proposal, NotFoundError | InvalidError>
  readonly reject: (
    projectID: ProjectID,
    id: ProposalID,
    input: RejectInput,
  ) => Effect.Effect<Proposal, NotFoundError | InvalidError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Wiki") {}

const SETTINGS_KEY = "wiki:settings"
const isSettings = Schema.is(Settings)
const defaultSettings: Settings = { autoCurate: false }

type PageRow = typeof WikiPageTable.$inferSelect
type ProposalRow = typeof WikiProposalTable.$inferSelect

const time = (row: { time_created: number; time_updated: number }) => ({
  created: DateTime.makeUnsafe(row.time_created),
  updated: DateTime.makeUnsafe(row.time_updated),
})

const toSummary = (row: PageRow): PageSummary => ({
  id: row.id,
  projectID: row.project_id,
  slug: row.slug,
  title: row.title,
  summary: row.summary,
  version: row.version,
  time: time(row),
})

const toPage = (row: PageRow): Page => ({ ...toSummary(row), content: row.content })

const toProposal = (row: ProposalRow): Proposal => ({
  id: row.id,
  projectID: row.project_id,
  kind: row.kind,
  pageID: row.page_id ?? undefined,
  slug: row.slug,
  title: row.title,
  summary: row.summary,
  content: row.content,
  baseVersion: row.base_version ?? undefined,
  rationale: row.rationale,
  status: row.status,
  author: row.author,
  sessionID: row.session_id ?? undefined,
  taskID: row.task_id ?? undefined,
  decision: row.decision ?? undefined,
  time: time(row),
})

/** Why `page` no longer matches what the proposal was written against, or undefined. */
export const staleReason = (proposal: Pick<Proposal, "kind" | "baseVersion">, page?: { readonly version: number }) => {
  if (proposal.kind === "create")
    return page
      ? `The page was created since the proposal (now v${page.version}); propose an update instead`
      : undefined
  if (!page) return "The page was deleted since the proposal"
  if (page.version !== proposal.baseVersion)
    return `The page changed since the proposal (now v${page.version}, the proposal is based on v${proposal.baseVersion})`
  return undefined
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const kv = yield* KV.Service
    const credentials = yield* Credential.Service
    const http = yield* HttpClient.HttpClient
    const writes = yield* Semaphore.make(1)
    /** Per project, cached until the next write to its pages. Filled only under `writes`, so a write never races it. */
    const counts = new Map<ProjectID, number>()
    const indexes = new Map<ProjectID, WikiSearch.Index>()
    const touched = (projectID: ProjectID) => {
      counts.delete(projectID)
      indexes.delete(projectID)
    }

    const pageRow = (projectID: ProjectID, slug: string) =>
      db
        .select()
        .from(WikiPageTable)
        .where(and(eq(WikiPageTable.project_id, projectID), eq(WikiPageTable.slug, slug)))
        .get()
        .pipe(Effect.orDie)

    const pageRows = (projectID: ProjectID) =>
      db.select().from(WikiPageTable).where(eq(WikiPageTable.project_id, projectID)).all().pipe(Effect.orDie)

    const proposalRow = (id: ProposalID) =>
      db.select().from(WikiProposalTable).where(eq(WikiProposalTable.id, id)).get().pipe(Effect.orDie)

    const get = Effect.fn("Wiki.get")(function* (projectID: ProjectID, slug: string) {
      const row = yield* pageRow(projectID, slug)
      if (!row) return yield* new NotFoundError({ kind: "page", id: slug })
      return toPage(row)
    })

    const ownProposal = (projectID: ProjectID, id: ProposalID) =>
      Effect.gen(function* () {
        const row = yield* proposalRow(id)
        if (!row || row.project_id !== projectID) return yield* new NotFoundError({ kind: "proposal", id })
        return row
      })

    // Settings ---------------------------------------------------------------------------------------------

    const settings = kv
      .get(SETTINGS_KEY)
      .pipe(Effect.map((value): Settings => (isSettings(value) ? value : defaultSettings)))
    /** Jev curates only while Jev is enabled for the board (a key saved, autonomy not "off"). */
    const jevKey = WikiCurate.enabledKey(kv, credentials)

    // Pages --------------------------------------------------------------------------------------------------

    const insertPage = (
      projectID: ProjectID,
      page: { slug: string; title: string; summary: string; content: string },
    ) =>
      Effect.gen(function* () {
        const invalid = WikiRules.pageError(page)
        if (invalid) return yield* new InvalidError({ reason: invalid })
        if (yield* pageRow(projectID, page.slug))
          return yield* new InvalidError({ reason: `A page with the slug "${page.slug}" already exists` })
        const id = PageID.create()
        yield* db
          .insert(WikiPageTable)
          .values({ id, project_id: projectID, ...page, version: 1 })
          .run()
          .pipe(Effect.orDie)
        touched(projectID)
        return id
      })

    const changePage = (row: PageRow, change: { title?: string; summary?: string; content?: string }) =>
      Effect.gen(function* () {
        const next = {
          slug: row.slug,
          title: change.title?.trim() ?? row.title,
          summary: change.summary?.trim() ?? row.summary,
          content: change.content ?? row.content,
        }
        const invalid = WikiRules.pageError(next)
        if (invalid) return yield* new InvalidError({ reason: invalid })
        yield* db
          .update(WikiPageTable)
          .set({
            title: next.title,
            summary: next.summary,
            content: next.content,
            version: row.version + 1,
            time_updated: yield* Clock.currentTimeMillis,
          })
          .where(eq(WikiPageTable.id, row.id))
          .run()
          .pipe(Effect.orDie)
        touched(row.project_id)
      })

    const deletePage = (row: PageRow) =>
      db
        .delete(WikiPageTable)
        .where(eq(WikiPageTable.id, row.id))
        .run()
        .pipe(
          Effect.orDie,
          Effect.tap(() => Effect.sync(() => touched(row.project_id))),
        )

    const pageCount = (projectID: ProjectID) =>
      Effect.suspend(() => {
        const cached = counts.get(projectID)
        if (cached !== undefined) return Effect.succeed(cached)
        return writes.withPermit(
          db
            .select({ n: count() })
            .from(WikiPageTable)
            .where(eq(WikiPageTable.project_id, projectID))
            .get()
            .pipe(
              Effect.orDie,
              Effect.map((row) => row?.n ?? 0),
              Effect.tap((n) => Effect.sync(() => counts.set(projectID, n))),
            ),
        )
      })

    const index = (projectID: ProjectID) =>
      Effect.suspend(() => {
        const cached = indexes.get(projectID)
        if (cached) return Effect.succeed(cached)
        return writes.withPermit(
          pageRows(projectID).pipe(
            Effect.map((rows) => WikiSearch.build(rows.map(toPage))),
            Effect.tap((built) => Effect.sync(() => indexes.set(projectID, built))),
          ),
        )
      })

    // Proposals ----------------------------------------------------------------------------------------------

    const decide = (id: ProposalID, values: Partial<ProposalRow>) =>
      Effect.gen(function* () {
        yield* db
          .update(WikiProposalTable)
          .set({ ...values, time_updated: yield* Clock.currentTimeMillis })
          .where(eq(WikiProposalTable.id, id))
          .run()
          .pipe(Effect.orDie)
        return toProposal((yield* proposalRow(id))!)
      })

    /** Writes a pending proposal into its page and marks it accepted, under `writes`. */
    const apply = (row: ProposalRow, decision: Decision) =>
      Effect.gen(function* () {
        const current = yield* proposalRow(row.id)
        if (!current || current.status !== "pending")
          return yield* new InvalidError({ reason: `The proposal is already ${current?.status ?? "gone"}` })
        const page = yield* pageRow(current.project_id, current.slug)
        const stale = staleReason(
          { kind: current.kind, baseVersion: current.base_version ?? undefined },
          page ?? undefined,
        )
        if (stale) return yield* new InvalidError({ reason: stale })
        const fields = { title: current.title, summary: current.summary, content: current.content }
        const pageID =
          current.kind === "create"
            ? yield* insertPage(current.project_id, { slug: current.slug, ...fields })
            : page!.id
        if (current.kind === "update") yield* changePage(page!, fields)
        if (current.kind === "delete") yield* deletePage(page!)
        return yield* decide(current.id, { status: "accepted", page_id: pageID, decision })
      })

    /**
     * Jev's curation: when the settings allow it and a key is set, Jev judges the proposal. It accepts only what it
     * is sure of; a doubt, an error or a page that changed meanwhile leaves the proposal pending with the detail.
     */
    const curate = (id: ProposalID) =>
      Effect.gen(function* () {
        const row = yield* proposalRow(id)
        if (!row || row.status !== "pending") return row && toProposal(row)
        const proposal = toProposal(row)
        if (!(yield* settings).autoCurate) return proposal
        const key = yield* jevKey
        if (!key) return proposal
        // The person may decide while Jev thinks; their decision stands.
        const note = (detail: string) =>
          writes.withPermit(
            Effect.gen(function* () {
              const current = yield* proposalRow(id)
              if (current?.status !== "pending") return current && toProposal(current)
              return yield* decide(id, { decision: { by: "jev", detail } })
            }),
          )
        if (proposal.kind === "delete") return yield* note("Jev does not judge deletions; left to you.")
        const verdict = yield* WikiCurate.judge(key, proposal).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.catchTag("Task.JevError", (error) =>
            Effect.succeed({ approve: false, detail: error.message } as const),
          ),
        )
        if (!verdict.approve) return yield* note(`Jev left it to you: ${verdict.detail}.`)
        return yield* writes
          .withPermit(apply(row, { by: "jev", detail: `Jev accepted it (${verdict.detail}).` }))
          .pipe(
            Effect.catchTag("Wiki.InvalidError", (error) =>
              note(`Jev would accept it (${verdict.detail}), but: ${error.reason}.`),
            ),
          )
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("wiki curation failed", { proposalID: id, cause }).pipe(Effect.as(undefined)),
        ),
      )

    const propose = Effect.fn("Wiki.propose")(function* (
      projectID: ProjectID,
      input: ProposalInput,
      by: By = { author: "agent" },
    ) {
      const slug = input.slug.trim()
      const rationale = input.rationale.trim()
      if (!rationale) return yield* new InvalidError({ reason: "Give a rationale: why this is durable knowledge" })
      const invalidSlug = WikiRules.slugError(slug)
      if (invalidSlug) return yield* new InvalidError({ reason: invalidSlug })
      const row = yield* writes.withPermit(
        Effect.gen(function* () {
          if (by.sessionID) {
            const made = yield* db
              .select({ n: count() })
              .from(WikiProposalTable)
              .where(eq(WikiProposalTable.session_id, by.sessionID))
              .get()
              .pipe(Effect.orDie)
            if ((made?.n ?? 0) >= WikiRules.PROPOSALS_PER_SESSION)
              return yield* new InvalidError({
                reason: `This Session already made ${WikiRules.PROPOSALS_PER_SESSION} wiki proposals, the most it may make`,
              })
          }
          const page = yield* pageRow(projectID, slug)
          if (input.kind === "create" && page)
            return yield* new InvalidError({
              reason: `The page "${slug}" exists (v${page.version}); propose an update with that baseVersion`,
            })
          if (input.kind !== "create") {
            if (!page) return yield* new InvalidError({ reason: `No page "${slug}" to ${input.kind}` })
            if (input.baseVersion === undefined)
              return yield* new InvalidError({
                reason: `${input.kind} needs baseVersion: the page is at v${page.version}`,
              })
            if (input.baseVersion !== page.version)
              return yield* new InvalidError({
                reason: `The page is at v${page.version}, not v${input.baseVersion}; read it again`,
              })
          }
          if (
            input.kind === "create" &&
            (!input.title?.trim() || !input.summary?.trim() || input.content === undefined)
          )
            return yield* new InvalidError({ reason: "create needs title, summary and content" })
          const fields =
            input.kind === "delete" || !page
              ? {
                  title: page?.title ?? input.title?.trim() ?? "",
                  summary: page?.summary ?? input.summary?.trim() ?? "",
                  content: page?.content ?? input.content ?? "",
                }
              : {
                  title: input.title?.trim() ?? page.title,
                  summary: input.summary?.trim() ?? page.summary,
                  content: input.content ?? page.content,
                }
          if (
            input.kind === "update" &&
            page &&
            fields.title === page.title &&
            fields.summary === page.summary &&
            fields.content === page.content
          )
            return yield* new InvalidError({ reason: "The update changes nothing" })
          const invalid = WikiRules.pageError({ slug, ...fields })
          if (invalid) return yield* new InvalidError({ reason: invalid })
          if (
            WikiRules.hasSecret(rationale) ||
            (input.kind !== "delete" && WikiRules.hasSecret(fields.title, fields.summary, fields.content))
          )
            return yield* new InvalidError({
              reason: "The proposal looks like it holds a secret (a token, key or password); remove it",
            })
          const id = ProposalID.create()
          yield* db
            .insert(WikiProposalTable)
            .values({
              id,
              project_id: projectID,
              kind: input.kind,
              page_id: page?.id ?? null,
              slug,
              ...fields,
              base_version: input.kind === "create" ? null : (input.baseVersion ?? null),
              rationale: rationale.slice(0, WikiRules.RATIONALE_MAX),
              status: "pending",
              author: by.author,
              session_id: by.sessionID ?? null,
              task_id: by.taskID ?? null,
            })
            .run()
            .pipe(Effect.orDie)
          return (yield* proposalRow(id))!
        }),
      )
      const proposal = toProposal(row)
      const fiber = yield* Effect.forkDetach(curate(proposal.id))
      return {
        proposal,
        curated: Fiber.join(fiber).pipe(Effect.map((curated) => curated ?? proposal)),
      } satisfies Proposed
    })

    return Service.of({
      settings,
      configure: (input) =>
        Effect.gen(function* () {
          const current = yield* settings
          const next: Settings = { autoCurate: input.autoCurate ?? current.autoCurate }
          yield* kv.set(SETTINGS_KEY, next)
          return next
        }),
      list: (projectID) =>
        pageRows(projectID).pipe(
          Effect.map((rows) =>
            rows.map(toSummary).toSorted((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" })),
          ),
        ),
      count: pageCount,
      search: (projectID, query, limit) =>
        index(projectID).pipe(Effect.map((built) => WikiSearch.search(built, query, limit))),
      get,
      create: (projectID, input) =>
        writes.withPermit(
          Effect.gen(function* () {
            const slug = input.slug?.trim() || WikiRules.slugify(input.title) || "page"
            yield* insertPage(projectID, {
              slug,
              title: input.title.trim(),
              summary: input.summary.trim(),
              content: input.content,
            })
            return yield* get(projectID, slug).pipe(Effect.orDie)
          }),
        ),
      update: (projectID, slug, input) =>
        writes.withPermit(
          Effect.gen(function* () {
            const row = yield* pageRow(projectID, slug)
            if (!row) return yield* new NotFoundError({ kind: "page", id: slug })
            if (row.version !== input.baseVersion)
              return yield* new InvalidError({
                reason: `The page changed since you opened it (now v${row.version}, yours is v${input.baseVersion}); reload it`,
              })
            yield* changePage(row, input)
            return yield* get(projectID, slug)
          }),
        ),
      remove: (projectID, slug) =>
        writes.withPermit(
          Effect.gen(function* () {
            const row = yield* pageRow(projectID, slug)
            if (!row) return yield* new NotFoundError({ kind: "page", id: slug })
            yield* deletePage(row)
          }),
        ),
      proposals: (projectID, status = "pending") =>
        db
          .select()
          .from(WikiProposalTable)
          .where(and(eq(WikiProposalTable.project_id, projectID), eq(WikiProposalTable.status, status)))
          .orderBy(desc(WikiProposalTable.time_created), desc(WikiProposalTable.id))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.map(toProposal)),
          ),
      propose,
      accept: (projectID, id) =>
        writes.withPermit(
          Effect.gen(function* () {
            const row = yield* ownProposal(projectID, id)
            return yield* apply(row, { by: "user" })
          }),
        ),
      reject: (projectID, id, input) =>
        writes.withPermit(
          Effect.gen(function* () {
            const row = yield* ownProposal(projectID, id)
            if (row.status !== "pending")
              return yield* new InvalidError({ reason: `The proposal is already ${row.status}` })
            const reason = input.reason?.trim()
            return yield* decide(id, {
              status: "rejected",
              decision: { by: "user", ...(reason ? { detail: reason } : {}) },
            })
          }),
        ),
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, KV.node, Credential.node, httpClient],
})
