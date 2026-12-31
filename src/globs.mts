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
function productAccepts(
  a: string[],
  b: string[],
  star: string,
  compatible: (x: string, y: string) => boolean,
) {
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
function alternatives(pattern: string) {
  const pending = [pattern],
    paths: string[][] = []
  while (pending.length) {
    const current = pending.pop()!
    const group = /\{([^{}]*,[^{}]*)\}/.exec(current)
    if (!group) {
      paths.push(current.split("/"))
      continue
    }
    const choices = group[1]!.split(",")
    ensure(paths.length + pending.length + choices.length <= 1024, "too many glob alternatives")
    for (const choice of choices) pending.push(current.replace(group[0], () => choice))
  }
  return paths
}

const classOrCharacter = (s: string) => s.match(/\[[!^]?\]?(?:\[:\w+:\]|[^\]])+\]|./gu) ?? []
function compatible(x: string, y: string) {
  if (x === y || x === "?" || y === "?") return true
  if (!x.startsWith("[") && !y.startsWith("[")) return false
  const sharedSegmentCharacter = (c: string) =>
    c !== "/" && matchesGlob("_" + c, "_" + x) && matchesGlob("_" + c, "_" + y)
  if (!x.startsWith("[")) return sharedSegmentCharacter(x)
  if (!y.startsWith("[")) return sharedSegmentCharacter(y)
  if (x.includes("[:") || y.includes("[:"))
    for (let n = 1; n < 128; n++) if (sharedSegmentCharacter(String.fromCharCode(n))) return true
  const rangeEndpoints = "\u0001/" + x + y
  for (const c of rangeEndpoints) {
    const n = c.codePointAt(0)!
    if (sharedSegmentCharacter(c) || (n < 0x10ffff && sharedSegmentCharacter(String.fromCodePoint(n + 1))))
      return true
  }
  return false
}
export function intersectGlobs(a: string, b: string) {
  const magic = /[*?[{]/
  if (!magic.test(a)) return matchesGlob(a, b)
  if (!magic.test(b)) return matchesGlob(b, a)
  const left = alternatives(a),
    right = alternatives(b)
  return left.some((p) =>
    right.some((q) =>
      productAccepts(p, q, "**", (x, y) =>
        productAccepts(classOrCharacter(x), classOrCharacter(y), "*", compatible),
      ),
    ),
  )
}
