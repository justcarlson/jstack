import { DEPS } from "./deps.mts"
export { DEPS }

import * as fs from "node:fs"
import { dirname, join, resolve, basename, isAbsolute } from "node:path"
import { randomUUID, createHash } from "node:crypto"
import {
  list,
  read,
  load,
  stat,
  attempt,
  mkdir,
  ensure,
  atomic,
  json,
  remove,
  syncDir,
  proc,
  using,
  type Doc,
} from "./cli.mts"
import { cap, render, slotPattern } from "./rig.mts"
export const marker = ".jstack-install.json"
export const root = resolve(import.meta.dirname, "..")
export const skills = join(root, "skills")
export const version = load(join(root, ".claude-plugin/plugin.json")).version
export const available = Object.keys(DEPS)
  .sort()
  .filter((n) => stat(join(skills, n, "SKILL.md"))?.isFile())
export function resolveSkills(names: string[], deps = true) {
  const out = new Set(names)
  for (const n of out) {
    ensure(available.includes(n), "unknown skill(s): " + n, 2)
    if (deps) for (const dep of DEPS[n] ?? []) out.add(dep)
  }
  return [...out].sort()
}
const ignore = (name: string, source = true) =>
  ["__pycache__", ".DS_Store", marker].includes(name) ||
  /\.py[cod]$/.test(name) ||
  (source && name.endsWith(".mts"))
export const real = (path: string): string =>
  attempt(() => fs.realpathSync(path)) ??
  (dirname(path) === path ? path : join(real(dirname(path)), basename(path)))
export function tree(folder: string, mode: "source" | "copy" | "installed" = "installed") {
  const hash = createHash("sha256")
  function visit(dir: string) {
    for (const name of list(dir)) {
      if (ignore(name, mode !== "installed")) continue
      const file = join(dir, name),
        rel = file.slice(folder.length + 1),
        s = mode === "copy" ? fs.statSync(file) : fs.lstatSync(file)
      if (s.isSymbolicLink()) hash.update("L" + rel + "\0" + fs.readlinkSync(file) + "\0")
      else if (s.isDirectory()) visit(file)
      else if (s.isFile())
        hash
          .update(rel + "\0")
          .update(fs.readFileSync(file))
          .update("\0")
    }
  }
  visit(folder)
  return hash.digest("hex")
}
export function mark(dir: string) {
  const file = join(dir, marker)
  if (stat(dir)?.isDirectory() && stat(file)?.isFile()) {
    const m = attempt(() => load(file))
    if (m && typeof m.source === "string" && isAbsolute(m.source) && real(m.source) === root) return m
  }
  return {}
}
export function owns(path: string) {
  const name = basename(path)
  if (name === "synced") return false
  if (!stat(path)?.isSymbolicLink()) return mark(path).skill === name
  const dest = real(resolve(dirname(path), fs.readlinkSync(path)))
  return basename(dest) === name && (dirname(dest) === skills || isRenderedDir(dest, name))
}
export const modified = (path: string) => !stat(path)?.isSymbolicLink() && mark(path).digest !== tree(path)
export function isRenderedDir(out: string, name: string) {
  const m = mark(out)
  return m.rendered === true && m.skill === name
}
export function hasSlot(name: string, stock = read(join(skills, name, "SKILL.md"))) {
  return slotPattern.test(stock)
}
export function renderState(
  name: string,
  digest: string,
  dir: string,
  source = tree(join(skills, name), "source"),
) {
  const out = join(dir, name)
  const m = mark(out)
  if (m.rendered !== true || m.skill !== name) return "not rendered"
  if (m.source_digest !== source) return "skill source changed"
  if (m.rig_digest !== digest) return "rig changed"
  return m.rendered_digest === tree(out) ? null : "rendered folder edited"
}
export function slot(name: string, dir: string, rig: Doc, digest: string) {
  const src = join(skills, name),
    stock = read(join(src, "SKILL.md")),
    text = render(stock, rig),
    out = join(dir, name)
  const growth = Buffer.byteLength(text) - Buffer.byteLength(stock),
    source_digest = tree(src, "source"),
    drift = renderState(name, digest, dir, source_digest),
    owned = drift !== "not rendered"
  return {
    name,
    out,
    has_slot: hasSlot(name, stock),
    text,
    growth,
    owned,
    conflict: !!stat(out) && !owned,
    over_cap: growth > cap,
    drift,
    source_digest,
  }
}
export function copy(from: string, to: string) {
  fs.cpSync(from, to, { recursive: true, dereference: true, filter: (path) => !ignore(basename(path)) })
}
function stage(out: string, build: (dir: string) => void) {
  const parent = dirname(out)
  mkdir(parent)
  const tmp = fs.mkdtempSync(join(parent, ".stage-"))
  using(
    () => {
      build(tmp)
      if (stat(out)) remove(out)
      fs.renameSync(tmp, out)
      syncDir(parent)
    },
    () => remove(tmp),
  )
}
export function renderSkill(name: string, rig: Doc, rig_digest: string, dir: string) {
  ensure(available.includes(name), "unknown skill", 2)
  const s = slot(name, dir, rig, rig_digest)
  ensure(!s.conflict && !s.over_cap, "render conflict or overlay over cap")
  stage(s.out, (tmp) => {
    atomic(join(tmp, "SKILL.md"), s.text, 0o644)
    for (const name of list(join(skills, s.name)))
      if (name !== "SKILL.md" && !ignore(name)) fs.symlinkSync(join(skills, s.name, name), join(tmp, name))
    atomic(
      join(tmp, marker),
      json({
        source: root,
        skill: s.name,
        version,
        rendered: true,
        source_digest: s.source_digest,
        rig_digest,
        rendered_digest: tree(tmp),
      }),
    )
  })
}
export function place(entry: string, src: string, mode: string) {
  mkdir(dirname(entry))
  if (mode === "symlink") {
    if (stat(entry)?.isDirectory()) remove(entry)
    pointer(entry, src)
    return
  }
  stage(entry, (tmp) => {
    copy(src, tmp)
    atomic(join(tmp, marker), json({ source: root, skill: basename(entry), version, digest: tree(tmp) }))
  })
}
export function status(entry: string, src: string, mode: string) {
  if (!stat(entry)) return "missing"
  if (!owns(entry)) return "conflict"
  if (stat(entry)?.isSymbolicLink()) {
    if (!fs.existsSync(entry)) return "broken"
    if (real(entry) !== real(src)) return "stale"
    return mode === "symlink" ? "ok" : "mode"
  }
  const m = mark(entry)
  if (modified(entry)) return "modified"
  if (m.version !== version || !fs.existsSync(src) || m.digest !== tree(src, "copy")) return "stale"
  return mode === "copy" ? "ok" : "mode"
}
export const bundleDirs = [".claude-plugin", ".codex-plugin", "bin", "plugins", "hooks", "rules", "evals"]
export const bundleFiles = ["plugin.json", "hooks.json"]
export function inputs(rig: string) {
  const h = createHash("sha256").update("skills\0" + tree(skills, "source"))
  for (const f of bundleFiles) h.update(f + "\0" + read(join(root, f)) + "\0")
  for (const f of bundleDirs) h.update(f + "\0" + tree(join(root, f), "source"))
  return h.update("rig\0" + rig).digest("hex")
}
const generations = (path: string) => join(dirname(path), "." + basename(path) + ".generations")
export function bundleMarker(path: string) {
  if (!stat(path)?.isSymbolicLink()) return mark(path)
  const target = real(path)
  const dir = generations(path)
  return stat(dir)?.isDirectory() && dirname(target) === real(dir) ? mark(target) : {}
}
export function pointer(path: string, target: string) {
  const parent = dirname(path)
  mkdir(parent)
  const pending = join(parent, ".next-" + randomUUID())
  fs.symlinkSync(target, pending)
  if (stat(path)?.isDirectory()) {
    // A legacy, non-empty directory cannot be replaced by rename(2).
    const swap = proc(["mv", "--exchange", "--no-copy", "-T", pending, path])
    if (swap.status !== 0) {
      remove(pending)
      ensure(false, "Atomic legacy migration needs mv --exchange support. Existing directory preserved.")
    }
    fs.renameSync(pending, join(generations(path), "legacy-" + randomUUID()))
  } else fs.renameSync(pending, path)
  syncDir(parent)
}
export function publish(path: string, slots: ReturnType<typeof slot>[], wanted: string) {
  const dir = generations(path)
  mkdir(dir)
  ensure(
    stat(dir)?.isDirectory() && (!stat(path) || bundleMarker(path).bundle === true),
    "foreign bundle or generation directory",
  )
  const gen = fs.mkdtempSync(join(dir, "release-"))
  for (const f of ["skills", ...bundleDirs, ...bundleFiles]) copy(join(root, f), join(gen, f))
  for (const s of slots) if (!s.over_cap) atomic(join(gen, "skills", s.name, "SKILL.md"), s.text, 0o644)
  const data: Doc = {
    source: root,
    bundle: true,
    version,
    inputs: slots.some((s) => s.over_cap) ? "" : wanted,
    bundle_digest: tree(gen),
  }
  atomic(join(gen, marker), json(data))
  syncDir(gen)
  syncDir(dir)
  pointer(path, gen)
}
