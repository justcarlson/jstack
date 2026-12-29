import { declineReason } from "../../../../src/decline.mts"
import { Result } from "effect"
import { attempt, describe, fail, parse, using } from "../../../../src/cli.mts"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  mkdtempSync,
  rmSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const digest = (s: string) => createHash("sha256").update(s).digest("hex")
const git = (...args: string[]) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trimEnd()
const commit = (ref: string) => git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
type Model = { id: string; options?: { id: string; values: unknown[] }[] }
type Catalog = { providers: { providerInstanceId: string; models: Model[] }[] }

// Model families by name. Matches at the start of an ID or after a vendor prefix such as `vendor/` or `z-ai-`.
const FAMILIES = ["gpt", "claude", "gemini", "deepseek", "glm", "kimi", "qwen", "llama", "mistral"]
const ALIASES: Record<string, string> = { moonshot: "kimi" }
const FAMILY = new RegExp(
  "(?:^|[/_.-])(" + [...FAMILIES, ...Object.keys(ALIASES)].join("|") + ")(?=-|\\d|$)",
  "i",
)

function family(id: string) {
  const name = FAMILY.exec(id)?.[1]?.toLowerCase()
  return name && (ALIASES[name] ?? name)
}

const EFFORT_KEYS = ["effort", "reasoningEffort", "thought_level", "variant"]

function target(catalog: Catalog, spec: string, lead: string, level = "high") {
  // Split on the first slash only: model IDs may contain slashes (`opencode/vendor/model`).
  const resolve = (s: string) => {
    const cut = s.indexOf("/")
    const p = s.slice(0, cut),
      id = s.slice(cut + 1)
    const found =
      cut > 0
        ? catalog.providers.find((x) => x.providerInstanceId === p)?.models.find((x) => x.id === id)
        : undefined
    if (!found) fail("Requested model unavailable. Refresh the catalog.")
    return { found, provider: p }
  }
  const reviewer = resolve(spec),
    author = resolve(lead)
  const [rf, af] = [family(reviewer.found.id), family(author.found.id)]
  if (!rf || !af || rf === af) fail("Independent review requires a different, known model family.")
  const opts = reviewer.found.options ?? []
  const effortOpts = opts.filter((x) => EFFORT_KEYS.includes(x.id))
  const effort = effortOpts.find((x) => x.values.includes(level))
  if (!effort) {
    const supported = effortOpts.flatMap((x) => x.values).map(String)
    fail(
      supported.length
        ? `Model does not offer ${level} reasoning (supported: ${supported.join(", ")}).`
        : `Model does not offer ${level} reasoning.`,
    )
  }
  const standard = opts.some((x) => x.id === "serviceTier" && x.values.includes("default"))
  const noFast = opts.some((x) => x.id === "fastMode" && x.values.includes(false))
  return {
    providerInstanceId: reviewer.provider,
    model: reviewer.found.id,
    options: {
      [effort.id]: level,
      ...(standard ? { serviceTier: "default" } : {}),
      ...(noFast ? { fastMode: false } : {}),
    },
  }
}

// Only immutable commit metadata goes in the cache. No file bodies, user prompts or verdicts.
function summary(base: string, head: string, paths: string[]) {
  const root = git("rev-parse", "--absolute-git-dir")
  const dir = join(root, "jstack-review-v2"),
    file = join(dir, digest(JSON.stringify([base, head, ...paths])))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (existsSync(file)) {
    const row = readFileSync(file, "utf8")
    if (/^\d{1,12}(,\d{1,12}){3}$/.test(row)) {
      const [files, added, removed, binary] = row.split(",").map(Number)
      return { files, added, removed, binary, hit: true }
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
  )
  const stats = { files: 0, added: 0, removed: 0, binary: 0 }
  for (const row of lines.split("\0")) {
    if (!row) continue
    const [plus, minus] = row.split("\t", 2)
    stats.files++
    if (plus === "-") stats.binary++
    else {
      stats.added += Number(plus)
      stats.removed += Number(minus)
    }
  }
  const tmp = mkdtempSync(join(dir, "write-"))
  using(
    () => {
      writeFileSync(join(tmp, "value"), Object.values(stats).join(","), { mode: 0o600 })
      renameSync(join(tmp, "value"), file)
    },
    () => rmSync(tmp, { recursive: true, force: true }),
  )
  return { ...stats, hit: false }
}

const outside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)
}

const PROOF_LOCK =
  /^\.(?:pack|exec|verify|label-[0-9a-f]{12,64}|reader-[a-f0-9-]+)\.lock(?:\.(?:d|claim-[A-Za-z0-9_-]+)\/[a-f0-9-]+)?$/
const PROOF_STAGING =
  /^(?:\.tmp-\d+-[A-Za-z0-9_-]+\.log|\.pack\.[A-Za-z0-9_-]+\.tmp|(?:logs\/)?\.write-[A-Za-z0-9_-]+\/new)$/

function isPendingProofPath(dir: string, full: string): boolean {
  const rel = relative(dir, full)
  if (rel === "" || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) return false
  if (PROOF_STAGING.test(rel) || PROOF_LOCK.test(rel)) return true
  const parts = rel.split(sep)
  return (
    parts.length === 2 && parts[0]! === "logs" && parts[1]!.endsWith(".log") && !parts[1]!.startsWith(".")
  )
}

function clean(root: string, proof: string, head: string, allowPendingProof: boolean) {
  if (basename(proof) !== "pack.json") fail("Expected a proof pack.json.")
  const pack = parse<{
    head_sha?: string
    steps?: { log: string; path?: string }[]
    artifacts?: { path: string; log?: string }[]
    replays?: { log: string; path?: string }[]
    mutations?: Record<string, string>[]
  }>(readFileSync(proof, "utf8"))
  const dir = dirname(proof)
  if (!allowPendingProof) {
    if (pack.head_sha !== head) fail("Stale proof packet.")
    const verifier = fileURLToPath(
      new URL(
        basename(import.meta.filename).startsWith("jstack.")
          ? "../skills/prove/scripts/proof-pack.mjs"
          : "../proof-pack.mjs",
        import.meta.url,
      ),
    )
    execFileSync(process.execPath, [verifier, "verify", "--dir", dir], { stdio: "pipe" })
  }
  const allowed = new Set<string>()
  const allowDir = dir !== root && !outside(root, dir)
  if (allowDir) {
    allowed.add(proof)
    for (const entry of [...(pack.steps ?? []), ...(pack.artifacts ?? []), ...(pack.replays ?? [])]) {
      const file = resolve(dirname(dir), entry.log ?? entry.path!)
      if (!outside(dir, file) && existsSync(file) && realpathSync(file) === file) allowed.add(file)
    }
    for (const mut of pack.mutations ?? []) {
      for (const key of ["baseline_log", "planted_log", "restored_log"]) {
        if (!mut[key]) continue
        const file = resolve(dirname(dir), mut[key]!)
        if (!outside(dir, file) && existsSync(file) && realpathSync(file) === file) allowed.add(file)
      }
    }
  }
  for (const row of git(
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ).split("\0")) {
    if (!row) continue
    const full = resolve(root, row.slice(3))
    const relToDir = allowDir ? relative(dir, full) : ""
    const isLock = allowDir && PROOF_LOCK.test(relToDir) && attempt(() => realpathSync(full)) === full
    const pendingInProof =
      allowPendingProof &&
      allowDir &&
      isPendingProofPath(dir, full) &&
      (attempt(() => realpathSync(full)) === full || !lstatSync(full, { throwIfNoEntry: false }))
    if (!(row.startsWith("?? ") && (allowed.has(full) || isLock || pendingInProof)))
      fail("Uncommitted work. Use the manual brief with untracked paths.")
  }
}

function rules(mode: string, allowPendingProof = false) {
  const bar = fileURLToPath(
    new URL(
      basename(import.meta.filename).startsWith("jstack.")
        ? "../skills/prove/references/test-bar.md"
        : "../../references/test-bar.md",
      import.meta.url,
    ),
  )
  return [
    "Read-only. No delegation or publishing. Repros only in Scratch.",
    "Check intent, callers and proof. Only verified [blocker]/[should] bugs hit on this target. Leave out anything you did not verify against real code/runs. No findings is a valid result. No nits or post-approval notes.",
    (allowPendingProof
      ? "Local proof is running in parallel; do not block on pending proof (mocked proof still blocks, and proof-pack.mjs verify gates merge)."
      : "Missing, stale or mocked proof blocks approval.") +
      " Test bar: " +
      bar +
      ".",
    mode === "council"
      ? "Score /10. Blockers cap scores: missing direct proof 6/10, failed test bar 7/10. Apply the lower cap. Every finding needs file:line and run evidence (repro command/output or static-proof: <file:line>); never repro: none."
      : "VERDICT: APPROVE or CHANGES. Test bar failure: [should], [blocker] if used as proof. Stable IDs: S1 [severity] file:line, claim, fix, evidence (repro command/output or static-proof: <file:line>; never repro: none).",
  ]
}

// --- --parse-review: validate reviewer output against the diff and emit a PR-body ledger ---------

const FINDING_ID = /^[A-Za-z]{1,3}-?\d{1,4}(?:[.-]\d{1,3})?$/
const FINDING = /^[\s>*_`-]*([A-Za-z]{1,3}-?\d{1,4}(?:[.-]\d{1,3})?)[*_`:]*\s+\[([A-Za-z]+)\]\s*(.*)$/
const VERDICT = /^[\s>*_`-]*VERDICT:\s*(APPROVE|CHANGES)[\s*_`.]*$/
const SEVERITIES = new Set(["blocker", "major", "should"])
const REJECTED = new Set(["nit", "minor", "low"])
const DECISIONS = new Set(["accepted", "declined", "deferred"])
const PLACEHOLDER_ONLY =
  /^(?:none|n\/a|na|tbd|todo|null|nil|missing|untested|unverified|skipped|pending|manual|-+|\.{2,}|<[^>]+>)$/i
const LEADING_PLACEHOLDER =
  /^(?:none|n\/a|na|tbd|todo|nil|untested|unverified|skipped|pending)(?:\s*[,;:.—–-]|$)/i
const UNEXECUTED_EVIDENCE =
  /\b(?:not|never|did\s+not|didn't|unable\s+to|could\s+not|couldn't)\s+(?:run|executed|tested|verified|reproduced|reproduce|applicable)\b|\bno\s+(?:repro|run|evidence|test|tests)\b/i
const SKIPPED_SUMMARY =
  /^(?:[\w./-]+\s+){0,3}(?:was\s+|is\s+)?(?:skipped|pending|untested|unverified|omitted|deferred)(?:\s+[\w./-]+)?$/i
const BARE_REPRO_NONE =
  /\brepro\s+(?:["'`(]*)(?:none|n\/a|na|tbd|todo|null|(?:not|never)\s+(?:run|executed|tested|verified|applicable)|no\s+(?:repro|run))(?:["'`)]*)(?=\s|$|[.,;)])/i
const EVIDENCE_FIELD =
  /\b(?:repro|evidence)\s*[:=]([\s\S]*?)(?=\b(?:fix|claim|repro|evidence|static-proof)\s*[:=]|$)/gi
const STATIC_FIELD =
  /\bstatic-proof\s*[:=]([\s\S]*?)(?=\b(?:fix|claim|repro|evidence|static-proof)\s*[:=]|$)/gi
const CONCRETE_EVIDENCE =
  /(?:[\w./-]+\.[\w-]+(?::|#L)\d+\b|\b(?:exit\s+\d+|(?:status|code|http)\s*\d{3})\b|\b(?:pytest|vitest|actionlint)\b|\b(?:node|pnpm|python3?|npm|npx|uvx?|git|gh|curl|bash|cargo|go|bun|ruff|shellcheck)\s+\S+|\b(?:AssertionError|TypeError|RangeError|panic|expected)[: ]+\S+|\d+ (?:failed|passed)\b)/i
const STATIC_LOC = /^(?:file:\/\/)?[^\s<>,"'`()]+(?::\d+|#L\d+)\b/
const SLACK = 3

function stripEvidenceWrap(raw: string): string {
  return raw
    .trim()
    .replace(/^[\s*"'`~_([|—–-]+/, "")
    .replace(/[\s*"'`~_)\]|—–.,;:!?-]+$/, "")
    .trim()
}

function checkEvidence(id: string, claim: string) {
  if (BARE_REPRO_NONE.test(claim))
    fail(
      `${id}: repro: none is not allowed; cite concrete run evidence (repro: <cmd/output>) or static-proof: <file:line>.`,
    )
  let hasRun = false
  for (const m of claim.matchAll(EVIDENCE_FIELD)) {
    const raw = m[1]!.trim()
    if (!raw || /^[,;|]/.test(raw))
      fail(
        `${id}: repro: none is not allowed; cite concrete run evidence (repro: <cmd/output>) or static-proof: <file:line>.`,
      )
    const val = stripEvidenceWrap(raw)
    const norm = val.replace(/[*_`~]/g, "").trim()
    if (
      !/[A-Za-z0-9]/.test(norm) ||
      PLACEHOLDER_ONLY.test(norm) ||
      LEADING_PLACEHOLDER.test(norm) ||
      UNEXECUTED_EVIDENCE.test(norm) ||
      SKIPPED_SUMMARY.test(norm) ||
      !CONCRETE_EVIDENCE.test(val)
    )
      fail(
        `${id}: repro: none is not allowed; cite concrete run evidence (repro: <cmd/output>) or static-proof: <file:line>.`,
      )
    hasRun = true
  }
  let hasStatic = false
  for (const m of claim.matchAll(STATIC_FIELD)) {
    const raw = m[1]!.trim()
    const link = /^\[[^\]]*\]\(<?([^)>\s]+)>?\)/.exec(raw)?.[1]
    const target = stripEvidenceWrap(link ?? raw)
      .replace(/[*_`~]/g, "")
      .trim()
    if (
      PLACEHOLDER_ONLY.test(target) ||
      LEADING_PLACEHOLDER.test(target) ||
      UNEXECUTED_EVIDENCE.test(target) ||
      !STATIC_LOC.test(target)
    )
      fail(
        `${id}: missing concrete evidence; include repro: <cmd/output>, evidence: <run>, or static-proof: <file:line>.`,
      )
    hasStatic = true
  }
  if (!hasRun && !hasStatic)
    fail(
      `${id}: missing concrete evidence; include repro: <cmd/output>, evidence: <run>, or static-proof: <file:line>.`,
    )
}

type Finding = { id: string; severity: string; file: string; line: number; claim: string }

function diffRanges(base: string, head: string) {
  const text = git(
    "-c",
    "core.quotepath=off",
    "diff",
    "--unified=0",
    "--no-ext-diff",
    "--no-color",
    "--no-renames",
    base,
    head,
  )
  const files = new Map<string, [number, number][]>()
  let file = "",
    pending = "",
    header = false,
    deleted = false
  const name = (s: string) => {
    s = s.split("\t")[0]!
    if (s.startsWith('"')) s = attempt(() => parse<string>(s)) ?? s
    return s.replace(/^[ab]\//, "")
  }
  for (const row of text.split("\n")) {
    if (row.startsWith("diff --git ")) {
      header = true
      file = ""
      pending = ""
      deleted = false
    } else if (header && row.startsWith("--- "))
      pending = row.slice(4) === "/dev/null" ? "" : name(row.slice(4))
    else if (header && row.startsWith("+++ ")) {
      deleted = row.slice(4) === "/dev/null"
      file = deleted ? pending : name(row.slice(4))
      if (file) files.set(file, files.get(file) ?? [])
    } else if (row.startsWith("@@")) {
      header = false
      // A deleted file has no new lines: ground findings in the old side.
      const m = (
        deleted ? /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/ : /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/
      ).exec(row)
      if (m && file) {
        const start = Number(m[1]!),
          count = m[2]! === undefined ? 1 : Number(m[2]!)
        files.get(file)!.push([start - SLACK, start + Math.max(count, 1) - 1 + SLACK])
      }
    }
  }
  return files
}

function locate(root: string, files: Map<string, unknown>, raw: string) {
  let p = raw.trim().replace(/^file:\/\//, "")
  p = attempt(() => decodeURIComponent(p)) ?? p
  const roots = [root]
  attempt(() => roots.push(realpathSync(root)))
  for (const r of roots) if (p.startsWith(r + "/")) p = p.slice(r.length + 1)
  p = p.replace(/^(\.\/)+/, "")
  const names = [...files.keys()]
  if (files.has(p)) return p
  const pick = (hits: string[]) => (hits.length === 1 ? hits[0] : undefined)
  return pick(names.filter((n) => n.endsWith("/" + p)))
}

function place(text: string) {
  const t = text.replace(/^`|`$/g, "")
  const link = /^\[[^\]]*\]\(<?([^)>\s]+)>?\)\s*(.*)$/.exec(t)
  const target = link?.[1] ?? ""
  const claimOf = (s: string) => s.replace(/^[\s,;:.—-]+/, "").trim()
  if (link) {
    const hash = /^(.*)#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.exec(target)
    const colon = /^(.*?):(\d+)(?:-\d+)?(?::\d+)?$/.exec(target)
    const m = hash ?? colon
    return m ? { path: m[1]!, line: Number(m[2]!), claim: claimOf(link[2]!) } : undefined
  }
  const m = /^`?([^\s,:`]+):(\d+)(?:-\d+)?`?(.*)$/.exec(t)
  return m ? { path: m[1]!, line: Number(m[2]!), claim: claimOf(m[3]!) } : undefined
}

function parseReview(
  v: {
    reviewer?: string
    "review-file"?: string
    base?: string
    round?: string
    format?: string
    head?: string
    decision?: string[]
    "default-decision"?: string
  },
  stdinText?: string,
) {
  const reviewer = String(v.reviewer ?? "").trim(),
    file = v["review-file"],
    base = v.base
  if (!file || !base || !reviewer || !/^[1-9]\d{0,2}$/.test(String(v.round ?? "")))
    fail("Provide --review-file --base --reviewer --round (a positive integer)")
  const round = Number(v.round),
    format = v.format ?? "markdown"
  if (format !== "markdown" && format !== "json") fail("Choose --format markdown or json.")
  const rawText = file === "-" ? (stdinText ?? readFileSync(0, "utf8")) : readFileSync(file, "utf8")
  const text = rawText.replace(/\r\n/g, "\n")
  // Quoted examples inside code fences are not findings or verdicts.
  let fence = ""
  const lines = text.split("\n").filter((l) => {
    const open = /^\s*(```|~~~)/.exec(l)?.[1]
    if (open && (!fence || open === fence)) return void (fence = fence ? "" : open)
    return !fence
  })
  const verdicts = lines.flatMap((l) => VERDICT.exec(l)?.[1] ?? [])
  if (verdicts.length !== 1)
    fail(
      verdicts.length
        ? "Conflicting or repeated VERDICT lines."
        : "Missing a final VERDICT: APPROVE or VERDICT: CHANGES line.",
    )
  const verdict = verdicts[0]
  const root = git("rev-parse", "--show-toplevel")
  const ranges = diffRanges(commit(base), commit(v.head ?? "HEAD"))
  const findings: Finding[] = []
  for (const row of lines) {
    const m = FINDING.exec(row)
    if (!m || !FINDING_ID.test(m[1]!)) continue
    const [, id = "", raw = "", rest = ""] = m,
      severity = raw.toLowerCase()
    if (REJECTED.has(severity))
      fail(`${id}: [${severity}] findings are not allowed; report only [blocker], [major] or [should].`)
    if (!SEVERITIES.has(severity)) fail(`${id}: unknown severity [${raw}]; use blocker, major or should.`)
    if (findings.some((f) => f.id === id)) fail(`${id}: duplicate finding id.`)
    const spot = place(rest.trim())
    if (!spot) fail(`${id}: expected a location such as path/to/file.py:42 after the severity.`)
    const path = locate(root, ranges, spot.path)
    if (!path) fail(`${id}: ${spot.path} is not a changed file in the diff.`)
    if (spot.line < 1 || !ranges.get(path)!.some(([a, b]) => spot.line >= a && spot.line <= b))
      fail(`${id}: ${path}:${spot.line} is not within ${SLACK} lines of a changed hunk.`)
    checkEvidence(id, spot.claim)
    findings.push({ id, severity, file: path, line: spot.line, claim: spot.claim })
  }
  if (verdict === "APPROVE" && findings.length) fail("VERDICT: APPROVE cannot carry findings.")
  if (verdict === "CHANGES" && !findings.length) fail("VERDICT: CHANGES needs at least one finding.")

  const overrides = new Map<string, { decision: string; reason: string }>()
  for (const spec of (v.decision ?? []) as string[]) {
    const m = /^([^=\s]+)=([A-Za-z]+)(?::(.*))?$/.exec(spec)
    if (!m || !DECISIONS.has(m[2]!.toLowerCase()))
      fail(`Bad --decision ${spec}; use ID=Accepted|Declined|Deferred[:reason].`)
    if (!findings.some((f) => f.id === m[1]!)) fail(`--decision names unknown finding ${m[1]!}.`)
    overrides.set(m[1]!, {
      decision: m[2]![0]!.toUpperCase() + m[2]!.slice(1).toLowerCase(),
      reason: (m[3]! ?? "").trim(),
    })
  }
  const fallbackRaw = v["default-decision"]
  const fallback = fallbackRaw === undefined ? undefined : String(fallbackRaw).toLowerCase()
  if (fallback !== undefined && !DECISIONS.has(fallback))
    fail("--default-decision must be Accepted, Declined or Deferred.")
  const cell = (s: string) => s.replace(/\s+/g, " ").replaceAll("|", "/").trim()
  const rows = findings.map((f) => {
    const o =
      overrides.get(f.id) ??
      (fallback ? { decision: fallback[0]!.toUpperCase() + fallback.slice(1), reason: "" } : undefined)
    if (!o)
      fail(`${f.id}: missing explicit decision; pass --decision ${f.id}=Accepted|Declined|Deferred:<reason>.`)
    const reason = cell(o.reason).slice(0, 200)
    if (reason && o.decision === "Declined" && !declineReason.test(reason))
      fail(f.id + ": expected a canonical decline reason and explanation.")
    if (!reason) fail(`${f.id}: a ${o.decision} finding needs a reason (fix/evidence).`)
    if (f.severity === "blocker" && o.decision === "Deferred") fail(`${f.id}: a blocker cannot be deferred.`)
    return { ...f, decision: o.decision, reason }
  })
  const markdown =
    round === 1 && verdict === "APPROVE"
      ? "## Review ledger\n\nNo findings.\n"
      : [
          "## Review ledger",
          "",
          "| Id | Reviewer | Round | Severity | Decision | Reason |",
          "| --- | --- | --- | --- | --- | --- |",
          ...rows.map(
            (r) => `| ${r.id} | ${cell(reviewer)} | ${round} | ${r.severity} | ${r.decision} | ${r.reason} |`,
          ),
          "",
        ].join("\n")
  const stderr =
    verdict === "APPROVE" && round > 1
      ? `Round ${round} approved with no new findings. Add the earlier rounds' rows before filing.\n`
      : ""
  const stdout =
    (format === "json"
      ? JSON.stringify({ verdict, round, reviewer, findings: rows, markdown })
      : markdown.trimEnd()) + "\n"
  return { stdout, stderr }
}

function execute(args: string[], stdinText?: string) {
  const { values: v } = parseArgs({
    args,
    options: {
      "parse-review": { type: "boolean" },
      "allow-pending-proof": { type: "boolean" },
      "review-file": { type: "string" },
      head: { type: "string" },
      round: { type: "string" },
      format: { type: "string" },
      decision: { type: "string", multiple: true },
      "default-decision": { type: "string" },
      mode: { type: "string" },
      base: { type: "string" },
      previous: { type: "string" },
      ledger: { type: "string" },
      intent: { type: "string" },
      proof: { type: "string" },
      catalog: { type: "string" },
      reviewer: { type: "string" },
      author: { type: "string" },
      effort: { type: "string" },
      variant: { type: "string" },
      scratch: { type: "string" },
      "out-of-scope": { type: "string" },
      paths: { type: "string", multiple: true },
    },
  })
  if (v["parse-review"]) return parseReview(v, stdinText)
  if (v.mode !== "council" && v.mode !== "sol-loop") fail("Choose --mode council or sol-loop.")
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
    fail("Provide --base --intent --out-of-scope --scratch --proof --catalog --author --reviewer")
  if (Buffer.byteLength(v.intent) + Buffer.byteLength(v["out-of-scope"]) > 1024)
    fail("Keep intent and exclusions within 1024 bytes.")
  const root = git("rev-parse", "--show-toplevel")
  if (root !== process.cwd()) fail("Run at the root of the checkout.")
  const scratch = realpathSync(v.scratch)
  if (!outside(root, scratch) || !statSync(scratch).isDirectory())
    fail("Use a scratch directory outside this checkout.")
  const paths = [...new Set(v.paths ?? [])].sort()
  for (const p of paths)
    if (!p || isAbsolute(p) || p.split("/").includes("..") || [...p].some((c) => c.charCodeAt(0) < 32))
      fail("Invalid repository path.")
  const effortArg = v.effort?.trim(),
    variantArg = v.variant?.trim()
  if ((v.effort !== undefined && !effortArg) || (v.variant !== undefined && !variantArg))
    fail("Effort level must be non-empty.")
  if (effortArg && variantArg && effortArg !== variantArg)
    fail("Pass --effort or --variant, not conflicting values.")
  const level = effortArg ?? variantArg ?? "high"
  const model = target(parse<Catalog>(readFileSync(v.catalog, "utf8")), v.reviewer, v.author, level)
  const base = commit(v.base),
    head = commit("HEAD"),
    previous = v.previous ? commit(v.previous) : base
  if (v.mode === "council" && (v.previous || v.ledger)) fail("Council requires a fresh full review.")
  if (Boolean(v.previous) !== Boolean(v.ledger) || (v.ledger && !statSync(v.ledger).isFile()))
    fail("Supply --previous and --ledger together.")
  git("merge-base", "--is-ancestor", base, previous)
  git("merge-base", "--is-ancestor", previous, head)
  const proof = realpathSync(v.proof)
  const allowPendingProof = Boolean(v["allow-pending-proof"])
  if (allowPendingProof && (v.previous || v.ledger))
    fail("--allow-pending-proof is only allowed on Round 1 (without --previous or --ledger).")
  clean(root, proof, head, allowPendingProof)
  const scope = summary(previous, head, paths)
  if (!scope.files) fail("Review scope contains no changes.")
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  const task = [
    ...rules(v.mode, allowPendingProof),
    "Repo: " + root,
    "Intent: " + v.intent,
    "Out of scope: " + v["out-of-scope"],
    "Base: " + base,
    "Head: " + head,
    "Proof: " + proof,
    ...(allowPendingProof
      ? ["Local proof is running in parallel and must pass proof-pack.mjs verify before merge."]
      : []),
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
  ].join("\n")
  return {
    stdout:
      JSON.stringify({ target: model, task, metadata: { ...scope, bytes: Buffer.byteLength(task) } }) + "\n",
    stderr: "",
  }
}

export function runCli(
  args: string[],
  stdinText?: string,
): { status: number; stdout: string; stderr: string } {
  const result = Result.try(() => execute(args, stdinText))
  if (Result.isSuccess(result)) {
    const out = result.success
    return { status: 0, stdout: out.stdout, stderr: out.stderr }
  } else {
    const msg = describe(result.failure).split("\n")[0]
    return { status: 1, stdout: "", stderr: msg + "\n" }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const res = runCli(process.argv.slice(2))
  if (res.stdout) process.stdout.write(res.stdout)
  if (res.stderr) process.stderr.write(res.stderr)
  process.exitCode = res.status
}
