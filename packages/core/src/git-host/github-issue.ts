export * as GitHubIssue from "./github-issue.js"

import { Effect, Schema } from "effect"
import { HttpClientRequest } from "effect/http"
import { GitHub } from "./github.js"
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

const User = Schema.NullOr(Schema.Struct({ login: Schema.String })).pipe(Schema.optionalKey)

const Label = Schema.Struct({ name: Schema.NullOr(Schema.String).pipe(Schema.optionalKey) })

const IssueResponse = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  state: Schema.String,
  labels: Schema.Array(Schema.Union([Schema.String, Label])),
  user: User,
  comments: Schema.Int.pipe(Schema.optionalKey),
  body: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  body_html: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  type: Schema.NullOr(Label).pipe(Schema.optionalKey),
  /** Only on pull requests, which GitHub also serves as issues. */
  pull_request: Schema.Unknown.pipe(Schema.optionalKey),
})

const SearchResponse = Schema.Struct({ total_count: Schema.Int, items: Schema.Array(IssueResponse) })

const CommentsResponse = Schema.Array(
  Schema.Struct({
    user: User,
    created_at: Schema.String,
    body: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
    body_html: Schema.NullOr(Schema.String).pipe(Schema.optionalKey),
  }),
)

/** Markdown and HTML together: only the HTML has the images' pre-signed addresses. */
const FULL = "application/vnd.github.full+json"

/** The search API serves no result past this one. */
const SEARCH_LIMIT = 1000
/** GitHub refuses a query with more than 256 characters of text besides its qualifiers. */
const SEARCH_TEXT = 200

export function list(url: string, token: string, projectPath: string, query: IssueQuery) {
  return Effect.gen(function* () {
    const repo = yield* GitHub.repoPath(projectPath)
    const page = query.page ?? 1
    const labels =
      page > 1
        ? []
        : yield* GitHub.send(
            url,
            token,
            (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/labels?per_page=100`),
            Schema.Array(Label),
          ).pipe(
            Effect.map((found) => found.flatMap((label) => label.name ?? [])),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          )
    const number = issueNumber(query.search)
    if (number !== undefined) {
      const found = yield* GitHub.send(
        url,
        token,
        (base) => HttpClientRequest.get(`${base}/repos/${repo.encoded}/issues/${number}`),
        IssueResponse,
      ).pipe(
        Effect.catchIf(
          (error) => error.status === 404 || error.status === 410,
          () => Effect.succeed(undefined),
        ),
      )
      const issue = found && !found.pull_request && found.state === "open" ? [summary(found)] : []
      return { issues: issue, labels, more: false } satisfies IssuePage
    }
    const found = yield* GitHub.send(
      url,
      token,
      (base) =>
        HttpClientRequest.get(
          `${base}/search/issues?${new URLSearchParams({
            q: searchQuery(projectPath, query),
            sort: "updated",
            order: "desc",
            per_page: String(ISSUES_PER_PAGE),
            page: String(page),
          })}`,
        ),
      SearchResponse,
    )
    return {
      issues: found.items.filter((item) => !item.pull_request).map(summary),
      labels,
      more: page * ISSUES_PER_PAGE < Math.min(found.total_count, SEARCH_LIMIT),
    } satisfies IssuePage
  }).pipe(Effect.mapError(explain))
}

export function read(url: string, token: string, projectPath: string, number: number) {
  return Effect.gen(function* () {
    const repo = yield* GitHub.repoPath(projectPath)
    const issue = yield* GitHub.send(
      url,
      token,
      (base) =>
        HttpClientRequest.get(`${base}/repos/${repo.encoded}/issues/${number}`).pipe(
          HttpClientRequest.setHeader("Accept", FULL),
        ),
      IssueResponse,
    )
    if (issue.pull_request) return yield* new GitHub.GitHubError({ reason: `#${number} is a pull request.` })
    const total = issue.comments ?? 0
    const pages = yield* Effect.forEach(
      Array.from({ length: Math.min(COMMENT_PAGES, Math.ceil(total / COMMENTS_PER_PAGE)) }, (_, index) => index + 1),
      (page) =>
        GitHub.send(
          url,
          token,
          (base) =>
            HttpClientRequest.get(
              `${base}/repos/${repo.encoded}/issues/${number}/comments?per_page=${COMMENTS_PER_PAGE}&page=${page}`,
            ).pipe(HttpClientRequest.setHeader("Accept", FULL)),
          CommentsResponse,
        ),
    )
    const comments = pages.flat()
    return {
      ...summary(issue),
      labels: [...summary(issue).labels, ...(issue.type?.name ? [issue.type.name] : [])],
      body: issue.body ?? "",
      comments: comments.flatMap((comment) =>
        comment.body?.trim()
          ? [{ author: comment.user?.login, body: comment.body, created: Date.parse(comment.created_at) }]
          : [],
      ),
      truncated: total > COMMENT_PAGES * COMMENTS_PER_PAGE,
      files: uniqueFiles([issue, ...comments].flatMap((text) => files(url, text.body ?? "", text.body_html ?? ""))),
    } satisfies Issue
  }).pipe(Effect.mapError(explain))
}

/** The files GitHub hosts for a text: uploads to the text's own GitHub, and the image hosts of github.com. */
export function files(url: string, body: string, html: string): ReadonlyArray<IssueFile> {
  const origin = new URL(url).origin
  const signed = new Map(
    [...html.matchAll(/https:\/\/private-user-images\.githubusercontent\.com\/[^\s"'<>]+/g)].flatMap((match) => {
      const id = ASSET_ID.exec(match[0].split("?")[0] ?? "")?.[0]
      return id ? [[id.toLowerCase(), match[0].replaceAll("&amp;", "&")] as const] : []
    }),
  )
  return [...body.matchAll(/https?:\/\/[^\s"'<>()[\]]+/g)].flatMap((match): ReadonlyArray<IssueFile> => {
    const reference = match[0]
    if (!URL.canParse(reference)) return []
    const address = new URL(reference)
    if (address.protocol === "https:" && address.hostname === "user-images.githubusercontent.com")
      return [{ reference, from: [{ url: reference, auth: false }] }]
    const id = ASSET_ID.exec(address.pathname)?.[0]
    const direct = id ? signed.get(id.toLowerCase()) : undefined
    if (address.hostname === "private-user-images.githubusercontent.com")
      return direct ? [{ reference, from: [{ url: direct, auth: false }] }] : []
    if (address.origin !== origin) return []
    const file = /^\/(?:user-attachments|[^/]+\/[^/]+)\/files\/\d+\/([^/]+)$/.exec(address.pathname)
    // A GitHub Enterprise Server may keep its uploads under `/storage/user`.
    if (!file && !/^\/(?:(?:user-attachments|[^/]+\/[^/]+)\/assets|storage\/user)\//.test(address.pathname)) return []
    return [
      {
        reference,
        from: [...(direct ? [{ url: direct, auth: false }] : []), { url: reference, auth: true }],
        ...(file?.[1] ? { name: decodeName(file[1]) } : {}),
      },
    ]
  })
}

const ASSET_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

/** What the person typed searches as words: a qualifier in it could widen the search past the repository. */
export function searchQuery(projectPath: string, query: IssueQuery) {
  const words = (query.search ?? "")
    .slice(0, SEARCH_TEXT)
    .replace(/["\\:()]/g, " ")
    .split(/\s+/)
    .filter((word) => word && !/^(?:AND|OR|NOT)$/.test(word))
    .map((word) => word.replace(/^-+/, ""))
    .filter(Boolean)
  return [
    ...words,
    `repo:${projectPath}`,
    "is:issue",
    "is:open",
    ...(query.label ? [`label:"${query.label.replace(/["\\]/g, " ")}"`] : []),
    ...(query.assigned ? ["assignee:@me"] : []),
  ].join(" ")
}

function summary(issue: typeof IssueResponse.Type) {
  return {
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    labels: issue.labels.flatMap((label) => (typeof label === "string" ? label : (label.name ?? []))),
    author: issue.user?.login,
    comments: issue.comments ?? 0,
  }
}

/** GitHub answers "not found" for what the token may not read. */
function explain(error: GitHub.GitHubError) {
  if (error.status === undefined || ![403, 404, 410, 422].includes(error.status)) return error
  return new GitHub.GitHubError({
    reason:
      "GitHub did not hand over the issues. Check that the repository has issues turned on and that the token can read them (a fine-grained token needs the Issues: Read permission).",
    status: error.status,
  })
}
