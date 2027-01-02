import { readdirSync } from "node:fs"
import { dirname, isAbsolute, join, sep } from "node:path"
import { getNodeValue, parseTree, type ParseError } from "jsonc-parser"
import { array, attempt, read, record, stat, str, type Doc } from "./cli.mts"

const agents = "AGENTS.md"
const rule = "executor/no-state-guard-branching"
const plugin = "oxlint-plugin-executor"
const ignored = new Set([".git", "node_modules", "dist", "build"])
const unscoped = new Set([".next", "vendor", ".proof", ".worktrees", "__fixtures__"])

export function extractCodeReviewRules(markdown: string): string | undefined {
  const body: string[] = []
  let collecting = false,
    fence = ""
  for (const line of markdown.replace(/<!--[\s\S]*?(?:-->|$)/g, "").split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) fence = ""
    } else if (marker) fence = marker
    else if (/^ {0,3}#{1,2}(?:\s|$)/.test(line)) {
      collecting = /^ {0,3}##\s+Code Review Rules(?:\s+#+)?\s*$/.test(line)
      continue
    }
    if (collecting) body.push(line)
  }
  return body.join("\n").trim() || undefined
}

function readRules(root: string, file: string) {
  const path = join(root, file)
  return stat(path)?.isFile() ? extractCodeReviewRules(read(path)) : undefined
}

export function findAncestorAgentsRules(root: string, changedPaths: readonly string[]) {
  const dirs = new Set<string>()
  for (const path of changedPaths) {
    if (isAbsolute(path) || path.split(sep).includes("..")) continue
    for (let dir = dirname(path); dir !== "." && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
  }
  const found: { file: string; rules: string }[] = []
  const scoped = new Set<string>()
  for (const dir of [".", ...[...dirs].sort()]) {
    if (dir !== "." && (!scoped.has(dirname(dir)) || !stat(join(root, dir))?.isDirectory())) continue
    scoped.add(dir)
    const file = join(dir, agents),
      rules = readRules(root, file)
    if (rules) found.push({ file, rules })
  }
  return found
}

function config(path: string, jsonc = true): Doc | undefined {
  return attempt(() => {
    if (!stat(path)?.isFile()) return
    const errors: ParseError[] = []
    const tree = parseTree(read(path), errors, { allowTrailingComma: jsonc, disallowComments: !jsonc })
    if (tree?.type === "object" && !errors.length) return record(getNodeValue(tree))
  })
}

export function checkRepoCompliance(dir: string, { strictTs = false }: { strictTs?: boolean } = {}) {
  const problems: string[] = [],
    agentsFiles: string[] = []
  let typescript = false
  function scan(folder: string, scoped: boolean) {
    const entries = attempt(() => readdirSync(join(dir, folder), { withFileTypes: true }))
    if (!entries) {
      problems.push(`Cannot read repository directory ${folder}.`)
      return
    }
    for (const entry of entries) {
      const file = join(folder, entry.name)
      if (entry.isDirectory() && !ignored.has(entry.name)) {
        const include = scoped && !unscoped.has(entry.name) && !/(^|\/)tests\/fixtures$/.test(file)
        if (include || (strictTs && !typescript)) scan(file, include)
      } else if (entry.isFile()) {
        if (scoped && entry.name === agents) agentsFiles.push(file)
        if (/\.m?ts$/.test(entry.name)) typescript = true
      }
    }
  }
  scan(".", true)
  agentsFiles.sort()
  if (!agentsFiles.some((file) => attempt(() => readRules(dir, file))))
    problems.push("Add an AGENTS.md with a non-empty ## Code Review Rules section.")

  const folders = new Set(["."])
  if (!stat(join(dir, "package.json"))) {
    for (const file of agentsFiles) folders.add(dirname(file))
  }
  for (const folder of folders) {
    const manifest = join(folder, "package.json"),
      path = join(dir, manifest)
    const pkg = config(path, false)
    if (!pkg && stat(path)) problems.push(`${manifest} must be a readable JSON object.`)
    const effect = ["dependencies", "devDependencies", "peerDependencies"].some((key) =>
      Object.keys(record(pkg?.[key])).some((name) => name === "effect" || name.startsWith("@effect/")),
    )
    if (!effect && !(strictTs && typescript && folder === ".")) continue
    const lint = [".oxlintrc.jsonc", ".oxlintrc.json"]
      .map((name) => join(folder, name))
      .find((file) => stat(join(dir, file)))
    const settings = lint && config(join(dir, lint))
    if (!lint) problems.push(`Add ${join(folder, ".oxlintrc.jsonc")} or ${join(folder, ".oxlintrc.json")}.`)
    else if (!settings) problems.push(`${lint} must be a valid JSONC object.`)
    else {
      const level = record(settings.rules)[rule]
      const severity = Array.isArray(level) ? level[0] : level
      if (![1, 2, "error", "warn"].some((value) => value === severity))
        problems.push(`Enable ${rule} in ${lint}.`)
      if (
        !array(settings.jsPlugins).some((item) => (str(item) || str(record(item).specifier)).includes(plugin))
      )
        problems.push(`Add ${plugin} to jsPlugins in ${lint}.`)
    }
    if (strictTs) {
      const file = join(folder, "tsconfig.json"),
        options = record(config(join(dir, file))?.compilerOptions)
      for (const key of ["strict", "exactOptionalPropertyTypes"])
        if (options[key] !== true) problems.push(`Set compilerOptions.${key} to true in ${file}.`)
    }
  }
  return { ok: problems.length === 0, problems, agentsFiles }
}
