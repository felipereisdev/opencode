import { Option, type Stream } from "effect"

/** What the import dialog asks a host for. */
export interface IssueQuery {
  readonly search?: string
  readonly label?: string
  /** Only issues assigned to the token's user. */
  readonly assigned?: boolean
  /** From 1. */
  readonly page?: number
}

export interface IssueSummary {
  readonly number: number
  readonly title: string
  readonly url: string
  readonly labels: ReadonlyArray<string>
  readonly author?: string
  /** Absent when the host does not count them in a list. */
  readonly comments?: number
}

export interface IssuePage {
  readonly issues: ReadonlyArray<IssueSummary>
  /** The repository's labels, only on the first page. */
  readonly labels: ReadonlyArray<string>
  readonly more: boolean
}

export interface IssueComment {
  readonly author?: string
  readonly body: string
  /** Epoch millis. */
  readonly created: number
}

/** A file uploaded to the issue's host and referenced in its text. */
export interface IssueFile {
  /** The reference as the text has it. */
  readonly reference: string
  /** Addresses to download it from, the best first. The token goes only to those marked `auth`. */
  readonly from: ReadonlyArray<{ readonly url: string; readonly auth: boolean }>
  /** The uploaded file's name, when the reference carries one. */
  readonly name?: string
}

export interface Issue extends Omit<IssueSummary, "comments"> {
  /** Markdown. */
  readonly body: string
  /** Oldest first. */
  readonly comments: ReadonlyArray<IssueComment>
  /** Whether the issue has more comments than were read. */
  readonly truncated: boolean
  readonly files: ReadonlyArray<IssueFile>
}

export interface Download<E> {
  readonly stream: Stream.Stream<Uint8Array, E>
  readonly mime?: string
}

export const ISSUES_PER_PAGE = 30
export const COMMENTS_PER_PAGE = 100
/** Pages of comments read per issue; the most recent ones past them stay on the issue. */
export const COMMENT_PAGES = 5

/** An issue number typed in the search, with or without `#`. */
export const issueNumber = (search: string | undefined) => {
  const match = /^#?(\d{1,15})$/.exec(search?.trim() ?? "")
  return match ? Number(match[1]) : undefined
}

export const uniqueFiles = (files: ReadonlyArray<IssueFile>) => [
  ...new Map(files.map((file) => [file.reference, file])).values(),
]

/** A file's name from an address; one that is not valid percent-encoding stays as it is. */
export const decodeName = (name: string) => Option.getOrElse(decodeComponent(name), () => name)

const decodeComponent = Option.liftThrowable(decodeURIComponent)
