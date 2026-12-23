import { Duration } from "effect"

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
