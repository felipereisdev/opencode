import { Duration, Effect, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"

export const REQUEST_TIMEOUT = Duration.seconds(15)

const CERT_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
  "CERT_REVOKED",
  "CERT_REJECTED",
])

const CERT_PATTERN = /unable to verify|self[- ]signed|certificate|x509|cert_has_expired|cert_not_yet_valid/i

export function isCertificateError(input: unknown): boolean {
  const seen = new Set<object>()
  const stack: Array<unknown> = [input]

  while (stack.length > 0) {
    const current = stack.pop()
    if (typeof current === "string") {
      if (CERT_CODES.has(current) || CERT_PATTERN.test(current)) return true
      continue
    }
    if (typeof current !== "object" || current === null || seen.has(current)) continue
    seen.add(current)

    const record = current as Record<string, unknown>
    if (typeof record.code === "string" && CERT_CODES.has(record.code)) return true
    if (typeof record.message === "string" && CERT_PATTERN.test(record.message)) return true
    if ("reason" in record) stack.push(record.reason)
    if ("cause" in record) stack.push(record.cause)
    if (Array.isArray(record.errors)) stack.push(...record.errors)
  }

  return false
}

const REDIRECTS = 3

export class DownloadError extends Schema.TaggedError<DownloadError>()("GitHost.DownloadError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

/**
 * Opens a file for reading, up to `limit` bytes. `headers` carry the token, so they go only to `url` itself: a host
 * redirects its files to pre-signed storage addresses, which are followed without them.
 */
export const download = (url: string, input: { readonly headers?: Record<string, string>; readonly limit: number }) => {
  const read = (
    address: URL,
    headers: Record<string, string>,
    redirects: number,
  ): Effect.Effect<
    { readonly stream: Stream.Stream<Uint8Array, DownloadError>; readonly mime?: string },
    DownloadError,
    HttpClient.HttpClient
  > =>
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const response = yield* http
        .execute(HttpClientRequest.get(address).pipe(HttpClientRequest.setHeaders({ "User-Agent": "opencode", ...headers })))
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError(() => new DownloadError({ reason: `Could not reach ${address.hostname}.` })),
        )
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers["location"]
        const next = location && URL.canParse(location, address.href) ? new URL(location, address) : undefined
        if (!next || redirects === 0 || (next.protocol !== "https:" && next.origin !== address.origin))
          return yield* new DownloadError({ reason: `${address.hostname} redirected the file to an unusable address.` })
        return yield* read(next, {}, redirects - 1)
      }
      if (response.status !== 200)
        return yield* new DownloadError({ reason: `${address.hostname} answered HTTP ${response.status}.` })
      const mime = response.headers["content-type"]?.split(";")[0]?.trim().toLowerCase()
      // A sign-in page instead of the file.
      if (mime === "text/html") return yield* new DownloadError({ reason: `${address.hostname} asked to sign in.` })
      const tooLarge = new DownloadError({ reason: `The file is larger than ${input.limit / 1024 / 1024} MB.` })
      if (Number(response.headers["content-length"] ?? 0) > input.limit) return yield* tooLarge
      const stream = response.stream.pipe(
        Stream.mapError(() => new DownloadError({ reason: `${address.hostname} stopped sending the file.` })),
        Stream.mapAccumEffect(
          () => 0,
          (total, chunk) =>
            total + chunk.length > input.limit
              ? Effect.fail(tooLarge)
              : Effect.succeed([total + chunk.length, [chunk]] as const),
        ),
      )
      return { stream, ...(mime ? { mime } : {}) }
    })
  if (!URL.canParse(url)) return Effect.fail(new DownloadError({ reason: "Invalid file address." }))
  return read(new URL(url), input.headers ?? {}, REDIRECTS)
}
