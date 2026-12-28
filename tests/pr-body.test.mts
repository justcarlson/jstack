import { expect } from "@effect/vitest"
import { test, cli, fixture, ok } from "./helpers.mts"
const { valid, malformed, ledger } = fixture<{
  valid: string
  malformed: [string, string][]
  ledger: [string, string | null][]
}>("body")
const lint = (d: string, body: string, ...args: string[]) =>
  cli(d, "skills/pr/scripts/check-pr-body.mjs", args, "", { PR_BODY: body })
test("a structured PR can opt into the new-tests gate", (d) => {
  ok(lint(d, valid))
  expect(lint(d, valid, "--require-new-tests", "--test-loc", "12").status).toBe(1)
  ok(lint(d, valid + "\n### New tests\n- parser regression\n", "--require-new-tests", "--test-loc", "12"))
  for (const [label, word] of Object.entries({ Before: "failed", After: "passed" })) {
    const result = lint(d, valid.replace("test_x " + word, ""))
    expect(result.stdout + result.stderr).toContain("**" + label + ":**")
  }
})
for (const [i, [body, problem]] of [
  ...malformed,
  ...ledger.map(([tail, msg]): [string, string | null] => [valid + tail, msg]),
].entries()) {
  const status = problem === null ? 0 : 1
  test("PR structure and review ledger " + i, (d) => {
    const result = lint(d, body)
    expect(result.status).toBe(status)
    expect(result.stdout + result.stderr).toContain(problem ?? "")
  })
}
