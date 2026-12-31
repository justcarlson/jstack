import { constants } from "node:os"
import { Result } from "effect"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { join, basename } from "node:path"
import {
  atomic,
  describe,
  ensure,
  exec,
  json,
  load,
  mkdir,
  proc,
  sha,
  stat,
  temporary,
  using,
  type Doc,
  type Options,
} from "./cli.mts"
import { checkTests, runTests } from "./test-report.mts"
import { locked } from "./lock.mts"
import { time } from "./money.mts"
import { required, forbidden, listFields, metadata, statuses } from "./wave-policy.mts"
import type { Lease, State } from "./quota.mts"
type Manifest = {
  schema: string
  run_id: string
  task_id: string
  base_sha: string
  path_allowlist: string[]
  protected_paths?: string[]
  gates: Record<
    string,
    { argv: string[]; timeout_seconds?: number; require_tests?: boolean; report_format?: string }
  >
  gate_ids: string[]
  max_prose_tokens?: number
  max_patch_bytes?: number
  max_files?: number
  max_changed_lines?: number
}
type Results = Record<string, { exit_code: number; timed_out: boolean; output: string }>
type Candidate = {
  candidate: string
  result: Doc
  patch: string
  changed_paths: string[]
  tree_sha: string
  gates: Results
  live?: () => void
}
type Outcome = { ok: boolean; code?: number } & Doc
function pathCheck(m: Manifest, path: string) {
  ensure(
    !path.includes("\\") &&
      !path.includes("\0") &&
      path.split("/").every((x) => x && ![".", "..", ".git"].includes(x)),
    "illegal path " + path,
  )
  const matches = (g: string) =>
    new RegExp(
      "^" +
        g
          .replace(/[.+^$(){}|[\]\\]/g, "\\$&")
          .replace(/\*\*\/|\*\*|\*|\?/g, (t) =>
            t === "**/" ? "(?:.*/)?" : t === "**" ? ".*" : t === "*" ? "[^/]*" : "[^/]",
          ) +
        "$",
    ).test(path)
  ensure(![".github/**", ...(m.protected_paths ?? [])].some(matches), "protected path: " + path)
  ensure(m.path_allowlist.some(matches), "path outside allowlist: " + path)
}
function patchPaths(m: Manifest, patch: string) {
  const paths = new Set<string>()
  let changed = 0
  for (const section of patch.split(/(?=^diff --git )/m)) {
    const found = new Set<string>()
    const lines = section.split("\n")
    for (const line of lines) {
      ensure(!/^(GIT binary patch|Binary files )/.test(line), "binary patches are not allowed")
      ensure(
        !/^(diff --git |--- |\+\+\+ |(?:rename|copy) (?:from|to) )"/.test(line),
        "quoted diff paths are not allowed",
      )
      ensure(
        !/^(new file mode|deleted file mode|old mode|new mode|index .*?) ?(120000|160000)\b/.test(line),
        "symlink or submodule mode changes are not allowed",
      )
      const path = line.match(/^(?:--- [aico]\/|\+\+\+ [bwi]\/|(?:rename|copy) (?:from|to) )([^\t]+)/)?.[1]
      if (path) found.add(path)
      else if (/^[-+]/.test(line) && !/^(\+\+\+|---) /.test(line)) changed++
    }
    const header = lines[0]!
    if (header.startsWith("diff --git ")) {
      const rest = header.slice(11)
      const splits = [...rest.matchAll(/ ([bwi])\//g)]
        .filter((x) => ["ab", "iw", "cw", "ci", "ow", "oi"].includes(rest[0]! + x[1]))
        .map((x) => [rest.slice(2, x.index), rest.slice(x.index + 3)] as const)
      const match =
        splits.find(([x, y]) => x === y) ||
        splits.find(([x, y]) => found.has(x) && found.has(y)) ||
        (!found.size && splits.length === 1 ? splits[0] : undefined)
      ensure(match && rest[1] === "/", "mismatched diff --git header")
      match.forEach((p) => found.add(p))
    }
    found.forEach((p) => paths.add(p))
  }
  ensure(paths.size <= (m.max_files ?? 8), "patch exceeds max_files")
  ensure(changed <= (m.max_changed_lines ?? 300), "patch exceeds max_changed_lines")
  return paths
}
function candidate(m: Manifest, dir: string) {
  const result = load(join(dir, "result.json")),
    bytes = readFileSync(join(dir, "patch.diff")),
    log = join(dir, "test.log")
  const logBytes = stat(log)?.isFile() ? readFileSync(log) : undefined
  ensure(!forbidden.some((k) => Object.hasOwn(result, k)), "result.json contains forbidden command fields")
  ensure(
    required.every((k) => Object.hasOwn(result, k)),
    "result.json missing keys",
  )
  ensure(
    result.task_id === m.task_id && result.base_sha === m.base_sha,
    "result.json task_id or base_sha mismatch",
  )
  ensure(statuses.includes(String(result.status)), "result.json status is invalid")
  const malformed = [
    ...listFields.filter((k) => !Array.isArray(result[k])),
    ...["cause", "hypothesis"].filter((k) => typeof result[k] !== "string"),
  ]
  ensure(!malformed.length, "result.json invalid fields: " + malformed.join(", "))
  ensure(
    Math.floor(([...String(result.cause)].length + [...String(result.hypothesis)].length) / 4) <=
      (m.max_prose_tokens ?? 400),
    "result.json prose exceeds token cap",
  )
  if (logBytes)
    ensure(
      logBytes.length <= 4096 && logBytes.toString().trimEnd().split("\n").length <= 80,
      "test.log exceeds 80 lines / 4 KiB cap",
    )
  ensure(
    sha(
      Buffer.concat([Buffer.from("patch\0"), bytes, ...(logBytes ? [Buffer.from("\0log\0"), logBytes] : [])]),
    ) === result.artifact_digest,
    "artifact_digest mismatch",
  )
  ensure(bytes.length <= (m.max_patch_bytes ?? 65536), "patch.diff exceeds max_patch_bytes")
  const patch = new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    paths = patchPaths(m, patch),
    declared = (result.changed_paths as unknown[]).map(String)
  for (const path of [...paths, ...declared]) pathCheck(m, path)
  ensure(
    [...paths].every((p) => declared.includes(p)),
    "undeclared patch paths",
  )
  return { candidate: basename(dir), result, patch, changed_paths: [...new Set(declared)].sort() }
}
function checkLease(a: Options, file: string, state: string, m: Manifest) {
  ensure(stat(file)?.isFile(), "missing lease file " + basename(file))
  const l = load<Lease>(file),
    now = time(a.get("now", new Date().toISOString()))
  ensure(l.schema === "jstack.wave-lease/1", "invalid lease schema")
  ensure(l.run_id === m.run_id && l.task_id === m.task_id, "lease run_id or task_id mismatch")
  const active = (x: Lease) => x.status === "active" && !x.fenced && time(x.expires_at) > now
  ensure(active(l), "lease is not active or expired")
  ensure(state && typeof l.nonce === "string" && l.nonce, "live lease ledger required")
  return () => {
    locked(state + ".lock", () => {
      const s = load<State>(state),
        stored = s.leases[l.lease_id]
      ensure(
        s.schema === "jstack.wave-state/1" &&
          stored &&
          active(stored) &&
          time(stored.expires_at) > time(a.get("now", new Date().toISOString())) &&
          stored.nonce === l.nonce &&
          stored.task_id === l.task_id &&
          stored.run_id === l.run_id,
        "lease not active in state ledger",
      )
    })
  }
}
function inspect(
  a: Options,
  m: Manifest,
  dir: string,
  state: string,
  prior: Map<string, string>,
  batch?: Candidate[],
) {
  const select = a.pos[0] === "select",
    seen = batch ? "" : a.get("seen-trees"),
    repo = a.get("repo", ".")
  const file = a.has("lease-dir") ? join(a.get("lease-dir"), basename(dir) + ".json") : a.get("lease-file")
  ensure(!state || file || batch, "state requires a lease ticket")
  const live = file && !batch ? checkLease(a, file, state, m) : undefined
  live?.()
  const c = batch
    ? {
        candidate: "combined",
        result: {},
        patch: batch.map((x) => (x.patch.endsWith("\n") ? x.patch : x.patch + "\n")).join(""),
        changed_paths: batch.flatMap((x) => x.changed_paths),
      }
    : candidate(m, dir)
  return temporary((tmp) => {
    const wt = join(tmp, "tree"),
      scratch = join(tmp, "scratch")
    mkdir(scratch)
    exec(["git", "worktree", "add", "--detach", wt, m.base_sha], repo)
    return using(
      () => {
        const git = (...p: string[]) => exec(["git", ...p], wt)
        const apply = proc(["git", "apply", "-p1", "--index", "-"], wt, { input: c.patch })
        ensure(!apply.status, "git apply failed: " + apply.stderr)
        const raw = git("diff", "--cached", "--raw", "--no-renames", "-z").split("\0")
        for (let i = 0; i + 1 < raw.length; i += 2) {
          ensure(!/^:\d+ (120000|160000)/.test(raw[i]!), "staged forbidden mode")
          const path = raw[i + 1]!
          pathCheck(m, path)
          ensure(c.changed_paths.includes(path), "undeclared patch paths: " + path)
        }
        const tree_sha = git("write-tree")
        ensure(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree_sha), "invalid tree")
        const seenTrees = () => (stat(seen) ? load<string[]>(seen) : [])
        function verify() {
          const gates: Results = Object.create(null)
          const item: Candidate = { ...c, gates, tree_sha, ...(live ? { live } : {}) }
          if (prior.has(tree_sha) || (!select && seen && seenTrees().includes(tree_sha)))
            return { item, duplicate: true, ok: false }
          let interrupted = false,
            ok = true
          for (const id of m.gate_ids) {
            const spec = m.gates[id]!,
              seconds = spec.timeout_seconds ?? 60
            ensure(Number.isFinite(seconds) && seconds > 0, "invalid timeout")
            const env = {
              PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
              HOME: scratch,
              TMPDIR: scratch,
              GIT_CONFIG_NOSYSTEM: "1",
              GIT_CONFIG_GLOBAL: "/dev/null",
              NO_COLOR: "1",
            }
            const r = runTests(spec.argv, (argv) =>
              proc(["timeout", "--kill-after=1s", "--", String(seconds), ...argv], wt, {
                env,
                timeout: (seconds + 3) * 1000,
              }),
            )
            if (!r.status)
              checkTests(spec.argv, r.stdout, spec.report_format, spec.require_tests, false, r.filePasses)
            ensure(
              git("rev-parse", "HEAD") === m.base_sha &&
                git("write-tree") === tree_sha &&
                !proc(["git", "diff", "--quiet"], wt).status,
              "gate changed tested inputs",
            )
            const timed_out = [124, 137].includes(r.status)
            const output = Buffer.from((r.stdout + r.stderr).trimEnd().split("\n").slice(0, 80).join("\n"))
              .subarray(0, 4096)
              .toString()
              .replace(/\ufffd$/, "")
            gates[id] = {
              exit_code: r.signal && !timed_out ? -constants.signals[r.signal] : r.status,
              timed_out,
              output,
            }
            if (r.signal || timed_out || [130, 143].includes(r.status)) interrupted = true
            if (r.status) ok = false
          }
          live?.()
          if (!interrupted) {
            prior.set(tree_sha, c.candidate)
            if (seen)
              locked(seen + ".lock", () => atomic(seen, json([...new Set([...seenTrees(), tree_sha])])))
          }
          return { item, duplicate: false, ok }
        }
        return seen ? locked(seen + "." + tree_sha + ".lock", verify, 900000) : verify()
      },
      () => proc(["git", "worktree", "remove", "--force", wt], repo),
    )
  })
}
function packet(c: Candidate, label: string) {
  const gates = structuredClone(c.gates)
  const p: Doc = {
    label,
    tree_sha: c.tree_sha,
    gates,
    patch_diff: c.patch,
    ...Object.fromEntries(metadata.map((k) => [k, c.result[k]])),
  }
  const bytes = (x: unknown) =>
    Buffer.byteLength(
      JSON.stringify(x)
        .replace(/[\x80-\uffff]/g, "\\u0000")
        .replace(/([,:])/g, "$1 "),
    )
  while (bytes(p) > 16000) {
    const gate = Object.values(gates).sort((x, y) => y.output.length - x.output.length)[0]
    if (gate?.output) {
      gate.output = gate.output.slice(0, Math.floor(gate.output.length / 2))
      continue
    }
    const key = ["patch_diff", ...metadata].sort((x, y) => bytes(p[y]) - bytes(p[x]))[0]!
    const field = p[key] as string | unknown[]
    if (field.length) {
      p[key] = field.slice(0, Math.floor(field.length / 2))
      p[key === "patch_diff" ? "patch_truncated" : "metadata_truncated"] = true
    } else {
      const id = Object.keys(gates).at(-1)
      if (!id) break
      delete gates[id]
    }
  }
  return p
}
export function gate(a: Options, state: string): Outcome {
  const m = load<Manifest>(a.need("manifest")),
    select = a.pos[0] === "select"
  ensure(
    m.schema === "jstack.wave-manifest/1" &&
      m.run_id &&
      m.task_id &&
      /^[a-f0-9]{40}$/.test(m.base_sha) &&
      Array.isArray(m.path_allowlist) &&
      m.path_allowlist.length,
    "invalid manifest",
    2,
  )
  ensure(
    Array.isArray(m.gate_ids) &&
      m.gate_ids.length > 0 &&
      m.gate_ids.every((id) => {
        const argv = m.gates[id]?.argv
        return Array.isArray(argv) && argv.length && argv.every((x) => typeof x === "string" && x)
      }),
    "invalid manifest gates",
    2,
  )
  const passing: Candidate[] = [],
    duplicates: Doc[] = [],
    rejected: Doc[] = [],
    prior = new Map<string, string>()
  for (const dir of select ? [a.need("candidates"), ...a.pos.slice(1)] : [a.need("candidate")]) {
    const run = Result.try(() => inspect(a, m, dir, state, prior))
    if (Result.isFailure(run)) {
      const errors = [describe(run.failure)]
      if (!select) return { ok: false, errors }
      rejected.push({ candidate: basename(dir), errors })
      continue
    }
    const { item, ok, duplicate } = run.success,
      { candidate, tree_sha, gates } = item
    if (duplicate) {
      const info = {
        candidate,
        tree_sha,
        reason: "duplicate_tree",
        duplicate_of: prior.get(tree_sha) ?? "seen_trees",
      }
      if (!select) return { ok: false, code: 4, duplicate, ...info }
      duplicates.push(info)
    } else if (!select) return { ok, tree_sha, gates }
    else if (ok) passing.push(item)
    else rejected.push({ candidate, tree_sha, gates })
  }
  const base = { ok: !!passing.length, passing_count: passing.length, duplicates, rejected }
  if (!passing.length) return { ...base, action: "repair_or_block" }
  const disjoint =
    a.has("disjoint") &&
    passing.every((x, i) =>
      passing
        .slice(i + 1)
        .every((y) =>
          x.changed_paths.every((p) =>
            y.changed_paths.every((q) => p !== q && !p.startsWith(q + "/") && !q.startsWith(p + "/")),
          ),
        ),
    )
  // Each survivor has already passed in isolation. A failed combined run
  // with green singletons is an interaction, never a direct integration.
  let integrated: string | undefined
  if (disjoint && passing.length > 1) {
    if (passing.length > 4) return { ...base, ok: false, action: "split_batch", limit: 4 }
    const combined = Result.try(() => inspect(a, m, "", state, new Map(), passing))
    if (Result.isFailure(combined) || !combined.success.ok) {
      return {
        ...base,
        ok: false,
        action: "interaction_escalation",
        isolated: passing.map((p) => p.candidate),
        errors: Result.isFailure(combined) ? [describe(combined.failure)] : [],
        gates: Result.isSuccess(combined) ? combined.success.item.gates : {},
      }
    }
    integrated = combined.success.item.tree_sha
  }
  for (const p of passing) p.live?.()
  if (passing.length === 1 || disjoint)
    return {
      ...base,
      disjoint,
      integrated_tree_sha: integrated,
      action: "direct_integrate",
      selected: passing.map(({ candidate, tree_sha, changed_paths }) => ({
        candidate,
        tree_sha,
        changed_paths,
      })),
    }
  const seed = a.get("seed", randomBytes(16).toString("hex"))
  const order = passing
    .map((item, i) => ({ item, sort: sha(seed + ":" + i) }))
    .sort((a, b) => a.sort.localeCompare(b.sort))
  const anonymization_map: Doc = {}
  const entries = order.map(({ item }, i) => {
    const label = "cand-" + (i < 26 ? String.fromCharCode(65 + i) : String(i + 1))
    anonymization_map[label] = {
      candidate: item.candidate,
      result_id: item.result.id,
      tree_sha: item.tree_sha,
    }
    return packet(item, label)
  })
  if (a.has("key-out")) {
    atomic(a.need("key-out"), json(anonymization_map))
    for (const key of Object.keys(anonymization_map)) delete anonymization_map[key]
  }
  if (entries.length <= 4)
    return { ...base, disjoint, anonymization_map, action: "merge_model", packets: entries }
  const brackets = []
  while (entries.length) {
    const packets = entries.splice(0, entries.length === 5 ? 3 : 4)
    brackets.push({ bracket_id: "b" + (brackets.length + 1), labels: packets.map((x) => x.label), packets })
  }
  return { ...base, disjoint, anonymization_map, action: "bracket_merge", brackets }
}
