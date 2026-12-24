import { describe, expect, test } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { KV } from "@opencode/core/kv"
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

const project = Wiki.Owner.make("prj_wiki")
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
    expect(WikiCurate.verdict("create", { durable: 0.9, sensitive: 0.01 })).toEqual({
      approve: true,
      detail: "durable 90%, sensitive 1%",
    })
    expect(WikiCurate.verdict("create", { durable: 0.69, sensitive: 0.01 })?.approve).toBe(false)
    expect(WikiCurate.verdict("create", { durable: 0.99, sensitive: 0.1 })?.approve).toBe(false)
    expect(WikiCurate.verdict("create", { durable: undefined, sensitive: 0 })).toBeUndefined()
  })

  test("refuses an update that loses knowledge and a deletion without a good reason", () => {
    expect(WikiCurate.verdict("update", { durable: 0.9, sensitive: 0, loss: 0.3 })?.approve).toBe(true)
    expect(WikiCurate.verdict("update", { durable: 0.9, sensitive: 0, loss: 0.8 })?.approve).toBe(false)
    expect(WikiCurate.verdict("update", { durable: 0.9, sensitive: 0 })).toBeUndefined()
    expect(WikiCurate.verdict("delete", { obsolete: 0.6 })?.approve).toBe(true)
    expect(WikiCurate.verdict("delete", { obsolete: 0.1 })?.approve).toBe(false)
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

  const OTHER = Wiki.Owner.make("prj_wiki_scan")
  it.effect("limits a Session to 3 proposals, and a scan to 15", () =>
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
      const scan = SessionID.make("ses_wiki_scan")
      const by = { author: "agent", sessionID: scan, limit: WikiRules.PROPOSALS_PER_SCAN } as const
      for (let n = 1; n <= 15; n++) yield* wiki.propose(OTHER, create(`page-${n}`), by)
      expect((yield* wiki.propose(OTHER, create("page-16"), by).pipe(Effect.flip)).reason).toContain("already made 15")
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

describe("Wiki versions", () => {
  it.effect("keeps what a page said before each change and restores it, also after a deletion", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const page = yield* wiki.create(project, { title: "Locks", summary: "S.", content: "one" })
      yield* wiki.update(project, "locks", { content: "two", baseVersion: 1 })
      yield* wiki.update(project, "locks", { content: "three", baseVersion: 2 })
      const versions = yield* wiki.versions(project, "locks")
      expect(versions.map((item) => [item.version, item.content])).toEqual([
        [2, "two"],
        [1, "one"],
      ])
      expect(yield* wiki.deleted(project)).toEqual([])

      const restored = yield* wiki.restore(project, versions[1]!.id)
      expect([restored.version, restored.content]).toEqual([4, "one"])

      yield* wiki.remove(project, "locks")
      const deleted = yield* wiki.deleted(project)
      expect(deleted.map((item) => [item.version, item.content])).toEqual([[4, "one"]])
      const back = yield* wiki.restore(project, deleted[0]!.id)
      expect([back.id, back.version, back.content]).toEqual([page.id, 5, "one"])
      expect(yield* wiki.deleted(project)).toEqual([])
      expect((yield* wiki.search(project, "locks"))[0]!.slug).toBe("locks")

      const other = yield* wiki.restore(Wiki.Owner.make("prj_other"), versions[0]!.id).pipe(Effect.flip)
      expect(other._tag).toBe("Wiki.NotFoundError")
    }),
  )

  it.effect("refuses to bring a deleted page back over one that took its slug", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      yield* wiki.create(project, { title: "Taken", summary: "S.", content: "old" })
      yield* wiki.remove(project, "taken")
      yield* wiki.create(project, { title: "Taken", summary: "S.", content: "new" })
      const [deleted] = yield* wiki.deleted(project)
      expect((yield* wiki.restore(project, deleted!.id).pipe(Effect.flip)).message).toContain("already exists")
      expect((yield* wiki.get(project, "taken")).content).toBe("new")
    }),
  )

  it.effect("moves a wiki whole into another, numbering a slug that is taken there", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const [api, shop] = [Wiki.Owner.make("api"), Wiki.Owner.make("rpj_shop")]
      yield* wiki.create(shop, { title: "Deploy", summary: "S.", content: "shop" })
      yield* wiki.create(api, { title: "Deploy", summary: "S.", content: "api one" })
      yield* wiki.update(api, "deploy", { content: "api two", baseVersion: 1 })
      yield* wiki.create(api, { title: "Gone", summary: "S.", content: "gone" })
      yield* wiki.remove(api, "gone")
      const { proposal } = yield* wiki.propose(api, {
        kind: "update",
        slug: "deploy",
        content: "api three",
        baseVersion: 2,
        rationale: "Durable.",
      })
      // Both are read before, so the move has to drop what was cached.
      expect([yield* wiki.count(api), yield* wiki.count(shop)]).toEqual([1, 1])
      expect(yield* wiki.search(shop, "api")).toEqual([])

      yield* wiki.move(api, shop)
      expect([yield* wiki.count(api), yield* wiki.count(shop)]).toEqual([0, 2])
      expect((yield* wiki.get(shop, "deploy")).content).toBe("shop")
      expect((yield* wiki.get(shop, "deploy-2")).content).toBe("api two")
      expect((yield* wiki.search(shop, "api")).map((hit) => hit.slug)).toEqual(["deploy-2"])
      expect((yield* wiki.versions(shop, "deploy-2")).map((version) => version.content)).toEqual(["api one"])
      expect((yield* wiki.deleted(shop)).map((version) => version.slug)).toEqual(["gone"])
      expect(yield* wiki.proposals(api)).toEqual([])
      yield* wiki.accept(shop, proposal.id)
      expect((yield* wiki.get(shop, "deploy-2")).content).toBe("api three")
    }),
  )

  it.effect("drops the oldest versions past the limit", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      yield* wiki.create(project, { title: "Busy", summary: "S.", content: "v1" })
      for (let version = 1; version <= WikiRules.VERSIONS_PER_PAGE + 3; version++)
        yield* wiki.update(project, "busy", { content: `v${version + 1}`, baseVersion: version })
      const versions = yield* wiki.versions(project, "busy")
      expect(versions).toHaveLength(WikiRules.VERSIONS_PER_PAGE)
      expect(versions.at(-1)!.version).toBe(4)
    }),
  )

  it.effect("limits a page an agent writes to 8 KB, unless the page is already larger", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const big = "a".repeat(WikiRules.AGENT_CONTENT_MAX + 1)
      const input = { kind: "create", slug: "big", title: "Big", summary: "S.", rationale: "Durable." } as const
      const error = yield* wiki.propose(project, { ...input, content: big }).pipe(Effect.flip)
      expect(error.reason).toContain("Split it into pages")
      yield* wiki.create(project, { title: "Big", summary: "S.", content: big })
      const update = { ...input, kind: "update", content: `${big}b`, baseVersion: 1 } as const
      expect((yield* wiki.propose(project, update)).proposal.status).toBe("pending")
    }),
  )
})

/**
 * A Jev that answers each question with the probability the proposal's rationale names, such as `durable=0.9`, and
 * fails while `jevDown.value` is true.
 */
const jevDown = { value: false, asked: 0 }
const jev = HttpClient.make((request) =>
  Effect.sync(() => {
    jevDown.asked++
    if (jevDown.value) return HttpClientResponse.fromWeb(request, new Response("", { status: 503 }))
    const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {}
    const named = (name: string) => new RegExp(`${name}=([\\d.]+)`).exec(body.state.proposal.reason)?.[1]
    return HttpClientResponse.fromWeb(
      request,
      Response.json({
        answers: Object.fromEntries(
          Object.keys(body.questions).map((name) => [name, { type: "noul", noul: Number(named(name) ?? 0.01) }]),
        ),
      }),
    )
  }),
)

const curated = testEffect(
  LayerNode.compile(LayerNode.group([Wiki.node, KV.node, Credential.node, Bus.node, Database.node]), {
    replacements: [LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, jev))],
  }),
)

const saveKey = Effect.gen(function* () {
  yield* (yield* Credential.Service).create({
    integrationID: Integration.ID.make("board.jev"),
    label: "Jev",
    value: Credential.Key.make({ type: "key", key: "test" }),
  })
})
const autonomy = (level: string) =>
  Effect.gen(function* () {
    yield* (yield* KV.Service).set("board:settings", { autonomy: level, autoApprovePlan: false, autoPublish: false })
  })
const propose = (slug: string, rationale: string) =>
  Effect.gen(function* () {
    const wiki = yield* Wiki.Service
    const input = { kind: "create", slug, title: slug, summary: "S.", content: "# C", rationale } as const
    return yield* (yield* wiki.propose(project, input)).curated
  })

describe("Wiki curation by Jev", () => {
  curated.effect("accepts and rejects once Jev is enabled, and the person can overturn a rejection", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      yield* saveKey
      // With the board's autonomy off, Jev is disabled: curation waits for the person.
      expect((yield* propose("disabled", "durable=0.99")).status).toBe("pending")
      yield* autonomy("balanced")

      const accepted = yield* propose("sure", "durable=0.8")
      expect(accepted.status).toBe("accepted")
      expect(accepted.decision).toEqual({ by: "jev", detail: "durable 80%, sensitive 1%" })
      expect((yield* wiki.get(project, "sure")).version).toBe(1)

      const rejected = yield* propose("unsure", "durable=0.5")
      expect(rejected.status).toBe("rejected")
      expect(rejected.decision).toEqual({
        by: "jev",
        detail: "it is not durable knowledge (durable 50%, sensitive 1%)",
      })
      expect((yield* wiki.accept(project, rejected.id)).decision).toEqual({ by: "user" })
      expect((yield* wiki.get(project, "unsure")).content).toBe("# C")
      expect((yield* wiki.accept(project, rejected.id).pipe(Effect.flip)).message).toContain("already accepted")

      yield* wiki.configure({ autoCurate: false })
      expect((yield* propose("off", "durable=0.99")).status).toBe("pending")
    }),
  )

  curated.effect("judges updates against the current page and deletions by their reason", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      yield* saveKey
      yield* autonomy("balanced")
      yield* wiki.create(project, { title: "Page", summary: "S.", content: "# Page" })
      const change = (kind: "update" | "delete", baseVersion: number, rationale: string) =>
        wiki
          .propose(project, { kind, slug: "page", content: `# Page ${rationale}`, baseVersion, rationale })
          .pipe(Effect.flatMap((proposed) => proposed.curated))
      expect((yield* change("update", 1, "durable=0.9 loss=0.9")).status).toBe("rejected")
      expect((yield* change("update", 1, "durable=0.9 loss=0.1")).status).toBe("accepted")
      expect((yield* change("delete", 2, "obsolete=0.1")).status).toBe("rejected")
      expect((yield* change("delete", 2, "obsolete=0.9")).status).toBe("accepted")
      expect((yield* wiki.deleted(project)).map((item) => item.version)).toEqual([2])
    }),
  )

  curated.effect("leaves a page over 8 KB to the person", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      yield* saveKey
      yield* autonomy("balanced")
      yield* wiki.create(project, {
        title: "Big",
        summary: "S.",
        content: "a".repeat(WikiRules.AGENT_CONTENT_MAX + 1),
      })
      const input = { kind: "update", slug: "big", content: "short", baseVersion: 1, rationale: "durable=0.9" } as const
      const proposal = yield* (yield* wiki.propose(project, input)).curated
      expect(proposal.status).toBe("pending")
      expect(proposal.decision?.detail).toContain("over 8 KB")
    }),
  )

  curated.effect("asks again after a failure, three times at most, and judges what waited once Jev is back", () =>
    Effect.gen(function* () {
      const wiki = yield* Wiki.Service
      const waited = yield* propose("waited", "durable=0.9")
      yield* saveKey
      yield* autonomy("balanced")
      yield* Effect.addFinalizer(() => Effect.sync(() => (jevDown.value = false)))
      jevDown.value = true
      jevDown.asked = 0
      yield* Effect.forkScoped(wiki.run, { startImmediately: true })
      const asked = (count: number) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute")
          return jevDown.asked >= count ? undefined : yield* Effect.fail("not yet")
        }).pipe(Effect.retry({ times: 60 }))
      yield* asked(4)
      yield* TestClock.adjust("3 hours")
      expect(jevDown.asked).toBe(4)
      const pending = yield* wiki.proposals(project)
      expect(pending.map((item) => [item.id, item.decision?.detail])).toEqual([[waited.id, "Jev answered 503"]])

      jevDown.value = false
      yield* autonomy("off")
      yield* TestClock.adjust("2 minutes")
      yield* autonomy("high")
      yield* asked(5)
      yield* TestClock.adjust("1 minute")
      expect((yield* wiki.proposals(project, "accepted")).map((item) => item.id)).toEqual([waited.id])
    }),
  )
})
