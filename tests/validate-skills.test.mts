import { expect } from "@effect/vitest"
import { cpSync, symlinkSync } from "node:fs"
import { cli, git, ok, repo, root, test } from "./helpers.mts"
import { atomic, load, json, read, remove, stat, using, type Doc } from "../src/cli.mts"
test("validator rejects drift in frontmatter, link scope, manifests, budgets and enforcement", (d) => {
  for (const f of "skills bin .agents .claude-plugin .codex-plugin .github/workflows scripts hooks rules README.md size-budget.json plugin.json hooks.json ENFORCEMENT.md".split(
    " ",
  ))
    cpSync(root + "/" + f, d + "/" + f, { recursive: true })
  const run = (...flags: string[]) => cli(d, "scripts/validate-skills.mjs", ["--root", d, ...flags])
  expect(ok(run())).toContain("7 skills valid")
  function broken(file: string, change: (text: string) => string, message: string) {
    const path = d + "/" + file,
      old = stat(path) ? read(path) : null
    atomic(path, change(old ?? ""))
    const restore = () => (old === null ? remove(path) : atomic(path, old))
    const r = using(() => run(), restore)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(message)
  }
  const pr = "skills/ship/SKILL.md",
    card = "skills/principles/references/smallest-change.md"
  for (const fm of ["name: x\ndescription: a: b", "name: x\nname: y", "- item", 'name: "x'])
    broken(pr, () => "---\n" + fm + "\n---\nbody\n", "frontmatter")
  broken(pr, () => "# title", "frontmatter")
  broken(pr, (t) => t.replace("name: ship", "name: ships"), "must equal folder")
  broken(pr, () => '---\nname: ship\ndescription: ""\n---\n', "non-empty")
  const inv = "skills/investigate/SKILL.md"
  for (const [link, reason] of Object.entries({
    "../ship/SKILL.md": "leaves skills/investigate/",
    "/abs": "is absolute",
    "gone.md": "does not resolve",
  }))
    broken(inv, (t) => t + "\n[x](" + link + ")", reason)
  broken(inv, (t) => t + "\nEvery finding starts as **decline**.", "duplicates canonical")
  broken("skills/evolve/references/dead.md", () => "# dead", "dead reference")
  broken("skills/ship/scripts/dead.mjs", () => "// dead", "unwired script")
  broken(card, (t) => t + "- extra\n".repeat(21), "at most 20")
  broken(card, (t) => t.replace("Counter-signal:", "Except:"), "Counter-signal:")
  const o = "skills/principles/references/orphan.md"
  broken(o, () => "# O\nApply when: x\nCheck: y\nCounter-signal: z\n", "links it 0 times")
  broken("rules/AGENTS.md", (t) => t + "- Always hum.\n", "has 0 rows")
  broken(
    "ENFORCEMENT.md",
    (t) => t.replaceAll("hooks/stop-proof-guard.mjs", "hooks/gone.mjs"),
    "does not exist",
  )
  broken("ENFORCEMENT.md", (t) => t + "| Stale rule | judgment | x |\n", "matches no")
  for (const key of [
    "Never push to `main` or `master`",
    "Never edit GitHub rulesets or branch protection",
    "Never run `gh auth token` or `--show-token`",
    "Never commit or push with `--no-verify` / `git commit -n`",
  ]) {
    const row = new RegExp("^\\| " + key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ".*\\n", "m")
    broken("ENFORCEMENT.md", (t) => t.replace(row, ""), "missing skill invariant " + key)
  }
  const ci = ".github/workflows/ci.yml"
  broken(ci, (t) => t.replaceAll("bin/jstack.mjs ship pr-body", "other.mjs"), "PR-body lint")
  for (const [key, value, message] of [
    ["body_bytes", 99999, "must be 6144"],
    ["total_description_bytes", 100, "> ratchet"],
    ["total_description_bytes", 99999, "shrank"],
    ["rules_bytes", 10, "rules_bytes"],
    ["total_body_bytes", 100, "total_body_bytes"],
  ] as const)
    broken(
      "size-budget.json",
      (t) => t.replace(new RegExp('"' + key + '": \\d+'), '"' + key + '": ' + value),
      message,
    )
  for (const file of [
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
  ])
    broken(file, (t) => t.replace(/"version":\s*"[^"]+"/, '"version":"0"'), file)
  broken("plugin.json", () => json({ ...load<Doc>(d + "/plugin.json"), version: "" }), "non-empty")
  symlinkSync("SKILL.md", d + "/skills/ship/alias.md")
  expect(run().stderr).toContain("symlinks are not allowed")
  remove(d + "/skills/ship/alias.md")
  remove(d + "/hooks/stop-proof-guard.mjs")
  expect(run().stderr).toContain("stop-proof-guard.mjs")
})
test("privacy covers untracked, binary and deleted content, paths and commit metadata without echoing deny rules", (d) => {
  repo(d)
  const scan = (pattern = "", ...flags: string[]) =>
    cli(d, "scripts/check-privacy.mjs", ["--root", d, ...flags], "", { PRIVATE_DENY_REGEX: pattern })
  const files = ".env config/.env.local certs/server.pem tls.key id_ed25519.pub rig.json profile.toml".split(
    " ",
  )
  atomic(d + "/.env.example", "")
  atomic(d + "/keyboard.md", "")
  ok(scan())
  for (const f of files) atomic(d + "/" + f, "")
  const markers = [
    "/ho" + "me/alice/projects",
    "/Us" + "ers/bob/code",
    "box.tail1234" + ".ts.net",
    "100" + ".100.1.2",
  ]
  atomic(d + "/notes.md", markers.join("\n"))
  atomic(d + "/ü.bin", "\0sekrit-island")
  const result = scan()
  for (const f of files) expect(result.stdout).toContain(f)
  for (const n of [1, 2, 3, 4]) expect(result.stdout).toContain("notes.md:" + n)
  git(d, "add", "-f", ".")
  git(d, "commit", "-m", "sekrit-history")
  git(d, "rm", "-q", ...files, "notes.md", "ü.bin")
  git(d, "commit", "-m", "clean")
  ok(scan())
  const history = scan("sekrit-[a-z]+", "--all")
  expect(history.status).toBe(1)
  expect(history.stdout).toContain("private deny pattern")
  expect(history.stdout).toContain("message")
  expect(history.stdout).not.toContain("sekrit")
  const error = scan("(broken")
  expect(error.status).not.toBe(0)
  expect(error.stderr).not.toContain("(broken")
  expect(scan("", "--require-deny").status).not.toBe(0)
})
