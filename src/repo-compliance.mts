import { readdirSync, realpathSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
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

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)
}

function localFile(root: string, path: string) {
  return attempt(() => {
    const target = realpathSync(path)
    if (inside(root, target) && stat(target)?.isFile()) return target
  })
}

function readRules(root: string, file: string) {
  const path = localFile(root, join(root, file))
  return path ? extractCodeReviewRules(read(path)) : undefined
}

export function findAncestorAgentsRules(root: string, changedPaths: readonly string[]) {
  root = realpathSync(root)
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

const strictOptions = ["strict", "exactOptionalPropertyTypes"]
function compilerOptions(
  root: string,
  path: string,
  active = new Set<string>(),
  needed = strictOptions,
): Doc | undefined {
  const file = localFile(root, path)
  if (!file || active.has(file)) return
  const settings = config(file)
  if (!settings) return
  const options = { ...record(settings.compilerOptions) }
  const bases = typeof settings.extends === "string" ? [settings.extends] : array(settings.extends)
  active.add(file)
  for (const base of bases.toReversed()) {
    const missing = needed.filter((key) => !Object.hasOwn(options, key))
    if (!missing.length) break
    if (typeof base !== "string" || !/^\.{1,2}\//.test(base)) return
    const parent = resolve(dirname(file), base)
    if (!inside(root, parent)) return
    const source = stat(parent)?.isFile() ? parent : parent + ".json"
    const inherited = compilerOptions(root, source, active, missing)
    if (!inherited) return
    for (const key of missing) if (Object.hasOwn(inherited, key)) options[key] = inherited[key]
  }
  active.delete(file)
  return options
}

export function checkRepoCompliance(dir: string, { strictTs = false }: { strictTs?: boolean } = {}) {
  const problems = new Set<string>(),
    agentsFiles: string[] = [],
    folders = new Set<string>()
  const root = attempt(() => realpathSync(dir)) ?? resolve(dir)
  function scan(folder: string, scoped: boolean, owner: string) {
    const entries = attempt(() => readdirSync(join(root, folder), { withFileTypes: true }))
    if (!entries) {
      problems.add(`Cannot read repository directory ${folder}.`)
      return
    }
    if (scoped && entries.some((entry) => entry.name === "package.json")) {
      owner = folder
      const manifest = join(folder, "package.json")
      const pkg = config(join(root, manifest), false)
      if (!pkg) problems.add(`${manifest} must be a readable JSON object.`)
      const effect = ["dependencies", "devDependencies", "peerDependencies"].some((key) =>
        Object.keys(record(pkg?.[key])).some((name) => name === "effect" || name.startsWith("@effect/")),
      )
      if (effect) folders.add(folder)
    }
    for (const entry of entries) {
      const file = join(folder, entry.name)
      if (entry.isDirectory() && !ignored.has(entry.name)) {
        const include = scoped && !unscoped.has(entry.name) && !/(^|\/)tests\/fixtures$/.test(file)
        if (include || strictTs) scan(file, include, owner)
      } else if (scoped && entry.name === agents && localFile(root, join(root, file))) agentsFiles.push(file)
      else if (strictTs && entry.isFile() && /\.[cm]?tsx?$/i.test(entry.name)) folders.add(owner)
    }
  }
  scan(".", true, ".")
  agentsFiles.sort()
  if (!agentsFiles.some((file) => attempt(() => readRules(root, file))))
    problems.add("Add an AGENTS.md with a non-empty ## Code Review Rules section.")

  function nearest(folder: string, ...names: string[]) {
    for (let dir = folder; ; dir = dirname(dir)) {
      for (const name of names) {
        const file = join(dir, name)
        if (stat(join(root, file))) return file
      }
      if (dir === ".") return
    }
  }
  for (const folder of [...folders].sort()) {
    const lint = nearest(folder, ".oxlintrc.jsonc", ".oxlintrc.json")
    const settings = lint && config(join(root, lint))
    if (!lint) problems.add(`Add ${join(folder, ".oxlintrc.jsonc")} or ${join(folder, ".oxlintrc.json")}.`)
    else if (!settings) problems.add(`${lint} must be a valid JSONC object.`)
    else {
      const level = record(settings.rules)[rule]
      const severity = Array.isArray(level) ? level[0] : level
      if (![1, 2, "error", "warn", "deny"].some((value) => value === severity))
        problems.add(`Enable ${rule} in ${lint}.`)
      if (
        !array(settings.jsPlugins).some((item) => (str(item) || str(record(item).specifier)).includes(plugin))
      )
        problems.add(`Add ${plugin} to jsPlugins in ${lint}.`)
    }
    if (strictTs) {
      const file = nearest(folder, "tsconfig.json") ?? join(folder, "tsconfig.json")
      const options = compilerOptions(root, join(root, file))
      if (!options) {
        problems.add(
          `Provide a valid ${file} with strict and exactOptionalPropertyTypes set locally or inherited from relative configs inside the repository.`,
        )
        continue
      }
      for (const key of strictOptions)
        if (options[key] !== true) problems.add(`Set compilerOptions.${key} to true in ${file}.`)
    }
  }
  return { ok: problems.size === 0, problems: [...problems], agentsFiles }
}
