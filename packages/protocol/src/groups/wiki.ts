import { PositiveInt } from "@opencode/schema/schema"
import { Wiki } from "@opencode/schema/wiki"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiSchema, OpenApi } from "effect/http-api"
import { InvalidRequestError, WikiNotFoundError } from "../errors.js"

const EXPERIMENTAL = "Experimental: may change without compatibility guarantees."
const errors = [WikiNotFoundError, InvalidRequestError] as const
/** The project's registered ID, or the ID of one of its repositories: both reach the same wiki. */
const project = { projectID: Wiki.Owner }
const page = { projectID: Wiki.Owner, slug: Schema.String }
const proposal = { projectID: Wiki.Owner, proposalID: Wiki.ProposalID }
const version = { projectID: Wiki.Owner, versionID: Wiki.VersionID }
const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier: `experimental.wiki.${identifier}`,
    summary,
    description: `${description} ${EXPERIMENTAL}`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

export const SettingsPayload = Wiki.SettingsInput.annotate({ identifier: "Wiki.SettingsPayload" })
export type SettingsPayload = typeof SettingsPayload.Type

export const PageCreatePayload = Wiki.PageCreateInput.annotate({ identifier: "Wiki.PageCreatePayload" })
export type PageCreatePayload = typeof PageCreatePayload.Type

export const PageUpdatePayload = Wiki.PageUpdateInput.annotate({ identifier: "Wiki.PageUpdatePayload" })
export type PageUpdatePayload = typeof PageUpdatePayload.Type

export const RejectPayload = Wiki.RejectInput.annotate({ identifier: "Wiki.RejectPayload" })
export type RejectPayload = typeof RejectPayload.Type

export const SearchQuery = Schema.Struct({
  query: Schema.String.annotate({ description: "Key terms. Accents and case are ignored." }),
  limit: Schema.NumberFromString.pipe(Schema.decodeTo(PositiveInt), Schema.optional).annotate({
    description: "Most hits to return. Defaults to 5, at most 10.",
  }),
}).annotate({ identifier: "Wiki.SearchQuery" })
export type SearchQuery = typeof SearchQuery.Type

export const ProposalListQuery = Schema.Struct({
  status: Wiki.ProposalStatus.pipe(Schema.optional).annotate({ description: "Defaults to pending." }),
}).annotate({ identifier: "Wiki.ProposalListQuery" })
export type ProposalListQuery = typeof ProposalListQuery.Type

/** Lives in the `server.experimental` group (see `groups/experimental.ts`). */
export const WikiEndpoints = [
  HttpApiEndpoint.get("wiki.settings.get", "/api/experimental/wiki/settings", {
    success: Schema.Struct({ data: Wiki.Settings }),
    error: errors,
  }).annotateMerge(annotations("settings.get", "Wiki settings", "Read whether Jev curates wiki proposals.")),
  HttpApiEndpoint.patch("wiki.settings.update", "/api/experimental/wiki/settings", {
    payload: SettingsPayload,
    success: Schema.Struct({ data: Wiki.Settings }),
    error: errors,
  }).annotateMerge(
    annotations(
      "settings.update",
      "Update wiki settings",
      "Let Jev accept or reject wiki proposals. It needs the board's Jev key and an autonomy other than off.",
    ),
  ),
  HttpApiEndpoint.get("wiki.page.list", "/api/experimental/wiki/:projectID/page", {
    params: project,
    success: Schema.Struct({ data: Schema.Array(Wiki.PageSummary) }),
    error: errors,
  }).annotateMerge(
    annotations("page.list", "List wiki pages", "List a project's wiki pages by title, without content."),
  ),
  HttpApiEndpoint.get("wiki.search", "/api/experimental/wiki/:projectID/search", {
    params: project,
    query: SearchQuery,
    success: Schema.Struct({ data: Schema.Array(Wiki.SearchHit) }),
    error: errors,
  }).annotateMerge(
    annotations(
      "search",
      "Search the wiki",
      "Rank a project's wiki pages with BM25, best first. Each hit has the best-matching section and a snippet.",
    ),
  ),
  HttpApiEndpoint.get("wiki.page.get", "/api/experimental/wiki/:projectID/page/:slug", {
    params: page,
    success: Schema.Struct({ data: Wiki.Page }),
    error: errors,
  }).annotateMerge(annotations("page.get", "Get wiki page", "Read one wiki page with its Markdown content.")),
  HttpApiEndpoint.post("wiki.page.create", "/api/experimental/wiki/:projectID/page", {
    params: project,
    payload: PageCreatePayload,
    success: Schema.Struct({ data: Wiki.Page }),
    error: errors,
  }).annotateMerge(
    annotations("page.create", "Create wiki page", "Create a wiki page. Without a slug, it is made from the title."),
  ),
  HttpApiEndpoint.patch("wiki.page.update", "/api/experimental/wiki/:projectID/page/:slug", {
    params: page,
    payload: PageUpdatePayload,
    success: Schema.Struct({ data: Wiki.Page }),
    error: errors,
  }).annotateMerge(
    annotations(
      "page.update",
      "Update wiki page",
      "Change a wiki page. A baseVersion other than the page's version is refused: the page changed meanwhile.",
    ),
  ),
  HttpApiEndpoint.delete("wiki.page.delete", "/api/experimental/wiki/:projectID/page/:slug", {
    params: page,
    success: HttpApiSchema.NoContent,
    error: errors,
  }).annotateMerge(
    annotations("page.delete", "Delete wiki page", "Delete a wiki page. Its proposals and versions stay."),
  ),
  HttpApiEndpoint.get("wiki.version.list", "/api/experimental/wiki/:projectID/page/:slug/version", {
    params: page,
    success: Schema.Struct({ data: Schema.Array(Wiki.Version) }),
    error: errors,
  }).annotateMerge(
    annotations(
      "version.list",
      "List wiki page versions",
      "List what a page said before each of its last 20 changes, newest first.",
    ),
  ),
  HttpApiEndpoint.get("wiki.version.deleted", "/api/experimental/wiki/:projectID/deleted", {
    params: project,
    success: Schema.Struct({ data: Schema.Array(Wiki.Version) }),
    error: errors,
  }).annotateMerge(
    annotations(
      "version.deleted",
      "List deleted wiki pages",
      "List the last version of each deleted page, most recently deleted first.",
    ),
  ),
  HttpApiEndpoint.post("wiki.version.restore", "/api/experimental/wiki/:projectID/version/:versionID/restore", {
    params: version,
    success: Schema.Struct({ data: Wiki.Page }),
    error: errors,
  }).annotateMerge(
    annotations(
      "version.restore",
      "Restore wiki page version",
      "Put a version back as its page's newest one. A deleted page comes back.",
    ),
  ),
  HttpApiEndpoint.get("wiki.proposal.list", "/api/experimental/wiki/:projectID/proposal", {
    params: project,
    query: ProposalListQuery,
    success: Schema.Struct({ data: Schema.Array(Wiki.Proposal) }),
    error: errors,
  }).annotateMerge(
    annotations("proposal.list", "List wiki proposals", "List a project's wiki proposals with a status, newest first."),
  ),
  HttpApiEndpoint.post("wiki.proposal.accept", "/api/experimental/wiki/:projectID/proposal/:proposalID/accept", {
    params: proposal,
    success: Schema.Struct({ data: Wiki.Proposal }),
    error: errors,
  }).annotateMerge(
    annotations(
      "proposal.accept",
      "Accept wiki proposal",
      "Apply a pending or rejected proposal to its page. One written against a page that changed since is refused.",
    ),
  ),
  HttpApiEndpoint.post("wiki.proposal.reject", "/api/experimental/wiki/:projectID/proposal/:proposalID/reject", {
    params: proposal,
    payload: RejectPayload,
    success: Schema.Struct({ data: Wiki.Proposal }),
    error: errors,
  }).annotateMerge(annotations("proposal.reject", "Reject wiki proposal", "Reject a pending proposal, with a reason.")),
  HttpApiEndpoint.get("wiki.scan.get", "/api/experimental/wiki/:projectID/scan", {
    params: project,
    success: Schema.Struct({ data: Schema.NullOr(Wiki.Scan) }),
    error: errors,
  }).annotateMerge(
    annotations("scan.get", "Last wiki scan", "Read the project's last scan and how it went; null before the first."),
  ),
  HttpApiEndpoint.post("wiki.scan.start", "/api/experimental/wiki/:projectID/scan", {
    params: project,
    success: Schema.Struct({ data: Wiki.Scan }),
    error: errors,
  }).annotateMerge(
    annotations(
      "scan.start",
      "Scan the project",
      "Have a read-only agent read every repository of the project in the background and propose the pages its wiki lacks. One scan runs at a time per project.",
    ),
  ),
] as const
