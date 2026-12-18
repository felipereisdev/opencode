import { describe, expect, test } from "bun:test"
import path from "node:path"
import { ClaudeAccountLabel } from "@opencode/core/plugin/provider/claude-agent/claude/account-label"
import type { ClaudeSessions } from "@opencode/core/plugin/provider/claude-agent/claude/sessions"

const home = path.resolve("/home/me")
const request = (input: Partial<ClaudeSessions.Request>): ClaudeSessions.Request => ({
  model: "opus",
  system: { type: "preset", preset: "claude_code", append: "<runtime_info>x</runtime_info>" },
  prompt: [],
  tools: [],
  emit: () => {},
  ...input,
})
const labels: Record<string, string> = { [path.resolve("/accounts/pdm")]: "me@pdm.example (PDM)" }
const label = (dir: string | undefined) => (dir ? labels[dir] : "me@home.example")

describe("Claude account label", () => {
  test("a named folder keeps its own profile, the default folder falls back to the home file", () => {
    expect(ClaudeAccountLabel.files("/accounts/pdm", home)).toEqual([path.join("/accounts/pdm", ".claude.json")])
    expect(ClaudeAccountLabel.files(undefined, home)).toEqual([path.join(home, ".claude.json")])
    expect(ClaudeAccountLabel.files(path.join(home, ".claude"), home)).toEqual([
      path.join(home, ".claude", ".claude.json"),
      path.join(home, ".claude.json"),
    ])
  })

  test("reads the email and organization of the signed-in account", () => {
    const profile = { oauthAccount: { emailAddress: "me@pdm.example", organizationName: "PDM" }, other: "x" }
    expect(ClaudeAccountLabel.parse(JSON.stringify(profile))).toBe("me@pdm.example (PDM)")
    expect(ClaudeAccountLabel.parse(JSON.stringify({ oauthAccount: { emailAddress: "me@x.example" } }))).toBe(
      "me@x.example",
    )
    expect(ClaudeAccountLabel.parse(JSON.stringify({ projects: {} }))).toBeUndefined()
  })

  test("the chat prompt names the account of the folder that serves it", () => {
    const pdm = ClaudeAccountLabel.withAccount(
      request({ connection: { CLAUDE_CONFIG_DIR: path.resolve("/accounts/pdm") } }),
      label,
    )
    expect(pdm.system).toEqual({
      type: "preset",
      preset: "claude_code",
      append: `<runtime_info>x</runtime_info>\n\n${ClaudeAccountLabel.line("me@pdm.example (PDM)")}`,
    })
    const fallback = ClaudeAccountLabel.withAccount(request({}), label)
    expect(JSON.stringify(fallback.system)).toContain("me@home.example")
  })

  test("side calls, keys and folders without a login stay unchanged", () => {
    const title = request({ system: "Write a title" })
    expect(ClaudeAccountLabel.withAccount(title, label)).toBe(title)
    const keyed = request({ connection: { ANTHROPIC_API_KEY: "sk", CLAUDE_CONFIG_DIR: path.resolve("/accounts/pdm") } })
    expect(ClaudeAccountLabel.withAccount(keyed, label)).toBe(keyed)
    const unknown = request({ connection: { CLAUDE_CONFIG_DIR: path.resolve("/accounts/none") } })
    expect(ClaudeAccountLabel.withAccount(unknown, label)).toBe(unknown)
  })
})
