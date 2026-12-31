import { parse, fail, type Doc } from "../src/cli.mts"
const decode = (input: string) =>
  parse<{
    metadata: Doc
    target: { model: string; providerInstanceId: string; options: Doc }
    task: string
    findings: Doc[]
    markdown: string
  }>(input)
// Run both review contracts from clean, dependency-free copies of the installed skills.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const tmp = mkdtempSync(join(tmpdir(), "review-eval-"))
const repo = join(tmp, "repo")
const invoke = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: repo, encoding: "utf8" })
const catalog = join(tmp, "catalog.json")
const authors: [string, string, string, string[], { id: string; values: unknown[] }[]][] = [
  [
    "codex",
    "gpt-example",
    "reasoningEffort",
    ["low", "medium", "high", "xhigh"],
    [{ id: "serviceTier", values: ["default", "priority"] }],
  ],
  [
    "agent",
    "claude-example",
    "effort",
    ["low", "medium", "high"],
    [{ id: "fastMode", values: [false, true] }],
  ],
  ["other", "gemini-example", "thought_level", ["low", "medium", "high", "xhigh"], []],
]
// Extra models: slashes in IDs, `variant` reasoning and the open-weight families.
const opencode = {
  providerInstanceId: "opencode",
  models: [
    "vendor/deepseek-v4-1-flash",
    "deepseek-v4-pro",
    "z-ai-glm-5",
    "zai-org-glm-5",
    "vendor/kimi-k2",
    "moonshot-v1",
    "vendor/Qwen3-coder",
    "vendor/llama-4",
    "mistral-large",
    "vendor/unknown-model",
  ]
    .map((id) => ({ id, options: [{ id: "variant", values: ["high"] }] }))
    // Live catalogs may omit `options` for a model with nothing to configure.
    .concat([{ id: "vendor/glm-bare" } as never]),
}
const providers = [
  ...authors.map(([providerInstanceId, id, key, values, extra]) => ({
    providerInstanceId,
    models: [{ id, options: [{ id: key, values }, ...extra] }],
  })),
  opencode,
]

type CliResult = { status: number | null; stdout: string; stderr: string }
type CliRunner = (args: string[], stdinText?: string) => CliResult
const runners = new Map<string, CliRunner>()

function briefArgs(mode: string, ...extra: string[]) {
  const reviewer = mode === "sol-loop" ? "codex/gpt-example" : "agent/claude-example"
  return [
    "--mode",
    mode,
    "--intent",
    "Verify the fix",
    "--out-of-scope",
    "UI",
    "--scratch",
    tmp,
    "--proof",
    ".proof/pack.json",
    "--base",
    "HEAD~1",
    "--author",
    "other/gemini-example",
    "--reviewer",
    reviewer,
    "--catalog",
    catalog,
    ...extra,
  ]
}

function brief(mode: string, ...extra: string[]) {
  const run = runners.get(mode)
  if (!run) fail(`Missing runner for ${mode}`)
  return run(briefArgs(mode, ...extra))
}

const origCwd = process.cwd()
const pack = resolve("bin/jstack.mjs")
const installScript = resolve("scripts/install.mjs")

// oxlint-disable-next-line executor/no-try-catch-or-throw -- restore cwd and remove synthetic repositories on assertion failure
try {
  mkdirSync(repo)
  writeFileSync(catalog, JSON.stringify({ providers }))
  invoke("git", "init", "-q", "-b", "main")
  const commit = () =>
    invoke(
      "git",
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "demo",
      "--allow-empty",
    )
  commit()
  for (const path of ["one file", "two"]) writeFileSync(join(repo, path), "change\n")
  invoke("git", "add", "-A")
  commit()
  invoke(
    process.execPath,
    pack,
    "gate",
    "proof",
    "init",
    "--visibility",
    "public",
    "--level",
    "L1",
    "--task",
    "demo",
  )
  invoke(
    process.execPath,
    pack,
    "gate",
    "proof",
    "run",
    "--level",
    "L1",
    "--label",
    "demo",
    "--",
    process.execPath,
    "-e",
    'require("node:test")("fixture",()=>require("node:assert").equal(require("node:fs").readFileSync("two","utf8"),"change\\n"))',
  )
  for (const mode of ["sol-loop", "council"]) {
    invoke(process.execPath, installScript, "--home", join(tmp, mode), "--client", "antigravity")
    const installed = join(tmp, mode, ".local/share/jstack/rendered/plugin/bin/jstack.mjs")
    runners.set(mode, (args, input) =>
      spawnSync(process.execPath, [installed, "ship", "review", ...args], {
        cwd: repo,
        encoding: "utf8",
        input,
      }),
    )
    const link = join(tmp, mode, "jstack")
    symlinkSync(installed, link)
    const result = spawnSync(link, ["ship", "review", ...briefArgs(mode, "--paths", "one file")], {
      cwd: repo,
      encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr)
    const { task, target, metadata } = decode(result.stdout)
    assert.equal(metadata.files, 1)
    assert.equal(target.options[mode === "sol-loop" ? "reasoningEffort" : "effort"], "high")
    if (mode === "sol-loop") assert.equal(target.options.serviceTier, "default")
    if (mode === "council") assert.equal(target.options.fastMode, false)
    const rules = mode === "council" ? ["6/10", "7/10"] : ["VERDICT:", "S1"]
    const bar = realpathSync(resolve(dirname(installed), "../skills/project-goals/references/test-bar.md"))
    for (const word of [...rules, "Test bar: " + bar + ".", "Scratch:", "Out of scope: UI", "-- 'one file'"])
      assert(task.includes(word), word)
    process.chdir(repo)
    assert.equal(decode(brief(mode, "--paths", "one file").stdout).metadata.hit, true)
  }
  const full = decode(brief("sol-loop").stdout)
  assert.equal(full.metadata.hit, false)
  assert.equal(full.metadata.files, 2)
  const pair = (reviewer: string, author: string) =>
    brief("sol-loop", "--reviewer", reviewer, "--author", author)
  const deepseek = "opencode/vendor/deepseek-v4-1-flash"
  const ok = pair(deepseek, "agent/claude-example")
  assert.equal(ok.status, 0, ok.stderr)
  const picked = decode(ok.stdout).target
  assert.deepEqual(
    [picked.providerInstanceId, picked.model, picked.options.variant],
    ["opencode", "vendor/deepseek-v4-1-flash", "high"],
  )
  assert.equal(pair("agent/claude-example", deepseek).status, 0)
  for (const id of [
    "opencode/z-ai-glm-5",
    "opencode/vendor/kimi-k2",
    "opencode/moonshot-v1",
    "opencode/vendor/Qwen3-coder",
    "opencode/vendor/llama-4",
    "opencode/mistral-large",
  ])
    assert.equal(pair(id, "agent/claude-example").status, 0, id)
  const rejects: [string, string][] = [
    [deepseek, "opencode/deepseek-v4-pro"],
    ["opencode/z-ai-glm-5", "opencode/zai-org-glm-5"],
    ["opencode/vendor/kimi-k2", "opencode/moonshot-v1"],
    ["opencode/moonshot-v1", "opencode/vendor/kimi-k2"],
    ["opencode/vendor/unknown-model", "agent/claude-example"],
  ]
  for (const [r, a] of rejects) {
    const bad = pair(r, a)
    assert.notEqual(bad.status, 0, r + " vs " + a)
    assert.match(bad.stderr, /different, known model family/)
  }
  assert.match(
    pair("opencode/vendor/glm-bare", "agent/claude-example").stderr,
    /does not offer high reasoning/,
  )
  // Configurable --effort / --variant levels and unsupported-tier rejection.
  for (const flag of ["--effort", "--variant"]) {
    const xh = brief("sol-loop", flag, "xhigh")
    assert.equal(xh.status, 0, xh.stderr)
    const xhTarget = decode(xh.stdout).target
    assert.equal(xhTarget.options.reasoningEffort, "xhigh")
    assert.equal(xhTarget.options.serviceTier, "default")
  }
  const unsupported = brief("council", "--effort", "xhigh")
  assert.notEqual(unsupported.status, 0)
  assert.match(unsupported.stderr, /does not offer xhigh reasoning \(supported: low, medium, high\)/)
  const conflict = brief("sol-loop", "--effort", "high", "--variant", "xhigh")
  assert.notEqual(conflict.status, 0)
  assert.match(conflict.stderr, /conflicting/)
  assert.notEqual(brief("sol-loop", "--effort", "").status, 0)
  assert.match(pair("opencode/missing", "agent/claude-example").stderr, /unavailable/)
  const stray = join(repo, ".proof/unrelated")
  writeFileSync(stray, "new work")
  assert.match(brief("sol-loop").stderr, /Uncommitted/)
  rmSync(stray)
  commit()
  assert.match(brief("sol-loop").stderr, /Stale proof/)
  const pending = [
    ".tmp-123-pending.log",
    ".write-Xy12_3/new",
    "logs/.write-AbC-12/new",
    ".pack.lock.claim-A1B2C3/1234-abcd",
  ].map((path) => join(repo, ".proof", path))
  for (const path of pending) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, "running")
  }
  const pendingProof = brief("sol-loop", "--allow-pending-proof", "--base", "HEAD~2")
  for (const path of pending) rmSync(path)
  assert.equal(pendingProof.status, 0, pendingProof.stderr)
  const pendingOut = decode(pendingProof.stdout)
  for (const word of ["Proof:", "pack.json", "running in parallel", "jstack gate proof verify before merge"])
    assert(pendingOut.task.includes(word), word)
  assert.equal(pendingOut.metadata.files, 2)
  for (const path of [stray, join(repo, ".proof/logs/.write-AbC-12/unrelated")]) {
    writeFileSync(path, "new work")
    assert.match(brief("sol-loop", "--allow-pending-proof", "--base", "HEAD~2").stderr, /Uncommitted/)
    rmSync(path)
  }
  const fakeLedger = join(tmp, "ledger.md")
  writeFileSync(fakeLedger, "## Review ledger\n")
  assert.match(
    brief(
      "sol-loop",
      "--allow-pending-proof",
      "--base",
      "HEAD~2",
      "--previous",
      "HEAD~1",
      "--ledger",
      fakeLedger,
    ).stderr,
    /Round 1/,
  )

  // --parse-review: validate reviewer output against the diff and emit a checkable ledger.
  mkdirSync(join(repo, "src"))
  writeFileSync(join(repo, "src/gone.py"), Array.from({ length: 30 }, (_, i) => `old ${i + 1}\n`).join(""))
  invoke("git", "add", "src")
  commit()
  invoke("git", "branch", "-f", "fixture-base", "HEAD")
  rmSync(join(repo, "src/gone.py"))
  writeFileSync(join(repo, "src/app.py"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`).join(""))
  writeFileSync(join(repo, "src/other.py"), "x\n")
  invoke("git", "add", "-A", "src")
  commit()
  const script = join(tmp, "sol-loop", ".local/share/jstack/rendered/plugin/bin/jstack.mjs")
  const solRun = runners.get("sol-loop")!
  const parseSubprocess = (entry: string[], text: string, ...extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        ...entry,
        "--parse-review",
        "--review-file",
        "-",
        "--base",
        "fixture-base",
        "--reviewer",
        "opus",
        "--round",
        "1",
        ...extra,
      ],
      { cwd: repo, encoding: "utf8", input: text },
    )
  const parse = (text: string, ...extra: string[]) =>
    solRun(
      [
        "--parse-review",
        "--review-file",
        "-",
        "--base",
        "fixture-base",
        "--reviewer",
        "opus",
        "--round",
        "1",
        ...extra,
      ],
      text,
    )
  const bodyCheck = (ledger: string) =>
    spawnSync(process.execPath, [pack, "ship", "pr-body", "-"], {
      encoding: "utf8",
      input:
        "## Summary\n\nFix.\n\n```\nx\n```\n\n## Evidence\n\n**Before:** a\n\n**After:** b\n\n" +
        "## Merge Danger\n\n**Door:** two-way\n\n**Blast Radius:** none\n\n" +
        ledger,
    })
  // Real subprocess CLI smoke for --parse-review stdin/stdout.
  const approval = "All good.\nVERDICT: APPROVE\n"
  const clean = parseSubprocess([script, "ship", "review"], approval)
  for (const ext of ["mts", "mjs"]) {
    const entry = [join(origCwd, "bin/jstack." + ext), "ship", "review"]
    const valid = parseSubprocess(entry, approval)
    assert.equal(valid.status, 0, valid.stderr)
    assert.equal(valid.stdout, clean.stdout)
    const invalid = spawnSync(process.execPath, [...entry, "--parse-review"], { cwd: repo, encoding: "utf8" })
    assert.equal(invalid.status, 1)
    assert.match(invalid.stderr, /^Provide --review-file .*\n$/)
  }
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /^## Review ledger\n\nNo findings\.\n$/)
  assert.equal(bodyCheck(clean.stdout).status, 0, bodyCheck(clean.stdout).stdout)
  const found = parseSubprocess(
    [script, "ship", "review"],
    "S1 [should] src/app.py:12, claim a | b, fix, repro: pytest -k x -> fail\nVERDICT: CHANGES\n",
    "--decision",
    "S1=Accepted:fixed a | b in abc1234",
  )
  assert.equal(found.status, 0, found.stderr)
  assert.match(found.stdout, /\| S1 \| opus \| 1 \| should \| Accepted \| fixed a \/ b in abc1234 \|/)
  const checked = bodyCheck(found.stdout)
  assert.equal(checked.status, 0, checked.stdout + checked.stderr)
  const linked = parse(
    `S1 [blocker] [app.py:12](${repo}/src/app.py:12), claim, repro: pytest -k s1\n` +
      `F2 [major] [other.py:1](file://${repo}/src/other.py#L1), claim, static-proof: src/other.py:1\n` +
      "R3-1 [should] `app.py:20-22` claim (unique basename), evidence: exit 1\nVERDICT: CHANGES\n",
    "--format",
    "json",
    "--decision",
    "S1=Accepted:fixed guard",
    "--decision",
    "F2=Declined:out_of_scope: unrelated to this fix",
    "--decision",
    "R3-1=Accepted:patched parser",
  )
  assert.equal(linked.status, 0, linked.stderr)
  const out = decode(linked.stdout)
  assert.deepEqual(
    out.findings.map((f) => [f.id, f.file, f.line, f.decision]),
    [
      ["S1", "src/app.py", 12, "Accepted"],
      ["F2", "src/other.py", 1, "Declined"],
      ["R3-1", "src/app.py", 20, "Accepted"],
    ],
  )
  assert.equal(bodyCheck(out.markdown).status, 0, bodyCheck(out.markdown).stdout)
  assert.equal(
    parse(
      "S1 [should] src/app.py:4, near the hunk, repro: pytest\nVERDICT: CHANGES\n",
      "--decision",
      "S1=Accepted:fixed",
    ).status,
    0,
  )
  const refuse = (text: string, pattern: RegExp, ...extra: string[]) => {
    const r = parse(text, ...extra)
    assert.equal(r.status, 1, text)
    assert.match(r.stderr, pattern, text)
  }
  refuse("S1 [should] src/app.py:12, claim, repro: pytest\n", /Missing a final VERDICT/)
  refuse("VERDICT: APPROVE\nVERDICT: CHANGES\n", /Conflicting/)
  refuse("S1 [nit] src/app.py:12, style, repro: x\nVERDICT: CHANGES\n", /\[nit\] findings are not allowed/)
  refuse("S1 [minor] src/app.py:12, style, repro: x\nVERDICT: CHANGES\n", /\[minor\]/)
  for (const badEvidence of [
    "repro: none",
    "repro none",
    "repro:",
    "evidence:",
    "repro: TBD",
    'repro: "none"',
    "repro: `TBD`",
    'repro: ""',
    "evidence: n/a",
    'evidence: "n/a"',
    "repro: n/a.",
    "repro: <cmd/output>.",
    "evidence: N/A, fix: guard",
    "repro: None, see src/app.py:10",
    "repro: not run",
    "repro: **not run**",
    "repro: **none**",
    "repro: —",
    "repro: | static-proof: <file:line>",
    "repro: <cmd/output>",
    "evidence: repro: none",
    "repro: , fix: wire guard",
    "repro: command not run",
    "evidence: no run",
    "repro: not applicable",
    "repro: looks wrong",
    "repro: error",
    "repro: file.ts",
    "repro: just a guess",
    "repro: pytest was never run",
    "repro: pytest skipped",
    "repro: pytest pending",
    "repro: did not run pytest",
  ]) {
    refuse(
      `S1 [should] src/app.py:12, claim, ${badEvidence}\nVERDICT: CHANGES\n`,
      /repro: none is not allowed/,
      "--decision",
      "S1=Accepted:x",
    )
  }
  for (const okEvidence of [
    "repro: python3 src/app.py -> None (missing key)",
    "repro: pytest -> 1 failed, 2 skipped",
    "static-proof: `src/app.py:10`",
    "static-proof: `src/app.py:10`.",
  ]) {
    const okRes = parse(
      `S1 [should] src/app.py:12, claim, ${okEvidence}\nVERDICT: CHANGES\n`,
      "--decision",
      "S1=Accepted:fixed",
    )
    assert.equal(okRes.status, 0, `${okEvidence}: ${okRes.stderr}`)
  }
  refuse(
    "S1 [should] src/app.py:12, claim, static-proof: <file:line>\nVERDICT: CHANGES\n",
    /missing concrete evidence/,
    "--decision",
    "S1=Accepted:x",
  )
  refuse(
    "S1 [should] src/app.py:12, claim, static-proof: <file:line>.\nVERDICT: CHANGES\n",
    /missing concrete evidence/,
    "--decision",
    "S1=Accepted:x",
  )
  refuse(
    "S1 [should] src/app.py:12, no evidence was provided\nVERDICT: CHANGES\n",
    /missing concrete evidence/,
    "--decision",
    "S1=Accepted:x",
  )
  refuse(
    "S1 [should] src/app.py:12, claim without evidence\nVERDICT: CHANGES\n",
    /missing concrete evidence/,
    "--decision",
    "S1=Accepted:x",
  )
  refuse(
    "S1 [should] src/app.py:12, claim, static-proof: none\nVERDICT: CHANGES\n",
    /missing concrete evidence/,
    "--decision",
    "S1=Accepted:x",
  )
  refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n", /missing explicit decision/)
  refuse(
    "S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n",
    /needs a reason/,
    "--decision",
    "S1=Accepted",
  )
  // A wrong directory or an out-of-repo path that shares a changed file's name is not that file.
  refuse("S1 [should] wrong/dir/app.py:10, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/)
  refuse("S1 [should] /etc/app.py:10, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/)
  refuse("D1 [should] src/gone.py:50, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/)
  refuse("S1 [should] README.md:1, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/)
  refuse("S1 [should] src/app.py:99, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/)
  refuse("S1 [should] src/app.py:0, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/)
  refuse(
    "S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: APPROVE\n",
    /APPROVE cannot carry findings/,
  )
  refuse("VERDICT: CHANGES\n", /needs at least one finding/)
  refuse(
    "S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n",
    /unknown finding/,
    "--decision",
    "S9=Declined:x",
  )
  refuse(
    "S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n",
    /needs a reason/,
    "--decision",
    "S1=Declined",
  )
  // A deleted file is grounded in its old lines, not the first few.
  assert.equal(
    parse(
      "D1 [should] src/gone.py:25, claim, repro: pytest\nVERDICT: CHANGES\n",
      "--decision",
      "D1=Accepted:fixed",
    ).status,
    0,
  )
  // Quoted examples in code fences are not verdicts or findings.
  const fenced = parse(
    "Format:\n```\nS9 [nit] src/app.py:12, style\nVERDICT: CHANGES\n```\n~~~\nVERDICT: CHANGES\n~~~\nVERDICT: APPROVE\n",
  )
  assert.equal(fenced.status, 0, fenced.stderr)
  assert.match(fenced.stdout, /No findings\./)
  console.log(
    "ok: isolated installs, review contracts, multi-family reviewers, scoped cache, untracked files, stale proof and review ledger parsing",
  )
} finally {
  process.chdir(origCwd)
  rmSync(tmp, { recursive: true, force: true })
}
