export * as ClaudeAccountLabel from "./account-label.js"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { ClaudeSessions } from "./sessions.js"

// Claude Code keeps the login's profile in .claude.json: inside the folder CLAUDE_CONFIG_DIR names, and in the home
// folder while it names none (or the default ~/.claude, which ClaudeQueryOptions.withoutDefaultFolder unsets).
export function files(dir: string | undefined, home = os.homedir()) {
  const fallback = path.join(home, ".claude.json")
  if (!dir) return [fallback]
  const own = path.join(dir, ".claude.json")
  return dir === path.join(home, ".claude") ? [own, fallback] : [own]
}

export function parse(text: string) {
  const account = (JSON.parse(text) as { oauthAccount?: { emailAddress?: unknown; organizationName?: unknown } })
    .oauthAccount
  const email = typeof account?.emailAddress === "string" ? account.emailAddress : undefined
  if (!email) return
  const org =
    typeof account?.organizationName === "string" && account.organizationName ? account.organizationName : undefined
  return org ? `${email} (${org})` : email
}

const cache = new Map<string, { readonly mtime: number; readonly label: string | undefined }>()

/** The signed-in account of a Claude Code folder, as "email (organization)", or undefined without a login. */
export function read(dir: string | undefined) {
  for (const file of files(dir)) {
    const stat = fs.statSync(file, { throwIfNoEntry: false })
    if (!stat) continue
    const hit = cache.get(file)
    if (hit?.mtime === stat.mtimeMs) return hit.label
    let label: string | undefined
    try {
      label = parse(fs.readFileSync(file, "utf8"))
    } catch {
      label = undefined
    }
    cache.set(file, { mtime: stat.mtimeMs, label })
    return label
  }
}

export function line(label: string) {
  return `<claude_account>This chat runs on the Claude account ${label}. Name it when asked which Claude account you use; do not read files to find it.</claude_account>`
}

/** Tells Claude which account serves the request. A key or token logs in without an account, so those stay as they are. */
export function withAccount(
  request: ClaudeSessions.Request,
  label: (dir: string | undefined) => string | undefined,
): ClaudeSessions.Request {
  const connection = request.connection
  if (connection?.ANTHROPIC_API_KEY || connection?.ANTHROPIC_AUTH_TOKEN) return request
  const system = request.system
  // Titles and other side calls carry OpenCode's own prompt as text; only the chat prompt gets the account.
  if (typeof system !== "object" || Array.isArray(system) || system.type !== "preset") return request
  const account = label(connection?.CLAUDE_CONFIG_DIR)
  if (!account) return request
  const append = system.append ? `${system.append}\n\n${line(account)}` : line(account)
  return { ...request, system: { ...system, append } }
}
