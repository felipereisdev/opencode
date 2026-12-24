export * as Snapshot from "./snapshot.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { Clock, Context, Effect, Fiber, Layer, Schema, Scope } from "effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { FSUtil } from "@opencode/util/fs-util"
import { Environment } from "./environment/index.js"
import { Git } from "./git.js"
import { Global } from "@opencode/util/global"
import { Location } from "./location.js"
import { ProjectWorkspace } from "./registered-project/workspace.js"
import { AbsolutePath, RelativePath } from "./schema.js"
import { ID } from "@opencode/schema/snapshot"
import { Hash } from "@opencode/util/hash"
import { State } from "./state.js"

export { ID }

export class Error extends Schema.TaggedError<Error>()("Snapshot.Error", {
  operation: Schema.Literals(["capture", "files", "diff", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * One Git tree per captured repository. The Location's own comes first, `-` when it is no repository, followed by a
 * `,path=tree` for each other repository its Sessions change (see `ProjectWorkspace`), with the path relative to the
 * project root. With no other repository the ID is just the tree, as it always was.
 */
interface Trees {
  readonly own?: Git.TreeID
  readonly others: ReadonlyMap<string, Git.TreeID>
}

const formatTrees = (trees: Trees) =>
  ID.make(
    [
      trees.own ?? "-",
      ...Array.from(trees.others, ([name, tree]) => `${encodeURIComponent(name)}=${tree}`).toSorted(),
    ].join(","),
  )

const parseTrees = (id: ID): Trees => {
  const [own, ...others] = id.split(",")
  return {
    own: own === "-" || !own ? undefined : Git.TreeID.make(own),
    others: new Map(
      others.map((entry) => {
        const split = entry.lastIndexOf("=")
        return [decodeURIComponent(entry.slice(0, split)), Git.TreeID.make(entry.slice(split + 1))] as const
      }),
    ),
  }
}

/** The file in a snapshot store that keeps the first tree captured of a worktree. */
const FIRST = "opencode-first-tree"

export interface CompareInput {
  readonly from: ID
  readonly to: ID
}

export interface DiffInput extends CompareInput {
  readonly context?: number
  readonly paths?: readonly RelativePath[]
}

export interface RestoreInput {
  /** Paths are relative to the project root; one in another repository starts with that repository's own path. */
  readonly files: ReadonlyMap<RelativePath, ID>
}

export type Editor = {
  configure: (enabled: boolean) => void
}

export interface Interface extends State.Transformable<Editor> {
  /**
   * Capture the current Location-scoped filesystem state, and that of the other
   * repositories its Sessions change, as content-addressed trees. Returns `undefined` when snapshots are disabled, unsupported, or the
   * best-effort capture fails.
   */
  readonly capture: () => Effect.Effect<ID | undefined>

  /**
   * List project-relative paths changed between two captured trees without
   * loading file contents or generating patches.
   */
  readonly files: (input: CompareInput) => Effect.Effect<readonly RelativePath[], Error>

  /**
   * Generate structured per-file diffs between two captured trees. `context`
   * controls unchanged lines around each unified diff hunk.
   */
  readonly diff: (input: DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>

  /**
   * Restore selected project-relative paths from their associated trees. A path
   * absent from its selected tree is removed; paths outside the map are untouched.
   */
  readonly restore: (input: RestoreInput) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

const noop: Interface = {
  transform: () => Effect.succeed({ dispose: Effect.void }),
  reload: () => Effect.void,
  capture: () => Effect.undefined,
  files: () => Effect.succeed([]),
  diff: () => Effect.succeed([]),
  restore: () => Effect.void,
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    if (!environment.local) return Service.of(noop)
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const lifetime = yield* Scope.Scope
    const state = State.create<{ enabled: boolean }, Editor>({
      name: "snapshot",
      initial: () => ({ enabled: true }),
      editor: (editor) => ({
        configure: (enabled) => {
          editor.enabled = enabled
        },
      }),
    })
    const workspace = yield* ProjectWorkspace.Service
    const root = location.project.directory

    interface Store {
      /** The repository's path from the project root: empty for the Location's own. */
      readonly name: string
      readonly source: Git.Repository
      readonly worktree: AbsolutePath
      readonly snapshotRepository: Git.Repository
    }

    const open = Effect.fnUntraced(function* (directory: AbsolutePath, name: string) {
      const source = yield* git.repo.discover(directory)
      if (!source) return yield* new Error({ operation: "capture", message: "Project is not a Git repository" })
      const worktree = AbsolutePath.make(yield* fs.realPath(source.worktree).pipe(Effect.orDie))
      const projectID = name === "" ? location.project.id : yield* storeProject(directory)
      const gitDirectory = AbsolutePath.make(path.join(global.data, "snapshot", projectID, Hash.fast(worktree)))
      const snapshotRepository = (yield* fs.existsSafe(path.join(gitDirectory, "HEAD")))
        ? new Git.Repository({ worktree, gitDirectory, commonDirectory: gitDirectory })
        : yield* git.repo
            .create({ worktree, gitDirectory, seed: source })
            .pipe(Effect.mapError((cause) => failure("capture", cause)))
      return { name, source, worktree, snapshotRepository } satisfies Store
    })

    /** The project another repository belongs to, so its Sessions and this Location's share one store. */
    const storeProject = (directory: AbsolutePath) =>
      Effect.map(
        workspace.info(),
        ({ projects }) =>
          projects.flatMap((project) => project.repositories).find((entry) => entry.checkout === directory)
            ?.projectID ?? location.project.id,
      )

    // Cache a scope-owned fiber so caller cancellation stops waiting without poisoning shared initialization.
    const lazy = (directory: AbsolutePath, name: string) =>
      Effect.cached(open(directory, name).pipe(Effect.forkIn(lifetime))).pipe(
        Effect.map((fiber) => fiber.pipe(Effect.uninterruptible, Effect.flatMap(Fiber.join))),
      )
    const repository = yield* lazy(root, "")
    const otherStores = new Map<string, Effect.Effect<Store, Error>>()
    const store = Effect.fnUntraced(function* (name: string) {
      if (name === "") return yield* repository
      const directory = AbsolutePath.make(path.resolve(root, name))
      const known = otherStores.get(name)
      if (known) return yield* known
      const created = yield* lazy(directory, name)
      const winner = otherStores.get(name) ?? created
      otherStores.set(name, winner)
      return yield* winner.pipe(
        // A worktree that is not there yet may be the next time.
        Effect.tapError(() => Effect.sync(() => void otherStores.delete(name))),
      )
    })
    const others = Effect.map(workspace.others(), (directories) =>
      directories.map((directory) => path.relative(root, directory).replaceAll("\\", "/")),
    )

    // The worktree is a real path, so the Location must be one too: a symlinked or junctioned path would fall outside
    // it, and a path in another letter case would become a pathspec that matches nothing.
    const scope = Effect.fnUntraced(function* (store: Store) {
      if (store.name !== "") return RelativePath.make(".")
      const directory = yield* fs
        .realPath(location.directory)
        .pipe(Effect.mapError((cause) => failure("capture", cause)))
      if (!FSUtil.contains(store.worktree, directory))
        return yield* new Error({ operation: "capture", message: "Location is outside the project" })
      return RelativePath.make(path.relative(store.worktree, directory).replaceAll("\\", "/") || ".")
    })

    const owns = location.vcs?.type === "git"

    // A home folder or the filesystem root, opened as a Git worktree (a dotfiles repository), would be copied into the
    // store on every turn, the store's own files included. Such a folder isn't snapshotted.
    const isTooBroad = Effect.fnUntraced(function* (folder: string) {
      const real = (value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => path.resolve(value)))
      const directory = yield* real(folder)
      const reason =
        directory === path.parse(directory).root
          ? "the filesystem root"
          : directory === (yield* real(global.home))
            ? "the home folder"
            : FSUtil.contains(directory, yield* real(global.data))
              ? "a folder that holds OpenCode's own data"
              : undefined
      if (reason) yield* Effect.logWarning(`snapshots are off because ${directory} is ${reason}`)
      return reason !== undefined
    })
    const tooBroad = yield* Effect.cached(isTooBroad(location.directory))
    const broadOthers = new Map<string, boolean>()
    const captured = Effect.fnUntraced(function* (names: ReadonlyArray<string>) {
      for (const name of names)
        if (!broadOthers.has(name)) broadOthers.set(name, yield* isTooBroad(path.resolve(root, name)))
      return names.filter((name) => !broadOthers.get(name))
    })

    // `objects.pack` takes a cross-process lock, so a run that outlasts the interval never overlaps the next.
    const lastPackCheck = new Map<string, number>()
    const packWhenDue = Effect.fnUntraced(function* (repository: Git.Repository) {
      const now = yield* Clock.currentTimeMillis
      if (now - (lastPackCheck.get(repository.gitDirectory) ?? Number.NEGATIVE_INFINITY) < 10 * 60 * 1000) return
      lastPackCheck.set(repository.gitDirectory, now)
      yield* git.objects.pack(repository).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to pack snapshot objects", { cause })),
        Effect.forkIn(lifetime),
      )
    })

    const captureStore = Effect.fnUntraced(function* (store: Store) {
      const tree = yield* git.tree.capture({
        repository: store.snapshotRepository,
        scopes: [yield* scope(store)],
        ignores: store.source,
        maximumUntrackedFileBytes: 2 * 1024 * 1024,
      })
      // Another repository may get its worktree in the middle of a turn, whose first snapshot then lacks it. What it
      // was at first is kept, so the turn's changes can still be told and undone.
      if (store.name !== "")
        yield* fs
          .writeFileString(path.join(store.snapshotRepository.gitDirectory, FIRST), tree, { flag: "wx" })
          .pipe(Effect.ignore)
      yield* packWhenDue(store.snapshotRepository)
      return tree
    })

    const capture = Effect.fn("Snapshot.capture")(function* () {
      if (!state.get().enabled) return undefined
      const names = yield* captured(yield* others)
      const own = owns && !(yield* tooBroad)
      if (!own && names.length === 0 && (yield* workspace.info()).kind === "checkout") return undefined
      return yield* Effect.gen(function* () {
        const [tree, rest] = yield* Effect.all(
          [
            own ? Effect.flatMap(repository, captureStore) : Effect.undefined,
            Effect.forEach(
              names,
              (name) =>
                store(name).pipe(
                  Effect.flatMap(captureStore),
                  Effect.map((tree) => [[name, tree] as const]),
                  // One repository that cannot be captured does not cost the others their snapshot.
                  Effect.catch((cause) =>
                    Effect.logWarning("failed to capture snapshot", { repository: name, cause }).pipe(Effect.as([])),
                  ),
                ),
              { concurrency: 4 },
            ),
          ],
          { concurrency: 2 },
        )
        return formatTrees({ own: tree, others: new Map(rest.flat()) })
      }).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to capture snapshot", { cause }).pipe(Effect.as(undefined))),
      )
    })

    /** A repository's tree in a snapshot, or for one that had no worktree yet, what the worktree was at first. */
    const treeOf = Effect.fnUntraced(function* (trees: Trees, store: Store) {
      const tree = store.name === "" ? trees.own : trees.others.get(store.name)
      if (tree || store.name === "" || (yield* workspace.info()).kind === "checkout") return tree
      return yield* fs.readFileString(path.join(store.snapshotRepository.gitDirectory, FIRST)).pipe(
        Effect.map((first) => Git.TreeID.make(first.trim())),
        Effect.orElseSucceed(() => undefined),
      )
    })

    /** The repositories two snapshots can be compared in, with the tree of each. */
    const comparisons = Effect.fnUntraced(function* (operation: "files" | "diff", input: CompareInput) {
      const from = parseTrees(input.from)
      const to = parseTrees(input.to)
      const names = [...(to.own ? [""] : []), ...to.others.keys()]
      return (yield* Effect.forEach(names, (name) =>
        Effect.gen(function* () {
          const opened = yield* store(name)
          const [before, after] = [yield* treeOf(from, opened), yield* treeOf(to, opened)]
          return before && after && before !== after ? [{ store: opened, from: before, to: after }] : []
        }).pipe(
          Effect.catch((cause) =>
            name === ""
              ? Effect.fail(failure(operation, cause))
              : // Its worktree was removed since.
                Effect.logWarning("failed to open a repository's snapshots", { repository: name, cause }).pipe(
                  Effect.as([]),
                ),
          ),
        ),
      )).flat()
    })

    // Snapshots track every scoped file; the source repository's ignore rules decide what callers see.
    const ignored = Effect.fnUntraced(function* (
      operation: "files" | "diff",
      source: Git.Repository,
      paths: readonly RelativePath[],
    ) {
      return yield* git.index
        .ignored({ repository: source, paths })
        .pipe(Effect.mapError((cause) => failure(operation, cause)))
    })

    const files = Effect.fn("Snapshot.files")(function* (input: CompareInput) {
      return (yield* Effect.forEach(yield* comparisons("files", input), (compared) =>
        Effect.gen(function* () {
          const changed = yield* git.tree
            .files({ repository: compared.store.snapshotRepository, from: compared.from, to: compared.to })
            .pipe(Effect.mapError((cause) => failure("files", cause)))
          if (changed.length === 0) return []
          const skipped = yield* ignored("files", compared.store.source, changed)
          return changed.filter((file) => !skipped.has(file)).map((file) => outward(compared.store.name, file))
        }),
      )).flat()
    })

    const diff = Effect.fn("Snapshot.diff")(function* (input: DiffInput) {
      if (input.paths?.length === 0) return []
      const compared = yield* comparisons("diff", input)
      const selected = input.paths && (yield* byRepository(input.paths.map((file) => [file, undefined] as const)))
      return (yield* Effect.forEach(compared, (compared) =>
        Effect.gen(function* () {
          const paths = selected && [...(selected.get(compared.store.name)?.keys() ?? [])]
          if (paths?.length === 0) return []
          // Only an explicit selection becomes a pathspec; ignored paths are dropped from the result instead.
          const diffs = yield* git.tree
            .diff({
              repository: compared.store.snapshotRepository,
              from: compared.from,
              to: compared.to,
              context: input.context,
              paths,
            })
            .pipe(Effect.mapError((cause) => failure("diff", cause)))
          if (diffs.length === 0) return []
          const files = diffs.map((file) => RelativePath.make(file.file))
          const skipped = yield* ignored("diff", compared.store.source, files)
          return diffs
            .filter((_, index) => !skipped.has(files[index]!))
            .map((entry) => ({ ...entry, file: outward(compared.store.name, entry.file) }))
        }),
      )).flat()
    })

    /** Splits paths from the project root by the repository each is in, relative to that repository. */
    const byRepository = Effect.fnUntraced(function* <A>(files: Iterable<readonly [RelativePath, A]>) {
      const names = yield* others
      const groups = new Map<string, Map<RelativePath, A>>()
      for (const [file, value] of files) {
        const absolute = path.resolve(root, file)
        const name =
          names
            .filter((name) => FSUtil.contains(path.resolve(root, name), absolute))
            .toSorted((a, b) => b.length - a.length)[0] ?? ""
        if (name === "" && (!owns || !FSUtil.contains(root, absolute)))
          return yield* new Error({ operation: "restore", message: `Path escapes the project: ${file}` })
        const group = groups.get(name) ?? new Map<RelativePath, A>()
        const relative = path.relative(path.resolve(root, name), absolute).replaceAll("\\", "/")
        group.set(name === "" ? file : RelativePath.make(relative), value)
        groups.set(name, group)
      }
      return groups
    })

    const restore = Effect.fn("Snapshot.restore")(function* (input: RestoreInput) {
      if (!state.get().enabled || (!owns && (yield* workspace.info()).kind === "checkout"))
        return yield* new Error({ operation: "restore", message: "Snapshots are disabled" })
      // Every repository is resolved before the first one is touched.
      const plans = yield* Effect.forEach(yield* byRepository(input.files), ([name, files]) =>
        Effect.gen(function* () {
          const opened = yield* store(name).pipe(Effect.mapError((cause) => failure("restore", cause)))
          const trees = new Map<RelativePath, Git.TreeID>()
          for (const [file, id] of files) {
            const tree = yield* treeOf(parseTrees(id), opened)
            if (!tree)
              return yield* new Error({ operation: "restore", message: `The snapshot does not hold ${name || file}` })
            trees.set(file, tree)
          }
          return { repository: opened.snapshotRepository, files: trees }
        }),
      )
      yield* Effect.forEach(plans, (plan) => git.tree.restore(plan), { discard: true }).pipe(
        Effect.mapError((cause) => failure("restore", cause)),
      )
    })

    return Service.of({ transform: state.transform, reload: state.reload, capture, files, diff, restore })
  }).pipe(Effect.withSpan("Snapshot.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Environment.node, FSUtil.node, Git.node, Global.node, Location.node, ProjectWorkspace.node],
})

export const noopLayer = Layer.succeed(Service, Service.of(noop))

const outward = (name: string, file: string) => RelativePath.make(name === "" ? file : `${name}/${file}`)

function failure(operation: Error["operation"], cause: unknown) {
  if (cause instanceof Error && cause.operation === operation) return cause
  return new Error({
    operation,
    message: cause instanceof globalThis.Error ? cause.message : String(cause),
    cause,
  })
}
