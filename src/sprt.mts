import { benchmark } from "./bench.mts"
import { ensure, load, parse, type Options } from "./cli.mts"
export const round = (v: number) => Number(v.toFixed(6))
const avg = (v: number[]) => v.reduce((a, b) => a + b, 0) / v.length
function median(v: number[]) {
  const sorted = v.toSorted((a, b) => a - b)
  return (sorted[Math.floor(v.length / 2)]! + sorted[Math.floor((v.length - 1) / 2)]!) / 2
}
export const arg = (s: string) => (s.startsWith("@") ? load<unknown>(s.slice(1)) : parse(s))
export function evaluate(a: Options) {
  const trial = a.has("baseline-command") || a.has("candidate-command") ? benchmark(a) : undefined
  const mode = a.get("mode", trial ? "stochastic" : "deterministic"),
    direction = a.get("direction", "max"),
    min_delta = a.num("min-worthwhile-gain", a.num("min-delta", 0)),
    max_acceptable_loss = a.num("max-acceptable-loss", 0),
    net_loc = a.num("net-loc", 0),
    eps = a.num("eps", 1e-9),
    sign = direction === "max" ? 1 : -1
  const common = {
    mode,
    direction,
    min_delta,
    min_worthwhile_gain: min_delta,
    max_acceptable_loss,
    net_loc,
    ...trial,
  }
  ensure(max_acceptable_loss >= 0 && min_delta >= 0, "invalid gain or loss margin")
  if (trial?.regressions.length)
    return {
      ...common,
      ok: false,
      decision: "reject",
      outcome: "discard",
      reason: "secondary guardrail exceeded",
    }
  ensure(
    ["deterministic", "stochastic"].includes(mode) && ["min", "max"].includes(direction),
    "invalid evaluation mode",
    2,
  )
  function values(raw: unknown) {
    const v = Array.isArray(raw) ? raw : mode === "deterministic" ? [raw] : []
    ensure(v.length && v.every(Number.isFinite), "expected numbers", 2)
    return v as number[]
  }
  const pairs = a.has("pairs") ? load<number[][]>(a.need("pairs")) : undefined
  const base = values(trial?.baseline ?? (pairs ? pairs.map((x) => x[0]) : arg(a.need("baseline")))),
    cand = values(trial?.candidate ?? (pairs ? pairs.map((x) => x[1]) : arg(a.need("candidate"))))
  if (mode === "deterministic") {
    const delta = sign * (avg(cand) - avg(base))
    const decision =
      delta >= min_delta && delta > eps
        ? "keep"
        : delta >= -max_acceptable_loss && net_loc < 0
          ? "keep_simplicity"
          : "discard"
    return { ...common, delta, eps, decision, ok: decision !== "discard" }
  }
  const alpha = a.num("alpha", 0.05),
    beta = a.num("beta", 0.1),
    n = base.length
  ensure(
    n === cand.length && min_delta > 0 && [alpha, beta].every((x) => x > 0 && x < 1),
    "invalid paired test",
    2,
  )
  const d = cand.map((x, i) => sign * (x - base[i]!)),
    mean = avg(d),
    med = median(d)
  const sigma = Math.max(
    Math.sqrt(d.reduce((v, x) => v + (x - mean) ** 2, 0) / Math.max(n - 1, 1)),
    1.4826 * median(d.map((x) => Math.abs(x - med))),
    0.5 * min_delta,
  )
  const llr = (n * min_delta * (mean - min_delta / 2)) / sigma ** 2,
    upper = Math.log((1 - beta) / alpha),
    lower = Math.log(beta / (1 - alpha))
  let seed = a.num("seed", 42) >>> 0
  const means = Array.from({ length: 2000 }, () => {
    let sum = 0
    for (let i = 0; i < n; i++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      sum += d[Math.floor((seed * n) / 4294967296)]!
    }
    return sum / n
  }).sort((x, y) => x - y)
  const lo = means[50]!,
    hi = means[1950]!,
    min = a.num("min-pairs", 5)
  let decision = "continue",
    reason = "evidence is inconclusive; run more pairs"
  if (n < min) reason = "need at least " + min + " pairs"
  else if (llr >= upper) {
    if (lo <= 0) reason = "SPRT accepts but the 95% CI includes 0"
    else {
      decision = "accept"
      reason = "evidence favors the gain"
    }
  } else if (llr <= lower) {
    decision = "reject"
    reason = "evidence favors no gain"
  }
  if (decision === "continue" && n >= a.num("max-pairs", 200)) {
    decision = "inconclusive"
    reason = "pair cap reached without a decision"
  }
  let outcome = decision === "accept" ? "keep" : decision === "reject" ? "discard" : decision
  if (decision === "reject" && net_loc < 0 && lo >= -max_acceptable_loss) {
    decision = "accept"
    outcome = "keep_simplicity"
    reason = "noninferior within the loss margin and fewer lines"
  }
  return {
    ...common,
    ok: decision === "accept",
    decision,
    outcome,
    reason,
    llr: round(llr),
    upper_bound: round(upper),
    lower_bound: round(lower),
    mean_delta: mean,
    ci95: [round(lo), round(hi)],
    n_pairs: n,
  }
}
