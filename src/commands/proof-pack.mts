import { proofProse } from "../prose.mts"
import { debt } from "../debt.mts"
import { checkTests, runTests } from "../test-report.mts"
import { scratchMutation } from "../mutation.mts"
import * as fs from "node:fs"
import { basename, dirname, resolve, relative, join, isAbsolute } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"
import {
  args,
  atomic,
  attempt,
  ensure,
  exec,
  fail,
  json,
  list,
  load,
  mkdir,
  now,
  proc,
  run,
  sha,
  stat,
  temporary,
  using,
  type Doc,
} from "../cli.mts"
import { acquire, locked, sleep } from "../lock.mts"
import { treeHash } from "../tree.mts"
import { diffTools } from "../proof-diff.mts"
import { redact, safeArgv } from "../redact.mts"

type Head = string | null
type Item = { id: string; head_sha: Head; tree_hash?: string }
type Log = {
  argv: string[]
  log: string
  log_sha256: string
  exit_code: number
  output_bytes: number
  timed_out: boolean
  needs_git?: boolean
  test_error?: string | undefined
}
type Step = Item &
  Log & {
    level: string
    label: string
    executed?: number | undefined
    allow_empty: boolean
    test_justification?: string
    expect_fail: boolean
  }
type Replay = Item & Log & { label: string; commit: string; overlays: Record<string, string>; kind: "replay" }
type Mutation = Item & {
  label: string
  file: string
  argv: string[]
  baseline_log: string
  baseline_log_sha256: string
  planted_log: string
  planted_log_sha256: string
  restored_log: string
  restored_log_sha256: string
  planted_exit_code: number
  restored_exit_code: number
  ok: boolean
  added: string
  planted_timed_out: boolean
  restored_timed_out: boolean
  planted_error?: string
  restored_error?: string
}
type Surface = Item & { surface: string; seq: number; added: string }
type Artifact = Surface & {
  path: string
  level: string
  kind: string
  redacted: boolean
  bytes: number
  sha256: string
  note: string
}
type Block = Surface & {
  class: string
  reason: string
  tried: Record<string, string>
  human_only: boolean
  escalate: boolean | null
}
type Packet = {
  schema: string
  generation: string
  repo: string
  status?: string
  task: string
  created: string
  head_sha: Head
  required_level: string
  visibility: string
  steps: Step[]
  artifacts: Artifact[]
  blocks: Block[]
  replays: Replay[]
  mutations: Mutation[]
  seq?: number
  allow_empty?: boolean
  test_justification: string
  guard: boolean
  review_growth_justification?: string
  review_baseline?: { tree: string; merge_base: string; base_ref: string } & Doc
  verified_tree_hash?: string
  verified_head_sha?: string
}
const schema = "jstack.proof/1",
  levels = ["L0", "L1", "L2", "L3", "L4"],
  gates = ["captcha", "anti-bot", "2fa", "access-denied", "approval"],
  sensitive = ["auth", "native_gui", "vnc", "desktop"]
const realFailure = (code: number) => Number.isInteger(code) && ![0, 124, 126, 127].includes(code)
const assertionFailure = (code: number) => realFailure(code) && ![2, 125, 137, 143].includes(code)
const digest = (file: string) => sha(fs.readFileSync(file))
const effective = <T extends Item & { label: string }>(items: T[]) => [
  ...new Map(items.map((x) => [x.label || x.id, x])).values(),
]
function main() {
  const a = args(
    "dir repo head rig task level visibility test-justification review-growth-justification timeout label cwd commit overlay file find replace planted-bug surface kind note reason class tried check-test-bar check-spec-lock spec-report max-review-churn base report-format test-format test-report report mutation-runner status",
    "force guard check-debt check-prose require-tests allow-empty expect-fail redacted human-only allow-blocked markdown help",
  )
  const [cmd, path] = a.pos,
    requested = fs.realpathSync(a.get("repo", ".")),
    repo = attempt(() => exec(["git", "rev-parse", "--show-toplevel"], requested)) || requested,
    dir = resolve(a.get("dir", process.env.JSTACK_PROOF_DIR || join(repo, ".proof"))),
    file = join(dir, "pack.json"),
    root = dirname(dir)
  const { git, snapshot, review, mix, analyze } = diffTools(repo, dir)
  function head() {
    const current = git("rev-parse", "--verify", "HEAD")
    ensure(
      /^[a-f0-9]{40}$/.test(current) && (!a.has("head") || current === a.need("head")),
      "expected full live HEAD",
    )
    return current
  }
  function tree() {
    const hash = treeHash(repo)
    ensure(hash, "could not bind tracked inputs")
    return hash
  }
  const level = a.get("level", cmd === "init" ? "L2" : cmd === "attach" ? "L3" : "L1")
  ensure(levels.includes(level), "invalid --level", 2)
  const lock = (name: string) => join(dir, "." + name + ".lock")
  const packet = <T,>(f: () => T) => locked(lock("pack"), f)
  function readPacket() {
    const data = attempt(() => load<Packet>(file))
    ensure(data?.schema === schema, "no readable " + schema + " packet at " + file + "; run init first")
    ensure(data.repo === repo, "packet belongs to another repo or needs reinitialization")
    data.replays ??= []
    data.mutations ??= []
    return data
  }
  function save(data: Packet, verified = false) {
    if (verified) delete data.status
    if (!verified) {
      delete data.verified_head_sha
      delete data.verified_tree_hash
    }
    atomic(file, json(data))
  }
  function withExecutionLock<T>(action: "verify" | "mutation" | "run" | "replay", fn: () => T) {
    const sharedReader = action === "run" || action === "replay"
    const release = attempt(() => acquire(lock("exec"), action === "verify" ? 0 : 900000))
    ensure(release, "active proof-pack run, replay, or mutation is still in progress")
    if (sharedReader) {
      const ticket = using(() => acquire(lock("reader-" + randomUUID())), release)
      return using(fn, ticket)
    }
    return using(() => {
      const deadline = Date.now() + 900000
      for (const name of list(dir).filter((x) => /^\.reader-.*\.lock\.d$/.test(x))) {
        const reader = join(dir, name.slice(0, -2))
        while (stat(reader + ".d")) {
          const free = attempt(() => acquire(reader, 0))
          if (free) {
            free()
            break
          }
          ensure(
            action !== "verify" && Date.now() < deadline,
            "active proof-pack run, replay, or mutation is still in progress",
          )
          sleep(20)
        }
      }
      return fn()
    }, release)
  }
  function gaps(surface: string, tried: Record<string, string>) {
    const rig = a.get(
      "rig",
      join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "jstack/rig.json"),
    )
    const lanes = attempt(() => load<{ lanes: Record<string, string[]> }>(rig).lanes[surface]) ?? []
    return lanes.length
      ? lanes
          .filter((x) => !Object.hasOwn(tried, x) || !tried[x]?.trim())
          .map((x) => "lane " + x + " not tried")
      : Object.values(tried).filter((x) => x.trim()).length < 2
        ? ["log at least two distinct methods tried"]
        : []
  }
  function inside(rel: string) {
    const src = resolve(repo, rel)
    ensure(
      !isAbsolute(rel) && stat(src)?.isFile() && fs.realpathSync(src).startsWith(fs.realpathSync(repo) + "/"),
      rel + " must be a file inside the repo",
      2,
    )
    return src
  }
  const argv = a.tail.length ? a.tail : a.pos.slice(1)
  function capture(cwd: string, phase = "", allowEmpty = false) {
    ensure(argv.length || a.has("mutation-runner"), "expected -- COMMAND", 2)
    const started = now(),
      start = performance.now(),
      timeout = a.num("timeout", 900) * 1000
    ensure(timeout > 0, "invalid timeout", 2)
    const command =
      phase && a.has("mutation-runner") ? [a.need("mutation-runner"), phase, a.need("file"), ...argv] : argv
    const report = a.get("test-report", a.get("report"))
    const previous = report ? stat(resolve(cwd, report))?.mtimeMs : undefined
    const invoke = (args: string[]) => proc(args, cwd, { timeout })
    const r =
        cmd === "run"
          ? runTests(command, invoke, process.env.NODE_OPTIONS)
          : { ...invoke(command), filePasses: 0 },
      text = redact(r.stdout + r.stderr)
    const result =
      cmd === "run" && r.status === 0
        ? attempt(() => ({
            executed: checkTests(
              argv,
              report
                ? previous !== undefined && stat(resolve(cwd, report))?.mtimeMs === previous
                  ? ""
                  : fs.readFileSync(resolve(cwd, report), "utf8")
                : r.stdout,
              a.get("report-format", a.get("test-format")) || undefined,
              !!report || a.has("require-tests"),
              allowEmpty,
              r.filePasses,
            ),
          }))
        : {}
    const test_error = result ? undefined : "missing, empty, failed or incomplete test report"
    if (test_error) console.error(test_error)
    const log = join(dir, "logs", randomUUID() + ".log")
    atomic(log, text)
    process.stdout.write(text)
    return {
      ...result,
      test_error,
      argv: safeArgv(command),
      exit_code: r.status,
      started,
      finished: now(),
      duration_s: Math.round((performance.now() - start) / 10) / 100,
      timed_out: r.status === 124,
      needs_git: cmd === "replay" && /not a git repository/i.test(text),
      log: relative(root, log),
      log_sha256: sha(text),
      output_bytes: Buffer.byteLength(text),
    }
  }
  function replay(commit: string, overlays: Record<string, string>) {
    return temporary((tmp) => {
      const tar = join(tmp, "archive.tar"),
        tree = join(tmp, "tree")
      mkdir(tree)
      git("archive", "--format=tar", "-o", tar, commit)
      exec(["tar", "xf", tar, "-C", tree])
      for (const rel of a.all("overlay")) {
        const src = inside(rel),
          dest = resolve(tree, rel)
        ensure(dest.startsWith(tree + "/"), "invalid --overlay", 2)
        for (let p = dest; p !== tree; p = dirname(p))
          ensure(!stat(p)?.isSymbolicLink(), "unsafe overlay " + rel, 2)
        mkdir(dirname(dest))
        fs.copyFileSync(src, dest)
        overlays[rel] = digest(dest)
      }
      for (const part of argv.slice(1)) {
        const rel = part.split("::")[0]!
        if (!rel.startsWith("-") && attempt(() => inside(rel)))
          ensure(stat(resolve(tree, rel)), commit.slice(0, 12) + " lacks " + rel + "; pass --overlay", 2)
      }
      return capture(tree)
    })
  }
  function runCheck(kind: "run" | "replay") {
    const commit =
      kind === "replay"
        ? git("rev-parse", "--verify", "--end-of-options", a.need("commit") + "^{commit}")
        : ""
    const cwd = fs.realpathSync(a.get("cwd", ".")),
      overlays: Record<string, string> = Object.create(null)
    ensure(
      a.has("cwd") ||
        cwd === repo ||
        attempt(() => exec(["git", "rev-parse", "--show-toplevel"], cwd)) === repo,
      "outside --repo, specify --cwd explicitly",
      2,
    )
    const label = redact(
      a.get(
        "label",
        basename(argv[0] || "step") +
          "-" +
          sha(json([cwd, argv, commit, a.all("overlay").sort()])).slice(0, 8),
      ),
    )
    return withExecutionLock(kind, () => {
      const release = attempt(() => acquire(lock("label-" + sha(kind + label)), 0))
      ensure(release, "another " + kind + " with label " + label + " is already in progress", 2)
      return using(() => {
        const { generation, allow_empty } = packet(() => {
          const data = readPacket()
          save(data)
          return {
            generation: data.generation,
            allow_empty: data.allow_empty === true || a.has("allow-empty"),
          }
        })
        const head_sha = head(),
          tree_hash = tree(),
          rec = kind === "run" ? capture(cwd, "", allow_empty) : replay(commit, overlays)
        const moved = head_sha !== head() || tree_hash !== tree()
        if (moved) rec.test_error = "HEAD or tracked tree changed during execution"
        return packet(() => {
          const data = readPacket()
          ensure(data.generation === generation, "packet was re-initialized; discarding stale result")
          const expect_fail = kind === "replay" || a.has("expect-fail")
          const id = kind === "run" ? "s" + (data.steps.length + 1) : "r" + (data.replays.length + 1)
          if (kind === "run") {
            data.steps.push({
              ...rec,
              id,
              label,
              head_sha,
              tree_hash,
              level,
              allow_empty,
              ...(a.has("test-justification")
                ? { test_justification: redact(a.get("test-justification")) }
                : {}),
              expect_fail,
            })
            if (!expect_fail && head_sha) data.head_sha = head_sha
          } else data.replays.push({ ...rec, id, label, head_sha, tree_hash, commit, overlays, kind })
          save(data)
          console.error("[proof-pack]", id, label, "exit", rec.exit_code, rec.output_bytes, "bytes logged")
          if (rec.test_error) return 1
          return expect_fail
            ? realFailure(rec.exit_code) && !rec.needs_git
              ? 0
              : rec.exit_code || 1
            : rec.exit_code
        })
      }, release)
    })
  }
  function mutate(data: Packet) {
    const rel = a.need("file"),
      target = inside(rel),
      before = fs.readFileSync(target),
      find = Buffer.from(a.need("find")),
      to = Buffer.from(a.get("replace")),
      index = before.indexOf(find)
    ensure(
      a.has("replace") && index >= 0 && index === before.lastIndexOf(find) && !find.equals(to),
      "--find must occur exactly once and differ from --replace",
      2,
    )
    const label = redact(a.get("label", a.get("planted-bug", basename(rel) + "-planted-bug"))),
      id = "m" + (data.mutations.length + 1),
      tree_hash = tree(),
      head_sha = head()
    save(data)
    const changed = Buffer.concat([before.subarray(0, index), to, before.subarray(index + find.length)])
    const { red, green, baseline } = scratchMutation(
      repo,
      rel,
      changed,
      a.get("mutation-runner"),
      (cwd, phase) => {
        const rec = capture(cwd, phase)
        return { ...rec, output: fs.readFileSync(resolve(root, rec.log), "utf8") }
      },
    )
    const ok =
      assertionFailure(red.exit_code) && green.exit_code === 0 && head_sha === head() && tree_hash === tree()
    data.mutations.push({
      id,
      label,
      file: rel,
      head_sha,
      tree_hash,
      baseline_log: baseline.log,
      baseline_log_sha256: baseline.log_sha256,
      argv: red.argv,
      planted_exit_code: red.exit_code,
      planted_timed_out: red.timed_out,
      restored_exit_code: green.exit_code,
      restored_timed_out: green.timed_out,
      planted_log: red.log,
      planted_log_sha256: red.log_sha256,
      restored_log: green.log,
      restored_log_sha256: green.log_sha256,
      ok,
      added: now(),
    })
    save(data)
    console.error("[proof-pack]", id, label, "planted exit", red.exit_code, "restored exit", green.exit_code)
    ensure(ok, "the check did not fail on the planted bug")
    return green.exit_code
  }
  function verify(data: Packet) {
    const current = head(),
      tree = treeHash(repo),
      required = a.get("level", data.required_level),
      errors: string[] = [],
      warnings: string[] = [],
      rows: string[] = [],
      notes: string[] = []
    let reached = -1,
      executed = 0,
      exception = ""
    const cell = (s: string) =>
      s
        .replaceAll("|", "\\|")
        .replace(/[\n\r]/g, " ")
        .slice(0, 200)
    const row = (x: Item, lv: string, what: string, result: string, ok: boolean) =>
      rows.push(`| ${x.id} | ${lv} | ${cell(what)} | ${cell(result)}${ok ? "" : " ✗"} |`)
    const note = (title: string, text: string) => {
      if (text) notes.push("**" + title + ":** " + text)
    }
    const stale = (x: Item, kind: string) => {
      if (x.head_sha !== current) errors.push("stale " + kind + " " + x.id)
    }
    const ancestor = (ref: Head) =>
      !!ref &&
      !!current &&
      ref !== current &&
      proc(["git", "merge-base", "--is-ancestor", ref, current], repo).status === 0
    const validLog = (log: string, hash: string) =>
      !!hash && attempt(() => digest(resolve(root, log))) === hash
    const passing = new Set<string>()
    for (const x of effective(data.steps)) {
      const n = errors.length,
        older = x.expect_fail && ancestor(x.head_sha)
      const title = `step ${x.id} (${x.label})`
      if (!older) stale(x, "step")
      if (!older && (!tree || x.tree_hash !== tree)) errors.push(title + ": stale tracked tree")
      if (x.test_error) errors.push(title + ": " + x.test_error)
      if (x.expect_fail) {
        if (!realFailure(x.exit_code) || x.timed_out)
          errors.push(title + ": expected a failure but exit was " + x.exit_code)
      } else if (x.exit_code !== 0) errors.push(title + " exited " + x.exit_code)
      if (!validLog(x.log, x.log_sha256)) errors.push(title + ": log hash mismatch or log is missing")
      const count = x.executed ?? 0
      if (!Number.isSafeInteger(count) || count < 0) errors.push(title + ": invalid executed test count")
      if (!x.output_bytes && !x.allow_empty && !count) errors.push(title + ": empty output")
      const justification =
        x.allow_empty === true ? (x.test_justification ?? data.test_justification)?.trim() : ""
      if (x.executed === 0 && !justification)
        errors.push(title + ": empty test report needs --test-justification")
      if (n === errors.length && !older) {
        reached = Math.max(reached, levels.indexOf(x.level))
        if (!x.expect_fail) {
          passing.add(json(x.argv))
          executed += count
          exception ||= justification
        }
      }
      row(
        x,
        x.level,
        "`" + x.argv.join(" ") + "`",
        `exit ${x.exit_code}${x.expect_fail ? " (expected fail)" : ""}, ${x.output_bytes} B, log sha256 ${x.log_sha256.slice(0, 12)}`,
        n === errors.length,
      )
    }
    let guard = false
    for (const x of effective(data.replays)) {
      const n = errors.length
      if (x.test_error) errors.push(x.test_error)
      if (!realFailure(x.exit_code) || x.needs_git || x.timed_out)
        errors.push(x.id + " did not fail at " + x.commit)
      if (!ancestor(x.commit)) errors.push(x.commit + " is not a past commit of HEAD")
      for (const [rel, hash] of Object.entries(x.overlays))
        if (attempt(() => digest(inside(rel))) !== hash) errors.push("overlay " + rel + " changed")
      if (!validLog(x.log, x.log_sha256)) errors.push(x.id + " log is missing or changed")
      if (n === errors.length && passing.has(json(x.argv))) guard = true
      row(
        x,
        "L1",
        x.argv.join(" "),
        "replay exit " + x.exit_code + " at " + x.commit.slice(0, 12),
        n === errors.length,
      )
    }
    if (data.guard && !guard)
      errors.push(
        "guard: a new check needs a replay that fails at a past commit and a run of the same command that passes on HEAD",
      )
    for (const x of effective(data.mutations)) {
      const n = errors.length
      stale(x, "mutation")
      if (!tree || x.tree_hash !== tree) errors.push("stale mutation tree")
      if (!assertionFailure(x.planted_exit_code) || x.planted_error || x.planted_timed_out)
        errors.push(x.id + " did not fail on the planted bug")
      if (x.restored_exit_code !== 0 || x.restored_error || x.restored_timed_out || !x.ok)
        errors.push(x.id + " mutation failed")
      for (const phase of ["baseline", "planted", "restored"] as const)
        if (!validLog(x[`${phase}_log`], x[`${phase}_log_sha256`]))
          errors.push(x.id + " " + phase + " log is missing or changed")
      row(
        x,
        "L1",
        "planted bug in " + x.file + ": " + x.argv.join(" "),
        `planted exit ${x.planted_exit_code}, restored exit ${x.restored_exit_code}`,
        n === errors.length,
      )
    }
    const proven = new Map<string, number>()
    for (const x of data.artifacts) {
      const n = errors.length,
        p = resolve(root, x.path)
      stale(x, "artifact")
      if (!stat(p)?.isFile()) errors.push(x.id + " file is missing")
      else if (!stat(p)?.size || digest(p) !== x.sha256) errors.push(x.id + " sha256 mismatch")
      if (sensitive.includes(x.surface) && data.visibility !== "private" && !x.redacted)
        errors.push("unredacted " + x.surface)
      if (n === errors.length) {
        reached = Math.max(reached, levels.indexOf(x.level))
        proven.set(x.surface, Math.max(proven.get(x.surface) ?? 0, x.seq))
      }
      row(
        x,
        x.level,
        x.surface + " " + x.kind + " " + basename(x.path),
        x.bytes + " B, sha256 " + x.sha256.slice(0, 12),
        n === errors.length,
      )
    }
    for (const x of data.blocks) {
      if ((proven.get(x.surface) ?? 0) > x.seq) continue
      stale(x, "block")
      if (!gates.includes(x.class)) errors.push(...gaps(x.surface, x.tried ?? {}))
      const msg = x.surface + " is blocked (" + x.class + "): " + x.reason
      note("Blocked", cell(msg))
      if (!a.has("allow-blocked")) errors.push(msg)
    }
    if (a.has("check-debt") && !attempt(() => debt(repo))) errors.push("debt ledger rejected")
    const prose = attempt(() => proofProse(repo, a.has("check-prose")))
    if (!prose) errors.push("prose policy or inputs unreadable")
    else for (const issue of prose) errors.push("prose: " + issue)
    const base = a.get("check-test-bar")
    if (base) {
      const b = attempt(() => analyze(git("merge-base", "HEAD", base), "HEAD", true))
      if (!b) errors.push("test bar: git diff failed against " + base)
      else {
        errors.push(...b.failures)
        if (b.net > 40 && !data.test_justification?.trim())
          errors.push("test bar: net +" + b.net + " test lines with no test justification")
      }
    }
    const spec = a.get("check-spec-lock"),
      report = a.get("spec-report", spec ? join(repo, "spec-report.json") : "")
    if (spec || report) {
      for (const check of [...(spec ? [["lock"]] : []), ...(report ? [["check-report", report]] : [])]) {
        const r = proc([
          process.execPath,
          process.argv[1]!,
          "gate",
          "spec",
          ...check,
          "--strict-liveness",
          "--repo",
          repo,
          ...(spec ? ["--base", spec] : []),
        ])
        if (r.status) errors.push("spec-lock: " + (r.stderr || r.stdout))
        warnings.push(...r.stdout.split("\n").filter((l) => l.startsWith("::warning::")))
      }
    }
    if (a.has("markdown"))
      note("Diff mix", attempt(() => mix(a.get("base", base || data.review_baseline?.base_ref || ""))) ?? "")
    note("Test justification", data.test_justification)
    const baseline = data.review_baseline
    if (a.has("max-review-churn") && (!baseline || a.num("max-review-churn", 0) < 0))
      errors.push("review churn: require baseline and nonnegative limit")
    if (baseline) {
      const info = attempt(() => review(baseline, a, !!data.review_growth_justification, errors, warnings))
      if (!info && a.has("max-review-churn")) errors.push("review churn unavailable")
      note("Review churn", info || "unavailable")
      note("Review growth justification", data.review_growth_justification || "")
    }
    const got = levels[reached] || "none"
    if (required !== "L0" || data.required_level !== "L0" || reached > 0) {
      if (executed) note("Executed tests", String(executed))
      else if (exception) note("Zero tests allowed", cell(exception))
      else
        errors.push(
          "zero executed tests: record a test report or run with --allow-empty and --test-justification",
        )
    }
    if (!levels.includes(required) || reached < levels.indexOf(required))
      errors.push("level " + required + " required, reached " + got)
    if (current !== head() || tree !== treeHash(repo))
      errors.push("HEAD or tracked tree changed during verification")
    if (!tree) errors.push("missing tracked tree digest")
    const ok = errors.length === 0
    if (ok && current) {
      data.head_sha = current
      data.verified_head_sha = current
      if (tree) data.verified_tree_hash = tree
      else delete data.verified_tree_hash
    }
    save(data, ok && !!current)
    const summary = `**Head:** \`${current?.slice(0, 12) ?? "unknown"}\` · **Level:** ${got} reached, ${required} required · **${ok ? "PASS" : "FAIL"}**`
    if (a.has("markdown"))
      console.log(
        [
          "### Proof packet",
          "",
          "**Task:** " + cell(data.task),
          summary,
          "",
          "| Id | Level | Evidence | Result |",
          "| --- | --- | --- | --- |",
          ...rows,
          "",
          ...notes,
          ...warnings.map(cell),
          ...errors.map((e) => "- " + cell(e)),
        ].join("\n"),
      )
    else {
      console.log(
        [data.task, summary, ...rows, ...notes, ...warnings, ok ? "verified" : "NOT verified"].join("\n"),
      )
      for (const e of errors) console.error("error:", e)
    }
    return ok ? 0 : 1
  }
  if (a.has("help")) {
    console.log(
      "jstack gate proof init | run | note | baseline | replay | mutation | attach | block | verify | self-test",
    )
    return
  }
  if (cmd === "self-test")
    return temporary((tmp) => {
      exec(["git", "init", "-q"], tmp)
      exec(
        [
          "git",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.org",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "init",
        ],
        tmp,
      )
      const call = (...p: string[]) => proc([process.execPath, process.argv[1]!, "gate", "proof", ...p], tmp)
      ensure(
        !call("init", "--task", "sample", "--visibility", "public").status && !!call("verify").status,
        "empty packet accepted",
      )
      ensure(
        !call("run", "--level", "L2", "--", process.execPath, "-p", "42").status && !!call("verify").status,
        "zero-work packet accepted",
      )
      ensure(
        !call(
          "run",
          "--",
          process.execPath,
          "-e",
          'require("node:test")("sum",()=>require("node:assert").equal(1+1,2))',
        ).status && !call("verify").status,
        "fresh packet failed",
      )
      ensure(
        !call("block", "--surface", "web", "--class", "approval", "--reason", "gate").status &&
          !!call("verify").status,
        "blocked packet accepted",
      )
      console.log("self-test: ok")
    })
  if (cmd === "run" || cmd === "replay") return runCheck(cmd)
  if (cmd === "mutation") return withExecutionLock(cmd, () => packet(() => mutate(readPacket())))
  if (cmd === "verify")
    return locked(lock("verify"), () => withExecutionLock(cmd, () => packet(() => verify(readPacket()))))
  return packet(() => {
    if (cmd === "init") {
      ensure(!stat(file) || a.has("force"), "packet exists; pass --force", 2)
      let visibility = a.get("visibility", "auto")
      ensure(["public", "private", "auto"].includes(visibility), "invalid visibility", 2)
      if (visibility === "auto") {
        const r = proc(["gh", "repo", "view", "--json", "isPrivate", "--jq", ".isPrivate"], repo, {
          timeout: 10000,
        })
        visibility = r.status ? "unknown" : r.stdout.trim() === "true" ? "private" : "public"
      }
      save({
        schema,
        generation: randomUUID(),
        repo,
        task: redact(a.need("task")),
        created: now(),
        head_sha: head(),
        required_level: level,
        visibility,
        steps: [],
        artifacts: [],
        blocks: [],
        mutations: [],
        replays: [],
        guard: a.has("guard"),
        allow_empty: a.has("allow-empty"),
        test_justification: redact(a.get("test-justification")),
      })
      console.log("packet started:", file, level, visibility)
      return
    }
    const data = readPacket()
    if (cmd === "baseline") {
      ensure(!data.review_baseline || a.has("force"), "baseline exists", 2)
      const { stats, ...base } = snapshot(a.need("base"))
      data.review_baseline = {
        ...base,
        head_sha: head(),
        non_test_additions: stats.plus,
        non_test_deletions: stats.minus,
        non_test_churn: stats.plus + stats.minus,
        files: stats.files,
        recorded: now(),
      }
      console.log("review baseline recorded: +" + stats.plus + "/-" + stats.minus)
    } else if (cmd === "note") {
      const growth = a.get("review-growth-justification")
      if (a.has("status")) {
        ensure(["partial", "blocked"].includes(a.need("status")), "invalid status")
        data.status = a.need("status")
      }
      ensure(a.has("status") || growth || a.has("test-justification"), "justification required", 2)
      ensure(!growth || /\b[A-Za-z]{1,3}-?\d{1,4}(?:[.-]\d{1,3})?\b/.test(growth), "must cite finding ids", 2)
      if (growth) data.review_growth_justification = redact(growth)
      if (a.has("test-justification")) data.test_justification = redact(a.need("test-justification"))
    } else if (cmd === "attach" || cmd === "block") {
      const surface = a.need("surface"),
        seq = (data.seq = (data.seq ?? 0) + 1)
      ensure(/^[a-z][a-z0-9_-]{0,31}$/.test(surface), "invalid surface", 2)
      const common = { surface, seq, head_sha: head(), added: now() }
      if (cmd === "attach") {
        ensure(path && stat(path)?.isFile() && stat(path)?.size, "file is missing or empty", 2)
        const redacted = a.has("redacted"),
          id = "a" + (data.artifacts.length + 1)
        ensure(
          redacted || data.visibility === "private" || !sensitive.includes(surface),
          "redact before attaching with --redacted",
          3,
        )
        data.artifacts.push({
          ...common,
          id,
          path: relative(root, resolve(path)),
          level,
          kind: a.get("kind", "screenshot"),
          bytes: fs.statSync(path).size,
          sha256: digest(path),
          redacted,
          note: redact(a.get("note")),
        })
        console.log("attached", id)
      } else {
        const tried: Record<string, string> = Object.create(null),
          cls = a.get("class", "other"),
          gate = gates.includes(cls),
          id = "b" + (data.blocks.length + 1)
        ensure(
          gate || cls === "physical" || (cls === "other" && !a.has("human-only")),
          "invalid block class or --human-only",
          2,
        )
        for (const item of a.all("tried")) {
          const [lane, ...rest] = item.split("="),
            value = rest.join("=").trim()
          ensure(lane?.trim() && value, "expected LANE=EVIDENCE", 2)
          tried[lane!.trim()] = redact(value)
        }
        const missing = gaps(surface, tried)
        ensure(gate || !missing.length, missing.join("\n"), 4)
        data.blocks.push({
          ...common,
          id,
          class: cls,
          reason: redact(a.need("reason")),
          tried,
          human_only: gate || a.has("human-only"),
          escalate: gate ? false : null,
        })
        console.log("blocked", id, surface, gate ? "stop and ask the user" : "")
      }
    } else fail("unknown command", 2)
    save(data)
  })
}
run(main)
