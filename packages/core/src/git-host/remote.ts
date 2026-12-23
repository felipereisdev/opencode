import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Option, Result } from "effect"
import { ChildProcess } from "effect/process"
import type { AppProcess } from "@opencode/util/process"

export interface NormalizedGitLabUrl {
  readonly url: string
  readonly origin: string
  readonly host: string
  readonly port: string
  readonly basePath: string
}

export interface ParsedRemote {
  readonly protocol: "http" | "https" | "ssh" | "git"
  readonly host: string
  readonly port?: string
  readonly path: string
}

const parseUrl = Option.liftThrowable((value: string) => new URL(value))

const cleanRemotePath = (value: string) =>
  value
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/g, "")

export const isProjectPath = (value: string) => {
  const parts = value.split("/")
  return parts.length >= 2 && parts.every((part) => part.length > 0)
}

export function normalizeGitLabUrl(raw: string): Result.Result<NormalizedGitLabUrl, string> {
  const trimmed = raw.trim()
  if (!trimmed) return Result.fail("GitLab address is empty.")
  if (trimmed.startsWith("//")) return Result.fail("GitLab address must include a hostname.")
  if (trimmed.includes("?") || trimmed.includes("#")) {
    return Result.fail("GitLab address must not include a query string or fragment.")
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  const candidate = hasScheme ? trimmed : `https://${trimmed}`
  const afterScheme = candidate.slice(candidate.indexOf("://") + 3)
  const slashIndex = afterScheme.indexOf("/")
  const authority = slashIndex === -1 ? afterScheme : afterScheme.slice(0, slashIndex)
  if (authority.includes("@")) {
    return Result.fail("GitLab address must not contain a username or password.")
  }

  const parsed = parseUrl(candidate)
  if (Option.isNone(parsed)) return Result.fail("Invalid GitLab address.")

  const url = parsed.value
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return Result.fail("GitLab address must use http:// or https://.")
  }
  if (url.username || url.password) {
    return Result.fail("GitLab address must not contain a username or password.")
  }
  if (url.search || url.hash) {
    return Result.fail("GitLab address must not include a query string or fragment.")
  }

  const host = url.hostname.toLowerCase()
  if (!host) return Result.fail("GitLab address must include a hostname.")

  const port = url.port
  const basePath = url.pathname.replace(/^\/+|\/+$/g, "")
  const origin = url.origin
  return Result.succeed({
    url: basePath ? `${origin}/${basePath}` : origin,
    origin,
    host,
    port,
    basePath,
  })
}

export function parseRemote(raw: string): ParsedRemote | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) return undefined

  if (trimmed.includes("://")) {
    const parsed = parseUrl(trimmed)
    if (Option.isNone(parsed)) return undefined
    const url = parsed.value
    const protocol = remoteProtocol(url.protocol)
    if (!protocol) return undefined
    const host = url.hostname.toLowerCase()
    if (!host) return undefined
    const cleanedPath = cleanRemotePath(url.pathname)
    if (!cleanedPath) return undefined
    if (protocol === "http" || protocol === "https") {
      return {
        protocol,
        host,
        ...(url.port ? { port: url.port } : {}),
        path: cleanedPath,
      }
    }
    return { protocol, host, path: cleanedPath }
  }

  if (trimmed.startsWith("/") || trimmed.startsWith(".") || trimmed.startsWith("~")) return undefined
  const firstSlash = trimmed.indexOf("/")
  const head = firstSlash === -1 ? trimmed : trimmed.slice(0, firstSlash)
  const at = head.lastIndexOf("@")
  if (at !== -1 && /[/\\\s]/.test(trimmed.slice(0, at))) return undefined
  const colon = trimmed.indexOf(":", at + 1)
  if (colon <= at + 1) return undefined
  const host = trimmed.slice(at + 1, colon).toLowerCase()
  if (!host || /[/\\:\s]/.test(host)) return undefined
  const cleanedPath = cleanRemotePath(trimmed.slice(colon + 1))
  if (!cleanedPath) return undefined
  return { protocol: "ssh", host, path: cleanedPath }
}

function remoteProtocol(protocol: string): ParsedRemote["protocol"] | undefined {
  if (protocol === "http:") return "http"
  if (protocol === "https:") return "https"
  if (protocol === "ssh:" || protocol === "git+ssh:") return "ssh"
  if (protocol === "git:") return "git"
  return undefined
}

export function resolveSshHost(
  processes: AppProcess.Interface,
  cwd: string,
  host: string,
): Effect.Effect<string> {
  const fallback = host.toLowerCase()
  if (!host || host.startsWith("-") || /\s/.test(host)) return Effect.succeed(fallback)

  const envHome = process.env.HOME ?? process.env.USERPROFILE
  const systemHome = Option.getOrUndefined(Option.liftThrowable(() => os.userInfo().homedir)())
  // Only pass -F when HOME was overridden (e.g. isolated test dirs); otherwise let ssh read both
  // ~/.ssh/config and system-wide /etc/ssh/ssh_config.
  const customHome = envHome && systemHome && path.resolve(envHome) !== path.resolve(systemHome)
  const userConfig = customHome ? path.join(envHome, ".ssh", "config") : undefined
  const args = userConfig && fs.existsSync(userConfig) ? ["-F", userConfig, "-G", host] : ["-G", host]

  return processes.run(ChildProcess.make("ssh", args, { cwd, extendEnv: true, stdin: "ignore" })).pipe(
    Effect.map((result) => {
      if (result.exitCode !== 0) return fallback
      const match = /^hostname\s+(\S+)/im.exec(result.stdout.toString("utf8"))
      return match?.[1]?.toLowerCase() ?? fallback
    }),
    Effect.orElseSucceed(() => fallback),
  )
}

export function matchGitLabConnection<T extends NormalizedGitLabUrl>(
  remote: ParsedRemote,
  connections: ReadonlyArray<T>,
): { readonly connection: T; readonly projectPath: string } | undefined {
  if (!remote.path) return undefined
  const sameHost = connections.filter((conn) => conn.host === remote.host)
  if (sameHost.length === 0) return undefined

  if (remote.protocol === "http" || remote.protocol === "https") {
    const remotePort = remote.port ?? ""
    const candidates = sameHost
      .filter((conn) => conn.port === remotePort)
      .flatMap((connection) => {
        if (!connection.basePath) {
          return isProjectPath(remote.path) ? [{ connection, projectPath: remote.path }] : []
        }
        const prefix = `${connection.basePath}/`
        if (!remote.path.startsWith(prefix)) return []
        const projectPath = remote.path.slice(prefix.length)
        return isProjectPath(projectPath) ? [{ connection, projectPath }] : []
      })
      .sort((a, b) => {
        const baseDiff = b.connection.basePath.length - a.connection.basePath.length
        if (baseDiff !== 0) return baseDiff
        const aExact = a.connection.origin.startsWith(`${remote.protocol}://`) ? 1 : 0
        const bExact = b.connection.origin.startsWith(`${remote.protocol}://`) ? 1 : 0
        return bExact - aExact
      })
    return candidates[0]
  }

  // SSH and git remotes carry no web port; GitLab Omnibus relative URLs omit basePath in SSH paths,
  // while proxy-prefixed SSH paths include it. Strip basePath only when at least namespace/project remains.
  const candidates = sameHost
    .flatMap((connection) => {
      if (connection.basePath) {
        const prefix = `${connection.basePath}/`
        if (remote.path.startsWith(prefix)) {
          const stripped = remote.path.slice(prefix.length)
          if (isProjectPath(stripped)) {
            return [{ connection, projectPath: stripped, rank: 2, baseLen: connection.basePath.length }]
          }
        }
      }
      if (!isProjectPath(remote.path)) return []
      return [{ connection, projectPath: remote.path, rank: connection.basePath ? 0 : 1, baseLen: 0 }]
    })
    .sort((a, b) => b.rank - a.rank || b.baseLen - a.baseLen)

  const best = candidates[0]
  return best ? { connection: best.connection, projectPath: best.projectPath } : undefined
}
