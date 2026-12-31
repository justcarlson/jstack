import { parser } from "sax"
import { attempt, docs, ensure, fail, parse, record, str, type Doc } from "./cli.mts"

// Check the counters against closed cases. Suite summaries alone cannot prove work.
function junit(input: string, invalid: string) {
  const xml = parser(true, { strictEntities: true })
  const suites: { start: number; skipped: number; attributes: Record<string, string> }[] = []
  let count = 0,
    skipped = 0,
    skip = false,
    complete = false
  xml.onerror = () => fail(invalid)
  xml.onopentag = ({ name, attributes }) => {
    const parent = xml.tags.at(-2)?.name
    const suite = name === "testsuite" || name === "testsuites"
    ensure((parent || suite) && name !== "failure" && name !== "error", invalid)
    if (suite) {
      ensure(!parent || parent === "testsuite" || parent === "testsuites", invalid)
      suites.push({ start: count, skipped, attributes })
    }
    if (name === "testcase") {
      ensure(parent === "testsuite", invalid)
      skip = ["skipped", "disabled", "notrun"].includes(attributes.status ?? "")
    }
    if (name === "skipped") {
      ensure(parent === "testcase", invalid)
      skip = true
    }
  }
  xml.onclosetag = (name) => {
    if (name === "testcase") {
      count++
      if (skip) skipped++
    }
    if (name === "testsuite" || name === "testsuites") {
      const suite = suites.pop()!
      const totals = { tests: count - suite.start, skipped: skipped - suite.skipped, errors: 0, failures: 0 }
      for (const [field, value] of Object.entries(totals)) {
        const declared = suite.attributes[field]
        ensure(declared === undefined || declared === String(value), invalid)
      }
      complete = !suites.length
    }
  }
  xml.write(input).close()
  ensure(complete, invalid)
  return count - skipped
}

function events(input: string, go: boolean, invalid: string) {
  const open = new Map<string, { running: Set<string>; passed: number; skipped: number; total: unknown }>()
  let passed = 0
  for (const line of input.split(/\r?\n/)) {
    const e: Doc = record(attempt(() => parse(line)))
    const action = str(go ? e.Action : e.event)
    const id = go ? str(e.Package) : "suite"
    const name = go ? str(e.Test) : e.type === "test" ? str(e.name) : ""
    ensure(id && (go || e.type === "suite" || (e.type === "test" && name)), invalid)
    if (!name && action === (go ? "start" : "started")) {
      ensure(!open.has(id), invalid)
      open.set(id, { running: new Set(), passed: 0, skipped: 0, total: e.test_count })
      continue
    }
    const suite = open.get(id)
    ensure(suite, invalid)
    if (go && ["output", "pause", "cont", "bench"].includes(action)) continue
    const pass = action === (go ? "pass" : "ok")
    const skip = action === (go ? "skip" : "ignored")
    if (name) {
      if (action === (go ? "run" : "started")) {
        ensure(!suite.running.has(name), invalid)
        suite.running.add(name)
      } else {
        ensure((pass || skip) && (suite.running.delete(name) || (!go && skip)), invalid)
        if (pass) suite.passed++
        else suite.skipped++
      }
    } else {
      ensure(!suite.running.size && (pass || (go && skip && !suite.passed)), invalid)
      if (!go)
        ensure(
          (suite.total === undefined || suite.total === suite.passed + suite.skipped) &&
            (e.passed === undefined || e.passed === suite.passed) &&
            (e.ignored === undefined || e.ignored === suite.skipped) &&
            (e.failed === undefined || e.failed === 0),
          invalid,
        )
      passed += suite.passed
      open.delete(id)
    }
  }
  ensure(!open.size, invalid)
  return passed
}

// Parse whole reports before clipping human-readable logs. Missing terminal events
// are incomplete work, even if an earlier test passed.
export function executed(text: string, format = "auto", allowEmpty = false) {
  const input = text.trim()
  const kind =
    format === "auto"
      ? input.startsWith("<")
        ? "junit"
        : input.startsWith("{")
          ? /"Action"\s*:/.test(input)
            ? "go"
            : /"type"\s*:\s*"(test|suite)"/.test(input)
              ? "cargo"
              : "vitest"
          : "tap"
      : format
  const invalid = "missing, failed, all-skipped or incomplete " + kind + " test report"
  const checked = (passes: number) => {
    ensure(Number.isSafeInteger(passes) && (passes > 0 || (allowEmpty && passes === 0)), invalid)
    return passes
  }
  if (kind === "vitest") {
    const data = record(attempt(() => parse(input)))
    const suites = docs(data.testResults)
    const tests = suites.flatMap((s) => docs(s.assertionResults))
    const passes = tests.filter((t) => t.status === "passed").length
    ensure(
      data.success === true &&
        data.numFailedTests === 0 &&
        (data.numFailedTestSuites ?? 0) === 0 &&
        passes === data.numPassedTests &&
        tests.length === data.numTotalTests &&
        tests.every((t) => ["passed", "skipped", "pending", "todo", "disabled"].includes(str(t.status))) &&
        Array.isArray(data.testResults) &&
        Number.isSafeInteger(data.numTotalTestSuites) &&
        suites.length <= Number(data.numTotalTestSuites) &&
        suites.every(
          (s) =>
            Array.isArray(s.assertionResults) &&
            s.status !== "failed" &&
            (s.status === undefined ||
              s.status === "passed" ||
              !docs(s.assertionResults).some((t) => t.status === "passed")),
        ),
      invalid,
    )
    return checked(passes)
  }
  if (kind === "junit" || kind === "pytest") return checked(junit(input, invalid))
  if (kind === "go" || kind === "cargo") return checked(events(input, kind === "go", invalid))
  ensure(["tap", "node", "node-test"].includes(kind), "unsupported test report " + kind)
  const lines = input.match(/^(?:not )?ok\b.*$/gm) ?? []
  const plans = [...input.matchAll(/^1\.\.(\d+)(?:[ \t]+#.*)?\r?$/gm)]
  const ran = lines.filter((l) => !/#\s*(?:SKIP|TODO)\b/i.test(l))
  ensure(!/^\s*Bail out!/im.test(input) && ran.every((l) => l.startsWith("ok")), invalid)
  const spec = /^ℹ tests /m.test(input)
  if (!spec) ensure(plans.length === 1 && Number(plans[0]![1]) === lines.length, invalid)
  if (/^(?:#|ℹ) (?:tests|pass|fail|duration_ms) /m.test(input)) {
    const count = (key: string) => {
      const matches = [...input.matchAll(new RegExp("^(?:#|ℹ) " + key + " (\\d+)[ \\t]*\\r?$", "gm"))]
      ensure(matches.length === 1, invalid)
      return Number(matches[0]![1])
    }
    const pass = count("pass")
    ensure(
      (!pass || (spec ? /^\s*✔/m.test(input) : ran.length > 0)) &&
        count("fail") === 0 &&
        count("cancelled") === 0 &&
        count("tests") === pass + count("skipped") + count("todo") &&
        /(?:^|\n)(?:#|ℹ) duration_ms \d+(?:\.\d+)?$/.test(input),
      invalid,
    )
    // Node reports a file with no registered tests as a single passing file.
    // Only named test cases earn credit, even when another file did run tests.
    const files = input.match(/^(?:✔ |ok \d+ - )[^\r\n]+\.[cm]?[jt]s(?: \([\d.]+ms\))?\r?$/gm)
    return checked(pass - (files?.length ?? 0))
  }
  // A Node suite can print a green parent for entirely skipped children.
  ensure(
    !/^\s*(?:# Subtest:|type: ['"](?:suite|test)['"])/m.test(input) && !/^[ \t]+1\.\./m.test(input),
    invalid,
  )
  return checked(ran.length)
}
export function checkTests(
  argv: string[],
  stdout: string,
  format?: string,
  required = false,
  allowEmpty = false,
) {
  const node = /(^|\/)node(?:\.exe)?$/.test(argv[0] ?? "") && argv.includes("--test")
  if (format || required || node) return executed(stdout, format, allowEmpty)
  // A smoke command may have arbitrary output. Only a complete report earns test credit.
  return attempt(() => executed(stdout))
}
