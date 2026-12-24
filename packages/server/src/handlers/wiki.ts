import { RegisteredProject } from "@opencode/core/registered-project"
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
  const registry = yield* RegisteredProject.Service
  /** Runs on the project's wiki, also when the request names one of its repositories. */
  const on = <A>(
    projectID: Wiki.Owner,
    use: (owner: Wiki.Owner) => Effect.Effect<A, Wiki.NotFoundError | Wiki.InvalidError>,
  ) => data(Effect.flatMap(registry.wiki(projectID), use))
  return {
    settings: () => data(wiki.settings),
    configure: (payload: SettingsPayload) => data(wiki.configure(payload)),
    list: (projectID: Wiki.Owner) => on(projectID, wiki.list),
    search: (projectID: Wiki.Owner, query: SearchQuery) =>
      on(projectID, (owner) => wiki.search(owner, query.query, query.limit)),
    get: (projectID: Wiki.Owner, slug: string) => on(projectID, (owner) => wiki.get(owner, slug)),
    create: (projectID: Wiki.Owner, payload: PageCreatePayload) =>
      on(projectID, (owner) => wiki.create(owner, payload)),
    update: (projectID: Wiki.Owner, slug: string, payload: PageUpdatePayload) =>
      on(projectID, (owner) => wiki.update(owner, slug, payload)),
    remove: (projectID: Wiki.Owner, slug: string) =>
      on(projectID, (owner) => wiki.remove(owner, slug)).pipe(Effect.as(HttpApiSchema.NoContent.make())),
    versions: (projectID: Wiki.Owner, slug: string) => on(projectID, (owner) => wiki.versions(owner, slug)),
    deleted: (projectID: Wiki.Owner) => on(projectID, wiki.deleted),
    restore: (projectID: Wiki.Owner, versionID: Wiki.VersionID) =>
      on(projectID, (owner) => wiki.restore(owner, versionID)),
    proposals: (projectID: Wiki.Owner, query: ProposalListQuery) =>
      on(projectID, (owner) => wiki.proposals(owner, query.status)),
    accept: (projectID: Wiki.Owner, proposalID: Wiki.ProposalID) =>
      on(projectID, (owner) => wiki.accept(owner, proposalID)),
    reject: (projectID: Wiki.Owner, proposalID: Wiki.ProposalID, payload: RejectPayload) =>
      on(projectID, (owner) => wiki.reject(owner, proposalID, payload)),
    scan: (projectID: Wiki.Owner) =>
      on(projectID, (owner) => Effect.map(scans.get(owner), (scan) => scan ?? null)),
    startScan: (projectID: Wiki.Owner) => on(projectID, scans.start),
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
