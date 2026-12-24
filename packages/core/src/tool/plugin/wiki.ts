export * as WikiTools from "./wiki.js"

import { SystemPart, ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { PositiveInt, optional } from "@opencode/schema/schema"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { Flag } from "../../flag.js"
import { RegisteredProject } from "../../registered-project.js"
import { ProjectWorkspace } from "../../registered-project/workspace.js"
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

const hitText = (hit: Wiki.SearchHit) =>
  [`${hit.slug} · ${hit.title}`, hit.summary, ...(hit.section ? [`§ ${hit.section}`] : []), hit.snippet]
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

    const registry = yield* RegisteredProject.Service
    const workspace = yield* ProjectWorkspace.Service

    /**
     * The wiki a Session reads and proposes to: its project's, whichever of the repositories it runs in. A scan's says
     * which it is for, and a board task's Sessions use the task's project.
     */
    const ownerOf = Effect.fnUntraced(function* (session: SessionSchema.Info) {
      if (typeof session.metadata?.wiki === "string") return Wiki.Owner.make(session.metadata.wiki)
      const { kind, projects } = yield* workspace.info()
      const [project] = kind === "checkout" ? [] : projects
      if (kind === "folder" && project) return Wiki.Owner.make(project.id)
      const id = session.metadata?.task ?? project?.id
      const task =
        typeof id === "string" && id.startsWith("tsk_")
          ? yield* tasks.get(Task.ID.make(id)).pipe(Effect.orElseSucceed(() => undefined))
          : undefined
      if (task) return yield* registry.wiki(task.project ?? task.projectID)
      return yield* registry.wiki(session.projectID)
    })
    const owner = (sessionID: SessionSchema.ID) => Effect.flatMap(sessions.get(sessionID), ownerOf)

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
        const empty = (yield* wiki.count(yield* owner(event.sessionID))) === 0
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
            hits: Schema.Array(Wiki.SearchHit),
          }),
          options: read,
          execute: (input, context) =>
            Effect.gen(function* () {
              const hits = yield* wiki.search(yield* owner(context.sessionID), input.query, input.limit)
              return {
                output: { hits },
                content: hits.length ? hits.map(hitText).join("\n\n") : "No wiki pages match.",
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "read",
          description: `Read a wiki page by slug. Pages over 4 KB give their summary and sections with sizes; pass \`section\` (a heading) to read just that block.`,
          input: Schema.Struct({
            slug: Schema.String.check(Schema.isMinLength(1)),
            section: Schema.String.pipe(optional),
          }),
          output: Schema.Struct({ slug: Schema.String, version: Schema.Number, text: Schema.String }),
          options: read,
          execute: (input, context) =>
            Effect.gen(function* () {
              const page = yield* wiki.get(yield* owner(context.sessionID), input.slug)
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
              }),
            ),
            total: Schema.Number,
          }),
          options: read,
          execute: (_, context) =>
            Effect.gen(function* () {
              const all = yield* wiki.list(yield* owner(context.sessionID))
              const pages = all
                .slice(0, LIST_LIMIT)
                .map((page) => ({ slug: page.slug, title: page.title, summary: page.summary }))
              return {
                output: { pages, total: all.length },
                content: pages.length
                  ? [
                      ...pages.map((page) => [page.slug, page.title, page.summary].filter(Boolean).join(" · ")),
                      ...(all.length > pages.length ? [`+${all.length - pages.length} more; use wiki_search.`] : []),
                    ].join("\n")
                  : "The wiki is empty.",
              }
            }).pipe(Effect.mapError(failure)),
        })
        editor.add({
          name: "propose",
          description: `Propose a wiki change for review; pages are never edited directly. Only durable knowledge: ${WikiRules.DURABLE}. Never task narration, what the code plainly shows, generic advice or secrets. At most ${WikiRules.PROPOSALS_PER_SESSION} per Session, unless your instructions give another limit. The wiki covers every repository of the project: name the one a fact is about. update and delete need the page's current baseVersion (from wiki_read).`,
          input: Schema.Struct({
            kind: Wiki.ProposalKind,
            slug: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "kebab-case." }),
            title: Schema.String.pipe(optional),
            summary: Schema.String.pipe(optional).annotate({ description: "One line, ≤240 chars." }),
            content: Schema.String.pipe(optional).annotate({
              description: "The whole page in Markdown, ≤8 KB; split a larger subject into pages.",
            }),
            baseVersion: PositiveInt.pipe(optional),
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
          execute: (input, context) =>
            Effect.gen(function* () {
              const session = yield* sessions.get(context.sessionID)
              const task = session.metadata?.task
              const proposed = yield* wiki.propose(yield* ownerOf(session), input, {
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
