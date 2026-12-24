export * as WikiTools from "./wiki.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import type { ProjectID } from "@opencode/schema/project-id"
import { PositiveInt, optional } from "@opencode/schema/schema"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { Session } from "../../session.js"
import type { SessionSchema } from "../../session/schema.js"
import { Task } from "../../task.js"
import { Wiki } from "../../wiki.js"
import { WikiAgent } from "../../wiki/agent.js"
import { WikiRead } from "../../wiki/read.js"
import { WikiRules } from "../../wiki/rules.js"
import { WikiSearch } from "../../wiki/search.js"
import { BoardOrchestratorTools } from "./board-orchestrator.js"

const LIST_LIMIT = 40

/**
 * The "always consult" rule, for a Session whose project has a wiki, and the rule to propose. Never the wiki's
 * content: agents search and read it through the tools.
 */
export const instruction = (
  tool: (name: string) => string,
  { empty = false, proposes = true }: { readonly empty?: boolean; readonly proposes?: boolean } = {},
) =>
  [
    empty
      ? "This project has a wiki of durable knowledge for agents (architecture, invariants, commands, pitfalls), still empty."
      : `This project has a wiki of durable knowledge (architecture, invariants, commands, pitfalls). Before acting on a request, run one ${tool("search")} with the request's key terms and read only the sections that matter with ${tool("read")}.`,
    ...(proposes
      ? [
          `Propose durable knowledge you discover with ${tool("propose")}: ${WikiRules.DURABLE}; never task narration or secrets.`,
        ]
      : []),
  ].join(" ")

const failure = (error: { readonly message: string }) => new ToolFailure({ message: error.message, error })

/** One wiki a Session reads: its project's, or that of each repository of its board task. */
interface Source {
  readonly repository?: string
  readonly projectID: ProjectID
}

const Repository = Schema.String.pipe(optional)
const RepositoryInput = Repository.annotate({
  description: "Only in a board task with several repositories: the name of the one whose wiki this is about.",
})

const named = (source: Source) => (source.repository ? `[${source.repository}] ` : "")

const hitText = (hit: Wiki.SearchHit, source: Source) =>
  [`${named(source)}${hit.slug} · ${hit.title}`, hit.summary, ...(hit.section ? [`§ ${hit.section}`] : []), hit.snippet]
    .filter(Boolean)
    .join("\n")

const proposalText = (proposal: Wiki.Proposal) => {
  const by = proposal.decision?.by === "jev" ? " by Jev" : ""
  const status = proposal.status === "pending" ? "pending; do not wait for it" : `${proposal.status}${by}`
  const detail = proposal.decision?.detail ? `: ${proposal.decision.detail}` : ""
  return `Proposal ${proposal.id} (${proposal.kind} ${proposal.slug}): ${status}${detail}.`
}

export const Plugin = {
  id: "opencode.tool.wiki",
  effect: Effect.fn("WikiTools.Plugin")(function* (ctx: Context) {
    const environment = yield* Environment.Service
    // The wiki belongs to the server's projects, not to a confined workspace environment.
    if (environment.id !== Environment.localID) return
    const wiki = yield* Wiki.Service
    const sessions = yield* Session.Service
    const flags = yield* Flag.Service

    const tasks = yield* Task.Service

    const caller = (sessionID: SessionSchema.ID) => sessions.get(sessionID)

    const sourcesOf = (session: SessionSchema.Info) =>
      Effect.gen(function* () {
        const own: ReadonlyArray<Source> = [{ projectID: session.projectID }]
        const id = session.metadata?.task
        if (typeof id !== "string" || !id.startsWith("tsk_")) return own
        const task = yield* tasks.get(Task.ID.make(id)).pipe(Effect.orElseSucceed(() => undefined))
        if (!task || task.repositories.length <= 1) return own
        return task.repositories.map((entry): Source => ({ repository: entry.name, projectID: entry.projectID }))
      })

    /** The wikis a call is about: the repository it names, or all of the Session's. */
    const sources = (sessionID: SessionSchema.ID, repository?: string) =>
      Effect.gen(function* () {
        const all = yield* sourcesOf(yield* caller(sessionID))
        if (!repository || all.length === 1) return all
        const found = all.filter((entry) => entry.repository === repository.replace(/\/+$/, ""))
        if (found.length) return found
        return yield* new Wiki.InvalidError({
          reason: `No repository ${repository}: use one of ${all.map((entry) => entry.repository).join(", ")}`,
        })
      })

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        // Its own instructions cover this.
        if (WikiAgent.is(event.agent)) return
        const tool =
          "wiki_search" in event.tools
            ? (name: string) => `\`wiki_${name}\``
            : "execute" in event.tools
              ? (name: string) => `\`tools.wiki.${name}\` (through \`execute\`)`
              : undefined
        if (!tool) return
        const session = yield* caller(event.sessionID)
        const counts = yield* Effect.forEach(yield* sourcesOf(session), (source) => wiki.count(source.projectID))
        const empty = counts.every((count) => count === 0)
        const proactive = yield* flags.enabled("wiki_proactive")
        // During a board task, only the wiki agent that runs after it proposes.
        const proposes = !proactive || !BoardOrchestratorTools.isBoardAgent(event.agent)
        if (empty && !(proactive && proposes)) return
        event.system.push(SystemPart.make(instruction(tool, { empty, proposes })))
      }).pipe(Effect.catch(() => Effect.void))
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)

    yield* ctx.tool
      .transform((editor) => {
        editor.namespace({
          name: "wiki",
          description: "This project's wiki of durable knowledge: search, read, and propose changes for review.",
        })
        const options = { namespace: "wiki", codemode: true } as const
        const read = { ...options, codemode: { idempotent: true } } as const

        editor.add({
          name: "search",
          description:
            "Search this project's wiki. Each hit gives slug, title, summary, best section and a snippet, never the full page; then wiki_read the section you need.",
          input: Schema.Struct({
            query: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "Key terms." }),
            limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: WikiSearch.MAX_LIMIT }))
              .pipe(optional)
              .annotate({ description: `Default ${WikiSearch.DEFAULT_LIMIT}.` }),
          }),
          output: Schema.Struct({
            hits: Schema.Array(Schema.Struct({ ...Wiki.SearchHit.fields, repository: Repository })),
          }),
          options: read,
          execute: (input, context) =>
            Effect.gen(function* () {
              const hits = (yield* Effect.forEach(yield* sources(context.sessionID), (source) =>
                Effect.map(wiki.search(source.projectID, input.query, input.limit), (found) =>
                  found.map((hit) => ({ hit, source })),
                ),
              )).flat()
              return {
                output: { hits: hits.map(({ hit, source }) => ({ ...hit, repository: source.repository })) },
                content: hits.length
                  ? hits.map(({ hit, source }) => hitText(hit, source)).join("\n\n")
                  : "No wiki pages match.",
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "read",
          description: `Read a wiki page by slug. Pages over 4 KB give their summary and sections with sizes; pass \`section\` (a heading) to read just that block.`,
          input: Schema.Struct({
            slug: Schema.String.check(Schema.isMinLength(1)),
            section: Schema.String.pipe(optional),
            repository: RepositoryInput,
          }),
          output: Schema.Struct({ slug: Schema.String, version: Schema.Number, text: Schema.String }),
          options: read,
          execute: (input, context) =>
            Effect.gen(function* () {
              const [first, ...rest] = yield* sources(context.sessionID, input.repository)
              const page = yield* rest.reduce(
                (found, source) =>
                  found.pipe(Effect.catchTag("Wiki.NotFoundError", () => wiki.get(source.projectID, input.slug))),
                wiki.get(first!.projectID, input.slug),
              )
              const text = WikiRead.read(page, input.section)
              return { output: { slug: page.slug, version: page.version, text }, content: text }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "list",
          description: `List this project's wiki pages as slug · title · summary, at most ${LIST_LIMIT}.`,
          input: Schema.Struct({}),
          output: Schema.Struct({
            pages: Schema.Array(
              Schema.Struct({
                slug: Schema.String,
                title: Schema.String,
                summary: Schema.String,
                repository: Repository,
              }),
            ),
            total: Schema.Number,
          }),
          options: read,
          execute: (_, context) =>
            Effect.gen(function* () {
              const all = (yield* Effect.forEach(yield* sources(context.sessionID), (source) =>
                Effect.map(wiki.list(source.projectID), (pages) => pages.map((page) => ({ ...page, ...source }))),
              )).flat()
              const pages = all
                .slice(0, LIST_LIMIT)
                .map((page) => ({
                  slug: page.slug,
                  title: page.title,
                  summary: page.summary,
                  repository: page.repository,
                }))
              return {
                output: { pages, total: all.length },
                content: pages.length
                  ? [
                      ...pages.map((page) => [page.repository, page.slug, page.title, page.summary].filter(Boolean).join(" · ")),
                      ...(all.length > pages.length ? [`+${all.length - pages.length} more; use wiki_search.`] : []),
                    ].join("\n")
                  : "The wiki is empty.",
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "propose",
          description: `Propose a wiki change for review; pages are never edited directly. Only durable knowledge: ${WikiRules.DURABLE}. Never task narration, what the code plainly shows, generic advice or secrets. At most ${WikiRules.PROPOSALS_PER_SESSION} per Session, unless your instructions give another limit. update and delete need the page's current baseVersion (from wiki_read).`,
          input: Schema.Struct({
            kind: Wiki.ProposalKind,
            slug: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "kebab-case." }),
            title: Schema.String.pipe(optional),
            summary: Schema.String.pipe(optional).annotate({ description: "One line, ≤240 chars." }),
            content: Schema.String.pipe(optional).annotate({
              description: "The whole page in Markdown, ≤8 KB; split a larger subject into pages.",
            }),
            baseVersion: PositiveInt.pipe(optional),
            repository: RepositoryInput,
            rationale: Schema.String.check(Schema.isMinLength(1)).annotate({
              description:
                "Why it is durable knowledge. For delete, and for anything an update drops, why it no longer holds.",
            }),
          }),
          output: Schema.Struct({
            id: Wiki.ProposalID,
            status: Wiki.ProposalStatus,
            detail: Schema.String.pipe(optional),
          }),
          options,
          execute: ({ repository, ...input }, context) =>
            Effect.gen(function* () {
              const session = yield* caller(context.sessionID)
              const task = session.metadata?.task
              const [source, ...others] = yield* sources(context.sessionID, repository)
              if (!source || others.length)
                return yield* new Wiki.InvalidError({
                  reason: `Name the repository whose wiki this changes: ${[source, ...others].map((entry) => entry?.repository).join(", ")}`,
                })
              const proposed = yield* wiki.propose(source.projectID, input, {
                author: "agent",
                sessionID: context.sessionID,
                taskID: typeof task === "string" ? task : undefined,
                limit: session.agent === WikiAgent.SCAN_ID ? WikiRules.PROPOSALS_PER_SCAN : undefined,
              })
              const proposal = yield* proposed.curated
              return {
                output: { id: proposal.id, status: proposal.status, detail: proposal.decision?.detail },
                content: proposalText(proposal),
              }
            }).pipe(Effect.mapError(failure)),
        })
      })
      .pipe(Effect.orDie)
  }),
}
