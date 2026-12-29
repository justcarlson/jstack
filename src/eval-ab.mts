import { Schema } from "effect"
import { randomInt, randomUUID } from "node:crypto"
import { args, atomic, ensure, json, load, output, stat } from "./cli.mts"
import { resolve } from "node:path"

const id = Schema.String.check(Schema.isPattern(/^[\w.-]{1,80}$/))
const cases = Schema.decodeUnknownSync(Schema.Array(id))
const Arm = Schema.Literals(["control", "variant"])
const key = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id, arm: Arm, pair: id })))
const results = Schema.decodeUnknownSync(
  Schema.Array(Schema.Struct({ id, outcome: Schema.Literals(["pass", "fail", "unsupported", "excluded"]) })),
  { onExcessProperty: "error" },
)
export function evaluateArms(action: string) {
  const a = args("cases key out results", "json")
  const file = a.need("key")
  if (action === "ab-prepare") {
    const tasks = cases(load(a.need("cases")))
    const out = a.need("out")
    ensure(
      tasks.length &&
        new Set(tasks).size === tasks.length &&
        resolve(out) !== resolve(file) &&
        !stat(file) &&
        !stat(out),
      "expected unique cases and fresh, separate key and output paths",
    )
    const rows = tasks.flatMap((pair) =>
      ["control", "variant"].map((arm) => ({ id: randomUUID(), arm, pair })),
    )
    for (let i = rows.length - 1; i > 0; i--) {
      const j = randomInt(i + 1)
      const saved = rows[i]!
      rows[i] = rows[j]!
      rows[j] = saved
    }
    atomic(file, json(rows))
    atomic(out, json(rows.map(({ id, pair }) => ({ id, pair }))))
    output({ schema: "jstack.arms/1", pairs: tasks.length, denominator: rows.length })
    return
  }
  const rows = key(load(file)),
    scores = results(load(a.need("results")))
  const ids = new Set(rows.map((r) => r.id))
  const byId = new Map(scores.map((s) => [s.id, s.outcome]))
  ensure(
    rows.length &&
      ids.size === rows.length &&
      scores.length === byId.size &&
      scores.every((s) => ids.has(s.id)),
    "duplicate or unknown arm",
  )
  let wins = 0,
    losses = 0,
    tied = 0,
    excluded = 0
  for (const pair of new Set(rows.map((r) => r.pair))) {
    const group = rows.filter((r) => r.pair === pair)
    ensure(group.length === 2 && group[0]!.arm !== group[1]!.arm, "invalid pair")
    const [base, test] = group.toSorted((x, y) => x.arm.localeCompare(y.arm)).map((r) => byId.get(r.id))
    if (![base, test].every((x) => x === "pass" || x === "fail")) excluded++
    else if (base === test) tied++
    else if (test === "pass") wins++
    else losses++
  }
  const n = wins + losses + tied
  const delta = n ? (wins - losses) / n : null
  const radius = n ? Math.sqrt((2 * Math.log(40)) / n) : 1
  output({
    schema: "jstack.ab/1",
    ...(action === "ablate"
      ? { ablation: { retained: "control", removed: "variant", loss: delta === null ? null : -delta } }
      : {}),
    denominator: rows.length,
    pairs: n,
    excluded_pairs: excluded,
    missing: rows.length - scores.length,
    unsupported: scores.filter((s) => s.outcome === "unsupported").length,
    excluded: scores.filter((s) => s.outcome === "excluded").length,
    wins,
    losses,
    tied,
    delta,
    ci95: delta === null ? null : [Math.max(-1, delta - radius), Math.min(1, delta + radius)],
    decision: delta === null || Math.abs(delta) <= radius ? "inconclusive" : delta > 0 ? "gain" : "loss",
  })
  return n ? 0 : 1
}
