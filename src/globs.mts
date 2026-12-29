import { matchesGlob } from "node:path"
import { ensure } from "./cli.mts"

export function normalizeGlob(raw: string) {
  const path = raw.trim().replaceAll("\\", "/")
  const parts = path.split("/").filter((p) => p && p !== ".")
  ensure(
    parts.length && !parts.includes("..") && !/^(\/|[a-z]:)/i.test(path),
    "glob must be a non-empty relative path without '..'",
  )
  return parts.join("/")
}
// Search the product of two glob automata. A star can advance either input.
function intersects(a: string[], b: string[], star: string, compatible: (x: string, y: string) => boolean) {
  const seen = new Set<string>(),
    pending = [[0, 0] as const] as (readonly [number, number])[]
  while (pending.length) {
    const [i, j] = pending.pop()!,
      key = i + "," + j
    if (seen.has(key)) continue
    seen.add(key)
    if (i === a.length && j === b.length) return true
    const x = a[i],
      y = b[j]
    if (x === star) {
      pending.push([i + 1, j])
      if (y) pending.push([i, j + 1])
    }
    if (y === star) {
      pending.push([i, j + 1])
      if (x) pending.push([i + 1, j])
    }
    if (x && y && x !== star && y !== star && compatible(x, y)) pending.push([i + 1, j + 1])
  }
  return false
}
export function intersectGlobs(a: string, b: string) {
  const magic = /[*?[{]/
  if (!magic.test(a)) return matchesGlob(a, b)
  if (!magic.test(b)) return matchesGlob(b, a)
  return intersects(a.split("/"), b.split("/"), "**", (x, y) =>
    intersects([...x], [...y], "*", (s, t) => s === t || s === "?" || t === "?"),
  )
}
