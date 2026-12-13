// Run both review contracts from clean, dependency-free copies of the installed skills.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "review-eval-"));
const repo = join(tmp, "repo");
const invoke = (cmd: string, ...args: string[]) =>
  execFileSync(cmd, args, { cwd: repo, encoding: "utf8" });
const catalog = join(tmp, "catalog.json");
const authors = [
  ["codex", "gpt-example", "reasoningEffort"],
  ["agent", "claude-example", "effort"],
  ["other", "gemini-example", "thought_level"],
];
const providers = authors.map(([providerInstanceId, id, key]) => ({
  providerInstanceId,
  models: [{ id, options: [{ id: key, values: ["high"] }] }],
}));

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
    const rules = mode === "council" ? ["6/10", "7/10"] : ["VERDICT:", "S1"];
    for (const word of [...rules, "test-bar.md", "Scratch:", "Out of scope: UI", "-- 'one file'"])
      assert(task.includes(word), word);
    assert.equal(JSON.parse(brief(mode, "--paths", "one file").stdout).metadata.hit, true);
  }
  const full = JSON.parse(brief("sol-loop").stdout);
  assert.equal(full.metadata.hit, false);
  assert.equal(full.metadata.files, 2);
  const stray = join(repo, ".proof/unrelated");
  writeFileSync(stray, "new work");
  assert.match(brief("sol-loop").stderr, /Uncommitted/);
  rmSync(stray);
  commit();
  assert.match(brief("sol-loop").stderr, /Stale proof/);
  console.log(
    "ok: isolated installs, review contracts, scoped cache, untracked files and stale proof",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
