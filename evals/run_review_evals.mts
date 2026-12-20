// Run both review contracts from clean, dependency-free copies of the installed skills.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "review-eval-"));
const repo = join(tmp, "repo");
const invoke = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, { cwd: repo, encoding: "utf8" });
const catalog = join(tmp, "catalog.json");
const authors: [string, string, string, string[], { id: string; values: unknown[] }[]][] = [
  ["codex", "gpt-example", "reasoningEffort", ["low", "medium", "high", "xhigh"], [{ id: "serviceTier", values: ["default", "priority"] }]],
  ["agent", "claude-example", "effort", ["low", "medium", "high"], [{ id: "fastMode", values: [false, true] }]],
  ["other", "gemini-example", "thought_level", ["low", "medium", "high", "xhigh"], []],
];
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
};
const providers = [
  ...authors.map(([providerInstanceId, id, key, values, extra]) => ({
    providerInstanceId,
    models: [{ id, options: [{ id: key, values }, ...extra] }],
  })),
  opencode,
];

function brief(mode: string, ...extra: string[]) {
  const home = join(tmp, mode);
  const script = join(home, ".codex/skills/prove/scripts/review-context/review-brief.ts");
  const reviewer = mode === "sol-loop" ? "codex/gpt-example" : "agent/claude-example";
  return spawnSync(
    process.execPath,
    [
      script,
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
    ],
    { cwd: repo, encoding: "utf8" },
  );
}

try {
  mkdirSync(repo);
  writeFileSync(catalog, JSON.stringify({ providers }));
  invoke("git", "init", "-q", "-b", "main");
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
    );
  commit();
  for (const path of ["one file", "two"]) writeFileSync(join(repo, path), "change\n");
  invoke("git", "add", "-A");
  commit();
  const pack = resolve("skills/prove/scripts/proof-pack.py");
  invoke("python3", pack, "init", "--level", "L1", "--task", "demo");
  invoke(
    "python3",
    pack,
    "run",
    "--level",
    "L1",
    "--label",
    "demo",
    "--",
    "git",
    "status",
    "--short",
  );
  for (const mode of ["sol-loop", "council"]) {
    invoke(
      "python3",
      resolve("scripts/install.py"),
      "--home",
      join(tmp, mode),
      "--mode",
      "copy",
      "--only",
      mode,
      "--client",
      "codex",
    );
    const result = brief(mode, "--paths", "one file");
    assert.equal(result.status, 0, result.stderr);
    const { task, target, metadata } = JSON.parse(result.stdout);
    assert.equal(metadata.files, 1);
    assert.equal(target.options[mode === "sol-loop" ? "reasoningEffort" : "effort"], "high");
    if (mode === "sol-loop") assert.equal(target.options.serviceTier, "default");
    if (mode === "council") assert.equal(target.options.fastMode, false);
    const rules = mode === "council" ? ["6/10", "7/10"] : ["VERDICT:", "S1"];
    for (const word of [...rules, "test-bar.md", "Scratch:", "Out of scope: UI", "-- 'one file'"])
      assert(task.includes(word), word);
    assert.equal(JSON.parse(brief(mode, "--paths", "one file").stdout).metadata.hit, true);
  }
  const full = JSON.parse(brief("sol-loop").stdout);
  assert.equal(full.metadata.hit, false);
  assert.equal(full.metadata.files, 2);
  const pair = (reviewer: string, author: string) =>
    brief("sol-loop", "--reviewer", reviewer, "--author", author);
  const deepseek = "opencode/vendor/deepseek-v4-1-flash";
  const ok = pair(deepseek, "agent/claude-example");
  assert.equal(ok.status, 0, ok.stderr);
  const picked = JSON.parse(ok.stdout).target;
  assert.deepEqual(
    [picked.providerInstanceId, picked.model, picked.options.variant],
    ["opencode", "vendor/deepseek-v4-1-flash", "high"],
  );
  assert.equal(pair("agent/claude-example", deepseek).status, 0);
  for (const id of [
    "opencode/z-ai-glm-5",
    "opencode/vendor/kimi-k2",
    "opencode/moonshot-v1",
    "opencode/vendor/Qwen3-coder",
    "opencode/vendor/llama-4",
    "opencode/mistral-large",
  ])
    assert.equal(pair(id, "agent/claude-example").status, 0, id);
  const rejects: [string, string][] = [
    [deepseek, "opencode/deepseek-v4-pro"],
    ["opencode/z-ai-glm-5", "opencode/zai-org-glm-5"],
    ["opencode/vendor/kimi-k2", "opencode/moonshot-v1"],
    ["opencode/moonshot-v1", "opencode/vendor/kimi-k2"],
    ["opencode/vendor/unknown-model", "agent/claude-example"],
  ];
  for (const [r, a] of rejects) {
    const bad = pair(r, a);
    assert.notEqual(bad.status, 0, r + " vs " + a);
    assert.match(bad.stderr, /different, known model family/);
  }
  assert.match(
    pair("opencode/vendor/glm-bare", "agent/claude-example").stderr,
    /does not offer high reasoning/,
  );
  // Configurable --effort / --variant levels and unsupported-tier rejection.
  for (const flag of ["--effort", "--variant"]) {
    const xh = brief("sol-loop", flag, "xhigh");
    assert.equal(xh.status, 0, xh.stderr);
    const xhTarget = JSON.parse(xh.stdout).target;
    assert.equal(xhTarget.options.reasoningEffort, "xhigh");
    assert.equal(xhTarget.options.serviceTier, "default");
  }
  const unsupported = brief("council", "--effort", "xhigh");
  assert.notEqual(unsupported.status, 0);
  assert.match(unsupported.stderr, /does not offer xhigh reasoning \(supported: low, medium, high\)/);
  const conflict = brief("sol-loop", "--effort", "high", "--variant", "xhigh");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /conflicting/);
  assert.notEqual(brief("sol-loop", "--effort", "").status, 0);
  assert.match(pair("opencode/missing", "agent/claude-example").stderr, /unavailable/);
  const stray = join(repo, ".proof/unrelated");
  writeFileSync(stray, "new work");
  assert.match(brief("sol-loop").stderr, /Uncommitted/);
  rmSync(stray);
  commit();
  assert.match(brief("sol-loop").stderr, /Stale proof/);
  const pendingTmp = join(repo, ".proof/.tmp-123-pending.log");
  writeFileSync(pendingTmp, "running");
  const pendingProof = brief("sol-loop", "--allow-pending-proof", "--base", "HEAD~2");
  rmSync(pendingTmp);
  assert.equal(pendingProof.status, 0, pendingProof.stderr);
  const pendingOut = JSON.parse(pendingProof.stdout);
  for (const word of ["Proof:", "pack.json", "running in parallel", "proof-pack.py verify before merge"])
    assert(pendingOut.task.includes(word), word);
  assert.equal(pendingOut.metadata.files, 2);
  writeFileSync(stray, "new work");
  assert.match(brief("sol-loop", "--allow-pending-proof", "--base", "HEAD~2").stderr, /Uncommitted/);
  rmSync(stray);
  const fakeLedger = join(tmp, "ledger.md");
  writeFileSync(fakeLedger, "## Review ledger\n");
  assert.match(
    brief("sol-loop", "--allow-pending-proof", "--base", "HEAD~2", "--previous", "HEAD~1", "--ledger", fakeLedger).stderr,
    /Round 1/,
  );

  // --parse-review: validate reviewer output against the diff and emit a checkable ledger.
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, "src/gone.py"), Array.from({ length: 30 }, (_, i) => `old ${i + 1}\n`).join(""));
  invoke("git", "add", "src");
  commit();
  invoke("git", "branch", "-f", "fixture-base", "HEAD");
  rmSync(join(repo, "src/gone.py"));
  writeFileSync(join(repo, "src/app.py"), Array.from({ length: 40 }, (_, i) => `line ${i + 1}\n`).join(""));
  writeFileSync(join(repo, "src/other.py"), "x\n");
  invoke("git", "add", "-A", "src");
  commit();
  const script = join(tmp, "sol-loop", ".codex/skills/prove/scripts/review-context/review-brief.ts");
  const parse = (text: string, ...extra: string[]) =>
    spawnSync(
      process.execPath,
      [script, "--parse-review", "--review-file", "-", "--base", "fixture-base", "--reviewer", "opus", "--round", "1", ...extra],
      { cwd: repo, encoding: "utf8", input: text },
    );
  const bodyCheck = (ledger: string) =>
    spawnSync("python3", [resolve("skills/pr/scripts/check-pr-body.py"), "-"], {
      encoding: "utf8",
      input:
        "## Summary\n\nFix.\n\n```\nx\n```\n\n## Evidence\n\n**Before:** a\n\n**After:** b\n\n" +
        "## Merge Danger\n\n**Door:** two-way\n\n**Blast Radius:** none\n\n" +
        ledger,
    });
  const clean = parse("All good.\nVERDICT: APPROVE\n");
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /^## Review ledger\n\nNo findings\.\n$/);
  assert.equal(bodyCheck(clean.stdout).status, 0, bodyCheck(clean.stdout).stdout);
  const found = parse(
    "S1 [should] src/app.py:12, claim a | b, fix, repro: pytest -k x -> fail\nVERDICT: CHANGES\n",
    "--decision",
    "S1=Accepted:fixed a | b in abc1234",
  );
  assert.equal(found.status, 0, found.stderr);
  assert.match(found.stdout, /\| S1 \| opus \| 1 \| should \| Accepted \| fixed a \/ b in abc1234 \|/);
  const checked = bodyCheck(found.stdout);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  const linked = parse(
    `S1 [blocker] [app.py:12](${repo}/src/app.py:12), claim, repro: pytest -k s1\n` +
      `F2 [major] [other.py:1](file://${repo}/src/other.py#L1), claim, static-proof: src/other.py:1\n` +
      "R3-1 [should] `app.py:20-22` claim (unique basename), evidence: exit 1\nVERDICT: CHANGES\n",
    "--format",
    "json",
    "--decision",
    "S1=Accepted:fixed guard",
    "--decision",
    "F2=Declined:out of scope",
    "--decision",
    "R3-1=Accepted:patched parser",
  );
  assert.equal(linked.status, 0, linked.stderr);
  const out = JSON.parse(linked.stdout);
  assert.deepEqual(
    out.findings.map((f: any) => [f.id, f.file, f.line, f.decision]),
    [["S1", "src/app.py", 12, "Accepted"], ["F2", "src/other.py", 1, "Declined"], ["R3-1", "src/app.py", 20, "Accepted"]],
  );
  assert.equal(bodyCheck(out.markdown).status, 0, bodyCheck(out.markdown).stdout);
  assert.equal(
    parse("S1 [should] src/app.py:4, near the hunk, repro: pytest\nVERDICT: CHANGES\n", "--decision", "S1=Accepted:fixed").status,
    0,
  );
  const parseAsync = (text: string, ...extra: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        [script, "--parse-review", "--review-file", "-", "--base", "fixture-base", "--reviewer", "opus", "--round", "1", ...extra],
        { cwd: repo },
      );
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
      child.stdin.end(text);
    });
  const refuse = async (text: string, pattern: RegExp, ...extra: string[]) => {
    const r = await parseAsync(text, ...extra);
    assert.equal(r.status, 1, text);
    assert.match(r.stderr, pattern, text);
  };
  await Promise.all([
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\n", /Missing a final VERDICT/),
    refuse("VERDICT: APPROVE\nVERDICT: CHANGES\n", /Conflicting/),
    refuse("S1 [nit] src/app.py:12, style, repro: x\nVERDICT: CHANGES\n", /\[nit\] findings are not allowed/),
    refuse("S1 [minor] src/app.py:12, style, repro: x\nVERDICT: CHANGES\n", /\[minor\]/),
    refuse("S1 [should] src/app.py:12, claim, repro: none\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro none\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, missing guard, repro:\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, missing guard, evidence:\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: TBD\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse('S1 [should] src/app.py:12, claim, repro: "none"\nVERDICT: CHANGES\n', /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: `TBD`\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse('S1 [should] src/app.py:12, claim, repro: ""\nVERDICT: CHANGES\n', /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, evidence: n/a\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse('S1 [should] src/app.py:12, claim, evidence: "n/a"\nVERDICT: CHANGES\n', /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: not run\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: **not run**\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: **none**\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: —\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: | static-proof: <file:line>\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: <cmd/output>\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, evidence: repro: none\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: , fix: wire guard\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: command not run\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, evidence: no run\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: not applicable\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: looks wrong\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: just a guess\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest was never run\nVERDICT: CHANGES\n", /repro: none is not allowed/, "--decision", "S1=Accepted:x"),
    parseAsync("S1 [should] src/app.py:12, claim, repro: python3 src/app.py -> None (missing key)\nVERDICT: CHANGES\n", "--decision", "S1=Accepted:fixed").then((r) => assert.equal(r.status, 0, r.stderr)),
    refuse("S1 [should] src/app.py:12, claim, static-proof: <file:line>\nVERDICT: CHANGES\n", /missing concrete evidence/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, no evidence was provided\nVERDICT: CHANGES\n", /missing concrete evidence/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim without evidence\nVERDICT: CHANGES\n", /missing concrete evidence/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, static-proof: none\nVERDICT: CHANGES\n", /missing concrete evidence/, "--decision", "S1=Accepted:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n", /missing explicit decision/),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n", /needs a reason/, "--decision", "S1=Accepted"),
    // A wrong directory or an out-of-repo path that shares a changed file's name is not that file.
    refuse("S1 [should] wrong/dir/app.py:10, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/),
    refuse("S1 [should] /etc/app.py:10, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/),
    refuse("D1 [should] src/gone.py:50, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/),
    refuse("S1 [should] README.md:1, claim, repro: pytest\nVERDICT: CHANGES\n", /not a changed file/),
    refuse("S1 [should] src/app.py:99, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/),
    refuse("S1 [should] src/app.py:0, claim, repro: pytest\nVERDICT: CHANGES\n", /not within/),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: APPROVE\n", /APPROVE cannot carry findings/),
    refuse("VERDICT: CHANGES\n", /needs at least one finding/),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n", /unknown finding/, "--decision", "S9=Declined:x"),
    refuse("S1 [should] src/app.py:12, claim, repro: pytest\nVERDICT: CHANGES\n", /needs a reason/, "--decision", "S1=Declined"),
    parseAsync("S1 [should] app.py:10, bare name, static-proof: `src/app.py:10`\nVERDICT: CHANGES\n", "--decision", "S1=Accepted:fixed").then((r) => assert.equal(r.status, 0, r.stderr)),
    // A deleted file is grounded in its old lines, not the first few.
    parseAsync("D1 [should] src/gone.py:25, claim, repro: pytest\nVERDICT: CHANGES\n", "--decision", "D1=Accepted:fixed").then((r) => assert.equal(r.status, 0)),
    // Quoted examples in code fences are not verdicts or findings.
    parseAsync("Format:\n```\nS9 [nit] src/app.py:12, style\nVERDICT: CHANGES\n```\n~~~\nVERDICT: CHANGES\n~~~\nVERDICT: APPROVE\n").then((r) => {
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No findings\./);
    }),
  ]);
  console.log(
    "ok: isolated installs, review contracts, multi-family reviewers, scoped cache, untracked files, stale proof and review ledger parsing",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
