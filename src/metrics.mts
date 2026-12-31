import jsTokens from "js-tokens"
import { join } from "node:path"
import { readdirSync } from "node:fs"
import {
  unlinkedComments,
  type Comment,
} from "../scripts/oxlint-plugin-executor/rules/no-unlinked-comments.js"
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
const languages: Record<string, string> = {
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
  ".hpp": "clike",
  ".zig": "clike",
  ".rb": "clike",
  ".php": "clike",
  ".ex": "clike",
  ".exs": "clike",
  ".lua": "clike",
}
export const source = new Set(Object.keys(languages))
export const sourceCandidate = (ext: string) => !ext || source.has(ext)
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
const suppression = new RegExp(
  "@ts-(?:ignore|expect-error|nocheck)\\b|(?:eslint|oxlint)-disable(?:-next-line|-line)?\\b|biome-ignore\\b|#\\s*(?:type:\\s*ignore|noqa)\\b|#!?\\s*\\[\\s*allow\\(\\s*clippy::",
  "gm",
)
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

const interpreters: Record<string, string> = {
  sh: ".sh",
  bash: ".bash",
  dash: ".sh",
  zsh: ".sh",
  ksh: ".sh",
  python: ".py",
  node: ".js",
  nodejs: ".js",
  bun: ".ts",
  deno: ".ts",
  ruby: ".rb",
  php: ".php",
  elixir: ".exs",
  lua: ".lua",
}
function shebangExtension(raw: string) {
  const line = raw.split("\n", 1)[0]!.slice(2).trim()
  for (const token of line.split(/\s+/)) {
    const name = token.slice(token.lastIndexOf("/") + 1).replace(/\d+(?:\.\d+)*$/, "")
    if (Object.hasOwn(interpreters, name)) return interpreters[name]!
    if (name !== "env" && !token.startsWith("-") && !token.includes("=")) break
  }
  return ""
}

type Span = { start: number; end: number; kind: Comment["type"] | "literal" }
const tsxTypeParameter = /<(?=\s*(?:const\s+)?[$\w]+\s*(?:,|extends\b|=))/g
function* javascript(raw: string, ext: string): Generator<Span> {
  const input = ext === ".tsx" ? raw.replace(tsxTypeParameter, " ") : raw
  let end = 0
  for (const { type, value } of jsTokens(input, { jsx: ext.endsWith("x") || ext === ".js" })) {
    const start = end
    end += value.length
    if (type === "SingleLineComment") yield { start, end, kind: "Line" }
    else if (type === "MultiLineComment") yield { start, end, kind: "Block" }
    else if (type === "HashbangComment") yield { start, end, kind: "Shebang" }
    else if (/^(?:StringLiteral|RegularExpressionLiteral|JSXString|JSXText|.*Template)/.test(type))
      yield { start, end, kind: "literal" }
  }
}

function delimited(raw: string, pos: number, close: string, escape: string, nested = "") {
  let depth = 1
  while (pos < raw.length) {
    if (escape && raw.startsWith(escape, pos)) pos += escape.length + 1
    else if (nested && raw.startsWith(nested, pos)) {
      depth++
      pos += nested.length
    } else if (raw.startsWith(close, pos)) {
      pos += close.length
      if (!--depth) return pos
    } else pos++
  }
  return raw.length
}

function* native(raw: string, ext: string, lang: string): Generator<Span> {
  const shell = lang === "sh",
    ruby = ext === ".rb",
    lua = ext === ".lua"
  const hash = shell || ruby || lang === "py" || ext === ".ex" || ext === ".exs"
  const nested = lang === "rs" || ext === ".swift" || ext === ".kt"
  const lineEnd = (i: number) => {
    const end = raw.indexOf("\n", i)
    return end === -1 ? raw.length : end
  }
  const pending: { word: string; indent: RegExp }[] = []
  const interpolation = shell ? "(" : "{"
  const stack: { depth: number; quote: string }[] = []
  function quoted(pos: number, quote: string) {
    while (pos < raw.length) {
      if (raw[pos] === "\\" && quote.length === 1) pos += 2
      else if (raw.startsWith(quote, pos)) return pos + quote.length
      else if (raw[pos] === "$" && raw[pos + 1] === interpolation) {
        stack.push({ depth: 1, quote })
        return pos + 2
      } else pos++
    }
    return raw.length
  }
  for (let i = 0; i < raw.length;) {
    const start = i,
      c = raw[i]!
    let open: RegExpExecArray | null
    const here = (pattern: RegExp) => {
      pattern.lastIndex = i
      return pattern.exec(raw)
    }
    let kind: Span["kind"] = "literal"
    const nestedCode = stack.at(-1)
    if (nestedCode && c === interpolation) nestedCode.depth++
    if (nestedCode && c === (shell ? ")" : "}") && --nestedCode.depth === 0) {
      stack.pop()
      i = quoted(i + 1, nestedCode.quote)
    } else if (i === 0 && raw.startsWith("#!") && !raw.startsWith("#![")) {
      kind = "Shebang"
      i = lineEnd(i)
    } else if (c === "\n" && pending.length) {
      const firstBody = i
      for (const { word, indent } of pending) {
        let end = i
        while (end < raw.length) {
          const from = ++end
          end = lineEnd(end)
          const line = raw.slice(from, end).replace(indent, "")
          if (line === word || (ext === ".php" && line === word + ";")) {
            i = end
            break
          }
        }
      }
      pending.length = 0
      if (i === firstBody) {
        i++
        continue
      }
    } else if ((shell || ruby || ext === ".php") && raw.startsWith("<<", i) && raw[i - 1] !== "<") {
      const doc = here(
        shell
          ? /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|((?:\\[^\n]|[\w-])+))/y
          : ruby
            ? /<<([-~]?)(['"]?)(\w+)\2/y
            : /<<<[ \t]*()(['"]?)(\w+)\2/y,
      )
      if (doc) {
        const word = shell ? (doc[2] ?? doc[3] ?? doc[4]!.replace(/\\(.)/g, "$1")) : doc[3]!
        const indent = shell ? (doc[1] ? /^\t+/ : /^/) : ruby && !doc[1] ? /^/ : /^[ \t]+/
        pending.push({ word, indent })
      }
      i += doc?.[0].length ?? 2
      continue
    } else if (shell && c === "\\") {
      i += 2
      continue
    } else if (lua && (c === "[" || c === "-") && (open = here(/(--)?\[(=*)\[/y))) {
      if (open[1]) kind = "Block"
      i = delimited(raw, i + open[0].length, "]" + open[2] + "]", "")
    } else if (
      (hash && c === "#" && (!shell || /[\s;|&()]/.test(raw[i - 1] ?? " "))) ||
      (ext === ".php" && c === "#" && raw[i + 1] !== "[") ||
      (!hash && raw.startsWith(lua ? "--" : "//", i))
    ) {
      kind = "Line"
      i = lineEnd(i)
      if (raw[i - 1] === "\r") i--
    } else if (!hash && !lua && ext !== ".zig" && raw.startsWith("/*", i)) {
      kind = "Block"
      i = delimited(raw, i + 2, "*/", "", nested ? "/*" : "")
    } else if (ruby && raw.startsWith("=begin", i) && (!i || raw[i - 1] === "\n")) {
      kind = "Block"
      i = delimited(raw, i + 6, "\n=end", "")
    } else if (
      (ruby && c === "%" && (open = here(/%(?!=)[qQrwWiIx]?([^\w\s])/y))) ||
      ((ext === ".ex" || ext === ".exs") && c === "~" && (open = here(/~[A-Za-z]([/|"'([{<])/y)))
    ) {
      const pairs: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" }
      const left = open[1]!
      i = delimited(raw, i + open[0].length, pairs[left] ?? left, "\\", pairs[left] ? left : "")
    } else if (ext === ".zig" && raw.startsWith("\\\\", i)) i = lineEnd(i)
    else if (lang === "rs" && c === "r" && (open = here(/r(#*)"/y))) {
      i = delimited(raw, i + open[0].length, '"' + open[1], "")
    } else if (ext === ".swift" && c === "#" && (open = here(/(#+)("""|"|\/)/y))) {
      i = delimited(raw, i + open[0].length, open[2] + open[1]!, "\\" + open[1])
    } else if (
      c === "R" &&
      [".cc", ".cpp", ".h", ".hpp"].includes(ext) &&
      (open = here(/R"([^()\s\\]{0,16})\(/y))
    ) {
      i = delimited(raw, i + open[0].length, ")" + open[1] + '"', "")
    } else if (ext === ".cs" && raw.startsWith('@"', i)) {
      i = delimited(raw, i + 2, '"', "")
      while (raw[i] === '"') i = delimited(raw, i + 1, '"', "")
    } else if (
      (ruby || ext === ".swift") &&
      c === "/" &&
      /(?:^|[=(,:!~]|\breturn)\s*$/.test(raw.slice(Math.max(0, i - 40), i))
    ) {
      i = delimited(raw, i + 1, "/", "\\")
    } else if (c === '"' && (shell || ext === ".kt")) {
      const quote = !shell && raw.startsWith('"'.repeat(3), i) ? '"'.repeat(3) : '"'
      i = quoted(i + quote.length, quote)
    } else if (c === '"' || c === "'" || (c === "`" && (lang === "go" || ruby || ext === ".php"))) {
      if (
        c === "'" &&
        ((lang === "rs" && !here(/'(?:\\.|[^'\\\n])'/uy)) ||
          (lang === "clike" && /\d/.test(raw[i - 1] ?? "") && /\d/.test(raw[i + 1] ?? "")))
      ) {
        i++
        continue
      }
      const triple = !shell && !ruby && raw.startsWith(c.repeat(3), i)
      const delimiter = triple ? c.repeat(3) : c
      const unescaped = (shell && c === "'") || (lang === "go" && c === "`") || (triple && ext === ".cs")
      i = delimited(raw, i + delimiter.length, delimiter, unescaped ? "" : "\\")
    } else {
      i++
      continue
    }
    yield { start, end: i, kind }
  }
}

export function lex(raw: string, extension: string) {
  if (!extension && !raw.startsWith("#!")) return
  if (
    extension === ".mjs" &&
    /^(?:#![^\n]*\n)?\/\*! Generated by scripts\/build\.mts \*\/\r?(?:\n|$)/.test(raw)
  )
    return
  const ext = extension || shebangExtension(raw)
  const lang = languages[ext] ?? "clike"
  const spans = lang === "ts" ? javascript(raw, ext) : native(raw, ext, lang)
  const comments: (Comment & { line: number; last: number })[] = []
  let code = "",
    suppressions = 0,
    cursor = 0,
    line = 1
  for (const { start, end, kind } of spans) {
    const gap = raw.slice(cursor, start),
      token = raw.slice(start, end)
    line += gap.match(/\n/g)?.length ?? 0
    const breaks = token.match(/\n/g)?.length ?? 0
    if (kind !== "literal") {
      const value = token.startsWith("/*") ? token.slice(2, -2) : token.slice(token.startsWith("#") ? 1 : 2)
      suppressions += token.match(suppression)?.length ?? 0
      comments.push({ type: kind, value, range: [start, end], line, last: line + breaks })
    }
    code += gap + " " + "\n".repeat(breaks)
    line += breaks
    cursor = end
  }
  code += raw.slice(cursor)
  if (lang === "rs") suppressions += code.match(suppression)?.length ?? 0
  return { lang, code, suppressions, violations: unlinkedComments(raw, comments, lang) }
}
