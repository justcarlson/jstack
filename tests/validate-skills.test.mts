import { expect } from "@effect/vitest"
import { cpSync, symlinkSync } from "node:fs"
import { cli, git, ok, repo, root, test } from "./helpers.mts"
import { atomic, load, json, read, remove, stat, using, type Doc } from "../src/cli.mts"
test("validator rejects drift in frontmatter, link scope, manifests, budgets and enforcement", (d) => {
  for (const f of "skills bin .agents .claude-plugin .codex-plugin .github/workflows scripts hooks rules package.json README.md size-budget.json plugin.json hooks.json ENFORCEMENT.md".split(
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
  const pr = "skills/code-review/SKILL.md"
  for (const fm of ["name: x\ndescription: a: b", "name: x\nname: y", "- item", 'name: "x'])
    broken(pr, () => "---\n" + fm + "\n---\nbody\n", "frontmatter")
  broken(pr, () => "# title", "frontmatter")
  broken(pr, (t) => t.replace("name: code-review", "name: code-reviews"), "must equal folder")
  broken(pr, () => '---\nname: code-review\ndescription: ""\n---\n', "non-empty")
  const inv = "skills/empirical-research/SKILL.md"
  for (const [link, reason] of Object.entries({
    "../code-review/SKILL.md": "leaves skills/empirical-research/",
    "/abs": "is absolute",
    "gone.md": "does not resolve",
    "%2e%2e/code-review/SKILL.md": "leaves skills",
    "file:///abs": "invalid link",
  }))
    broken(inv, (t) => t + "\n[x](" + link + ")", reason)
  broken(inv, (t) => t + "\n## Blind review", "duplicates canonical")
  broken("skills/create-skill/references/dead.md", () => "# dead", "dead reference")
  broken("skills/code-review/scripts/dead.mjs", () => "// dead", "unwired script")
  broken(pr, (t) => t.replaceAll("review-roles", "roles"), "missing rig slot")
  broken("skills/design-principles/card.md", () => "# old card", "keep the skill")
  broken("rules/AGENTS.md", (t) => t + "- Always hum.\n", "has 0 rows")
  broken("ENFORCEMENT.md", (t) => t.replaceAll("stop-proof-guard.mjs", "gone.mjs"), "does not exist")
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
  broken(".github/workflows/ci.yml", (t) => t.replaceAll("ship pr-body", "other"), "PR-body lint")
  broken("skills/extra.md", () => "# loose", "unexpected file")
  for (const [key, value, message] of [
    ["body_bytes", 99999, "must be 5400"],
    ["total_description_bytes", 100, "> ratchet"],
    ["total_description_bytes", 99999, "shrank"],
    ["rules_bytes", 10, "rules_bytes"],
    ["total_body_bytes", 100, "total_body_bytes"],
    ["total_markdown_bytes", 18000, "shrank"],
    ["markdown_files", 9, "shrank"],
  ] as const)
    broken(
      "size-budget.json",
      (t) => t.replace(new RegExp('"' + key + '": \\d+'), '"' + key + '": ' + value),
      message,
    )
  for (const file of [
    "package.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
  ])
    broken(file, (t) => t.replace(/"version":\s*"[^"]+"/, '"version":"0"'), file)
  broken("plugin.json", () => json({ ...load<Doc>(d + "/plugin.json"), version: "3.0.0" }), "must be 4.0.0")
  symlinkSync("SKILL.md", d + "/skills/code-review/alias.md")
  expect(run().stderr).toContain("symlinks are not allowed")
  remove(d + "/skills/code-review/alias.md")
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
