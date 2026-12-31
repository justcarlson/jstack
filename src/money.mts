import { ensure } from "./cli.mts"
// Keep the denominator through cycle-rate and policy comparisons. Round only at
// the boundary in question (daily cents, available balance, or reserved cost).
export class Fraction {
  readonly n: bigint
  readonly d: bigint
  constructor(n: bigint, d = 1n) {
    ensure(d > 0n, "invalid divisor", 2)
    this.n = n
    this.d = d
  }
  add(b: Fraction) {
    return new Fraction(this.n * b.d + b.n * this.d, this.d * b.d)
  }
  sub(b: Fraction) {
    return new Fraction(this.n * b.d - b.n * this.d, this.d * b.d)
  }
  mul(b: Fraction) {
    return new Fraction(this.n * b.n, this.d * b.d)
  }
  div(b: Fraction) {
    return new Fraction(this.n * b.d, this.d * b.n)
  }
  floor(scale: bigint) {
    const v = this.n * scale
    return v / this.d - (v % this.d < 0n ? 1n : 0n)
  }
  ceil() {
    return (this.n * 100000000n + this.d - 1n) / this.d
  }
}
export function dec(value: unknown) {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value))
  ensure(m && (m[2] || m[3]), "invalid decimal", 2)
  const digits = (m[3] ?? "").length - Number(m[4] ?? 0)
  ensure(Math.abs(digits) < 1000, "decimal outside supported range", 2)
  return new Fraction(
    BigInt(m[1]! + m[2]! + (m[3] ?? "")) * 10n ** BigInt(Math.max(-digits, 0)),
    10n ** BigInt(Math.max(0, digits)),
  )
}
export const usd = (n: bigint) => String(n / 100000000n) + "." + String(n % 100000000n).padStart(8, "0")
export function amount(n: bigint) {
  ensure(n >= 0n && Number.isSafeInteger(Number(n)), "out of range micro-cent amount", 2)
  return Number(n)
}
export const day = 86400000000n
export function time(s: unknown) {
  ensure(
    typeof s === "string" && /(Z|[+-]\d\d:?\d\d)$/.test(s) && Number.isFinite(Date.parse(s)),
    "timestamp must include timezone",
    2,
  )
  return BigInt(Date.parse(s)) * 1000n + BigInt((s.match(/\.(\d+)/)?.[1] ?? "").padEnd(6, "0").slice(3, 6))
}
export const iso = (n: bigint) =>
  new Date(Number(n / 1000n)).toISOString().slice(0, 19) +
  (n % 1000000n ? "." + String(n % 1000000n).padStart(6, "0") : "") +
  "Z"
