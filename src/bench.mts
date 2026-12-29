import { randomInt } from "node:crypto"
import { ensure, exec, parse, type Options } from "./cli.mts"

type Sample = { value: number; p95_ms: number; peak_rss: number; bundle_bytes: number }
export function benchmark(a: Options) {
  const repeats = a.num("rounds", 5),
    warm = a.num("warmup", 1)
  ensure(
    Number.isSafeInteger(repeats) && repeats > 0 && Number.isSafeInteger(warm) && warm >= 0,
    "invalid benchmark rounds",
  )
  const samples: { A: Sample[]; B: Sample[] } = { A: [], B: [] }
  const order: string[] = []
  const command = (key: string) => {
    const argv = parse<string[]>(a.need(key))
    ensure(
      Array.isArray(argv) && argv.length && argv.every((x) => typeof x === "string"),
      "expected JSON argv",
    )
    return argv
  }
  const commands = { A: command("baseline-command"), B: command("candidate-command") }
  for (let i = -warm; i < repeats; i++) {
    const block = randomInt(2) ? "ABBA" : "BAAB"
    if (i >= 0) order.push(block)
    for (const name of block) {
      const arm = name === "A" ? "A" : "B"
      const sample = parse<Sample>(exec(commands[arm]))
      ensure(Number.isFinite(sample.value), "invalid benchmark observation")
      if (i >= 0) samples[arm].push(sample)
    }
  }
  const regressions: string[] = []
  for (const key of ["p95_ms", "peak_rss", "bundle_bytes"] as const) {
    const flag = "max-" + key.replaceAll("_", "-")
    if (!a.has(flag)) continue
    const cap = a.num(flag, 0)
    ensure(cap >= 0, "invalid guardrail")
    for (const sample of samples.B) ensure(Number.isFinite(sample[key]) && sample[key] >= 0, "missing " + key)
    if (samples.B.some((x) => x[key] > cap)) regressions.push(key)
  }
  return {
    order,
    warmup: warm,
    regressions,
    baseline: samples.A.map((s) => s.value),
    candidate: samples.B.map((s) => s.value),
  }
}
