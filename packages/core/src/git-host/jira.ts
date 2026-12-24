export * as Jira from "./jira.js"

import { Effect, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { Adf } from "./adf.js"
import { isCertificateError, REQUEST_TIMEOUT } from "./http.js"
import {
  COMMENT_PAGES,
  COMMENTS_PER_PAGE,
  type Issue,
  type IssueFile,
  type IssuePage,
  type IssueQuery,
  ISSUES_PER_PAGE,
} from "./issue.js"

/** Where Atlassian answers tokens with scopes, which the site itself refuses. */
const GATEWAY = "https://api.atlassian.com/ex/jira"

export class JiraError extends Schema.TaggedError<JiraError>()("GitHost.JiraError", {
  reason: Schema.String,
  /** The HTTP status Jira answered with, when it answered. */
  status: Schema.Int.pipe(Schema.optionalKey),
}) {
  override get message() {
    return this.reason
  }
}

/** A Jira Cloud site and the account that reads it. */
export interface Site {
  /** The address people open, such as `https://acme.atlassian.net`. */
  readonly url: string
  /** Where its API answers this token, when that is not the site. */
  readonly api?: string
  readonly email: string
  readonly token: string
}

/** An issue's key, split: `ABC-123` is number 123 of project `ABC`. */
export interface Key {
  readonly project: string
  readonly number: number
}

export interface Attachment {
  readonly id: string
  readonly name: string
  readonly mime?: string
  readonly size?: number
}

/** An issue as an agent reads it. */
export interface Details extends Issue {
  readonly key: string
  readonly status?: string
  readonly type?: string
  readonly priority?: string
  readonly assignee?: string
  /** The issue it belongs to, such as an epic. */
  readonly parent?: string
  readonly subtasks: ReadonlyArray<string>
  readonly attachments: ReadonlyArray<Attachment>
}

export const headers = (site: Pick<Site, "email" | "token">) => ({
  Authorization: `Basic ${Buffer.from(`${site.email}:${site.token}`).toString("base64")}`,
})

const base = (site: Pick<Site, "url" | "api">) => `${site.api ?? site.url}/rest/api/3`

export const keyText = (key: Key) => `${key.project}-${key.number}`

export const browseUrl = (url: string, key: string) => `${url}/browse/${key}`

const KEY = /^([A-Z][A-Z0-9_]+)-(\d{1,15})$/i

export const parseKey = (text: string): Key | undefined => {
  const match = KEY.exec(text.trim())
  return match?.[1] ? { project: match[1].toUpperCase(), number: Number(match[2]) } : undefined
}

/** The issue a key or an address names, such as `/browse/ABC-1` or a board's `?selectedIssue=ABC-1`. */
export const parseReference = (text: string): { readonly key: Key; readonly origin?: string } | undefined => {
  const trimmed = text.trim()
  if (!URL.canParse(trimmed)) {
    const key = parseKey(trimmed)
    return key && { key }
  }
  const url = new URL(trimmed)
  const key = [url.searchParams.get("selectedIssue") ?? "", ...url.pathname.split("/").reverse()]
    .map(parseKey)
    .find((found) => found !== undefined)
  return key && { key, origin: url.origin }
}

/** The project a person wrote: its key, an issue of it, or an address inside it. */
export const parseProject = (text: string) => {
  const trimmed = text.trim()
  const inUrl = URL.canParse(trimmed) ? /\/projects\/([A-Z][A-Z0-9_]+)(?:\/|$)/i.exec(new URL(trimmed).pathname)?.[1] : undefined
  const key = inUrl ?? parseReference(trimmed)?.key.project ?? (/^[A-Z][A-Z0-9_]+$/i.test(trimmed) ? trimmed : undefined)
  return key?.toUpperCase()
}

function execute(site: Site, request: HttpClientRequest.HttpClientRequest) {
  return Effect.gen(function* () {
    const host = new URL(site.url).hostname
    const http = yield* HttpClient.HttpClient
    const response = yield* http
      .execute(
        request.pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.setHeaders({ "User-Agent": "opencode", ...headers(site) }),
        ),
      )
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.timeout(REQUEST_TIMEOUT),
        Effect.mapError((error) =>
          isCertificateError(error)
            ? new JiraError({
                reason: `This machine does not trust the TLS certificate for ${host}. Trust its certificate authority on this machine and try again.`,
              })
            : new JiraError({ reason: `Could not reach ${host}. Check the address and your connection.` }),
        ),
      )
    // Jira answers a token it no longer knows as if nobody had signed in: an empty search instead of an error.
    const anonymous = response.headers["x-seraph-loginreason"]?.includes("AUTHENTICATED_FAILED")
    if (response.status === 401 || anonymous)
      return yield* new JiraError({
        reason:
          "Jira refused the token. Check that it has not expired and that the e-mail is its account's. A token with scopes needs read:jira-work, read:jira-user and write:jira-work.",
        status: 401,
      })
    if (response.status === 403)
      return yield* new JiraError({
        reason: `Jira at ${host} does not let this token's user do that. Check the user's permissions in the project and the token's scopes.`,
        status: 403,
      })
    if (response.status === 429)
      return yield* new JiraError({ reason: `Jira at ${host} is limiting requests. Try again in a minute.`, status: 429 })
    if (response.status >= 300 && response.status < 400)
      return yield* new JiraError({ reason: `Jira at ${host} redirected the request. Check the address.` })
    if (response.status < 200 || response.status >= 300)
      return yield* new JiraError({ reason: `Jira at ${host} answered HTTP ${response.status}.`, status: response.status })
    return response
  })
}

function send<A>(site: Site, request: HttpClientRequest.HttpClientRequest, schema: Schema.Decoder<A>) {
  return execute(site, request).pipe(
    Effect.flatMap((response) =>
      HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError(
          () => new JiraError({ reason: `Jira at ${new URL(site.url).hostname} sent an unexpected response.` }),
        ),
      ),
    ),
  )
}

const get = <A>(site: Site, path: string, params: Record<string, string>, schema: Schema.Decoder<A>) =>
  send(site, HttpClientRequest.get(`${base(site)}${path}?${new URLSearchParams(params)}`), schema)

// Schemas ------------------------------------------------------------------------------------------------

const nullable = <S extends Schema.Top>(schema: S) => Schema.NullOr(schema).pipe(Schema.optionalKey)

const User = nullable(Schema.Struct({ displayName: Schema.String }))
const Named = nullable(Schema.Struct({ name: Schema.String }))
const Status = nullable(
  Schema.Struct({
    name: Schema.String,
    statusCategory: Schema.Struct({ key: Schema.String }).pipe(Schema.optionalKey),
  }),
)
const Related = Schema.Struct({
  key: Schema.String,
  fields: Schema.Struct({ summary: nullable(Schema.String), status: Status }).pipe(Schema.optionalKey),
})

const Summary = Schema.Struct({
  key: Schema.String,
  fields: Schema.Struct({
    summary: nullable(Schema.String),
    labels: nullable(Schema.Array(Schema.String)),
    reporter: User,
    status: Status,
    issuetype: Named,
  }),
})

const Full = Schema.Struct({
  key: Schema.String,
  fields: Schema.Struct({
    ...Summary.fields.fields.fields,
    assignee: User,
    priority: Named,
    parent: nullable(Related),
    subtasks: nullable(Schema.Array(Related)),
    /** ADF. */
    description: Schema.Unknown.pipe(Schema.optionalKey),
    attachment: nullable(
      Schema.Array(
        Schema.Struct({
          id: Schema.Union([Schema.String, Schema.Number]),
          filename: Schema.String,
          mimeType: nullable(Schema.String),
          size: nullable(Schema.Number),
        }),
      ),
    ),
  }),
  renderedFields: nullable(Schema.Struct({ description: nullable(Schema.String) })),
})

const Search = Schema.Struct({
  issues: Schema.Array(Summary),
  /** Absent on the last page. */
  nextPageToken: nullable(Schema.String),
})

const Labels = Schema.Struct({
  issues: Schema.Array(Schema.Struct({ fields: Schema.Struct({ labels: nullable(Schema.Array(Schema.String)) }) })),
})

const Comments = Schema.Struct({
  total: Schema.Int,
  comments: Schema.Array(
    Schema.Struct({
      author: User,
      created: Schema.String,
      /** ADF. */
      body: Schema.Unknown.pipe(Schema.optionalKey),
      renderedBody: nullable(Schema.String),
    }),
  ),
})

const SUMMARY_FIELDS = "summary,labels,reporter,status,issuetype"
const FULL_FIELDS = `${SUMMARY_FIELDS},assignee,priority,parent,subtasks,description,attachment`

// Requests -----------------------------------------------------------------------------------------------

/** Signs in, finding where the API answers this token: at the site, or through Atlassian's gateway if it has scopes. */
export function testToken(site: Omit<Site, "api">) {
  const me = (at: Site) => get(at, "/myself", {}, Schema.Struct({ displayName: Schema.String }))
  return me(site).pipe(
    Effect.map((user) => ({ username: user.displayName, api: undefined as string | undefined })),
    Effect.catchIf(
      (error) => error.status === 401 || error.status === 403,
      (refused) =>
        Effect.gen(function* () {
          const http = yield* HttpClient.HttpClient
          const { cloudId } = yield* http.get(`${site.url}/_edge/tenant_info`).pipe(
            Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ cloudId: Schema.String }))),
            Effect.timeout(REQUEST_TIMEOUT),
            Effect.mapError(() => refused),
          )
          const api = `${GATEWAY}/${encodeURIComponent(cloudId)}`
          const user = yield* me({ ...site, api })
          return { username: user.displayName, api }
        }),
    ),
  )
}

const quote = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`

/** What the person typed searches as words: Jira reads these signs as operators and refuses a query they break. */
export function searchQuery(project: string, query: IssueQuery) {
  const words = (query.search ?? "").replace(/[^\p{L}\p{N}_\s]/gu, " ").trim().split(/\s+/).join(" ")
  return [
    `project = ${quote(project)}`,
    "statusCategory != Done",
    ...(words ? [`text ~ ${quote(`${words}*`)}`] : []),
    ...(query.label ? [`labels = ${quote(query.label)}`] : []),
    ...(query.assigned ? ["assignee = currentUser()"] : []),
  ]
    .join(" AND ")
    .concat(" ORDER BY updated DESC")
}

export function list(site: Site, project: string, query: IssueQuery) {
  return Effect.gen(function* () {
    const page = query.page ?? 1
    const labels = page > 1 ? [] : yield* labelsOf(site, project)
    const typed = query.search?.trim() ?? ""
    const key = parseReference(typed)?.key ?? (/^#?\d{1,15}$/.test(typed) ? { project, number: Number(typed.replace("#", "")) } : undefined)
    if (key?.project === project) {
      const found = yield* get(site, `/issue/${keyText(key)}`, { fields: SUMMARY_FIELDS }, Summary).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.succeed(undefined),
        ),
      )
      // An issue moved to another project still answers to its old key.
      const open = found && found.fields.status?.statusCategory?.key !== "done" && parseKey(found.key)?.project === project
      return { issues: open ? summary(site, found) : [], labels, more: false } satisfies IssuePage
    }
    const params = { jql: searchQuery(project, query), fields: SUMMARY_FIELDS, maxResults: String(ISSUES_PER_PAGE) }
    let found = yield* get(site, "/search/jql", params, Search).pipe(
      Effect.mapError((error) =>
        error.status === 400
          ? new JiraError({ reason: `Jira has no project ${project} that this token's user can see.`, status: 400 })
          : error,
      ),
    )
    // Jira has no page numbers: each page only names the next one.
    for (let at = 1; at < page; at++) {
      if (!found.nextPageToken) return { issues: [], labels, more: false } satisfies IssuePage
      found = yield* get(site, "/search/jql", { ...params, nextPageToken: found.nextPageToken }, Search)
    }
    return {
      issues: found.issues.flatMap((issue) => summary(site, issue)),
      labels,
      more: Boolean(found.nextPageToken),
    } satisfies IssuePage
  })
}

/** The labels of the project's open issues. Jira lists labels only for the whole site. */
const labelsOf = (site: Site, project: string) =>
  get(
    site,
    "/search/jql",
    {
      jql: `project = ${quote(project)} AND statusCategory != Done AND labels IS NOT EMPTY ORDER BY updated DESC`,
      fields: "labels",
      maxResults: "100",
    },
    Labels,
  ).pipe(
    Effect.map((found) =>
      [...new Set(found.issues.flatMap((issue) => issue.fields.labels ?? []))].toSorted((a, b) => a.localeCompare(b)),
    ),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

export function read(site: Site, key: Key) {
  return Effect.gen(function* () {
    const path = `/issue/${keyText(key)}`
    const issue = yield* get(site, path, { fields: FULL_FIELDS, expand: "renderedFields" }, Full).pipe(
      Effect.mapError((error) => explain(error, key)),
    )
    const found: Array<(typeof Comments.Type)["comments"][number]> = []
    let total = 0
    for (let page = 0; page < COMMENT_PAGES; page++) {
      const answer = yield* get(
        site,
        `${path}/comment`,
        {
          startAt: String(page * COMMENTS_PER_PAGE),
          maxResults: String(COMMENTS_PER_PAGE),
          orderBy: "created",
          expand: "renderedBody",
        },
        Comments,
      )
      total = answer.total
      found.push(...answer.comments)
      if (answer.comments.length === 0 || found.length >= total) break
    }
    const attachments = (issue.fields.attachment ?? []).map(
      (file): Attachment => ({
        id: String(file.id),
        name: file.filename,
        ...(file.mimeType ? { mime: file.mimeType } : {}),
        ...(file.size ? { size: file.size } : {}),
      }),
    )
    const [head] = summary(site, issue)
    if (!head) return yield* new JiraError({ reason: `Jira sent an issue with an unexpected key: ${issue.key}.` })
    const fields = issue.fields
    return {
      ...head,
      labels: [...head.labels, ...(fields.issuetype ? [fields.issuetype.name] : [])],
      body: markdown(site, attachments, fields.description, issue.renderedFields?.description),
      comments: found.flatMap((comment) => {
        const body = markdown(site, attachments, comment.body, comment.renderedBody)
        return body ? [{ author: comment.author?.displayName, body, created: created(comment.created) }] : []
      }),
      truncated: total > found.length,
      // Every one of them: a file attached to the issue may be in no text.
      files: attachments.map((file) => fileOf(site, file)),
      attachments,
      key: issue.key,
      status: fields.status?.name,
      type: fields.issuetype?.name,
      priority: fields.priority?.name,
      assignee: fields.assignee?.displayName,
      parent: fields.parent ? related(fields.parent) : undefined,
      subtasks: (fields.subtasks ?? []).map(related),
    } satisfies Details
  })
}

/** Writes a comment as the token's user and returns its address. */
export function comment(site: Site, key: Key, markdown: string) {
  return send(
    site,
    HttpClientRequest.post(`${base(site)}/issue/${keyText(key)}/comment`).pipe(
      HttpClientRequest.bodyJsonUnsafe({ body: Adf.fromMarkdown(markdown) }),
    ),
    Schema.Struct({ id: Schema.String }),
  ).pipe(
    Effect.map(({ id }) => ({ id, url: `${browseUrl(site.url, keyText(key))}?focusedCommentId=${id}` })),
    Effect.mapError((error) => explain(error, key)),
  )
}

export const fileOf = (site: Pick<Site, "url" | "api">, file: Attachment): IssueFile => ({
  reference: attachmentUrl(site, file.id),
  name: file.name,
  from: [{ url: `${base(site)}/attachment/content/${encodeURIComponent(file.id)}`, auth: true }],
})

/** The address the issue's Markdown shows an attachment by, whichever way the token goes. */
const attachmentUrl = (site: Pick<Site, "url">, id: string) => `${base({ url: site.url })}/attachment/content/${encodeURIComponent(id)}`

/**
 * A text with the attachments it shows as links to them. ADF names an upload only by its file name, when it does; for
 * the others, the same text as HTML has the attachments' ids, in the same order.
 */
const markdown = (
  site: Site,
  attachments: ReadonlyArray<Attachment>,
  document: unknown,
  html: string | null | undefined,
) => {
  const ids = [...(html ?? "").matchAll(/<img\b[^>]*?\bsrc="[^"]*\/attachment\/(?:content\/|thumbnail\/)?(\d+)/g)].map(
    (match) => match[1],
  )
  let uploads = 0
  Adf.toMarkdown(document, () => String(uploads++))
  // A file that is no image shows as something else in the HTML, and the order no longer matches.
  const shown = ids.length === uploads ? ids : []
  return Adf.toMarkdown(document, (name, index) => {
    const named = attachments.filter((entry) => entry.name === name)
    const file = named.length === 1 ? named[0] : (attachments.find((entry) => entry.id === shown[index]) ?? named[0])
    if (!file) return `*(attached file${name ? `: ${name}` : ""})*`
    const text = file.name.replace(/[[\]]/g, "")
    return `${file.mime?.startsWith("image/") ? "!" : ""}[${text}](${attachmentUrl(site, file.id)})`
  })
}

function summary(site: Site, issue: typeof Summary.Type) {
  const key = parseKey(issue.key)
  if (!key) return []
  return [
    {
      number: key.number,
      title: issue.fields.summary ?? "",
      url: browseUrl(site.url, issue.key),
      labels: issue.fields.labels ?? [],
      author: issue.fields.reporter?.displayName,
    },
  ]
}

const related = (issue: typeof Related.Type) =>
  [issue.key, issue.fields?.summary, issue.fields?.status ? `[${issue.fields.status.name}]` : ""].filter(Boolean).join(" ")

/** Jira writes a time zone without its colon, as in `+0000`, which not every engine reads. */
const created = (text: string) => Date.parse(text.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"))

/** Jira answers "not found" for what the token's user may not see. */
const explain = (error: JiraError, key: Key) =>
  error.status === 404
    ? new JiraError({
        reason: `Jira has no issue ${keyText(key)} that this token's user can see.`,
        status: 404,
      })
    : error
