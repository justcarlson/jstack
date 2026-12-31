import { Schema } from "effect"
import { spawnSync } from "node:child_process"
import { readFileSync, realpathSync } from "node:fs"
import { dirname, extname, join, matchesGlob, posix } from "node:path"
import { args, atomic, ensure, exec, json, output, parse, proc, stat, type Doc } from "./cli.mts"
import { normalizeGlob } from "./globs.mts"
import { locked } from "./lock.mts"
import { lex, source, sourceCandidate } from "./metrics.mts"
import { message } from "../scripts/oxlint-plugin-executor/rules/no-unlinked-comments.js"

const goalsPath = ".jstack/goals.json"
const allowed = [
  "README.md",
  "AGENTS.md",
  "CLAUDE.md",
  "PROJECT_GOALS.md",
  "ENFORCEMENT.md",
  "debt.md",
  "NOTICE.md",
  "UPSTREAM.md",
  "CHANGELOG.md",
  "LICENSE*",
  "skills/*/SKILL.md",
]
const globs = Schema.optionalKey(Schema.Array(Schema.NonEmptyString))
const ceiling = Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
const decodePolicy = Schema.decodeUnknownSync(
  Schema.Struct({
    markdown_allowlist: globs,
    markdown_external_paths: Schema.optionalKey(
      Schema.Record(Schema.String, Schema.Array(Schema.NonEmptyString)),
    ),
    strict_paths: globs,
    ignore: globs,
    max_legacy_comments: ceiling,
    max_legacy_markdown_files: ceiling,
    max_markdown_bytes: ceiling,
  }),
  { onExcessProperty: "error" },
)
const decodeGoals = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))
function patterns(input: readonly string[] = []) {
  const paths = input.map(normalizeGlob)
  return (name: string) => paths.some((p) => name === p || matchesGlob(name, p))
}

type Snapshot =
  | { kind: "worktree"; action: "check" | "update" | "auto" }
  | { kind: "index" | "head"; base: string }

function entries(root: string, ref?: string) {
  const rows = exec(ref ? ["git", "ls-tree", "-rz", ref] : ["git", "ls-files", "--stage", "-z"], root)
  const files = new Map<string, string>()
  const tracked = new Set<string>()
  for (const row of rows.split("\0").filter(Boolean)) {
    const tab = row.indexOf("\t")
    const fields = row.slice(0, tab).split(" ")
    const [mode, oid, stage] = ref ? [fields[0], fields[2], "0"] : fields
    ensure(stage === "0" && oid, "unmerged index")
    const name = row.slice(tab + 1)
    tracked.add(name)
    if (mode?.startsWith("100")) files.set(name, oid)
  }
  return { files, tracked }
}

function* blobs(root: string, files: Map<string, string>, names: string[], working: boolean) {
  if (working) {
    for (const name of names) {
      const file = join(root, name)
      ensure(stat(file)?.isFile() && realpathSync(file) === file, "missing or linked file " + name)
      yield readFileSync(file)
    }
    return
  }
  for (let i = 0; i < names.length; i += 256) {
    const ids = names.slice(i, i + 256).map((name) => files.get(name)!)
    const batch = spawnSync("git", ["cat-file", "--batch"], {
      cwd: root,
      input: ids.join("\n") + "\n",
      maxBuffer: 128 * 1024 * 1024,
      timeout: 30000,
    })
    ensure(batch.status === 0, "cannot read Git blobs")
    let pos = 0
    for (const id of ids) {
      const end = batch.stdout.indexOf(10, pos)
      const [oid, type, length] = batch.stdout.toString("ascii", pos, end).split(" ")
      ensure(oid === id && type === "blob", "missing Git blob " + id)
      pos = end + 1 + Number(length)
      yield batch.stdout.subarray(end + 1, pos)
      pos++
    }
  }
}

type Violation = NonNullable<ReturnType<typeof lex>>["violations"][number]
function previousViolations(root: string, base: Map<string, string>, name: string, to: string) {
  const from = base.get(name)!
  const raw = blobs(root, base, [name], false).next().value!.toString()
  const ext = extname(name).toLowerCase()
  const before = lex(raw, ext)?.violations ?? []
  if (!before.length) return () => false
  const key = (x: Violation, shift = 0) => [x.line + shift, x.type, x.value].join(":")
  const counts = new Map<string, number>()
  for (const x of before) counts.set(key(x), (counts.get(key(x)) ?? 0) + 1)
  const patch = exec(
    [
      "git",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--text",
      "--inter-hunk-context=0",
      "-U0",
      from,
      to,
    ],
    root,
  )
  const hunks = [...patch.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map(
    ([, removed, start, added]) => {
      const size = Number(added ?? 1)
      const first = Number(start) + Number(!size)
      return { first, end: first + size, shift: Number(removed ?? 1) - size }
    },
  )
  let i = 0,
    shift = 0
  return (x: Violation) => {
    while (i < hunks.length && hunks[i]!.end <= x.line) shift += hunks[i++]!.shift
    if (i < hunks.length && hunks[i]!.first <= x.last) return false
    const id = key(x, shift)
    const count = counts.get(id) ?? 0
    if (count) counts.set(id, count - 1)
    return count > 0
  }
}

const repoExtensions = new Set([
  ...source,
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".md",
  ".tla",
  ".cfg",
  ".sql",
  ".css",
  ".html",
])
function repoPath(path: string, tracked: Set<string>) {
  if (path.includes("...") || path.includes("//")) return false
  if (path.startsWith("./") || path.startsWith("../")) return true
  if (
    /^(?:origin|upstream|refs)\/|^(?:application|audio|font|image|message|model|multipart|text|video)\/[^/]+$|^[\w.-]+\/\d+(?:\.\d+)*$/.test(
      path,
    )
  )
    return false
  return (
    tracked.has(path.slice(0, path.indexOf("/"))) || repoExtensions.has(posix.extname(path).toLowerCase())
  )
}
function deadPaths(name: string, text: string, tracked: Set<string>, external: readonly string[] = []) {
  const errors: string[] = []
  let fence = ""
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const marker = /^(?:\s*>)*\s*(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) fence = ""
      continue
    }
    if (marker) {
      fence = marker[1]!
      continue
    }
    for (const [, p] of line.matchAll(/`([.\w-]+\/[.\w/-]*)`/gu)) {
      if (!p || !repoPath(p, tracked) || external.includes(p)) continue
      const normalized = posix.normalize(p).replace(/\/$/, "")
      if (!tracked.has(normalized) && !tracked.has(posix.join(dirname(name), normalized)))
        errors.push(name + ":" + (i + 1) + " dead path " + p)
    }
  }
  return errors
}

function baseEntries(root: string, view: Snapshot, head: string | undefined) {
  if (view.kind === "worktree") return
  const ref = proc(["git", "rev-parse", "--verify", "--end-of-options", view.base + "^{commit}"], root)
  if (ref.status === 0) {
    const tip = ref.stdout.trim()
    if (view.base === "HEAD") return entries(root, tip).files
    const common = proc(["git", "merge-base", tip, head ?? "HEAD"], root)
    ensure(common.status === 0 || common.status === 1, "cannot resolve merge base")
    return entries(root, common.status === 0 ? common.stdout.trim() : tip).files
  }
  ensure(
    view.kind === "index" &&
      view.base === "HEAD" &&
      proc(["git", "rev-parse", "--verify", "HEAD"], root).status !== 0,
    "invalid --base " + view.base,
  )
  return new Map<string, string>()
}

function scan(root: string, view: Snapshot) {
  const working = view.kind === "worktree"
  const update = working && view.action === "update"
  const head = view.kind === "head" ? exec(["git", "rev-parse", "--verify", "HEAD"], root) : undefined
  const { files, tracked } = entries(root, head)
  const file = join(root, goalsPath)
  const hasGoals = working ? !!stat(file) : files.has(goalsPath)
  ensure(hasGoals || !tracked.has(goalsPath), "missing tracked " + goalsPath)
  const goals: Doc = hasGoals
    ? decodeGoals(parse(blobs(root, files, [goalsPath], working).next().value!.toString()))
    : {}
  if (working && view.action === "auto" && !Object.hasOwn(goals, "prose")) return
  const policy = decodePolicy(Object.hasOwn(goals, "prose") ? goals.prose : {})
  const ignored = patterns(policy.ignore),
    strict = patterns(policy.strict_paths)
  const allowlist = policy.markdown_allowlist ?? allowed
  ensure(
    !allowlist.some((p) => p.includes("**") || /^(?:\.\/)?\*(?:\.md)?$/.test(p)),
    "use narrow markdown_allowlist paths",
  )
  const listed = patterns(allowlist)
  const maxComments = policy.max_legacy_comments ?? 0,
    maxFiles = policy.max_legacy_markdown_files ?? 0
  const base = baseEntries(root, view, head)
  for (const name of tracked)
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) tracked.add(name.slice(0, i))
  const names = [...files.keys()].filter((name) => {
    const ext = extname(name).toLowerCase()
    if (ignored(name) || (ext !== ".md" && !sourceCandidate(ext))) return false
    if (!working) return true
    const entry = stat(join(root, name))
    return entry !== undefined && !entry.isSymbolicLink()
  })
  const problems: string[] = [],
    comments: { issue: string; mandatory: boolean }[] = [],
    unlisted: string[] = []
  let markdown_bytes = 0,
    markdown_files = 0
  const contents = blobs(root, files, names, working)
  for (const name of names) {
    const bytes = contents.next().value!
    const raw = bytes.toString()
    const ext = extname(name).toLowerCase()
    if (ext === ".md") {
      markdown_bytes += bytes.length
      markdown_files++
      if (listed(name))
        problems.push(...deadPaths(name, raw, tracked, policy.markdown_external_paths?.[name]))
      else unlisted.push(name)
      continue
    }
    const violations = lex(raw, ext)?.violations
    if (!violations?.length) continue
    const old = base?.get(name),
      current = files.get(name)!
    const noLegacy = strict(name) || (base !== undefined && !old)
    const previous =
      !noLegacy && base && old !== current && maxComments
        ? previousViolations(root, base, name, current)
        : undefined
    for (const violation of violations) {
      const mandatory = noLegacy || (previous !== undefined && !previous(violation))
      comments.push({ issue: name + ":" + violation.line + " " + message, mandatory })
    }
  }
  for (const { issue, mandatory } of comments)
    if (mandatory || comments.length > maxComments) problems.push(issue)
  for (const name of unlisted)
    if (unlisted.length > maxFiles || (base && !base.has(name)))
      problems.push(name + " unlisted Markdown file")
  const measured = {
    max_legacy_comments: comments.length,
    max_legacy_markdown_files: unlisted.length,
    max_markdown_bytes: markdown_bytes,
  }
  for (const key of ["max_legacy_comments", "max_legacy_markdown_files", "max_markdown_bytes"] as const) {
    const limit = policy[key] ?? (key === "max_markdown_bytes" ? undefined : 0)
    const n = measured[key]
    if (limit !== undefined && n > limit)
      problems.push((update ? "refusing to raise " : "") + key + ": " + n + " > " + limit)
  }
  if (update && !problems.length)
    atomic(file, json({ ...goals, prose: { ...policy, ...measured } }), stat(file)?.mode ?? 0o644)
  return {
    ok: !problems.length,
    unlinked_comments: comments.length,
    unlisted_markdown_files: unlisted.length,
    markdown_files,
    markdown_bytes,
    problems,
  }
}

export function proofProse(root: string, required: boolean) {
  return scan(root, { kind: "worktree", action: required ? "check" : "auto" })?.problems ?? []
}

export function runProse() {
  const a = args("root base", "staged json update-ceiling", { usage: "gate prose [self-test]" })
  if (a.pos.length === 1 && a.pos[0] === "self-test" && !a.tail.length) {
    ensure(
      lex("const x='//'; // stale", ".mts")?.violations.length === 1 &&
        lex("#!/bin/sh\n# stale", "")?.violations.length === 1 &&
        lex("// https://github.com/oxc-project/oxc", ".mts")?.violations.length === 0 &&
        deadPaths("README.md", "`src/stale.ts`", new Set()).length === 1,
      "prose self-test failed",
    )
    if (a.has("json")) output({ ok: true })
    else console.log("self-test: ok")
    return
  }
  ensure(!a.pos.length && !a.tail.length, "unexpected argument", 2)
  const root = realpathSync(a.get("root", "."))
  ensure(exec(["git", "rev-parse", "--show-toplevel"], root) === root, "--root must be a Git root")
  const update = a.has("update-ceiling")
  const view: Snapshot = a.has("staged")
    ? { kind: "index", base: a.get("base", "HEAD") }
    : a.has("base")
      ? { kind: "head", base: a.need("base") }
      : { kind: "worktree", action: update ? "update" : "check" }
  ensure(!update || view.kind === "worktree", "update ceilings from the working tree only", 2)
  const parent = stat(join(root, ".jstack"))
  ensure(!update || !parent || parent.isDirectory(), "invalid .jstack directory")
  const check = () => scan(root, view)!
  const result = update ? locked(join(root, goalsPath + ".lock"), check) : check()
  if (a.has("json")) output(result)
  else if (result.ok)
    console.log(
      "prose: ok — " +
        result.unlinked_comments +
        " unlinked comments, " +
        result.unlisted_markdown_files +
        " unlisted Markdown files, " +
        result.markdown_bytes +
        " Markdown bytes",
    )
  else for (const issue of result.problems) console.error(issue)
  return result.ok ? 0 : 1
}
