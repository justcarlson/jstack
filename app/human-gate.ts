/**
 * The human-operator gate. A gate may be cleared only by a signed-in person who
 * holds a personal operator token. The app stores just the token's SHA-256, so
 * no agent, log or secret store ever holds the plaintext.
 */

const encoder = new TextEncoder()
const HEX_DIGEST = /^[0-9a-f]{64}$/i

/** Constant-time compare of two strings by their UTF-8 bytes. Empty never matches. */
export const safeEqual = (a: string, b: string): boolean => {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  if (left.length === 0 || right.length === 0) return false
  // Walk the longer input, so a length mismatch costs the same as a match.
  let diff = left.length ^ right.length
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i % left.length] ?? 0) ^ (right[i % right.length] ?? 0)
  return diff === 0
}

/** Lowercase 64-char hex SHA-256 of a string. */
export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** True when one non-empty token hashes to `expectedHash`. A malformed hash never verifies. */
export const verifyHumanOperator = async (tokens: ReadonlyArray<string>, expectedHash: string): Promise<boolean> => {
  if (!HEX_DIGEST.test(expectedHash)) return false
  const expected = expectedHash.toLowerCase()
  const hashes = await Promise.all(tokens.filter((token) => token !== "").map(sha256Hex))
  return hashes.reduce((found, hash) => safeEqual(hash, expected) || found, false)
}
