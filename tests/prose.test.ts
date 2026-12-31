import { expect } from "@effect/vitest"
import { atomic, json, load, parse, proc, read } from "../src/cli.mts"
import { cli, fixture, git, ok, repo, root, test } from "./helpers.mts"

const gate = (d: string, ...args: string[]) => cli(d, "bin/jstack.mjs gate prose", args)
const goals = "/.jstack/goals.json"
type Samples = Record<string, string>
const { accept, reject, native } = fixture<Record<"accept" | "reject" | "native", Samples>>("prose")
test("oxlint and the installed gate agree on every planted comment and literal", (d) => {
  repo(d)
  const rule = "executor/no-unlinked-comments"
  const jsPlugins = [root + "/scripts/oxlint-plugin-executor.js"]
  atomic(d + "/.oxlintrc.json", json({ jsPlugins, rules: { [rule]: "error" } }))
  const lint = () =>
    proc([root + "/node_modules/.bin/oxlint", "-f", "json", "--ignore-pattern", "ignore.mjs", "."], d)
  const linked = (n: number) => "// " + "x".repeat(n) + " https://github.com/oxc-project/oxc"
  const plant = (samples: Samples) => {
    for (const [name, body] of Object.entries(samples)) atomic(d + "/" + name, body)
    git(d, "add", ".")
  }
  plant({ ...accept, "max.ts": linked(140) })
  expect(parse(ok(gate(d, "--json")))).toMatchObject({ ok: true, unlinked_comments: 0 })
  ok(lint())
  const bad = { ...reject, "over.ts": linked(141) }
  plant(bad)
  const result = lint()
  expect(result.status).toBe(1)
  const { diagnostics } = parse<{ diagnostics: { filename: string; message: string }[] }>(result.stdout)
  const hits = diagnostics.filter((x) => x.message.startsWith("Unlinked prose comment forbidden"))
  expect(new Set(hits.map((x) => x.filename))).toEqual(new Set(Object.keys(bad)))
  plant({ ...native, "NOTES.md": "stray", "README.md": "`src/does-not-exist.mts`" })
  const denied = gate(d)
  expect(denied.status).toBe(1)
  for (const path of [...Object.keys({ ...bad, ...native }), "NOTES.md", "src/does-not-exist.mts"])
    expect(denied.stderr).toContain(path)
})
test("legacy allowances never cover new lines, staged files, strict paths or a ceiling increase", (d) => {
  repo(d)
  const limits = { max_legacy_comments: 100, max_legacy_markdown_files: 20, max_markdown_bytes: 500 }
  const configure = (strict_paths: string[]) =>
    atomic(d + goals, json({ prose: { ...limits, strict_paths } }))
  configure([])
  atomic(d + "/src/old.ts", "/* legacy\n * text */\n")
  atomic(d + "/NOTES.md", "é")
  git(d, "add", ".")
  const staged = () => gate(d, "--staged")
  atomic(d + "/src/old.ts", "")
  const added = staged()
  expect(added.status).toBe(1)
  expect(added.stderr).toContain("NOTES.md")
  expect(added.stderr).toContain("src/old.ts")
  git(d, "commit", "-m", "legacy")
  const committed = gate(d, "--base", "HEAD~1")
  expect(committed.status).toBe(1)
  expect(committed.stderr).toContain("src/old.ts")
  ok(gate(d, "--base", "HEAD"))
  atomic(d + "/app.mts", "// newly added")
  git(d, "add", "app.mts")
  expect(staged().stderr).toContain("app.mts")
  git(d, "restore", "--staged", "--worktree", "app.mts")
  atomic(d + "/src/old.ts", "/* legacy\n * revised */\n")
  git(d, "add", ".")
  expect(staged().status).toBe(1)
  configure(["src/**"])
  expect(gate(d).status).toBe(1)
  configure([])
  ok(gate(d, "--update-ceiling"))
  const before = read(d + goals)
  const reduced = { max_legacy_comments: 1, max_legacy_markdown_files: 1, max_markdown_bytes: 2 }
  expect(load(d + goals).prose).toMatchObject(reduced)
  atomic(d + "/app.mts", "// extra")
  expect(gate(d, "--update-ceiling").status).toBe(1)
  expect(read(d + goals)).toBe(before)
  atomic(d + "/app.mts", "")
  atomic(d + "/NOTES.md", "éé")
  expect(gate(d).stderr).toContain("max_markdown_bytes")
})
test("distill rejects a comment-only increase and proof enforces both explicit and configured policy", (d) => {
  repo(d)
  const distill = (...args: string[]) => cli(d, "bin/jstack.mjs gate distill", args)
  const proof = (...args: string[]) => cli(d, "bin/jstack.mjs gate proof", args)
  ok(distill("baseline"))
  atomic(d + "/app.mts", "// extra\nexport const live = true\n")
  expect(distill("compare", "--fail-on-shell-game").status).toBe(1)
  ok(proof("init", "--task=prose", "--level=L0", "--visibility=public"))
  ok(proof("run", "--level=L0", "--", "echo", "live"))
  ok(proof("verify"))
  expect(proof("verify", "--check-prose").status).toBe(1)
  atomic(d + goals, json({ prose: {} }))
  const automatic = proof("verify")
  expect(automatic.status).toBe(1)
  expect(automatic.stderr).toContain("prose")
})
