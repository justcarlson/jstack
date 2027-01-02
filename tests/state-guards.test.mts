import { expect } from "@effect/vitest"
import { atomic, parse, proc } from "../src/cli.mts"
import { fixture, root, test } from "./helpers.mts"

type Samples = Record<string, string>
test("oxlint reports each state guard once and allows API snapshots", (d) => {
  const { accept, reject } = fixture<Record<"accept" | "reject", Samples>>("state-guards")
  for (const [name, body] of Object.entries({ ...accept, ...reject })) atomic(d + "/" + name, body)
  const result = proc(
    [root + "/node_modules/.bin/oxlint", "-c", root + "/.oxlintrc.jsonc", "-f", "json", "."],
    d,
  )
  expect(result.status).toBe(1)
  const { diagnostics } = parse<{ diagnostics: { filename: string; code: string }[] }>(result.stdout)
  const hits = diagnostics.filter((x) => x.code === "executor(no-state-guard-branching)")
  expect(hits.map((x) => x.filename).sort()).toEqual(Object.keys(reject).sort())
})
