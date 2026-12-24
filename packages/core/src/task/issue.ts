export * as TaskIssue from "./issue.js"

import type { BlobStore } from "@opencode/schema/blob-store"
import type { Task } from "@opencode/schema/task"

/** A file of the issue as the board keeps it. */
export interface ImportedFile {
  readonly reference: string
  readonly blobID: BlobStore.ID
  readonly name: string
  readonly mime: string
}

/** The task's kind from the issue's labels, such as `bug`, `type::bug` or `enhancement`. */
export const kindOf = (labels: ReadonlyArray<string>): Task.Kind | undefined => {
  const words = new Set(labels.flatMap((label) => label.toLowerCase().split(/[^a-z]+/)))
  if (["bug", "defect", "regression"].some((word) => words.has(word))) return "bug"
  if (["feature", "feat", "story"].some((word) => words.has(word))) return "feature"
  if (["enhancement", "improvement"].some((word) => words.has(word))) return "improvement"
  return undefined
}

/** Where a pull request goes, or issues come from. */
interface Site {
  readonly host: Task.IssueHost
  readonly url: string
}

/** Whether the issue is on this site: two servers of one kind may each have a project of the same name. */
export const sameSite = (source: Task.Source | undefined, site: Site) =>
  source?.host === site.host && new URL(source.url).hostname === new URL(site.url).hostname

/** The line that has the host close the issue once the pull request merges into the default branch. */
export const closes = (
  source: Task.Source | undefined,
  target: Site & { readonly projectPath: string },
) => {
  if (!source || !sameSite(source, target)) return undefined
  if (source.project.toLowerCase() === target.projectPath.toLowerCase()) return `Closes #${source.number}`
  return `Closes ${source.project}#${source.number}`
}

/** A Jira issue's key, such as `ABC-123`. */
const jiraKey = (source: Task.Source | undefined) =>
  source?.host === "jira" ? `${source.project}-${source.number}` : undefined

/** The pull request's title. Jira links a pull request to the issue whose key its title has. */
export const pullRequestTitle = (title: string, source: Task.Source | undefined) => {
  const key = jiraKey(source)
  if (!key || new RegExp(`\\b${key}\\b`).test(title)) return title
  return `${title} (${key})`
}

/** The line that names an issue kept elsewhere in the pull request, which leaves the issue itself as it is. */
export const mentions = (source: Task.Source | undefined, target: Site) => {
  if (!source || sameSite(source, target)) return undefined
  const key = jiraKey(source)
  return key ? `Jira: [${key}](${source.url})` : `Issue: [${source.project}#${source.number}](${source.url})`
}

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "application/pdf": "pdf",
}

/** A name for an upload whose address has none, such as `image-2.png`. */
export const fileName = (mime: string, index: number) => {
  const extension = EXTENSIONS[mime]
  const type = mime.split("/")[0]
  return `${type === "image" || type === "video" ? type : "file"}-${index}${extension ? `.${extension}` : ""}`
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const target = (file: ImportedFile) =>
  `attachments/${file.blobID}/${encodeURIComponent(file.name).replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29"))}`

const markdown = (file: ImportedFile, alt = file.name) =>
  `${file.mime.startsWith("image/") ? "!" : ""}[${alt.replace(/[[\]]/g, "")}](${target(file)})`

/** The issue's Markdown with its imported files pointing at the task's attachments. HTML images become Markdown ones. */
export const rewrite = (text: string, files: ReadonlyArray<ImportedFile>) => {
  if (files.length === 0) return text
  const known = new Map(files.map((file) => [file.reference, file]))
  const images = text.replace(/<img\b[^>]*>/gi, (tag) => {
    const file = known.get(/\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? "")
    if (!file) return tag
    return markdown(file, /\balt\s*=\s*["']([^"']*)["']/i.exec(tag)?.[1] || file.name)
  })
  // The longest first, so an address that starts with another is not cut short.
  const references = [...known.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)
  return images.replace(new RegExp(references.map((ref) => `<${ref}>|${ref}`).join("|"), "g"), (match, offset: number) => {
    const file = known.get(match.replace(/^<|>$/g, ""))
    if (!file) return match
    // Already the target of a link or an HTML attribute.
    if (!match.startsWith("<") && /(\]\(|["'])$/.test(images.slice(0, offset))) return target(file)
    return markdown(file)
  })
}
