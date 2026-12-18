export * as WikiRead from "./read.js"

import type { Wiki } from "@opencode/schema/wiki"
import { fold, headings } from "./search.js"

/** Pages up to this many bytes come back whole; larger ones as a summary and a table of contents. */
export const WHOLE_LIMIT = 4 * 1024

export const size = (text: string) => {
  const bytes = Buffer.byteLength(text, "utf8")
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

const header = (page: Wiki.Page) => `${page.slug} · ${page.title} · v${page.version}`

const toc = (page: Wiki.Page) => {
  const list = headings(page.content)
  const top = Math.min(...list.map((heading) => heading.level))
  return list.map(
    (heading) =>
      `${"  ".repeat(heading.level - top)}- ${heading.title} · ${size(page.content.slice(heading.start, heading.blockEnd))}`,
  )
}

/** The heading `name` names: the same text, accents and case aside, else the first that contains it. */
const find = (content: string, name: string) => {
  const wanted = fold(name.replace(/^\s*(§|#+)\s*/, "")).text.trim()
  const list = headings(content)
  const title = (heading: (typeof list)[number]) => fold(heading.title).text
  return list.find((heading) => title(heading) === wanted) ?? list.find((heading) => title(heading).includes(wanted))
}

/**
 * The page as an agent reads it. A page up to 4 KB comes back whole; a larger one as its summary and a table of
 * contents with each heading's size, unless `section` names a heading: then only that heading's block.
 */
export const read = (page: Wiki.Page, section?: string) => {
  if (section?.trim()) {
    const heading = find(page.content, section)
    if (heading) return [header(page), page.content.slice(heading.start, heading.blockEnd).trim()].join("\n")
    const sections = toc(page)
    return [
      header(page),
      `No section "${section}".`,
      ...(sections.length ? ["Sections:", ...sections] : ["The page has no sections."]),
    ].join("\n")
  }
  if (Buffer.byteLength(page.content, "utf8") <= WHOLE_LIMIT) return [header(page), page.content.trim()].join("\n")
  const sections = toc(page)
  return [
    `${header(page)} · ${size(page.content)}`,
    page.summary,
    ...(sections.length
      ? ["Sections (pass one as `section`):", ...sections]
      : ["No sections; first 4 KB:", page.content.slice(0, WHOLE_LIMIT).trim() + "…"]),
  ].join("\n")
}
