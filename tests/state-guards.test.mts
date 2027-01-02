import { expect } from "@effect/vitest"
import { atomic, parse, proc } from "../src/cli.mts"
import { fixture, root, test } from "./helpers.mts"

type Samples = Record<string, string>
for (const [file, rule] of Object.entries({
  "state-guards": "no-state-guard-branching",
  "vendor-urls": "no-raw-vendor-api-url",
}))
  test("oxlint reports each violation of " + rule + " once", (d) => {
    const { accept, reject } = fixture<Record<"accept" | "reject", Samples>>(file)
    for (const [name, body] of Object.entries({ ...accept, ...reject })) atomic(d + "/" + name, body)
    const result = proc(
      [root + "/node_modules/.bin/oxlint", "-c", root + "/.oxlintrc.jsonc", "-f", "json", "."],
      d,
    )
    expect(result.status).toBe(1)
    const { diagnostics } = parse<{ diagnostics: { filename: string; code: string }[] }>(result.stdout)
    const hits = diagnostics.filter((x) => x.code === "executor(" + rule + ")")
    expect(hits.map((x) => x.filename).sort()).toEqual(Object.keys(reject).sort())
  })
