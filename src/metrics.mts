export const skip = new Set([
  ".git",
  ".proof",
  ".pytest_cache",
  ".venv",
  "__pycache__",
  "build",
  "dist",
  "node_modules",
  "target",
  "venv",
])
export const source = new Set([
  ".c",
  ".cc",
  ".cjs",
  ".cpp",
  ".cs",
  ".cts",
  ".ex",
  ".exs",
  ".go",
  ".h",
  ".hpp",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".lua",
  ".mjs",
  ".mts",
  ".php",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".swift",
  ".ts",
  ".tsx",
  ".zig",
])
export const safe = new Set([
  "example",
  "me",
  "name",
  "runner",
  "shared",
  "ubuntu",
  "user",
  "username",
  "you",
  "yourname",
])
export const ignore = new Set([
  ".climb",
  ".distill",
  ".git",
  ".next",
  ".proof",
  ".venv",
  "__pycache__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "patches",
  "target",
  "vendor",
])
export const suffixes = new Set([
  ".bash",
  ".c",
  ".cc",
  ".cjs",
  ".cpp",
  ".cs",
  ".cts",
  ".go",
  ".h",
  ".java",
  ".js",
  ".jsx",
  ".kt",
  ".lua",
  ".mjs",
  ".mts",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".swift",
  ".ts",
  ".tsx",
])
export const languages: Record<string, string> = {
  ".ts": "ts",
  ".mjs": "ts",
  ".tsx": "ts",
  ".cjs": "ts",
  ".js": "ts",
  ".jsx": "ts",
  ".kt": "clike",
  ".swift": "clike",
  ".c": "clike",
  ".cs": "clike",
  ".java": "clike",
  ".cpp": "clike",
  ".cc": "clike",
  ".h": "clike",
  ".py": "py",
  ".go": "go",
  ".rs": "rs",
  ".sh": "sh",
  ".bash": "sh",
  ".mts": "ts",
  ".cts": "ts",
}
export const syntax: Record<string, RegExp[]> = {
  ts: [
    new RegExp("\\b(?:if|for|while|case|catch)\\b|&&|\\|\\||\\?\\?|(?<=\\s)\\?(?=\\s)", "gm"),
    new RegExp(
      "\\bas\\s+unknown\\s+as\\b|\\bas\\s+any\\b|:\\s*any\\b|\\bcatch\\s*(?:\\([^)]*\\))?\\s*\\{\\s*\\}",
      "gm",
    ),
  ],
  py: [
    new RegExp("\\b(?:if|elif|for|while|except|case|and|or)\\b", "gm"),
    new RegExp("^\\s*except\\s*:|:\\s*Any\\b", "gm"),
  ],
  go: [new RegExp("\\b(?:if|for|case)\\b|&&|\\|\\|", "gm"), new RegExp("\\binterface\\{\\s*\\}", "gm")],
  rs: [new RegExp("\\b(?:if|for|while|loop)\\b|&&|\\|\\||=>", "gm"), new RegExp("\\.unwrap\\(\\)", "gm")],
  sh: [new RegExp("\\b(?:if|elif|for|while)\\b|&&|\\|\\|", "gm"), new RegExp("(?!x)x", "gm")],
  clike: [
    new RegExp("\\b(?:if|for|while|case|catch)\\b|&&|\\|\\|", "gm"),
    new RegExp("\\bcatch\\s*\\([^)]*\\)\\s*\\{\\s*\\}", "gm"),
  ],
}
export const suppressions = new RegExp(
  "@ts-(?:ignore|expect-error|nocheck)\\b|(?:eslint|oxlint)-disable(?:-next-line|-line)?\\b|biome-ignore\\b|#\\s*(?:type:\\s*ignore|noqa)\\b|#!?\\s*\\[\\s*allow\\(\\s*clippy::",
  "gm",
)
import { join } from "node:path"
import { readdirSync } from "node:fs"
export function walk(root: string, skip: Set<string>, dir = ""): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true })
    .flatMap((item) => {
      if (skip.has(item.name) || item.isSymbolicLink()) return []
      const file = join(dir, item.name)
      return item.isDirectory() ? walk(root, skip, file) : item.isFile() ? [file] : []
    })
    .sort()
}
export function rustLoc(raw: string) {
  type State = { kind: "code" | "attr" | "mod" } | { kind: "body"; depth: number }
  let phase: State = { kind: "code" },
    count = 0
  for (const line of raw.split("\n")) {
    let code = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])'|\/\/.*/g, "").trim()
    const delta = code.split("{").length - code.split("}").length
    if (phase.kind === "body") {
      phase.depth += delta
      if (phase.depth <= 0) phase = { kind: "code" }
      continue
    }
    if (phase.kind === "attr" && (!code || code.startsWith("#["))) continue
    if (phase.kind === "code" && code.startsWith("#[cfg(test)]")) {
      code = code.slice(12).trim()
      phase = { kind: "attr" }
      if (!code) continue
    }
    if (phase.kind === "attr" && !/^(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+/.test(code)) phase = { kind: "code" }
    if (phase.kind !== "code") {
      phase =
        code.includes("{") && delta > 0
          ? { kind: "body", depth: delta }
          : { kind: /[;{]/.test(code) ? "code" : "mod" }
      continue
    }
    if (line.trim()) count++
  }
  return count
}
export function strip(raw: string, lang: string, hash: boolean) {
  let out = "",
    i = 0
  while (i < raw.length) {
    const c = raw[i]!
    if (hash ? c === "#" : raw.startsWith("//", i)) {
      const end = raw.indexOf("\n", i)
      if (end < 0) break
      i = end
      continue
    }
    if (!hash && raw.startsWith("/*", i)) {
      const end = raw.indexOf("*/", i + 2),
        next = end < 0 ? raw.length : end + 2
      out += raw.slice(i, next).replace(/[^\n]/g, " ")
      i = next
      continue
    }
    const regex =
      lang === "ts" &&
      c === "/" &&
      /(?:^|[(,=:![&|?{};~+*%^<>-]|\b(?:return|yield|case|throw|typeof|void|await))\s*$/.test(out.slice(-60))
    if (regex || c === '"' || c === "'" || c === "`") {
      const q = lang === "py" && raw.startsWith(c.repeat(3), i) ? c.repeat(3) : c
      i += q.length
      let bracket = false
      while (i < raw.length) {
        if (!bracket && raw.startsWith(q, i)) {
          i += q.length
          break
        }
        if (raw[i] === "\\") {
          i += 2
          continue
        }
        if (raw[i] === "\n") {
          if (q.length === 1 && q !== "`") break
          out += "\n"
        }
        if (regex && raw[i] === "[") bracket = true
        if (regex && raw[i] === "]") bracket = false
        i++
      }
      out += " "
      continue
    }
    out += c
    i++
  }
  return out
}
