export * as GitLabIssue from "./gitlab-issue.js"

import { Effect, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { GitLab } from "./gitlab.js"
import {
  COMMENT_PAGES,
  COMMENTS_PER_PAGE,
  decodeName,
  type Issue,
  type IssueFile,
  issueNumber,
  type IssuePage,
  type IssueQuery,
  ISSUES_PER_PAGE,
  uniqueFiles,
} from "./issue.js"

const User = Schema.NullOr(Schema.Struct({ username: Schema.String })).pipe(Schema.optionalKey)

const IssueResponse = Schema.Struct({
  iid: Schema.Int,
  title: Schema.String,
  web_url: Schema.String,
  labels: Schema.Array(Schema.String),
  author: User,
  user_notes_count: Schema.Int.pipe(Schema.optionalKey),
  description: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
})

const LabelsResponse = Schema.Array(Schema.Struct({ name: Schema.String }))

const NotesResponse = Schema.Array(
  Schema.Struct({
    author: User,
    body: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
    created_at: Schema.String,
    /** GitLab's own entries, such as a label change. */
    system: Schema.Boolean,
  }),
)

export function list(url: string, token: string, projectPath: string, query: IssueQuery) {
  return Effect.gen(function* () {
    const project = `/api/v4/projects/${encodeURIComponent(projectPath)}`
    const page = query.page ?? 1
    const labels =
      page > 1
        ? []
        : yield* GitLab.send(
            url,
            token,
            (base) => HttpClientRequest.get(`${base}${project}/labels?per_page=100`),
            LabelsResponse,
          ).pipe(
            Effect.map((found) => found.map((label) => label.name)),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )
    const number = issueNumber(query.search)
    const search = query.search?.trim()
    const params = new URLSearchParams({
      state: "opened",
      order_by: "updated_at",
      sort: "desc",
      scope: query.assigned ? "assigned_to_me" : "all",
      per_page: String(ISSUES_PER_PAGE),
      page: String(page),
      ...(number !== undefined ? { "iids[]": String(number) } : search ? { search, in: "title,description" } : {}),
      ...(query.label ? { labels: query.label } : {}),
    })
    const found = yield* GitLab.send(
      url,
      token,
      (base) => HttpClientRequest.get(`${base}${project}/issues?${params}`),
      Schema.Array(IssueResponse),
    )
    return { issues: found.map(summary), labels, more: found.length === ISSUES_PER_PAGE } satisfies IssuePage
  }).pipe(Effect.mapError(explain))
}

export function read(url: string, token: string, projectPath: string, number: number) {
  return Effect.gen(function* () {
    const path = `/api/v4/projects/${encodeURIComponent(projectPath)}/issues/${number}`
    const issue = yield* GitLab.send(url, token, (base) => HttpClientRequest.get(`${base}${path}`), IssueResponse)
    const found: Array<(typeof NotesResponse.Type)[number]> = []
    for (let page = 1; page <= COMMENT_PAGES; page++) {
      const notes = yield* GitLab.send(
        url,
        token,
        (base) =>
          HttpClientRequest.get(
            `${base}${path}/notes?sort=asc&order_by=created_at&per_page=${COMMENTS_PER_PAGE}&page=${page}`,
          ),
        NotesResponse,
      )
      found.push(...notes)
      if (notes.length < COMMENTS_PER_PAGE) break
    }
    const comments = found.flatMap((note) =>
      !note.system && note.body?.trim()
        ? [{ author: note.author?.username, body: plain(note.body), created: Date.parse(note.created_at) }]
        : [],
    )
    const body = plain(issue.description ?? "")
    return {
      ...summary(issue),
      body,
      comments,
      truncated: found.length === COMMENT_PAGES * COMMENTS_PER_PAGE,
      files: uniqueFiles([body, ...comments.map((entry) => entry.body)].flatMap((text) => files(url, projectPath, text))),
    } satisfies Issue
  }).pipe(Effect.mapError(explain))
}

/** Without the size GitLab writes after an image, such as `{width=600 height=400}`, which only GitLab reads. */
const plain = (text: string) => text.replace(/(\]\([^()\s]*\/uploads\/[^()]*\))\{[^{}\n]*\}/g, "$1")

/** The project's uploads a text references, as `/uploads/<secret>/<name>` or by their full address. */
export function files(url: string, projectPath: string, text: string): ReadonlyArray<IssueFile> {
  const base = url.replace(/\/+$/, "")
  const api = `${base}/api/v4/projects/${encodeURIComponent(projectPath)}/uploads`
  return [...text.matchAll(/(https?:\/\/[^\s"'<>()[\]]*?)?\/uploads\/([0-9a-f]{10,32})\/([^\s"'<>()[\]{}?#/]+)/g)].flatMap(
    (match): ReadonlyArray<IssueFile> => {
      const [reference, prefix, secret, name] = match
      if (!secret || !name) return []
      const ours = !prefix || prefix === `${base}/${projectPath}` || /^\/-\/project\/\d+$/.test(prefix.slice(base.length))
      if (!ours || (prefix && !prefix.startsWith(`${base}/`))) return []
      return [
        {
          reference,
          name: decodeName(name),
          from: [
            { url: `${api}/${secret}/${name}`, auth: true },
            // GitLab before 17.4 has no such API, but serves a public project's uploads to anyone.
            { url: `${base}/${projectPath}/uploads/${secret}/${name}`, auth: false },
          ],
        },
      ]
    },
  )
}

function summary(issue: typeof IssueResponse.Type) {
  return {
    number: issue.iid,
    title: issue.title,
    url: issue.web_url,
    labels: issue.labels,
    author: issue.author?.username,
    comments: issue.user_notes_count ?? 0,
  }
}

/** GitLab answers "not found" for what the token may not read. */
function explain(error: GitLab.GitLabError) {
  if (error.status !== 404) return error
  return new GitLab.GitLabError({
    reason:
      "GitLab did not hand over the issues. Check that the project has issues turned on and that the token's user can read them.",
    status: error.status,
  })
}
