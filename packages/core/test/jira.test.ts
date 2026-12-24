import { describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { DateTime, Effect, Stream } from "effect"
import { BlobStore as Blobs } from "../src/blob-store.js"
import { Database } from "../src/database/database.js"
import { AppNodeBuilder } from "../src/effect/app-node-builder.js"
import { FileWatch } from "../src/filesystem/file-watch.js"
import { Watcher } from "../src/filesystem/watcher.js"
import { GitHost } from "../src/git-host.js"
import { Adf } from "../src/git-host/adf.js"
import { Jira } from "../src/git-host/jira.js"
import { ModelsDev } from "../src/models-dev.js"
import { RegisteredProject } from "../src/registered-project.js"
import { Task } from "../src/task.js"
import { TaskIssue } from "../src/task/issue.js"
import { initGit } from "./fixture/git.js"
import { tmpdirScoped } from "./fixture/tmpdir.js"
import { it } from "./lib/effect.js"

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
)
const EMAIL = "me@acme.test"
const TOKEN = "secret-token"
const AUTH = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`

const text = (value: string, ...marks: ReadonlyArray<object>) => ({ type: "text", text: value, marks })
const paragraph = (...content: ReadonlyArray<object>) => ({ type: "paragraph", content })
const doc = (...content: ReadonlyArray<object>) => ({ type: "doc", version: 1, content })
const upload = (alt?: string) => ({
  type: "mediaSingle",
  content: [{ type: "media", attrs: { type: "file", id: "a-media-uuid", ...(alt ? { alt } : {}) } }],
})

interface Seen {
  readonly method: string
  readonly path: string
  readonly search: URLSearchParams
  readonly auth: string | null
  readonly body: string
}

/** A Jira site with one project, `ABC`, whose issue 7 has a comment and three attachments. */
const fakeJira = Effect.acquireRelease(
  Effect.sync(() => {
    const seen: Array<Seen> = []
    const issue = (key: string, summary: string) => ({
      key,
      fields: {
        summary,
        labels: ["login"],
        reporter: { displayName: "Ana Souza" },
        status: { name: "To Do", statusCategory: { key: "new" } },
        issuetype: { name: "Bug" },
      },
    })
    const routes: Record<string, (entry: Seen, origin: string) => Response> = {
      "/myself": () => Response.json({ displayName: "Me" }),
      "/search/jql": (entry) => {
        if (entry.search.get("fields") === "labels")
          return Response.json({ issues: [{ fields: { labels: ["web", "login"] } }, { fields: { labels: ["login"] } }] })
        if (!entry.search.get("jql")?.includes('project = "ABC"')) return Response.json({}, { status: 400 })
        if (entry.search.get("nextPageToken") === "second")
          return Response.json({ issues: [issue("ABC-6", "Older")], isLast: true })
        return Response.json({ issues: [issue("ABC-7", "Login fails")], nextPageToken: "second" })
      },
      "/issue/ABC-7": () => {
        const found = issue("ABC-7", "Login fails")
        return Response.json({
          ...found,
          fields: {
            ...found.fields,
            description: doc(paragraph(text("Broken:")), upload("screen.png"), upload()),
            attachment: [
              { id: "10001", filename: "screen.png", mimeType: "image/png", size: PNG.length },
              { id: 10002, filename: "second.png", mimeType: "image/png", size: PNG.length },
              { id: "10003", filename: "run.log", mimeType: "text/plain", size: 4 },
              { id: "10004", filename: "gone.log", mimeType: "text/plain", size: 4 },
            ],
          },
          renderedFields: {
            description:
              '<p>Broken:</p><img src="/rest/api/3/attachment/content/10001"><img src="/rest/api/3/attachment/content/10002">',
          },
        })
      },
      "/issue/ABC-8": () => Response.json(issue("NEW-1", "Moved")),
      "/issue/ABC-7/comment": (entry) => {
        if (entry.method === "POST") return Response.json({ id: "900" }, { status: 201 })
        return Response.json({
          total: 1,
          comments: [
            {
              author: { displayName: "Bia" },
              created: "2026-01-02T03:04:05.000+0000",
              body: doc(paragraph(text("Same here"))),
            },
          ],
        })
      },
      "/attachment/content/10001": (_, origin) => Response.redirect(`${origin}/storage/shot`, 303),
      "/attachment/content/10002": (_, origin) => Response.redirect(`${origin}/storage/shot`, 303),
      "/attachment/content/10003": () => new Response("boom", { headers: { "content-type": "text/plain" } }),
    }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url)
        const entry = {
          method: request.method,
          path: url.pathname,
          search: url.searchParams,
          auth: request.headers.get("authorization"),
          body: await request.text(),
        }
        seen.push(entry)
        if (url.pathname === "/storage/shot") return new Response(PNG, { headers: { "content-type": "image/png" } })
        const route = url.pathname.startsWith("/rest/api/3") && routes[url.pathname.slice("/rest/api/3".length)]
        if (!route) return Response.json({}, { status: 404 })
        // What Jira does with a token it does not know: nobody is signed in, and a search finds nothing.
        if (entry.auth !== AUTH)
          return Response.json({ issues: [] }, { headers: { "x-seraph-loginreason": "AUTHENTICATED_FAILED" } })
        return route(entry, url.origin)
      },
    })
    return { server, seen, url: `http://127.0.0.1:${server.port}` }
  }),
  (host) => Effect.sync(() => host.server.stop(true)),
)

const layer = AppNodeBuilder.build(LayerNode.group([Task.node, GitHost.node, RegisteredProject.node, Blobs.node]), [
  Database.node.replace(Database.configured({ path: ":memory:" })),
  ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
  Watcher.node.replace(Watcher.configured({ enabled: false })),
  FileWatch.node.replace(FileWatch.configured({ enabled: false })),
])

const checkout = Effect.gen(function* () {
  const directory = path.join((yield* tmpdirScoped("opencode-jira-")).path, "app")
  yield* Effect.promise(async () => {
    await initGit(directory)
    await fs.writeFile(path.join(directory, "opencode.json"), JSON.stringify({ experimental: { task_import: true } }))
  })
  return directory
})

describe("Jira text", () => {
  test("becomes Markdown", () => {
    const item = (...content: ReadonlyArray<object>) => ({ type: "listItem", content })
    const cell = (type: string, value: string) => ({ type, content: [paragraph(text(value))] })
    expect(
      Adf.toMarkdown(
        doc(
          { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
          {
            type: "orderedList",
            content: [
              item(paragraph(text("Open "), text("the page ", { type: "strong" }), text("now"))),
              item(paragraph(text("Run")), { type: "bulletList", content: [item(paragraph(text("x", { type: "code" })))] }),
            ],
          },
          { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [text("Seen")] }] },
          { type: "codeBlock", attrs: { language: "ts" }, content: [text("a\n```\nb")] },
          { type: "panel", content: [paragraph(text("Careful"))] },
          {
            type: "table",
            content: [
              { type: "tableRow", content: [cell("tableHeader", "A"), cell("tableHeader", "B")] },
              { type: "tableRow", content: [cell("tableCell", "1"), cell("tableCell", "x|y")] },
            ],
          },
          paragraph(
            { type: "mention", attrs: { text: "@Ana" } },
            text(" see "),
            text("docs", { type: "link", attrs: { href: "https://a.test" } }),
            { type: "somethingNew", content: [text("!")] },
          ),
        ),
      ),
    ).toBe(
      [
        "## Steps",
        "1. Open **the page** now\n2. Run\n   - `x`",
        "- [x] Seen",
        "````ts\na\n```\nb\n````",
        "> Careful",
        "| A | B |\n| --- | --- |\n| 1 | x\\|y |",
        "@Ana see [docs](https://a.test)!",
      ].join("\n\n"),
    )
    expect(Adf.toMarkdown(null)).toBe("")
  })

  test("a comment's Markdown survives the way to Jira and back", () => {
    const markdown = [
      "## Done",
      "Fixed **the login** in `auth.ts`, see [the PR](https://a.test/1) and https://a.test/2.",
      "- one\n- two *soon*",
      "1. first\n2. second",
      "```ts\nconst a = 1\n```",
      "> quoted",
      "snake_case and 2 * 3 * 4 stay",
    ].join("\n\n")
    expect(Adf.toMarkdown(Adf.fromMarkdown(markdown))).toBe(markdown)
  })
})

describe("Jira issues", () => {
  test("are named by key or by any address that shows them", () => {
    const key = { project: "ABC", number: 12 }
    expect(Jira.parseReference("abc-12")).toEqual({ key })
    const origin = "https://acme.atlassian.net"
    expect(Jira.parseReference(`${origin}/browse/ABC-12?focusedCommentId=1`)).toEqual({ key, origin })
    expect(Jira.parseReference(`${origin}/jira/software/projects/ABC/boards/1?selectedIssue=ABC-12`)).toEqual({ key, origin })
    expect(Jira.parseReference(`${origin}/jira/software/projects/ABC/boards/1`)).toBeUndefined()
    expect(Jira.parseReference("fix the login")).toBeUndefined()
    expect(
      ["abc", "ABC-12", `${origin}/browse/ABC-12`, `${origin}/jira/software/c/projects/ABC/boards/1`].map(Jira.parseProject),
    ).toEqual(["ABC", "ABC", "ABC", "ABC"])
    expect(Jira.parseProject("owner/repo")).toBeUndefined()
  })

  test("typed words cannot change the query", () => {
    expect(Jira.searchQuery("ABC", { search: 'login" OR project = X', label: 'a"b', assigned: true })).toBe(
      'project = "ABC" AND statusCategory != Done AND text ~ "login OR project X*" AND labels = "a\\"b" AND assignee = currentUser() ORDER BY updated DESC',
    )
  })

  test("are named in the pull request, once in its title", () => {
    const source = { host: "jira" as const, project: "ABC", number: 7, url: "https://acme.atlassian.net/browse/ABC-7" }
    const forge = { host: "github" as const, url: "https://github.com" }
    expect(TaskIssue.pullRequestTitle("Login fails", source)).toBe("Login fails (ABC-7)")
    expect(TaskIssue.pullRequestTitle("fix: ABC-7 login", source)).toBe("fix: ABC-7 login")
    expect(TaskIssue.pullRequestTitle("Not ABC-70", source)).toBe("Not ABC-70 (ABC-7)")
    expect(TaskIssue.mentions(source, forge)).toBe("Jira: [ABC-7](https://acme.atlassian.net/browse/ABC-7)")
    expect(TaskIssue.closes(source, { ...forge, projectPath: "ABC" })).toBeUndefined()
    const github = { ...source, host: "github" as const, url: "https://github.com/acme/app/issues/7" }
    expect(TaskIssue.pullRequestTitle("Login fails", github)).toBe("Login fails")
    expect(TaskIssue.mentions(github, forge)).toBeUndefined()
  })
})

it.live("imports a Jira issue once, with its comments, images and every attachment, and writes nothing there", () =>
  Effect.gen(function* () {
    const site = yield* fakeJira
    const directory = yield* checkout
    yield* Effect.gen(function* () {
      const tasks = yield* Task.Service
      const hosts = yield* GitHost.Service
      const projects = yield* RegisteredProject.Service
      const blobs = yield* Blobs.Service

      const input = { provider: "jira" as const, name: "Acme", url: `${site.url}/jira/your-work`, token: TOKEN }
      expect((yield* hosts.connections.create(input).pipe(Effect.flip)).message).toContain("e-mail")
      expect((yield* hosts.connections.create({ ...input, email: EMAIL, token: "old" }).pipe(Effect.flip)).message).toContain(
        "refused the token",
      )
      const connection = yield* hosts.connections.create({ ...input, email: EMAIL })
      expect(connection).toMatchObject({ provider: "jira", url: site.url, username: "Me" })

      const tracker = { connectionID: connection.id, project: "NOPE" }
      const repositories = [{ directory }]
      expect((yield* projects.create({ repositories, tracker }).pipe(Effect.flip)).message).toContain("no project NOPE")
      const project = yield* projects.create({ repositories })
      const from = { project: project.id, directory, tracker: true }
      expect((yield* tasks.issues(from).pipe(Effect.flip))._tag).toBe("Task.RepositoryError")
      const saved = yield* projects.update(project.id, {
        tracker: { connectionID: connection.id, project: `${site.url}/browse/ABC-1` },
      })
      expect(saved.tracker).toEqual({ connectionID: connection.id, project: "ABC" })

      const first = yield* tasks.issues(from)
      expect(first).toMatchObject({ host: "jira", project: "ABC", labels: ["login", "web"], more: true })
      expect(first.issues).toEqual([
        {
          number: 7,
          title: "Login fails",
          url: `${site.url}/browse/ABC-7`,
          labels: ["login"],
          author: "Ana Souza",
          taskID: undefined,
        },
      ])
      const second = yield* tasks.issues({ ...from, page: 2 })
      expect([second.issues.map((issue) => issue.number), second.more]).toEqual([[6], false])
      expect((yield* tasks.issues({ ...from, page: 3 })).issues).toEqual([])
      expect((yield* tasks.issues({ ...from, search: "ABC-7" })).issues.map((issue) => issue.number)).toEqual([7])
      expect((yield* tasks.issues({ ...from, search: "8" })).issues).toEqual([])
      expect((yield* tasks.issues({ ...from, search: "9" })).issues).toEqual([])

      const task = yield* tasks.importIssue({ ...from, number: 7 })
      expect((yield* tasks.importIssue({ ...from, number: 7 })).id).toBe(task.id)
      expect(task).toMatchObject({
        project: project.id,
        title: "Login fails",
        kind: "bug",
        status: "todo",
        source: { host: "jira", project: "ABC", number: 7, url: `${site.url}/browse/ABC-7` },
      })
      const attachments = yield* tasks.attachments(task.id)
      expect(attachments.map((file) => [file.name, file.mime, file.author])).toEqual([
        ["screen.png", "image/png", "external"],
        ["second.png", "image/png", "external"],
        ["run.log", "text/plain", "external"],
      ])
      expect(task.description).toBe(
        [
          "Broken:",
          `![screen.png](attachments/${attachments[0]!.blobID}/screen.png)`,
          `![second.png](attachments/${attachments[1]!.blobID}/second.png)`,
        ].join("\n\n"),
      )
      const bytes = yield* blobs.content(attachments[0]!.blobID).pipe(Effect.flatMap(Stream.mkUint8Array))
      expect(Buffer.from(bytes).equals(PNG)).toBe(true)

      const comments = yield* tasks.comments(task.id)
      expect(comments[0]).toMatchObject({ author: "external", authorName: "Bia", body: "Same here" })
      expect(DateTime.toEpochMillis(comments[0]!.time.created)).toBe(Date.parse("2026-01-02T03:04:05Z"))
      expect(comments[1]?.body).toContain(`${site.url}/rest/api/3/attachment/content/10004`)
      expect((yield* tasks.issues(from)).issues[0]?.taskID).toBe(task.id)

      expect(site.seen.filter((entry) => entry.method !== "GET")).toEqual([])
      expect(site.seen.filter((entry) => entry.path === "/storage/shot").map((entry) => entry.auth)).toEqual([null, null])

      expect((yield* projects.update(project.id, { name: "Renamed" })).tracker).toEqual(saved.tracker)
      expect((yield* projects.update(project.id, { tracker: null })).tracker).toBeUndefined()
    }).pipe(Effect.provide(layer), Effect.scoped)
  }),
)

it.live("reads, opens and comments on an issue by key or address, on the site it is of", () =>
  Effect.gen(function* () {
    const site = yield* fakeJira
    const other = yield* fakeJira
    yield* Effect.gen(function* () {
      const hosts = yield* GitHost.Service
      expect((yield* hosts.jira.read("ABC-7").pipe(Effect.flip)).message).toContain("No Jira site is connected")
      const input = { provider: "jira" as const, name: "Acme", url: site.url, email: EMAIL, token: TOKEN }
      yield* hosts.connections.create(input)

      const issue = yield* hosts.jira.read("abc-7")
      expect(issue).toMatchObject({ key: "ABC-7", status: "To Do", type: "Bug", title: "Login fails" })
      expect(issue.attachments.map((file) => file.id)).toEqual(["10001", "10002", "10003", "10004"])
      const { download } = yield* hosts.jira.file(`${site.url}/browse/ABC-7`, "10003", 1024)
      expect(Buffer.from(yield* Stream.mkUint8Array(download.stream)).toString()).toBe("boom")
      expect((yield* hosts.jira.file("ABC-7", "1", 1024).pipe(Effect.flip)).message).toContain("no attachment 1")
      expect((yield* hosts.jira.read(`${other.url}/browse/ABC-7`).pipe(Effect.flip)).message).toContain(
        "not a connected Jira site",
      )

      expect(yield* hosts.jira.comment("ABC-7", "Fixed in **v2**")).toEqual({
        id: "900",
        url: `${site.url}/browse/ABC-7?focusedCommentId=900`,
      })
      const sent = site.seen.find((entry) => entry.method === "POST")
      expect(JSON.parse(sent?.body ?? "")).toEqual({
        body: doc({
          type: "paragraph",
          content: [
            { type: "text", text: "Fixed in " },
            { type: "text", text: "v2", marks: [{ type: "strong" }] },
          ],
        }),
      })

      // With two sites a key alone could write in the wrong one.
      yield* hosts.connections.create({ ...input, url: other.url })
      expect((yield* hosts.jira.comment("ABC-7", "hi").pipe(Effect.flip)).message).toContain("Name the issue by its address")
      yield* hosts.jira.comment(`${other.url}/browse/ABC-7`, "hi")
      expect(other.seen.filter((entry) => entry.method === "POST")).toHaveLength(1)
    }).pipe(Effect.provide(layer), Effect.scoped)
  }),
)
