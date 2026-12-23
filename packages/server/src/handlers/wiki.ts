import { Wiki } from "@opencode/core/wiki"
import { WikiScan } from "@opencode/core/wiki/scan"
import { InvalidRequestError, WikiNotFoundError } from "@opencode/protocol/errors"
import type {
  PageCreatePayload,
  PageUpdatePayload,
  ProposalListQuery,
  RejectPayload,
  SearchQuery,
  SettingsPayload,
} from "@opencode/protocol/groups/wiki"
import type { ProjectID } from "@opencode/schema/project-id"
import { Effect } from "effect"
import { HttpApiSchema } from "effect/http-api"

/** `wiki.*` in the `server.experimental` group. */
export const makeWiki = Effect.gen(function* () {
  const wiki = yield* Wiki.Service
  const scans = yield* WikiScan.Service
  const data = <A>(effect: Effect.Effect<A, Wiki.NotFoundError | Wiki.InvalidError>) =>
    effect.pipe(
      Effect.map((value) => ({ data: value })),
      mapErrors,
    )
  return {
    settings: () => data(wiki.settings),
    configure: (payload: SettingsPayload) => data(wiki.configure(payload)),
    list: (projectID: ProjectID) => data(wiki.list(projectID)),
    search: (projectID: ProjectID, query: SearchQuery) => data(wiki.search(projectID, query.query, query.limit)),
    get: (projectID: ProjectID, slug: string) => data(wiki.get(projectID, slug)),
    create: (projectID: ProjectID, payload: PageCreatePayload) => data(wiki.create(projectID, payload)),
    update: (projectID: ProjectID, slug: string, payload: PageUpdatePayload) =>
      data(wiki.update(projectID, slug, payload)),
    remove: (projectID: ProjectID, slug: string) =>
      wiki.remove(projectID, slug).pipe(Effect.as(HttpApiSchema.NoContent.make()), mapErrors),
    versions: (projectID: ProjectID, slug: string) => data(wiki.versions(projectID, slug)),
    deleted: (projectID: ProjectID) => data(wiki.deleted(projectID)),
    restore: (projectID: ProjectID, versionID: Wiki.VersionID) => data(wiki.restore(projectID, versionID)),
    proposals: (projectID: ProjectID, query: ProposalListQuery) => data(wiki.proposals(projectID, query.status)),
    accept: (projectID: ProjectID, proposalID: Wiki.ProposalID) => data(wiki.accept(projectID, proposalID)),
    reject: (projectID: ProjectID, proposalID: Wiki.ProposalID, payload: RejectPayload) =>
      data(wiki.reject(projectID, proposalID, payload)),
    scan: (projectID: ProjectID) => data(Effect.map(scans.get(projectID), (scan) => scan ?? null)),
    startScan: (projectID: ProjectID) => data(scans.start(projectID)),
  }
})

function mapErrors<A>(effect: Effect.Effect<A, Wiki.NotFoundError | Wiki.InvalidError>) {
  return effect.pipe(
    Effect.catchTags({
      "Wiki.NotFoundError": (error) => Effect.fail(new WikiNotFoundError({ message: error.message })),
      "Wiki.InvalidError": (error) => Effect.fail(new InvalidRequestError({ message: error.message, kind: "wiki" })),
    }),
  )
}
