export * as Wiki from "./wiki.js"

import { and, asc, count, desc, eq, notInArray } from "drizzle-orm"
import { Clock, Context, DateTime, Duration, Effect, Fiber, Layer, Schema, Semaphore } from "effect"
import { HttpClient } from "effect/http"
import { Node, makeGlobalNode } from "@opencode/util/effect/app-node"
import { httpClient } from "@opencode/util/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import {
  Author,
  Decision,
  Owner,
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
  Version,
  VersionID,
} from "@opencode/schema/wiki"
import { Credential } from "./credential.js"
import { Database } from "./database/database.js"
import { KV } from "./kv.js"
import type { SessionSchema } from "./session/schema.js"
import { WikiCurate } from "./wiki/curate.js"
import { WikiRules } from "./wiki/rules.js"
import { WikiSearch } from "./wiki/search.js"
import { WikiPageTable, WikiProposalTable, WikiVersionTable } from "./wiki/sql.js"

export {
  Author,
  Decision,
  Owner,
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
  Version,
  VersionID,
}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()("Wiki.NotFoundError", {
  kind: Schema.Literals(["page", "proposal", "version"]),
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
  /** The most proposals the Session may make; `WikiRules.PROPOSALS_PER_SESSION` when absent. */
  readonly limit?: number
}

export interface Proposed {
  readonly proposal: Proposal
  /** Waits for Jev's first judgment, which runs in the background, and gives the proposal as it left it. */
  readonly curated: Effect.Effect<Proposal>
}

export interface Interface {
  readonly settings: Effect.Effect<Settings>
  readonly configure: (input: SettingsInput) => Effect.Effect<Settings>
  /** The project's pages, by title. */
  readonly list: (projectID: Owner) => Effect.Effect<ReadonlyArray<PageSummary>>
  /** How many pages the project has, cached until the next write. */
  readonly count: (projectID: Owner) => Effect.Effect<number>
  readonly search: (projectID: Owner, query: string, limit?: number) => Effect.Effect<ReadonlyArray<SearchHit>>
  readonly get: (projectID: Owner, slug: string) => Effect.Effect<Page, NotFoundError>
  readonly create: (projectID: Owner, input: PageCreateInput) => Effect.Effect<Page, InvalidError>
  /** Applies the person's edit; a `baseVersion` other than the page's is refused. */
  readonly update: (
    projectID: Owner,
    slug: string,
    input: PageUpdateInput,
  ) => Effect.Effect<Page, NotFoundError | InvalidError>
  readonly remove: (projectID: Owner, slug: string) => Effect.Effect<void, NotFoundError>
  /** What the page said before each change, newest first; the most recent `WikiRules.VERSIONS_PER_PAGE`. */
  readonly versions: (projectID: Owner, slug: string) => Effect.Effect<ReadonlyArray<Version>, NotFoundError>
  /** The last version of each deleted page, most recently deleted first. */
  readonly deleted: (projectID: Owner) => Effect.Effect<ReadonlyArray<Version>>
  /** Puts a version back as the page's newest one; a deleted page comes back. */
  readonly restore: (projectID: Owner, id: VersionID) => Effect.Effect<Page, NotFoundError | InvalidError>
  /** Proposals with the status, newest first. */
  readonly proposals: (projectID: Owner, status?: ProposalStatus) => Effect.Effect<ReadonlyArray<Proposal>>
  /** The proposals a Session made, oldest first. */
  readonly proposedBy: (sessionID: SessionSchema.ID) => Effect.Effect<ReadonlyArray<Proposal>>
  /**
   * Hands everything one wiki has to another: its pages, their versions and its proposals. A page whose slug is taken
   * there gets a numbered one.
   */
  readonly move: (from: Owner, to: Owner) => Effect.Effect<void>
  readonly propose: (projectID: Owner, input: ProposalInput, by?: By) => Effect.Effect<Proposed, InvalidError>
  /**
   * Applies a proposal that is pending or was rejected (by Jev, say); one written against a page that changed since is
   * refused.
   */
  readonly accept: (projectID: Owner, id: ProposalID) => Effect.Effect<Proposal, NotFoundError | InvalidError>
  readonly reject: (
    projectID: Owner,
    id: ProposalID,
    input: RejectInput,
  ) => Effect.Effect<Proposal, NotFoundError | InvalidError>
  /**
   * Asks Jev about the pending proposals it has not judged: those that waited while it was disabled, and those it
   * failed to answer. Runs for as long as the server does.
   */
  readonly run: Effect.Effect<never>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Wiki") {}

const SETTINGS_KEY = "wiki:settings"
const isSettings = Schema.is(Settings)
const defaultSettings: Settings = { autoCurate: true }

const SWEEP = Duration.minutes(1)
/** How long after each failure Jev is asked about a proposal again; after the last, it waits for the person. */
const RETRY_AFTER = [Duration.minutes(1), Duration.minutes(5), Duration.minutes(30)]

type PageRow = typeof WikiPageTable.$inferSelect
type ProposalRow = typeof WikiProposalTable.$inferSelect
type VersionRow = typeof WikiVersionTable.$inferSelect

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

const toVersion = (row: VersionRow): Version => ({
  id: row.id,
  projectID: row.project_id,
  pageID: row.page_id,
  slug: row.slug,
  title: row.title,
  summary: row.summary,
  content: row.content,
  version: row.version,
  time: { replaced: DateTime.makeUnsafe(row.time_replaced) },
})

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
    const counts = new Map<Owner, number>()
    const indexes = new Map<Owner, WikiSearch.Index>()
    /** When Jev may be asked again about a pending proposal; one absent was not judged since the server started. */
    const retries = new Map<ProposalID, { readonly failures: number; readonly at: number }>()
    const touched = (projectID: Owner) => {
      counts.delete(projectID)
      indexes.delete(projectID)
    }

    const pageRow = (projectID: Owner, slug: string) =>
      db
        .select()
        .from(WikiPageTable)
        .where(and(eq(WikiPageTable.project_id, projectID), eq(WikiPageTable.slug, slug)))
        .get()
        .pipe(Effect.orDie)

    const pageRows = (projectID: Owner) =>
      db.select().from(WikiPageTable).where(eq(WikiPageTable.project_id, projectID)).all().pipe(Effect.orDie)

    const proposalRow = (id: ProposalID) =>
      db.select().from(WikiProposalTable).where(eq(WikiProposalTable.id, id)).get().pipe(Effect.orDie)

    const get = Effect.fn("Wiki.get")(function* (projectID: Owner, slug: string) {
      const row = yield* pageRow(projectID, slug)
      if (!row) return yield* new NotFoundError({ kind: "page", id: slug })
      return toPage(row)
    })

    const ownProposal = (projectID: Owner, id: ProposalID) =>
      Effect.gen(function* () {
        const row = yield* proposalRow(id)
        if (!row || row.project_id !== projectID) return yield* new NotFoundError({ kind: "proposal", id })
        return row
      })

    // Settings ---------------------------------------------------------------------------------------------

    const settings = kv
      .get(SETTINGS_KEY)
      .pipe(Effect.map((value): Settings => (isSettings(value) ? value : defaultSettings)))
    /** Jev's key while it curates: Jev is enabled for the board (a key saved, autonomy not "off") and for the wiki. */
    const curator = Effect.gen(function* () {
      if (!(yield* settings).autoCurate) return undefined
      return yield* WikiCurate.enabledKey(kv, credentials)
    })

    // Pages --------------------------------------------------------------------------------------------------

    /** Keeps what the page says now, before a change or a deletion, and drops its oldest versions. */
    const keepVersion = (row: PageRow) =>
      Effect.gen(function* () {
        yield* db
          .insert(WikiVersionTable)
          .values({
            id: VersionID.create(),
            project_id: row.project_id,
            page_id: row.id,
            slug: row.slug,
            title: row.title,
            summary: row.summary,
            content: row.content,
            version: row.version,
            time_replaced: yield* Clock.currentTimeMillis,
          })
          // A server stopped between this and the change left the same version here already.
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        const kept = db
          .select({ id: WikiVersionTable.id })
          .from(WikiVersionTable)
          .where(eq(WikiVersionTable.page_id, row.id))
          .orderBy(desc(WikiVersionTable.version))
          .limit(WikiRules.VERSIONS_PER_PAGE)
        yield* db
          .delete(WikiVersionTable)
          .where(and(eq(WikiVersionTable.page_id, row.id), notInArray(WikiVersionTable.id, kept)))
          .run()
          .pipe(Effect.orDie)
      })

    const insertPage = (
      projectID: Owner,
      page: { slug: string; title: string; summary: string; content: string },
      /** A deleted page coming back keeps its identity and counts on from its last version. */
      from: { readonly id: PageID; readonly version: number } = { id: PageID.create(), version: 1 },
    ) =>
      Effect.gen(function* () {
        const invalid = WikiRules.pageError(page)
        if (invalid) return yield* new InvalidError({ reason: invalid })
        if (yield* pageRow(projectID, page.slug))
          return yield* new InvalidError({ reason: `A page with the slug "${page.slug}" already exists` })
        yield* db
          .insert(WikiPageTable)
          .values({ project_id: projectID, ...page, ...from })
          .run()
          .pipe(Effect.orDie)
        touched(projectID)
        return from.id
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
        yield* keepVersion(row)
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
      Effect.gen(function* () {
        yield* keepVersion(row)
        yield* db.delete(WikiPageTable).where(eq(WikiPageTable.id, row.id)).run().pipe(Effect.orDie)
        touched(row.project_id)
      })

    const move = Effect.fn("Wiki.move")(function* (from: Owner, to: Owner) {
      if (from === to) return
      yield* writes.withPermit(
        db
          .transaction((tx) =>
            Effect.gen(function* () {
              const slugs = (owner: Owner) =>
                tx
                  .select({ id: WikiPageTable.id, slug: WikiPageTable.slug })
                  .from(WikiPageTable)
                  .where(eq(WikiPageTable.project_id, owner))
                  .orderBy(asc(WikiPageTable.time_created))
                  .all()
              const own = yield* slugs(from)
              const taken = new Set((yield* slugs(to)).map((page) => page.slug))
              for (const page of own.filter((page) => taken.has(page.slug))) {
                const used = new Set([...taken, ...own.map((entry) => entry.slug)])
                const slug = WikiRules.freeSlug(page.slug, used)
                taken.add(slug)
                yield* tx.update(WikiPageTable).set({ slug }).where(eq(WikiPageTable.id, page.id)).run()
                yield* tx.update(WikiVersionTable).set({ slug }).where(eq(WikiVersionTable.page_id, page.id)).run()
                yield* tx.update(WikiProposalTable).set({ slug }).where(eq(WikiProposalTable.page_id, page.id)).run()
              }
              yield* tx.update(WikiPageTable).set({ project_id: to }).where(eq(WikiPageTable.project_id, from)).run()
              yield* tx
                .update(WikiVersionTable)
                .set({ project_id: to })
                .where(eq(WikiVersionTable.project_id, from))
                .run()
              yield* tx
                .update(WikiProposalTable)
                .set({ project_id: to })
                .where(eq(WikiProposalTable.project_id, from))
                .run()
            }),
          )
          .pipe(Effect.orDie),
      )
      touched(from)
      touched(to)
    })

    const pageCount = (projectID: Owner) =>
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

    const index = (projectID: Owner) =>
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

    /** Writes a proposal into its page and marks it accepted, under `writes`. Only the person overturns a rejection. */
    const apply = (row: ProposalRow, decision: Decision) =>
      Effect.gen(function* () {
        const current = yield* proposalRow(row.id)
        if (!current || (current.status !== "pending" && !(current.status === "rejected" && decision.by === "user")))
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
     * Jev's curation: while it is enabled, Jev accepts or rejects the proposal. Only a change too large for it to read
     * and its own failures leave the proposal pending, with the reason; `run` asks again after a failure.
     */
    const curate = (id: ProposalID) =>
      Effect.gen(function* () {
        const row = yield* proposalRow(id)
        if (!row || row.status !== "pending") return row && toProposal(row)
        const proposal = toProposal(row)
        const key = yield* curator
        if (!key) return proposal
        // The person may decide while Jev thinks; their decision stands.
        const settle = (values: Partial<ProposalRow>) =>
          writes.withPermit(
            Effect.gen(function* () {
              const current = yield* proposalRow(id)
              if (current?.status !== "pending") return current && toProposal(current)
              return yield* decide(id, values)
            }),
          )
        const reject = (detail: string) => settle({ status: "rejected", decision: { by: "jev", detail } })
        const page = (yield* pageRow(row.project_id, row.slug)) ?? undefined
        const stale = staleReason(proposal, page)
        if (stale) return yield* reject(stale)
        if (!WikiCurate.fits(proposal, page)) {
          retries.set(id, { failures: 0, at: Number.POSITIVE_INFINITY })
          return yield* settle({
            decision: {
              by: "jev",
              detail: `the page is over ${WikiRules.AGENT_CONTENT_MAX / 1024} KB, more than Jev reads`,
            },
          })
        }
        const verdict = yield* WikiCurate.judge(key, proposal, page).pipe(
          Effect.provideService(HttpClient.HttpClient, http),
          Effect.catchTag("Task.JevError", (error) => Effect.succeed({ failed: error.message })),
        )
        if ("failed" in verdict) {
          const failures = (retries.get(id)?.failures ?? 0) + 1
          const wait = RETRY_AFTER[failures - 1]
          retries.set(id, {
            failures,
            at: wait ? (yield* Clock.currentTimeMillis) + Duration.toMillis(wait) : Number.POSITIVE_INFINITY,
          })
          return yield* settle({ decision: { by: "jev", detail: verdict.failed } })
        }
        if (!verdict.approve) return yield* reject(verdict.detail)
        return yield* writes
          .withPermit(apply(row, { by: "jev", detail: verdict.detail }))
          .pipe(Effect.catchTag("Wiki.InvalidError", (error) => reject(error.reason)))
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("wiki curation failed", { proposalID: id, cause }).pipe(Effect.as(undefined)),
        ),
      )

    const run = Effect.gen(function* () {
      const state: { key?: string } = {}
      const sweep = Effect.gen(function* () {
        const key = yield* curator
        // A new key, or Jev enabled again, gives every pending proposal its chances back.
        if (key !== state.key) retries.clear()
        state.key = key
        if (!key) return
        const now = yield* Clock.currentTimeMillis
        const pending = yield* db
          .select({ id: WikiProposalTable.id })
          .from(WikiProposalTable)
          .where(eq(WikiProposalTable.status, "pending"))
          .orderBy(asc(WikiProposalTable.time_created))
          .all()
          .pipe(Effect.orDie)
        yield* Effect.forEach(
          pending.filter((row) => (retries.get(row.id)?.at ?? 0) <= now),
          (row) => curate(row.id),
          { discard: true },
        )
      })
      return yield* Effect.forever(
        sweep.pipe(
          Effect.catchCause((cause) => Effect.logWarning("wiki curation sweep failed", { cause })),
          Effect.andThen(Effect.sleep(SWEEP)),
        ),
      )
    })

    const propose = Effect.fn("Wiki.propose")(function* (
      projectID: Owner,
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
            const limit = by.limit ?? WikiRules.PROPOSALS_PER_SESSION
            const made = yield* db
              .select({ n: count() })
              .from(WikiProposalTable)
              .where(eq(WikiProposalTable.session_id, by.sessionID))
              .get()
              .pipe(Effect.orDie)
            if ((made?.n ?? 0) >= limit)
              return yield* new InvalidError({
                reason: `This Session already made ${limit} wiki proposals, the most it may make`,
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
          const size = WikiRules.bytes(fields.content)
          // A page the person let grow past the limit can still be changed; the person decides on it.
          if (
            by.author === "agent" &&
            size > WikiRules.AGENT_CONTENT_MAX &&
            WikiRules.bytes(page?.content ?? "") <= WikiRules.AGENT_CONTENT_MAX
          )
            return yield* new InvalidError({
              reason: `The content has ${size} bytes; at most ${WikiRules.AGENT_CONTENT_MAX} (8 KB). Split it into pages, one subject each`,
            })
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
      // Judged right here; `run` picks it up only if this fails.
      retries.set(proposal.id, {
        failures: 0,
        at: (yield* Clock.currentTimeMillis) + Duration.toMillis(RETRY_AFTER[0]!),
      })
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
      versions: (projectID, slug) =>
        Effect.gen(function* () {
          const row = yield* pageRow(projectID, slug)
          if (!row) return yield* new NotFoundError({ kind: "page", id: slug })
          const rows = yield* db
            .select()
            .from(WikiVersionTable)
            .where(eq(WikiVersionTable.page_id, row.id))
            .orderBy(desc(WikiVersionTable.version))
            .all()
            .pipe(Effect.orDie)
          return rows.map(toVersion)
        }),
      deleted: (projectID) =>
        Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(WikiVersionTable)
            .where(
              and(
                eq(WikiVersionTable.project_id, projectID),
                notInArray(WikiVersionTable.page_id, db.select({ id: WikiPageTable.id }).from(WikiPageTable)),
              ),
            )
            .orderBy(asc(WikiVersionTable.version))
            .all()
            .pipe(Effect.orDie)
          return [...new Map(rows.map((row) => [row.page_id, row])).values()]
            .toSorted((a, b) => b.time_replaced - a.time_replaced)
            .map(toVersion)
        }),
      restore: (projectID, id) =>
        writes.withPermit(
          Effect.gen(function* () {
            const row = yield* db
              .select()
              .from(WikiVersionTable)
              .where(and(eq(WikiVersionTable.id, id), eq(WikiVersionTable.project_id, projectID)))
              .get()
              .pipe(Effect.orDie)
            if (!row) return yield* new NotFoundError({ kind: "version", id })
            const fields = { title: row.title, summary: row.summary, content: row.content }
            const page = yield* db
              .select()
              .from(WikiPageTable)
              .where(eq(WikiPageTable.id, row.page_id))
              .get()
              .pipe(Effect.orDie)
            if (page) {
              yield* changePage(page, fields)
              return yield* get(projectID, page.slug)
            }
            const last = yield* db
              .select({ version: WikiVersionTable.version })
              .from(WikiVersionTable)
              .where(eq(WikiVersionTable.page_id, row.page_id))
              .orderBy(desc(WikiVersionTable.version))
              .limit(1)
              .get()
              .pipe(Effect.orDie)
            yield* insertPage(
              projectID,
              { slug: row.slug, ...fields },
              { id: row.page_id, version: (last ?? row).version + 1 },
            )
            return yield* get(projectID, row.slug)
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
      proposedBy: (sessionID) =>
        db
          .select()
          .from(WikiProposalTable)
          .where(eq(WikiProposalTable.session_id, sessionID))
          .orderBy(asc(WikiProposalTable.time_created), asc(WikiProposalTable.id))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.map(toProposal)),
          ),
      move,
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
      run,
    })
  }),
)

export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.global> = makeGlobalNode({
  service: Service,
  layer,
  deps: [Database.node, KV.node, Credential.node, httpClient],
})
