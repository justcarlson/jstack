import { Predicate } from "effect"
import { attempt, read, parse, record } from "./cli.mts"
import { client } from "./envelope.mts"
import { stopReason } from "./stop.mts"

export function event() {
  const input = attempt(() => parse(read(0)))
  const p = record(input)
  const kind = client(p)
  const valid = Predicate.isObject(input) && !("toolCall" in p && !Predicate.isObject(p.toolCall))
  const invalid = "Malformed hook input"
  return { valid, kind, p, invalid }
}
export function stop() {
  const { valid, kind, p, invalid } = event()
  const ag = kind === "antigravity"
  const reason = valid ? stopReason(p, process.env) : invalid
  if (reason) console.log(JSON.stringify({ decision: ag ? "continue" : "block", reason }))
  else if (ag || kind === "opencode") console.log('{"decision":"allow"}')
}
