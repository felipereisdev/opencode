export * as RegisteredProjectInstructions from "./instructions.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { Instructions } from "../instructions/index.js"
import { Location } from "../location.js"
import { ProjectWorkspace } from "./workspace.js"

const Summary = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String.pipe(Schema.optional),
  repositories: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      path: Schema.String,
      base: Schema.String.pipe(Schema.optional),
      /** What the Session makes of it: the one it runs in, one it changes in place, one it only reads, or its worktree. */
      use: Schema.Literals(["current", "editable", "reference", "worktree"]),
    }),
  ),
})
type Summary = typeof Summary.Type

const NOTES = {
  current: "This session's workspace.",
  editable: undefined,
  reference: "Read only here: no worktree yet.",
  worktree: "This session's worktree of it.",
} as const

const entries = (projects: ReadonlyArray<Summary>) =>
  projects.flatMap((project) => [
    "  <project>",
    `    <name>${project.name}</name>`,
    ...(project.description === undefined ? [] : [`    <description>${project.description}</description>`]),
    ...project.repositories.flatMap((repository) => [
      "    <repository>",
      `      <name>${repository.name}</name>`,
      `      <path>${repository.path}</path>`,
      ...(repository.base === undefined ? [] : [`      <base_branch>${repository.base}</base_branch>`]),
      ...(NOTES[repository.use] ? [`      <note>${NOTES[repository.use]}</note>`] : []),
      "    </repository>",
    ]),
    "  </project>",
  ])

const WHICH =
  "- Work out from each request which repositories it concerns: often one, sometimes several (a full-stack change can touch the API, the web app and the migrations). When the request does not settle it, search the repositories before you choose."
const CONTRACT =
  "- When a change crosses repositories, keep the contract between them consistent, and say at the end which repositories you changed."

const IN_PLACE = [
  "The user works on the project as a whole: this session's workspace is only where it starts, and the user may not say which repository a request is about.",
  `${WHICH} This session's workspace is not necessarily one of them.`,
  "- All of them are in scope for reading and editing. Use absolute paths outside this session's workspace, and run git and each repository's commands inside the repository they are about.",
  "- Create a branch or a worktree only in the repositories you change, never in all of them.",
  "- Only the workspace's instructions file is loaded. Before you change another repository, read its own `AGENTS.md` or `CLAUDE.md`, when it has one, and follow it.",
  CONTRACT,
].join("\n")

const IN_FOLDER = [
  "The user works on the project as a whole, and may not say which repository a request is about. This session's workspace is a folder of its own, not a git repository: it holds a git worktree of each repository this session changes, so the user's checkouts stay as they are.",
  WHICH,
  "- Read any repository at its path above. Never edit, commit or switch branches in one that has no worktree here.",
  "- Before you change a repository, create its worktree with `repository_checkout`, then work in the path it returns. Do it only for the repositories the work changes, never for one you only read.",
  "- Run git and each repository's commands inside its worktree, and read its own `AGENTS.md` or `CLAUDE.md`, when it has one, before you change it.",
  CONTRACT,
].join("\n")

const render = (projects: ReadonlyArray<Summary>) =>
  [
    "This session belongs to a project made up of several repositories.",
    "<project_repositories>",
    ...entries(projects),
    "</project_repositories>",
    projects.some((project) => project.repositories.some((entry) => entry.use === "current")) ? IN_PLACE : IN_FOLDER,
  ].join("\n")

const update = Instructions.listUpdate<Summary>({
  key: (project) => project.id,
  changed: (before, after) => JSON.stringify(before) !== JSON.stringify(after),
  entries,
  render,
  text: {
    replaced: "The project's repositories have changed. This list supersedes the previous one.",
    added: "This session also belongs to these projects of several repositories:",
    changed: "The project's repositories have changed. Each entry replaces the one previously listed for that project:",
    removed: () => "A project listed before no longer has several repositories that include this session's workspace.",
  },
})

export interface Interface {
  /** Tells the agent the repositories of the registered projects the Location's repository is part of. */
  readonly load: () => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/RegisteredProjectInstructions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const location = yield* Location.Service
    const workspace = yield* ProjectWorkspace.Service

    return Service.of({
      load: Effect.fn("RegisteredProjectInstructions.load")(function* () {
        const { kind, projects } = yield* workspace.info()
        // A board task's prompts list its repositories, with their branches.
        const summaries = (kind === "task" ? [] : projects).map((project) => ({
          id: project.id,
          name: project.name,
          ...(project.description === undefined ? {} : { description: project.description }),
          repositories: project.repositories.map((repository) => ({
            name: repository.name,
            path: repository.checkout ?? repository.directory,
            ...(repository.base === undefined ? {} : { base: repository.base }),
            use:
              kind === "folder"
                ? repository.checkout
                  ? ("worktree" as const)
                  : ("reference" as const)
                : repository.projectID === location.project.id
                  ? ("current" as const)
                  : ("editable" as const),
          })),
        }))
        return Instructions.make<ReadonlyArray<Summary>>({
          key: Instructions.Key.make("core/project-repositories"),
          codec: Schema.toCodecJson(Schema.Array(Summary)),
          read: Effect.succeed(summaries.length === 0 ? Instructions.removed : summaries),
          render: {
            initial: render,
            changed: update,
            removed: () => "This session's workspace is no longer part of a project of several repositories.",
          },
        })
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [Location.node, ProjectWorkspace.node] })
