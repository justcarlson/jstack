import { parse as program } from "acorn"
import { stripTypeScriptTypes } from "node:module"
import * as fs from "node:fs"
import { join, resolve, relative } from "node:path"
import { attempt, ensure, record, parse, stat, temporary, atomic, using } from "./cli.mts"

type Run = { exit_code: number; output: string; argv: string[] }
export function scratchMutation<T extends Run>(
  repo: string,
  rel: string,
  changed: Buffer,
  runner: string,
  capture: (cwd: string, phase: string) => T,
) {
  return temporary((dir) => {
    const root = join(dir, "tree")
    ensure(!dir.startsWith(repo + "/"), "mutation scratch must be outside repo")
    // Package managers can rewrite the dependency tree even during a test run.
    const copy = { recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE }
    fs.cpSync(repo, root, {
      ...copy,
      filter: (path) => ![".git", "node_modules", ".proof"].includes(relative(repo, path).split("/")[0]!),
    })
    const deps = join(repo, "node_modules")
    if (stat(deps)) fs.cpSync(fs.realpathSync(deps), join(root, "node_modules"), copy)
    const target = resolve(root, rel)
    ensure(target.startsWith(root + "/") && fs.realpathSync(target) === target, "unsafe mutation target")
    const mode = fs.statSync(target).mode,
      before = fs.readFileSync(target)
    ensure(!/\.(py|go|rs)$/.test(rel) || runner, "use --mutation-runner for Python, Go or Rust")
    const baseline = capture(root, "baseline")
    ensure(baseline.exit_code === 0, "mutation baseline must pass")
    atomic(target, changed, mode)
    const planted = using(
      () => {
        if (/\.[cm]?[jt]s$/.test(rel)) {
          const syntax = attempt(() => {
            const source = changed.toString("utf8")
            const javascript = rel.endsWith("ts") ? stripTypeScriptTypes(source) : source
            return program(javascript, {
              ecmaVersion: "latest",
              sourceType: rel.endsWith("cjs") || rel.endsWith("cts") ? "script" : "module",
              allowHashBang: true,
            })
          })
          ensure(syntax, "invalid mutant syntax")
        }
        return capture(root, "planted")
      },
      () => atomic(target, before, mode),
    )
    const restored = capture(root, "restored")
    if (runner) {
      for (const [phase, run] of [
        ["baseline", baseline],
        ["planted", planted],
        ["restored", restored],
      ] as const) {
        const result = record(attempt(() => parse(run.output)))
        ensure(
          result.phase === phase &&
            result.parsed === true &&
            Number(result.executed) > 0 &&
            result.assertion_failed === (phase === "planted"),
          "invalid mutation runner evidence",
        )
      }
    } else if (planted.exit_code !== 0) {
      ensure(
        planted.exit_code === 1 &&
          (/(?:^|\/)(grep|test|cmp|diff)$/.test(planted.argv[0] ?? "") ||
            /AssertionError|ERR_ASSERTION|not ok \d|\bexpected\b.*\b(?:to|got)\b|\d+ failed\b/i.test(
              planted.output,
            )),
        "missing assertion failure in mutant run",
      )
      ensure(
        !/SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|Failed to (?:load|resolve)|No test files found/i.test(
          planted.output,
        ),
        "invalid mutation failure",
      )
    }
    return { red: planted, green: restored, baseline }
  })
}
