export * as WikiRules from "./rules.js"

import { Jev } from "../task/jev.js"
import { fold } from "./search.js"

export const SLUG_MAX = 120
export const TITLE_MAX = 200
export const SUMMARY_MAX = 240
/** Bytes of Markdown. */
export const CONTENT_MAX = 64 * 1024
/** Bytes of a page an agent writes: what Jev reads whole. A larger subject becomes more than one page. */
export const AGENT_CONTENT_MAX = 8 * 1024
export const RATIONALE_MAX = 1_000
export const PROPOSALS_PER_SESSION = 3
/** A scan reads the whole repository, so it may propose more. */
export const PROPOSALS_PER_SCAN = 15
/** Earlier versions kept per page. */
export const VERSIONS_PER_PAGE = 20

/** What belongs in a wiki, in the same words for the agents that propose and for Jev, who judges. */
export const DURABLE =
  "a fact about the project that would change how a different task is done and is costly to rediscover from the code or the instructions file"

const chars = (text: string) => [...text].length

export const bytes = (text: string) => Buffer.byteLength(text, "utf8")

/** A kebab-case slug made from a title, accents folded: "Ordem de locks" gives `ordem-de-locks`. */
export const slugify = (title: string) =>
  fold(title)
    .text.replace(/[^a-z0-9]+/g, "-")
    .slice(0, SLUG_MAX)
    .replace(/^-+|-+$/g, "")

/** `slug` with the first number that makes it none of `used`: `deploy` gives `deploy-2`. */
export const freeSlug = (slug: string, used: ReadonlySet<string>) => {
  const numbered = Array.from({ length: used.size + 1 }, (_, index) => {
    const suffix = `-${index + 2}`
    return slug.slice(0, SLUG_MAX - suffix.length).replace(/-+$/, "") + suffix
  })
  return numbered.find((entry) => !used.has(entry)) ?? slug
}

/** Why `slug` is not a valid slug, or undefined. */
export const slugError = (slug: string) => {
  if (slug.length === 0 || slug.length > SLUG_MAX) return `The slug must have 1 to ${SLUG_MAX} characters`
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug))
    return `The slug "${slug}" must be kebab-case: lowercase letters, digits and single hyphens`
  return undefined
}

/** Why a page's fields are invalid, or undefined. */
export const pageError = (page: {
  readonly slug: string
  readonly title: string
  readonly summary: string
  readonly content: string
}) => {
  const slug = slugError(page.slug)
  if (slug) return slug
  const title = page.title.trim()
  if (title.length === 0 || chars(title) > TITLE_MAX) return `The title must have 1 to ${TITLE_MAX} characters`
  if (chars(page.summary) > SUMMARY_MAX)
    return `The summary has ${chars(page.summary)} characters; at most ${SUMMARY_MAX}`
  if (/[\r\n]/.test(page.summary)) return "The summary must be one line"
  const size = bytes(page.content)
  if (size > CONTENT_MAX) return `The content has ${size} bytes; at most ${CONTENT_MAX} (64 KB)`
  return undefined
}

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/

/** Whether any text looks like it holds a secret: a token, a key or a private key. */
export const hasSecret = (...texts: ReadonlyArray<string>) =>
  texts.some((text) => PRIVATE_KEY.test(text) || Jev.redact(text, Number.POSITIVE_INFINITY) !== text)
