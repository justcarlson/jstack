import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  realpathSync,
  statSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trimEnd();
const commit = (ref: string) => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}");
type Model = { id: string; options?: { id: string; values: unknown[] }[] };
type Catalog = { providers: { providerInstanceId: string; models: Model[] }[] };

// Model families by name. Matches at the start of an ID or after a vendor prefix such as `vendor/` or `z-ai-`.
const FAMILIES = ["gpt", "claude", "gemini", "deepseek", "glm", "kimi", "qwen", "llama", "mistral"];
const ALIASES: Record<string, string> = { moonshot: "kimi" };
const FAMILY = new RegExp("(?:^|[/_.-])(" + [...FAMILIES, ...Object.keys(ALIASES)].join("|") + ")(?=-|\\d|$)", "i");

function family(id: string) {
  const name = FAMILY.exec(id)?.[1]?.toLowerCase();
  return name && (ALIASES[name] ?? name);
}

function target(catalog: Catalog, spec: string, lead: string) {
  // Split on the first slash only: model IDs may contain slashes (`opencode/vendor/model`).
  const resolve = (s: string) => {
    const cut = s.indexOf("/");
    const p = s.slice(0, cut),
      id = s.slice(cut + 1);
    const found =
      cut > 0
        ? catalog.providers
            .find((x) => x.providerInstanceId === p)
            ?.models.find((x) => x.id === id)
        : undefined;
    if (!found) throw Error("Requested model unavailable. Refresh the catalog.");
    return { found, provider: p };
  };
  const reviewer = resolve(spec),
    author = resolve(lead);
  const [rf, af] = [family(reviewer.found.id), family(author.found.id)];
  if (!rf || !af || rf === af)
    throw Error("Independent review requires a different, known model family.");
  const effort = (reviewer.found.options ?? []).find(
    (x) =>
      ["effort", "reasoningEffort", "thought_level", "variant"].includes(x.id) &&
      x.values.includes("high"),
  );
  if (!effort) throw Error("Model does not offer high reasoning.");
  const standard = (reviewer.found.options ?? []).some(
    (x) => x.id === "serviceTier" && x.values.includes("default"),
  );
  return {
    providerInstanceId: reviewer.provider,
    model: reviewer.found.id,
    options: { [effort.id]: "high", ...(standard ? { serviceTier: "default" } : {}) },
  };
}

// Only immutable commit metadata goes in the cache. No file bodies, user prompts or verdicts.
function summary(base: string, head: string, paths: string[]) {
  const root = git("rev-parse", "--absolute-git-dir");
  const dir = join(root, "jstack-review-v2"),
    file = join(dir, digest(JSON.stringify([base, head, ...paths])));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (existsSync(file)) {
    const row = readFileSync(file, "utf8");
    if (/^\d{1,12}(,\d{1,12}){3}$/.test(row)) {
      const [files, added, removed, binary] = row.split(",").map(Number);
      return { files, added, removed, binary, hit: true };
    }
  }
  const lines = git(
    "--literal-pathspecs",
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-renames",
    "--numstat",
    "-z",
    base,
    head,
    "--",
    ...paths,
  );
  const stats = { files: 0, added: 0, removed: 0, binary: 0 };
  for (const row of lines.split("\0")) {
    if (!row) continue;
    const [plus, minus] = row.split("\t", 2);
    stats.files++;
    if (plus === "-") stats.binary++;
    else {
      stats.added += Number(plus);
      stats.removed += Number(minus);
    }
  }
  const tmp = mkdtempSync(join(dir, "write-"));
  try {
    writeFileSync(join(tmp, "value"), Object.values(stats).join(","), { mode: 0o600 });
    renameSync(join(tmp, "value"), file);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { ...stats, hit: false };
}

const outside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
};

function clean(root: string, proof: string, head: string) {
  if (basename(proof) !== "pack.json") throw Error("Expected a proof pack.json.");
  const pack = JSON.parse(readFileSync(proof, "utf8"));
  if (pack.head_sha !== head) throw Error("Stale proof packet.");
  const dir = dirname(proof);
  const verifier = fileURLToPath(new URL("../proof-pack.py", import.meta.url));
  execFileSync("python3", [verifier, "verify", "--dir", dir], { stdio: "pipe" });
  const allowed = new Set<string>();
  if (dir !== root && !outside(root, dir)) {
    allowed.add(proof);
    for (const entry of [...pack.steps, ...pack.artifacts]) {
      const file = resolve(dirname(dir), entry.log ?? entry.path);
      if (!outside(dir, file) && existsSync(file) && realpathSync(file) === file) allowed.add(file);
    }
  }
  for (const row of git(
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ).split("\0")) {
    if (row && !(row.startsWith("?? ") && allowed.has(resolve(root, row.slice(3)))))
      throw Error("Uncommitted work. Use the manual brief with untracked paths.");
  }
}

function rules(mode: string) {
  const bar = fileURLToPath(new URL("../../references/test-bar.md", import.meta.url));
  return [
    "Read-only. No delegation or publishing. Repros only in Scratch.",
    "Check intent, callers and proof. Only verified [blocker]/[should] bugs here. No nits or post-approval notes.",
    "Missing, stale or mocked proof blocks approval. Test bar: " + bar + ".",
    mode === "council"
      ? "Score /10. Blockers cap scores: missing direct proof 6/10, failed test bar 7/10. Apply the lower cap. Include file:line and repro."
      : "VERDICT: APPROVE or CHANGES. Test bar failure: [should], [blocker] if used as proof. Stable IDs: S1 [severity] file:line, claim, fix, repro or none.",
  ];
}

function main() {
  const { values: v } = parseArgs({
    options: {
      mode: { type: "string" },
      base: { type: "string" },
      previous: { type: "string" },
      ledger: { type: "string" },
      intent: { type: "string" },
      proof: { type: "string" },
      catalog: { type: "string" },
      reviewer: { type: "string" },
      author: { type: "string" },
      scratch: { type: "string" },
      "out-of-scope": { type: "string" },
      paths: { type: "string", multiple: true },
    },
  });
  if (v.mode !== "council" && v.mode !== "sol-loop")
    throw Error("Choose --mode council or sol-loop.");
  if (
    !v.base ||
    !v.intent?.trim() ||
    !v.catalog ||
    !v.reviewer ||
    !v.author ||
    !v.proof ||
    !v.scratch ||
    !v["out-of-scope"]?.trim()
  )
    throw Error(
      "Provide --base --intent --out-of-scope --scratch --proof --catalog --author --reviewer",
    );
  if (Buffer.byteLength(v.intent) + Buffer.byteLength(v["out-of-scope"]) > 1024)
    throw Error("Keep intent and exclusions within 1024 bytes.");
  const root = git("rev-parse", "--show-toplevel");
  if (root !== process.cwd()) throw Error("Run at the root of the checkout.");
  const scratch = realpathSync(v.scratch);
  if (!outside(root, scratch) || !statSync(scratch).isDirectory())
    throw Error("Use a scratch directory outside this checkout.");
  const paths = [...new Set(v.paths ?? [])].sort();
  for (const p of paths)
    if (!p || isAbsolute(p) || p.split("/").includes("..") || /[\x00-\x1f]/.test(p))
      throw Error("Invalid repository path.");
  const model = target(JSON.parse(readFileSync(v.catalog, "utf8")), v.reviewer, v.author);
  const base = commit(v.base),
    head = commit("HEAD"),
    previous = v.previous ? commit(v.previous) : base;
  if (v.mode === "council" && (v.previous || v.ledger))
    throw Error("Council requires a fresh full review.");
  if (Boolean(v.previous) !== Boolean(v.ledger) || (v.ledger && !statSync(v.ledger).isFile()))
    throw Error("Supply --previous and --ledger together.");
  git("merge-base", "--is-ancestor", base, previous);
  git("merge-base", "--is-ancestor", previous, head);
  const proof = realpathSync(v.proof);
  clean(root, proof, head);
  const scope = summary(previous, head, paths);
  if (!scope.files) throw Error("Review scope contains no changes.");
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const task = [
    ...rules(v.mode),
    "Repo: " + root,
    "Intent: " + v.intent,
    "Out of scope: " + v["out-of-scope"],
    "Base: " + base,
    "Head: " + head,
    "Proof: " + proof,
    "Scratch: " + scratch,
    [
      "Review: git --literal-pathspecs diff --no-ext-diff --no-textconv",
      previous,
      head,
      "--",
      ...paths.map(quote),
    ].join(" "),
    ...(v.ledger
      ? [
          "Check this delta and open findings in " +
            resolve(v.ledger) +
            ". Report resolved or still open with reasons. Read base comparison as needed.",
        ]
      : []),
  ].join("\n");
  console.log(
    JSON.stringify({ target: model, task, metadata: { ...scope, bytes: Buffer.byteLength(task) } }),
  );
}
try {
  main();
} catch (error) {
  console.error(
    error instanceof Error ? error.message.split("\n")[0] : "Review context unavailable",
  );
  process.exitCode = 1;
}
