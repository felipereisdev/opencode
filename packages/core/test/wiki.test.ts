import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
import { ProjectID } from "@opencode/schema/project-id"
import { SessionID } from "@opencode/schema/session-id"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Integration } from "@opencode/schema/integration"
import { Wiki } from "../src/wiki.js"
import { WikiRead } from "../src/wiki/read.js"
import { WikiRules } from "../src/wiki/rules.js"
import { WikiSearch } from "../src/wiki/search.js"
import { WikiCurate } from "../src/wiki/curate.js"
import { instruction } from "../src/tool/plugin/wiki.js"
import { testEffect } from "./lib/effect"

const project = ProjectID.make("prj_wiki")
const now = DateTime.makeUnsafe(0)

const page = (slug: string, title: string, summary: string, content: string, version = 1): Wiki.Page => ({
  id: Wiki.PageID.make(`wpg_${slug}`),
  projectID: project,
  slug,
  title,
  summary,
  content,
  version,
  time: { created: now, updated: now },
})

const pages = [
  page(
    "configuracao",
    "Configuração do servidor",
    "Onde ficam as variáveis de ambiente.",
    "# Configuração\n\nO arquivo `.env` define a porta.\n\n## Migrações\n\nRode `bun run migration` depois de mudar o schema.",
  ),
  page(
    "lock-order",
    "Lock ordering",
    "Take the board lock before the task lock.",
    "## Deadlocks\n\nAlways take the board lock first, then the task lock. The configuração of locks lives in `locks.ts`.",
  ),
  page(
    "deploy",
    "Deploy",
    "How releases ship.",
    "## Steps\n\nTag the release.\n\n## Rollback\n\nRevert the tag and redeploy; migrações are forward only.",
  ),
]

describe("wiki search", () => {
  test("ranks with folded accents, any case, and weighs the title above the body", () => {
    const index = WikiSearch.build(pages)
    const hits = WikiSearch.search(index, "CONFIGURACAO")
    expect(hits.map((hit) => hit.slug)).toEqual(["configuracao", "lock-order"])
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
    expect(
      WikiSearch.search(index, "migracoes")
        .map((hit) => hit.slug)
        .toSorted(),
    ).toEqual(["configuracao", "deploy"])
    expect(WikiSearch.search(index, "nothing-like-this")).toEqual([])
  })

  test("defaults to 5 hits and never returns more than 10", () => {
    const many = Array.from({ length: 12 }, (_, i) => page(`p${i}`, `Page ${i}`, "", "shared term"))
    const index = WikiSearch.build(many)
    expect(WikiSearch.search(index, "shared")).toHaveLength(5)
    expect(WikiSearch.search(index, "shared", 50)).toHaveLength(10)
  })

  test("names the best-matching section and cuts its snippet around the terms", () => {
    const long = page(
      "big",
      "Big page",
      "Many sections.",
      [
        "# Intro",
        "Nothing here.",
        "## Cache",
        `${"filler ".repeat(80)}The cache is invalidated on every write to a page. ${"tail ".repeat(80)}`,
        "## Other",
        "Unrelated text.",
      ].join("\n"),
    )
    const [hit] = WikiSearch.search(WikiSearch.build([long, ...pages]), "cache invalidated")
    expect(hit!.slug).toBe("big")
    expect(hit!.section).toBe("Cache")
    expect(hit!.snippet.length).toBeLessThanOrEqual(WikiSearch.SNIPPET_LIMIT)
    expect(hit!.snippet).toContain("The cache is invalidated")
    expect(hit!.snippet.startsWith("…")).toBe(true)
    expect(hit!.snippet.endsWith("…")).toBe(true)
  })

  test("leaves the section out when only the title or summary match", () => {
    const [hit] = WikiSearch.search(WikiSearch.build(pages), "releases")
    expect(hit!.slug).toBe("deploy")
    expect(hit!.section).toBeUndefined()
  })

  test("ignores headings inside code fences", () => {
    expect(WikiSearch.headings("# A\n```\n# not a heading\n```\n## B\n").map((h) => h.title)).toEqual(["A", "B"])
  })
})

describe("wiki read", () => {
  test("returns a page up to 4 KB whole", () => {
    const text = WikiRead.read(pages[1]!)
    expect(text).toBe(
      "lock-order · Lock ordering · v1\n## Deadlocks\n\nAlways take the board lock first, then the task lock. The configuração of locks lives in `locks.ts`.",
    )
  })

  const big = page(
    "big",
    "Big",
    "A large page.",
    ["# Overview", "a".repeat(3000), "## Storage", "b".repeat(2000), "### Rows", "c".repeat(500), "# Later", "d"].join(
      "\n",
    ),
    3,
  )

  test("gives a larger page's summary and table of contents with sizes", () => {
    expect(WikiRead.read(big)).toBe(
      [
        "big · Big · v3 · 5.4 KB",
        "A large page.",
        "Sections (pass one as `section`):",
        "- Overview · 5.4 KB",
        "  - Storage · 2.5 KB",
        "    - Rows · 510 B",
        "- Later · 9 B",
      ].join("\n"),
    )
  })

  test("extracts one heading's block with its subsections, matching accents and case loosely", () => {
    const text = WikiRead.read(big, "storage")
    expect(text.startsWith("big · Big · v3\n## Storage\n")).toBe(true)
    expect(text).toContain("### Rows")
    expect(text).not.toContain("# Later")
    expect(WikiRead.read(pages[0]!, "migracoes")).toContain("## Migrações")
  })

  test("lists the sections when the one asked for does not exist", () => {
    expect(WikiRead.read(big, "nope")).toContain('No section "nope".\nSections:\n- Overview')
  })
})

describe("wiki rules", () => {
  test("accepts only kebab-case slugs and makes them from titles", () => {
    expect(WikiRules.slugError("lock-order")).toBeUndefined()
    expect(WikiRules.slugError("v2-api")).toBeUndefined()
    for (const bad of ["", "Lock", "lock_order", "-lock", "lock-", "lock--order", "a b", "x".repeat(121)])
      expect(WikiRules.slugError(bad)).toBeDefined()
    expect(WikiRules.slugify("  Ordem de Locks: ação!  ")).toBe("ordem-de-locks-acao")
  })

  test("limits the summary to 240 characters on one line and the content to 64 KB", () => {
    const base = { slug: "a", title: "A", summary: "", content: "" }
    expect(WikiRules.pageError({ ...base, summary: "é".repeat(240) })).toBeUndefined()
    expect(WikiRules.pageError({ ...base, summary: "é".repeat(241) })).toContain("at most 240")
    expect(WikiRules.pageError({ ...base, summary: "two\nlines" })).toContain("one line")
    expect(WikiRules.pageError({ ...base, title: " " })).toContain("title")
    expect(WikiRules.pageError({ ...base, content: "a".repeat(64 * 1024) })).toBeUndefined()
    expect(WikiRules.pageError({ ...base, content: "a".repeat(64 * 1024 + 1) })).toContain("64 KB")
  })

  test("spots secrets", () => {
    expect(WikiRules.hasSecret("Run `bun test`.")).toBe(false)
    expect(WikiRules.hasSecret("key: sk-abcdefghijklmnopqrstuv")).toBe(true)
    expect(WikiRules.hasSecret("-----BEGIN RSA PRIVATE KEY-----")).toBe(true)
  })
})

describe("wiki curation", () => {
  test("accepts only durable knowledge with nothing sensitive", () => {
    expect(WikiCurate.verdict(0.9, 0.01)).toEqual({ approve: true, detail: "durable 90%, sensitive 1%" })
    expect(WikiCurate.verdict(0.8, 0.01).approve).toBe(false)
    expect(WikiCurate.verdict(0.99, 0.1).approve).toBe(false)
    expect(WikiCurate.verdict(undefined, 0).approve).toBe(false)
  })

  test("the instruction stays short and names the tools", () => {
    const text = instruction((name) => `wiki_${name}`)
    expect(text.split(". ").length).toBeLessThanOrEqual(3)
    expect(text).toContain("wiki_search")
    expect(text).toContain("wiki_propose")
  })
})

const it = testEffect(
  LayerNode.compile(LayerNode.group([Wiki.node, KV.node, Credential.node, Bus.node, Database.node])),
)

describe("Wiki service", () => {
  const session = SessionID.make("ses_wiki_limit")
  const create = (slug: string) =>
    ({
      kind: "create",
      slug,
      title: slug,
      summary: `About ${slug}.`,
      content: `# ${slug}`,
      rationale: "Durable.",
    }) as const

  it.effect("limits a Session to 3 proposals", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      for (const slug of ["one", "two", "three"]) {
        const proposed = yield* wiki.propose(project, create(slug), { author: "agent", sessionID: session })
        expect((yield* proposed.curated).status).toBe("pending")
      }
      const error = yield* wiki
        .propose(project, create("four"), { author: "agent", sessionID: session })
        .pipe(Effect.flip)
      expect(error.reason).toContain("already made 3")
      expect((yield* wiki.proposals(project)).map((proposal) => proposal.slug)).toEqual(["three", "two", "one"])
    }),
  )

  it.effect("refuses to accept a proposal whose page changed since", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const created = yield* wiki.create(project, {
        title: "Lock order",
        summary: "Locks.",
        content: "# Locks\nBoard first.",
      })
      expect(created.slug).toBe("lock-order")
      expect(yield* wiki.count(project)).toBe(1)
      const { proposal } = yield* wiki.propose(project, {
        kind: "update",
        slug: "lock-order",
        content: "# Locks\nBoard first, then task.",
        baseVersion: 1,
        rationale: "Clarifies the order.",
      })
      yield* wiki.update(project, "lock-order", { summary: "Lock ordering.", baseVersion: 1 })
      const stale = yield* wiki.update(project, "lock-order", { summary: "Again.", baseVersion: 1 }).pipe(Effect.flip)
      expect(stale.message).toContain("changed")
      const error = yield* wiki.accept(project, proposal.id).pipe(Effect.flip)
      expect(error.message).toContain("changed since the proposal (now v2")
      expect((yield* wiki.get(project, "lock-order")).content).toBe("# Locks\nBoard first.")

      const fresh = yield* wiki.propose(project, {
        kind: "update",
        slug: "lock-order",
        content: "# Locks\nBoard first, then task.",
        baseVersion: 2,
        rationale: "Clarifies the order.",
      })
      const accepted = yield* wiki.accept(project, fresh.proposal.id)
      expect(accepted.status).toBe("accepted")
      expect(accepted.decision).toEqual({ by: "user" })
      const page = yield* wiki.get(project, "lock-order")
      expect(page.version).toBe(3)
      expect((yield* wiki.search(project, "task"))[0]!.slug).toBe("lock-order")
    }),
  )
})

/** A Jev that answers `durable` with the probability the proposal's rationale names. */
const jev = HttpClient.make((request) =>
  Effect.gen(function* () {
    const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {}
    const durable = Number(/durable=([\d.]+)/.exec(body.state.proposal.reason)?.[1] ?? 0)
    return HttpClientResponse.fromWeb(
      request,
      Response.json({ answers: { durable: { type: "noul", noul: durable }, sensitive: { type: "noul", noul: 0.01 } } }),
    )
  }),
)

const curated = testEffect(
  LayerNode.compile(LayerNode.group([Wiki.node, KV.node, Credential.node, Bus.node, Database.node]), {
    replacements: [LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, jev))],
  }),
)

describe("Wiki curation by Jev", () => {
  curated.effect("accepts what Jev is sure of and keeps its doubt on the proposal", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const credentials = yield* Credential.Service
      yield* credentials.create({
        integrationID: Integration.ID.make("board.jev"),
        label: "Jev",
        value: Credential.Key.make({ type: "key", key: "test" }),
      })
      const propose = (slug: string, rationale: string) =>
        wiki
          .propose(project, { kind: "create", slug, title: slug, summary: "S.", content: "# C", rationale })
          .pipe(Effect.flatMap((proposed) => proposed.curated))

      expect((yield* propose("off", "durable=0.99")).status).toBe("pending")
      yield* wiki.configure({ autoCurate: true })
      // With the board's autonomy off, Jev is disabled: curation waits for the person.
      expect((yield* propose("disabled", "durable=0.99")).status).toBe("pending")
      yield* (yield* KV.Service).set("board:settings", {
        autonomy: "balanced",
        autoApprovePlan: false,
        autoPublish: false,
      })

      const accepted = yield* propose("sure", "durable=0.99")
      expect(accepted.status).toBe("accepted")
      expect(accepted.decision).toEqual({ by: "jev", detail: "Jev accepted it (durable 99%, sensitive 1%)." })
      expect((yield* wiki.get(project, "sure")).version).toBe(1)

      const doubt = yield* propose("unsure", "durable=0.5")
      expect(doubt.status).toBe("pending")
      expect(doubt.decision?.detail).toBe(
        "Jev left it to you: it looks specific to one task (durable 50%, sensitive 1%).",
      )
    }),
  )
})
