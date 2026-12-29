import { attempt, docs, ensure, parse, record, str } from "./cli.mts"

// Parse whole reports before clipping human-readable logs. Missing terminal events
// are incomplete work, even if an earlier test passed.
export function executed(text: string, format = "auto") {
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
  if (kind === "vitest") {
    const data = record(attempt(() => parse(input)))
    const suites = docs(data.testResults)
    const tests = suites.flatMap((s) => docs(s.assertionResults))
    const passes = tests.filter((t) => t.status === "passed").length
    ensure(
      data.success === true &&
        data.numFailedTests === 0 &&
        passes > 0 &&
        passes === data.numPassedTests &&
        tests.length === data.numTotalTests &&
        tests.every((t) => ["passed", "skipped", "pending", "todo", "disabled"].includes(str(t.status))) &&
        Number.isSafeInteger(data.numTotalTestSuites) &&
        suites.length <= Number(data.numTotalTestSuites) &&
        suites.every((s) => s.status !== "failed"),
      invalid,
    )
    return passes
  }
  if (kind === "junit" || kind === "pytest") {
    const xml = input.replace(/<\?xml[^?]*\?>|<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, "").trim()
    ensure(
      /^<testsuites?\b/.test(xml) && /<\/testsuites?>$/.test(xml) && !/<(?:failure|error)\b/.test(xml),
      invalid,
    )
    const stack: { name: string; start: number; total: number | undefined }[] = []
    let count = 0,
      passed = 0,
      skip = false
    for (const tag of xml.matchAll(/<(\/?)([\w.-]+)\b([^<>]*?)(\/?)>/g)) {
      const name = tag[2]!
      if (tag[1]) {
        const entry = stack.pop()
        ensure(
          entry?.name === name && (entry.total === undefined || count - entry.start === entry.total),
          invalid,
        )
      } else {
        if (name === "testcase") {
          count++
          skip = false
        }
        if (name === "skipped") skip = true
        const total = tag[3]!.match(/\btests=["'](\d+)["']/)?.[1]
        if (!tag[4])
          stack.push({ name, start: count, total: total === undefined ? undefined : Number(total) })
        else ensure(total === undefined || total === "0", invalid)
      }
      if (name === "testcase" && (tag[1] || tag[4]) && !skip) passed++
    }
    ensure(!stack.length && passed, invalid)
    return passed
  }
  if (kind === "go" || kind === "cargo") {
    const open = new Set<string>(),
      running = new Set<string>()
    let passed = 0,
      finished = false
    for (const line of input.split(/\r?\n/)) {
      const event = record(attempt(() => parse(line)))
      const action = str(kind === "go" ? event.Action : event.event)
      const suite = kind === "go" ? str(event.Package) : "suite"
      const name = kind === "go" ? str(event.Test) : event.type === "test" ? str(event.name) : ""
      ensure(suite && action && !["failed", "fail", "error"].includes(action), invalid)
      if (action === "start" || (action === "started" && !name)) {
        open.add(suite)
        finished = false
      } else if (name) {
        ensure(open.has(suite), invalid)
        const key = suite + "\0" + name
        if (action === "run" || action === "started") running.add(key)
        if (action === "pass" || action === "ok") {
          ensure(running.delete(key), invalid)
          passed++
        }
        if (action === "skip" || action === "ignored") running.delete(key)
      } else if (["pass", "ok", "skip"].includes(action)) {
        ensure(open.delete(suite), invalid)
        finished = true
      }
    }
    ensure(finished && passed && !open.size && !running.size, invalid)
    return passed
  }
  ensure(["tap", "node", "node-test"].includes(kind), "unsupported test report " + kind)
  const count = (key: string) => Number(input.match(new RegExp("^(?:#|ℹ) " + key + " (\\d+)\\s*$", "m"))?.[1])
  const pass = count("pass"),
    total = count("tests")
  if (Number.isFinite(total)) {
    ensure(
      pass > 0 &&
        count("fail") === 0 &&
        count("cancelled") === 0 &&
        total === pass + count("skipped") + count("todo") &&
        /^(?:#|ℹ) duration_ms [\d.]+\s*$/m.test(input),
      invalid,
    )
    return pass
  }
  const lines = input.match(/^(?:not )?ok\b.*$/gm) ?? []
  const n = Number(input.match(/^1\.\.(\d+)\s*$/m)?.[1])
  const ran = lines.filter((l) => !/#\s*(?:SKIP|TODO)\b/i.test(l))
  ensure(
    n === lines.length && ran.length && ran.every((l) => l.startsWith("ok")) && !/^Bail out!/im.test(input),
    invalid,
  )
  return ran.length
}
export function checkTests(argv: string[], stdout: string, format?: string, required = false) {
  const node = /(^|\/)node(?:\.exe)?$/.test(argv[0] ?? "") && argv.includes("--test")
  if (format || required || node) return executed(stdout, format)
}
