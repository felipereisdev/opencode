export * as Wiki from "./wiki.js"

import { Schema } from "effect"
import { ascending } from "./identifier.js"
import { DateTimeUtcFromMillis, PositiveInt, optional, statics } from "./schema.js"
import { SessionID } from "./session-id.js"

/**
 * The project a wiki belongs to: a registered project's ID, whose wiki covers all its repositories. A repository in no
 * registered project has a wiki of its own, under its `Project` ID, until a project takes it.
 */
export const Owner = Schema.String.pipe(Schema.brand("Wiki.Owner"), Schema.annotate({ identifier: "Wiki.Owner" }))
export type Owner = typeof Owner.Type

export const PageID = Schema.String.check(Schema.isStartingWith("wpg_")).pipe(
  Schema.brand("Wiki.PageID"),
  Schema.annotate({ identifier: "Wiki.PageID" }),
  statics((schema) => ({
    create: () => schema.make("wpg_" + ascending()),
  })),
)
export type PageID = typeof PageID.Type

export const ProposalID = Schema.String.check(Schema.isStartingWith("wpr_")).pipe(
  Schema.brand("Wiki.ProposalID"),
  Schema.annotate({ identifier: "Wiki.ProposalID" }),
  statics((schema) => ({
    create: () => schema.make("wpr_" + ascending()),
  })),
)
export type ProposalID = typeof ProposalID.Type

export const VersionID = Schema.String.check(Schema.isStartingWith("wpv_")).pipe(
  Schema.brand("Wiki.VersionID"),
  Schema.annotate({ identifier: "Wiki.VersionID" }),
  statics((schema) => ({
    create: () => schema.make("wpv_" + ascending()),
  })),
)
export type VersionID = typeof VersionID.Type

const Time = Schema.Struct({ created: DateTimeUtcFromMillis, updated: DateTimeUtcFromMillis })

export const PageSummary = Schema.Struct({
  id: PageID,
  projectID: Owner,
  /** Kebab-case, unique in the project. */
  slug: Schema.String,
  title: Schema.String,
  /** One line, at most 240 characters. */
  summary: Schema.String,
  /** 1 when created, incremented on every change. */
  version: PositiveInt,
  time: Time,
}).annotate({ identifier: "Wiki.PageSummary" })
export interface PageSummary extends Schema.Schema.Type<typeof PageSummary> {}

export const Page = Schema.Struct({
  ...PageSummary.fields,
  /** Markdown, at most 64 KB. */
  content: Schema.String,
}).annotate({ identifier: "Wiki.Page" })
export interface Page extends Schema.Schema.Type<typeof Page> {}

/** What a page said before a change replaced it or a deletion removed it. */
export const Version = Schema.Struct({
  id: VersionID,
  projectID: Owner,
  pageID: PageID,
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  content: Schema.String,
  version: PositiveInt,
  time: Schema.Struct({ replaced: DateTimeUtcFromMillis }),
}).annotate({ identifier: "Wiki.Version" })
export interface Version extends Schema.Schema.Type<typeof Version> {}

export const SearchHit = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  /** The heading of the best-matching section, when the match is in the body. */
  section: Schema.String.pipe(optional),
  /** At most 280 characters around the matched terms. */
  snippet: Schema.String,
  /** BM25; higher is better. */
  score: Schema.Number,
}).annotate({ identifier: "Wiki.SearchHit" })
export interface SearchHit extends Schema.Schema.Type<typeof SearchHit> {}

export const ProposalKind = Schema.Literals(["create", "update", "delete"]).annotate({
  identifier: "Wiki.ProposalKind",
})
export type ProposalKind = typeof ProposalKind.Type

export const ProposalStatus = Schema.Literals(["pending", "accepted", "rejected"]).annotate({
  identifier: "Wiki.ProposalStatus",
})
export type ProposalStatus = typeof ProposalStatus.Type

/** Who wrote a proposal. */
export const Author = Schema.Literals(["agent", "user"]).annotate({ identifier: "Wiki.Author" })
export type Author = typeof Author.Type

/**
 * Who decided a proposal and why. On a pending proposal it is why Jev could not decide, so the person sees why it
 * waits for them.
 */
export const Decision = Schema.Struct({
  by: Schema.Literals(["user", "jev"]),
  detail: Schema.String.pipe(optional),
}).annotate({ identifier: "Wiki.Decision" })
export interface Decision extends Schema.Schema.Type<typeof Decision> {}

export const Proposal = Schema.Struct({
  id: ProposalID,
  projectID: Owner,
  kind: ProposalKind,
  /** The page it changes; for `create`, the page it created once accepted. */
  pageID: PageID.pipe(optional),
  slug: Schema.String,
  title: Schema.String,
  summary: Schema.String,
  /** The page's whole new content; for `delete`, the content being deleted. */
  content: Schema.String,
  /** The page version the change was written against. Absent for `create`. */
  baseVersion: PositiveInt.pipe(optional),
  rationale: Schema.String,
  status: ProposalStatus,
  author: Author,
  sessionID: SessionID.pipe(optional),
  /** The board task whose Session proposed it. */
  taskID: Schema.String.pipe(optional),
  decision: Decision.pipe(optional),
  time: Time,
}).annotate({ identifier: "Wiki.Proposal" })
export interface Proposal extends Schema.Schema.Type<typeof Proposal> {}

/** The last scan of a whole project for its wiki. */
export const Scan = Schema.Struct({
  state: Schema.Literals(["running", "done", "failed"]),
  sessionID: SessionID,
  /** Proposals it has made so far. */
  proposals: Schema.Finite,
  /** The agent's closing words, once done. */
  summary: Schema.String.pipe(optional),
  error: Schema.String.pipe(optional),
  time: Schema.Struct({ started: DateTimeUtcFromMillis, ended: DateTimeUtcFromMillis.pipe(optional) }),
}).annotate({ identifier: "Wiki.Scan" })
export interface Scan extends Schema.Schema.Type<typeof Scan> {}

export const Settings = Schema.Struct({
  /** Let Jev accept or reject proposals while the board's Jev is enabled. On by default. */
  autoCurate: Schema.Boolean,
}).annotate({ identifier: "Wiki.Settings" })
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

export const SettingsInput = Schema.Struct({
  autoCurate: Schema.Boolean.pipe(optional),
}).annotate({ identifier: "Wiki.SettingsInput" })
export interface SettingsInput extends Schema.Schema.Type<typeof SettingsInput> {}

export const PageCreateInput = Schema.Struct({
  /** Kebab-case; made from the title when absent. */
  slug: Schema.String.pipe(optional),
  title: Schema.String.check(Schema.isMinLength(1)),
  summary: Schema.String,
  content: Schema.String,
}).annotate({ identifier: "Wiki.PageCreateInput" })
export interface PageCreateInput extends Schema.Schema.Type<typeof PageCreateInput> {}

export const PageUpdateInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1)).pipe(optional),
  summary: Schema.String.pipe(optional),
  content: Schema.String.pipe(optional),
  /** The version the edit started from; a page changed since is refused. */
  baseVersion: PositiveInt,
}).annotate({ identifier: "Wiki.PageUpdateInput" })
export interface PageUpdateInput extends Schema.Schema.Type<typeof PageUpdateInput> {}

export const ProposalInput = Schema.Struct({
  kind: ProposalKind,
  slug: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String.pipe(optional),
  summary: Schema.String.pipe(optional),
  content: Schema.String.pipe(optional),
  baseVersion: PositiveInt.pipe(optional),
  rationale: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ identifier: "Wiki.ProposalInput" })
export interface ProposalInput extends Schema.Schema.Type<typeof ProposalInput> {}

export const RejectInput = Schema.Struct({
  reason: Schema.String.pipe(optional),
}).annotate({ identifier: "Wiki.RejectInput" })
export interface RejectInput extends Schema.Schema.Type<typeof RejectInput> {}
