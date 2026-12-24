export * as Adf from "./adf.js"

import { Option, Schema } from "effect"

/** A node of the Atlassian Document Format, the JSON that Jira Cloud keeps its rich text in. */
export interface Node {
  readonly type: string
  readonly text?: string
  readonly attrs?: Readonly<Record<string, unknown>>
  readonly marks?: ReadonlyArray<Mark>
  readonly content?: ReadonlyArray<Node>
}

interface Mark {
  readonly type: string
  readonly attrs?: Readonly<Record<string, unknown>>
}

const Attrs = Schema.Record(Schema.String, Schema.Unknown).pipe(Schema.optionalKey)

const Node: Schema.Codec<Node> = Schema.Struct({
  type: Schema.String,
  text: Schema.String.pipe(Schema.optionalKey),
  attrs: Attrs,
  marks: Schema.Array(Schema.Struct({ type: Schema.String, attrs: Attrs })).pipe(Schema.optionalKey),
  content: Schema.Array(Schema.suspend((): Schema.Codec<Node> => Node)).pipe(Schema.optionalKey),
})

const decode = Schema.decodeUnknownOption(Node)

/** Writes the uploaded file a `media` node shows; `index` counts those nodes in the document, from 0. */
export type Media = (name: string | undefined, index: number) => string

/** The document as Markdown. An empty field, which Jira sends as null, is empty text. */
export function toMarkdown(document: unknown, media: Media = (name) => name ?? "") {
  let uploads = 0

  const inline = (nodes: ReadonlyArray<Node> = []): string => nodes.map(inlineNode).join("")

  const inlineNode = (node: Node): string => {
    switch (node.type) {
      case "text":
        return marked(node.text ?? "", node.marks ?? [])
      case "hardBreak":
        return "\n"
      case "mention":
        return `@${attr(node, "text")?.replace(/^@/, "") ?? "someone"}`
      case "emoji":
        return attr(node, "text") ?? attr(node, "shortName") ?? ""
      case "status":
        return `[${attr(node, "text") ?? ""}]`
      case "date":
        return day(attr(node, "timestamp"))
      case "inlineCard":
      case "blockCard":
      case "embedCard":
        return attr(node, "url") ?? ""
      case "media":
      case "mediaInline": {
        const name = attr(node, "alt")
        const url = attr(node, "url")
        if (url) return `![${name ?? ""}](${url})`
        return media(name, uploads++)
      }
      default:
        return node.text ?? inline(node.content)
    }
  }

  const blocks = (nodes: ReadonlyArray<Node> = []): string => nodes.map(block).filter(Boolean).join("\n\n")

  const list = (items: ReadonlyArray<Node> = [], marker: (item: Node, index: number) => string): string =>
    items
      .map((item, index) => {
        // A nested list is a sibling of the items it belongs under.
        if (item.type === "taskList" || item.type === "decisionList") return indent(block(item), "  ")
        const bullet = marker(item, index)
        const body = item.content?.some((child) => isBlock(child.type))
          ? item.content.map(block).filter(Boolean).join("\n")
          : inline(item.content)
        return bullet + indent(body, " ".repeat(bullet.length)).trimStart()
      })
      .join("\n")

  const block = (node: Node): string => {
    switch (node.type) {
      case "heading":
        return `${"#".repeat(Math.min(6, Math.max(1, Number(node.attrs?.level) || 1)))} ${inline(node.content)}`
      case "bulletList":
        return list(node.content, () => "- ")
      case "orderedList": {
        const first = Number(node.attrs?.order ?? 1) || 1
        return list(node.content, (_, index) => `${first + index}. `)
      }
      case "taskList":
        return list(node.content, (item) => (item.attrs?.state === "DONE" ? "- [x] " : "- [ ] "))
      case "decisionList":
        return list(node.content, () => "- ")
      case "codeBlock": {
        const code = (node.content ?? []).map((child) => child.text ?? "").join("")
        const fence = fenceFor(code)
        return `${fence}${attr(node, "language") ?? ""}\n${code}\n${fence}`
      }
      case "blockquote":
      case "panel":
        return indent(blocks(node.content), "> ")
      case "expand":
      case "nestedExpand":
        return [attr(node, "title") ? `**${attr(node, "title")}**` : "", blocks(node.content)].filter(Boolean).join("\n\n")
      case "rule":
        return "---"
      case "table":
        return table(node.content ?? [])
      case "mediaSingle":
      case "mediaGroup":
        return (node.content ?? []).map(inlineNode).filter(Boolean).join("\n")
      default:
        return node.content?.some((child) => isBlock(child.type)) ? blocks(node.content) : inlineNode(node)
    }
  }

  const table = (rows: ReadonlyArray<Node>) => {
    const cells = rows.map((row) =>
      (row.content ?? []).map((cell) => blocks(cell.content).replace(/\|/g, "\\|").replace(/\n+/g, "<br>")),
    )
    const width = Math.max(0, ...cells.map((row) => row.length))
    if (width === 0) return ""
    const line = (row: ReadonlyArray<string>) =>
      `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`
    const headed = rows[0]?.content?.every((cell) => cell.type === "tableHeader")
    const [head, ...body] = headed ? cells : [[], ...cells]
    return [line(head ?? []), line(Array.from({ length: width }, () => "---")), ...body.map(line)].join("\n")
  }

  return Option.match(decode(document), { onNone: () => "", onSome: (node) => block(node).trim() })
}

const BLOCKS = new Set([
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "decisionList",
  "decisionItem",
  "codeBlock",
  "blockquote",
  "panel",
  "expand",
  "nestedExpand",
  "rule",
  "table",
  "mediaSingle",
  "mediaGroup",
  "blockCard",
  "embedCard",
  "layoutSection",
  "layoutColumn",
])

const isBlock = (type: string) => BLOCKS.has(type)

const attr = (node: { readonly attrs?: Readonly<Record<string, unknown>> }, name: string) => {
  const value = node.attrs?.[name]
  return typeof value === "string" && value ? value : undefined
}

const day = (timestamp: string | undefined) => {
  const date = new Date(Number(timestamp))
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10)
}

const indent = (text: string, by: string) =>
  text
    .split("\n")
    .map((line) => (line || by.trim() ? by + line : line))
    .join("\n")

const fenceFor = (code: string) =>
  "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((match) => match[0].length + 1)))

const WRAPS: Record<string, string> = { strong: "**", em: "*", strike: "~~" }

const marked = (text: string, marks: ReadonlyArray<Mark>) => {
  // Markdown reads no emphasis whose marker touches a space, so the spaces stay outside.
  const [, before = "", words = "", after = ""] = /^(\s*)([\s\S]*?)(\s*)$/.exec(text) ?? []
  if (!words) return text
  const code = marks.some((mark) => mark.type === "code") ? `\`${words}\`` : words
  const styled = marks.reduce((inner, mark) => {
    const wrap = WRAPS[mark.type]
    return wrap ? `${wrap}${inner}${wrap}` : inner
  }, code)
  const link = marks.find((mark) => mark.type === "link")
  const href = link && attr(link, "href")
  return `${before}${!href ? styled : href === words ? href : `[${styled}](${href})`}${after}`
}

// Markdown to ADF ----------------------------------------------------------------------------------------

/** The Markdown an agent writes in a comment: headings, lists, quotes, code, links and emphasis. The rest is text. */
export function fromMarkdown(markdown: string) {
  return { type: "doc", version: 1, content: blocksOf(markdown.replace(/\r\n?/g, "\n").trim().split("\n")) }
}

const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBER = /^\s*\d+[.)]\s+(.*)$/
const HEADING = /^(#{1,6})\s+(.*?)\s*#*$/
const RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/
const FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/
const QUOTE = /^\s*>\s?(.*)$/

const starts = (line: string) => [BULLET, NUMBER, HEADING, RULE, FENCE, QUOTE].some((pattern) => pattern.test(line))

/** How many lines from `from` on match, and what each captured. */
const run = (lines: ReadonlyArray<string>, from: number, pattern: RegExp) => {
  const end = lines.findIndex((line, index) => index >= from && !pattern.test(line))
  return lines.slice(from, end === -1 ? undefined : end).map((line) => pattern.exec(line)?.[1] ?? "")
}

function blocksOf(lines: ReadonlyArray<string>): ReadonlyArray<Node> {
  const found: Array<Node> = []
  let at = 0
  while (at < lines.length) {
    const line = lines[at] ?? ""
    const fence = FENCE.exec(line)
    const heading = HEADING.exec(line)
    if (!line.trim()) {
      at++
      continue
    }
    if (fence?.[1]) {
      const close = fence[1]
      const end = lines.findIndex((other, index) => index > at && other.trim().startsWith(close))
      const code = lines.slice(at + 1, end === -1 ? undefined : end).join("\n")
      found.push({
        type: "codeBlock",
        ...(fence[2] ? { attrs: { language: fence[2] } } : {}),
        ...(code ? { content: [{ type: "text", text: code }] } : {}),
      })
      at = end === -1 ? lines.length : end + 1
      continue
    }
    if (RULE.test(line)) {
      found.push({ type: "rule" })
      at++
      continue
    }
    if (heading?.[1]) {
      found.push({ type: "heading", attrs: { level: heading[1].length }, content: inlineOf(heading[2] ?? "") })
      at++
      continue
    }
    const quoted = run(lines, at, QUOTE)
    if (quoted.length) {
      // A quote holds only paragraphs here: ADF refuses headings and quotes inside one.
      found.push({ type: "blockquote", content: [paragraph(quoted)] })
      at += quoted.length
      continue
    }
    const pattern = BULLET.test(line) ? BULLET : NUMBER.test(line) ? NUMBER : undefined
    if (pattern) {
      const items = run(lines, at, pattern)
      found.push({
        type: pattern === BULLET ? "bulletList" : "orderedList",
        content: items.map((item) => ({ type: "listItem", content: [paragraph([item])] })),
      })
      at += items.length
      continue
    }
    const next = lines.findIndex((other, index) => index > at && (!other.trim() || starts(other)))
    const end = next === -1 ? lines.length : next
    found.push(paragraph(lines.slice(at, end)))
    at = end
  }
  return found
}

const paragraph = (lines: ReadonlyArray<string>): Node => ({
  type: "paragraph",
  content: lines.flatMap((line, index) => [...(index ? [{ type: "hardBreak" }] : []), ...inlineOf(line.trim())]),
})

const INLINE =
  /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(?<![\w*])\*([^\s*](?:[^*]*[^\s*])?)\*(?![\w*])|(https?:\/\/[^\s<>)\]]*[^\s<>)\].,;:!?])/g

function inlineOf(text: string, marks: ReadonlyArray<Mark> = []): ReadonlyArray<Node> {
  const plain = (words: string): ReadonlyArray<Node> =>
    words ? [{ type: "text", text: words, ...(marks.length ? { marks } : {}) }] : []
  const found: Array<Node> = []
  let at = 0
  for (const match of text.matchAll(INLINE)) {
    const [whole, code, strong, label, href, em, url] = match
    found.push(...plain(text.slice(at, match.index)))
    at = match.index + whole.length
    // ADF allows code to combine with a link and nothing else.
    if (code) found.push({ type: "text", text: code, marks: [...marks.filter((m) => m.type === "link"), { type: "code" }] })
    if (strong) found.push(...inlineOf(strong, [...marks, { type: "strong" }]))
    if (em) found.push(...inlineOf(em, [...marks, { type: "em" }]))
    if (label && href)
      found.push({ type: "text", text: label, marks: [...marks, { type: "link", attrs: { href } }] })
    if (url) found.push({ type: "text", text: url, marks: [...marks, { type: "link", attrs: { href: url } }] })
  }
  return [...found, ...plain(text.slice(at))]
}
