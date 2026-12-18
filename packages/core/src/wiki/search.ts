export * as WikiSearch from "./search.js"

import type { Wiki } from "@opencode/schema/wiki"

/**
 * Ranks a project's wiki pages in process with BM25F: a project has tens to hundreds of pages, so an index per project,
 * kept until the next write, costs little and runs the same on every SQLite core uses.
 */

export const SNIPPET_LIMIT = 280
export const DEFAULT_LIMIT = 5
export const MAX_LIMIT = 10

/** Field weights: the title (and slug) count most, then the summary, then the body. */
const WEIGHTS = { title: 3, summary: 2, body: 1 } as const
type Field = keyof typeof WEIGHTS
const FIELDS = Object.keys(WEIGHTS) as ReadonlyArray<Field>
const K1 = 1.2
const B = 0.75
/** Query terms this long also match longer words that start with them, counting half. */
const PREFIX_MIN = 3
const PREFIX_WEIGHT = 0.5

/**
 * Lowercase and without accents, so "Configuração" matches "configuracao". `offsets[i]` is the index in `text` of the
 * character that gave the folded character `i`.
 */
export const fold = (text: string) => {
  let out = ""
  const offsets: number[] = []
  for (let index = 0; index < text.length; ) {
    const char = String.fromCodePoint(text.codePointAt(index)!)
    const folded = char.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "")
    out += folded
    for (let unit = 0; unit < folded.length; unit++) offsets.push(index)
    index += char.length
  }
  return { text: out, offsets }
}

const WORD = /[\p{L}\p{N}_]+/gu

export const tokens = (text: string) => fold(text).text.match(WORD) ?? []

const counts = (words: ReadonlyArray<string>) => {
  const map = new Map<string, number>()
  for (const word of words) map.set(word, (map.get(word) ?? 0) + 1)
  return map
}

/** How often `term` occurs: exact words count 1, longer words that start with it count half. */
const frequency = (map: ReadonlyMap<string, number>, term: string) => {
  let total = map.get(term) ?? 0
  if (term.length < PREFIX_MIN) return total
  for (const [word, n] of map) if (word !== term && word.startsWith(term)) total += n * PREFIX_WEIGHT
  return total
}

export interface Heading {
  readonly title: string
  readonly level: number
  /** Where the heading line starts. */
  readonly start: number
  /** Where the text under the heading line starts. */
  readonly body: number
  /** Where the next heading of any level starts: the section's own text ends here. */
  readonly end: number
  /** Where the next heading of the same or a higher level starts: the block with its subsections ends here. */
  readonly blockEnd: number
}

/** The Markdown ATX headings of `content`, outside code fences, in order. */
export const headings = (content: string): ReadonlyArray<Heading> => {
  const found: Array<{ title: string; level: number; start: number; body: number }> = []
  let fence: string | undefined
  let offset = 0
  for (const line of content.split("\n")) {
    const start = offset
    offset += line.length + 1
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
      continue
    }
    if (fence) continue
    const match = /^\s{0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line)
    if (match)
      found.push({ title: match[2]!.trim(), level: match[1]!.length, start, body: Math.min(offset, content.length) })
  }
  return found.map((heading, index) => ({
    ...heading,
    end: found[index + 1]?.start ?? content.length,
    blockEnd: found.slice(index + 1).find((next) => next.level <= heading.level)?.start ?? content.length,
  }))
}

interface Section {
  readonly title?: string
  readonly text: string
  readonly words: ReadonlyMap<string, number>
  readonly heading: ReadonlyMap<string, number>
}

interface Doc {
  readonly page: Wiki.Page
  readonly fields: Record<Field, ReadonlyMap<string, number>>
  readonly lengths: Record<Field, number>
  readonly sections: ReadonlyArray<Section>
}

export interface Index {
  readonly docs: ReadonlyArray<Doc>
  readonly average: Record<Field, number>
}

const sections = (content: string): ReadonlyArray<Section> => {
  const list = headings(content)
  const lead = content.slice(0, list[0]?.start ?? content.length)
  return [
    ...(lead.trim() ? [{ text: lead, words: counts(tokens(lead)), heading: new Map<string, number>() }] : []),
    ...list.map((heading) => {
      const text = content.slice(heading.body, heading.end)
      return { title: heading.title, text, words: counts(tokens(text)), heading: counts(tokens(heading.title)) }
    }),
  ]
}

export const build = (pages: ReadonlyArray<Wiki.Page>): Index => {
  const docs = pages.map((page): Doc => {
    const title = [...tokens(page.title), ...tokens(page.slug.replaceAll("-", " "))]
    const summary = tokens(page.summary)
    const body = tokens(page.content)
    return {
      page,
      fields: { title: counts(title), summary: counts(summary), body: counts(body) },
      lengths: { title: title.length, summary: summary.length, body: body.length },
      sections: sections(page.content),
    }
  })
  const average = (field: Field) =>
    docs.length ? docs.reduce((sum, doc) => sum + doc.lengths[field], 0) / docs.length : 0
  return { docs, average: { title: average("title"), summary: average("summary"), body: average("body") } }
}

/** A window of at most `SNIPPET_LIMIT` characters of `text` holding the most matched terms, cut at words. */
export const snippet = (text: string, terms: ReadonlyArray<{ term: string; idf: number }>) => {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= SNIPPET_LIMIT) return flat
  const folded = fold(flat)
  const hits = terms.flatMap(({ term, idf }) =>
    [...folded.text.matchAll(new RegExp(`(?<![\\p{L}\\p{N}_])${escape(term)}`, "gu"))].map((match) => ({
      term,
      idf,
      at: folded.offsets[match.index] ?? 0,
    })),
  )
  const width = SNIPPET_LIMIT - 2
  const lead = 40
  const value = (start: number) => {
    const seen = new Map<string, number>()
    for (const hit of hits) if (hit.at >= start && hit.at < start + width) seen.set(hit.term, hit.idf)
    return [...seen.values()].reduce((sum, idf) => sum + idf, 0)
  }
  const candidates = hits.map((hit) => Math.max(0, Math.min(hit.at - lead, flat.length - width)))
  const start = candidates.reduce(
    (best, candidate) => (value(candidate) > value(best) ? candidate : best),
    candidates[0] ?? 0,
  )
  let from = start
  let to = Math.min(flat.length, start + width)
  if (from > 0) {
    const space = flat.indexOf(" ", from)
    if (space !== -1 && space - from < 30) from = space + 1
  }
  if (to < flat.length) {
    const space = flat.lastIndexOf(" ", to)
    if (space > from && to - space < 30) to = space
  }
  return `${from > 0 ? "…" : ""}${flat.slice(from, to).trim()}${to < flat.length ? "…" : ""}`
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** The best pages for `query`, best first, each with the section and snippet that matched best. */
export const search = (index: Index, query: string, limit = DEFAULT_LIMIT): ReadonlyArray<Wiki.SearchHit> => {
  const terms = [...new Set(tokens(query))]
  if (!terms.length || !index.docs.length) return []
  const total = index.docs.length
  const weighted = terms.map((term) => {
    const df = index.docs.filter((doc) => FIELDS.some((field) => frequency(doc.fields[field], term) > 0)).length
    return { term, idf: Math.log(1 + (total - df + 0.5) / (df + 0.5)) }
  })
  return index.docs
    .map((doc) => {
      const score = weighted.reduce((sum, { term, idf }) => {
        const tf = FIELDS.reduce((acc, field) => {
          const n = frequency(doc.fields[field], term)
          if (!n) return acc
          const norm = 1 - B + B * (index.average[field] ? doc.lengths[field] / index.average[field] : 1)
          return acc + (WEIGHTS[field] * n) / norm
        }, 0)
        return sum + (idf * tf * (K1 + 1)) / (tf + K1)
      }, 0)
      return { doc, score }
    })
    .filter((entry) => entry.score > 0)
    .toSorted((a, b) => b.score - a.score || a.doc.page.title.localeCompare(b.doc.page.title))
    .slice(0, Math.min(Math.max(1, Math.floor(limit)), MAX_LIMIT))
    .map(({ doc, score }) => {
      const best = doc.sections
        .map((section) => ({
          section,
          value: weighted.reduce(
            (sum, { term, idf }) => sum + idf * (frequency(section.words, term) + 2 * frequency(section.heading, term)),
            0,
          ),
        }))
        .reduce<{ section?: Section; value: number }>((top, entry) => (entry.value > top.value ? entry : top), {
          value: 0,
        })
      const text = [best.section, ...doc.sections].find((section) => section?.text.trim())?.text ?? doc.page.content
      return {
        slug: doc.page.slug,
        title: doc.page.title,
        summary: doc.page.summary,
        ...(best.section?.title ? { section: best.section.title } : {}),
        snippet: snippet(text, weighted),
        score: Math.round(score * 100) / 100,
      }
    })
}
